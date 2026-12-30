import { expect, spyOn, test } from "bun:test";
import type { Stats } from "node:fs";
import { gunzipSync } from "node:zlib";
import { fileVersion } from "./file-version";
import { SessionResponseCache, taggedJson } from "./session-response-cache";

const gzipReq = () => new Request("http://127.0.0.1/api/sessions/s", { headers: { "accept-encoding": "gzip, br" } });
const plainReq = () => new Request("http://127.0.0.1/api/sessions/s", { headers: { "accept-encoding": "identity" } });
const flags = { deferThinking: true, deferToolResultImages: true, omitBashTrace: true };

test("a hit serves the stored body only for the same file version, with compressedJson's headers", async () => {
  const cache = new SessionResponseCache();
  const key = cache.key("s", "/tmp/s.jsonl", flags);
  const json = JSON.stringify({ sessionId: "s", text: "대화 ".repeat(1000) });

  const miss = await cache.store(gzipReq(), key, { sessionId: "s", filePath: "/tmp/s.jsonl", version: "v1" }, json);
  expect(miss.headers.get("content-encoding")).toBe("gzip");
  expect(gunzipSync(new Uint8Array(await miss.arrayBuffer())).toString("utf8")).toBe(json);

  const hit = await cache.lookup(gzipReq(), key, "v1")!;
  expect(hit.headers.get("content-type")).toBe("application/json");
  expect(hit.headers.get("vary")).toBe("Accept-Encoding");
  expect(hit.headers.get("content-encoding")).toBe("gzip");
  expect(gunzipSync(new Uint8Array(await hit.arrayBuffer())).toString("utf8")).toBe(json);

  const plain = await cache.lookup(plainReq(), key, "v1")!;
  expect(plain.headers.get("content-encoding")).toBeNull();
  expect(plain.headers.get("vary")).toBe("Accept-Encoding");
  expect(await plain.text()).toBe(json);

  // A write to the file retires the body.
  expect(cache.lookup(gzipReq(), key, "v2")).toBeNull();
  expect(cache.size).toBe(0);
  expect(cache.totalBytes).toBe(0);
});

test("a body that is not kept is gzipped only for a client that takes it, and confirmed without one", async () => {
  const json = JSON.stringify({ text: "대화 ".repeat(1000) });
  const gzip = spyOn(Bun, "gzipSync");
  try {
    const plain = taggedJson(plainReq(), json);
    const etag = plain.headers.get("etag")!;
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(await plain.text()).toBe(json);
    const same = taggedJson(new Request("http://127.0.0.1/", { headers: { "accept-encoding": "gzip", "if-none-match": etag } }), json);
    expect(same.status).toBe(304);
    expect(await same.text()).toBe("");
    expect(gzip).not.toHaveBeenCalled();

    const zipped = taggedJson(gzipReq(), json);
    expect(gzip).toHaveBeenCalledTimes(1);
    expect(zipped.headers.get("content-encoding")).toBe("gzip");
    expect(gunzipSync(new Uint8Array(await zipped.arrayBuffer())).toString("utf8")).toBe(json);
    for (const response of [plain, same, zipped]) {
      expect(response.headers.get("etag")).toBe(etag);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("vary")).toBe("Accept-Encoding");
    }
  } finally {
    gzip.mockRestore();
  }
});

test("every response flag and the session alias separate keys", () => {
  const cache = new SessionResponseCache();
  const base = cache.key("s", "/tmp/s.jsonl", flags);
  expect(cache.key("s", "/tmp/s.jsonl", { omitBashTrace: true, deferToolResultImages: true, deferThinking: true })).toBe(base);
  for (const name of Object.keys(flags) as (keyof typeof flags)[]) {
    expect(cache.key("s", "/tmp/s.jsonl", { ...flags, [name]: false })).not.toBe(base);
  }
  expect(cache.key("alias", "/tmp/s.jsonl", flags)).not.toBe(base);
  expect(cache.key("s", "/tmp/other.jsonl", flags)).not.toBe(base);
});

test("invalidation by session id or file drops every flag variant", async () => {
  const cache = new SessionResponseCache();
  const target = { sessionId: "s", filePath: "/tmp/s.jsonl", version: "v1" };
  await cache.store(gzipReq(), cache.key("s", target.filePath, flags), target, "{}");
  await cache.store(gzipReq(), cache.key("s", target.filePath, { ...flags, deferThinking: false }), target, "{}");
  await cache.store(gzipReq(), cache.key("alias", target.filePath, flags), { ...target, sessionId: "alias" }, "{}");
  await cache.store(gzipReq(), cache.key("o", "/tmp/o.jsonl", flags), { sessionId: "o", filePath: "/tmp/o.jsonl", version: "v1" }, "{}");
  expect(cache.size).toBe(4);

  cache.invalidate({ sessionId: "s" });
  // The alias entry shares the file, so it survives an id-only invalidation...
  expect(cache.size).toBe(2);
  cache.invalidate({ sessionId: "x", filePath: "/tmp/s.jsonl" });
  // ...and goes with the file's.
  expect(cache.size).toBe(1);
  expect(cache.lookup(gzipReq(), cache.key("o", "/tmp/o.jsonl", flags), "v1")).not.toBeNull();
});

