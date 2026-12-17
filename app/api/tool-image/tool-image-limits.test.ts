import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { IMAGE_PREVIEW_MAX_BYTES } from "@/lib/file-types";
import { GET } from "./route";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const SESSION_ID = "tool-image-limits-test";

test("a generated image path that is oversized, a directory or gone maps to 413, 404 and 404", async (t) => {
  // A folder of this test's own under the temp root: cleanup then removes nothing it did not create.
  const own = mkdtempSync(join(tmpdir(), "omp-image-limits-"));
  const big = join(own, "omp-image-big.png");
  const dir = join(own, "omp-image-dir.png");
  const gone = join(own, "omp-image-gone.png");
  const ok = join(own, "omp-image-ok.png");
  writeFileSync(big, Buffer.concat([PNG, Buffer.alloc(IMAGE_PREVIEW_MAX_BYTES)]));
  mkdirSync(dir);
  writeFileSync(ok, PNG);
  const link = join(own, "omp-image-link.png");
  symlinkSync(ok, link);
  const previousRegistry = globalThis.__ompSessions;
  const entry = {
    type: "message", id: "gen", parentId: null, timestamp: "2026-09-28T00:00:00.000Z",
    message: {
      role: "toolResult", toolCallId: "gen", toolName: "generate_image",
      content: [{ type: "text", text: "Generated" }],
      details: { imagePaths: [big, dir, gone, ok, link] },
    },
  };
  globalThis.__ompSessions = new Map([[SESSION_ID, {
    isAlive: () => true,
    inner: { sessionManager: { getEntries: () => [entry] } },
  }]]) as unknown as typeof globalThis.__ompSessions;
  t.after(() => {
    globalThis.__ompSessions = previousRegistry;
    rmSync(own, { recursive: true, force: true });
  });
  const fetchImage = (index: number) => GET(new Request(`http://localhost/api/tool-image?${new URLSearchParams({ sessionId: SESSION_ID, toolCallId: "gen", index: String(index) })}`, { headers: { host: "localhost" } }));
  const sizes = await Promise.all([0, 1, 2, 3].map(async (i) => { const r = await fetchImage(i); return [r.status, r.status === 200 ? Buffer.from(await r.arrayBuffer()) : await r.json()] as const; }));
  assert.deepEqual(sizes[0], [413, { error: "Image too large" }]);
  assert.deepEqual(sizes[1], [404, { error: "Image not found" }]);
  assert.deepEqual(sizes[2], [404, { error: "Image not found" }]);
  assert.equal(sizes[3][0], 200);
  assert.deepEqual(sizes[3][1], PNG);
  assert.equal((await fetchImage(4)).status, 404);
});
