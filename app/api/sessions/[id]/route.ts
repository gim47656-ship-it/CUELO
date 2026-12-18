import { readColdTransiently } from "@oh-my-pi/pi-coding-agent/session/cold-store";
import { NextResponse } from "next/server";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { access, open, readdir, readFile, stat, unlink } from "fs/promises";
import { dirname, join } from "path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent";
import {
  resolveSessionPath,
  resolveSessionIdByPath,
  invalidateSessionPathCache,
  invalidateSessionListCache,
  buildSessionContext,
  getHistoricalContextUsage,
  readSessionHeader,
} from "@/lib/session-reader";
import { publishSessionRewrite } from "@/lib/session-rewrite";
import { sessionPathKey } from "@/lib/session-path";
import { beginGuardedSessionDeletion, getRpcSession } from "@/lib/rpc-manager";
import { setSessionArchived } from "@/lib/session-archive";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { projectTreeForResponse } from "@/lib/project-tree";
import { computeSessionTotalActiveMs } from "@/lib/session-timing";
import { getDocumentPromptUserMessage } from "@/lib/document-attachments";
import { compressedJson } from "@/lib/compressed-json";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }

  const { id } = await params;
  let opened: SessionManager | undefined;
  try {
    const rpc = getRpcSession(id);
    const liveRpc = rpc?.isAlive() ? rpc : undefined;
    const resolvedPath = liveRpc ? null : await resolveSessionPath(id);
    if (!liveRpc && !resolvedPath) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    const sm = liveRpc?.inner.sessionManager ?? (opened = await SessionManager.open(resolvedPath!));
    const filePath = liveRpc?.sessionFile || sm.getSessionFile() || resolvedPath || "";
    const entries = sm.getEntries() as never;
    const leafId = sm.getLeafId();
    const tree = projectTreeForResponse(sm.getTree());
    const searchParams = new URL(req.url).searchParams;
    const deferThinking = searchParams.has("deferThinking");
    const deferToolResultImages = searchParams.has("deferMedia");
    const context = buildSessionContext(entries, leafId, {
      deferThinking, deferToolResultImages, omitBashTrace: searchParams.get("omitBashTrace") === "1", cwd: sm.getCwd(),
    });
    const contextUsage = await getHistoricalContextUsage(entries, leafId);
    const totalActiveMs = computeSessionTotalActiveMs(entries);
    const header = sm.getHeader();
    let modified = header?.timestamp ?? new Date().toISOString();
    try { modified = (await stat(filePath)).mtime.toISOString(); } catch { /* use header timestamp */ }
    const parentSessionId = header?.parentSession
      ? await resolveSessionIdByPath(header.parentSession)
      : undefined;
    const firstUserMessage = context.messages.find((message) => message.role === "user");
    // A compaction during the awaits above may have stowed a live message.
    const firstUserContent = readColdTransiently(() => firstUserMessage?.content);
    const firstUserText = typeof firstUserContent === "string"
      ? firstUserContent
      : Array.isArray(firstUserContent)
        ? firstUserContent
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("\n")
        : "";
    const info = header ? {
      path: filePath,
      id: header.id,
      cwd: header.cwd ?? "",
      name: sm.getSessionName(),
      created: header.timestamp,
      modified,
      messageCount: context.messages.length,
      firstMessage: getDocumentPromptUserMessage(firstUserText) || "(no messages)",
      parentSessionId,
      transient: !filePath || !(await access(filePath).then(() => true, () => false)),
    } : null;

    return readColdTransiently(() => compressedJson(req, {
      sessionId: id,
      filePath,
      info,
      leafId,
      tree,
      context,
      totalActiveMs,
      ...(contextUsage ? { contextUsage } : {}),
    }));
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  } finally {
    await opened?.close();
  }
}

