import { expect, jest, test } from "bun:test";
import { VoiceEngine } from "./voice-engine";
import { TRANSLATOR_LANGUAGES } from "@/lib/translator-languages";

function environment(media?: Promise<MediaStream>, moduleFailure?: Error) {
  const names = ["fetch", "navigator", "Worker", "WebSocket", "AudioContext", "AudioWorkletNode", "window", "SpeechSynthesisUtterance"];
  const descriptors = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  const sockets: Socket[] = [], workers: LocalWorker[] = [], nodes: Node[] = [], states: { state: string; failure?: string }[] = [];
  const spoken: { text: string; lang: string; onstart?: () => void; onend?: () => void }[] = [];
  const updates: string[] = [];
  const reconnecting: boolean[] = [], translations: { text: string; history: unknown[] }[] = [];
  const failures = { translation: false, mint: 0 };
  const modelStates: string[] = [];
  const enrollmentStates: { side: string | null; seconds: number; failed?: boolean }[] = [];
  let requests = 0, stops = 0, cancels = 0;
  const track = { onended: null as (() => void) | null, readyState: "live", stop: () => { stops++; } };
  const stream = { getTracks: () => [track] } as unknown as MediaStream;
  class Socket {
    static OPEN = 1;
    readyState = 0;
    onmessage: ((event: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((event: { code: number }) => void) | null = null;
    constructor() { sockets.push(this); }
    sent: string[] = [];
    send(data: string) { this.sent.push(JSON.parse(data).type); }
    event(value: object) { this.onmessage?.({ data: JSON.stringify(value) }); }
    ready() { this.readyState = 1; this.event({ type: "session.created" }); }
    close(code = 1006) { this.readyState = 3; this.onclose?.({ code }); }
  }
  class LocalWorker {
    onmessage: ((event: { data: object }) => void) | null = null;
    onerror: (() => void) | null = null;
    messages: { type: string; side?: string }[] = [];
    constructor() { workers.push(this); }
    postMessage(data: { type: string; side?: string }) { this.messages.push(data); }
    terminate() {}
  }
  class Node {
    port = { onmessage: null as ((event: { data: ArrayBuffer }) => void) | null, postMessage() {} };
    constructor() { nodes.push(this); }
    disconnect() {}
  }
  class Context {
    audioWorklet = { addModule: async () => { if (moduleFailure) throw moduleFailure; } };
    resume() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  }
  const values: Record<string, unknown> = {
    Worker: LocalWorker, WebSocket: Socket, AudioContext: Context, AudioWorkletNode: Node,
    navigator: { mediaDevices: { getUserMedia: () => media ?? Promise.resolve(stream) } },
    window: { setTimeout, clearTimeout, speechSynthesis: { getVoices: () => [{ lang: "ja-JP" }, { lang: "ko-KR" }], speak: (utterance: typeof spoken[number]) => spoken.push(utterance), cancel: () => { cancels++; } } },
    SpeechSynthesisUtterance: class { lang = ""; constructor(readonly text: string) {} },
    fetch: async (url: string, init: RequestInit) => {
      requests++;
      if (url.includes("transcribe-secret") && failures.mint) return new Response(null, { status: failures.mint });
      if (url.includes("/interpret/text")) {
        translations.push(JSON.parse(String(init.body)));
        if (failures.translation) return new Response(null, { status: 503 });
      }
      return url.includes("transcribe-secret") ? Response.json({ secret: "test-secret" }) : new Response(`data: ${JSON.stringify({ type: "done", text: "translated", source: "ko", target: "ja" })}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
    },
  };
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const engine = new VoiceEngine({ mine: TRANSLATOR_LANGUAGES[0], theirs: TRANSLATOR_LANGUAGES[3], profile: {},
    onReconnecting: (active) => reconnecting.push(active),
    onUpdate: (item) => updates.push(item.text), onState: (state, failure) => states.push({ state, failure }),
    onModels: (state) => modelStates.push(state), onEnrollment: (side, seconds, failed) => enrollmentStates.push({ side, seconds, failed }), onOverlap() {}, playback: () => ({ enabled: true, echoGuard: true, natural: false }),
  });
  return { engine, sockets, workers, nodes, states, updates, spoken, stream, modelStates, enrollmentStates, requests: () => requests, stops: () => stops, cancels: () => cancels,
    reconnecting, translations, track, failures,
    restore() { engine.dispose(); for (const [key, descriptor] of descriptors) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } },
  };
}
async function tick() { for (let i = 0; i < 20; i++) await Promise.resolve(); }
function speech(node: { port: { onmessage: ((event: { data: ArrayBuffer }) => void) | null } }) {
  for (let i = 0; i < 10; i++) node.port.onmessage?.({ data: new Int16Array(2400).fill(8000).buffer });
  for (let i = 0; i < 7; i++) node.port.onmessage?.({ data: new Int16Array(2400).buffer });
}
test("R1-ANT-4 / ADV-2: stop during socket handshake stays idle", async () => {
  const env = environment();
  try {
    const starting = env.engine.start(); await tick(); expect(env.sockets).toHaveLength(1);
    await env.engine.stop(); await starting;
    expect(env.states.at(-1)?.state).toBe("idle");
  } finally { env.restore(); }
});
test("R1-ANT-5 / ADV-2: disposed stop continuation emits no stale updates or state", async () => {
  const env = environment();
  try {
    const starting = env.engine.start(); await tick(); env.sockets[0].ready(); await starting;
    speech(env.nodes[0]); env.sockets[0].event({ type: "conversation.item.input_audio_transcription.delta", item_id: "a", delta: "얼마예요" });
    const stopping = env.engine.stop(); env.engine.dispose(); const count = env.states.length, updates = env.updates.length;
    let finished = false; void stopping.then(() => { finished = true; }); await tick();
    expect(finished).toBe(true);
    expect(env.states).toHaveLength(count); expect(env.updates).toHaveLength(updates);
  } finally { env.restore(); }
});
test("R1-ANT-8: permission is resolved before minting the expiring secret", async () => {
  const permission = Promise.withResolvers<MediaStream>(), env = environment(permission.promise);
  try {
    const starting = env.engine.start(); await tick(); expect(env.requests()).toBe(0);
    permission.resolve(env.stream); await tick(); env.sockets[0].ready(); await starting;
  } finally { permission.resolve(env.stream); env.restore(); }
});
test("R1-ADV-3: missing microphone maps to the existing recoverable error", async () => {
  const env = environment(Promise.reject(new DOMException("Requested device not found", "NotFoundError")));
  try { await env.engine.start(); expect(env.states.at(-1)).toEqual({ state: "error", failure: "mic-unavailable" }); }
  finally { env.restore(); }
});
test("R1-ANT-3: guessed or default side never silently enrolls a voice", async () => {
  const env = environment();
  try {
    const starting = env.engine.start(); await tick(); env.sockets[0].ready(); await starting;
    env.workers[0].onmessage?.({ data: { type: "speaker-ready" } }); env.engine.skipEnrollment();
    speech(env.nodes[0]);
    env.sockets[0].event({ type: "conversation.item.input_audio_transcription.completed", item_id: "a", transcript: "1234" });
    await tick();
    expect(env.workers[0].messages.filter((message) => message.type === "enroll")).toEqual([]);
  } finally { env.restore(); }
});
test("R1-ADV-4: socket loss while stopping drains recognized partials without waiting 15 seconds", async () => {
  const env = environment();
  try {
    const starting = env.engine.start(); await tick(); env.sockets[0].ready(); await starting;
    speech(env.nodes[0]); env.sockets[0].event({ type: "conversation.item.input_audio_transcription.delta", item_id: "a", delta: "얼마예요" });
    const stopping = env.engine.stop(); env.sockets[0].close();
    let finished = false; void stopping.then(() => { finished = true; }); await tick();
    expect(finished).toBe(true);
  } finally { env.restore(); }
});
test("voice playback queues both final interpretations and never cancels the previous one", async () => {
  const env = environment();
  try {
    const starting = env.engine.start(); await tick(); env.sockets[0].ready(); await starting; env.engine.skipEnrollment();
    speech(env.nodes[0]); env.sockets[0].event({ type: "conversation.item.input_audio_transcription.completed", item_id: "a", transcript: "첫 문장" }); await tick();
    env.spoken[0]?.onstart?.();
    speech(env.nodes[0]); env.sockets[0].event({ type: "conversation.item.input_audio_transcription.completed", item_id: "b", transcript: "다음 문장" }); await tick();
    expect(env.spoken).toHaveLength(1);
    env.spoken[0].onend?.(); await tick();
    expect(env.spoken.map((utterance) => utterance.text)).toEqual(["translated", "translated"]); expect(env.cancels()).toBe(0);
  } finally { env.restore(); }
});
test("R2-ANT-4: a failed sample can retry without disabling loaded speaker models", async () => {
  const env = environment();
  try {
    const starting = env.engine.start(); await tick(); env.sockets[0].ready(); await starting;
    const worker = env.workers[0]; worker.onmessage?.({ data: { type: "speaker-ready" } });
    speech(env.nodes[0]); env.engine.nextEnrollment(); worker.onmessage?.({ data: { type: "enrolled", side: "me", ok: true } });
    speech(env.nodes[0]); env.engine.nextEnrollment(); worker.onmessage?.({ data: { type: "enrolled", side: "them", ok: false } });
    expect(env.modelStates.at(-1)).toBe("ready");
  } finally { env.restore(); }
});
test("R2-ANT-5: transcription failure during Stop drains without a timeout", async () => {
  const env = environment();
  try {
    const starting = env.engine.start(); await tick(); env.sockets[0].ready(); await starting; speech(env.nodes[0]);
    const stopping = env.engine.stop();
    env.sockets[0].event({ type: "conversation.item.input_audio_transcription.failed", item_id: "a" });
    let finished = false; void stopping.then(() => { finished = true; }); await tick(); expect(finished).toBe(true);
    expect(env.states.at(-1)).toEqual({ state: "idle", failure: undefined });
  } finally { env.restore(); }
});
test("R2-ANT-6: worklet asset failure is upstream, not a microphone permission failure", async () => {
  const env = environment(undefined, new DOMException("Capture asset unavailable", "AbortError"));
  try {
    const starting = env.engine.start(); await tick(); env.sockets[0].ready(); await starting;
    expect(env.states.at(-1)).toEqual({ state: "error", failure: "upstream" });
  } finally { env.restore(); }
});
test("R2-ANT-7: Skip releases the forced enrollment direction for its pending utterance", async () => {
  const env = environment();
  try {
    const starting = env.engine.start(); await tick(); env.sockets[0].ready(); await starting;
    env.workers[0].onmessage?.({ data: { type: "speaker-ready" } });
    for (let i = 0; i < 10; i++) env.nodes[0].port.onmessage?.({ data: new Int16Array(2400).fill(8000).buffer });
    env.engine.skipEnrollment(); env.sockets[0].event({ type: "conversation.item.input_audio_transcription.completed", item_id: "a", transcript: "この料理をください" });
    await tick(); expect(env.engine.session.utterances.get(0)?.side).toBe("them");
  } finally { env.restore(); }
});
test("R3-ANT-2: second-step Skip retains the confirmed first voice", async () => {
  const env = environment();
  try {
    const starting = env.engine.start(); await tick(); env.sockets[0].ready(); await starting;
    const worker = env.workers[0]; worker.onmessage?.({ data: { type: "speaker-ready" } });
    speech(env.nodes[0]); env.engine.nextEnrollment(); worker.onmessage?.({ data: { type: "enrolled", side: "me", ok: true } });
    env.engine.skipEnrollment();
    expect(worker.messages.filter((message) => message.type === "reset")).toEqual([]);
  } finally { env.restore(); }
});
test("R3-ANT-3: enrollment retry stays visible while gathering the replacement sample", async () => {
  const env = environment();
  try {
    const starting = env.engine.start(); await tick(); env.sockets[0].ready(); await starting;
    const worker = env.workers[0]; worker.onmessage?.({ data: { type: "speaker-ready" } });
    speech(env.nodes[0]); env.engine.nextEnrollment(); worker.onmessage?.({ data: { type: "enrolled", side: "me", ok: false } });
    env.nodes[0].port.onmessage?.({ data: new Int16Array(2400).fill(8000).buffer });
    expect(env.enrollmentStates.at(-1)?.failed).toBe(true);
  } finally { env.restore(); }
});
for (const firstScore of [0.4, 0.75]) test(`R4-ANT-1 / ADV-1: uncertainty never turns mixed text into a voice change (${firstScore})`, async () => {
  const env = environment();
  try {
    const starting = env.engine.start(); await tick(); env.sockets[0].ready(); await starting;
    const worker = env.workers[0]; worker.onmessage?.({ data: { type: "speaker-ready" } });
    speech(env.nodes[0]); env.engine.nextEnrollment(); worker.onmessage?.({ data: { type: "enrolled", side: "me", ok: true } });
    env.sockets[0].event({ type: "conversation.item.input_audio_transcription.completed", item_id: "a", transcript: "등록 문장" }); await tick();
    env.engine.skipEnrollment();
    for (let i = 0; i < 15; i++) env.nodes[0].port.onmessage?.({ data: new Int16Array(2400).fill(8000).buffer });
    env.sockets[0].event({ type: "conversation.item.input_audio_transcription.delta", item_id: "b", delta: "네" });
    worker.onmessage?.({ data: { type: "analysis", endMs: 2900, matches: [{ side: "me", score: firstScore }] } });
    env.sockets[0].event({ type: "conversation.item.input_audio_transcription.delta", item_id: "b", delta: " この店のおすすめは" });
    for (let i = 0; i < 3; i++) env.nodes[0].port.onmessage?.({ data: new Int16Array(2400).fill(8000).buffer });
    worker.onmessage?.({ data: { type: "analysis", endMs: 3200, matches: [{ side: "me", score: 0.4 }] } });
    expect(env.engine.session.utterances.size).toBe(2);
    expect(env.engine.session.utterances.get(1)?.side).toBe("me");
    expect(worker.messages.filter((message) => message.type === "enroll")).toHaveLength(1);
  } finally { env.restore(); }
});
test("R5-ANT-1: uncertain intermediate scores do not erase the last confident boundary anchor", async () => {
  const env = environment();
  try {
    const starting = env.engine.start(); await tick(); env.sockets[0].ready(); await starting;
    const worker = env.workers[0]; worker.onmessage?.({ data: { type: "speaker-ready" } });
    speech(env.nodes[0]); env.engine.nextEnrollment(); worker.onmessage?.({ data: { type: "enrolled", side: "me", ok: true } });
    env.sockets[0].event({ type: "conversation.item.input_audio_transcription.completed", item_id: "a", transcript: "등록 문장" }); await tick();
    env.engine.skipEnrollment();
    // Hold the original 5.4 s capture clock despite the extra 300 ms of endpoint silence.
    for (let i = 0; i < 37; i++) env.nodes[0].port.onmessage?.({ data: new Int16Array(2400).fill(8000).buffer });
    worker.onmessage?.({ data: { type: "analysis", endMs: 4400, matches: [{ side: "me", score: .8 }] } });
    worker.onmessage?.({ data: { type: "analysis", endMs: 4650, matches: [{ side: "me", score: .35 }] } });
    worker.onmessage?.({ data: { type: "analysis", endMs: 4900, matches: [{ side: "me", score: .1 }] } });
    expect(env.engine.session.utterances.get(1)?.endMs).toBe(4150);
  } finally { env.restore(); }
});
test("chain2 R1-ANT-1: one failed transcription keeps the session live and later utterances still translate", async () => {
  const env = environment();
  try {
    const starting = env.engine.start(); await tick(); env.sockets[0].ready(); await starting; env.engine.skipEnrollment();
    speech(env.nodes[0]); env.sockets[0].event({ type: "conversation.item.input_audio_transcription.delta", item_id: "a", delta: "얼마예요" });
    env.sockets[0].event({ type: "conversation.item.input_audio_transcription.failed", item_id: "a" });
    speech(env.nodes[0]); env.sockets[0].event({ type: "conversation.item.input_audio_transcription.completed", item_id: "b", transcript: "다음 문장" }); await tick();
    expect(env.states.at(-1)?.state).toBe("live"); expect(env.stops()).toBe(0);
    expect(env.engine.session.utterances.get(0)).toMatchObject({ text: "얼마예요", closed: true });
    expect(env.engine.session.utterances.get(1)).toMatchObject({ translation: "translated", final: true });
  } finally { env.restore(); }
});
test("chain2 R1-ANT-3: dispose cancels this engine's queued interpretations", async () => {
  const env = environment();
  try {
    const starting = env.engine.start(); await tick(); env.sockets[0].ready(); await starting; env.engine.skipEnrollment();
    speech(env.nodes[0]); env.sockets[0].event({ type: "conversation.item.input_audio_transcription.completed", item_id: "a", transcript: "첫 문장" }); await tick();
    expect(env.spoken).toHaveLength(1);
    env.engine.dispose();
    expect(env.cancels()).toBe(1);
  } finally { env.restore(); }
});
test("chain2 R1-ANT-4: correction audio stays bounded over a long conversation", async () => {
  const env = environment();
  try {
    const starting = env.engine.start(); await tick(); env.sockets[0].ready(); await starting; env.engine.skipEnrollment();
    for (let turn = 0; turn < 30; turn++) speech(env.nodes[0]);
    for (let i = 0; i < 60; i++) env.nodes[0].port.onmessage?.({ data: new Int16Array(2400).fill(8000).buffer });
    // Retained correction audio is private and has no public surface; the test reads it directly.
    const internals = env.engine as unknown as { audio: Map<number, { chunks: Int16Array[] }> };
    const audio = internals.audio;
    expect(audio.size).toBeLessThanOrEqual(20);
    for (const kept of audio.values()) expect(kept.chunks.reduce((size, chunk) => size + chunk.length, 0)).toBeLessThanOrEqual(24000 * 3);
  } finally { env.restore(); }
});
test("chain2 R1-ADV-1: dispose while the secret response is read opens no transcription socket", async () => {
  const env = environment();
  try {
    Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true,
      value: async () => ({ ok: true, status: 200, json: async () => { env.engine.dispose(); return { secret: "test-secret" }; } }) });
    await env.engine.start();
    expect(env.sockets).toHaveLength(0);
  } finally { env.restore(); }
});

async function withLive(run: (env: ReturnType<typeof environment>) => Promise<void>) {
  jest.useFakeTimers();
  const env = environment();
  try {
    const starting = env.engine.start(); await tick(); env.sockets[0].ready(); await starting;
    await run(env);
  } finally { env.restore(); jest.useRealTimers(); }
}
async function advance(ms: number) { jest.advanceTimersByTime(ms); await tick(); }
const complete = (item_id: string, transcript: string) => ({ type: "conversation.item.input_audio_transcription.completed", item_id, transcript });

test("a confirmed handoff during overlap splits once, but a stale result cannot split", () => withLive(async env => {
  const worker = env.workers[0], socket = env.sockets[0];
  worker.onmessage?.({ data: { type: "speaker-ready" } });
  env.engine.skipEnrollment();
  frames(env.nodes[0], 25);
  const analysis = { type: "analysis", endMs: 2500, handoff: 1650, overlapFrames: 20, speechFrames: 86 };
  worker.onmessage?.({ data: { ...analysis, epoch: 0 } });
  expect(socket.sent).not.toContain("input_audio_buffer.commit");
  worker.onmessage?.({ data: { ...analysis, epoch: 1 } });
  worker.onmessage?.({ data: { ...analysis, epoch: 1 } });
  frames(env.nodes[0], 7, 0);
  expect(socket.sent.filter(t => t === "input_audio_buffer.commit")).toHaveLength(2);
  expect([...env.engine.session.utterances.values()].map(t => t.startMs)).toEqual([0, 1650]);
}));

test("skipping both voices lets a local change separate audio without guessing either direction", () => withLive(async env => {
  const worker = env.workers[0], socket = env.sockets[0];
  worker.onmessage?.({ data: { type: "speaker-ready" } });
  env.engine.skipEnrollment();
  frames(env.nodes[0], 25);
  const analysis = { type: "analysis", matches: [], endMs: 2500, boundary: 1300 };
  worker.onmessage?.({ data: { ...analysis, epoch: 0 } });
  worker.onmessage?.({ data: { ...analysis, epoch: 1, overlapFrames: 10, speechFrames: 50 } });
  expect(socket.sent).not.toContain("input_audio_buffer.commit");
  worker.onmessage?.({ data: { ...analysis, epoch: 1 } });
  frames(env.nodes[0], 7, 0);
  expect(socket.sent.filter(type => type === "input_audio_buffer.commit")).toHaveLength(2);
  socket.event(complete("first", "駅までお願いします。"));
  socket.event(complete("second", "네, 출발할게요."));
  await tick();
  expect([...env.engine.session.utterances.values()].map(t => t.side)).toEqual(["them", "me"]);
  expect(worker.messages.some(m => m.type === "enroll")).toBe(false);
}));

test("commit deadline releases a missing final once; late recovery does not replay", () => withLive(async (env) => {
  const socket = env.sockets[0];
  speech(env.nodes[0]); socket.event({ type: "input_audio_buffer.committed", item_id: "a" });
  speech(env.nodes[0]); socket.event(complete("b", "두 번째")); await tick();
  expect(env.spoken).toHaveLength(0);
  await advance(15000);
  expect(env.spoken).toHaveLength(1);
  expect(env.engine.session.utterances.get(0)?.recognitionDelayed).toBe(true);
  socket.event(complete("a", "첫 번째")); await tick();
  env.spoken[0].onend?.(); await tick();
  expect(env.engine.session.utterances.get(0)?.translation).toBe("translated");
  expect(env.spoken).toHaveLength(1);
  await env.engine.stop();
  expect(env.states.at(-1)?.state).toBe("idle");
}));
test("retry preserves voice identity, correction enrolls and history carries both directions", () => withLive(async (env) => {
  const socket = env.sockets[0];
  env.engine.skipEnrollment();
  speech(env.nodes[0]); socket.event(complete("a", "첫 번째")); await tick();
  speech(env.nodes[0]); socket.event(complete("b", "こんにちは")); await tick();
  env.failures.translation = true;
  speech(env.nodes[0]); socket.event(complete("c", "세 번째")); await tick();
  env.failures.translation = false;
  env.engine.retryTranslation(2); await tick();
  expect(env.engine.session.utterances.get(2)?.translation).toBe("translated");
  expect(env.translations.at(-1)?.history).toEqual([{ role: "user", text: "첫 번째", side: "me" }, { role: "user", text: "こんにちは", side: "them" }]);
  const enrolls = () => env.workers[0].messages.filter(m => m.type === "enroll");
  expect(enrolls()).toHaveLength(0);
  env.engine.correct(2, "them"); await tick();
  expect(enrolls()).toHaveLength(1);
}));
test("live clear cancels playing and queued speech and fences old socket and worklet", () => withLive(async (env) => {
  const old = env.sockets[0], worker = env.workers[0], node = env.nodes[0];
  worker.onmessage?.({ data: { type: "speaker-ready" } });
  speech(node); env.engine.nextEnrollment(); worker.onmessage?.({ data: { type: "enrolled", side: "me", ok: true } });
  env.engine.skipEnrollment();
  old.event(complete("a", "첫 번째")); await tick(); env.spoken[0].onstart?.();
  speech(node); old.event(complete("b", "두 번째")); await tick();
  const delayed = old.onmessage!, frame = node.port.onmessage!;
  frame({ data: new Int16Array(2400).fill(8000).buffer });
  env.engine.clear(); await advance(0);
  env.sockets[1].ready(); await tick();
  frame({ data: new Int16Array(2400).fill(8000).buffer });
  delayed({ data: JSON.stringify(complete("old", "stale")) });
  expect(env.engine.session.utterances.size).toBe(0);
  expect(env.cancels()).toBe(1); expect(env.spoken).toHaveLength(1);
  expect(env.stops()).toBe(0); expect(env.workers).toHaveLength(1);
  expect(worker.messages.filter(m => m.type === "reset")).toHaveLength(0);
  speech(env.nodes[1]); env.sockets[1].event(complete("new", "새 문장")); await tick();
  expect(env.translations.at(-1)).toMatchObject({ text: "새 문장", history: [] });
  expect(env.spoken).toHaveLength(2);
}));
test("reconnect keeps partial source, retires unacknowledged slots and rejects old callbacks", () => withLive(async (env) => {
  const old = env.sockets[0], delayed = old.onmessage!;
  speech(env.nodes[0]); old.event({ type: "conversation.item.input_audio_transcription.delta", item_id: "a", delta: "첫 번째" });
  speech(env.nodes[0]);
  old.close(); expect(env.reconnecting.at(-1)).toBe(true);
  await advance(500); env.sockets[1].ready(); await tick();
  expect(env.reconnecting.at(-1)).toBe(false);
  expect(env.engine.session.utterances.get(0)).toMatchObject({ text: "첫 번째", closed: true });
  speech(env.nodes[1]); delayed({ data: JSON.stringify(complete("old", "stale")) });
  env.sockets[1].event(complete("new", "새 문장")); await tick();
  expect(env.engine.session.utterances.get(2)).toMatchObject({ text: "새 문장", final: true });
  expect(env.stops()).toBe(0);
}));
for (const mode of ["flapping", "unavailable"]) test(`reconnect budget bounds ${mode} transports`, () => withLive(async (env) => {
  if (mode === "unavailable") env.failures.mint = 503;
  env.sockets[0].close();
  for (const delay of [500, 1500, 3000]) {
    await advance(delay);
    if (mode === "flapping") { env.sockets.at(-1)!.ready(); await tick(); env.sockets.at(-1)!.close(); }
  }
  await advance(60000);
  expect(env.requests()).toBe(4);
  expect(env.states.at(-1)).toEqual({ state: "error", failure: "upstream" });
  expect(env.reconnecting.at(-1)).toBe(false);
}));
for (const stage of ["backoff", "mint", "handshake", "dispose"]) test(`cancel during ${stage} prevents reconnect`, () => withLive(async (env) => {
  const mint = Promise.withResolvers<Response>();
  const signals: AbortSignal[] = [];
  env.sockets[0].close();
  if (stage === "mint") Object.defineProperty(globalThis, "fetch", { value: (_: string, init: RequestInit) => {
    signals.push(init.signal!); return mint.promise;
  } });
  if (stage !== "backoff") await advance(500);
  if (stage === "dispose") env.engine.dispose();
  else await env.engine.stop();
  if (stage === "mint") expect(signals[0].aborted).toBe(true);
  mint.resolve(Response.json({ secret: "ignored" }));
  const count = env.states.length;
  env.sockets.at(-1)?.ready(); await advance(60000);
  expect(env.states).toHaveLength(count);
  expect(env.sockets.length).toBe(["dispose", "handshake"].includes(stage) ? 2 : 1);
  if (stage !== "dispose") expect(env.states.at(-1)?.state).toBe("idle");
}));
for (const failure of ["auth", "mic-unavailable"]) test(`no reconnect loop on ${failure}`, () => withLive(async (env) => {
  env.failures.mint = 401;
  env.sockets[0].close();
  if (failure === "mic-unavailable") env.track.onended?.();
  await advance(500); await advance(30000);
  expect(env.requests()).toBe(failure === "auth" ? 2 : 1);
  expect(env.states.at(-1)).toEqual({ state: "error", failure });
}));
test("a clean stop drains its last source and still permits translation retry", () => withLive(async (env) => {
  env.failures.translation = true;
  speech(env.nodes[0]);
  const stopping = env.engine.stop();
  env.sockets[0].event(complete("a", "마지막 문장"));
  await stopping;
  expect(env.engine.session.utterances.get(0)?.translationError).toBe(true);
  env.failures.translation = false;
  env.engine.retryTranslation(0); await tick();
  expect(env.engine.session.utterances.get(0)?.translation).toBe("translated");
  expect(env.reconnecting).not.toContain(true);
}));
for (const ack of [true, false]) test(`unbound expiry fences late ACKs before the next utterance (ack=${ack})`, () => withLive(async (env) => {
  speech(env.nodes[0]); await advance(15000);
  speech(env.nodes[0]);
  await advance(500); env.sockets[1].ready(); await tick();
  env.sockets[0].event({ type: "input_audio_buffer.committed", item_id: "next" });
  env.sockets[0].event(complete("next", "stale"));
  if (ack) env.sockets[1].event({ type: "input_audio_buffer.committed", item_id: "next" });
  env.sockets[1].event(complete("next", "새 문장")); await tick();
  expect(env.translations.map(t => t.text)).toEqual(["새 문장"]);
  expect(env.engine.session.utterances.get(0)?.text).toBe("");
  expect(env.engine.session.utterances.get(1)?.translation).toBe("translated");
}));
test("an unbound timeout keeps known text and asks to repeat overlapping unacknowledged commits", () => withLive(async (env) => {
  const socket = env.sockets[0];
  speech(env.nodes[0]); socket.event({ type: "conversation.item.input_audio_transcription.delta", item_id: "a", delta: "부분" });
  speech(env.nodes[0]); await advance(100); speech(env.nodes[0]);
  await advance(14900);
  expect(env.engine.session.utterances.get(0)).toMatchObject({ text: "부분", translation: "translated" });
  for (const id of [1, 2]) expect(env.engine.session.utterances.get(id)).toMatchObject({ final: true, recognitionDelayed: true });
  await advance(500); env.sockets[1].ready(); await tick();
  expect(env.sockets[1].sent).toEqual([]);
  expect(env.translations.map(t => t.text)).toEqual(["부분"]);
}));
for (const action of ["clear", "stop", "auth"] as const) test(`unbound deadline respects ${action}`, () => withLive(async (env) => {
  speech(env.nodes[0]); await advance(14999);
  if (action === "auth") env.failures.mint = 401;
  else void env.engine[action]();
  await advance(1); await advance(500);
  expect(env.reconnecting.includes(true)).toBe(action !== "stop");
  if (action === "clear") {
    env.sockets[1].ready(); await tick();
    expect(env.engine.session.utterances.size).toBe(0);
    expect(env.sockets).toHaveLength(2);
  } else {
    expect(env.states.at(-1)).toEqual(action === "auth" ? { state: "error", failure: "auth" } : { state: "idle", failure: undefined });
    expect(env.sockets).toHaveLength(1);
  }
}));
for (const exit of ["stop", "exhaustion", "mic"]) test(`${exit} during reconnect preserves accepted translations and retry`, () => withLive(async (env) => {
  const pending = Promise.withResolvers<Response>(), original = globalThis.fetch;
  const signals: AbortSignal[] = [];
  Object.defineProperty(globalThis, "fetch", { value: (url: string, init: RequestInit) => {
    if (url.includes("transcribe-secret")) return new Response(null, { status: 503 });
    signals.push(init.signal!);
    return pending.promise;
  } });
  speech(env.nodes[0]);
  env.sockets[0].event({ type: "conversation.item.input_audio_transcription.delta", item_id: "a", delta: "등록한 문장" });
  env.sockets[0].close();
  if (exit === "exhaustion") for (const ms of [500, 1500, 3000]) await advance(ms);
  else if (exit === "mic") env.track.onended?.();
  else void env.engine.stop();
  expect(env.stops()).toBeGreaterThan(0);
  expect(env.reconnecting.at(-1)).toBe(false);
  expect(signals[0].aborted).toBe(false);
  pending.resolve(new Response(null, { status: 503 })); await tick();
  expect(env.engine.session.utterances.get(0)?.translationError).toBe(true);
  Object.defineProperty(globalThis, "fetch", { value: original });
  env.engine.retryTranslation(0); await tick();
  expect(env.engine.session.utterances.get(0)?.translation).toBe("translated");
  expect(env.states.at(-1)?.state).toBe(exit === "stop" ? "idle" : "error");
}));
test("socket error during normal stop reports upstream after draining partial text", () => withLive(async (env) => {
  speech(env.nodes[0]);
  env.sockets[0].event({ type: "conversation.item.input_audio_transcription.delta", item_id: "a", delta: "마지막 문장" });
  const stopping = env.engine.stop();
  env.sockets[0].onerror?.(); await stopping;
  expect(env.states.at(-1)).toEqual({ state: "error", failure: "upstream" });
  expect(env.engine.session.utterances.get(0)?.translation).toBe("translated");
}));

for (const ack of [true, false]) test(`fresh socket after clear accepts reused ID (ack=${ack})`, () => withLive(async (env) => {
  const old = env.sockets[0];
  speech(env.nodes[0]); old.event(complete("a", "지운 문장")); await tick();
  env.engine.clear(); await advance(0);
  const socket = env.sockets[1]; socket.ready(); await tick();
  speech(env.nodes[1]); old.event(complete("a", "stale"));
  if (ack) socket.event({ type: "input_audio_buffer.committed", item_id: "a" });
  socket.event({ type: "conversation.item.input_audio_transcription.delta", item_id: "a", delta: "새" });
  expect(env.engine.session.utterances.get(1)?.text).toBe("새");
  socket.event(complete("a", "새 문장")); socket.event(complete("a", "duplicate")); await advance(15000);
  expect(env.translations.map(t => t.text)).toEqual(["지운 문장", "새 문장"]);
  expect(env.engine.session.utterances.get(1)).toMatchObject({ final: true, recognitionDelayed: false });
  expect(env.spoken).toHaveLength(2);
}));

function frames(node: ReturnType<typeof environment>["nodes"][number], count: number, amplitude = 8000) {
  for (let i = 0; i < count; i++) node.port.onmessage?.({ data: new Int16Array(2400).fill(amplitude).buffer });
}
const commit = "input_audio_buffer.commit";
const append = "input_audio_buffer.append";
for (const models of [false, true]) test(`retry retains one unfinished turn and new speech across a failed mint (models=${models})`, () => withLive(async (env) => {
  if (models) env.workers[0].onmessage?.({ data: { type: "speaker-ready" } });
  env.engine.skipEnrollment();
  const old = env.sockets[0], node = env.nodes[0];
  speech(node); old.event({ type: "conversation.item.input_audio_transcription.delta", item_id: "a", delta: "먼저" });
  frames(node, 5); env.engine.correct(1, "them"); old.close();
  frames(node, 5); frames(node, 7, 0);
  env.failures.mint = 503; await advance(500);
  speech(node); env.failures.mint = 0; await advance(1500);
  const socket = env.sockets[1]; socket.ready(); await tick();
  expect(socket.sent).toEqual([...Array(17).fill(append), commit]);
  old.event(complete("a", "stale"));
  socket.event(complete("a", "123")); socket.event(complete("b", "마지막")); await tick();
  expect(socket.sent).toEqual([...Array(17).fill(append), commit, ...Array(17).fill(append), commit]);
  expect(env.engine.session.utterances.get(1)).toMatchObject({ side: "them", final: true, text: "123" });
  expect(env.translations.map(t => t.text)).toEqual(["먼저", "123", "마지막"]);
  for (let i = 0; i < 3; i++) { env.spoken[i].onend?.(); await tick(); }
  expect(env.spoken).toHaveLength(3);
}));

test("outage overflow keeps complete speech, marks the truncated turn and waits for silence", () => withLive(async (env) => {
  env.sockets[0].close();
  speech(env.nodes[0]); frames(env.nodes[0], 36);
  await advance(500); const socket = env.sockets[1]; socket.ready(); await tick();
  expect(socket.sent).toEqual([...Array(17).fill(append), commit]);
  expect(env.engine.session.utterances.get(1)?.recognitionDelayed).toBe(true);
  socket.event(complete("a", "첫 문장"));
  speech(env.nodes[1]); expect(socket.sent).toHaveLength(18);
  speech(env.nodes[1]); socket.event(complete("b", "다음 문장")); await tick();
  expect(env.engine.session.utterances.get(2)).toMatchObject({ final: true, text: "다음 문장" });
}));

test("silence beyond the cap can finish five seconds of fully buffered speech", () => withLive(async (env) => {
  env.sockets[0].close();
  frames(env.nodes[0], 50); frames(env.nodes[0], 7, 0);
  await advance(500); env.sockets[1].ready(); await tick();
  expect(env.sockets[1].sent).toEqual([...Array(50).fill(append), commit]);
}));
test("muted outage input never reaches a new socket", () => withLive(async (env) => {
  speech(env.nodes[0]); env.sockets[0].event(complete("a", "첫 문장")); await tick();
  env.spoken[0].onstart?.(); env.sockets[0].close(); speech(env.nodes[0]);
  await advance(500); env.sockets[1].ready(); await tick();
  expect(env.sockets[1].sent).toEqual([]);
  expect(env.engine.session.utterances.size).toBe(1);
}));
for (const action of ["clear", "stop", "dispose"] as const) test(`${action} during mint discards buffered frames and closes the old capture`, () => withLive(async (env) => {
  const mint = Promise.withResolvers<Response>();
  Object.defineProperty(globalThis, "fetch", { value: () => mint.promise });
  env.sockets[0].close(); speech(env.nodes[0]); await advance(500);
  await env.engine[action]();
  expect(env.nodes[0].port.onmessage).toBeNull();
  mint.resolve(Response.json({ secret: "test" })); await tick();
  if (action === "clear") {
    env.sockets[1].ready(); await tick();
    expect(env.sockets[1].sent).toEqual([]);
    expect(env.engine.session.utterances.size).toBe(0);
  } else expect(env.sockets).toHaveLength(1);
}));

test("silence across a truncated prefix still separates the following speaker", () => withLive(async (env) => {
  const node = env.nodes[0];
  frames(node, 31); frames(node, 6, 0); env.sockets[0].close();
  frames(node, 1, 0); speech(node); await advance(500); env.sockets[1].ready(); await tick();
  expect(env.sockets[1].sent).toEqual([...Array(17).fill(append), commit]);
  expect(env.engine.session.utterances.get(0)?.recognitionDelayed).toBe(true);
}));
test("overload reports each missed utterance, never silence", () => withLive(async (env) => {
  env.sockets[0].close();
  frames(env.nodes[0], 100, 0); speech(env.nodes[0]); speech(env.nodes[0]); frames(env.nodes[0], 100, 0);
  expect([...env.engine.session.utterances.values()].map(t => t.recognitionDelayed)).toEqual([true, true]);
}));
test("live speech queues behind recovered commits until each binding, not until each final", () => withLive(async (env) => {
  env.engine.skipEnrollment(); env.sockets[0].close();
  speech(env.nodes[0]); speech(env.nodes[0]); await advance(500);
  const socket = env.sockets[1]; socket.ready(); await tick();
  speech(env.nodes[1]);
  const commits = () => socket.sent.filter(type => type === commit).length;
  expect(commits()).toBe(1);
  socket.event({ type: "input_audio_buffer.committed", item_id: "a" });
  expect(commits()).toBe(2);
  socket.event({ type: "conversation.item.input_audio_transcription.delta", item_id: "b", delta: "はい" });
  expect(commits()).toBe(3);
  socket.event(complete("c", "끝")); socket.event(complete("b", "はい")); socket.event(complete("a", "시작"));
  await env.engine.session.whenIdle();
  expect([...env.engine.session.utterances.values()].map(t => t.text)).toEqual(["시작", "はい", "끝"]);
}));

test("the retained prefix does not consume the outage capture budget", () => withLive(async (env) => {
  const node = env.nodes[0];
  frames(node, 30); env.sockets[0].close(); frames(node, 21); frames(node, 7, 0);
  await advance(500); env.sockets[1].ready(); await tick();
  expect(env.sockets[1].sent).toEqual([...Array(58).fill(append), commit]);
}));
for (const action of ["continue", "stop", "clear"] as const) test(`${action} while live speech waits for a recovered binding`, () => withLive(async (env) => {
  env.engine.skipEnrollment(); env.sockets[0].close();
  speech(env.nodes[0]); speech(env.nodes[0]); await advance(500);
  const socket = env.sockets[1]; socket.ready(); await tick();
  frames(env.nodes[1], 50, 0); speech(env.nodes[1]);
  const stopping = action === "stop" ? env.engine.stop() : undefined;
  if (action === "clear") env.engine.clear();
  socket.event(complete("a", "첫 번째"));
  if (action === "clear") {
    await advance(0); env.sockets[2].ready(); await tick();
    expect(socket.sent).toHaveLength(18);
    expect(env.sockets[2].sent).toEqual([]);
    expect(env.engine.session.utterances.size).toBe(0);
    return;
  }
  if (action === "continue") socket.event(complete("b", "두 번째"));
  else expect(env.engine.session.utterances.get(1)?.recognitionDelayed).toBe(true);
  expect(socket.sent.filter(t => t === commit)).toHaveLength(action === "stop" ? 2 : 3);
  await tick();
  socket.event(complete("c", "연결된 뒤")); await stopping; await tick();
  expect(env.engine.session.utterances.get(2)).toMatchObject({ text: "연결된 뒤", final: true });
}));
for (const mode of ["prefix", "sent", "held", "released"] as const) test(`clean stop of a recovered open turn: ${mode}`, () => withLive(async (env) => {
  const hold = mode === "held" || mode === "released";
  if (hold) env.workers[0].onmessage?.({ data: { type: "speaker-ready" } });
  env.engine.skipEnrollment();
  frames(env.nodes[0], 5); env.sockets[0].close();
  if (mode !== "prefix") frames(env.nodes[0], 2);
  await advance(500); const socket = env.sockets[1]; socket.ready(); await tick();
  frames(env.nodes[1], mode === "released" ? 15 : 5);
  const stopping = env.engine.stop();
  if (mode === "held") {
    expect(socket.sent).toEqual([]);
    expect(env.engine.session.utterances.get(0)?.recognitionDelayed).toBe(true);
  } else {
    expect(socket.sent.filter(type => type === commit)).toHaveLength(1);
    socket.event(complete("a", "마지막"));
  }
  await stopping;
  expect(env.translations.map(t => t.text)).toEqual(mode === "held" ? [] : ["마지막"]);
}));
test("a late speaker cut cannot turn held outage audio into a live stop commit", () => withLive(async (env) => {
  const worker = env.workers[0];
  worker.onmessage?.({ data: { type: "speaker-ready" } }); env.engine.skipEnrollment();
  env.sockets[0].close(); frames(env.nodes[0], 12);
  await advance(500); const socket = env.sockets[1]; socket.ready(); await tick();
  worker.onmessage?.({ data: { type: "analysis", endMs: 1000, matches: [{ side: "me", score: 0.9 }] } });
  worker.onmessage?.({ data: { type: "analysis", endMs: 1200, matches: [{ side: "them", score: 0.9 }] } });
  expect(socket.sent.filter(type => type === commit)).toHaveLength(1);
  const stopping = env.engine.stop();
  socket.event(complete("a", "첫 번째")); await stopping;
  expect(socket.sent.filter(type => type === commit)).toHaveLength(1);
  expect(env.engine.session.utterances.get(1)?.recognitionDelayed).toBe(true);
}));
