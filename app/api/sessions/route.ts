import { NextResponse } from "next/server";
import {
  attachSessionProjectInfo,
  listAllSessions,
  mergeSessionLists,
} from "@/lib/session-reader";
import { getRpcSessionInfos, getRunningRpcSessionIds } from "@/lib/rpc-manager";
import { readArchivedIds } from "@/lib/session-archive";
import { compressedJson } from "@/lib/compressed-json";
import { skillExpansionToCommand } from "@/lib/slash-display";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const params = new URL(req.url).searchParams;
    const force = params.get("force") === "1";
    const showArchived = params.get("archived") === "1";
    const [persistedSessions, runtimeSessions] = await Promise.all([
      listAllSessions({ force }),
      attachSessionProjectInfo(getRpcSessionInfos()),
    ]);
    const archived = readArchivedIds();
    const sessions = mergeSessionLists(persistedSessions, runtimeSessions)
      .filter((s) => (showArchived ? archived.has(s.id) : !archived.has(s.id)));
    const partial = params.get("recent") === "1" && sessions.length > 40;
    const rows = (partial ? sessions.slice(0, 40) : sessions).map(session => {
      // Parse the complete envelope before truncation. Project search uses
      // the first 50 characters; transcript search reads the original file.
      const text = skillExpansionToCommand(session.firstMessage) ?? session.firstMessage;
      if (text.length <= 200 && text === session.firstMessage) return session;
      const firstMessage = text.length > 200 ? text.slice(0, 200).replace(/[\uD800-\uDBFF]$/, "") + "…" : text;
      return { ...session, firstMessage };
    });
    return compressedJson(
      req,
      { sessions: rows, runningSessionIds: getRunningRpcSessionIds(), ...(partial && { partial }) },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return NextResponse.json(
      { error: String(error) },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
