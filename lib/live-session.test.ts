import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { writeLivePace } from "./live-pace";
import { closeLiveCall, createLiveCall, handleAgentEvent, handleServerEvent } from "./live-session";
import type { AgentSessionLike } from "./omp-types";
import type { OmpRuntime } from "./omp-runtime";
import type { AgentSessionWrapper } from "./rpc-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";

/** Unwraps a value the original test dereferenced directly: a missing value fails the test instead of passing silently. */
function must<T>(value: T | null | undefined, what = "value"): T {
  if (value === null || value === undefined) throw new Error(`expected ${what} to be present`);
  return value;
}


/** Every member optional, nested members included; function members keep their real parameters (checked) while results are the fake's own behaviour. */
type DeepPartial<T> = T extends (...args: infer A) => unknown
  ? (...args: A) => unknown
  : T extends readonly (infer E)[]
    ? DeepPartial<E>[]
    : T extends object
      ? { [K in keyof T]?: DeepPartial<T[K]> | T[K] }
      : T;

type LiveCallArg = Parameters<typeof handleAgentEvent>[0];

// The fixtures carry only the members each handler reads, so events and calls are cast once here.
const serverEvent = (call: LiveCallArg, wrapper: DeepPartial<AgentSessionWrapper>, event: Parameters<typeof handleServerEvent>[2], wireId: string | undefined) =>
  handleServerEvent(call, wrapper as AgentSessionWrapper, // the relay reads only the session messages
    event, wireId);
/** Core messages as the relay reads them: role, content and stop reason only. */
interface MessageFixture {
  role: "user" | "assistant";
  content: string | { type: "text"; text: string }[];
  stopReason?: "toolUse" | "stop";
}
type AgentEventFixture =
  | { type: "agent_end"; messages: MessageFixture[] }
  | { type: "agent_pause"; yielded: boolean; awaiting: boolean; messages: MessageFixture[] };
// The messages omit model, provider and timestamps, which the relay never reads.
const agentEvent = (call: LiveCallArg, event: AgentEventFixture) => handleAgentEvent(call, event as unknown as Parameters<typeof handleAgentEvent>[1]);

/** What the relay writes to the sideband. */
interface Frame {
  type: string;
  channel?: string;
  content: { text: string }[];
  delegation_item_id?: string;
}

/** What the stubbed Codex signaling endpoint receives. */
interface Signaled {
  url: string;
  body: { session: { audio: { output: { voice: string; speed?: unknown } }; instructions: string; initial_items?: unknown } };
}

/** The request body as the stub received it; the offer path always sends a JSON string. */
function bodyText(init: RequestInit | undefined): string {
  const body = must(init).body;
  if (typeof body !== "string") assert.fail("request body must be a JSON string");
  return body;
}

