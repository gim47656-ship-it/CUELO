import { NextResponse } from "next/server";
import { RunXrayError, locateRunTranscripts, parseRunId } from "@/lib/run-xray";
import { loadRunWindow, maskedErrorMessage, resolveRunRoleTranscript } from "@/lib/run-xray-turns";

export async function loadRoleTranscript(runId: string, requestUrl: string) {
  const { sessionId, entryId } = parseRunId(runId);
  const { searchParams } = new URL(requestUrl);
  const role = searchParams.get("role") || "main";
  const location = await locateRunTranscripts(sessionId, entryId);
  const { file, window, roles } = resolveRunRoleTranscript(location, role);
  const data = await loadRunWindow(file, window);
  return { sessionId, runId: location.detail.runId, role, roles, data, searchParams };
}

export function transcriptFailure(error: unknown): NextResponse {
  const status = error instanceof RunXrayError ? error.status : 500;
  return NextResponse.json({ error: maskedErrorMessage(error) }, { status });
}
