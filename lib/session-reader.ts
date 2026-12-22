import {
  SessionManager,
  buildSessionContext as ompBuildSessionContext,
  getAgentDir,
} from "@oh-my-pi/pi-coding-agent";
import { Tokenizer, type AgentMessage as OmpAgentMessage } from "@oh-my-pi/pi-agent-core";
import { calculatePromptTokens, hasContextTokenUsage } from "@oh-my-pi/pi-agent-core/compaction";
import { closeSync, openSync, readSync } from "fs";
import { access, open, realpath, stat, type FileHandle } from "fs/promises";
import { processGlobal } from "./process-globals";
import { dirname, join, normalize as normalizePath, resolve, sep } from "path";
import type { AgentMessage, CompactedWork, SessionEntry, SessionHeader, SessionInfo, SessionContext, TrackerTodoRecords } from "./types";
import type { TodoPhase } from "./todo-state";
import { reduceDispatchRecord } from "./answer-status/dispatch";
import { readOpenRequest, type RequestItem } from "./answer-status/open-request";
import type { ContextUsage } from "./omp-types";
import type { SessionEntry as OmpSessionEntry, SessionInfo as OmpSessionInfo } from "@oh-my-pi/pi-coding-agent";
import { readColdTransiently } from "@oh-my-pi/pi-coding-agent/session/cold-store";
import { SESSION_EXIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { getLatestTodoPhasesFromEntries, getLatestTodoSnapshotIdentity, USER_TODO_EDIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { getOmpRuntime } from "./omp-runtime";
import { normalizeToolCalls } from "./normalize";
import { deferredToolImageText, getAssistantErrorMessage, isToolImageBlock } from "./message-display";
import { sessionPathKey } from "./session-path";
import { peekSessionProject, rememberPlainSessionProject, resolveProject, type SessionProjectGrouping } from "./worktree";
import { getDocumentPromptUserMessage } from "./document-attachments";
import { LIVE_TRANSCRIPT_MESSAGE_TYPE, parseLiveTranscriptContent, parseLiveTranscriptSpeaker } from "./live-types";
import { latestThinkingCeiling } from "./thinking-ceiling";
import { buildTranscriptRenderPlan, partitionTranscriptPlan } from "./transcript-plan";

export { getAgentDir };

/** Git environment overrides that can change which repository, git dir or work tree `rev-parse` reports. */
const GIT_DISCOVERY_ENV = [
  "GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM", "GIT_OBJECT_DIRECTORY",
] as const;

type DirVerdict = "clear" | "git";

/** `true` when the path exists, `false` when it is absent, `null` for any other failure. */
async function pathState(path: string): Promise<{ isDirectory: boolean } | false | null> {
  try {
    return { isDirectory: (await stat(path)).isDirectory() };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? false : null;
  }
}

/**
 * Whether `dir` can only ever leave `gitDir === commonDir` for any repository git might discover through it.
 * `.git` and a bare-style `HEAD` are tested independently, because an unusable `.git` directory can sit next to
 * the `HEAD` of a git dir git does accept. "clear" - no `HEAD`, and `.git` is absent or an ordinary directory
 * without `commondir` (whether git accepts it does not matter, so nothing about its contents is validated);
 * "git" - anything else (a `.git` file, `commondir`, a `HEAD`, an unreadable entry), which only git can judge.
 */
async function examineDir(dir: string): Promise<DirVerdict> {
  const [dotGit, head] = await Promise.all([pathState(join(dir, ".git")), pathState(join(dir, "HEAD"))]);
  if (head !== false || dotGit === null) return "git";
  if (dotGit === false) return "clear";
  return dotGit.isDirectory && await pathState(join(dir, ".git", "commondir")) === false ? "clear" : "git";
}

/**
 * True when `resolveProject(cwd)` is known to answer `{ projectRoot: cwd, isWorktree: false }` without
 * spawning git: no Git env override and every physical ancestor of `cwd` up to the root is "clear". Git
 * discovery stops at some ancestor it accepts, and linked-worktree top levels need `gitDir !== commonDir`,
 * which no "clear" ancestor can produce, whichever one git picks. Everything else (a `.git` file,
 * `commondir`, a bare-style `HEAD`, an unreadable entry, a missing cwd) returns false.
 */
async function isPlainProjectDir(cwd: string, verdicts: Map<string, Promise<DirVerdict>>): Promise<boolean> {
  if (GIT_DISCOVERY_ENV.some((name) => process.env[name] !== undefined)) return false;
  let dir: string;
  try {
    dir = await realpath(cwd); // a missing cwd rejects and lands in the catch
  } catch {
    return false;
  }
  for (;;) {
    let verdict = verdicts.get(dir);
    if (!verdict) {
      verdict = examineDir(dir);
      verdicts.set(dir, verdict);
    }
    if (await verdict === "git") return false;
    const parent = dirname(dir);
    if (parent === dir) return true;
    dir = parent;
  }
}

/** The ProjectInfo fields session grouping reads. Only a cold, provably plain directory skips `resolveProject`. */
async function sessionProject(cwd: string, verdicts: Map<string, Promise<DirVerdict>>): Promise<SessionProjectGrouping> {
  const cached = peekSessionProject(cwd);
  if (cached) return cached;
  if (await isPlainProjectDir(cwd, verdicts)) return rememberPlainSessionProject(cwd);
  return resolveProject(cwd);
}

/** `test_session` workspaces live under `<agentDir>/test-sessions/`; sessions opened there are trial runs. */
export function isTrialSessionCwd(cwd: string, agentDir: string = getAgentDir()): boolean {
  if (!cwd) return false;
  const root = resolve(agentDir, "test-sessions");
  const target = resolve(cwd);
  return target === root || target.startsWith(root + sep);
}

export async function attachSessionProjectInfo(sessions: SessionInfo[]): Promise<SessionInfo[]> {
  const uniqueCwds = [...new Set(sessions.map((s) => s.cwd).filter(Boolean))];
  const projectByCwd = new Map<string, SessionProjectGrouping>();
  const verdicts = new Map<string, Promise<DirVerdict>>();
  await Promise.all(uniqueCwds.map(async (cwd) => {
    projectByCwd.set(cwd, await sessionProject(cwd, verdicts));
  }));

  return sessions.map((session) => {
    const project = session.cwd ? projectByCwd.get(session.cwd) : undefined;
    return {
      ...session,
      projectRoot: project?.projectRoot ?? session.cwd,
      ...(project?.isWorktree && project.branch ? { worktreeBranch: project.branch } : {}),
      ...(isTrialSessionCwd(session.cwd) ? { trial: true } : {}),
    };
  });
}

export function mergeSessionLists(
  persistedSessions: SessionInfo[],
  supplementalSessions: SessionInfo[],
): SessionInfo[] {
  const byId = new Map(supplementalSessions.map((session) => [session.id, session]));
  // A disk scan is authoritative once the JSONL exists. In particular, this
  // replaces a transient registry snapshot without briefly rendering two rows.
  for (const session of persistedSessions) byId.set(session.id, session);
  return [...byId.values()].sort((a, b) => b.modified.localeCompare(a.modified));
}

const ACTIVITY_TAIL_CHUNK_BYTES = 64 * 1024;
const ACTIVITY_TAIL_MAX_BYTES = 8 * 1024 * 1024;

export interface SessionActivityTimes {
  beforeExit: string | null;
  conversation: string | null;
}

/** Read both the legacy list time and the latest conversation result in one backward scan. */
export async function readSessionActivity(filePath: string): Promise<SessionActivityTimes> {
  const activity: SessionActivityTimes = { beforeExit: null, conversation: null };
  const messages: AgentMessage[] = [];
  const timestamps: string[] = [];
  const finish = () => {
    messages.reverse();
    timestamps.reverse();
    const { main } = partitionTranscriptPlan(messages, buildTranscriptRenderPlan(messages));
    const imageResultTimes = new Map<string, number>();
    messages.forEach((message, index) => {
      if (message.role === "toolResult") imageResultTimes.set(message.toolCallId, Date.parse(timestamps[index]));
    });
    let latest = -Infinity;
    for (const item of main) {
      latest = Math.max(latest, Date.parse(timestamps[item.idx]));
      if (item.kind === "answer") {
        for (const block of item.blocks) {
          if (isToolImageBlock(block)) latest = Math.max(latest, imageResultTimes.get(block.toolImage.toolCallId) ?? -Infinity);
        }
      }
    }
    if (Number.isFinite(latest)) activity.conversation = new Date(latest).toISOString();
    return activity;
  };
  let file: FileHandle | undefined;
  try {
    file = await open(filePath, "r");
    let position = (await file.stat()).size;
    let tail = Buffer.alloc(0);
    let end = 0;
    let skippedExit = false;
    let beforeExitResolved = false;
    let bytesRead = 0;
    for (;;) {
      const newline = end > 0 ? tail.lastIndexOf(0x0a, end - 1) : -1;
      if (newline < 0 && position > 0) {
        if (bytesRead >= ACTIVITY_TAIL_MAX_BYTES) beforeExitResolved = true;
        const length = Math.min(Math.max(ACTIVITY_TAIL_CHUNK_BYTES, end), position);
        const chunk = Buffer.alloc(length);
        position -= length;
        await file.read(chunk, 0, length, position);
        tail = Buffer.concat([chunk, tail.subarray(0, end)]);
        end += length;
        bytesRead += length;
        continue;
      }
      const line = tail.toString("utf8", newline + 1, end).trim();
      end = Math.max(newline, 0);
      if (line) {
        let entry: SessionEntry | SessionHeader;
        try {
          entry = JSON.parse(line) as SessionEntry | SessionHeader;
        } catch {
          // A torn trailing append must not hide the complete result before it.
          beforeExitResolved = true;
          continue;
        }
        if (!entry || typeof entry !== "object") continue;
        if (!beforeExitResolved) {
          if (entry.type === "custom" && entry.customType === SESSION_EXIT_CUSTOM_TYPE) {
            skippedExit = true;
          } else {
            beforeExitResolved = true;
            if (skippedExit && Number.isFinite(Date.parse(entry.timestamp))) {
              activity.beforeExit = new Date(entry.timestamp).toISOString();
            }
          }
        }
        if (entry.type === "session") {
          if (Number.isFinite(Date.parse(entry.timestamp))) activity.conversation = new Date(entry.timestamp).toISOString();
          return finish();
        }
        const message = entryToUiMessage(entry, { deferThinking: true, deferToolResultImages: true });
        if (message && Number.isFinite(Date.parse(entry.timestamp))) {
          messages.push(message);
          timestamps.push(entry.timestamp);
          if (message.role === "user") return finish();
          // A plain latest answer has no later tool result to attach and no retry error to fold.
          if (message.role === "assistant" && !getAssistantErrorMessage(message)
            && !message.content.some((block) => block.type === "toolCall")
            && !messages.some((item) => item.role === "toolResult")
            && partitionTranscriptPlan([message], [{ kind: "message", idx: 0 }]).main.some((item) => item.kind === "answer")) {
            return finish();
          }
        }
      }
      if (newline < 0) return finish();
    }
  } catch {
    return activity;
  } finally {
    await file?.close();
  }
}

const NO_MESSAGES = "(no messages)";
/** The SDK's session listing reads only this much of each file (`SESSION_LIST_PREFIX_BYTES`). */
const SDK_LIST_PREFIX_BYTES = 4096;
const FIRST_MESSAGE_SCAN_CHUNK_BYTES = 64 * 1024;
const FIRST_MESSAGE_SCAN_MAX_BYTES = 1024 * 1024;
const USER_ROLE_MARKER = Buffer.from('"role":"user"');

function userMessageText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part
      && typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join(" ")
    .trim();
}

/**
 * The first user message of a session file, read past the SDK's 4 KB listing window.
 *
 * The SDK builds `firstMessage` and `messageCount` from the first 4 KB only. A session whose
 * head carries bulky records before the first prompt (title slot padding, memory recall, the
 * xd:// device notice) is then listed as "(no messages)" with zero messages, which also blocks
 * auto-naming. Reads forward line by line and stops at the first user message or 1 MB.
 */
export function readFirstUserMessage(filePath: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    let buffer = Buffer.allocUnsafe(FIRST_MESSAGE_SCAN_CHUNK_BYTES);
    let lineStart = 0;
    let read = 0;
    while (read < FIRST_MESSAGE_SCAN_MAX_BYTES) {
      if (read === buffer.length) {
        const larger = Buffer.allocUnsafe(Math.min(read * 2, FIRST_MESSAGE_SCAN_MAX_BYTES));
        buffer.copy(larger);
        buffer = larger;
      }
      const size = Math.min(FIRST_MESSAGE_SCAN_CHUNK_BYTES, buffer.length - read);
      const length = readSync(fd, buffer, read, size, read);
      if (length <= 0) break;
      let cursor = read;
      read += length;
      // Keep partial lines as bytes across reads. Only decode complete candidate records.
      const bytes = buffer.subarray(0, read);
      for (;;) {
        const end = bytes.indexOf(0x0a, cursor);
        if (end < 0) break;
        const start = lineStart;
        cursor = end + 1;
        lineStart = cursor;
        const line = bytes.subarray(start, end);
        if (!line.includes(USER_ROLE_MARKER)) continue;
        let entry: unknown;
        try {
          const text = line.toString("utf8");
          entry = JSON.parse(start === 0 && text.startsWith("\uFEFF") ? text.slice(1) : text);
        } catch {
          continue;
        }
        if (!entry || typeof entry !== "object" || !("type" in entry) || entry.type !== "message"
          || !("message" in entry)) continue;
        const message = entry.message;
        if (!message || typeof message !== "object" || !("role" in message) || message.role !== "user") continue;
        const text = userMessageText("content" in message ? message.content : undefined);
        if (text) return text;
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function sessionFirstMessage(session: OmpSessionInfo): string | null {
  if (session.firstMessage && session.firstMessage !== NO_MESSAGES) return session.firstMessage;
  if (!(session.size > SDK_LIST_PREFIX_BYTES)) return null;
  const mtime = session.modified instanceof Date ? session.modified : new Date(String(session.modified));
  const cache = globalThis.__ompSessionFirstMessageCache ??= new Map();
  const key = sessionPathKey(session.path);
  const cached = cache.get(key);
  if (cached && cached.mtimeMs === mtime.getTime() && cached.size === session.size) return cached.text;
  const text = readFirstUserMessage(session.path);
  cache.set(key, { mtimeMs: mtime.getTime(), size: session.size, text });
  return text;
}

async function sessionActivityTimes(session: OmpSessionInfo): Promise<Pick<SessionInfo, "modified" | "conversationModified">> {
  const mtime = session.modified instanceof Date ? session.modified : new Date(String(session.modified));
  const fallback = Number.isFinite(mtime.getTime()) ? mtime.toISOString() : String(session.modified);
  const cache = globalThis.__ompSessionActivityCache ??= new Map();
  const key = sessionPathKey(session.path);
  const cached = cache.get(key);
  let activity = cached?.mtimeMs === mtime.getTime() && cached.size === session.size ? cached.activity : undefined;
  if (!activity) {
    activity = await readSessionActivity(session.path);
    cache.set(key, { mtimeMs: mtime.getTime(), size: session.size, activity });
  }
  return {
    modified: activity.beforeExit ?? fallback,
    ...(activity.conversation ? { conversationModified: activity.conversation } : {}),
  };
}

async function loadAllSessions(): Promise<SessionInfo[]> {
  // Property access (not a bound import) so tests can stub SessionManager.listAll.
  const ompSessions: OmpSessionInfo[] = await SessionManager.listAll();
  const pathToId = new Map<string, string>();
  for (const s of ompSessions) pathToId.set(sessionPathKey(s.path), s.id);
  // Only scans fill these two caches, so a key the current scan did not list belongs to a deleted or moved file.
  for (const cache of [globalThis.__ompSessionActivityCache, globalThis.__ompSessionFirstMessageCache]) {
    if (cache) for (const key of cache.keys()) if (!pathToId.has(key)) cache.delete(key);
  }

  const sessions: SessionInfo[] = [];
  for (let start = 0; start < ompSessions.length; start += 8) {
    const batch = await Promise.all(ompSessions.slice(start, start + 8).map(async (s) => {
      cacheSessionPath(s.id, s.path);
      const firstMessage = sessionFirstMessage(s);
      return {
        path: s.path,
        id: s.id,
        cwd: s.cwd,
        name: s.title,
        created: s.created instanceof Date ? s.created.toISOString() : String(s.created),
        ...await sessionActivityTimes(s),
        // A user message found past the SDK window proves the session is not empty.
        messageCount: firstMessage ? Math.max(s.messageCount, 1) : s.messageCount,
        firstMessage: getDocumentPromptUserMessage(firstMessage ?? "") || NO_MESSAGES,
        parentSessionId: s.parentSessionPath ? pathToId.get(sessionPathKey(s.parentSessionPath)) : undefined,
        transient: false,
      };
    }));
    sessions.push(...batch);
  }
  return attachSessionProjectInfo(sessions);
}

export async function listAllSessions(options: { force?: boolean } = {}): Promise<SessionInfo[]> {
  if (options.force) invalidateSessionListCache();
  const generation = globalThis.__ompSessionListGeneration ?? 0;

  // Return cached result if still fresh (avoids re-scanning session files
  // and re-spawning git processes on every page load).
  if (globalThis.__ompSessionListCache && Date.now() - globalThis.__ompSessionListCache.ts < SESSION_LIST_CACHE_TTL_MS) {
    return globalThis.__ompSessionListCache.data;
  }

  // Coalescing dedup: concurrent callers share the same in-flight promise
  // only while it belongs to the current cache generation.
  if (globalThis.__ompSessionListPromise && globalThis.__ompSessionListPromiseGeneration === generation) {
    return globalThis.__ompSessionListPromise;
  }

  const loadPromise = loadAllSessions().then((data) => {
    // If a mutation invalidated this scan, make this caller join (or start) a
    // scan for the current generation. Returning the stale result here made a
    // refresh race indistinguishable from a successful refresh.
    if ((globalThis.__ompSessionListGeneration ?? 0) !== generation) {
      return listAllSessions();
    }
    globalThis.__ompSessionListCache = { data, ts: Date.now() };
    return data;
  });
  const trackedPromise = loadPromise.finally(() => {
    if (globalThis.__ompSessionListPromise === trackedPromise) {
      globalThis.__ompSessionListPromise = undefined;
      globalThis.__ompSessionListPromiseGeneration = undefined;
    }
  });

  globalThis.__ompSessionListPromise = trackedPromise;
  globalThis.__ompSessionListPromiseGeneration = generation;
  return trackedPromise;
}

// ============================================================================
// Session path caches, stored in globalThis for hot-reload safety.
// ============================================================================
const SESSION_LIST_CACHE_TTL_MS = 30_000;

export function invalidateSessionListCache(): void {
  globalThis.__ompSessionListGeneration = (globalThis.__ompSessionListGeneration ?? 0) + 1;
  globalThis.__ompSessionListCache = undefined;
}

function getPathCache(): Map<string, string> {
  return processGlobal("__ompSessionPathCache", () => new Map());
}

function getPathToIdCache(): Map<string, string> {
  return processGlobal("__ompPathToSessionIdCache", () => new Map());
}

export async function resolveSessionPath(sessionId: string): Promise<string | null> {
  const cached = getPathCache().get(sessionId);
  // A cached path can outlive its file: a transient session that was never
  // persisted, or one deleted behind our back. Trust the cache only while the
  // file is still there, and fall through to a rescan otherwise.
  if (cached && await access(cached).then(() => true, () => false)) return cached;
  // Another request may have re-registered this id while the probe was pending; only drop the entry we tested.
  if (cached && getPathCache().get(sessionId) === cached) invalidateSessionPathCache(sessionId);

  // Cache miss: scan all sessions to populate cache, then retry
  await listAllSessions();
  return getPathCache().get(sessionId) ?? null;
}

export async function resolveSessionIdByPath(filePath: string): Promise<string | undefined> {
  const pathKey = sessionPathKey(filePath);
  const cached = getPathToIdCache().get(pathKey);
  if (cached) return cached;

  await listAllSessions();
  return getPathToIdCache().get(pathKey);
}

export function cacheSessionPath(sessionId: string, filePath: string): void {
  const normalizedPath = normalizePath(filePath);
  const pathKey = sessionPathKey(normalizedPath);
  const pathCache = getPathCache();
  const reverseCache = getPathToIdCache();
  const previousPath = pathCache.get(sessionId);
  const previousPathKey = previousPath ? sessionPathKey(previousPath) : undefined;
  const previousSessionId = reverseCache.get(pathKey);
  const previousOwnerPath = previousSessionId ? pathCache.get(previousSessionId) : undefined;
  if (previousPathKey && previousPathKey !== pathKey && reverseCache.get(previousPathKey) === sessionId) {
    reverseCache.delete(previousPathKey);
  }
  if (
    previousSessionId &&
    previousSessionId !== sessionId &&
    previousOwnerPath &&
    sessionPathKey(previousOwnerPath) === pathKey
  ) {
    pathCache.delete(previousSessionId);
  }
  pathCache.set(sessionId, normalizedPath);
  reverseCache.set(pathKey, sessionId);
}

export function invalidateSessionPathCache(sessionId: string): void {
  const pathCache = getPathCache();
  const reverseCache = getPathToIdCache();
  const filePath = pathCache.get(sessionId);
  pathCache.delete(sessionId);
  const pathKey = filePath ? sessionPathKey(filePath) : undefined;
  if (pathKey && reverseCache.get(pathKey) === sessionId) {
    reverseCache.delete(pathKey);
  }
}

/** Current SDK files start with a padded `title` slot; the `session` header is the first other line. */
export function readSessionHeader(filePath: string): SessionHeader | null {
  const fd = openSync(filePath, "r");
  try {
    const maxHeaderBytes = 64 * 1024;
    const buffer = Buffer.allocUnsafe(maxHeaderBytes);
    let length = 0;
    let lineStart = 0;

    while (length < maxHeaderBytes) {
      const bytesRead = readSync(fd, buffer, length, maxHeaderBytes - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
      let newlineIndex = buffer.indexOf(0x0a, lineStart);
      while (newlineIndex !== -1 && newlineIndex < length) {
        const line = buffer.toString("utf8", lineStart, newlineIndex).trimEnd();
        lineStart = newlineIndex + 1;
        if (!line) return null;
        let entry: unknown;
        try {
          entry = JSON.parse(line);
        } catch {
          return null;
        }
        if (!entry || typeof entry !== "object" || !("type" in entry)) return null;
        if (entry.type !== "title") return entry.type === "session" ? (entry as SessionHeader) : null;
        newlineIndex = buffer.indexOf(0x0a, lineStart);
      }
    }

    if (length >= maxHeaderBytes) return null;
    const lastLine = buffer.toString("utf8", lineStart, length).trimEnd();
    if (!lastLine) return null;
    try {
      const header: unknown = JSON.parse(lastLine);
      return header && typeof header === "object" && "type" in header && header.type === "session" ? (header as SessionHeader) : null;
    } catch {
      return null;
    }
  } finally {
    closeSync(fd);
  }
}

export async function getSessionEntries(filePath: string): Promise<SessionEntry[]> {
  const manager = await SessionManager.open(filePath);
  try {
    // Cold getters hold their spill store independently of the append writer.
    return manager.getEntries() as unknown as SessionEntry[];
  } finally {
    await manager.close();
  }
}

/** What the branch walk reads: full entries and a streamed skinny index both carry it. */
export interface BranchLink {
  id: string;
  parentId?: string | null;
}

/**
 * Entries on the branch that ends at `leafId`, root-first.
 *
 * Corrupt or pre-fix files can contain parent cycles; stop at the first repeat
 * so loading a session is bounded.
 */
export function collectBranchPath<T extends BranchLink>(
  entries: readonly T[],
  byId: ReadonlyMap<string, T>,
  leafId?: string | null,
): T[] {
  if (leafId === null) return [];

  const leaf = (leafId ? byId.get(leafId) : undefined) ?? entries[entries.length - 1];
  if (!leaf) return [];

  const path: T[] = [];
  const seen = new Set<string>();
  let current: T | undefined = leaf;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    path.push(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return path.reverse();
}

/** What the compaction split reads; compaction entries carry `firstKeptEntryId`. */
export interface DisplayLink extends BranchLink {
  type: string;
  firstKeptEntryId?: string;
}

/**
 * Displayable entries for the chat window, in render order, plus the branch
 * entries the latest compaction hid from it.
 *
 * omp's `buildSessionContext` returns rendered messages but not the entry ids
 * behind them, and the browser needs those ids to fork and to navigate between
 * in-session branches. This mirrors omp's own live-chat transcript —
 * `{ transcript: true, collapseCompactedHistory: true }` — so the browser and
 * the TUI show the same thing: history replaced by the latest compaction is
 * elided, the summary renders at the compaction point, and everything kept or
 * newer follows.
 */
export function collectDisplayEntries<T extends DisplayLink>(
  path: T[],
): { displayed: T[]; hidden: T[] } {
  // Only the latest compaction on the path is active; earlier ones were
  // themselves superseded.
  let compactionIdx = -1;
  for (let i = path.length - 1; i >= 0; i--) {
    if (path[i].type === "compaction") {
      compactionIdx = i;
      break;
    }
  }
  if (compactionIdx === -1) return { displayed: path, hidden: [] };

  const compaction = path[compactionIdx];
  const kept: T[] = [];
  const hidden: T[] = [];
  let foundFirstKept = false;
  for (let i = 0; i < compactionIdx; i++) {
    if (path[i].id === compaction.firstKeptEntryId) foundFirstKept = true;
    (foundFirstKept ? kept : hidden).push(path[i]);
  }

  return { displayed: [...kept, compaction, ...path.slice(compactionIdx + 1)], hidden };
}

/**
 * The work the hidden history still owes the screen: dispatches, their run and
 * verdict records, and the last durable todo. Only this branch's hidden
 * entries are read, so nothing shown and nothing from another branch repeats.
 */
function collectCompactedWork(hidden: SessionEntry[], displayed: readonly RequestItem[], cwd: string | undefined): CompactedWork | null {
  const messages: AgentMessage[] = [];
  const items: RequestItem[] = [];
  let hasWork = false;
  for (const entry of hidden) {
    if (entry.type === "custom" && entry.customType === USER_TODO_EDIT_CUSTOM_TYPE) {
      const phases = (entry.data as { phases?: unknown } | undefined)?.phases;
      if (Array.isArray(phases)) items.push({ trackerTodo: phases });
      continue;
    }
    const message = entryToUiMessage(entry, {});
    if (message) items.push({ message, entryId: entry.id });
    const record = message ? reduceDispatchRecord(message) : null;
    if (!record) continue;
    // Consecutive turn boundaries say no more than one does.
    if (record.role === "user" && messages.at(-1)?.role === "user") continue;
    if (record.role !== "user") hasWork = true;
    messages.push(record);
  }
  const ompHidden = hidden as unknown as OmpSessionEntry[];
  // omp's tracker rehydrates the todo from these same durable records.
  const todoPhases = getLatestTodoSnapshotIdentity(ompHidden)
    ? getLatestTodoPhasesFromEntries(ompHidden) as TodoPhase[]
    : null;
  // Classify the full request across the cut, not a parser state to reconstruct in the browser.
  const openRequest = readOpenRequest(items, displayed, cwd);
  if (!hasWork && !todoPhases && !openRequest) return null;
  return { messages: hasWork ? messages : [], todoPhases, ...(openRequest ? { openRequest } : {}) };
}

/** `models.fallback ?? models.default` as the UI's `{ provider, modelId }` pair. */
function parseDefaultModel(models: Record<string, string>): { provider: string; modelId: string } | null {
  const selector = models.fallback ?? models.default;
  if (!selector) return null;
  const slash = selector.indexOf("/");
  if (slash <= 0) return null;
  return { provider: selector.slice(0, slash), modelId: selector.slice(slash + 1) };
}

type ContextOptions = { deferThinking?: boolean; deferToolResultImages?: boolean; omitBashTrace?: boolean; brief?: boolean; cwd?: string };
type OmpModelContext = ReturnType<typeof ompBuildSessionContext>;

function indexEntries(entries: SessionEntry[]): Map<string, SessionEntry> {
  const byId = new Map<string, SessionEntry>();
  for (const entry of entries) byId.set(entry.id, entry);
  return byId;
}

// The display reads only the branch settings (thinking level, models) from the
// omp model context; the usage estimate also reads its messages. Shake
// projection rewrites message content only, so the settings are the branch's.
function buildModelContext(entries: SessionEntry[], leafId: string | null | undefined, byId: Map<string, SessionEntry>): OmpModelContext {
  return ompBuildSessionContext(
    entries as unknown as OmpSessionEntry[],
    leafId,
    byId as unknown as Map<string, OmpSessionEntry>,
  );
}

export function buildSessionContext(
  entries: SessionEntry[],
  leafId?: string | null,
  /** `cwd`: the session working folder; the hidden open request's write paths resolve against it like the screen's cards. */
  options: ContextOptions = {},
): SessionContext {
  return readColdTransiently(() => {
    const byId = indexEntries(entries);
    const path = collectBranchPath(entries, byId, leafId);
    return projectSessionContext(path, options, buildModelContext(entries, leafId, byId));
  });
}

/**
 * The display context and the historical context usage from one omp context build.
 * `catalogFailed`: the model catalog could not be read, so `contextUsage` is missing
 * for a reason a session write would not change.
 */
export async function buildSessionContextWithUsage(
  entries: SessionEntry[],
  leafId: string | null | undefined,
  options: ContextOptions = {},
): Promise<{ context: SessionContext; contextUsage: ContextUsage | undefined; catalogFailed: boolean }> {
  const { context, path, modelContext } = readColdTransiently(() => {
    const byId = indexEntries(entries);
    const path = collectBranchPath(entries, byId, leafId);
    const modelContext = buildModelContext(entries, leafId, byId);
    return { context: projectSessionContext(path, options, modelContext), path, modelContext };
  });
  const usage = await estimateContextUsage(path, modelContext);
  return { context, contextUsage: usage ?? undefined, catalogFailed: usage === null };
}

function projectSessionContext(path: SessionEntry[], options: ContextOptions, ompCtx: OmpModelContext): SessionContext {
  // Convert the branch entries and their IDs together so fork/navigation
  // targets stay aligned with what the transcript renders.
  const { displayed, hidden } = collectDisplayEntries(path);
  const messages: AgentMessage[] = [];
  const entryIds: string[] = [];
  const workItems: RequestItem[] = [];
  for (const entry of displayed) {
    // A todo change no tool result records (`tool.todo` inside eval, `/todo`, `set_todos`): core keeps the
    // committed list only as this entry. It rides on the message shown before it, so request cards can
    // order it with the todo tool results around it without adding a transcript row.
    if (entry.type === "custom" && entry.customType === USER_TODO_EDIT_CUSTOM_TYPE) {
      const phases = (entry.data as { phases?: unknown } | undefined)?.phases;
      if (hidden.length > 0 && Array.isArray(phases)) workItems.push({ trackerTodo: phases });
      const last = messages.at(-1) as (AgentMessage & TrackerTodoRecords) | undefined;
      if (Array.isArray(phases) && last) {
        const carried: AgentMessage & TrackerTodoRecords = { ...last, trackerTodos: [...(last.trackerTodos ?? []), phases] };
        messages[messages.length - 1] = carried;
      }
      continue;
    }
    let m = entryToUiMessage(entry, options);
    if (options.omitBashTrace && m?.role === "toolResult" && m.toolName === "bash" && isRecord(m.details) && "trace" in m.details) {
      const { trace: _trace, ...details } = m.details;
      m = { ...m, details };
    }
    if (m) {
      if (hidden.length > 0) workItems.push({ message: m, entryId: entry.id });
      messages.push(capDisplayStrings(m) as AgentMessage);
      entryIds.push(entry.id);
    }
  }

  const shortened = options.brief === true && shortenOlderToolOutput(messages);
  return {
    messages,
    entryIds,
    ...(shortened ? { brief: true as const } : {}),
    thinkingLevel: ompCtx.thinkingLevel ?? "off",
    configuredThinkingLevel: ompCtx.configuredThinkingLevel ?? ompCtx.thinkingLevel ?? "off",
    thinkingCeiling: latestThinkingCeiling(path),
    model: parseDefaultModel(ompCtx.models),
    compactedWork: collectCompactedWork(hidden, workItems, options.cwd),
  };
}

type HistoricalAssistantMessage = Extract<OmpAgentMessage, { role: "assistant" }>;

function readContextSnapshot(message: OmpAgentMessage): Record<string, unknown> | undefined {
  if (!isRecord(message) || !("contextSnapshot" in message)) return undefined;
  return isRecord(message.contextSnapshot) ? message.contextSnapshot : undefined;
}

/**
 * Reconstruct the context usage recorded by omp for a historical session.
 *
 * A stopped session has no AgentSession wrapper, so there is no live stats
 * tracker to query. The latest successful assistant response carries the
 * provider's prompt-token snapshot; use it as the anchor and estimate only
 * messages appended after that response (for example, a pending tool result).
 */
export async function getHistoricalContextUsage(
  entries: SessionEntry[],
  leafId?: string | null,
): Promise<ContextUsage | undefined> {
  const byId = indexEntries(entries);
  const modelContext = readColdTransiently(() => buildModelContext(entries, leafId, byId));
  return (await estimateContextUsage(collectBranchPath(entries, byId, leafId), modelContext)) ?? undefined;
}

/** `null` when the model catalog could not be read; `undefined` when the session has no usage to report. */
async function estimateContextUsage(branch: SessionEntry[], ompContext: OmpModelContext): Promise<ContextUsage | undefined | null> {
  const modelSelector = parseDefaultModel(ompContext.models);
  if (!modelSelector) return undefined;

  let contextWindow: number;
  let tokenizer: Tokenizer;
  try {
    const { modelRegistry } = await getOmpRuntime();
    const model = modelRegistry.find(modelSelector.provider, modelSelector.modelId);
    const contextWindowValue = model?.contextWindow;
    if (typeof contextWindowValue !== "number" || !Number.isFinite(contextWindowValue) || contextWindowValue <= 0) return undefined;
    // omp 18 replaced the global token estimator with model-scoped `Tokenizer`
    // instances, so the tail below is counted with the catalog model's own
    // encoding. An unresolved model still yields the byte-based estimate the
    // global helper used to apply.
    contextWindow = contextWindowValue;
    tokenizer = new Tokenizer(model);
  } catch {
    return null;
  }

  return readColdTransiently(() => estimateHistoricalUsage(branch, ompContext.messages, tokenizer, contextWindow));
}

function estimateHistoricalUsage(
  branch: SessionEntry[], activeMessages: readonly OmpAgentMessage[], tokenizer: Tokenizer, contextWindow: number,
): ContextUsage | undefined {
  let latestCompactionIndex = -1;
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    if (branch[index].type === "compaction") {
      latestCompactionIndex = index;
      break;
    }
  }

  let anchor: HistoricalAssistantMessage | undefined;
  for (let index = branch.length - 1; index > latestCompactionIndex; index -= 1) {
    const entry = branch[index];
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    const assistant = entry.message as unknown as HistoricalAssistantMessage;
    const snapshot = readContextSnapshot(assistant);
    if (
      assistant.stopReason === "aborted"
      || assistant.stopReason === "error"
      || !assistant.usage
      || (!snapshot && !hasContextTokenUsage(assistant.usage))
    ) {
      continue;
    }
    anchor = assistant;
    break;
  }
  if (!anchor) return undefined;

  const snapshot = readContextSnapshot(anchor);
  const snapshotPromptTokens = snapshot?.promptTokens;
  const promptTokens = typeof snapshotPromptTokens === "number" && Number.isFinite(snapshotPromptTokens)
    ? snapshotPromptTokens
    : calculatePromptTokens(anchor.usage);

  if (!Number.isFinite(promptTokens) || promptTokens < 0) return undefined;

  let anchorIndex = -1;
  for (let index = activeMessages.length - 1; index >= 0; index -= 1) {
    const message = activeMessages[index];
    if (
      message === anchor
      || (
        message.role === "assistant"
        && message.timestamp === anchor.timestamp
      )
    ) {
      anchorIndex = index;
      break;
    }
  }

  let tailTokens = 0;
  if (anchorIndex >= 0) {
    for (let index = anchorIndex + 1; index < activeMessages.length; index += 1) {
      tailTokens += tokenizer.countMessage(activeMessages[index]);
    }
  }

  const tokens = Math.max(0, promptTokens + tailTokens);
  return {
    tokens,
    contextWindow,
    percent: (tokens / contextWindow) * 100,
  };
}

function parseEntryTimestamp(timestamp: string): number | undefined {
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function base64ImageInfo(block: unknown): { bytes: number; mime?: string } | null {
  if (!isRecord(block) || block.type !== "image") return null;

  let data: string | undefined;
  let mime: string | undefined;
  if (typeof block.data === "string") {
    data = block.data;
    mime = typeof block.mimeType === "string" ? block.mimeType : undefined;
  } else if (isRecord(block.source) && block.source.type === "base64" && typeof block.source.data === "string") {
    data = block.source.data;
    mime = typeof block.source.media_type === "string" ? block.source.media_type : undefined;
  }
  if (!data) return null;

  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return { bytes: Math.max(0, Math.floor(data.length * 3 / 4) - padding), mime };
}

function omitToolResultBase64Images(message: AgentMessage): AgentMessage {
  if (message.role !== "toolResult") return message;

  let omitted = 0;
  let bytes = 0;
  const mimes = new Set<string>();
  const content = message.content.filter((block) => {
    const image = base64ImageInfo(block);
    if (!image) return true;
    omitted += 1;
    bytes += image.bytes;
    if (image.mime) mimes.add(image.mime);
    return false;
  });
  if (omitted === 0) return message;

  content.push({ type: "text", text: deferredToolImageText(omitted, [...mimes], bytes) });
  return { ...message, content };
}

// Provider replay data (`providerPayload`, thinking/text signatures) is opaque
// ciphertext the provider needs on the next request; the browser never shows
// it. It was over 60% of one session's history payload and barely compresses,
// so the UI projection drops it. The session file and the live agent keep it.
export function omitOpaqueReplayData(message: AgentMessage): AgentMessage {
  if (message.role !== "assistant") return message;
  const { providerPayload: _payload, inputTransformations: _transformations, ...rest } = message as AgentMessage & {
    providerPayload?: unknown;
    inputTransformations?: unknown;
  };
  const content = message.content.map((block) => {
    if (!block || typeof block !== "object") return block;
    if (!("thinkingSignature" in block) && !("textSignature" in block)) return block;
    const { thinkingSignature: _thinking, textSignature: _text, ...kept } = block as typeof block & {
      thinkingSignature?: unknown;
      textSignature?: unknown;
    };
    return kept as typeof block;
  });
  return { ...rest, content } as AgentMessage;
}

// A live session's entries are the in-memory originals; omp caps oversized
// strings only when it writes them to the session file. Apply the same
// 500,000-character cap to the history payload so a live session cannot answer
// with hundreds of megabytes (an eval that inlines a font, say) that the browser
// fails to receive. Image payloads are left intact, and untouched nodes are
// returned as-is so file-loaded history allocates nothing.
const MAX_DISPLAY_STRING_CHARS = 500_000;
const DISPLAY_TRUNCATION_NOTICE = "\n\n[Session persistence truncated large content]";

// The first paint of an opened session shows only its end. Older tool calls and
// results keep their shape but lose long strings, which are most of the payload.
const BRIEF_FULL_MESSAGES = 40;
const BRIEF_STRING_CHARS = 200;

/** Shortens in place; whether anything was cut. */
function shortenOlderToolOutput(messages: AgentMessage[]): boolean {
  let shortened = false;
  for (let i = 0; i < messages.length - BRIEF_FULL_MESSAGES; i++) {
    const message = messages[i];
    let brief: unknown = message;
    if (message.role === "toolResult") {
      brief = capDisplayStrings(message, BRIEF_STRING_CHARS, "…");
    } else if (message.role === "assistant" && message.content.some((block) => block.type === "toolCall")) {
      const content = message.content.map((block) => block.type === "toolCall" ? capDisplayStrings(block, BRIEF_STRING_CHARS, "…") : block);
      if (content.some((block, index) => block !== message.content[index])) brief = { ...message, content };
    }
    if (brief === message) continue;
    messages[i] = brief as AgentMessage;
    shortened = true;
  }
  return shortened;
}

function capDisplayStrings(value: unknown, max = MAX_DISPLAY_STRING_CHARS, notice = DISPLAY_TRUNCATION_NOTICE): unknown {
  if (typeof value === "string") {
    if (value.length <= max || value.startsWith("data:image/")) return value;
    let kept = value.slice(0, max - notice.length);
    const last = kept.charCodeAt(kept.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) kept = kept.slice(0, -1);
    return kept + notice;
  }
  if (Array.isArray(value)) {
    let result: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      const capped = capDisplayStrings(value[i], max, notice);
      if (capped !== value[i]) {
        result ??= value.slice();
        result[i] = capped;
      }
    }
    return result ?? value;
  }
  if (!isRecord(value) || base64ImageInfo(value)) return value;
  let result: Record<string, unknown> | undefined;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    const capped = capDisplayStrings(value[key], max, notice);
    if (capped !== value[key]) {
      result ??= { ...value };
      result[key] = capped;
    }
  }
  return result ?? value;
}

// Convert a session entry on the active branch into a UI message.
// Returns null for entries that do not map to chat history (metadata, non-message types).
function entryToUiMessage(
  entry: SessionEntry,
  options: { deferThinking?: boolean; deferToolResultImages?: boolean },
): AgentMessage | null {
  switch (entry.type) {
    case "message": {
      // A historical leaf can display stowed records. Preserve ordinary
      // message identity; omitOpaqueReplayData already copies assistants.
      const source = entry.message;
      const stowed = (source.role === "user" || source.role === "toolResult") &&
        (Object.getOwnPropertyDescriptor(source, "content")?.get ||
          (source.role === "toolResult" && Object.getOwnPropertyDescriptor(source, "details")?.get));
      const snapshot = stowed ? { ...source } : source;
      const normalized = omitOpaqueReplayData(normalizeToolCalls(snapshot));
      const message = options.deferToolResultImages
        ? omitToolResultBase64Images(normalized)
        : normalized;
      if (!options.deferThinking || message.role !== "assistant") return message;
      return {
        ...message,
        content: message.content.map((block) => (
          block.type === "thinking" && block.thinking.trim() !== ""
            ? { ...block, thinking: "", deferred: true }
            : block
        )),
      };
    }
    case "compaction":
      return {
        role: "custom",
        customType: "compaction",
        content: entry.summary,
        display: true,
        details: {
          tokensBefore: entry.tokensBefore,
          firstKeptEntryId: entry.firstKeptEntryId,
        },
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    case "branch_summary":
      if (!entry.summary) return null;
      return {
        role: "user",
        content: `*The conversation briefly explored another branch and returned with this summary:*\n\n${entry.summary}`,
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    case "custom_message": {
      if (entry.customType === LIVE_TRANSCRIPT_MESSAGE_TYPE) {
        const transcript = parseLiveTranscriptContent(entry.content, entry.details);
        if (transcript?.role === "user") {
          return {
            role: "user",
            content: transcript.text,
            timestamp: parseEntryTimestamp(entry.timestamp),
          };
        }
        if (transcript?.role === "assistant") {
          const liveSpeaker = parseLiveTranscriptSpeaker(entry.details);
          return {
            role: "assistant",
            content: [{ type: "text", text: transcript.text }],
            model: "Codex Live",
            provider: "openai-codex",
            ...(liveSpeaker ? { liveSpeaker } : {}),
            stopReason: "stop",
            timestamp: parseEntryTimestamp(entry.timestamp),
          };
        }
      }
      return {
        role: "custom",
        customType: entry.customType,
        content: entry.content,
        display: entry.display,
        details: entry.details,
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    }
    default:
      return null;
  }
}
