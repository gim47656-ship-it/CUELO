import { deviceRequestSignal } from "@/lib/device-auth";
import { createGlobalEventStream } from "@/lib/global-events";
import { isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

/** GET -> SSE: `snapshot` on connect, then `session_changed` and `maintenance`. */
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) return new Response("Untrusted API request", { status: 403 });
  return new Response(createGlobalEventStream(deviceRequestSignal(req)), {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      Connection: "close",
    },
  });
}
