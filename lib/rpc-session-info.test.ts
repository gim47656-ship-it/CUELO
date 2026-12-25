import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentSessionLike } from "./omp-types";
import { getRpcSessionInfos, type AgentSessionWrapper } from "./rpc-manager";
import { readSessionActivity } from "./session-reader";


/** Every member optional, nested members included; function members keep their real parameters (checked) while results are the fake's own behaviour. */
type DeepPartial<T> = T extends (...args: infer A) => unknown
  ? (...args: A) => unknown
  : T extends readonly (infer E)[]
    ? DeepPartial<E>[]
    : T extends object
      ? { [K in keyof T]?: DeepPartial<T[K]> | T[K] }
      : T;

function makeRuntimeSession({ id, filePath, running, entries }: { id: string; filePath: string; running: boolean; entries: DeepPartial<ReturnType<AgentSessionLike["sessionManager"]["getEntries"]>> }): AgentSessionWrapper {
  const timestamp = "2026-08-12T01:02:03.000Z";
  const manager = {
    getHeader: () => ({ type: "session", id, cwd: "/tmp/runtime-cwd", timestamp }),
    getEntries: () => entries,
    getSessionFile: () => filePath,
    getSessionName: () => undefined,
  };
  const session: DeepPartial<AgentSessionWrapper> = {
    isAlive: () => true,
    isRunning: () => running,
    inner: { sessionManager: manager },
    get sessionId() { return id; },
    get sessionFile() { return filePath; },
    get cwd() { return "/tmp/runtime-cwd"; },
  };
  // The registry reads only liveness, running state, ids and the session manager.
  return session as AgentSessionWrapper;
}

test("lists an accepted new prompt before its session file exists", (t) => {
  const previousRegistry = globalThis.__ompSessions;
  const timestamp = "2026-08-12T01:02:04.000Z";
  const visible = makeRuntimeSession({
    id: "visible-runtime",
    filePath: join(tmpdir(), "pi-web-missing-runtime-session.jsonl"),
    running: true,
    entries: [{
      type: "message",
      id: "u1",
      parentId: null,
      timestamp,
      message: {
        role: "user",
        content: [{ type: "text", text: "first" }, { type: "text", text: "prompt" }],
      },
    }],
  });
  const emptyEnsureSession = makeRuntimeSession({
    id: "empty-runtime",
    filePath: join(tmpdir(), "pi-web-missing-empty-session.jsonl"),
    running: false,
    entries: [],
  });
  globalThis.__ompSessions = new Map([
    ["visible-runtime", visible],
    ["empty-runtime", emptyEnsureSession],
  ]);
  t.after(() => {
    globalThis.__ompSessions = previousRegistry;
  });

  const infos = getRpcSessionInfos();

  assert.equal(infos.length, 1);
  assert.equal(infos[0].id, "visible-runtime");
  assert.equal(infos[0].firstMessage, "first prompt");
  assert.equal(infos[0].messageCount, 1);
  assert.equal(infos[0].transient, true);
});

test("keeps an idle runtime visible once its JSONL file exists", (t) => {
  const previousRegistry = globalThis.__ompSessions;
  const dir = mkdtempSync(join(tmpdir(), "pi-web-runtime-session-"));
  const filePath = join(dir, "session.jsonl");
  writeFileSync(filePath, "persisted\n");
  globalThis.__ompSessions = new Map([["persisted-runtime", makeRuntimeSession({
    id: "persisted-runtime",
    filePath,
    running: false,
    entries: [],
  })]]);
  t.after(() => {
    globalThis.__ompSessions = previousRegistry;
    rmSync(dir, { recursive: true, force: true });
  });

  const infos = getRpcSessionInfos();

  assert.equal(infos.length, 1);
  assert.equal(infos[0].transient, false);
});

test("a live session is listed at the same activity time as its file", async (t) => {
  const previousRegistry = globalThis.__ompSessions;
  const dir = mkdtempSync(join(tmpdir(), "pi-web-runtime-session-"));
  t.after(() => {
    globalThis.__ompSessions = previousRegistry;
    rmSync(dir, { recursive: true, force: true });
  });
  const at = (time: string) => `2026-08-12T${time}.000Z`;
  const answer = (time: string) => ({ type: "message" as const, id: "a1", parentId: "u1", timestamp: at(time), message: { role: "assistant" as const, timestamp: Date.parse(at("02:01:00")), content: [{ type: "text" as const, text: "done" }] } });
  // The second case is a clock set back between the prompt and the answer.
  for (const time of ["02:09:00", "01:59:00"]) {
    const entries = [
      { type: "message" as const, id: "u1", parentId: null, timestamp: at("02:00:00"), message: { role: "user" as const, timestamp: 1, content: "question" } },
      answer(time),
      { type: "custom" as const, id: "c1", parentId: "a1", timestamp: at("02:20:00"), customType: "prompt-prefix-snapshot", data: {} },
    ];
    const filePath = join(dir, "session.jsonl");
    writeFileSync(filePath, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    globalThis.__ompSessions = new Map([["live", makeRuntimeSession({ id: "live", filePath, running: false, entries })]]);
    assert.equal(getRpcSessionInfos()[0].modified, at(time));
    assert.equal((await readSessionActivity(filePath)).last, at(time));
  }
});
