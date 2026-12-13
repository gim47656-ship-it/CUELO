import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { PROMPT_SUGGESTION_STATUS_KEY } from "../lib/prompt-suggestion-status";
import { createPromptSuggestion, parseSuggestion, type suggestNext } from "../prompt-suggestion";

type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;

const NOTICE = "[하네스 통지] 이 세션이 시작한 CUELO 업데이트가 끝나 런타임이 새 버전으로 교체됐고, 이 세션이 그 위에서 재개됐습니다.\nrequestId=abc stageHash=def";

function harness(suggest: typeof suggestNext, kind: "main" | "sub" = "main", branch: unknown[] = []) {
  const handlers: Record<string, Handler[]> = {};
  const statuses: (string | undefined)[] = [];
  createPromptSuggestion(suggest)({ on: (name: string, handler: Handler) => { (handlers[name] ??= []).push(handler); } } as unknown as ExtensionAPI);
  const ctx = {
    agent: { kind },
    sessionManager: { getSessionId: () => "s1", getBranch: () => branch },
    ui: { setStatus: (key: string, text: string | undefined) => { if (key === PROMPT_SUGGESTION_STATUS_KEY) statuses.push(text); } },
  };
  const emit = (name: string, event: Record<string, unknown> = {}) => handlers[name]?.forEach((h) => h(event, ctx));
  const user = (text: string) => emit("message_start", { message: { role: "user", content: text } });
  /** A finished run; `opener` is the prompt that started it (agent_end messages begin with it). */
  const end = async (text: string, extra: Record<string, unknown> = {}, opener?: Record<string, unknown>) => {
    const reply = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
    emit("agent_end", { messages: opener ? [opener, reply] : [reply], ...extra });
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  return { emit, user, end, statuses, sessionManager: ctx.sessionManager };
}

describe("parseSuggestion", () => {
  test("keeps the first line and strips list markers and wrapping quotes", () => {
    expect(parseSuggestion("\n\"다시 켜줘\"\n설명")).toBe("다시 켜줘");
    expect(parseSuggestion("- 테스트 돌려봐")).toBe("테스트 돌려봐");
  });
  test("treats a skip, an empty reply or a rambling line as no suggestion", () => {
    expect(parseSuggestion("SKIP")).toBeUndefined();
    expect(parseSuggestion("skip.")).toBeUndefined();
    expect(parseSuggestion(`테스트 돌려봐\n${"설명 ".repeat(70)}`)).toBeUndefined();
    expect(parseSuggestion("  \n ")).toBeUndefined();
    expect(parseSuggestion("가".repeat(201))).toBeUndefined();
  });
});

describe("prompt-suggestion extension", () => {
  test("publishes the suggestion after a finished Main turn, built from the user's words and the reply", async () => {
    const prompts: string[] = [];
    const h = harness(async (prompt) => { prompts.push(prompt); return "다시 켜줘"; });
    h.user("리뷰단에서 네온하는거없냐");
    await h.end("교차검수에는 Neon이 없어.");
    expect(h.statuses.at(-1)).toBe("다시 켜줘");
    expect(prompts[0]).toContain("리뷰단에서 네온하는거없냐");
    expect(prompts[0]).toContain("교차검수에는 Neon이 없어.");
  });

  test("coalesces only pending or displayed duplicates until the next user message", async () => {
    const calls: string[] = [];
    let release!: (value: string) => void;
    const h = harness((prompt) => {
      calls.push(prompt);
      return new Promise<string>((resolve) => { release = resolve; });
    });
    h.user("계속");
    await h.end("결과 확인", { willContinue: true, awaitingAsyncWork: true });
    await h.end("결과 확인");
    release("보여줘");
    await Promise.resolve();
    expect(h.statuses.at(-1)).toBe("보여줘");
    await h.end("결과 확인");
    expect(calls).toHaveLength(1);
    expect(h.statuses.at(-1)).toBe("보여줘");
    h.user("계속");
    await h.end("결과 확인");
    expect(calls).toHaveLength(2);
    expect(calls[1]!.match(/<user>\n계속/g)).toHaveLength(2);
    h.emit("session_shutdown");
    release("늦은 제안");
    await Promise.resolve();
    expect(h.statuses).not.toContain("늦은 제안");
  });

  test("switching sessions aborts the old request even when the restored conversation is identical", async () => {
    const signals: AbortSignal[] = [];
    let release!: (value: string) => void;
    const h = harness((_prompt, _ctx, signal) => {
      signals.push(signal);
      return signals.length === 1 ? new Promise<string>((resolve) => { release = resolve; }) : Promise.resolve("new");
    }, "main", [{ type: "message", message: { role: "user", content: "check" } }]);
    h.emit("session_start");
    await h.end("done");
    h.sessionManager.getSessionId = () => "s2";
    h.emit("session_switch");
    await h.end("done");
    release("old");
    await Promise.resolve();
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
    expect(h.statuses.at(-1)).toBe("new");
    expect(h.statuses).not.toContain("old");
  });

  test("failed or absent replies can retry; a secret outside an identical tail cancels stale output", async () => {
    let calls = 0;
    const h = harness(async () => {
      if (++calls === 1) throw new Error("offline");
      return calls === 2 ? undefined : "다음";
    });
    h.user("확인해줘");
    const reply = "a".repeat(4100);
    for (let i = 0; i < 3; i++) await h.end(reply);
    expect(h.statuses.at(-1)).toBe("다음");
    await h.end(`password: demo-value\n${reply}`);
    expect(calls).toBe(3);
    expect(h.statuses.at(-1)).toBeUndefined();
  });

  test("a new user message clears the shown suggestion and drops an answer still in flight", async () => {
    let release!: (value: string) => void;
    const h = harness(() => new Promise<string>((resolve) => { release = resolve; }));
    h.user("첫 질문");
    await h.end("답");
    h.user("다른 질문");
    release("늦은 제안");
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(h.statuses.at(-1)).toBeUndefined();
    expect(h.statuses).not.toContain("늦은 제안");
  });

  test("suggests while the run only waits for background work, since the user can answer then", async () => {
    const h = harness(async () => "셋 다 해줘");
    h.user("측정해줘");
    await h.end("측정 끝. 통합에 무엇을 넣을지 정해 줘.", { willContinue: true, awaitingAsyncWork: true });
    expect(h.statuses.at(-1)).toBe("셋 다 해줘");
  });

  test("skips subagents, self-continuing or aborted runs, and prompts that look like secrets", async () => {
    let calls = 0;
    const count = async () => { calls++; return "x"; };
    const sub = harness(count, "sub");
    sub.user("질문");
    await sub.end("답");
    const main = harness(count);
    main.user("질문");
    await main.end("답", { willContinue: true });
    main.emit("agent_end", { messages: [{ role: "assistant", content: [{ type: "text", text: "중단" }], stopReason: "aborted" }] });
    main.user("배포 서버 password: hunter2 로 바꿔야 해");
    await main.end("답");
    expect(calls).toBe(0);
  });

  test("a turn that only mentions a secret word still gets a suggestion", async () => {
    let calls = 0;
    const h = harness(async () => { calls++; return "x"; });
    h.user("로그인 해야 함");
    await h.end("그러면 토큰이 그 폴더 안 파일에 저장돼요.");
    expect(calls).toBe(1);
  });

  test("a Korean heading such as 「토큰: …」 is prose, a Korean secret name with a value is not", async () => {
    let calls = 0;
    const h = harness(async () => { calls++; return "x"; });
    h.user("분석해봐");
    await h.end("**토큰: 사실상 끝났어요**\n- 주입 글자의 80%는 작업 내용입니다.");
    expect(calls).toBe(1);
    h.user("다시");
    await h.end(`토큰: ${"사실상 끝났어요".normalize("NFD")}`);
    expect(calls).toBe(2);
    h.user("다음");
    await h.end("설정에 비밀번호: hunter2 가 들어 있습니다.");
    await h.end("인증키 = \"abc-123\" 로 바꿨습니다.");
    expect(calls).toBe(2);
  });

  test("screens the whole message for secrets, not only the part that fits in the prompt", async () => {
    let calls = 0;
    const h = harness(async () => { calls++; return "x"; });
    h.user(`password: demo-value\n${"x".repeat(1_489)}`);
    await h.end("OK");
    expect(calls).toBe(0);
  });

  test("an image-only message also drops the previous turn's late suggestion", async () => {
    let release!: (value: string) => void;
    const h = harness(() => new Promise<string>((resolve) => { release = resolve; }));
    h.user("첫 질문");
    await h.end("답");
    h.emit("message_start", { message: { role: "user", content: [{ type: "image" }] } });
    release("늦은 제안");
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(h.statuses).not.toContain("늦은 제안");
  });

  test("a harness resume notice is not the user's words; the user's words come back from the session after a restart", async () => {
    const prompts: string[] = [];
    const said = (text: string, extra: Record<string, unknown> = {}) => ({ type: "message", message: { role: "user", content: [{ type: "text", text }], ...extra } });
    const branch = [said("배포 이어서 끝내놔라"), said(NOTICE), said("숨은 교정", { attribution: "agent" })];
    const h = harness(async (prompt) => { prompts.push(prompt); return "결과 정리해줘"; }, "main", branch);
    h.emit("session_start");
    h.user(NOTICE);
    await h.end("세 PC 배포까지 끝났어.", {}, { role: "user", content: NOTICE });
    expect(h.statuses.at(-1)).toBe("결과 정리해줘");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("배포 이어서 끝내놔라");
    expect(prompts[0]).not.toContain("[하네스 통지]");
    expect(prompts[0]).not.toContain("숨은 교정");
  });

  test("a run opened by a hidden reminder or correction keeps the suggestion of the run before it", async () => {
    let calls = 0;
    const h = harness(async () => `제안 ${++calls}`);
    h.user("끝내놔");
    await h.end("다 끝났어. 긴 최종 보고.");
    await h.end("할 일 목록만 고쳤어.", {}, { role: "developer", content: "<system-reminder>todo</system-reminder>", attribution: "agent" });
    await h.end("정정할게.", {}, { role: "custom", customType: "helper-model-report-guard", display: false, attribution: "agent", content: "x" });
    expect(calls).toBe(1);
    expect(h.statuses.at(-1)).toBe("제안 1");

    await h.end("백그라운드 측정 결과야.", {}, { role: "custom", customType: "async-result", display: true, attribution: "agent", content: "done" });
    expect(calls).toBe(2);
    expect(h.statuses.at(-1)).toBe("제안 2");
  });
});
