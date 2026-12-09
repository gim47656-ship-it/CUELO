import assert from "node:assert/strict";
import test from "node:test";
import {
  SIDE_CHAT_CHAR_LIMIT,
  SIDE_CHAT_INDEX_KEY,
  SIDE_CHAT_LOG_PREFIX,
  SIDE_CHAT_MAX_AGE_MS,
  SideChatNdjsonParser,
  createSideChatHistoryStore,
  createHanseSideChatClient,
  buildSideChatForwardMessage,
  createSideChatForwardRegistry,
  latestSideChatAssistantIdentity,
  sideChatForwardCommand,
  isMainSessionBusy,
  type SideChatTurn,
} from "./hanse-sidechat-client";

/** Unwraps a value the original test dereferenced directly: a missing value fails the test instead of passing silently. */
function must<T>(value: T | null | undefined, what = "value"): T {
  if (value === null || value === undefined) throw new Error(`expected ${what} to be present`);
  return value;
}


function createStorage(initial: Record<string, string> = {}) {
  const values = new Map<string, string>(Object.entries(initial));
  return {
    values,
    get length() {
      return values.size;
    },
    key(index: number) {
      return [...values.keys()][index] ?? null;
    },
    getItem(key: string) {
      return values.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      values.set(key, value);
    },
    removeItem(key: string) {
      values.delete(key);
    },
  };
}

test("bounds each session to 40 turns and 120000 characters", () => {
  const store = createSideChatHistoryStore(createStorage(), { now: () => 100 });
  for (let index = 0; index < 45; index += 1) {
    store.append("session-a", { q: `q-${index}`, a: `a-${index}`, at: index });
  }
  const turnBounded = store.read("session-a");
  assert.equal(turnBounded.length, 40);
  assert.equal(turnBounded[0].q, "q-5");

  for (let index = 0; index < 40; index += 1) {
    store.append("session-b", { q: "q".repeat(2_000), a: "a".repeat(2_000), at: index });
  }
  const charBounded = store.read("session-b");
  const chars = charBounded.reduce((total, turn) => total + turn.q.length + turn.a.length, 0);
  assert.ok(chars <= SIDE_CHAT_CHAR_LIMIT);
  assert.equal(must(charBounded.at(-1)).at, 39);
});

test("keeps only the 20 most recently touched parent sessions", () => {
  const storage = createStorage();
  let clock = 0;
  const store = createSideChatHistoryStore(storage, { now: () => ++clock });
  for (let index = 0; index < 21; index += 1) {
    store.append(`session-${index}`, { q: "q", a: "a", at: clock });
  }

  const index: unknown[] = JSON.parse(must(storage.getItem(SIDE_CHAT_INDEX_KEY)));
  assert.equal(index.length, 20);
  assert.equal(storage.getItem(`${SIDE_CHAT_LOG_PREFIX}session-0`), null);
  assert.deepEqual(store.read("session-0"), []);
  assert.equal(store.read("session-20").length, 1);
});

test("sends only the last six turns and clears only the selected session", () => {
  const store = createSideChatHistoryStore(createStorage(), { now: () => 100 });
  for (let index = 0; index < 8; index += 1) {
    store.append("session-a", { q: `q-${index}`, a: `a-${index}`, at: index });
  }
  store.append("session-b", { q: "other", a: "kept", at: 1 });

  assert.deepEqual(store.history("session-a").map((turn) => turn.q), ["q-2", "q-3", "q-4", "q-5", "q-6", "q-7"]);
  store.clear("session-a");
  assert.deepEqual(store.read("session-a"), []);
  assert.equal(store.read("session-b")[0].a, "kept");
});

