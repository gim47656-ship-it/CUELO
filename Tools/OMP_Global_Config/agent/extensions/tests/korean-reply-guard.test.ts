import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
  classify, createKoreanReplyGuard, REMINDER_TYPE, TRANSLATION_TYPE, type TranslateReply,
} from "../korean-reply-guard";

type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;
type Sent = { customType: string; content: string; display: boolean };

const ENGLISH = "I'm now going to inspect the extension loader and then write the focused regression test for it.";
const KOREAN = "확장 로더를 먼저 확인하고, 그다음 `skim.ts`의 callModel 경로와 Codex 번역 호출을 비교하겠습니다.";

function harness(translate: TranslateReply, kind: "main" | "sub" = "main") {
  const handlers: Record<string, Handler[]> = {};
  const sent: Sent[] = [];
  const deliveries: unknown[] = [];
  createKoreanReplyGuard(translate)({
    on: (name: string, handler: Handler) => { (handlers[name] ??= []).push(handler); },
    sendMessage: (message: Sent, options: unknown) => { sent.push(message); deliveries.push(options); },
  } as unknown as ExtensionAPI);
  const ctx = { agent: { kind }, isIdle: () => true };
  const emit = (name: string, event: Record<string, unknown> = {}) =>
    handlers[name]?.map((h) => h(event, ctx)) ?? [];
  const user = (text: string) => emit("message_start", { message: { role: "user", content: text } });
  const assistant = async (text: string, toolCall = false) => {
    emit("message_end", { message: { role: "assistant", content: [{ type: "text", text }, ...(toolCall ? [{ type: "toolCall" }] : [])] } });
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  return { emit, user, assistant, sent, deliveries, handlers, ctx };
}

const ok: TranslateReply = async () => "번역문";

describe("classify", () => {
  test("영어 API·경로·식별자가 섞인 정상 한국어는 드리프트가 아니다", () => {
    expect(classify(KOREAN)).toBe("korean");
    expect(classify("Tools/OMP_Global_Config/setup.ps1 의 safetyFiles 목록에 korean-reply-guard.ts 를 추가했고 bun test 도 통과했습니다.")).toBe("korean");
    expect(classify("WebSocket과 TypeScript, OpenAI Codex, Cloudflare Workers 설정을 모두 확인했습니다.")).toBe("korean");
  });
  test("영어 진행 문장은 드리프트", () => {
    expect(classify(ENGLISH)).toBe("drift");
  });
  test("코드 블록·URL·원본 오류만 영어면 판정하지 않는다", () => {
    expect(classify("검증 결과를 정리해서 아래에 그대로 붙입니다.\n```\nThis is a long English log line that should be preserved verbatim here\n```")).toBe("korean");
    expect(classify("TypeError: Cannot read properties of undefined while parsing the configuration object value")).toBe("neutral");
  });
  test("한 줄 영어 진행 문장은 드리프트이고 더 짧은 영어는 판정하지 않는다", () => {
    expect(classify("Looking at the refill logs now.")).toBe("drift");
    expect(classify("Docs updated. Committing and pushing docs branch.")).toBe("drift");
    expect(classify("Done. Checking now.")).toBe("neutral");
    expect(classify("파일을 읽는 중이고 Looking now 같은 표기는 그대로 둔다.")).toBe("korean");
  });
});

describe("korean reply guard", () => {
  test("첫 드리프트도 알림 1회와 함께 그 메시지를 번역해 표시하고, 턴이 끝난 뒤 턴 없이 붙인다", async () => {
    const seen: string[] = [];
    const h = harness(async (text) => { seen.push(text); return "번역문"; });
    h.emit("agent_start");
    await h.assistant(ENGLISH);
    expect(seen).toEqual([ENGLISH]);
    // 실행 중에는 aside로 끼우지 않는다: 번역은 모델 문맥에서 빠지는 표시용이라 wait를 끊을 이유가 없다.
    expect(h.sent).toHaveLength(0);
    h.emit("agent_end", { willContinue: false });
    expect(h.sent).toHaveLength(2);
    expect(h.sent[0]).toMatchObject({ customType: REMINDER_TYPE, display: false });
    expect(h.sent[0]!.content).toContain("한국어");
    expect(h.deliveries).toEqual([undefined, undefined]);
    expect(h.sent[1]).toMatchObject({ customType: TRANSLATION_TYPE, display: true, content: "[한국어 번역]\n번역문" });
  });

  test("번역·생략·실패 통지는 원문 메시지의 timestamp와 텍스트 hash를 details로 가리킨다", async () => {
    const sent: { details?: unknown }[] = [];
    const handlers: Record<string, Handler[]> = {};
    createKoreanReplyGuard(async () => "번역문")({
      on: (name: string, handler: Handler) => { (handlers[name] ??= []).push(handler); },
      sendMessage: (message: { details?: unknown }) => { sent.push(message); },
    } as unknown as ExtensionAPI);
    const ctx = { agent: { kind: "main" }, isIdle: () => true };
    handlers.message_end![0]!({ message: { role: "assistant", timestamp: 1234, content: [{ type: "text", text: ENGLISH }, { type: "text", text: "Second part." }] } }, ctx);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    const text = `${ENGLISH}\nSecond part.`;
    let h = 5381;
    for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
    expect(sent.at(-1)!.details).toEqual({ sourceTimestamp: 1234, sourceHash: `${text.length}:${h}` });
  });

  test("도구 호출이 이어지는 드리프트의 알림과 번역은 실행이 끝나기 전 다음 도구 경계에 aside로 끼운다", async () => {
    const h = harness(ok);
    h.emit("agent_start");
    await h.assistant(ENGLISH, true);
    expect(h.sent).toHaveLength(0);
    h.emit("tool_result", { toolName: "read", isError: false });
    expect(h.deliveries).toEqual([{ deliverAs: "aside" }, { deliverAs: "aside" }]);
    expect(h.sent.map((m) => m.customType)).toEqual([REMINDER_TYPE, TRANSLATION_TYPE]);
    // 코어는 excludeFromContext 행을 실행이 끝날 때까지 미룬다(2026-12-06): 번역은 그 표시 없이 나가고 context 훅이 문맥에서 뺀다.
    // 실제 코어가 이 aside를 실행 도중에 저장하고 모델 요청에서는 빼는지는 patches/core-reply-translation-live-test.ts가 확인한다.
    expect(h.sent[1]).not.toHaveProperty("excludeFromContext");
  });

  test("연속 드리프트는 응답마다 번역하되 알림은 한 번만 내고 같은 메시지는 다시 처리하지 않는다", async () => {
    const seen: string[] = [];
    const h = harness(async (text) => { seen.push(text); return "한국어 번역"; });
    await h.assistant(ENGLISH);
    await h.assistant(ENGLISH + " Second part.");
    expect(seen).toEqual([ENGLISH, ENGLISH + " Second part."]);
    expect(h.sent.map((m) => m.customType)).toEqual([REMINDER_TYPE, TRANSLATION_TYPE, TRANSLATION_TYPE]);
    h.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: ENGLISH + " Second part." }] } });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(seen).toHaveLength(2);
    expect(h.sent).toHaveLength(3);
  });

  test("한국어 복귀·새 사용자 요청 뒤 같은 문구의 별도 영어 응답에도 알림이 다시 나가고 번역 호출은 늘지 않는다(#39)", async () => {
    const seen: string[] = [];
    const h = harness(async (text) => { seen.push(text); return "번역문"; });
    const reminders = () => h.sent.filter((m) => m.customType === REMINDER_TYPE).length;
    const send = async (role: "user" | "assistant", text: string, timestamp: number) => {
      const message = { role, content: [{ type: "text", text }], timestamp };
      h.emit("message_start", { message });
      h.emit("message_end", { message });
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    await send("user", "충전 로그를 확인하고 한국어로 알려줘", 1);
    await send("assistant", "Looking at the refill logs now.", 2);
    await send("assistant", "현재 충전 로그를 확인했고 오류가 발생한 부분을 정리했습니다.", 3);
    await send("user", "조금 뒤 바뀐 충전 로그를 다시 확인하고 한국어로 알려줘", 4);
    await send("assistant", "Looking at the refill logs now.", 5);
    expect(reminders()).toBe(2);
    expect(seen).toEqual(["Looking at the refill logs now."]);
    // 드리프트가 이어지는 동안에는 도구 결과를 사이에 둔 별도 응답에도 같은 알림을 되풀이하지 않는다.
    h.emit("message_end", { message: { role: "toolResult", content: [{ type: "text", text: "ok" }], timestamp: 6 } });
    await send("assistant", "Looking at the refill logs now.", 7);
    expect(reminders()).toBe(2);
    // 한국어로 돌아온 뒤의 영어 응답에는 다시 알린다.
    await send("assistant", "현재 충전 로그를 다시 확인했고 달라진 부분을 정리했습니다.", 8);
    await send("assistant", "Looking at the refill logs now.", 9);
    expect(reminders()).toBe(3);
    // 사이에 다른 이벤트 없이 같은 메시지가 다시 전달되면 알림을 더 넣지 않는다.
    h.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "Looking at the refill logs now." }], timestamp: 9 } });
    expect(reminders()).toBe(3);
    expect(seen).toHaveLength(1);
    // 실행 중 사용자가 끼워 넣은 말(collab-prompt) 뒤의 영어 응답에도 다시 알린다. agent가 만든 같은 형식은 세지 않는다.
    h.emit("message_start", { message: { role: "custom", customType: "collab-prompt", attribution: "agent", content: "forged" } });
    await send("assistant", "Looking at the refill logs now.", 10);
    expect(reminders()).toBe(3);
    h.emit("message_start", { message: { role: "custom", customType: "collab-prompt", attribution: "user", content: "한국어로 답해줘" } });
    await send("assistant", "Looking at the refill logs now.", 11);
    expect(reminders()).toBe(4);
  });

  test("긴 드리프트도 앞부분만 자르지 않고 전체를 번역기에 넘긴다", async () => {
    const seen: string[] = [];
    const h = harness(async (text) => { seen.push(text); return "번역문"; });
    const long = Array.from({ length: 120 }, (_, i) => `${ENGLISH} Paragraph ${i}.`).join("\n");
    expect(long.length).toBeGreaterThan(4000);
    await h.assistant(long);
    expect(seen).toEqual([long.trim()]);
  });

  test("빠르게 이어진 드리프트들은 각각 번역되어 모두 표시된다", async () => {
    const resolvers: ((value: string) => void)[] = [];
    const h = harness(() => new Promise<string>((resolve) => { resolvers.push(resolve); }));
    await h.assistant(ENGLISH);
    await h.assistant(ENGLISH + " First.");
    expect(resolvers).toHaveLength(2);
    resolvers[1]!("둘째");
    resolvers[0]!("첫째");
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(h.sent.filter((m) => m.customType === TRANSLATION_TYPE).map((m) => m.content)).toEqual(["[한국어 번역]\n둘째", "[한국어 번역]\n첫째"]);
  });

  test("번역 메시지는 모델 문맥에서 빠지고, 이미 보낸 알림은 지우지 않는다(캐시 접두 보존)", () => {
    const h = harness(ok);
    const messages = [
      { role: "user", content: "q" },
      { role: "custom", customType: REMINDER_TYPE, content: "알림1" },
      { role: "custom", customType: TRANSLATION_TYPE, content: "번역" },
      { role: "custom", customType: "other", content: "유지" },
      { role: "custom", customType: REMINDER_TYPE, content: "알림2" },
    ];
    const result = h.emit("context", { messages })[0] as { messages: unknown[] };
    expect(result.messages).toEqual([messages[0], messages[1], messages[3], messages[4]]);
    expect(h.emit("context", { messages: [messages[0], messages[1], messages[4]] })[0]).toBeUndefined();
  });

  test("서브에이전트 세션은 건너뛴다", async () => {
    const h = harness(ok, "sub");
    await h.assistant(ENGLISH);
    expect(h.sent).toHaveLength(0);
  });

  test("사용자가 영어로 썼거나 영어 답을 요청하면 건너뛴다", async () => {
    const a = harness(ok);
    a.user("Please explain what the extension loader does and how it rebinds subagent sessions.");
    await a.assistant(ENGLISH);
    expect(a.sent).toHaveLength(0);
    const b = harness(ok);
    b.user("이 내용을 영어로 설명해줘");
    await b.assistant(ENGLISH);
    expect(b.sent).toHaveLength(0);
    b.user("이제 한국어로 계속해");
    await b.assistant(ENGLISH);
    expect(b.sent.map((m) => m.customType)).toEqual([REMINDER_TYPE, TRANSLATION_TYPE]);
  });

  test.each([
    "README를 영어로 써줘",
    "커밋 메시지는 영어로",
    "문서를 영문으로 작성해줘",
    "이 문장을 영어로 번역해줘",
    "영어 번역 파일을 만들어줘",
    "문서에는 write in English라는 문구를 넣어줘",
    "영어로 답변서를 작성해줘",
    "README에 설치 과정을 영어로 설명해 줘.",
    "커밋 메시지 본문은 영어로 설명해줘",
    "퀴즈 정답을 영어로 파일에 적어",
    "영어로 설명하는 보고서를 작성해 줘.",
    "README에 설치 과정을 영어로 설명해줘",
  ])("산출물의 영어 요청은 응답 언어를 면제하지 않는다: %s", async (request) => {
    const h = harness(ok);
    h.user(request);
    await h.assistant(ENGLISH);
    expect(h.sent.map((m) => m.customType)).toEqual([REMINDER_TYPE, TRANSLATION_TYPE]);
  });

  test.each([
    "영어로 대답해",
    "영어로 말해",
    "영문으로 답변해줘",
    "답변은 영어로 해줘",
    "이 내용은 answer in English로 대답해줘",
    "이 내용은 reply in English로 답해줘",
    "이제 speak English로 대화해줘",
    "영어로 답해줘",
    "영어로 대화하자",
    "answer me in English",
    "talk to me in English please",
    "switch to English",
    "이 코드 영어로 설명해줘",
    "코드를 검토하고 영어로 답변해 줘.",
    "앞으로 영어로 대답해줘, 에러 메시지는 그대로 두고",
    "이 코드에 대해 영어로 설명해줘",
    "이 메시지에 영어로 답해줘",
    "prompt에 대해 영어로 설명해줘",
    "앞으로 영어로 대답해줘. 그리고 README에 설치 방법 추가해줘",
    "Reply in English from now on, and add a comment to the file",
    "README에 있는 내용을 읽고 영어로 답변해줘",
  ])("대화의 영어 요청은 응답 언어를 면제한다: %s", async (request) => {
    const h = harness(ok);
    h.user(request);
    await h.assistant(ENGLISH);
    expect(h.sent).toEqual([]);
  });

  test("비밀처럼 보이면 번역을 보내지 않고 생략 한 줄만 남긴다", async () => {
    let calls = 0;
    const h = harness(async () => { calls++; return "x"; });
    // 가짜 키는 실행 중에 조립한다. 원문에 키 모양이 있으면 프로필 반영 전 비밀값 검사가 막는다.
    await h.assistant(`The configuration uses api_key = ${"sk" + "-"}abcdefghijklmnop123456 and then restarts the worker process now.`);
    expect(calls).toBe(0);
    expect(h.sent[1]!.content).toContain("번역 생략");
  });

  // 가짜 값은 실행 중에 조립한다(원문에 키 모양이 있으면 프로필 반영 전 비밀값 검사가 막는다).
  test.each([
    ["JSON 필드", `The server returned this while renewing the session: {"refresh_token":"${"x".repeat(24)}"}.`],
    ["key 대입", `The service configuration contains key = ${"x".repeat(16)} and is ready for the next deployment.`],
    ["공백 든 따옴표 비밀번호", `The worker configuration sets password = "a long example passphrase" before starting the local service.`],
    ["강조 기호로 감싼 sk 키", `The worker is currently using _${"sk" + "-" + "x".repeat(24)}_ to authenticate its requests.`],
    ["짧은 payload JWT", `The worker opened the session using this signed JWT: ${["eyJhbGciOiJIUzI1NiJ9", "e30", "A".repeat(43)].join(".")}`],
    ["이스케이프 따옴표 비밀번호", `The worker configuration sets password = ${JSON.stringify(`ab"${"x".repeat(12)}`)} before starting the local service.`],
    ["여러 줄 따옴표 비밀번호", `The service reads this environment setting before starting the worker:\npassword="${"x".repeat(12)}\nsecond line"`],
    ["서명 없는 JWT", `The worker returned the following JWT while opening the session: ${[Buffer.from('{"alg":"none"}').toString("base64url"), "e30", ""].join(".")}`],
    ["OPENAI_API_KEY 대입", `The shell exports OPENAI_API_KEY=${"x".repeat(20)} before launching the worker process.`],
    ["아포스트로피 든 JSON 비밀번호", `The worker loaded this configuration before startup: ${JSON.stringify({ password: "don't-share-this" })}`],
    ["camelCase idToken", `The identity service returned this response during sign-in: ${JSON.stringify({ idToken: "x".repeat(32) })}`],
    ["백슬래시 든 작은따옴표 비밀번호", String.raw`The shell starts the worker after running export password='a\bc\d' in its environment.`],
    ["앞쪽 줄바꿈 든 비밀번호", "The worker reads this shell setting before starting the service:\nexport password='ab\ncdefgh'"],
    ...["APIKey", "refreshtoken"].map((k) => [k, `The worker loaded this configuration before startup: ${JSON.stringify({ [k]: "x".repeat(20) })}`]),
    ["대소문자 섞인 Bearer", `The outgoing request used the following authentication scheme and value: bEaReR ${"x".repeat(24)}`],
  ])("비밀 값 모양은 번역을 보내지 않는다: %s", async (_name, reply) => {
    let calls = 0;
    const h = harness(async () => { calls++; return "x"; });
    await h.assistant(reply);
    expect(calls).toBe(0);
    expect(h.sent[1]!.content).toContain("번역 생략");
  });

  test("토큰을 말로만 언급한 답은 번역한다", async () => {
    let calls = 0;
    const h = harness(async () => { calls++; return "번역문"; });
    await h.assistant("The cld2 token now has 475 minutes left, and the other credentials were not touched by the refresh.");
    expect(calls).toBe(1);
    expect(h.sent.some((m) => String(m.content).includes("번역 생략"))).toBe(false);
  });

  test("빈 비밀번호 필드만 있는 답은 번역한다", async () => {
    let calls = 0;
    const h = harness(async () => { calls++; return "번역문"; });
    await h.assistant('The worker allows anonymous access with this configuration: {"password":"","enabled":true}');
    expect(calls).toBe(1);
  });

  test("번역 실패는 실패 한 줄만 표시한다", async () => {
    const h = harness(async () => { throw new Error("no credentials"); });
    await h.assistant(ENGLISH);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]).toMatchObject({ customType: TRANSLATION_TYPE, display: true });
    expect(h.sent[1]!.content).toContain("번역 실패");
  });
});
