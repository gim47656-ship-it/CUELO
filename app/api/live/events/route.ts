import { deviceRequestSignal } from "@/lib/device-auth";
import { isApiRequestAllowed } from "@/lib/request-security";
import { subscribeLiveCall } from "@/lib/live-session";
import { subscribeInterpreterCall } from "@/lib/translator-live";
import { createSseStream } from "@/lib/rpc/sse";
import type { LiveEvent } from "@/lib/live-types";

export const dynamic = "force-dynamic";

/** Mobile carriers, roaming NAT and the glasses app's 45 s read timeout all drop a silent stream; three beats fit in each. */
const HEARTBEAT_MS = 10_000;

/** The last event a reconnecting reader already has. A malformed value counts as none. */
function lastEventId(req: Request): number | undefined {
  const value = req.headers.get("last-event-id") ?? "";
  return /^\d{1,15}$/.test(value) ? Number(value) : undefined;
}

/**
 * GET /api/live/events?callId=rtc_... - SSE stream of live call state.
 *
 * Interpreter events carry an `id:` line; a reader that reconnects with `Last-Event-ID` gets the
 * ones it missed, also for a minute after the call ended by itself (then `not-found` as for any
 * ended call). A hang-up keeps nothing. Without the header it gets the ones no reader received.
 * Session calls send no ids and replay their latest transcript instead.
 */
export function GET(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return new Response("Untrusted API request", { status: 403 });
  }
  const callId = new URL(req.url).searchParams.get("callId");
  if (!callId) return new Response("bad-request", { status: 400 });

  if (req.signal?.aborted) return new Response(null, { status: 204 });
  const stream = createSseStream(deviceRequestSignal(req), {
    start(sse) {
      const forward = (event: LiveEvent, id?: number) => {
        const written = sse.send(event, id === undefined ? "" : `id: ${id}\n`);
        // Nothing follows a closed call; a stream kept alive here would look like a working call.
        if (event.type === "state" && event.state === "closed") sse.end();
        return written;
      };
      // Session calls first; an interpreter call is looked up only when no session call has the id.
      const detach = subscribeLiveCall(callId, forward) ?? subscribeInterpreterCall(callId, forward, lastEventId(req));
      if (!detach) {
        sse.send({ type: "error", message: "not-found" });
        sse.end();
        return;
      }
      sse.onClose(detach);
      if (sse.closed) return;
      const heartbeat = setInterval(() => sse.heartbeat(" keepalive"), HEARTBEAT_MS);
      sse.onClose(() => clearInterval(heartbeat));
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-store, no-transform",
      "X-Accel-Buffering": "no",
      Connection: "close",
    },
  });
}
