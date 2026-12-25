/**
 * SSE 구독 정리 계약. module mock은 프로세스 전역이라 케이스마다 이 파일을 자식 프로세스로 띄워
 * 그 안에서만 rpc-manager 등을 대체한다(lib/update-interrupt.test.ts와 같은 격리 규약).
 */
import { expect, mock, spyOn, test } from "bun:test";
import { createMessageUpdateCoalescer, type EventListener } from "@/lib/rpc/events";
import { spawnSync } from "node:child_process";

const CASES = [
  "left-during-start", "abort-then-cancel", "cancel-only", "same-entry", "changed-entry", "retry-entry", "sync-failure",
  "delayed-failure", "pending", "chat", "passive-same", "passive-changed", "passive-missing", "passive-maintenance",
  "passive-read-failure", "passive-undelivered", "slow-reader",
] as const;

if (process.env.EVENTS_ROUTE_CASE) {
  const state = { subscribed: 0, unsubscribed: 0, starts: 0, savedReads: 0, watchers: 0, onStart: () => {} };
  const scenario = process.env.EVENTS_ROUTE_CASE;
  const passive = scenario.startsWith("passive-");
  const dialogs = scenario === "pending" || scenario === "chat" ? ["first", "last"] : [];
  // Full streams still cold-start their session; entries streams in these cases find it already live.
  const warm = !passive && !dialogs.length && scenario !== "left-during-start" && scenario !== "delayed-failure";
  let reads = 0;
  let leaf = scenario.endsWith("-entry") || passive ? "current" : null;
  let forward: EventListener | undefined;
  let watcher: ((session: unknown) => void) | undefined;
  const session = {
    cwd: "/tmp",
    isAlive: () => true,
    getPendingExtensionUiIds: () => dialogs,
    inner: { agent: {}, isStreaming: false, sessionManager: {
      getLeafId: () => leaf,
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
    getRpcSession: () => warm ? session : undefined,
    startRpcSession: async () => {
      state.starts++;
      state.onStart();
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { session };
    },
    watchRpcSessionStart: (_id: string, next: (session: unknown) => void) => {
      watcher = next;
      state.watchers++;
      return () => {
        watcher = undefined;
        state.watchers--;
      };
    },
    createMessageUpdateCoalescer,
    toToolProgressEvent: () => null,
  }));
  mock.module("@/lib/session-reader", () => ({
    resolveSessionPath: async (id: string) => scenario === "passive-missing" ? null : `/fake/${id}.jsonl`,
    buildSessionContext: () => ({ messages: [] }),
    omitOpaqueReplayData: () => { throw new Error("Unexpected chat frame on entries-only stream"); },
  }));
  mock.module("./cold-snapshot", () => ({
    readSavedLeafId: async () => scenario === "passive-same" ? "current" : "newer",
    readSavedSnapshot: async () => {
      state.savedReads++;
      if (scenario === "passive-read-failure") throw new Error("EIO");
      // A frame the writer cannot serialize is dropped without closing the stream.
      const context = scenario === "passive-undelivered" ? { toJSON: () => { throw new Error("unserializable"); } } : { messages: ["saved"] };
      return { entryId: "newer", context };
    },
  }));
  mock.module("@/lib/request-security", () => ({ isApiRequestAllowed: () => true }));
  mock.module("@/lib/update-maintenance", () => ({
    getUpdateMutationBlock: () => null,
    getUpdateTurnAdmissionBlock: () => scenario === "passive-maintenance" ? { phase: "DRAINING" } : null,
    UpdateTurnAdmissionError: class extends Error {},
  }));

  const { GET } = await import("./route");
  const client = new AbortController();
  const known = scenario === "changed-entry" ? "previous" : "current";
  const entries = ["delayed-failure", "left-during-start", "slow-reader"].includes(scenario) || dialogs.length ? "0" : "1";
  const req = new Request(`http://127.0.0.1/api/agent/s1/events?entries=${entries}&knownEntry=${known}&view=${scenario}`, {
    signal: client.signal,
    headers: scenario === "retry-entry" ? { "Last-Event-ID": "newer" } : {},
  });
  const ctx = { params: Promise.resolve({ id: "s1" }) };
  const decode = (chunk: { value?: Uint8Array }) => new TextDecoder().decode(chunk.value);

  if (process.env.EVENTS_ROUTE_CASE === "left-during-start") {
    state.onStart = () => client.abort();
    const res = await GET(req, ctx);
    if (state.subscribed !== state.unsubscribed) throw new Error(`leaked ${state.subscribed - state.unsubscribed} subscription(s)`);
    await res.body?.cancel();
  } else if (scenario === "passive-missing") {
    const res = await GET(req, ctx);
    if (res.status !== 404 || state.starts) throw new Error(`status ${res.status}, starts ${state.starts}`);
  } else if (scenario === "passive-maintenance") {
    const res = await GET(req, ctx);
    const body = await res.text();
    if (body !== "retry: 1000\n\n" || res.headers.get("content-type") !== "text/event-stream" || state.starts) {
      throw new Error(`maintenance ${JSON.stringify(body)}, starts ${state.starts}`);
    }
  } else if (passive) {
    const res = await GET(req, ctx);
    const reader = res.body!.getReader();
    const connected = decode(await reader.read());
    if (!connected.includes('"type":"connected","sessionId":"s1"}') || state.starts || state.subscribed) {
      throw new Error(`passive open booted or subscribed: ${connected} starts=${state.starts} subscribed=${state.subscribed}`);
    }
    if (scenario === "passive-read-failure") {
      const end = await Promise.race([reader.read(), Bun.sleep(1000).then(() => null)]);
      if (!end?.done || state.watchers !== 0 || state.subscribed) throw new Error(`failed sync left the stream open: watchers ${state.watchers}`);
      console.log("CASE OK");
      process.exit(0);
    }
    if (scenario === "passive-changed") {
      const frame = decode(await reader.read());
      if (!frame.includes("id: newer\n") || !frame.includes('"messages":["saved"]')) throw new Error(frame);
      leaf = "newer";
    } else if (scenario === "passive-undelivered") {
      await Bun.sleep(20);
      if (state.savedReads !== 1) throw new Error("Saved snapshot was not attempted");
      leaf = "newer";
      watcher!(session);
      // The dropped saved frame did not move the cursor, so the live start sends that leaf.
      if (reads !== 1) throw new Error(`live start skipped the undelivered leaf: reads ${reads}`);
      const frame = decode(await reader.read());
      if (!frame.includes("id: newer\n") || !frame.includes("session_snapshot")) throw new Error(frame);
      reads = 0;
    } else {
      await Bun.sleep(20);
      if (state.savedReads) throw new Error("Read the whole saved file for an unchanged cursor");
    }
    if (!watcher) throw new Error("Passive stream is not waiting for a start");
    // A real start (prompt, background run, external command) registers the wrapper.
    watcher(session);
    if (state.subscribed !== 1 || reads !== 0) throw new Error(`start attach: subscribed ${state.subscribed}, reads ${reads}`);
    watcher(session);
    if (state.subscribed !== 1) throw new Error("Re-subscribed the same wrapper");
    forward!({ type: "agent_start" });
    forward!({ type: "turn_start" });
    forward!({ type: "session_snapshot", sessionId: "s1", entryId: "after-run", context: { messages: [] } });
    const run = decode(await reader.read());
    if (!run.includes('data: {"type":"agent_start"}')) throw new Error(run);
    const snapshot = decode(await reader.read());
    if (!snapshot.includes("id: after-run\n")) throw new Error(snapshot);
    await reader.cancel();
    if (state.unsubscribed !== 1 || state.watchers !== 0) throw new Error(`cleanup: unsubscribed ${state.unsubscribed}, watchers ${state.watchers}`);
  } else if (scenario === "slow-reader") {
    const res = await GET(req, ctx);
    // Nobody reads yet, and the cumulative copies together exceed the stream's 16 MiB limit.
    const text = "x".repeat(8 * 1024 * 1024);
    for (let n = 1; n <= 4; n++) {
      forward!({ type: "message_update", message: { n, text } });
      await Bun.sleep(50);
    }
    if (state.unsubscribed) throw new Error("A slow reader lost its stream to superseded updates");
    const reader = res.body!.getReader();
    if (!decode(await reader.read()).includes('"type":"connected"')) throw new Error("Missing connected frame");
    const latest = decode(await reader.read());
    if (!latest.includes('"message":{"n":4,')) throw new Error(`Stale update: ${latest.slice(0, 80)}`);
    forward!({ type: "message_end", message: { n: 5 } });
    const end = decode(await reader.read());
    if (!end.includes('"type":"message_end","message":{"n":5}')) throw new Error(end.slice(0, 80));
    forward!({ type: "message_update", message: { n: 6 } });
    await reader.cancel();
    if (state.unsubscribed !== 1) throw new Error("Slow stream leaked its subscription");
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
    if (!(await reader.read()).done || state.unsubscribed !== 1 || state.watchers !== 0) throw new Error("Failed delivery leaked subscriber");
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
        const frame = decode(await reader.read());
        if (!frame.includes(`"title":"${id}"`) || !frame.includes('"replayed":true')) throw new Error(frame);
      }
    }
    if (scenario === "same-entry" && reads !== 0) throw new Error("Rebuilt identical transcript");
    if (scenario === "changed-entry" || scenario === "retry-entry") {
      if (reads !== 1) throw new Error("Missed changed transcript");
      const frame = decode(await reader.read());
      if (!frame.includes("id: current\n") || !frame.includes("session_snapshot")) throw new Error(frame);
    }
    if (process.env.EVENTS_ROUTE_CASE === "abort-then-cancel") client.abort();
    await reader.cancel();
    if (state.subscribed !== 1 || state.unsubscribed !== 1 || state.watchers !== 0) {
      throw new Error(`subscribed ${state.subscribed}, unsubscribed ${state.unsubscribed}, watchers ${state.watchers}`);
    }
    if (warm && state.starts) throw new Error("Warm stream started a session");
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
