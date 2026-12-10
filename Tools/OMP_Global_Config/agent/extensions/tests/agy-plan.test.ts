import { describe, expect, test } from "bun:test";
import { AGY_PLAN_TYPE, createAgyPlan } from "../agy-plan";
import type { DispatchPlanner, PlanBrief, PlanOutcome } from "../lib/agy-planner";

type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;
const PLAN: PlanOutcome = {
  ok: true,
  model: "agy/gemini-fixture",
  scope: "repo",
  plan: { slices: [{ title: "Fix parser", files: ["lib/parse.ts"], dependsOn: [], verification: "bun test lib/parse.test.ts", risks: [] }], risks: ["none"], simplify: [] },
};

/** `/agy-plan` 확장 하나를 붙인 가짜 세션. 플래너 호출은 `release`로 끝낸다. */
function session(options: { planner?: DispatchPlanner | null; kind?: string; idle?: boolean } = {}) {
  const handlers: Record<string, Handler[]> = {};
  const commands: Record<string, { handler: (args: string, ctx: unknown) => Promise<void> }> = {};
  const sent: { message: { customType: string; content: string; display: boolean }; options?: unknown }[] = [];
  const notices: { text: string; level: string }[] = [];
  const calls: { briefs: readonly PlanBrief[]; cwd: string; signal: AbortSignal }[] = [];
  let finish: ((outcome: PlanOutcome) => void) | undefined;
  const planner: DispatchPlanner = options.planner ?? ((briefs, cwd, signal) => {
    calls.push({ briefs, cwd, signal });
    return new Promise((resolve) => { finish = resolve; });
  });
  const pi = {
    on: (name: string, handler: Handler) => { (handlers[name] ??= []).push(handler); },
    registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) => { commands[name] = command; },
    sendMessage: (message: never, sendOptions?: unknown) => { sent.push({ message, options: sendOptions }); },
  };
  createAgyPlan(async () => (options.planner === null ? undefined : planner))(pi as never);
  let idle = options.idle ?? true;
  const ctx = {
    cwd: "/tmp/project",
    agent: { kind: options.kind ?? "main" },
    sessionManager: { getSessionId: () => "s1" },
    isIdle: () => idle,
    ui: { notify: (text: string, level: string) => { notices.push({ text, level }); } },
  };
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 5));
  return {
    sent, notices, calls,
    command: (args: string) => commands["agy-plan"].handler(args, ctx),
    input: (text: string, source = "rpc") => (handlers.input ?? []).map((handler) => handler({ text, source }, ctx)),
    emit: (name: string) => (handlers[name] ?? []).forEach((handler) => handler({}, ctx)),
    setIdle: (value: boolean) => { idle = value; },
    async release(outcome: PlanOutcome = PLAN) {
      await settle();
      finish?.(outcome);
      await settle();
    },
    settle,
  };
}

describe("/agy-plan", () => {
  test("posts the plan to an idle session without starting a turn, and sends the brief to the planner", async () => {
    const s = session();
    await s.command("  파서 버그 고칠 계획  ");
    await s.release();
    expect(s.calls.map(({ briefs, cwd }) => ({ briefs, cwd }))).toEqual([{ briefs: [{ title: "agy-plan", brief: "파서 버그 고칠 계획" }], cwd: "/tmp/project" }]);
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0].options).toBeUndefined();
    expect(s.sent[0].message.customType).toBe(AGY_PLAN_TYPE);
    expect(s.sent[0].message.display).toBe(true);
    expect(s.sent[0].message.content).toContain("[agy 계획] agy/gemini-fixture, 저장소 사본을 읽고 세운 계획");
    expect(s.sent[0].message.content).toContain("1. Fix parser");
  });

  test("a plan that arrives while Main works waits for the next turn instead of interrupting it", async () => {
    const s = session();
    await s.command("계획");
    s.setIdle(false);
    await s.release();
    expect(s.sent.map(({ options }) => options)).toEqual([{ deliverAs: "nextTurn" }]);
  });

  test("the web prompt path is handled for Main RPC input only", async () => {
    const s = session();
    expect(await Promise.all(s.input("/agy-plan 웹에서 보낸 요청"))).toEqual([{ action: "handled" }]);
    expect(await Promise.all(s.input("/agy-plan 다른 경로", "extension"))).toEqual([undefined]);
    expect(await Promise.all(s.input("/agy-planner 아님"))).toEqual([undefined]);
    await s.release();
    expect(s.calls.map(({ briefs }) => briefs[0].brief)).toEqual(["웹에서 보낸 요청"]);
    expect(s.sent).toHaveLength(1);

    const maker = session({ kind: "subagent" });
    await maker.command("계획");
    expect(await Promise.all(maker.input("/agy-plan 계획"))).toEqual([undefined]);
    await maker.settle();
    expect([maker.calls.length, maker.sent.length, maker.notices.length]).toEqual([0, 0, 0]);
  });

  test("an empty request, a missing planner and a failed plan only notify", async () => {
    const empty = session();
    await empty.command("   ");
    expect(empty.notices.map(({ level }) => level)).toEqual(["warning"]);

    const unset = session({ planner: null });
    await unset.command("계획");
    await unset.settle();
    expect(unset.notices.at(-1)?.text).toContain("modelRoles.dispatchPlanner");
    expect(unset.sent).toEqual([]);

    const failing = session();
    await failing.command("계획");
    await failing.release({ ok: false, reason: "agy/x unavailable (timeout): no answer" });
    expect(failing.notices.at(-1)).toEqual({ text: "/agy-plan 실패: agy/x unavailable (timeout): no answer", level: "warning" });
    expect(failing.sent).toEqual([]);
  });

  test("a second request while one runs is refused, and a session switch cancels the running plan", async () => {
    const s = session();
    await s.command("첫 계획");
    await s.settle();
    await s.command("둘째 계획");
    await s.settle();
    expect(s.calls).toHaveLength(1);
    expect(s.notices.at(-1)?.text).toContain("아직 진행 중");

    s.emit("session_switch");
    expect(s.calls[0].signal.aborted).toBe(true);
    await s.release();
    expect(s.sent).toEqual([]);

    await s.command("다시");
    await s.release();
    expect(s.sent).toHaveLength(1);
  });

  test("a planner that throws is reported, not left as an unhandled rejection", async () => {
    const s = session({ planner: async () => { throw new Error("ENOSPC: no space left on device"); } });
    await s.command("계획");
    await s.settle();
    expect(s.notices.at(-1)).toEqual({ text: "/agy-plan 실패: ENOSPC: no space left on device", level: "warning" });
    expect(s.sent).toEqual([]);
    await s.command("다시");
    await s.settle();
    expect(s.notices.at(-1)?.text).toContain("ENOSPC");
  });

  test("a session shutdown while the planner is looked up starts nothing", async () => {
    const s = session();
    const started = s.command("계획");
    s.emit("session_shutdown");
    await started;
    await s.settle();
    expect([s.calls.length, s.notices.length, s.sent.length]).toEqual([0, 0, 0]);
  });
});
