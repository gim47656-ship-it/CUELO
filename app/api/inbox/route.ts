import { NextResponse } from "next/server";
import { buildInbox } from "@/lib/inbox";
import { isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

/** GET ?limit= -> the host, its running and waiting sessions, and the latest idle ones, in one call. */
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  const headers = { "Cache-Control": "no-store" };
  try {
    return NextResponse.json(await buildInbox(new URL(req.url).searchParams.get("limit")), { headers });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500, headers });
  }
}