const settle = async () => {
  for (let round = 0; round < 20; round += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** A call whose sideband records every frame the server would send to Codex. */
function relayFixture(messages: NonNullable<DeepPartial<AgentSessionLike>["messages"]> = []) {
  const frames: Frame[] = [];
  const call: DeepPartial<LiveCallArg> & { transcripts?: unknown } = {
    callId: "call-relay",
    sessionId: "session-relay",
    state: "connecting",
    listeners: new Set(),
    activeDelegationId: undefined,
    sendTail: Promise.resolve(),
    closed: false,
    sideband: { readyState: WebSocket.OPEN, send: (data: string) => frames.push(JSON.parse(data) as Frame) },
    alias: null,
  };
  const wrapper: DeepPartial<AgentSessionWrapper> = { inner: { messages } };
  const text = (frame: Frame) => frame.content.map((item) => item.text).join("");
  // The relay reads only the sideband, listeners and ids of the call.
  return { call: call as LiveCallArg & { transcripts?: unknown }, wrapper, frames, text };
}

test("통화가 열리면 최근 Main 대화와 지난 통화 턴을 오래된 순서로, 읽지 않을 배경으로 넘긴다", async () => {
  const { call, wrapper, frames, text } = relayFixture([
    { role: "user", content: "빌드 고쳐 줘" },
    { role: "assistant", content: [{ type: "text", text: "빌드 고쳤어" }, { type: "toolCall", id: "t", name: "bash", arguments: {} }] },
    { role: "toolResult", content: [{ type: "text", text: "exit 0" }] },
    { role: "custom", customType: "todo-reminder", content: "todo" },
    { role: "custom", customType: "live-transcript", content: "User (live voice):\n아까 그거 됐어?", details: { role: "user" } },
  ]);
  serverEvent(call, wrapper, { type: "session.started", session: { id: "s" } }, undefined);
  await settle();
  assert.ok(frames.length > 0);
  assert.ok(frames.every((frame) => frame.type === "session.context.append" && frame.channel === "commentary"));
  const history = frames.map(text).join("");
  assert.ok(history.endsWith("User: 빌드 고쳐 줘\nAssistant: 빌드 고쳤어\nUser (voice): 아까 그거 됐어?"), history);
  assert.equal(history.includes("exit 0") || history.includes("todo"), false, "도구 결과와 다른 custom은 빠진다");
});

test("이력이 없는 세션은 통화 시작 때 아무것도 보내지 않는다", async () => {
  const { call, wrapper, frames } = relayFixture([]);
  serverEvent(call, wrapper, { type: "session.started", session: { id: "s" } }, undefined);
  await settle();
  assert.deepEqual(frames, []);
});

test("session.started를 못 받아도 첫 프레임에서 통화가 열리고 이력은 한 번만 간다", async () => {
  const { call, wrapper, frames } = relayFixture([{ role: "user", content: "빌드 고쳐 줘" }]);
  const states: unknown[] = [];
  call.listeners.add((event) => { if (event.type === "state") states.push(event.state); });
  call.transcripts = { user: { text: "", final: false }, assistant: { text: "", final: false } };
  serverEvent(call, wrapper, { type: "input_transcript.added", item: { text: "여보세요" } }, "w1");
  await settle();
  assert.equal(call.state, "live", "session.started 없이도 첫 프레임에서 연결 중을 벗어난다");
  assert.equal(frames.length, 1, "그때 이력 요약을 보낸다");
  serverEvent(call, wrapper, { type: "session.started", session: { id: "s" } }, undefined);
  await settle();
  assert.deepEqual(states, ["live"]);
  assert.equal(frames.length, 1, "늦게 온 session.started가 이력을 다시 보내지 않는다");
});

test("통화 중 채팅으로 끝난 Main 턴은 요청은 배경으로, 답은 읽을 최종 답으로 넘긴다", async () => {
  const { call, frames, text } = relayFixture();
  agentEvent(call, {
    type: "agent_end",
    messages: [
      { role: "user", content: [{ type: "text", text: "테스트 돌려 줘" }] },
      { role: "assistant", content: [{ type: "text", text: "돌릴게" }], stopReason: "toolUse" },
      { role: "assistant", content: [{ type: "text", text: "테스트 12개 통과" }], stopReason: "stop" },
    ],
  });
  await settle();
  assert.equal(frames.length, 2);
  assert.equal(frames[0].channel, "commentary");
  assert.ok(text(frames[0]).includes("User: 테스트 돌려 줘"));
  assert.equal(frames[1].type, "session.context.append");
  assert.equal(frames[1].channel, undefined);
  assert.ok(text(frames[1]).includes("테스트 12개 통과"));
  assert.equal(text(frames[1]).includes("돌릴게"), false, "도구 사용 중간 문장은 최종 답이 아니다");
});

test("위임한 턴의 답은 그대로 위임 채널로 가고 session 채널로 중복되지 않는다", async () => {
  const { call, frames } = relayFixture();
  call.activeDelegationId = "item-1";
  agentEvent(call, { type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "끝났어" }] }] });
  await settle();
  assert.ok(frames.length > 0);
  assert.ok(frames.every((frame) => frame.type === "delegation.context.append" && frame.delegation_item_id === "item-1"));
  assert.equal(call.activeDelegationId, undefined);
});

test("중간 agent_end와 답 없는 턴은 아무것도 읽게 하지 않는다", async () => {
  const { call, frames } = relayFixture();
  agentEvent(call, { type: "agent_pause", yielded: true, awaiting: true, messages: [{ role: "assistant", content: "중간" }] });
  agentEvent(call, { type: "agent_end", messages: [{ role: "user", content: "취소" }] });
  await settle();
  assert.deepEqual(frames, []);
});

/** A sideband that opens at once and records what is sent, so no Codex socket is ever opened. */
class FakeSideband {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  readyState = FakeSideband.CONNECTING;
  sent: string[] = [];
  url: string;
  onopen?: () => void;
  constructor(url: string) {
    this.url = url;
    queueMicrotask(() => {
      this.readyState = FakeSideband.OPEN;
      this.onopen?.();
    });
  }
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = FakeSideband.CLOSED; }
}

