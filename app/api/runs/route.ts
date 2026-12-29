import { NextResponse } from "next/server";
import { RUN_LIST_DEFAULT_LIMIT, RUN_LIST_MAX_LIMIT } from "@/lib/run-xray-types";
import { RunXrayError, listRuns } from "@/lib/run-xray";
import { isApiRequestAllowed } from "@/lib/request-security";
import { listFailure, listLimit, syncStatsDb } from "./list";

export const dynamic = "force-dynamic";

const MAX_SESSION_ID_CHARS = 200;

// GET /api/runs?sessionId=<id>&limit=<n>&before=<entryId> - newest first, excluding the cursor.
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  try {
    const params = new URL(req.url).searchParams;
    const sessionId = params.get("sessionId") ?? "";
    if (!sessionId.trim() || sessionId.length > MAX_SESSION_ID_CHARS) {
      throw new RunXrayError("sessionId가 필요합니다.", 400);
    }
    const limit = listLimit(params.get("limit"), RUN_LIST_DEFAULT_LIMIT, RUN_LIST_MAX_LIMIT);
    await syncStatsDb();
    return NextResponse.json(await listRuns(sessionId, limit, params.get("before")));
  } catch (error) {
    return listFailure(error);
  }
}