// PATCH /api/sessions/[id]  body: { name: string }
export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  const { id } = await params;
  try {
    const { name, archived } = await req.json() as { name?: string; archived?: boolean };
    const hasName = typeof name === "string";
    const trimmedName = hasName ? name.trim() : "";
    const hasArchived = typeof archived === "boolean";
    if (!hasName && !hasArchived) {
      return NextResponse.json({ error: "name or archived is required" }, { status: 400 });
    }
    if (hasName && !trimmedName) {
      return NextResponse.json({ error: "Session name cannot be empty" }, { status: 400 });
    }
    const rpc = getRpcSession(id);
    const liveRpc = rpc?.isAlive() ? rpc : undefined;
    let filePath = liveRpc ? null : await resolveSessionPath(id);
    if (!liveRpc && !filePath) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    if (hasArchived) {
      const liveFile = liveRpc?.sessionFile || liveRpc?.inner.sessionManager.getSessionFile() || null;
      filePath = filePath ?? liveFile;
      if (!filePath || !(await access(filePath).then(() => true, () => false))) {
        return NextResponse.json({ error: "Session not found" }, { status: 404 });
      }
    }
    if (hasName) {
      if (liveRpc) {
        await liveRpc.send({ type: "set_session_name", name: trimmedName });
      } else if (filePath) {
        const sm = await SessionManager.open(filePath);
        try {
          await sm.setSessionName(trimmedName, "user");
        } finally {
          await sm.close();
        }
      }
    }
    if (hasArchived && filePath) {
      // Key the registry by the header id (what /api/sessions lists), not by
      // whatever alias the client addressed the session with.
      setSessionArchived(readSessionHeader(filePath)?.id ?? id, archived);
    }
    invalidateSessionListCache();
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}



// Publish under the SDK append lock. A turn that landed during staging must
// survive the rewrite, so retry from its new snapshot on a size conflict.
async function reparentChild(path: string, target: string, parent: string | undefined, buffer: Buffer) {
  const file = await open(path, "r");
  let prefix: Buffer;
  try {
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    prefix = buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
  const parse = (raw: Buffer) => {
    let start = 0;
    let end = raw.indexOf(10);
    try {
      let header = JSON.parse(raw.toString("utf8", start, end < 0 ? raw.length : end));
      if (header?.type === "title" && end >= 0) {
        start = end + 1;
        end = raw.indexOf(10, start);
        header = JSON.parse(raw.toString("utf8", start, end < 0 ? raw.length : end));
      }
      if (header?.type === "session" && typeof header.parentSession === "string" && sessionPathKey(header.parentSession) === target) {
        return { start, end, header };
      }
    } catch { /* Ignore malformed session headers. */ }
  };
  if (!parse(prefix)) return;
  for (let attempt = 0; attempt < 4; attempt++) {
    const raw = await readFile(path);
    const current = parse(raw);
    if (!current) return;
    const { header, start, end } = current;
    header.parentSession = parent;
    // Never round-trip the transcript through UTF-8 decoding: it may contain damaged bytes.
    const updated = Buffer.concat([raw.subarray(0, start), Buffer.from(JSON.stringify(header)), raw.subarray(end < 0 ? raw.length : end)]);
    if (await publishSessionRewrite(path, updated, raw.length)) return;
  }
  throw new Error("Child session changed repeatedly while reparenting");
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }

  const { id } = await params;
  try {
    const filePath = await resolveSessionPath(id);
    if (!filePath) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    // Bulk clear must never kill work that started after the client's check, so
    // the running test that decides the deletion lives here, not in the browser.
    // 판정과 예약은 rpc 레지스트리 안에서 한 번에 끝난다. 아래의 자식 재부모화와
    // 파일 삭제 전에 예약이 서므로, 그 뒤에 도착한 명령도 같은 id의 재기동도 거부된다.
    const skipRunning = new URL(req.url).searchParams.get("skipRunning") === "1";
    const deletion = beginGuardedSessionDeletion(id, { onlyWhenIdle: skipRunning });
    if (!deletion.reserved) {
      return NextResponse.json({ error: "Session is running", running: true }, { status: 409 });
    }

    try {
      const dir = dirname(filePath);
      await withFileLock(join(dir, ".reparent"), async () => {
        const parent = readSessionHeader(filePath)?.parentSession;
        const target = sessionPathKey(filePath);
        const buffer = Buffer.allocUnsafe(64 * 1024);
        for (const file of await readdir(dir, { withFileTypes: true })) {
          const path = join(dir, file.name);
          if (!file.isFile() || !file.name.endsWith(".jsonl") || sessionPathKey(path) === target) continue;
          await reparentChild(path, target, parent, buffer);
        }
      });
      await getRpcSession(id)?.shutdown("session-deleted");
      await unlink(filePath);
      invalidateSessionPathCache(id);
      invalidateSessionListCache();
    } finally {
      // 예약을 잡은 뒤의 모든 단계가 이 안에 있다. 헤더 읽기처럼 삭제 이전
      // 단계에서 실패해도 세션은 계속 쓰여야 하므로 예약은 반드시 풀린다.
      deletion.release();
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
