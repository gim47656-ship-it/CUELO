import { open } from "node:fs/promises";
import { collectBranchPath, collectDisplayEntries, type DisplayLink } from "./session-reader";
import { OPENAI_PERSISTENT_HEADER, stripSuperModeHeader, SUPER_MODE_MARKER, superModeTask } from "./harness-contracts/super-mode";
import { fileVersion } from "./session-response-cache";
import { SearchRecords } from "./transcript-scan";
import {
  assignScopes, beginFile, excerpts, excerptText, literalFilter, newestFirst, projectionLimit,
  publishHits, readSize, selectHits, speechBatch,
  type Excerpt, type Scope,
} from "./native/query";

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
  const [match] = excerpts([text], [needle.toLowerCase()], needle.length);
  return match ? excerptText(text, match) : null;
}

interface FileScan {
  hits: TranscriptSearchHit[];
  stoppedBy: "time" | "bytes" | null;
  /** Matches the latest compaction on the current branch replaced. */
  compactedHits: number;
}

// Retain only speech and its resolved branch scope, never tool payloads or queries.
// The newest sessions one search reaches before its byte limit fit, so a repeated search
// does not read them again. 16 Mi characters take 32 MiB when the text needs UTF-16.
const CACHE_CHARS = 16 * 1024 * 1024;
const CACHE_FILES = 1024;
const DEADLINE_CHECK_RECORDS = 256;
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

type Link = DisplayLink & { activeLeafId?: string | null; scope: Scope; ordinal: number };

