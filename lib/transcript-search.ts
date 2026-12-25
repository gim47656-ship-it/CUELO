import { open } from "node:fs/promises";
import { collectBranchPath, collectDisplayEntries, type DisplayLink } from "./session-reader";
import { OPENAI_PERSISTENT_HEADER, stripSuperModeHeader, SUPER_MODE_MARKER, superModeTask } from "./harness-contracts/super-mode";
import { fileVersion } from "./session-response-cache";

/**
 * Bounded full-text search over saved session transcripts.
 *
 * The sessions directory can hold thousands of files and gigabytes of JSONL, so
 * a query scans newest-first and stops at a time, byte or result budget; the
 * caller reports which budget cut the scan short. Only user text and assistant
 * text blocks are searched - thinking, tool calls and tool output are the work
 * log, not the conversation. Hits inside history the current branch's latest
 * compaction replaced are left out: the chat window cannot show them, so a jump
 * would land nowhere. Other branches' hits are returned only for a session with
 * no hit on the current one.
 */

export interface TranscriptSearchSession {
  id: string;
  path: string;
  modified: string;
}

export interface TranscriptSearchHit {
  sessionId: string;
  entryId: string;
  role: "user" | "assistant";
  snippet: string;
  /** Offset of the match inside `snippet`, so the client can mark it. */
  matchStart: number;
  timestamp?: string;
}

export type TranscriptSearchTruncation = "time" | "bytes" | "results";

export interface TranscriptSearchResult {
  hits: TranscriptSearchHit[];
  scannedSessions: number;
  /** Failed reads are included in scannedSessions (attempts). */
  failedSessions: number;
  totalSessions: number;
  scannedBytes: number;
  /** Hits dropped because they sit in history the latest compaction replaced. */
  compactedHits: number;
  truncated: TranscriptSearchTruncation | null;
}

export interface TranscriptSearchLimits {
  maxMs: number;
  maxBytes: number;
  maxHits: number;
  maxHitsPerSession: number;
}

export const DEFAULT_TRANSCRIPT_SEARCH_LIMITS: TranscriptSearchLimits = {
  maxMs: 4_000,
  maxBytes: 768 * 1024 * 1024,
  maxHits: 50,
  maxHitsPerSession: 3,
};

export const TRANSCRIPT_SEARCH_MIN_QUERY = 2;
const READ_CHUNK_BYTES = 1024 * 1024;
const SNIPPET_BEFORE = 50;
const SNIPPET_AFTER = 90;

