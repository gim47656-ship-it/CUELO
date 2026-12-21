import assert from "node:assert/strict";
import test from "node:test";
import type { ProcessLogData } from "../workspace/ProcessLogPanel";
import { createProcessLogStore, selectProcessLog } from "./process-log-store";

function log(sessionId: string | undefined, groups = 0): ProcessLogData {
  return {
    groups: Array.from({ length: groups }, (_, idx) => ({ anchorIdx: idx, entries: [], messageCount: 0, toolCallCount: 0 })),
    messages: [],
    entryIds: [],
    toolResults: new Map(),
    modelNames: {},
    sessionId,
  };
}

test("notifies readers once per new work log and not for the same one again", () => {
  const store = createProcessLogStore();
  let calls = 0;
  const unsubscribe = store.subscribe(() => { calls += 1; });
  const first = log("a", 1);
  store.set(first);
  store.set(first);
  assert.equal(calls, 1);
  const next = log("a", 2);
  store.set(next);
  assert.equal(store.get(), next);
  assert.equal(calls, 2);
  unsubscribe();
  store.set(null);
  assert.equal(calls, 2);
  assert.equal(store.get(), null);
});

test("shows only the selected session's work log across a switch", () => {
  const store = createProcessLogStore();
  const fromA = log("a", 1);
  store.set(fromA);
  assert.equal(selectProcessLog(store.get(), "a"), fromA);
  // A switch keeps the other session's last publish out of the panel until the new one publishes.
  assert.equal(selectProcessLog(store.get(), "b"), null);
  const fromB = log("b", 3);
  store.set(fromB);
  assert.equal(selectProcessLog(store.get(), "b"), fromB);
  assert.equal(selectProcessLog(store.get(), "a"), null);
  // A new, unsaved session has no id and reads a log published without one.
  const unsaved = log(undefined);
  store.set(unsaved);
  assert.equal(selectProcessLog(store.get(), null), unsaved);
  assert.equal(selectProcessLog(null, null), null);
});
