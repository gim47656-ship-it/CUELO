import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { acceptsGzip, encodedJson } from "./compressed-json";
import { sessionPathKey } from "./session-path";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/** Only session files at least this large have their detail response kept; smaller ones rebuild fast. */
export const LARGE_SESSION_FILE_BYTES = 1024 * 1024;

/**
 * Identity of a file's current bytes. Appends change size, in-place rewrites
 * change mtime/ctime, and rename-publishes change the inode.
 */
export function fileVersion(stats: Stats): string {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
}

interface CachedResponse {
  sessionId: string;
  pathKey: string;
  version: string;
  etag: string;
  gzip: Uint8Array<ArrayBuffer>;
}

/**
 * Bounded LRU of gzip-compressed `GET /api/sessions/[id]` bodies for stopped
 * sessions. A hit must match the session file's current `fileVersion`, so any
 * write to the file retires the entry; routes that change a session also
 * invalidate it explicitly. Bodies stay gzip-compressed in memory (about a
 * quarter of the JSON); a client that refuses gzip gets them decompressed.
 */
export class SessionResponseCache {
  private readonly entries = new Map<string, CachedResponse>();
  private bytes = 0;

  constructor(readonly maxEntries = 24, readonly maxBytes = 64 * 1024 * 1024) {}

  /** Every response flag is part of the key, so differently projected bodies never mix. */
  key(sessionId: string, filePath: string, flags: Record<string, boolean>): string {
    return JSON.stringify([sessionId, sessionPathKey(filePath), Object.entries(flags).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]);
  }

  get size(): number {
    return this.entries.size;
  }

  get totalBytes(): number {
    return this.bytes;
  }

  /** The cached response for this file version, or null. A stale entry is dropped. */
  lookup(req: Request, key: string, version: string): Promise<Response> | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    this.delete(key, entry);
    if (entry.version !== version) return null;
    this.insert(key, entry);
    return respond(req, entry.etag, entry.gzip);
  }

  /** Compress `json`, keep it under `key` for `version`, and answer `req` with it. */
  async store(
    req: Request,
    key: string,
    target: { sessionId: string; filePath: string; version: string },
    json: string,
  ): Promise<Response> {
    const etag = bodyTag(json);
    const compressed = Uint8Array.from(await gzipAsync(json));
    const previous = this.entries.get(key);
    if (previous) this.delete(key, previous);
    if (compressed.byteLength <= this.maxBytes) {
      this.insert(key, { sessionId: target.sessionId, pathKey: sessionPathKey(target.filePath), version: target.version, etag, gzip: compressed });
    }
    return respond(req, etag, compressed, json);
  }

  /** Drop every body cached for this session id or file. */
  invalidate(target: { sessionId?: string; filePath?: string | null }): void {
    const pathKey = target.filePath ? sessionPathKey(target.filePath) : undefined;
    for (const [key, entry] of this.entries) {
      if (entry.sessionId === target.sessionId || entry.pathKey === pathKey) this.delete(key, entry);
    }
  }

  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }

  private insert(key: string, entry: CachedResponse): void {
    this.entries.set(key, entry);
    this.bytes += entry.gzip.byteLength;
    for (const [oldestKey, oldest] of this.entries) {
      if (this.entries.size <= this.maxEntries && this.bytes <= this.maxBytes) break;
      this.delete(oldestKey, oldest);
    }
  }

  private delete(key: string, entry: CachedResponse): void {
    this.entries.delete(key);
    this.bytes -= entry.gzip.byteLength;
  }
}

/** Names the exact body, so a restart, an eviction, a rewritten file or another projection can never match by accident. */
function bodyTag(json: string): string {
  return `W/"${createHash("sha256").update(json).digest("base64url")}"`;
}

/** Answer for a stopped session that is not kept: the client's own copy is still confirmed when the body is the same. */
export function stoppedSessionResponse(req: Request, json: string): Response {
  const etag = bodyTag(json);
  return holds(req, etag) ? notModified(etag) : encodedJson(req, json, { headers: tagHeaders(etag) });
}

function holds(req: Request, etag: string): boolean {
  return (req.headers.get("if-none-match") ?? "").split(",").some((tag) => tag.trim() === etag);
}

// no-store: the page keeps recent transcripts in memory; the browser must not write conversations to its disk cache.
const tagHeaders = (etag: string) => ({ ETag: etag, "Cache-Control": "no-store" });

function notModified(etag: string): Response {
  return new Response(null, { status: 304, headers: { ...tagHeaders(etag), Vary: "Accept-Encoding" } });
}

/** Same encoding headers as `compressedJson`, from an already compressed body; no body when the client holds it. */
async function respond(req: Request, etag: string, compressed: Uint8Array<ArrayBuffer>, json?: string): Promise<Response> {
  if (holds(req, etag)) return notModified(etag);
  const headers = new Headers({ "Content-Type": "application/json", Vary: "Accept-Encoding", ...tagHeaders(etag) });
  if (acceptsGzip(req.headers.get("accept-encoding"))) {
    headers.set("Content-Encoding", "gzip");
    return new Response(compressed, { headers });
  }
  return new Response(json ?? Uint8Array.from(await gunzipAsync(compressed)), { headers });
}

export const sessionResponseCache = new SessionResponseCache();
