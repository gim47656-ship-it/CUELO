import { NextResponse } from "next/server";
import { compressedJson } from "@/lib/compressed-json";
import { listAllSessions } from "@/lib/session-reader";
import { readArchivedIds } from "@/lib/session-archive";
import { isApiRequestAllowed } from "@/lib/request-security";
import { searchTranscripts } from "@/lib/transcript-search";
import type { SessionInfo } from "@/lib/types";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

// GET /api/sessions/search?q= - bounded transcript search over the saved sessions the sidebar lists.
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403, headers: NO_STORE });
  }
  try {
    req.signal.throwIfAborted();
    const query = new URL(req.url).searchParams.get("q") ?? "";
    const archived = readArchivedIds();
    // Only files the session list already reads: the search opens no other path.
    const all = await listAllSessions();
    req.signal.throwIfAborted();
    const sessions = all.filter((session) => !archived.has(session.id) && session.path);
    const result = await searchTranscripts(sessions, query, undefined, undefined, req.signal);
    const byId = new Map<string, SessionInfo>(sessions.map((session) => [session.id, session]));
    const hitSessions: Record<string, SessionInfo> = {};
    for (const hit of result.hits) {
      const session = byId.get(hit.sessionId);
      if (session) hitSessions[hit.sessionId] = session;
    }
    return compressedJson(req, { query: query.trim(), ...result, sessions: hitSessions }, { headers: NO_STORE });
  } catch (error) {
    if (req.signal.aborted) return new Response(null, { status: 499, headers: NO_STORE });
    return NextResponse.json({ error: String(error) }, { status: 500, headers: NO_STORE });
  }
}
