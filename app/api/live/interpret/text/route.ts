import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { InterpreterTextError, parseInterpreterTextRequest, streamInterpreterText } from "@/lib/interpreter-travel";
import { createSseStream } from "@/lib/rpc/sse";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) return Response.json({ error: "Untrusted API request" }, { status: 403 });
  if (!hasJsonContentType(req)) return Response.json({ error: "Content-Type must be application/json" }, { status: 415 });
  const abort = new AbortController();
  try {
    const request = parseInterpreterTextRequest(await req.json());
    const signal = AbortSignal.any([req.signal, abort.signal]);
    // Resolve model/auth before committing streaming HTTP headers.
    const events = await streamInterpreterText(request, signal);
    if (signal.aborted) {
      abort.abort();
      return new Response(null, { status: 204 });
    }
    const body = createSseStream(req.signal, {
      async start(sse) {
        sse.onClose(() => abort.abort());
        try {
          for await (const event of events) {
            if (!sse.send(event)) break;
          }
        } catch (error) {
          sse.send({ type: "error", error: error instanceof InterpreterTextError && error.kind === "live-auth" ? "live-auth" : "live-upstream" });
        } finally {
          sse.end();
        }
      },
    });
    return new Response(body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" } });
  } catch (error) {
    abort.abort();
    if (error instanceof InterpreterTextError) return Response.json({ error: error.kind }, { status: error.status });
    if (error instanceof SyntaxError) return Response.json({ error: "bad-request" }, { status: 400 });
    return Response.json({ error: "live-upstream" }, { status: 502 });
  }
}
