import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent";
import { openSessionIndex } from "./session-index";
import { buildSessionContext, getSessionEntries } from "./session-reader";
import { searchTranscripts } from "./transcript-search";
import { buildTranscriptRenderPlan } from "./transcript-plan";

// Use real entries from the pinned SDK. Hand-built fixtures alone would not
// detect a new serialization, a changed parent link or a reordered compaction.
test("the installed OMP core still opens, indexes and displays branched and compacted turns", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cuelo-omp-"));
  const index = openSessionIndex();
  t.after(() => {
    index.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const manager = SessionManager.inMemory(dir);
  t.after(() => manager.close());
  const send = content => manager.appendMessage({ role: "user", content, timestamp: Date.now() });
  const root = send("찾을문구 이전 " + "가".repeat(700));
  const side = send("별도 분기");
  manager.branch(root);
  manager.appendCustomEntry("unrecognized-extension", { revision: 1 });
  const kept = send("찾을문구 보존");
  const summary = manager.appendCompaction("앞선 대화 요약", undefined, kept, 800);
  const leaf = send("찾을문구 최근");
  const path = join(dir, "history.jsonl");
  const lines = [manager.getHeader(), ...manager.getEntries()].map(row => JSON.stringify(row));
  writeFileSync(path, lines.join("\n") + "\n");
  // Upkeep indexes a projection, not the summary bodies the conversation
  // needs. Exercise each reader with the fields its real caller consumes.
  const indexed = await Array.fromAsync(index.entries(path));
  const entries = await getSessionEntries(path);
  assert.deepEqual(indexed.filter(row => row.type === "message").map(row => row.id), [root, side, kept, leaf]);
  const prior = buildSessionContext(entries, side);
  assert.deepEqual(prior.entryIds, [root, side]);
  const view = buildSessionContext(entries, manager.getLeafId());
  assert.deepEqual(view.entryIds, [kept, summary, leaf]);
  assert.deepEqual(view.messages.map(m => [m.role, m.content]), [
    ["user", "찾을문구 보존"], ["custom", "앞선 대화 요약"], ["user", "찾을문구 최근"],
  ]);
  assert.deepEqual(buildTranscriptRenderPlan(view.messages).map(row => row.idx), [0, 1, 2]);
  const sessions = [{ id: manager.getSessionId(), path, modified: manager.getHeader().timestamp }];
  const found = await searchTranscripts(sessions, "찾을문구");
  assert.equal(found.compactedHits, 1);
  assert.deepEqual(found.hits.map(hit => hit.entryId), [kept, leaf]);

  // The old leaf must remain readable when new SDK data is appended to the
  // same file and neither the path nor the list row's modified time changes.
  const added = send("찾을문구 다음");
  appendFileSync(path, JSON.stringify(manager.getEntries().at(-1)) + "\n");
  const updated = await getSessionEntries(path);
  assert.equal((await Array.fromAsync(index.entries(path))).at(-1).id, added);
  assert.deepEqual(buildSessionContext(updated, leaf).entryIds, view.entryIds);
  assert.deepEqual(buildSessionContext(updated, added).entryIds, [...view.entryIds, added]);
  assert.deepEqual((await searchTranscripts(sessions, "찾을문구")).hits.map(hit => hit.entryId), [kept, leaf, added]);
});
