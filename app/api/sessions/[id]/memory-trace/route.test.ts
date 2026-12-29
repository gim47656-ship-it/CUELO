import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cacheSessionPath, invalidateSessionPathCache } from "@/lib/session-reader";
import { GET } from "./route";

test("memory trace reads complete UTF-8 requests with mixed line endings, and stops on cancel", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cuelo-trace-"));
  const id = crypto.randomUUID();
  const file = join(dir, `${id}.jsonl`);
  const get = (signal?: AbortSignal, host = "127.0.0.1:30141") => GET(
    new Request(`http://${host}/api/sessions/${id}/memory-trace`, { headers: { host }, signal }),
    { params: Promise.resolve({ id }) },
  );
  const user = (text: string) => JSON.stringify({ type: "message", id: text, message: { role: "user", content: text } });
  try {
    const header = JSON.stringify({ type: "session", version: 3, id, cwd: dir, timestamp: new Date().toISOString() });
    const first = user("한글");
    const prefix = header + "\n" + first.slice(0, first.indexOf("한글"));
    const padding = " ".repeat(512 * 1024 - 1 - Buffer.byteLength(prefix));
    const quoted = user('인용 "값"\u2028다음\u2029문단');
    writeFileSync(file, header + padding + "\n" + first + "\r\n" + user("둘") + "\r" + user("셋") + "\u2028" + quoted + "\u2029" + user("끝"));
    cacheSessionPath(id, file);
    expect((await get(undefined, "foreign.example")).status).toBe(403);
    expect((await get(AbortSignal.abort())).status).toBe(499);
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const trace = await response.json();
    expect(trace.requests.map((request: { preview: string }) => request.preview)).toEqual(["한글", "둘", "셋", '인용 "값" 다음 문단', "끝"]);
  } finally {
    invalidateSessionPathCache(id);
    rmSync(dir, { recursive: true, force: true });
  }
});
