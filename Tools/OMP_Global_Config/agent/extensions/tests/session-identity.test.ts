import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { onSessionLifecycle } from "../lib/session-identity";

// core는 session_start를 런타임 초기화 때 한 번만 보내고 `/new`·resume·fork·reload는 session_switch로 알린다.
// reload는 같은 세션 파일을 다시 읽는 switch라 session id가 그대로다. 아래 테스트는 같은 id와 다른 id의 전환을 가르고
// 확장이 실제로 내는 결과(안내 전송·차단)와 늦게 도착한 판정의 격리를 본다.

type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;

interface Session {
  id: string;
  branch: unknown[];
}

function fakePi() {
  const handlers: Record<string, Handler[]> = {};
  const sent: Array<{ customType?: string; content?: unknown }> = [];
  const pi = {
    on: (name: string, handler: Handler) => { (handlers[name] ??= []).push(handler); },
    sendMessage: (message: { customType?: string; content?: unknown }) => { sent.push(message); },
    // The real SDK always gives extensions a per-session event bus.
    events: { emit: () => {}, on: () => () => false },
  } as unknown as ExtensionAPI;
  return { pi, handlers, sent };
}

function contextFor(session: Session, extra: Record<string, unknown> = {}) {
  return { cwd: "test", ...extra, sessionManager: { getSessionId: () => session.id, getBranch: () => session.branch } };
}

describe("onSessionLifecycle", () => {
  function recorder() {
    const { pi, handlers } = fakePi();
    const calls: string[] = [];
    onSessionLifecycle(pi, { start: (ctx) => calls.push(`start:${ctx.sessionManager.getSessionId()}`), reload: (ctx) => calls.push(`reload:${ctx.sessionManager.getSessionId()}`) });
    const emit = (name: string, id?: string) =>
      handlers[name]!.forEach((handler) => handler({}, { sessionManager: { getSessionId: () => id } }));
    return { calls, emit };
  }

  test("session_start와 다른 id로 옮긴 switch는 start, 같은 id switch는 reload로 가른다", () => {
    const r = recorder();
    r.emit("session_start", "a");
    r.emit("session_switch", "a");
    r.emit("session_switch", "b");
    r.emit("session_switch", "b");
    r.emit("session_switch", "a");
    expect(r.calls).toEqual(["start:a", "reload:a", "start:b", "reload:b", "start:a"]);
  });

  test("메시지에서 새 세션으로 갈라지는 session_branch도 start다", () => {
    const r = recorder();
    r.emit("session_start", "a");
    r.emit("session_branch", "b");
    r.emit("session_switch", "b");
    expect(r.calls).toEqual(["start:a", "start:b", "reload:b"]);
  });

  test("같은 세션이라는 증거가 없으면 start로 본다(id를 못 읽거나 start를 아직 못 본 경우)", () => {
    const r = recorder();
    r.emit("session_switch", "a");
    r.emit("session_switch", "a");
    r.emit("session_switch", undefined);
    r.emit("session_switch", undefined);
    expect(r.calls).toEqual(["start:a", "reload:a", "start:undefined", "start:undefined"]);
  });

  test("reload 처리기를 주지 않으면 같은 id switch는 아무것도 하지 않는다", () => {
    const { pi, handlers } = fakePi();
    const calls: string[] = [];
    onSessionLifecycle(pi, { start: () => calls.push("start") });
    const ctx = { sessionManager: { getSessionId: () => "a" } };
    handlers.session_start!.forEach((handler) => handler({}, ctx));
    handlers.session_switch!.forEach((handler) => handler({}, ctx));
    expect(calls).toEqual(["start"]);
  });
});
