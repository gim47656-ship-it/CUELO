import { deviceRequestSignal } from "@/lib/device-auth";
import { isApiRequestAllowed } from "@/lib/request-security";
import { subscribeLiveCall } from "@/lib/live-session";
import { subscribeInterpreterCall } from "@/lib/translator-live";
import { createSseStream } from "@/lib/rpc/sse";

export const dynamic = "force-dynamic";

const HEARTBEAT_MS = 30_000;

// GET /api/live/events?callId=rtc_... - SSE stream of live call state
export function GET(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return new Response("Untrusted API request", { status: 403 });
  }
  const callId = new URL(req.url).searchParams.get("callId");
  if (!callId) return new Response("bad-request", { status: 400 });

  if (req.signal?.aborted) return new Response(null, { status: 204 });
  const stream = createSseStream(deviceRequestSignal(req), {
    start(sse) {
      // Session calls first; an interpreter call is looked up only when no session call has the id.
      const detach = subscribeLiveCall(callId, sse.send) ?? subscribeInterpreterCall(callId, sse.send);
      if (!detach) {
        sse.send({ type: "error", message: "not-found" });
        sse.end();
        return;
      }
      sse.onClose(detach);
      if (sse.closed) return;
      const heartbeat = setInterval(sse.heartbeat, HEARTBEAT_MS);
      sse.onClose(() => clearInterval(heartbeat));
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-store",
      Connection: "close",
    },
  });
}
