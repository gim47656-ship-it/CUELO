import assert from "node:assert/strict";
import test from "node:test";

import {
  describeUpdateCleanup,
  heartbeatRecovery,
  recordServerRestartReturn,
  readUpdateResumeIntent,
  settleUpdateReturn,
  takeServerRestartReturn,
  UPDATE_WAKE_EVENT,
  updateCleanupAutoHideMs,
  type UpdateCleanupSnapshot,
  type UpdateResumeIntent,
} from "./update-maintenance-client";

/** The browser globals these tests replace are deliberately fake, so they are written through an untyped view. */
interface FakeFetchReply { ok: boolean; json: () => Promise<{ sessionId: string } | { schemaVersion: number; resumed: boolean; wake: { wake: boolean } }> }
interface HarnessGlobals {
  sessionStorage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  window: { dispatchEvent: (event: { type: string; detail: unknown }) => boolean };
  fetch: (url: string, init?: { body?: string }) => Promise<FakeFetchReply>;
  CustomEvent: new (type: string, init?: { detail?: unknown }) => { type: string; detail: unknown };
}
/** Installs a type-checked fake into one of the globals this harness replaces. */
const setGlobal = <K extends keyof HarnessGlobals>(key: K, value: HarnessGlobals[K]) => {
  Reflect.set(globalThis, key, value);
};
/** The real slot is saved opaquely and only ever written back; a slot that was absent is deleted again on restore. */
const saveGlobal = (key: keyof HarnessGlobals): unknown => Reflect.get(globalThis, key);
const restoreGlobal = (key: keyof HarnessGlobals, saved: unknown) => {
  if (saved === undefined) Reflect.deleteProperty(globalThis, key);
  else Reflect.set(globalThis, key, saved);
};


function fakeSessionStorage(store: Map<string, string>): Pick<Storage, "getItem" | "setItem" | "removeItem"> {
  return {
    getItem: (key: string) => (store.get(key) ?? null),
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
  };
}

function cleanup(overrides: Partial<UpdateCleanupSnapshot> = {}): UpdateCleanupSnapshot {
  return {
    status: "succeeded",
    currentTarget: null,
    completedCount: 3,
    totalCount: 3,
    removedCount: 2,
    keptCount: 1,
    elapsedSeconds: 114,
    failureCount: 0,
    ...overrides,
  };
}

test("정리가 끝난 상태 줄은 실패를 포함해 닫을 수 있고 스스로 사라진다", () => {
  for (const status of (["succeeded", "skipped", "failed", "pending-approval"] as const)) {
    const banner = describeUpdateCleanup(cleanup({ status, failureCount: status === "failed" ? 1 : 0 }));
    assert.equal(banner.dismissible, true, `${status}는 닫을 수 있어야 한다`);
    assert.ok(
      typeof banner.autoHideMs === "number" && banner.autoHideMs > 0,
      `${status}는 스스로 사라져야 한다`,
    );
  }
});

test("정리 실패는 성공보다 오래 남지만 업데이트 실패로 표시하지 않는다", () => {
  const failed = describeUpdateCleanup(cleanup({ status: "failed", failureCount: 1 }));
  const succeeded = describeUpdateCleanup(cleanup({ status: "succeeded" }));
  assert.ok(failed.autoHideMs !== null && succeeded.autoHideMs !== null && failed.autoHideMs > succeeded.autoHideMs);
  assert.equal(failed.tone, "warning");
  assert.match(failed.detail, /업데이트 자체는 성공/);
  assert.match(failed.detail, /실패 1건/);
});

test("정리 진행 중은 사라지지 않고, 정리 receipt가 없는 완료 줄은 정해진 시간 뒤 스스로 사라진다", () => {
  const running = describeUpdateCleanup(cleanup({ status: "running", currentTarget: "stage" }));
  assert.equal(running.dismissible, false);
  assert.equal(running.autoHideMs, null);
  assert.equal(updateCleanupAutoHideMs("running"), null);
  // 정리 단계가 없는 옛 갱신이나 receipt 기록 실패로 끝내 receipt가 오지 않아도 줄은 남지 않는다.
  const missing = describeUpdateCleanup(null);
  assert.equal(missing.dismissible, true);
  const missingAutoHideMs = updateCleanupAutoHideMs(null);
  assert.ok(typeof missingAutoHideMs === "number" && missingAutoHideMs > 0);
  assert.equal(missing.autoHideMs, updateCleanupAutoHideMs(null));
});

