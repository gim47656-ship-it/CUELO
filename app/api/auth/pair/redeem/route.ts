import { NextResponse } from "next/server";
import { serverVersion, type PairingRedeemResponse } from "@/lib/client-contract";
import { isDevicePlatform, normalizeDeviceName, pairingThrottledForMs, redeemPairingCode } from "@/lib/device-auth";
import { getRequestOrigin, readBoundedText, rejectUntrustedJsonRequest } from "@/lib/request-security";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 4096;
const NO_STORE = { "Cache-Control": "no-store" };

const refuse = (error: string, status: number) => NextResponse.json({ error }, { status, headers: NO_STORE });

function throttled(retryAfterMs: number) {
  return NextResponse.json(
    { error: "Too many wrong pairing codes. Wait a moment and try again." },
    { status: 429, headers: { ...NO_STORE, "Retry-After": String(Math.ceil(retryAfterMs / 1000)) } },
  );
}

/**
 * POST { code, deviceName, platform } -> a new device token, shown only here. The guard lets this path
 * through without credentials (`lib/api-request-guard.ts`): the one-time code is the credential.
 */
export async function POST(req: Request) {
  const rejected = rejectUntrustedJsonRequest(req);
  if (rejected) return rejected;
  const retryAfterMs = pairingThrottledForMs();
  if (retryAfterMs > 0) return throttled(retryAfterMs);

  const text = await readBoundedText(req, MAX_BODY_BYTES);
  if (text === null) return refuse("Request body too large", 413);
  let body: { code?: unknown; deviceName?: unknown; platform?: unknown } | null;
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    return refuse("Expected a JSON object.", 400);
  }
  const deviceName = normalizeDeviceName(body?.deviceName);
  if (typeof body?.code !== "string" || !body.code) return refuse("code is required", 400);
  if (!deviceName) return refuse("deviceName must be 1 to 80 characters without control characters", 400);
  if (!isDevicePlatform(body.platform)) return refuse("platform must be desktop, android or other", 400);

  let result: ReturnType<typeof redeemPairingCode>;
  try {
    result = redeemPairingCode(body.code, deviceName, body.platform);
  } catch (error) {
    // Unauthenticated caller: keep the file's path out of the answer.
    console.error("[device-auth] cannot save the paired device:", error);
    return refuse("The device could not be saved on the server.", 500);
  }
  if (!result.ok) {
    return result.reason === "throttled"
      ? throttled(result.retryAfterMs)
      : refuse("That pairing code is not valid or has expired. Request a new one.", 403);
  }
  const { device, token } = result;
  return NextResponse.json({
    deviceId: device.id, token, deviceName: device.name, platform: device.platform,
    hostHint: getRequestOrigin(req) ?? "", version: serverVersion(),
  } satisfies PairingRedeemResponse, { headers: NO_STORE });
}
