import { readBoundedText, rejectUntrustedJsonRequest } from "@/lib/request-security";
import { LiveError } from "@/lib/live-session";
import { closeInterpreterCall, createGlassesCall } from "@/lib/translator-live";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const rejected = rejectUntrustedJsonRequest(req);
  if (rejected) return rejected;
  let sdp: string;
  try {
    const body = JSON.parse(await readBoundedText(req, 128 * 1024) ?? "null");
    if (typeof body?.sdp !== "string" || !body.sdp.startsWith("v=0") || !/^m=audio /m.test(body.sdp)) {
      return Response.json({ error: "bad-request" }, { status: 400 });
    }
    sdp = body.sdp;
  } catch {
    return Response.json({ error: "bad-request" }, { status: 400 });
  }
  try {
    const call = await createGlassesCall(sdp);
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
