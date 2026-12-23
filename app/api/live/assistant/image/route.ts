import { deliverPhotoDescription, describePhoto, glassesCall } from "@/lib/glasses-call";
import { readBoundedText, rejectUntrustedJsonRequest } from "@/lib/request-security";
import { SCAN_IMAGE_MAX_BYTES } from "@/lib/interpreter-scan";
import { InterpreterTextError } from "@/lib/interpreter-travel";

export const dynamic = "force-dynamic";

/** POST { callId, jpeg, id? }: a photo the user sent, or with `id` the answer to a `take_photo` event. */
export async function POST(req: Request) {
  const rejected = rejectUntrustedJsonRequest(req);
  if (rejected) return rejected;
  const bad = () => Response.json({ error: "bad-request" }, { status: 400 });
  let data: string, callId: string, requestId: string | undefined;
  try {
    const raw = await readBoundedText(req, Math.ceil(SCAN_IMAGE_MAX_BYTES * 4 / 3) + 4096);
    if (!raw) return bad();
    const body = JSON.parse(raw);
    const { jpeg } = body;
    if (typeof body.callId !== "string" || typeof jpeg !== "string" || !jpeg.startsWith("/9j/")) return bad();
    if (body.id !== undefined && typeof body.id !== "string") return bad();
    const bytes = Buffer.from(jpeg, "base64");
    if (bytes.length > SCAN_IMAGE_MAX_BYTES || bytes.toString("base64") !== jpeg || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return bad();
    data = jpeg;
    callId = body.callId;
    requestId = body.id;
  } catch {
    return bad();
  }
  const open = glassesCall(callId);
  if (!open) return Response.json({ error: "not-found" }, { status: 404 });
  const { call, session } = open;
  if (requestId !== undefined) {
    return session.answer(requestId, { ok: true, text: "", jpeg: data })
      ? Response.json({ ok: true })
      : Response.json({ error: "not-found" }, { status: 404 });
  }
  session.photo = data;
  try {
    await deliverPhotoDescription(call, await describePhoto(data, undefined, AbortSignal.any([req.signal, session.signal])));
    return Response.json({ ok: true });
  } catch (err) {
    if (err instanceof InterpreterTextError && err.kind === "live-auth") return Response.json({ error: err.kind }, { status: 401 });
    if (call.closed) return Response.json({ error: "closed" }, { status: 410 });
    return Response.json({ error: "vision-unavailable" }, { status: 502 });
  }
}