test("cleans missing and seven-day-old sessions only from a complete census", () => {
  const storage = createStorage();
  let clock = 0;
  const store = createSideChatHistoryStore(storage, { now: () => clock });
  store.append("old", { q: "q", a: "a", at: 0 });
  store.append("current", { q: "q", a: "a", at: 0 });
  store.append("missing", { q: "q", a: "a", at: 0 });
  clock = SIDE_CHAT_MAX_AGE_MS + 1;

  store.cleanup({ sessions: [{ id: "old", modified: 0 }, { id: "current", modified: 0 }], complete: false }, "current");
  assert.equal(store.read("missing").length, 1);

  store.cleanup({ sessions: [{ id: "old", modified: 0 }, { id: "current", modified: 0 }], complete: true }, "current");
  assert.deepEqual(store.read("old"), []);
  assert.deepEqual(store.read("missing"), []);
  assert.equal(store.read("current").length, 1);

  // 신규 세션/아직 갱신되지 않은 목록: 지금 열려 있는 세션이 완전한 census에 없더라도
  // 그 이력은 지워지지 않고, 보호되지 않은 나머지 orphan 로그만 정리된다.
  store.append("race", { q: "race-q", a: "race-a", at: 0 });
  storage.setItem(`${SIDE_CHAT_LOG_PREFIX}unindexed`, JSON.stringify({ updatedAt: 0, entries: [{ q: "q", a: "a", at: 0 }] } satisfies { updatedAt: number; entries: SideChatTurn[] }));
  store.cleanup({ sessions: [{ id: "current", modified: clock }], complete: true }, "race");
  assert.equal(store.read("race").length, 1);
  assert.equal(store.read("race")[0].q, "race-q");
  assert.notEqual(storage.getItem(`${SIDE_CHAT_LOG_PREFIX}race`), null);
  assert.equal(storage.getItem(`${SIDE_CHAT_LOG_PREFIX}unindexed`), null);
  assert.equal(store.read("current").length, 1);
});

test("uses the in-memory copy when persistence fails and stored data is stale", () => {
  const key = `${SIDE_CHAT_LOG_PREFIX}session-a`;
  const values = new Map([[key, JSON.stringify({ updatedAt: 1, entries: [{ q: "old", a: "old", at: 1 }] } satisfies { updatedAt: number; entries: SideChatTurn[] })]]);
  const storage = {
    get length() { return values.size; },
    key(index: number) { return [...values.keys()][index] ?? null; },
    getItem(name: string) { return values.get(name) ?? null; },
    setItem() {
      const error = new Error("full");
      error.name = "QuotaExceededError";
      throw error;
    },
    removeItem(name: string) { values.delete(name); },
  };
  const store = createSideChatHistoryStore(storage, { now: () => 2 });
  store.append("session-a", { q: "new", a: "answer", at: 2 });
  assert.deepEqual(store.read("session-a").map((turn) => turn.q), ["old", "new"]);
});

test("parses split NDJSON records and a final line without a newline", () => {
  const parser = new SideChatNdjsonParser();
  assert.deepEqual(parser.push('{"t":"d","v":"hel'), []);
  assert.deepEqual(parser.push('lo"}\n{"t":"m","v":"provider/model"}\n{"t":"done","v":"hello"}'), [
    { t: "d", v: "hello" },
    { t: "m", v: "provider/model" },
  ]);
  assert.deepEqual(parser.finish(), [{ t: "done", v: "hello" }]);
});

test("preserves UTF-8 characters split across byte chunks", () => {
  const bytes = new TextEncoder().encode('{"t":"d","v":"한글"}\n');
  const split = bytes.indexOf(0xed) + 1;
  const parser = new SideChatNdjsonParser();
  assert.deepEqual(parser.push(bytes.slice(0, split)), []);
  assert.deepEqual(parser.push(bytes.slice(split)), [{ t: "d", v: "한글" }]);
  assert.deepEqual(parser.finish(), []);
});

test("surfaces malformed NDJSON as an explicit stream error", () => {
  const parser = new SideChatNdjsonParser();
  parser.push("not-json");
  assert.throws(() => parser.finish(), (error: unknown) => (error as { kind?: string } | null)?.kind === "stream");
});

