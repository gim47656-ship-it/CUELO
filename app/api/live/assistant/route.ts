import { readBoundedText, rejectUntrustedJsonRequest } from "@/lib/request-security";
import { LiveError } from "@/lib/live-session";
import { createGlassesCall, isPhoneAction } from "@/lib/glasses-call";
import { closeInterpreterCall } from "@/lib/translator-live";

export const dynamic = "force-dynamic";

/** POST { sdp, phone? }: `phone` names the actions this version of the app can carry out. */
export async function POST(req: Request) {
  const rejected = rejectUntrustedJsonRequest(req);
  if (rejected) return rejected;
  let sdp: string;
  let phone: Parameters<typeof createGlassesCall>[1];
  try {
    const body = JSON.parse(await readBoundedText(req, 128 * 1024) ?? "null");
    if (typeof body?.sdp !== "string" || !body.sdp.startsWith("v=0") || !/^m=audio /m.test(body.sdp)) {
      return Response.json({ error: "bad-request" }, { status: 400 });
    }
    sdp = body.sdp;
    phone = Array.isArray(body.phone) ? [...new Set<unknown>(body.phone)].filter(isPhoneAction) : [];
  } catch {
    return Response.json({ error: "bad-request" }, { status: 400 });
  }
  try {
    const call = await createGlassesCall(sdp, phone);
    if (req.signal.aborted) {
      await closeInterpreterCall(call.callId);
      return new Response(null, { status: 204 });
    }
    return Response.json(call, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (err instanceof LiveError) return Response.json({ error: err.kind }, { status: err.status });
    return Response.json({ error: "live-upstream" }, { status: 502 });
  }
}
