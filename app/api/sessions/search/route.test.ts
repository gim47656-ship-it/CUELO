import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { invalidateSessionListCache } from "@/lib/session-reader";
import { GET as upkeep } from "../../upkeep/route";
import { GET as search } from "./route";

const root = mkdtempSync(join(tmpdir(), "cuelo-gzip-routes-"));
const previousAgentDir = getAgentDir();
beforeAll(() => {
  setAgentDir(join(root, "agent"));
  invalidateSessionListCache();
  const dir = join(root, "agent", "sessions", "-project");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "2026-12-28T00-00-00-000Z_s1.jsonl"), [
    { type: "session", version: 3, id: "s1", timestamp: "2026-12-28T00:00:00.000Z", cwd: root },
    { type: "message", id: "u1", parentId: null, timestamp: "2026-12-28T00:00:01.000Z", message: { role: "user", content: "압축 확인 needle", timestamp: 1 } },
  ].map((entry) => `${JSON.stringify(entry)}\n`).join(""));
});
afterAll(() => {
  setAgentDir(previousAgentDir);
  invalidateSessionListCache();
  rmSync(root, { recursive: true, force: true });
});

const request = (path: string, headers: Record<string, string> = {}) =>
  new Request(`http://127.0.0.1:30141${path}`, { headers: { host: "127.0.0.1:30141", ...headers } });
const unzip = async (response: Response) => JSON.parse(new TextDecoder().decode(Bun.gunzipSync(await response.arrayBuffer())));

test("search and upkeep reports are gzipped only for clients that accept it", async () => {
  for (const [route, path] of [[search, "/api/sessions/search?q=needle"], [upkeep, "/api/upkeep"]] as const) {
    const plain = await route(request(path));
    const zipped = await route(request(path, { "accept-encoding": "gzip" }));
    expect([plain.status, plain.headers.get("content-encoding")]).toEqual([200, null]);
    expect([zipped.status, zipped.headers.get("content-encoding"), zipped.headers.get("vary")]).toEqual([200, "gzip", "Accept-Encoding"]);
    expect(zipped.headers.get("cache-control")).toBe(plain.headers.get("cache-control"));
    const { elapsedMs: _plain, ...expected } = await plain.json();
    const { elapsedMs: _zipped, ...actual } = await unzip(zipped);
    expect(actual).toEqual(expected);
  }
  const found = await search(request("/api/sessions/search?q=needle"));
  expect(found.headers.get("cache-control")).toBe("no-store");
  expect((await found.json()).hits).toMatchObject([{ sessionId: "s1", entryId: "u1" }]);
});

test("cancellation is request-local, including while the session list is shared", async () => {
  const path = "/api/sessions/search?q=needle";
  const controller = new AbortController();
  const cancelled = search(new Request(request(path), { signal: controller.signal }));
  const active = search(request(path));
  controller.abort();
  const stopped = await cancelled;
  expect([stopped.status, stopped.body, stopped.headers.get("cache-control")]).toEqual([499, null, "no-store"]);
  const result = await active;
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ failedSessions: 0, hits: [{ sessionId: "s1", entryId: "u1" }] });

  const signal = controller.signal;
  expect((await search(new Request(request(path), { signal }))).status).toBe(499);
  const outside = request(path, { origin: "https://example.com" });
  expect((await search(new Request(outside, { signal }))).status).toBe(403);
});

test("refused requests stay plain", async () => {
  const outside = { origin: "https://example.com", "accept-encoding": "gzip" };
  const refused = await search(request("/api/sessions/search?q=needle", outside));
  expect([refused.status, refused.headers.get("content-encoding"), refused.headers.get("cache-control")]).toEqual([403, null, "no-store"]);
  expect(await refused.json()).toEqual({ error: "Untrusted API request" });
  const report = await upkeep(request("/api/upkeep", outside));
  expect([report.status, report.headers.get("content-encoding")]).toEqual([403, null]);
});