test("posts side chat through the same-origin route while preserving endpoint injection", async () => {
  const calls: { url: string; method: string | undefined }[] = [];
  const fetchImpl = async (url: unknown, init?: RequestInit) => {
    calls.push({ url: String(url), method: must(init).method });
    return new Response('{\"t\":\"done\",\"v\":\"answer\"}\n', {
      headers: { "Content-Type": "application/x-ndjson" },
    });
  };
  const request = {
    sessionPath: "C:/sessions/session.jsonl",
    question: "question",
    history: [],
  };

  await createHanseSideChatClient(fetchImpl).ask(request);
  await createHanseSideChatClient(fetchImpl, "/test-sidechat").ask(request);

  assert.deepEqual(calls, [
    { url: "/api/sidecars/sidechat/ask", method: "POST" },
    { url: "/test-sidechat", method: "POST" },
  ]);
});
test("resolves only the most recent assistant identity and never invents a provider", () => {
  assert.deepEqual(latestSideChatAssistantIdentity({
    context: {
      messages: [
        { role: "assistant", provider: "openai-codex", credentialId: 4 },
        { role: "user", content: "later user entry" },
        { role: "assistant", provider: "anthropic", credentialId: 9 },
      ],
    },
  }), { provider: "anthropic", credentialId: 9 });
  // hive 는 모델마다 캐릭터가 다르므로 답을 만든 모델 id 도 함께 넘긴다.
  assert.deepEqual(latestSideChatAssistantIdentity({
    context: { messages: [{ role: "assistant", provider: "hive", model: "zai-org/glm-5.3-flash" }] },
  }), { provider: "hive", model: "zai-org/glm-5.3-flash" });
  assert.equal(latestSideChatAssistantIdentity({
    context: { messages: [{ role: "assistant", provider: "openai-codex" }, { role: "assistant" }] },
  }), null);
  assert.equal(latestSideChatAssistantIdentity({ context: { messages: [{ role: "user" }] } }), null);
  assert.equal(latestSideChatAssistantIdentity(null), null);
});

test("assembles a clearly separated main-session message with optional instruction", () => {
  assert.equal(
    buildSideChatForwardMessage("질문", "답변", "계속 조사해 줘"),
    "사이드채팅 문답을 메인 대화에서 이어서 처리해 주세요.\n\n[사이드채팅 질문]\n질문\n\n[사이드채팅 답변]\n답변\n\n[추가 지시]\n계속 조사해 줘",
  );
  assert.equal(
    buildSideChatForwardMessage("질문", "답변", " \n "),
    "사이드채팅 문답을 메인 대화에서 이어서 처리해 주세요.\n\n[사이드채팅 질문]\n질문\n\n[사이드채팅 답변]\n답변",
  );
});

test("selects steer only while the main session is running", () => {
  assert.deepEqual(sideChatForwardCommand(true, "message"), { type: "steer", message: "message" });
  assert.deepEqual(sideChatForwardCommand(false, "message"), { type: "prompt", message: "message" });
});

test("claims each answer once and permits retry only after a failed send", () => {
  const registry = createSideChatForwardRegistry();
  assert.equal(registry.claim("session:turn"), true);
  assert.equal(registry.claim("session:turn"), false);
  registry.release("session:turn");
  assert.equal(registry.claim("session:turn"), true);
  registry.markSent("session:turn");
  assert.equal(registry.claim("session:turn"), false);
});
test("uses get_state activity, not the alive wrapper flag, to choose steer or prompt", () => {
  const idleAlive = {
    running: true,
    state: {
      isStreaming: false,
      isPromptRunning: false,
      isBashRunning: false,
      isCompacting: false,
      isHandoffRunning: false,
      subagents: [],
    },
  };
  assert.equal(isMainSessionBusy(idleAlive), false);
  assert.equal(isMainSessionBusy({ running: false }), false);
  assert.equal(isMainSessionBusy({
    ...idleAlive,
    state: { ...idleAlive.state, isStreaming: true },
  }), true);
  // 끝난 자식이 남아 있어도 메인 턴이 없으면 steer가 아니라 prompt로 보내야 한다.
  assert.equal(isMainSessionBusy({
    ...idleAlive,
    state: { ...idleAlive.state, subagents: [{ status: "completed" }] },
  }), false);
  assert.equal(isMainSessionBusy({ running: true, state: {} }), null);
});
