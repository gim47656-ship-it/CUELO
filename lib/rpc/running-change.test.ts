import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { notifyRunningChange, scheduleRunningChange } from "./registry";

type FakeSession = { sessionId: string; running: boolean; waiting: boolean; restrictTools?: readonly string[] };
const sessions = new Map<string, FakeSession & { isRunning(): boolean; isWaitingForUser(): boolean; isAlive(): boolean }>();
let root = "";
let previousRoot: string | undefined;
let previousSessions: typeof globalThis.__ompSessions;

function setSession(state: FakeSession) {
  sessions.set(state.sessionId, { ...state, isRunning: () => state.running, isWaitingForUser: () => state.waiting, isAlive: () => true });
}
const receiptPath = () => join(root, "runtime-activity", `${process.pid}.json`);
const receipt = () => JSON.parse(readFileSync(receiptPath(), "utf8")) as { runningSessionIds: string[] };
const nextTimer = () => new Promise((resolve) => setTimeout(resolve, 5));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cuelo-running-change-"));
  previousRoot = process.env.CUELO_EXTERNAL_UPDATE_ROOT;
  process.env.CUELO_EXTERNAL_UPDATE_ROOT = root;
  previousSessions = globalThis.__ompSessions;
  sessions.clear();
  globalThis.__ompSessions = sessions as unknown as typeof globalThis.__ompSessions;
  globalThis.__cueloRuntimeActivityWritten = undefined;
});

afterEach(() => {
  globalThis.__ompSessions = previousSessions;
  if (previousRoot === undefined) delete process.env.CUELO_EXTERNAL_UPDATE_ROOT;
  else process.env.CUELO_EXTERNAL_UPDATE_ROOT = previousRoot;
  globalThis.__cueloRuntimeActivityWritten = undefined;
  rmSync(root, { recursive: true, force: true });
});

test("a burst of progress notifications records once, after the burst, with the final state", async () => {
  setSession({ sessionId: "a", running: true, waiting: false });
  for (let frame = 0; frame < 50; frame++) {
    scheduleRunningChange();
    if (frame === 20) setSession({ sessionId: "b", running: true, waiting: false });
    if (frame === 40) setSession({ sessionId: "a", running: false, waiting: false });
  }
  expect(() => readFileSync(receiptPath())).toThrow();
  await nextTimer();
  expect(receipt().runningSessionIds).toEqual(["b"]);

  // Repeated frames with no state change leave the receipt alone.
  writeFileSync(receiptPath(), "sentinel");
  for (let frame = 0; frame < 50; frame++) scheduleRunningChange();
  await nextTimer();
  expect(readFileSync(receiptPath(), "utf8")).toBe("sentinel");
});

test("a state boundary records at once and absorbs the deferred progress notification", async () => {
  setSession({ sessionId: "a", running: true, waiting: false });
  scheduleRunningChange();
  setSession({ sessionId: "b", running: true, waiting: false, restrictTools: ["read"] });
  notifyRunningChange();
  expect(receipt().runningSessionIds).toEqual(["a", "b"]);

  // Forget the dedupe key: a timer that still fired would rewrite the file.
  writeFileSync(receiptPath(), "sentinel");
  globalThis.__cueloRuntimeActivityWritten = undefined;
  await nextTimer();
  expect(readFileSync(receiptPath(), "utf8")).toBe("sentinel");

  // Shutdown path: the session stops and the boundary call records it without waiting for a timer.
  setSession({ sessionId: "a", running: false, waiting: false });
  setSession({ sessionId: "b", running: false, waiting: false });
  scheduleRunningChange();
  notifyRunningChange();
  expect(receipt().runningSessionIds).toEqual([]);
});

test("an immediate notification absorbs a progress notification another bundle deferred", async () => {
  let fired = 0;
  // Another module copy of the registry deferred through the shared process slot.
  globalThis.__cueloDeferredRunningChange = setTimeout(() => { fired++; }, 0);
  scheduleRunningChange();
  setSession({ sessionId: "a", running: true, waiting: false });
  notifyRunningChange();
  expect(globalThis.__cueloDeferredRunningChange).toBeUndefined();
  await nextTimer();
  expect(fired).toBe(0);
  expect(receipt().runningSessionIds).toEqual(["a"]);
});