test("정리 승인 대기는 완료로 표시하지 않고 삭제가 남았음을 알린다", () => {
  const pending = describeUpdateCleanup(cleanup({ status: "pending-approval", completedCount: 0, removedCount: 0 }));
  assert.equal(pending.tone, "neutral");
  assert.match(pending.title, /승인 대기/);
  assert.doesNotMatch(pending.title, /정리 완료/);
  assert.match(pending.detail, /승인 후 실행/);
});

function withSessionStorage(run: (store: Map<string, string>) => void) {
  const original = saveGlobal("sessionStorage");
  const store = new Map<string, string>();
  setGlobal("sessionStorage", fakeSessionStorage(store));
  try {
    run(store);
  } finally {
    restoreGlobal("sessionStorage", original);
  }
}

test("재시작 복귀 알림은 복원된 같은 세션 화면에서 한 번만 뜬다", () => {
  withSessionStorage((store) => {
    recordServerRestartReturn("session-a");
    assert.ok(store.has("ompweb-drafts-for-reload-v1"), "새로고침 전에 draft를 남긴다");
    assert.equal(takeServerRestartReturn(null), false, "세션 복원 전 첫 화면은 기록을 가져가지 않는다");
    assert.equal(takeServerRestartReturn("session-b"), false, "다른 세션 화면에는 뜨지 않는다");
    assert.equal(takeServerRestartReturn("session-a"), true);
    assert.equal(takeServerRestartReturn("session-a"), false, "같은 복귀를 다시 알리지 않는다");
  });
});

test("오래된 재시작 복귀 기록은 이번 화면의 복귀로 보지 않고 버린다", () => {
  withSessionStorage((store) => {
    recordServerRestartReturn("session-a");
    assert.equal(takeServerRestartReturn("session-a", Date.now() + 61_000), false);
    assert.equal(store.has("cuelo-restart-return-v1"), false);
  });
});

test("망이 잠깐 끊겼다 같은 서버로 돌아오면 새로고침하지 않고 대기 화면만 걷는다", () => {
  // 폰 와이파이·모바일 전환으로 heartbeat가 두 번 실패하면 재시작 대기 화면이 뜬다. 서버는 그대로다.
  assert.equal(heartbeatRecovery(true, "4211-1790000000", "4211-1790000000"), "resume");
  // 서버가 실제로 다시 떴으면(배포·재시작) 대기 화면이 없었어도 새 빌드로 다시 연다.
  assert.equal(heartbeatRecovery(true, "4211-1790000000", "5120-1790000600"), "reload");
  assert.equal(heartbeatRecovery(false, "4211-1790000000", "5120-1790000600"), "reload");
  // 서버 식별값을 모르면 재시작 대기 뒤에는 예전처럼 다시 연다.
  assert.equal(heartbeatRecovery(true, null, "5120-1790000600"), "reload");
  assert.equal(heartbeatRecovery(true, "4211-1790000000", undefined), "reload");
  assert.equal(heartbeatRecovery(false, "4211-1790000000", "4211-1790000000"), "continue");
});

const REQUEST_ID = "a".repeat(32);
const STAGE_HASH = "b".repeat(64);
const CLIENT_ID = "client_failed_return_123456";

function resumeIntent(overrides: Partial<UpdateResumeIntent> = {}): UpdateResumeIntent {
  return {
    schemaVersion: 2,
    requestId: REQUEST_ID,
    stageHash: STAGE_HASH,
    clientId: CLIENT_ID,
    sessionId: "session-a",
    resumeUrl: "/?session=session-a",
    ...overrides,
  };
}

/** 실패 복귀 판단이 쓰는 브라우저 전역만 흉내 낸다. fetch는 호출 자체를 기록한다. */
interface FakeEvent { type: string; detail: unknown }
interface FakeFetch { url: string; body: { action?: string } | null }

