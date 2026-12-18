/**
 * SSE 구독 정리 계약. module mock은 프로세스 전역이라 케이스마다 이 파일을 자식 프로세스로 띄워
 * 그 안에서만 rpc-manager 등을 대체한다(lib/update-interrupt.test.ts와 같은 격리 규약).
 */
import { expect, mock, spyOn, test } from "bun:test";
import { createMessageUpdateCoalescer, type EventListener } from "@/lib/rpc/events";
import { spawnSync } from "node:child_process";

const CASES = ["left-during-start", "abort-then-cancel", "cancel-only", "same-entry", "changed-entry", "retry-entry", "sync-failure", "delayed-failure", "pending", "chat"] as const;

if (process.env.EVENTS_ROUTE_CASE) {
  const state = { subscribed: 0, unsubscribed: 0, onStart: () => {} };
  const scenario = process.env.EVENTS_ROUTE_CASE;
  const dialogs = scenario === "pending" || scenario === "chat" ? ["first", "last"] : [];
  let reads = 0;
  let forward: EventListener | undefined;
  const session = {
    cwd: "/tmp",
    isAlive: () => true,
    getPendingExtensionUiIds: () => dialogs,
    inner: { agent: {}, sessionManager: {
      getLeafId: () => scenario.endsWith("-entry") ? "current" : null,
      getEntries: () => { reads++; return []; },
    } },
    onEvent: (listener: EventListener) => {
      forward = listener;
      for (const id of dialogs) listener({ type: "extension_ui_request", id, method: "confirm", title: id });
      if (scenario === "sync-failure") listener({ type: "session_snapshot" });
      state.subscribed++;
      return () => {
        state.unsubscribed++;
      };
    },
  };
  mock.module("@/lib/rpc-manager", () => ({
    getRpcSession: () => undefined,
    startRpcSession: async () => {
      state.onStart();
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { session };
    },
    createMessageUpdateCoalescer,
    toToolProgressEvent: () => null,
  }));
  mock.module("@/lib/session-reader", () => ({
    resolveSessionPath: async (id: string) => `/fake/${id}.jsonl`,
    buildSessionContext: () => ({ messages: [] }),
    omitOpaqueReplayData: () => { throw new Error("Unexpected chat frame on entries-only stream"); },
  }));
  mock.module("@/lib/request-security", () => ({ isApiRequestAllowed: () => true }));
  mock.module("@/lib/update-maintenance", () => ({
    getUpdateMutationBlock: () => null,
    UpdateTurnAdmissionError: class extends Error {},
  }));

  const { GET } = await import("./route");
  const client = new AbortController();
  const known = scenario === "changed-entry" ? "previous" : "current";
  const entries = scenario === "delayed-failure" || dialogs.length ? "0" : "1";
  const req = new Request(`http://127.0.0.1/api/agent/s1/events?entries=${entries}&knownEntry=${known}&view=${scenario}`, {
    signal: client.signal,
    headers: scenario === "retry-entry" ? { "Last-Event-ID": "newer" } : {},
  });
  const ctx = { params: Promise.resolve({ id: "s1" }) };

  if (process.env.EVENTS_ROUTE_CASE === "left-during-start") {
    state.onStart = () => client.abort();
    const res = await GET(req, ctx);
    if (state.subscribed !== state.unsubscribed) throw new Error(`leaked ${state.subscribed - state.unsubscribed} subscription(s)`);
    await res.body?.cancel();
  } else if (scenario.endsWith("-failure")) {
    const intervals = spyOn(globalThis, "setInterval");
    const cleared = spyOn(globalThis, "clearInterval");
    const fail = () => { throw new TypeError("Controller is already closed"); };
    const enqueue = spyOn(ReadableStreamDefaultController.prototype, "enqueue");
    if (scenario === "sync-failure") enqueue.mockImplementation(fail);
    const res = await GET(req, ctx);
    const reader = res.body!.getReader();
    if (scenario === "delayed-failure") {
      await reader.read();
      enqueue.mockImplementation(fail);
      if (!forward) throw new Error("No event subscriber");
      forward({ type: "message_update" });
      if (state.unsubscribed) throw new Error("Expected a deferred update");
    }
    if (!(await reader.read()).done || state.unsubscribed !== 1) throw new Error("Failed delivery leaked subscriber");
    const timers = intervals.mock.results;
    if (timers.length !== (scenario === "sync-failure" ? 0 : 2)) throw new Error("Unexpected heartbeat count");
    for (const timer of timers) {
      if (!cleared.mock.calls.some(([handle]) => handle === timer.value)) throw new Error("Heartbeat leaked");
    }
  } else {
    const res = await GET(req, ctx);
    const reader = res.body!.getReader();
    await reader.read();
    if (dialogs.length) {
      for (const id of scenario === "pending" ? dialogs : ["last"]) {
        const frame = new TextDecoder().decode((await reader.read()).value);
        if (!frame.includes(`"title":"${id}"`) || !frame.includes('"replayed":true')) throw new Error(frame);
      }
    }
    if (scenario === "same-entry" && reads !== 0) throw new Error("Rebuilt identical transcript");
    if (scenario === "changed-entry" || scenario === "retry-entry") {
      if (reads !== 1) throw new Error("Missed changed transcript");
      const frame = new TextDecoder().decode((await reader.read()).value);
      if (!frame.includes("id: current\n") || !frame.includes("session_snapshot")) throw new Error(frame);
    }
    if (process.env.EVENTS_ROUTE_CASE === "abort-then-cancel") client.abort();
    await reader.cancel();
    if (state.subscribed !== 1 || state.unsubscribed !== 1) throw new Error(`subscribed ${state.subscribed}, unsubscribed ${state.unsubscribed}`);
  }
  console.log("CASE OK");
  process.exit(0);
} else {
  for (const name of CASES) {
    test(`agent SSE releases its session subscription: ${name}`, () => {
      const result = spawnSync(process.execPath, ["run", import.meta.path], {
        env: { ...process.env, EVENTS_ROUTE_CASE: name },
        encoding: "utf8",
        timeout: 5000,
      });
      expect(`${result.stdout}${result.stderr}`).toContain("CASE OK");
      expect(result.status).toBe(0);
    });
  }
}
