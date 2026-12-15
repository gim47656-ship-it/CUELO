/**
 * SSE 구독 정리 계약. module mock은 프로세스 전역이라 케이스마다 이 파일을 자식 프로세스로 띄워
 * 그 안에서만 rpc-manager 등을 대체한다(lib/update-interrupt.test.ts와 같은 격리 규약).
 */
import { expect, mock, test } from "bun:test";
import { spawnSync } from "node:child_process";

const CASES = ["left-during-start", "abort-then-cancel", "cancel-only", "same-entry", "changed-entry", "retry-entry"] as const;

if (process.env.EVENTS_ROUTE_CASE) {
  const state = { subscribed: 0, unsubscribed: 0, onStart: () => {} };
  const scenario = process.env.EVENTS_ROUTE_CASE;
  let reads = 0;
  const session = {
    cwd: "/tmp",
    isAlive: () => true,
    getPendingExtensionUiIds: () => [],
    inner: { sessionManager: {
      getLeafId: () => scenario.endsWith("-entry") ? "current" : null,
      getEntries: () => { reads++; return []; },
    } },
    onEvent: () => {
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
    createMessageUpdateCoalescer: (encode: (event: unknown) => void) => ({ push: encode, close() {}, flush() {} }),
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
  const req = new Request(`http://127.0.0.1/api/agent/s1/events?entries=1&knownEntry=${known}`, {
    signal: client.signal,
    headers: scenario === "retry-entry" ? { "Last-Event-ID": "newer" } : {},
  });
  const ctx = { params: Promise.resolve({ id: "s1" }) };

  if (process.env.EVENTS_ROUTE_CASE === "left-during-start") {
    state.onStart = () => client.abort();
    const res = await GET(req, ctx);
    if (state.subscribed !== state.unsubscribed) throw new Error(`leaked ${state.subscribed - state.unsubscribed} subscription(s)`);
    await res.body?.cancel();
  } else {
    const res = await GET(req, ctx);
    const reader = res.body!.getReader();
    await reader.read();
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
      });
      expect(`${result.stdout}${result.stderr}`).toContain("CASE OK");
      expect(result.status).toBe(0);
    });
  }
}
