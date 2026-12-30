import { createHash } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { Snapshots } from "../native/server/engine";
import { acceptsGzip, encodedJson } from "./compressed-json";
import { sessionPathKey } from "./session-path";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/** Cache stopped conversations from 256 KiB; even medium histories cost a full SDK reopen. */
export const LARGE_SESSION_FILE_BYTES = 256 * 1024;

/**
 * Bounded LRU of gzip-compressed `GET /api/sessions/[id]` bodies for stopped
 * sessions. A hit must match the session file's current `fileVersion`, so any
 * write to the file retires the entry; routes that change a session also
 * invalidate it explicitly. Bodies stay gzip-compressed in memory (about a
 * quarter of the JSON); a client that refuses gzip gets them decompressed.
 */
export class SessionResponseCache {
  private readonly snapshots: Snapshots;
  private readonly preparing = new Map<string, { version: string; ready: Promise<void> }>();

  constructor(maxEntries = 24, maxBytes = 64 * 1024 * 1024) {
    this.snapshots = new Snapshots(maxEntries, maxBytes);
  }

  /** Every response flag is part of the key, so differently projected bodies never mix. */
  key(sessionId: string, filePath: string, flags: Record<string, boolean>): string {
    return JSON.stringify([sessionId, sessionPathKey(filePath), Object.entries(flags).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]);
  }

  get size(): number {
    return this.snapshots.size;
  }

  get totalBytes(): number {
    return this.snapshots.bytes;
  }

  /** Only a reader of this exact projection and file version waits for its compression. */
  preparation(key: string, version: string): Promise<void> | undefined {
    const work = this.preparing.get(key);
    return work?.version === version ? work.ready : undefined;
  }

  /** The cached response for this file version, or null. A stale entry is dropped. */
  lookup(req: Request, key: string, version: string): Promise<Response> | null {
    const body = this.snapshots.lookup(key, version);
    return body ? respond(req, body.etag, body.gzip) : null;
  }

  /** Compress `json`, keep it under `key` for `version`, and answer `req` with it. */
  async store(
    req: Request,
    key: string,
    target: { sessionId: string; filePath: string; version: string },
    json: string,
    followUp?: { key: string; serialize: () => string },
  ): Promise<Response> {
    const generation = this.snapshots.generation;
    const path = sessionPathKey(target.filePath);
    const publish = async (cacheKey: string, text: string) => {
      const etag = bodyTag(text);
      // Copy the exact byte range, not the zlib slab or a JS iterator of bytes.
      const gzip = new Uint8Array(await gzipAsync(text));
      this.snapshots.publish(generation, cacheKey, target.sessionId, path, target.version, { etag, gzip });
      return { etag, gzip };
    };
    const { etag, gzip } = await publish(key, json);
    if (followUp && !req.signal.aborted && !this.preparation(followUp.key, target.version)) {
      // Send the first view before encoding the large one. Retain only
      // in-flight work here; the bounded snapshot store owns both bodies.
      const ready = nextTurn().then(async () => {
        if (generation !== this.snapshots.generation || req.signal.aborted) return;
        await publish(followUp.key, followUp.serialize());
      }).catch((error) => {
        // The full view may exceed the string limit even when the brief fits.
        // Its request still goes through the normal reader on a miss.
        console.warn("Could not prepare the full session response:", error);
      }).finally(() => {
        if (this.preparing.get(followUp.key)?.ready === ready) this.preparing.delete(followUp.key);
      });
      this.preparing.set(followUp.key, { version: target.version, ready });
    }
    return respond(req, etag, gzip, json);
  }

  /** Drop every body cached for this session id or file. */
  invalidate(target: { sessionId?: string; filePath?: string | null }): void {
    const pathKey = target.filePath ? sessionPathKey(target.filePath) : undefined;
    this.snapshots.invalidate(target.sessionId, pathKey);
  }

  clear(): void {
    this.snapshots.clear();
  }
}

/** Names the exact body, so a restart, an eviction, a rewritten file or another projection can never match by accident. */
function bodyTag(json: string): string {
  return `W/"${createHash("sha256").update(json).digest("base64url")}"`;
}

/** Answer with a body built for this request and not kept: the client's own copy is still confirmed when it is the same. */
export function taggedJson(req: Request, json: string): Response {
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
  return new Response(json ?? new Uint8Array(await gunzipAsync(compressed)), { headers });
}

export const sessionResponseCache = new SessionResponseCache();
