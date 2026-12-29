import { SessionManager } from "@oh-my-pi/pi-coding-agent";
import { readColdTransiently } from "@oh-my-pi/pi-coding-agent/session/cold-store";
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
  attachSessionProjectInfo, buildSessionContextWithUsage, invalidateSessionListCache,
  invalidateSessionPathCache, isCurrentSessionPath, listAllSessions, mergeSessionLists, readSessionHeader,
  resolveSessionIdByPath, resolveSessionPath,
} from "../session-reader";
import { fileVersion, LARGE_SESSION_FILE_BYTES, sessionResponseCache, taggedJson } from "../session-response-cache";
import { sessionPathKey } from "../session-path";
import { publishSessionRewrite } from "../session-rewrite";
import { readArchivedIds, setSessionArchived } from "../session-archive";
import { compressedJson } from "../compressed-json";
import { projectTreeForResponse } from "../project-tree";
import { computeSessionTotalActiveMs } from "../session-timing";
import { skillExpansionToCommand } from "../slash-display";
import { getDocumentPromptUserMessage } from "../document-attachments";
import type { SessionEntry, SessionInfo } from "../types";
import type { SessionTokenReading } from "../api-types";

// Rust owns the transaction. Keep the live SDK handles and potentially very
// large transcript strings in this request's JS heap, never in global slots.
export class HistoryIO {
  private live?: AgentSessionWrapper;
  private opened?: SessionManager;
  private rewrite?: { path: string; target: string; parent?: string; buffer: Buffer };

  constructor(private readonly req: Request, private readonly id: string) {}

  async rows(force: boolean) {
    const [disk, active] = await Promise.all([listAllSessions({ force }), attachSessionProjectInfo(getRpcSessionInfos())]);
    return mergeSessionLists(disk, active);
  }

  archived() { return readArchivedIds(); }
  headline(row: SessionInfo) {
    // Parse the complete skill envelope before shortening the visible text.
    const text = skillExpansionToCommand(row.firstMessage) ?? row.firstMessage;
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
  private requireOwner(path: string) {
    const header = readSessionHeader(path);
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

  // Use the append order of this session, not the visible branch or the client's clock.
  // A compaction can hide old answers, and switching branches can expose them again.
  tokenReading(after: string | null): SessionTokenReading | null {
    const entries = this.manager().getEntriesView();
    const reading = {
      after: after ?? "", at: Date.now(), counted: 0, missing: 0,
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0,
    };
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry.type !== "message" || entry.message.role !== "assistant") continue;
      if (after === null || entry.id === after) {
        reading.after = entry.id;
        return reading;
      }
      const usage = entry.message.usage;
      // The SDK normalizes absent legacy usage to an all-zero record.
      if (!usage || usage.tokensMissing
        || ![usage.input, usage.output, usage.cacheRead, usage.cacheWrite].every(n => Number.isSafeInteger(n) && n >= 0)
        || !(usage.input || usage.output || usage.cacheRead || usage.cacheWrite)) {
        reading.missing++;
        continue;
      }
      reading.counted++;
      reading.input += usage.input;
      reading.output += usage.output;
      reading.cacheRead += usage.cacheRead;
      reading.cacheWrite += usage.cacheWrite;
      reading.total += usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
    }
    // A rewritten log without the marker cannot be treated as a fresh session.
    return after ? null : reading;
  }

  async version(path: string) {
    const stats = await stat(path).catch(() => null);
    return stats && stats.size >= LARGE_SESSION_FILE_BYTES ? fileVersion(stats) : null;
  }
  key(path: string, flags: Record<string, boolean>) {
    return { path, cacheKey: sessionResponseCache.key(this.id, path, flags) };
  }
  async cached(key: ReturnType<HistoryIO["key"]>, version: string) {
    const response = await sessionResponseCache.lookup(this.req, key.cacheKey, version);
    if (response) this.requireOwner(key.path);
    return response;
  }
  store(key: ReturnType<HistoryIO["key"]>, filePath: string, version: string, json: string) {
    return sessionResponseCache.store(this.req, key.cacheKey, { sessionId: this.id, filePath, version }, json);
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
    const { context, contextUsage, catalogFailed } = await buildSessionContextWithUsage(entries, leafId, { ...flags, cwd: sm.getCwd() });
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
        modified, messageCount: context.messages.length, firstMessage: getDocumentPromptUserMessage(firstText) || "(no messages)",
        parentSessionId, transient: !after,
      } : null;
      return JSON.stringify({ sessionId: this.id, filePath, info, leafId, tree, context, totalActiveMs, ...(contextUsage ? { contextUsage } : {}) });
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

export async function historyView(req: Request, id: string, view: View) {
  try {
    return await readHistory(new HistoryIO(req, id), req, view);
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
