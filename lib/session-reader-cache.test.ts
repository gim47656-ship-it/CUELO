import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SessionManager } from "@oh-my-pi/pi-coding-agent";
import { sessionPathKey } from "./session-path";
import { listAllSessions } from "./session-reader";

type ListingRow = Awaited<ReturnType<typeof SessionManager.listAll>>[number];

const line = (entry: unknown) => JSON.stringify(entry) + "\n";
const user = (id: string, content: string, timestamp: string) =>
  line({ type: "message", id, parentId: null, timestamp, message: { role: "user", content } });
const exit = (timestamp: string) => line({ type: "custom", customType: "session_exit", timestamp, data: { reason: "dispose" } });

test("listing caches follow modified, deleted and new session files", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cuelo-session-cache-"));
  const header = (id: string) => line({ type: "session", version: 3, id, timestamp: "2026-12-01T00:00:00.000Z", cwd: "" });
  const files = new Map<string, string>();
  const write = (id: string, body: string, at: string) => {
    const path = join(dir, `${id}.jsonl`);
    writeFileSync(path, header(id) + body);
    utimesSync(path, new Date(at), new Date(at));
    files.set(id, path);
  };
  // "late" puts its first prompt past the SDK's 4 KB window, so the listing reads it into the first-message cache.
  write("kept", user("u1", "kept question", "2026-12-01T01:00:00.000Z") + exit("2026-12-01T09:00:00.000Z"), "2026-12-01T09:00:00.000Z");
  write("late", line({ type: "custom_message", customType: "notice", content: "x".repeat(6000) })
    + user("u1", "late question", "2026-12-01T02:00:00.000Z"), "2026-12-01T09:00:00.000Z");
  write("doomed", user("u1", "doomed question", "2026-12-01T03:00:00.000Z"), "2026-12-01T09:00:00.000Z");

  const originalListAll = SessionManager.listAll;
  SessionManager.listAll = async () => [...files].map(([id, path]) => {
    const { mtime, size } = statSync(path);
    return { path, id, cwd: "", created: new Date("2026-12-01T00:00:00.000Z"), modified: mtime, size,
      messageCount: id === "late" ? 0 : 1, firstMessage: id === "late" ? "(no messages)" : `${id} question` };
  }) as ListingRow[];
  const savedActivity = globalThis.__ompSessionActivityCache;
  const savedFirst = globalThis.__ompSessionFirstMessageCache;
  globalThis.__ompSessionActivityCache = undefined;
  globalThis.__ompSessionFirstMessageCache = undefined;
  t.after(() => {
    SessionManager.listAll = originalListAll;
    globalThis.__ompSessionActivityCache = savedActivity;
    globalThis.__ompSessionFirstMessageCache = savedFirst;
    globalThis.__ompSessionListCache = undefined;
    rmSync(dir, { recursive: true, force: true });
  });
  const list = async () => new Map((await listAllSessions({ force: true })).map((session) => [session.id, session]));
  const activity = () => must(globalThis.__ompSessionActivityCache);
  const firstMessages = () => must(globalThis.__ompSessionFirstMessageCache);
  const key = (id: string) => sessionPathKey(must(files.get(id)));

  const initial = await list();
  assert.equal(initial.get("late")?.firstMessage, "late question");
  assert.equal(initial.get("kept")?.modified, "2026-12-01T01:00:00.000Z");
  const keptEntry = activity().get(key("kept"));
  const lateFirst = firstMessages().get(key("late"));

  // Modify one, delete one, add one.
  appendFileSync(must(files.get("kept")), user("u2", "follow-up", "2026-12-01T10:00:00.000Z") + exit("2026-12-01T10:30:00.000Z"));
  utimesSync(must(files.get("kept")), new Date("2026-12-01T10:30:00.000Z"), new Date("2026-12-01T10:30:00.000Z"));
  write("fresh", user("u1", "fresh question", "2026-12-01T11:00:00.000Z"), "2026-12-01T11:00:00.000Z");
  const doomedKey = key("doomed");
  rmSync(must(files.get("doomed")));
  files.delete("doomed");

  const next = await list();
  assert.deepEqual([...next.keys()].sort(), ["fresh", "kept", "late"]);
  assert.equal(next.get("kept")?.modified, "2026-12-01T10:00:00.000Z", "a grown file is re-read, not served from cache");
  assert.equal(next.get("fresh")?.firstMessage, "fresh question");
  assert.notEqual(activity().get(key("kept")), keptEntry);
  assert.equal(firstMessages().get(key("late")), lateFirst, "an unchanged file keeps its cached first prompt");
  assert.equal(activity().has(doomedKey), false, "a deleted file's activity entry is released");
  assert.deepEqual([...activity().keys()].sort(), ["fresh", "kept", "late"].map(key).sort());

  rmSync(must(files.get("late")));
  const lateKey = key("late");
  files.delete("late");
  await list();
  assert.equal(firstMessages().has(lateKey), false, "a deleted file's first-prompt entry is released");
  assert.equal(activity().has(lateKey), false);
});

function must<T>(value: T | null | undefined): T {
  assert.ok(value !== null && value !== undefined);
  return value;
}