/**
 * Runs the real offer path (signaling body, sideband attach) against a stubbed
 * Codex endpoint and returns what was signaled and answered.
 */
async function offer({ settings, voice }: { settings: Settings; voice?: string }) {
  const signaled: Signaled[] = [];
  const saved = {
    fetch: globalThis.fetch,
    WebSocket: globalThis.WebSocket,
    runtime: globalThis.__ompRuntimePromise,
    sessions: globalThis.__ompSessions,
  };
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    signaled.push({ url: String(url), body: JSON.parse(bodyText(init)) as Signaled["body"] });
    return new Response("answer-sdp", { status: 201, headers: { location: "/v1/realtime/calls/rtc_voice_test" } });
  }) as unknown as typeof fetch;
  globalThis.WebSocket = FakeSideband as unknown as typeof WebSocket;
  globalThis.__ompRuntimePromise = Promise.resolve({
    settings,
    authStorage: { oauth: { access: async () => ({ accessToken: "token", accountId: "account" }) } },
  } as DeepPartial<OmpRuntime> as OmpRuntime);
  globalThis.__ompSessions = new Map([["session-voice", { isAlive: () => true, cwd: settings.getCwd(), inner: { subscribe: () => () => {} } } as DeepPartial<AgentSessionWrapper> as AgentSessionWrapper]]);
  try {
    const answer = await createLiveCall({ sessionId: "session-voice", sdp: "v=0", ...(voice ? { voice } : {}) });
    await closeLiveCall(answer.callId);
    return { answer, signaled };
  } finally {
    globalThis.fetch = saved.fetch;
    globalThis.WebSocket = saved.WebSocket;
    globalThis.__ompRuntimePromise = saved.runtime;
    globalThis.__ompSessions = saved.sessions;
  }
}

test("통화는 설정한 live.voice(haetsal)로 Codex 신호를 보내고, 설정이 없으면 sol이다", async () => {
  const configured = await offer({ settings: Settings.isolated({ "live.voice": "haetsal" }) });
  assert.equal(configured.signaled.length, 1);
  assert.equal(configured.signaled[0].body.session.audio.output.voice, "haetsal");
  assert.equal(configured.answer.callId, "rtc_voice_test");
  assert.equal(configured.answer.sdp, "answer-sdp");
  assert.equal("initial_items" in configured.signaled[0].body.session, false, "일반 음성 통화는 developer 항목 없이 지시문만 보낸다");

  const unset = await offer({ settings: Settings.isolated() });
  assert.equal(unset.signaled[0].body.session.audio.output.voice, "glimmer");
});

test("이전 목소리 이름도 통화용 ID로 보낸다", async () => {
  const settings = Settings.isolated({ "live.voice": "arbor" });
  assert.equal((await offer({ settings })).signaled[0].body.session.audio.output.voice, "fathom");
  assert.equal((await offer({ settings, voice: "spruce" })).signaled[0].body.session.audio.output.voice, "orbit");
});

test("요청이 목소리를 직접 고르면 설정보다 앞선다", async () => {
  const { signaled } = await offer({ settings: Settings.isolated({ "live.voice": "haetsal" }), voice: "hanul" });
  assert.equal(signaled[0].body.session.audio.output.voice, "hanul");
});

test("말 빠르기를 천천히로 저장하면 다음 통화 지시문 끝에 느리게 말하라는 규칙이 붙고, 저장이 없으면 붙지 않는다", async () => {
  const previous = getAgentDir();
  const dir = mkdtempSync(join(tmpdir(), "cuelo-live-pace-"));
  setAgentDir(dir);
  try {
    const plain = await offer({ settings: Settings.isolated() });
    assert.doesNotMatch(plain.signaled[0].body.session.instructions, /<delivery>/);

    writeLivePace("slow");
    const slow = await offer({ settings: Settings.isolated() });
    assert.match(slow.signaled[0].body.session.instructions, /<delivery>\nSpeak slowly[^]*<\/delivery>$/);
    assert.equal(slow.signaled[0].body.session.audio.output.speed, undefined, "Codex 통화는 speed를 넣으면 연결되지 않는다");

    writeFileSync(join(dir, "cuelo-live-settings.json"), "{not json");
    const broken = await offer({ settings: Settings.isolated() });
    assert.doesNotMatch(broken.signaled[0].body.session.instructions, /<delivery>/);
  } finally {
    setAgentDir(previous);
    rmSync(dir, { recursive: true, force: true });
  }
});
