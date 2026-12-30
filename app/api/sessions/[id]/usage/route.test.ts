import { expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cacheSessionPath, invalidateSessionPathCache } from "@/lib/session-reader";
import { GET } from "./route";

test("the meter follows recorded replies across compaction and branch switches, never guessing a missing count or marker", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cuelo-usage-"));
  const id = crypto.randomUUID();
  const path = join(dir, `${id}.jsonl`);
  const get = (query = "", host = "127.0.0.1:30141") => GET(
    new Request(`http://${host}/api/sessions/${id}/usage${query}`, { headers: { host } }),
    { params: Promise.resolve({ id }) },
  );
  const timestamp = "2026-12-29T01:00:00.000Z";
  const append = (entry: object) => appendFileSync(path, JSON.stringify({ timestamp, ...entry }) + "\n");
  const usage = { input: 11, output: 3, cacheRead: 87, cacheWrite: 1, totalTokens: 102 };
  const answer = (id: string, parentId: string, counts?: object) => append({
    type: "message", id, parentId, message: { role: "assistant", content: [{ type: "text", text: "answer" }], usage: counts },
  });
  try {
    writeFileSync(path, JSON.stringify({ type: "session", version: 3, id, timestamp, cwd: dir }) + "\n");
    append({ type: "message", id: "user", parentId: null, message: { role: "user", content: "request" } });
    cacheSessionPath(id, path);
    expect((await get("", "foreign.example")).status).toBe(403);
    expect(await (await get()).json()).toMatchObject({ after: "", total: 0 });
    answer("first", "user", usage);
    const start = await get();
    expect(start.headers.get("cache-control")).toBe("no-store");
    expect(await start.json()).toMatchObject({ after: "first", counted: 0, total: 0 });
    answer("second", "first", usage);
    append({ type: "compaction", id: "compact", parentId: "second", firstKeptEntryId: "second", summary: "summary", tokensBefore: 10 });
    answer("sibling", "user", { ...usage, input: 19, totalTokens: 110 });
    answer("unknown", "sibling", { ...usage, tokensMissing: true });
    answer("absent", "unknown");
    answer("empty", "absent", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 });
    expect(await (await get("?after=first")).json()).toEqual({
      after: "first", at: expect.any(Number), counted: 2, missing: 3,
      input: 30, output: 6, cacheRead: 174, cacheWrite: 2, total: 212,
    });
    expect(await (await get("?after=")).json()).toMatchObject({ counted: 3, total: 314 });
    expect((await get("?after=removed")).status).toBe(409);

    // The latest matching reply wins even across block boundaries. Do not
    // split the next reply's UTF-8 content or drop an unterminated final line.
    answer("first", "user", usage);
    append({
      type: "message", id: "long", parentId: "first",
      message: { role: "assistant", content: [{ type: "text", text: "길게".repeat(40_000) }], usage },
    });
    appendFileSync(path, JSON.stringify({
      type: "message", id: "latest", parentId: "long", timestamp,
      message: { role: "assistant", content: [], usage: { input: 9, output: 2 } },
    }));
    expect(await (await get()).json()).toMatchObject({ after: "latest", total: 0 });
    expect(await (await get("?after=first")).json()).toMatchObject({
      after: "first", counted: 2, missing: 0, input: 20, output: 5, cacheRead: 87, cacheWrite: 1, total: 113,
    });
    expect(await (await get("?after=")).json()).toMatchObject({ counted: 6, missing: 3, total: 529 });
  } finally {
    invalidateSessionPathCache(id);
    rmSync(dir, { recursive: true, force: true });
  }
});
