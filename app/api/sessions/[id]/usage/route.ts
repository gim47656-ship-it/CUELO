import { isApiRequestAllowed } from "@/lib/request-security";
import { HistoryIO } from "@/lib/server/sessions";

const headers = { "Cache-Control": "no-store" };

/** Without `after`, mark the last recorded response. An empty `after` marks a session with no responses yet. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!isApiRequestAllowed(req)) return new Response(null, { status: 403, headers });
  const io = new HistoryIO(req, (await params).id);
  try {
    if (!io.attach()) {
      const path = await io.locate();
      if (!path || !await io.exists(path)) return new Response(null, { status: 404, headers });
      await io.open(path);
    }
    const reading = io.tokenReading(new URL(req.url).searchParams.get("after"));
    return reading ? Response.json(reading, { headers }) : new Response(null, { status: 409, headers });
  } finally {
    await io.close();
  }
}
