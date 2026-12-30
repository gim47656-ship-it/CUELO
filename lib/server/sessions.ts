import { SessionManager } from "@oh-my-pi/pi-coding-agent";
import { readColdTransiently } from "@oh-my-pi/pi-coding-agent/session/cold-store";
import { CURRENT_SESSION_VERSION, type FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { normalizeAssistantMessage } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { parseJsonlLenient } from "@oh-my-pi/pi-utils";
import { acquireFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { unlinkSync } from "node:fs";
import { access, open, readdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readHistory, type View } from "../../native/server/engine";
import { NextResponse } from "next/server";
import {
  beginGuardedSessionDeletion, closeSessionForDeletion, getRpcSession,
  getRpcSessionInfos, getRunningRpcSessionIds, type AgentSessionWrapper,
} from "../rpc-manager";
import {
  attachSessionProjectInfo, briefSessionContext, buildSessionContextWithUsage, invalidateSessionListCache,
  invalidateSessionPathCache, isCurrentSessionPath, listAllSessions, mergeSessionLists, readSessionHeader,
  resolveSessionIdByPath, resolveSessionPath,
} from "../session-reader";
import { fileVersion } from "../file-version";
import { LARGE_SESSION_FILE_BYTES, sessionResponseCache, taggedJson } from "../session-response-cache";
import { sessionPathKey } from "../session-path";
import { publishSessionRewrite } from "../session-rewrite";
import { readArchivedIds, setSessionArchived } from "../session-archive";
import { compressedJson } from "../compressed-json";
import { projectTreeForResponse } from "../project-tree";
import { computeSessionTotalActiveMs } from "../session-timing";
import { requestPreview } from "../request-preview";
import { hasRecordedTokens } from "../recorded-tokens";
import { readTranscriptTail } from "../transcript-scan/lines";
import type { SessionEntry, SessionInfo } from "../types";
import type { SessionTokenReading } from "../api-types";

// Rust owns the transaction. Keep the live SDK handles and potentially very
// large transcript strings in this request's JS heap, never in global slots.
export class HistoryIO {
  private live?: AgentSessionWrapper;
  private opened?: SessionManager;
  private fullTranscript?: { key: string; serialize: () => string };
  private rewrite?: { path: string; target: string; parent?: string; buffer: Buffer };

  constructor(private readonly req: Request, private readonly id: string) {}

  async rows(force: boolean) {
    const [disk, active] = await Promise.all([listAllSessions({ force }), attachSessionProjectInfo(getRpcSessionInfos())]);
    return mergeSessionLists(disk, active);
  }

  archived() { return readArchivedIds(); }
  headline(row: SessionInfo) {
    // Restore the request from the complete envelope before shortening the visible text.
    const text = requestPreview(row.firstMessage);
    if (text.length <= 200 && text === row.firstMessage) return row;
    return { ...row, firstMessage: text.length > 200 ? text.slice(0, 200).replace(/[\uD800-\uDBFF]$/, "") + "…" : text };
  }
  listing(sessions: SessionInfo[], partial: boolean) {
    return compressedJson(this.req, { sessions, runningSessionIds: getRunningRpcSessionIds(), ...(partial && { partial }) },
      { headers: { "Cache-Control": "no-store" } });
  }

  attach() {
    const rpc = getRpcSession(this.id);
    this.live = rpc?.isAlive() ? rpc : undefined;
    return this.live !== undefined;
  }
  locate() { return resolveSessionPath(this.id); }
  path() { return this.live?.sessionFile || this.live?.inner.sessionManager.getSessionFile(); }
  private requireOwner(path: string, fd?: number) {
    const header = readSessionHeader(fd ?? path);
    const id = this.live ? this.live.inner.sessionManager.getHeader()?.id : this.id;
    if (!header || header.id !== id || (!this.live && !isCurrentSessionPath(this.id, path))) {
      throw new Error("Session file ownership changed");
    }
    return header;
  }
  async exists(path: string) {
    if (!await access(path).then(() => true, () => false)) return false;
    this.requireOwner(path);
    return true;
  }
  async state() {
    return NextResponse.json(this.live ? { running: true, state: await this.live.send({ type: "get_state" }) } : { running: false });
  }
  async open(path: string) {
    this.requireOwner(path);
    const sm = await SessionManager.open(path);
    if (sm.getSessionId() !== this.id || !isCurrentSessionPath(this.id, path)) {
      await sm.close();
      throw new Error("Session file ownership changed");
    }
    this.opened = sm;
  }
  async close() { await this.opened?.close(); }
  private manager() {
    const sm = this.live?.inner.sessionManager ?? this.opened;
    if (!sm) throw new Error("No open session");
    return sm;
  }

  async tokenReading(after: string | null, path?: string): Promise<SessionTokenReading | null> {
    if (path) {
      const reading = await this.recordedInterval(path, after);
      if (reading !== undefined) return reading;
      // Let the SDK migrate legacy, unindexed or malformed logs as it does on open.
      await this.open(path);
    }
    const interval = new TokenInterval(after);
    interval.scan(this.manager().getEntriesView(), false);
    return interval.result();
  }

  private async recordedInterval(path: string, after: string | null) {
    const file = await open(path, "r");
    try {
      const snapshot = await file.stat();
      if (this.requireOwner(path, file.fd).version !== CURRENT_SESSION_VERSION) return;
      const interval = new TokenInterval(after);
      for await (const block of readTranscriptTail(file, snapshot.size, this.req.signal)) {
        let damaged = false;
        const entries = parseJsonlLenient<FileEntry>(block.toString("utf8"), { onMalformedRecord: () => { damaged = true; } });
        if (damaged || entries.some(entry => entry?.type === "message" && !entry.id)) return;
        if (interval.scan(entries, true)) break;
      }
      if (fileVersion(snapshot) !== fileVersion(await stat(path))) throw new Error("Session changed during token measurement");
      this.requireOwner(path);
      return interval.result();
    } finally {
      await file.close();
    }
  }

  async version(path: string) {
    const stats = await stat(path).catch(() => null);
    return stats && stats.size >= LARGE_SESSION_FILE_BYTES ? fileVersion(stats) : null;
  }
  key(path: string, flags: Record<string, boolean>) {
    return { path, cacheKey: sessionResponseCache.key(this.id, path, flags) };
  }
  async cached(key: ReturnType<HistoryIO["key"]>, version: string) {
    const ready = sessionResponseCache.preparation(key.cacheKey, version);
    if (ready) {
      await ready;
      if (await this.version(key.path) !== version) return null;
    }
    const response = await sessionResponseCache.lookup(this.req, key.cacheKey, version);
    if (response) this.requireOwner(key.path);
    return response;
  }
  store(key: ReturnType<HistoryIO["key"]>, filePath: string, version: string, json: string) {
    const target = { sessionId: this.id, filePath, version };
    return sessionResponseCache.store(this.req, key.cacheKey, target, json, this.fullTranscript);
  }
  reply(json: string) { return taggedJson(this.req, json); }

  async context(flags: Record<string, boolean>, leafId?: string) {
    const sm = this.manager();
    const entries = sm.getEntries() as unknown as SessionEntry[];
    const { context, contextUsage } = await buildSessionContextWithUsage(entries, leafId, { ...flags, cwd: sm.getCwd() });
    return readColdTransiently(() => compressedJson(this.req, { context, ...(contextUsage ? { contextUsage } : {}) }));
  }

  async snapshot(path: string, flags: Record<string, boolean>) {
    const sm = this.manager();
    const filePath = this.live?.sessionFile || sm.getSessionFile() || path;
    // These are the original, lazily hydrated SDK entries, not a JSON copy.
    const entries = sm.getEntries() as unknown as SessionEntry[];
    const leafId = sm.getLeafId();
    const tree = projectTreeForResponse(entries, id => sm.getLabel(id));
    const { context, contextUsage, catalogFailed } = await buildSessionContextWithUsage(entries, leafId, { ...flags, brief: false, cwd: sm.getCwd() });
    const totalActiveMs = computeSessionTotalActiveMs(entries);
    const header = sm.getHeader();
    const parentSessionId = header?.parentSession ? await resolveSessionIdByPath(header.parentSession) : undefined;
    const after = filePath ? await stat(filePath).catch(() => null) : null;
    const modified = after?.mtime.toISOString() ?? header?.timestamp ?? new Date().toISOString();
    const json = readColdTransiently(() => {
      const content = context.messages.find((m) => m.role === "user")?.content;
      const firstText = typeof content === "string" ? content : Array.isArray(content)
        ? content.filter((block) => block.type === "text").map((block) => block.text).join("\n") : "";
      const info = header ? {
        path: filePath, id: header.id, cwd: header.cwd ?? "", name: sm.getSessionName(), created: header.timestamp,
        modified, messageCount: context.messages.length, firstMessage: requestPreview(firstText) || "(no messages)",
        parentSessionId, transient: !after,
      } : null;
      const body = { sessionId: this.id, filePath, info, leafId, tree, context, totalActiveMs, ...(contextUsage ? { contextUsage } : {}) };
      const shown = flags.brief ? briefSessionContext(context) : context;
      if (shown === context) return JSON.stringify(body);
      // Only the engine's stable, complete, stopped-file path calls store.
      // Keep the full projection in this request until that decision is made.
      if (!this.live) this.fullTranscript = {
        key: sessionResponseCache.key(this.id, path, { ...flags, brief: false }),
        serialize: () => readColdTransiently(() => JSON.stringify(body)),
      };
      return JSON.stringify({ ...body, context: shown });
    });
    return { json, complete: !!after && !catalogFailed };
  }

  async renameLive(name: string) {
    if (!this.live) throw new Error("No live session");
    await this.live.send({ type: "set_session_name", name });
  }
  async rename(name: string) {
    const sm = this.manager();
    const path = sm.getSessionFile();
    if (!path) throw new Error("Session file missing");
    this.requireOwner(path);
    await sm.setSessionName(name, "user");
  }
  archive(path: string, archived: boolean) {
    // The registry key is the header id, not an alias sent by a client.
    setSessionArchived(this.requireOwner(path).id, archived);
  }
  invalidate(filePath: string | undefined, removed: boolean) {
    if (removed) invalidateSessionPathCache(this.id);
    sessionResponseCache.invalidate({ sessionId: this.id, filePath });
    invalidateSessionListCache();
  }
  reserve(onlyWhenIdle: boolean) {
    const lease = beginGuardedSessionDeletion(this.id, { onlyWhenIdle });
    return lease.reserved ? lease : undefined;
  }
  lock(path: string) { return acquireFileLock(join(dirname(path), ".reparent")); }
  async siblings(path: string) {
    const dir = dirname(path);
    const target = sessionPathKey(path);
    this.rewrite = { path, target, parent: this.requireOwner(path).parentSession, buffer: Buffer.allocUnsafe(64 * 1024) };
    const files = await readdir(dir, { withFileTypes: true });
    return files.filter((f) => f.isFile() && f.name.endsWith(".jsonl")).map((f) => join(dir, f.name)).filter((p) => sessionPathKey(p) !== target);
  }
  private header(raw: Buffer) {
    if (!this.rewrite) throw new Error("No reparent operation");
    let start = 0;
    let end = raw.indexOf(10);
    try {
      let header = JSON.parse(raw.toString("utf8", start, end < 0 ? raw.length : end));
      if (header?.type === "title" && end >= 0) {
        start = end + 1;
        end = raw.indexOf(10, start);
        header = JSON.parse(raw.toString("utf8", start, end < 0 ? raw.length : end));
      }
      if (header?.type === "session" && typeof header.parentSession === "string" && sessionPathKey(header.parentSession) === this.rewrite.target) {
        header.parentSession = this.rewrite.parent;
        return { start, end, header, owner: this.rewrite.path };
      }
    } catch { /* Malformed files do not identify a child. */ }
  }
  async child(path: string) {
    if (!this.rewrite) throw new Error("No reparent operation");
    const { buffer } = this.rewrite;
    const file = await open(path, "r");
    try {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      return !!this.header(buffer.subarray(0, bytesRead));
    } finally { await file.close(); }
  }
  async reparent(path: string) {
    const raw = await readFile(path);
    const current = this.header(raw);
    if (!current) return true;
    const { header, start, end, owner } = current;
    // Never round-trip the transcript through UTF-8. It may contain damaged bytes.
    const bytes = Buffer.concat([raw.subarray(0, start), Buffer.from(JSON.stringify(header)), raw.subarray(end < 0 ? raw.length : end)]);
    return publishSessionRewrite(path, bytes, raw, () => this.requireOwner(owner));
  }
  shutdown() { return closeSessionForDeletion(this.id); }
  async remove(path: string) {
    try {
      // No event-loop gap between the final ownership check and unlink.
      this.requireOwner(path);
      unlinkSync(path);
    } catch (error) {
      // Closing a session that only ever held a draft already removes its file.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

// Append order survives compaction and branch switches. Stop at the most recent
// occurrence of the marker, without walking the older part of a stopped session.
class TokenInterval {
  private readonly reading = {
    after: "", at: Date.now(), counted: 0, missing: 0,
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0,
  };

  constructor(private readonly after: string | null) {}

  scan(entries: readonly FileEntry[], fromDisk: boolean) {
    const reading = this.reading;
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry.type !== "message" || entry.message.role !== "assistant") continue;
      if (this.after === null || entry.id === this.after) {
        reading.after = entry.id;
        return true;
      }
      if (fromDisk) normalizeAssistantMessage(entry.message);
      const usage = entry.message.usage;
      if (!hasRecordedTokens(usage)) {
        reading.missing++;
        continue;
      }
      reading.counted++;
      reading.input += usage.input;
      reading.output += usage.output;
      reading.cacheRead += usage.cacheRead;
      reading.cacheWrite += usage.cacheWrite;
    }
    return false;
  }

  result(): SessionTokenReading | null {
    const reading = this.reading;
    if (this.after && reading.after !== this.after) return null;
    reading.total = reading.input + reading.output + reading.cacheRead + reading.cacheWrite;
    return reading;
  }
}

export async function historyView(req: Request, id: string, view: View) {
  try {
    return await readHistory(new HistoryIO(req, id), req, view);
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
