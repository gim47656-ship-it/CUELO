import { createSign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { listDevicePushes, setDevicePush, type DevicePush } from "./device-auth";

/**
 * Wakes paired phones through FCM HTTP v1. A wake says only which session to look at: the app reads the rest
 * from this server, so nothing of a conversation passes through Google. There is no `notification` field
 * either, because Android would then show it without asking the app.
 */

export type WakeKind = "waiting" | "finished" | "error";

interface ServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

export const FCM_SERVICE_ACCOUNT_FILENAME = "cuelo-fcm-service-account.json";
const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const MESSAGING_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const REQUEST_TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 10_000;
const MAX_RETRY_DELAY_MS = 60_000;

/** An answer from Google that refuses the request. `retryAfterMs` is null when asking again cannot help. */
class FcmError extends Error {
  constructor(message: string, readonly retryAfterMs: number | null) {
    super(message);
  }
}

/** Read on every wake, so the operator can add or replace the key without a restart. Null when there is none. */
async function readServiceAccount(): Promise<ServiceAccount | null> {
  const path = process.env.CUELO_FCM_SERVICE_ACCOUNT?.trim() || join(getAgentDir(), FCM_SERVICE_ACCOUNT_FILENAME);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let account: Record<string, unknown> | null = null;
  try {
    account = JSON.parse(text) as Record<string, unknown> | null;
  } catch {
    // Reported below: the parser's own message can quote the key.
  }
  const projectId = account?.project_id;
  const clientEmail = account?.client_email;
  const privateKey = account?.private_key;
  if (typeof projectId !== "string" || typeof clientEmail !== "string" || typeof privateKey !== "string") {
    throw new Error("The FCM service account file is not valid.");
  }
  return { projectId, clientEmail, privateKey };
}

const base64url = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

function signedAssertion({ clientEmail, privateKey }: ServiceAccount): string {
  const issuedAt = Math.floor(Date.now() / 1000);
  const unsigned = `${base64url({ alg: "RS256", typ: "JWT" })}.${base64url({
    iss: clientEmail, scope: MESSAGING_SCOPE, aud: OAUTH_TOKEN_URL, iat: issuedAt, exp: issuedAt + 3600,
  })}`;
  return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(privateKey, "base64url")}`;
}

function retryAfterMs(response: Response): number | null {
  if (response.status !== 429 && response.status < 500) return null;
  const header = response.headers.get("retry-after");
  const seconds = header === null ? NaN : Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1000, MAX_RETRY_DELAY_MS) : RETRY_DELAY_MS;
}

let cachedToken: { privateKey: string; value: string; expiresAt: number } | undefined;

async function accessToken(account: ServiceAccount): Promise<string> {
  if (cachedToken?.privateKey === account.privateKey && Date.now() < cachedToken.expiresAt) return cachedToken.value;
  const response = await fetch(OAUTH_TOKEN_URL, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: signedAssertion(account) }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new FcmError(`Google refused the service account (HTTP ${response.status})`, retryAfterMs(response));
  }
  const { access_token: value, expires_in: expiresIn } = await response.json() as { access_token?: unknown; expires_in?: unknown };
  if (typeof value !== "string" || typeof expiresIn !== "number") throw new FcmError("Google sent no access token", null);
  cachedToken = { privateKey: account.privateKey, value, expiresAt: Date.now() + (expiresIn - 60) * 1000 };
  return value;
}

interface FcmFailure {
  error?: { message?: string; details?: { errorCode?: string }[] };
}

interface Wake {
  sessionId: string;
  kind: WakeKind;
  /** Aborted when the session has moved on, so a delayed attempt does not report the past. */
  signal?: AbortSignal;
}

/** One attempt. Returns "gone" when FCM says the token will never work again. */
async function post(account: ServiceAccount, push: DevicePush, { sessionId, kind, signal }: Wake): Promise<"sent" | "skipped" | "gone"> {
  const authorization = `Bearer ${await accessToken(account)}`;
  // The device may have been revoked, or the session have moved on, while this waited.
  if (signal?.aborted || !listDevicePushes().some((item) => isSamePush(item.push, push))) return "skipped";
  const response = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.projectId)}/messages:send`, {
    method: "POST",
    headers: { authorization, "content-type": "application/json" },
    body: JSON.stringify({
      message: {
        token: push.token,
        data: { type: "cuelo_wake", hostId: push.hostId, sessionId, kind },
        android: { priority: "HIGH" },
      },
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.ok) {
    await response.body?.cancel();
    return "sent";
  }
  const failure = await response.json().catch(() => null) as FcmFailure | null; // A proxy's error page: the status decides.
  const code = failure?.error?.details?.find((detail) => detail.errorCode)?.errorCode;
  // INVALID_ARGUMENT also covers a malformed message, so it only condemns the token when the text names it.
  if (code === "UNREGISTERED" || (code === "INVALID_ARGUMENT" && /registration token/i.test(failure?.error?.message ?? ""))) return "gone";
  if (response.status === 401) {
    cachedToken = undefined;
    throw new FcmError("FCM rejected the access token", 0);
  }
  throw new FcmError(`FCM refused the message (HTTP ${response.status}${code ? `, ${code}` : ""})`, retryAfterMs(response));
}

const isSamePush = (a: DevicePush, b: DevicePush) => a.token === b.token && a.hostId === b.hostId;

async function wakePhone(account: ServiceAccount, push: DevicePush, wake: Wake): Promise<Awaited<ReturnType<typeof post>>> {
  let result: Awaited<ReturnType<typeof post>>;
  try {
    result = await post(account, push, wake);
  } catch (error) {
    const waitMs = error instanceof FcmError ? error.retryAfterMs : RETRY_DELAY_MS;
    if (waitMs === null) throw error;
    await Bun.sleep(waitMs);
    result = await post(account, push, wake);
  }
  if (result !== "gone") return result;
  // The app may have registered a new token while this one was being refused.
  for (const item of listDevicePushes()) if (item.push.token === push.token) setDevicePush(item.deviceId, null);
  return result;
}

/**
 * Tell every registered phone to look at the session. Does nothing without a service account. Never rejects.
 * False when the wake failed and reached no phone, so it is still owed. One phone reached is enough: sending
 * again would notify that one twice.
 */
export async function sendFcmWakes(sessionId: string, kind: WakeKind, signal?: AbortSignal): Promise<boolean> {
  let reached = false;
  try {
    const account = await readServiceAccount();
    if (!account) return true;
    // A phone paired again without revoking its old device is registered twice.
    const phones = listDevicePushes().map(({ push }) => push).filter((push, index, all) => all.findIndex((other) => isSamePush(other, push)) === index);
    const results = await Promise.allSettled(phones.map((push) => wakePhone(account, push, { sessionId, kind, signal })));
    reached = results.some((result) => result.status === "fulfilled" && result.value === "sent");
    for (const result of results) if (result.status === "rejected") throw result.reason;
    return true;
  } catch (error) {
    console.warn("[fcm-push] a wake was not sent:", error instanceof Error ? error.message : error);
    return reached;
  }
}