async function withReturnBrowser(run: (browser: { store: Map<string, string>; events: FakeEvent[]; fetches: FakeFetch[] }) => Promise<void>) {
  const keys = ["sessionStorage", "window", "fetch", "CustomEvent"] as const;
  const original = new Map<keyof HarnessGlobals, unknown>(keys.map((key) => [key, saveGlobal(key)]));
  const store = new Map<string, string>();
  const events: FakeEvent[] = [];
  const fetches: FakeFetch[] = [];
  setGlobal("sessionStorage", fakeSessionStorage(store));
  setGlobal("CustomEvent", class { type: string; detail: unknown; constructor(type: string, init?: { detail?: unknown }) { this.type = type; this.detail = init?.detail; } });
  setGlobal("window", { dispatchEvent: (event: FakeEvent) => { events.push(event); return true; } });
  setGlobal("fetch", async (url: string, init?: { body?: string }) => {
    fetches.push({ url, body: init?.body ? JSON.parse(init.body) : null });
    if (String(url).startsWith("/api/sessions/")) return { ok: true, json: async () => ({ sessionId: "session-a" }) };
    return { ok: true, json: async () => ({ schemaVersion: 2, resumed: true, wake: { wake: true } }) };
  });
  try {
    await run({ store, events, fetches });
  } finally {
    for (const key of keys) {
      restoreGlobal(key, original.get(key));
    }
  }
}

/** The stored failure-notice record the client reads back; the client keeps this shape private. */
interface FailureRecord { schemaVersion: number; requestId: string; stageHash: string; clientId: string; sessionId: string; wake: boolean }

function failureRecord(overrides: Partial<FailureRecord> = {}) {
  const record: FailureRecord = {
    schemaVersion: 1,
    requestId: REQUEST_ID,
    stageHash: STAGE_HASH,
    clientId: CLIENT_ID,
    sessionId: "session-a",
    wake: true,
    ...overrides,
  };
  return JSON.stringify(record);
}

test("업데이트 실패 뒤 복귀한 화면은 resume 명령을 다시 보내지 않고 이미 시작된 실패 통지 run에 붙는다", async () => {
  await withReturnBrowser(async ({ store, events, fetches }) => {
    store.set("ompweb-update-resume-intent-v2", JSON.stringify(resumeIntent()));
    store.set("ompweb-update-failure-return-v1", failureRecord());

    assert.equal(await settleUpdateReturn(resumeIntent()), "failed");
    assert.deepEqual(fetches, [], "resume-confirm·failure-notify·새 prompt를 보내지 않는다");
    assert.equal(store.has("ompweb-update-resume-intent-v2"), false, "끝난 실패 request의 resume 의도는 지운다");
    assert.equal(store.has("ompweb-update-failure-return-v1"), false, "실패 복귀는 한 번만 처리한다");
    assert.equal(store.has("ompweb-update-return-v1"), false, "실패를 업데이트 완료 기록으로 남기지 않는다");
    assert.deepEqual(events.map((event) => [event.type, event.detail]), [[UPDATE_WAKE_EVENT, { sessionId: "session-a" }]]);
    // 세션 전환 등으로 복귀 effect가 다시 돌아도 남은 의도가 없으므로 아무것도 다시 보내지 않는다.
    assert.equal(readUpdateResumeIntent(), null);
    assert.deepEqual(fetches, []);
  });
});

test("서버 실패 통지가 run을 세우지 않았으면 실패 복귀는 깨우지 않는다", async () => {
  await withReturnBrowser(async ({ store, events, fetches }) => {
    store.set("ompweb-update-failure-return-v1", failureRecord({ wake: false }));
    assert.equal(await settleUpdateReturn(resumeIntent()), "failed");
    assert.deepEqual(fetches, []);
    assert.deepEqual(events, []);
  });
});

test("request·stage·탭 중 하나라도 다른 실패 기록은 이번 복귀를 실패로 바꾸지 않고 기존 성공 복귀 확인을 그대로 탄다", async () => {
  for (const mismatch of [{ requestId: "c".repeat(32) }, { stageHash: "d".repeat(64) }, { clientId: "client_other_tab_1234567" }]) {
    await withReturnBrowser(async ({ store, events, fetches }) => {
      store.set("ompweb-update-failure-return-v1", failureRecord(mismatch));
      store.set("ompweb-update-resume-intent-v2", JSON.stringify(resumeIntent()));

      assert.equal(await settleUpdateReturn(resumeIntent()), "resumed", JSON.stringify(mismatch));
      assert.deepEqual(fetches.map((call) => call.body?.action ?? call.url.split("?")[0]), ["/api/sessions/session-a", "resume-confirm"]);
      assert.equal(store.has("ompweb-update-resume-intent-v2"), false);
      assert.equal(store.has("ompweb-update-failure-return-v1"), false, "쓸 수 없는 남은 실패 기록은 버린다");
      assert.deepEqual(events.map((event) => event.detail), [{ sessionId: "session-a" }]);
    });
  }
});
