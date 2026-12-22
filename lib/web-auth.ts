import { createHash, timingSafeEqual } from "node:crypto";
import {
  knownClientToken,
  resolveWebAuthPolicy,
  verifyWebPassword,
  type WebAuthStoreOptions,
} from "../bin/web-auth-store.js";

export const CUELO_AUTH_USERNAME = "omp";

/**
 * Outcome of checking one request's credentials.
 *
 * `unavailable` is not a failed login: it means the lock is on but its
 * credential cannot be read, so the request is refused rather than waved
 * through. See `resolveWebAuthPolicy` in `bin/web-auth-store.js`.
 * `throttled` means the credentials were not checked because the failed-guess
 * budget is spent; `retryAfterMs` says when to try again. `allow` carries the
 * token a locked server hands to a client that signed in (`knownClientToken`).
 */
export type WebAuthDecision =
  | { result: "allow"; knownClientToken?: string }
  | { result: "unauthorized" }
  | { result: "unavailable" }
  | { result: "throttled"; retryAfterMs: number };

function hashSecret(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function secretsEqual(actual: string, expected: string): boolean {
  return timingSafeEqual(hashSecret(actual), hashSecret(expected));
}

export function isWebPasswordEnabled(
  password: string | undefined = process.env.CUELO_PASSWORD,
): password is string {
  return typeof password === "string" && password.length > 0;
}

/** Decode a `Basic` header, rejecting anything that is not exactly one canonical encoding. */
export function parseBasicCredentials(
  authorization: string | null,
): { username: string; password: string } | null {
  if (!authorization) return null;

  const match = /^Basic\s+(\S+)$/i.exec(authorization);
  if (!match) return null;

  let credentials: string;
  try {
    const decoded = Buffer.from(match[1], "base64");
    if (decoded.toString("base64") !== match[1]) return null;
    credentials = new TextDecoder("utf-8", { fatal: true }).decode(decoded);
  } catch {
    return null;
  }

  const separator = credentials.indexOf(":");
  if (separator === -1) return null;

  return {
    username: credentials.slice(0, separator),
    password: credentials.slice(separator + 1),
  };
}

export function isValidBasicAuthorization(
  authorization: string | null,
  password = process.env.CUELO_PASSWORD,
): boolean {
  if (!isWebPasswordEnabled(password)) return false;

  const credentials = parseBasicCredentials(authorization);
  if (!credentials) return false;

  const usernameMatches = secretsEqual(credentials.username, CUELO_AUTH_USERNAME);
  const passwordMatches = secretsEqual(credentials.password, password);
  return usernameMatches && passwordMatches;
}

/**
 * Authorize one request against whichever credential is in force — the
 * `CUELO_PASSWORD` environment variable, or the hashed credential written by
 * the settings panel and `cuelo --authenticated`.
 */
export async function authorizeWebRequest(
  authorization: string | null,
  options: WebAuthStoreOptions = {},
): Promise<WebAuthDecision> {
  const policy = await resolveWebAuthPolicy(options);
  if (policy.mode === "open") return { result: "allow" };
  if (policy.mode === "unavailable") return { result: "unavailable" };

  const credentials = parseBasicCredentials(authorization);
  if (!credentials || !secretsEqual(credentials.username, CUELO_AUTH_USERNAME)) {
    return { result: "unauthorized" };
  }
  const check = await verifyWebPassword(credentials.password, { ...options, policy });
  if (check.ok) return { result: "allow", knownClientToken: knownClientToken(policy) ?? undefined };
  return check.reason === "throttled"
    ? { result: "throttled", retryAfterMs: check.retryAfterMs }
    : { result: "unauthorized" };
}