/** The searchable text of a user or assistant message: user strings and `text` blocks only. */
export function textOf(content: unknown, role: "user" | "assistant"): string {
  if (typeof content === "string") return role === "user" ? content : "";
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object" || !("type" in block) || block.type !== "text" || !("text" in block)) continue;
    if (typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n");
}

// The canonical view drops the autonomy preamble whole; keep its mode label.
function autonomyRequest(text: string): string {
  if (text.startsWith(SUPER_MODE_MARKER)) return text;
  const task = superModeTask(text);
  return task === text ? text : `${text.slice(0, text.indexOf("]") + 1)}\n${task}`;
}

// Keep the user's mode selection searchable, not the stock instructions that
// every such request repeats. Callers keep budgeting by the stored file.
export function searchableText({ role, text }: { role: "user" | "assistant"; text: string }): string {
  if (role !== "user") return text;
  if (!text.startsWith(SUPER_MODE_MARKER)) return autonomyRequest(text);
  const body = stripSuperModeHeader(text);
  if (!body.superMode) return text;
  const selection = text.startsWith(OPENAI_PERSISTENT_HEADER) ? "\n+persistent openai" : "";
  return `${SUPER_MODE_MARKER}${selection}${body.text ? `\n${autonomyRequest(body.text)}` : ""}`;
}

/** A single-line excerpt around the first case-insensitive match. */
export function buildSnippet(text: string, needle: string): { snippet: string; matchStart: number } | null {
  return snippetFor(text, needle.toLowerCase(), needle.length);
}

function snippetFor(text: string, folded: string, length: number): { snippet: string; matchStart: number } | null {
  const flat = text.replace(/\s+/g, " ").trim();
  const at = flat.toLowerCase().indexOf(folded);
  if (at < 0) return null;
  const start = Math.max(0, at - SNIPPET_BEFORE);
  const end = Math.min(flat.length, at + length + SNIPPET_AFTER);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < flat.length ? "…" : "";
  return { snippet: `${prefix}${flat.slice(start, end)}${suffix}`, matchStart: prefix.length + at - start };
}

interface FileScan {
  hits: TranscriptSearchHit[];
  stoppedBy: "time" | "bytes" | null;
  /** Matches the latest compaction on the current branch replaced. */
  compactedHits: number;
}

// During a search burst keep just the speech on each branch, never whole tool results.
// Account for the small object, id and timestamp even when a message is very short.
const CACHE_CHARS = 2 * 1024 * 1024;
const CACHE_FILES = 256;
const DEADLINE_CHECK_RECORDS = 256;
type Scope = "current" | "hidden" | "other";
type SearchLine = Pick<TranscriptSearchHit, "entryId" | "role" | "timestamp"> & { text: string; scope: Scope };
type Projection = { version: string; rows: SearchLine[]; size: number };
type Admission = { files: number; chars: number };
const projections = new Map<string, Projection>();
let cachedChars = 0;

function forget(path: string) {
  const old = projections.get(path);
  if (old) cachedChars -= old.size;
  projections.delete(path);
}

// Give the newest sessions first choice. Otherwise every later miss can evict
// the very next file in the next newest-first pass through a large archive.
function remember(path: string, view: Projection, remaining: Admission) {
  if (!remaining.files || view.size > remaining.chars) return;
  remaining.files--;
  remaining.chars -= view.size;
  forget(path);
  projections.set(path, view);
  cachedChars += view.size;
  for (const key of projections.keys()) {
    if (cachedChars <= CACHE_CHARS && projections.size <= CACHE_FILES) break;
    forget(key);
  }
}

type Link = DisplayLink & { activeLeafId?: string | null };

/** The tree link of one record; null for the session header and damaged lines. */
function linkOf(raw: string, onText: (row: SearchLine) => void): Link | null {
  let entry: unknown;
  try {
    entry = JSON.parse(raw);
  } catch {
    // A torn line is skipped like the session reader skips it.
    return null;
  }
  if (!entry || typeof entry !== "object" || !("type" in entry) || !("id" in entry)) return null;
  const { type, id } = entry;
  if (typeof type !== "string" || type === "session" || typeof id !== "string") return null;
  const parentId = "parentId" in entry && typeof entry.parentId === "string" ? entry.parentId : null;
  const link: Link = { type, id, parentId };
  if ("firstKeptEntryId" in entry && typeof entry.firstKeptEntryId === "string") link.firstKeptEntryId = entry.firstKeptEntryId;
  if ("activeLeafId" in entry && (entry.activeLeafId === null || typeof entry.activeLeafId === "string")) {
    link.activeLeafId = entry.activeLeafId;
  }
  if (type !== "message") return link;
  if (!("message" in entry)) return null;
  const message = entry.message;
  if (!message || typeof message !== "object" || !("role" in message) || typeof message.role !== "string" || !message.role) return null;
  const role = message.role;
  // Other SDK message kinds, such as bashExecution, need not have content.
  if (role !== "user" && role !== "assistant" && role !== "toolResult") return link;
  if (!("content" in message) || (typeof message.content !== "string" && !Array.isArray(message.content))) return null;
  if (role === "toolResult") return link;
  const text = searchableText({ role, text: textOf(message.content, role) });
  if (text) onText({
    entryId: id, role, text, scope: "other",
    ...("timestamp" in entry && typeof entry.timestamp === "string" ? { timestamp: entry.timestamp } : {}),
  });
  return link;
}

function branchScopes(links: Link[]) {
  const branch = collectBranchPath(links, new Map(links.map((link) => [link.id, link])), links.at(-1)?.activeLeafId);
  const { displayed, hidden } = collectDisplayEntries(branch);
  const scopes = new Map<string, Scope>();
  for (const { id } of hidden) scopes.set(id, "hidden");
  for (const { id } of displayed) scopes.set(id, "current");
  return scopes;
}

async function scanFile(
  session: TranscriptSearchSession,
  needle: string,
  folded: string,
  limits: TranscriptSearchLimits,
  deadline: number,
  result: TranscriptSearchResult,
  admission: Admission,
  now: () => number,
): Promise<FileScan> {
  const unchecked: FileScan = { hits: [], stoppedBy: "time", compactedHits: 0 };
  const matches: (TranscriptSearchHit & { scope: Scope })[] = [];
  const match = ({ entryId, role, text, timestamp, scope }: SearchLine) => {
    const excerpt = snippetFor(text, folded, needle.length);
    if (!excerpt) return false;
    matches.push({ sessionId: session.id, entryId, role, scope, ...excerpt, ...(timestamp !== undefined ? { timestamp } : {}) });
    return true;
  };
  let stoppedBy: FileScan["stoppedBy"] = null;
  const finish = (): FileScan => {
    if (now() >= deadline) return unchecked;
    const current: TranscriptSearchHit[] = [], other: TranscriptSearchHit[] = [];
    let compactedHits = 0;
    for (let i = 0; i < matches.length; i++) {
      if (i % DEADLINE_CHECK_RECORDS === 0 && now() >= deadline) return unchecked;
      const { scope, ...hit } = matches[i];
      if (scope === "hidden") compactedHits++;
      else {
        const list = scope === "current" ? current : other;
        if (list.length < limits.maxHitsPerSession) list.push(hit);
      }
    }
    return { hits: current.length ? current : other, stoppedBy, compactedHits };
  };
  const handle = await open(session.path, "r");
  try {
    const before = await handle.stat();
    const version = fileVersion(before);
    const cached = projections.get(session.path);
    if (cached && cached.version !== version) forget(session.path);
    if (cached?.version === version && before.size <= limits.maxBytes - result.scannedBytes) {
      // Charge the same logical bytes as a cold scan. A smaller budget must
      // still get the same complete-line prefix as a first visit.
      result.scannedBytes += before.size;
      remember(session.path, cached, admission);
      // Only cached rows already know their branch. Compacted hits still count after the visible quota.
      let visible = 0;
      for (let i = 0; i < cached.rows.length; i++) {
        if (i % DEADLINE_CHECK_RECORDS === 0 && now() >= deadline) return unchecked;
        const row = cached.rows[i];
        if (visible >= limits.maxHitsPerSession && row.scope !== "hidden") continue;
        if (match(row) && row.scope === "current") visible++;
      }
      return finish();
    }
    const links: Link[] = [];
    const rows: SearchLine[] = [];
    let size = session.path.length;
    const capacity = admission.files ? admission.chars : 0;
    const capture = (row: SearchLine) => {
      match(row);
      if (size > capacity) return;
      size += 96 + row.text.length + row.entryId.length + (row.timestamp?.length ?? 0);
      if (size <= capacity) rows.push(row);
      else rows.length = 0;
    };
    const visit = (line: string) => {
      const link = linkOf(line, capture);
      if (link) links.push(link);
    };
    const buffer = Buffer.alloc(Math.min(READ_CHUNK_BYTES, limits.maxBytes - result.scannedBytes));
    const decoder = new TextDecoder();
    let lines = 0;
    let position = 0;
    let pending = "";
    for (;;) {
      if (now() >= deadline) {
        stoppedBy = "time";
        break;
      }
      const remaining = limits.maxBytes - result.scannedBytes;
      if (remaining <= 0 && position < (await handle.stat()).size) {
        stoppedBy = "bytes";
        break;
      }
      const { bytesRead } = remaining > 0
        ? await handle.read(buffer, 0, Math.min(buffer.length, remaining), position)
        : { bytesRead: 0 };
      if (!bytesRead) {
        pending += decoder.decode();
        if (pending) visit(pending);
        break;
      }
      result.scannedBytes += bytesRead;
      const chunk = pending + decoder.decode(buffer.subarray(0, bytesRead), { stream: true });
      let start = 0;
      for (let end = chunk.indexOf("\n", pending.length); end >= 0; end = chunk.indexOf("\n", start)) {
        if (lines++ % DEADLINE_CHECK_RECORDS === 0 && now() >= deadline) return unchecked;
        visit(chunk.slice(start, end));
        start = end + 1;
      }
      pending = chunk.slice(start);
      position += bytesRead;
    }
    if (stoppedBy === "time" || now() >= deadline) return unchecked;
    const scopes = branchScopes(links);
    if (now() >= deadline) return unchecked;
    for (const hit of matches) hit.scope = scopes.get(hit.entryId) ?? "other";
    if (!stoppedBy && size <= capacity && position === before.size && fileVersion(await handle.stat()) === version) {
      for (const row of rows) row.scope = scopes.get(row.entryId) ?? "other";
      remember(session.path, { version, size, rows }, admission);
    }
    return finish();
  } finally {
    await handle.close();
  }
}

export async function searchTranscripts(
  sessions: readonly TranscriptSearchSession[],
  query: string,
  limits: TranscriptSearchLimits = DEFAULT_TRANSCRIPT_SEARCH_LIMITS,
  now: () => number = Date.now,
): Promise<TranscriptSearchResult> {
  const needle = query.trim();
  const result: TranscriptSearchResult = {
    hits: [],
    scannedSessions: 0,
    failedSessions: 0,
    totalSessions: sessions.length,
    scannedBytes: 0,
    compactedHits: 0,
    truncated: null,
  };
  if (needle.length < TRANSCRIPT_SEARCH_MIN_QUERY) return result;
  const folded = needle.toLowerCase();
  const deadline = now() + limits.maxMs;
  const admission = { files: CACHE_FILES, chars: CACHE_CHARS };
  const ordered = [...sessions].sort((a, b) => Date.parse(b.modified) - Date.parse(a.modified));
  for (const session of ordered) {
    if (result.hits.length >= limits.maxHits) {
      result.truncated = "results";
      break;
    }
    if (now() >= deadline) {
      result.truncated = "time";
      break;
    }
    const bytesLeft = limits.maxBytes - result.scannedBytes;
    if (bytesLeft <= 0) {
      result.truncated = "bytes";
      break;
    }
    result.scannedSessions += 1;
    let scan: FileScan;
    try {
      scan = await scanFile(session, needle, folded, limits, deadline, result, admission, now);
    } catch {
      result.failedSessions += 1;
      continue;
    }
    result.compactedHits += scan.compactedHits;
    for (const hit of scan.hits) {
      if (result.hits.length >= limits.maxHits) {
        result.truncated = "results";
        break;
      }
      result.hits.push(hit);
    }
    if (scan.stoppedBy) {
      // A partly read file still counts as scanned; the budget that cut it is reported.
      result.truncated = scan.stoppedBy;
      break;
    }
  }
  return result;
}
