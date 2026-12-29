import { open } from "node:fs/promises";
import { NextResponse } from "next/server";
import { MemoryTraceBuilder } from "@/lib/memory-trace";
import { maskedErrorMessage } from "@/lib/run-xray-turns";
import { isApiRequestAllowed } from "@/lib/request-security";
import { resolveSessionPath } from "@/lib/session-reader";
import { readTranscriptLines } from "@/lib/transcript-scan/lines";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Keep legacy line separators between records, but not inside quoted JSON text.
function pushRecords(builder: MemoryTraceBuilder, text: string) {
  if (text.endsWith("\r")) text = text.slice(0, -1);
  let start = 0;
  if (/[\r\u2028\u2029]/.test(text)) {
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted && c === "\\") i++;
      else if (c === '"') quoted = !quoted;
      else if (c === "\r" || (!quoted && (c === "\u2028" || c === "\u2029"))) {
        if (i > start) builder.push(text.slice(start, i));
        start = i + 1;
        quoted = false;
      }
    }
  }
  if (text.length > start) builder.push(text.slice(start));
}

// GET /api/sessions/<id>/memory-trace - 세션 기록에서 요청별 기억·지도 문서 탐색을 읽는다. 읽기 전용.
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  const { id } = await params;
  try {
    const filePath = await resolveSessionPath(id);
    if (!filePath) return NextResponse.json({ error: "Session not found" }, { status: 404 });
    const builder = new MemoryTraceBuilder(id);
    const handle = await open(filePath, "r");
    try {
      await readTranscriptLines(handle, (await handle.stat()).size, bytes => {
        pushRecords(builder, bytes.toString("utf8"));
        return true;
      }, req.signal);
    } finally {
      await handle.close();
    }
    if (req.signal.aborted) return new Response(null, { status: 499 });
    return NextResponse.json(builder.finish(), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: maskedErrorMessage(error) }, { status: 500 });
  }
}
