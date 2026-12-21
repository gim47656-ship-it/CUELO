import { NextResponse } from "next/server";
import { getRunDetail, parseRunId } from "@/lib/run-xray";
import { isApiRequestAllowed } from "@/lib/request-security";
import { transcriptFailure } from "./transcript";

export const dynamic = "force-dynamic";

// GET /api/runs/<runId> - runId는 `${sessionId}:${entryId}`. 없으면 404.
export async function GET(req: Request, { params }: { params: Promise<{ runId: string }> }) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  try {
    const { sessionId, entryId } = parseRunId((await params).runId);
    return NextResponse.json(await getRunDetail(sessionId, entryId));
  } catch (error) {
    return transcriptFailure(error);
  }
}
