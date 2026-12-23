import { glassesCall } from "@/lib/glasses-call";
import { readBoundedText, rejectUntrustedJsonRequest } from "@/lib/request-security";

export const dynamic = "force-dynamic";

/** POST { callId, id, ok, text }: the app's answer to one `phone` event. */
export async function POST(req: Request) {
  const rejected = rejectUntrustedJsonRequest(req);
  if (rejected) return rejected;
  let body: { callId?: unknown; id?: unknown; ok?: unknown; text?: unknown } | null;
  try {
    body = JSON.parse(await readBoundedText(req, 32 * 1024) ?? "null");
  } catch {
    body = null;
  }
  if (typeof body?.callId !== "string" || typeof body.id !== "string" || typeof body.ok !== "boolean" || typeof body.text !== "string") {
    return Response.json({ error: "bad-request" }, { status: 400 });
  }
  const answered = glassesCall(body.callId)?.session.answer(body.id, { ok: body.ok, text: body.text.slice(0, 8000) });
  return answered ? Response.json({ ok: true }) : Response.json({ error: "not-found" }, { status: 404 });
}
