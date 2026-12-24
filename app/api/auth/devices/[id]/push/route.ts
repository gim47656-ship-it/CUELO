import { NextResponse } from "next/server";
import { bearerCredential, parseDevicePush, requestDevice, setDevicePush, type DevicePush } from "@/lib/device-auth";
import { isApiRequestAllowed, readBoundedText, rejectUntrustedJsonRequest } from "@/lib/request-security";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

const MAX_BODY_BYTES = 8192;
const headers = { "Cache-Control": "no-store" };
const refuse = (error: string, status: number) => NextResponse.json({ error }, { status, headers });

/** A paired device may change only its own registration. Without a device token the guard let a signed-in browser in. */
function isOtherDevice(req: Request, id: string): boolean {
  return bearerCredential(req.headers.get("authorization")) !== null && requestDevice(req)?.id !== id;
}

function save(id: string, push: DevicePush | null) {
  try {
    return setDevicePush(id, push) ? NextResponse.json({ ok: true }, { headers }) : refuse("Device not found", 404);
  } catch (error) {
    console.error("[device-auth] cannot save a push registration:", error);
    return refuse("The push registration could not be saved.", 500);
  }
}

/** PUT { provider: "fcm", token, hostId } -> wake this device through FCM (`lib/push-wakes.ts`). */
export async function PUT(req: Request, { params }: Context) {
  const rejected = rejectUntrustedJsonRequest(req);
  if (rejected) return rejected;
  const { id } = await params;
  if (isOtherDevice(req, id)) return refuse("A device can change only its own push registration", 403);
  const text = await readBoundedText(req, MAX_BODY_BYTES);
  if (text === null) return refuse("Request body too large", 413);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return refuse("Expected a JSON object.", 400);
  }
  const push = parseDevicePush(body);
  return push ? save(id, push) : refuse('Expected { provider: "fcm", token, hostId }', 400);
}

/** DELETE -> stop waking this device. Also succeeds when nothing was registered. */
export async function DELETE(req: Request, { params }: Context) {
  if (!isApiRequestAllowed(req)) return refuse("Untrusted API request", 403);
  const { id } = await params;
  if (isOtherDevice(req, id)) return refuse("A device can change only its own push registration", 403);
  return save(id, null);
}
