import assert from "node:assert/strict";
import test from "node:test";
import { parseCompactionSummary } from "./compaction-summary.ts";

test("separates pi file metadata tags from the visible compaction summary", () => {
  const parsed = parseCompactionSummary(`## Goal
Keep the important user intent.

<read-files>
/tmp/a.ts
/tmp/b.ts
</read-files>

<modified-files>
/tmp/changed.ts
</modified-files>`);

  assert.equal(parsed.body, "## Goal\nKeep the important user intent.");
  assert.deepEqual(parsed.readFiles, ["/tmp/a.ts", "/tmp/b.ts"]);
  assert.deepEqual(parsed.modifiedFiles, ["/tmp/changed.ts"]);
});

test("leaves normal summaries unchanged", () => {
  const summary = "## Goal\nNo file metadata here.";

  assert.deepEqual(parseCompactionSummary(summary), {
    body: summary,
    readFiles: [],
    modifiedFiles: [],
  });
});

test("keeps file-like tags that are part of the summary body", () => {
  const summary = `## Critical Context
The user asked what this compact metadata means: <read-files>example</read-files>.

More summary text after the mention.`;

  assert.deepEqual(parseCompactionSummary(summary), {
    body: summary,
    readFiles: [],
    modifiedFiles: [],
  });
});

test("reads the core's combined <files> tree, keeps the elision note, and leaves other <files> text alone", () => {
  // @oh-my-pi/snapcompact upsertFileOperations 의 실제 출력 모양
  const parsed = parseCompactionSummary(`## Goal
body

<files>
README.md (Read)
top.ts (Write)
# /abs/x/
y.ts (Read)
# lib/
a.ts (RW)
## rpc/
c d (x).ts (Read)
# z/
e.tsx (Write)
[…10 files elided…]
</files>`);

  assert.equal(parsed.body, "## Goal\nbody\n\n[…10 files elided…]");
  assert.deepEqual(parsed.readFiles, ["README.md", "/abs/x/y.ts", "lib/rpc/c d (x).ts"]);
  assert.deepEqual(parsed.modifiedFiles, ["top.ts", "lib/a.ts", "z/e.tsx"]);

  for (const summary of ["Example:\n<files>\nnot a listing\n</files>", "<files>\na.ts (Read)\n</files>\nmore text"]) {
    assert.deepEqual(parseCompactionSummary(summary), { body: summary, readFiles: [], modifiedFiles: [] });
  }
});