test("invalidation during compression does not republish the retired body", async () => {
  const cache = new SessionResponseCache();
  const target = { sessionId: "s", filePath: "/tmp/s.jsonl", version: "v1" };
  const key = cache.key(target.sessionId, target.filePath, flags);
  for (const retire of [() => cache.invalidate(target), () => cache.clear()]) {
    const pending = cache.store(plainReq(), key, target, '{"answer":"original"}');
    retire();
    expect(await (await pending).json()).toEqual({ answer: "original" });
    expect(cache.lookup(plainReq(), key, target.version)).toBeNull();
    expect(cache.totalBytes).toBe(0);
  }
});

test("the first response does not wait for the full one, and invalidation retires both", async () => {
  const cache = new SessionResponseCache();
  const target = { sessionId: "s", filePath: "/tmp/s.jsonl", version: "v1" };
  const key = cache.key("s", target.filePath, flags);
  const brief = cache.key("s", target.filePath, { ...flags, brief: true });
  let produced = false;
  const first = await cache.store(plainReq(), brief, target, '{"brief":true}', {
    key, serialize: () => { produced = true; return '{"text":"whole"}'; },
  });
  expect(produced).toBe(false);
  const waiting = cache.preparation(key, target.version);
  expect(waiting).toBeDefined();
  expect(cache.preparation(key, "v2")).toBeUndefined();
  cache.invalidate(target);
  await waiting;
  expect(await first.json()).toEqual({ brief: true });
  expect(cache.lookup(plainReq(), key, target.version)).toBeNull();
  expect(cache.lookup(plainReq(), brief, target.version)).toBeNull();
});

test("the least recently used body goes first when either the entry or the byte bound is exceeded", async () => {
  const byCount = new SessionResponseCache(2, 1 << 20);
  const store = (cache: SessionResponseCache, id: string, json = "{}") =>
    cache.store(gzipReq(), cache.key(id, `/tmp/${id}.jsonl`, flags), { sessionId: id, filePath: `/tmp/${id}.jsonl`, version: "v" }, json);
  await store(byCount, "a");
  await store(byCount, "b");
  await byCount.lookup(gzipReq(), byCount.key("a", "/tmp/a.jsonl", flags), "v");
  await store(byCount, "c");
  expect(byCount.lookup(gzipReq(), byCount.key("b", "/tmp/b.jsonl", flags), "v")).toBeNull();
  expect(byCount.lookup(gzipReq(), byCount.key("a", "/tmp/a.jsonl", flags), "v")).not.toBeNull();
  expect(byCount.lookup(gzipReq(), byCount.key("c", "/tmp/c.jsonl", flags), "v")).not.toBeNull();

  // Incompressible bodies, so their gzip size is close to their length.
  const random = (n: number) => Array.from({ length: n }, () => Math.random().toString(36).slice(2)).join("");
  const byBytes = new SessionResponseCache(24, 6000);
  await store(byBytes, "a", random(300));
  await store(byBytes, "b", random(300));
  expect(byBytes.size).toBe(2);
  await store(byBytes, "c", random(300));
  expect(byBytes.totalBytes).toBeLessThanOrEqual(6000);
  expect(byBytes.lookup(gzipReq(), byBytes.key("a", "/tmp/a.jsonl", flags), "v")).toBeNull();
  // A body larger than the whole budget is answered but not kept.
  const oversized = await store(byBytes, "d", random(1000));
  expect(oversized.status).toBe(200);
  expect(byBytes.lookup(gzipReq(), byBytes.key("d", "/tmp/d.jsonl", flags), "v")).toBeNull();
});

test("file version tracks size, times and inode", () => {
  const stats = { dev: 1, ino: 2, size: 3, mtimeMs: 4.5, ctimeMs: 6.5 } as Stats;
  const version = fileVersion(stats);
  for (const change of [{ size: 4 }, { mtimeMs: 4.6 }, { ctimeMs: 6.6 }, { ino: 9 }]) {
    expect(fileVersion({ ...stats, ...change } as Stats)).not.toBe(version);
  }
});