/** The tree link of one record; null for the session header and damaged lines. */
function linkOf(entry: unknown, ordinal: number, onText: (row: SearchLine) => void): Link | null {
  if (!entry || typeof entry !== "object" || !("type" in entry) || !("id" in entry)) return null;
  const { type, id } = entry;
  if (typeof type !== "string" || type === "session" || typeof id !== "string") return null;
  const parentId = "parentId" in entry && typeof entry.parentId === "string" ? entry.parentId : null;
  const link: Link = { type, id, parentId, scope: "other", ordinal };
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

/** The SDK string map handles duplicate and opaque ids. The same ordinal
 * walk classifies search rows and supplies the root-first recall path. */
export function branchScopes<T extends Link>(links: T[], path?: T[]) {
  const byId = new Map<string, T>();
  for (const link of links) byId.set(link.id, link);
  if (assignScopes(links, byId, path)) return byId;
  const branch = collectBranchPath(links, byId, links.at(-1)?.activeLeafId);
  if (path) for (const node of branch) path.push(node);
  const { displayed, hidden } = collectDisplayEntries(branch);
  // The branch contains the indexed links themselves. Reuse that index
  // instead of allocating another map for every non-searchable entry.
  for (const link of hidden) link.scope = "hidden";
  for (const link of displayed) link.scope = "current";
  return byId;
}

async function scanFile(
  session: TranscriptSearchSession,
  needle: string,
  folded: string,
  filter: ReturnType<typeof literalFilter>,
  limits: TranscriptSearchLimits,
  expired: () => boolean,
  result: TranscriptSearchResult,
  admission: Admission,
  signal?: AbortSignal,
): Promise<FileScan> {
  const unchecked: FileScan = { hits: [], stoppedBy: "time", compactedHits: 0 };
  type Match = { scope: Scope; row: SearchLine; span?: Excerpt | ReturnType<typeof excerptText> };
  const matches: Match[] = [];
  let size = session.path.length;
  const capacity = projectionLimit(admission.chars, admission.files);
  let cold = false;
  let visible = 0;
  const batch = speechBatch<SearchLine>([folded], needle.length, (row, match) => {
    const { scope } = row;
    if (!cold && scope !== "hidden" && visible >= limits.maxHitsPerSession) return;
    if (scope === "current") visible++;
    // Never pin a streaming file's entire speech just to defer rendering.
    if (cold && size > capacity) {
      const span = excerptText(row.text, match);
      row.text = "";
      matches.push({ scope, row, span });
    } else {
      matches.push({ scope, row, span: match });
    }
  });
  function consider(row: SearchLine) {
    if (filter && !filter.pattern.test(row.text)) return;
    if (filter?.exact && (!cold || size <= capacity)) {
      // No position is needed for compacted or over-quota matches. Resolve
      // the excerpt offsets in one batch after branch selection instead.
      if (row.scope === "current") visible++;
      matches.push({ scope: row.scope, row });
    } else {
      batch.add(row);
    }
  }
  let stoppedBy: FileScan["stoppedBy"] = null;
  const finish = (): FileScan => {
    if (expired()) return unchecked;
    const plan = selectHits(matches, limits.maxHitsPerSession, DEADLINE_CHECK_RECORDS, expired);
    if (!plan) return unchecked;
    const { selected, compactedHits } = plan;
    const pending = selected.filter(hit => !hit.span);
    if (pending.length) {
      const spans = excerpts(pending.map(hit => hit.row.text), [folded], needle.length);
      for (const span of spans) pending[span.row].span = span;
    }
    const hits: TranscriptSearchHit[] = [];
    for (const { row, span } of selected) {
      if (!span) throw Error("Literal and normalized transcript search disagree");
      const { entryId, role, timestamp } = row;
      const snippet = "snippet" in span ? span : excerptText(row.text, span);
      hits.push({ sessionId: session.id, entryId, role, ...snippet, ...(timestamp !== undefined ? { timestamp } : {}) });
    }
    return { hits, stoppedBy, compactedHits };
  };
  const handle = await open(session.path, "r");
  try {
    signal?.throwIfAborted();
    const before = await handle.stat();
    signal?.throwIfAborted();
    const version = fileVersion(before);
    const cached = projections.get(session.path);
    if (cached && cached.version !== version) forget(session.path);
    if (cached?.version === version && before.size <= limits.maxBytes - result.scannedBytes) {
      // Charge the same logical bytes as a cold scan. A smaller budget must
      // still get the same complete-line prefix as a first visit.
      result.scannedBytes += before.size;
      remember(session.path, cached, admission);
      let firstWindow = limits.maxHitsPerSession;
      for (let i = 0; i < cached.rows.length; i++) {
        if (i % DEADLINE_CHECK_RECORDS === 0 && expired()) return unchecked;
        const row = cached.rows[i];
        if (visible >= limits.maxHitsPerSession && row.scope !== "hidden") continue;
        consider(row);
        if (row.scope === "current" && --firstWindow === 0) batch.flush();
      }
      batch.flush();
      return finish();
    }
    const links: Link[] = [];
    const rows: SearchLine[] = [];
    cold = true;
    const capture = (row: SearchLine) => {
      // Budget by the stored speech, not by its whitespace-normalized form.
      if (size <= capacity) {
        size += 96 + row.text.length + row.entryId.length + (row.timestamp?.length ?? 0);
        if (size <= capacity) rows.push(row);
        else rows.length = 0;
      }
      consider(row);
    };
    const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, limits.maxBytes - result.scannedBytes));
    const records = new SearchRecords();
    let lines = 0;
    let position = 0;
    const stopReading = () => lines++ % DEADLINE_CHECK_RECORDS === 0 && expired();
    const visit = (entry: unknown) => {
      const link = linkOf(entry, links.length, capture);
      if (link) links.push(link);
    };
    for (;;) {
      if (expired()) {
        stoppedBy = "time";
        break;
      }
      const remaining = limits.maxBytes - result.scannedBytes;
      const length = readSize(remaining, buffer.length, position, remaining <= 0 ? (await handle.stat()).size : before.size);
      if (length < 0) {
        stoppedBy = "bytes";
        break;
      }
      const { bytesRead } = length > 0
        ? await handle.read(buffer, 0, length, position)
        : { bytesRead: 0 };
      signal?.throwIfAborted();
      if (!bytesRead) {
        visit(records.finish());
        break;
      }
      result.scannedBytes += bytesRead;
      if (!records.consume(buffer.subarray(0, bytesRead), visit, stopReading)) return unchecked;
      position += bytesRead;
    }
    if (stoppedBy === "time" || expired()) return unchecked;
    batch.flush();
    const cacheable = !stoppedBy && size <= capacity && position === before.size;
    if (matches.length || (cacheable && rows.length)) {
      const scopes = branchScopes(links);
      for (const hit of matches) hit.scope = scopes.get(hit.row.entryId)?.scope ?? "other";
      for (const row of rows) row.scope = scopes.get(row.entryId)?.scope ?? "other";
    }
    if (expired()) return unchecked;
    if (cacheable && fileVersion(await handle.stat()) === version) {
      signal?.throwIfAborted();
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
  signal?: AbortSignal,
): Promise<TranscriptSearchResult> {
  signal?.throwIfAborted();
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
  if (!sessions.length) return result;
  const expired = () => {
    const late = now() >= deadline;
    signal?.throwIfAborted();
    return late;
  };
  const filter = literalFilter(folded);
  const admission = { files: CACHE_FILES, chars: CACHE_CHARS };
  const ordered = newestFirst(sessions, false);
  for (const session of ordered) {
    const room = limits.maxHits - result.hits.length;
    result.truncated = beginFile(room, expired, limits.maxBytes - result.scannedBytes);
    if (result.truncated) break;
    result.scannedSessions += 1;
    let scan: FileScan;
    try {
      scan = await scanFile(session, needle, folded, filter, limits, expired, result, admission, signal);
    } catch {
      signal?.throwIfAborted();
      result.failedSessions += 1;
      continue;
    }
    result.compactedHits += scan.compactedHits;
    const page = publishHits(scan.stoppedBy, scan.hits.length, room);
    for (let i = 0; i < page.count; i++) result.hits.push(scan.hits[i]);
    result.truncated = page.stop;
    if (page.stop) break;
  }
  signal?.throwIfAborted();
  return result;
}
