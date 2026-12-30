import { afterEach, expect, test } from "bun:test";
import { openGeminiCall } from "@/components/translator/useGeminiInterpreter";
import type { GeminiSpeaker, GeminiTurn } from "@/lib/interpreter-gemini/direction";
import { findTranslatorLanguage } from "@/lib/translator-languages";

const mine = findTranslatorLanguage("ko")!;
const theirs = findTranslatorLanguage("ja")!;
const ambient = ["AudioContext", "AudioWorkletNode", "WebSocket", "navigator", "fetch", "setTimeout", "performance"] as const;
const originals = ambient.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
afterEach(() => ambient.forEach((name, i) => {
  const descriptor = originals[i];
  if (descriptor) Object.defineProperty(globalThis, name, descriptor);
  else Reflect.deleteProperty(globalThis, name);
}));

function install(deferMic = false, stallModule = false, autoStart = true) {
  const permission = Promise.withResolvers<unknown>();
  const connected = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  const sockets: Socket[] = [];
  const reasons: string[] = [];
  const rates: number[] = [];
  const contexts: Context[] = [];
  const worklets: Worklet[] = [];
  let timers = 0;
  let startupDeadline: (() => void) | undefined;
  let latestIdleTimer: (() => void) | undefined;
  const micGranted = Promise.withResolvers<void>();
  let stopped = 0;
  let queued = 0;
  const cancelled: number[] = [];
  let now = 0;
  let live = false;
  const track = { readyState: "live", addEventListener() {}, stop() { stopped++; } };
  const tracks = { getTracks: () => [track], getAudioTracks: () => [track] };
  const rows: (GeminiTurn & { side: GeminiSpeaker })[] = [];
  const options = { playVoice: true, onTurn(turn: GeminiTurn, side: GeminiSpeaker) { rows.push({ ...turn, side }); } };

  class Context {
    currentTime = 0;
    state = "running";
    destination = {};
    audioWorklet = { addModule: () => stallModule ? new Promise<void>(() => {}) : Promise.resolve() };
    constructor({ sampleRate }: { sampleRate: number }) { rates.push(sampleRate); contexts.push(this); }
    async resume() {}
    async close() { this.state = "closed"; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createBuffer(_channels: number, length: number, sampleRate: number) {
      rates.push(sampleRate);
      return { getChannelData: () => new Float32Array(length), duration: length / sampleRate };
    }
    createBufferSource() {
      let id: number;
      return { start: () => { id = ++queued; }, stop: () => cancelled.push(id), connect() {}, disconnect() {} };
    }
  }
  class Worklet {
    port = { onmessage: null as ((event: { data: ArrayBuffer }) => void) | null };
    constructor(_context: Context, _name: string, { numberOfInputs, processorOptions }: { numberOfInputs: number; processorOptions: { chunkSamples: number; cancelPlayback: boolean } }) {
      expect(numberOfInputs).toBe(2);
      expect(processorOptions).toEqual({ chunkSamples: 320, cancelPlayback: true });
      worklets.push(this);
    }
    disconnect() {}
    feed(at = now + 20, value = 1000) {
      now = at;
      this.port.onmessage?.({ data: new Int16Array(320).fill(value).buffer });
    }
  }
  class Socket {
    static OPEN = 1;
    static CLOSING = 2;
    readyState = 0;
    bufferedAmount = 0;
    sent: string[] = [];
    onopen?: () => void;
    onclose?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor(private url: string) { sockets.push(this); if (sockets.length === 2) opened.resolve(); }
    accept(language: "ko" | "ja", ack: unknown = {}) {
      const url = new URL(this.url);
      expect(url.origin + url.pathname).toBe("wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained");
      expect([...url.searchParams]).toEqual([["access_token", `auth_tokens/${language}-fixture`]]);
      expect(this.sent).toEqual([]);
      this.readyState = Socket.OPEN;
      this.onopen?.();
      expect(this.sent.map((frame) => JSON.parse(frame))).toEqual([{ setup: {
        model: "models/gemini-4-live-translate",
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        generationConfig: { responseModalities: ["AUDIO"], translationConfig: { targetLanguageCode: language, echoTargetLanguage: false } },
      } }]);
      this.receive({ setupComplete: ack });
    }
    send(data: string) { this.sent.push(data); }
    close() { this.readyState = 3; }
    receive(body: unknown) { this.onmessage?.({ data: JSON.stringify(body) }); }
    get lastAudio() { return JSON.parse(this.sent.at(-1)!).realtimeInput.audio as { mimeType: string; data: string }; }
  }
  const fetch = async (path: string, init: RequestInit) => {
    expect(path).toBe("/api/live/gemini-translate-token");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ mine: "ko", theirs: "ja" });
    return Response.json({ tokens: ["auth_tokens/ko-fixture", "auth_tokens/ja-fixture"] });
  };
  const realSetTimeout = globalThis.setTimeout;
  const setTimeout = (...args: Parameters<typeof realSetTimeout>) => {
    timers++;
    if (stallModule && args[1] === 15_000) {
      startupDeadline = args[0] as () => void;
      micGranted.resolve();
    }
    if (args[1] === 3_000) latestIdleTimer = args[0] as () => void;
    return realSetTimeout(...args);
  };
  const bindings = { AudioContext: Context, AudioWorkletNode: Worklet, WebSocket: Socket, fetch, setTimeout, performance: { now: () => now }, navigator: { mediaDevices: {
    getUserMedia: (constraints: MediaStreamConstraints) => {
      expect(constraints.audio).toEqual({ channelCount: 1, echoCancellation: true });
      return deferMic ? permission.promise : Promise.resolve(tracks);
    },
  } } };
  for (const [key, value] of Object.entries(bindings)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const call = openGeminiCall({ mine, theirs }, () => options, () => { live = true; connected.resolve(); }, (reason) => reasons.push(reason));
  if (autoStart) call.start();
  return { call, sockets, reasons, options, rows, rates, cancelled, get context() { return contexts[0]; }, get worklet() { return worklets[0]; },
    get stopped() { return stopped; }, get queued() { return queued; }, get timers() { return timers; },
    opened: opened.promise, armed: connected.promise, micGranted: micGranted.promise, expireStartup: () => startupDeadline!(),
    expireIdle: () => latestIdleTimer!(),
    advance: (ms: number) => { now += ms; },
    releaseMic: () => permission.resolve(tracks), connect: async () => {
      await opened.promise;
      expect(live).toBe(false);
      sockets[0].accept("ko");
      await Promise.resolve();
      expect(live).toBe(false);
      const sentBefore = sockets.map((socket) => socket.sent.length);
      expect(worklets).toHaveLength(0);
      expect(sockets.map((socket) => socket.sent.length)).toEqual(sentBefore);
      sockets[1].accept("ja");
      await connected.promise;
    } };
}

const translated = { serverContent: {
  inputTranscription: { text: "안녕하세요", languageCode: "ko" },
  outputTranscription: { text: "こんにちは", languageCode: "ja" },
  modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: btoa("\0\x10".repeat(6000)) } }] },
} };

const order = { ...translated.serverContent,
  inputTranscription: { text: "물 두 잔 주세요.", languageCode: "ko" },
  outputTranscription: { text: "水を二杯ください。", languageCode: "ja" },
};

test.each(["complete", "idle", "mute", "clear", "stop", "interrupt", "disabled", "mute-pending"] as const)(
  "only releases checked voice at a live boundary (%s)", async (end) => {
    const t = install();
    try {
      await t.connect();
      t.worklet.feed(100);
      const ja = t.sockets[1];
      if (end === "disabled") t.options.playVoice = false;
      if (end === "mute-pending") {
        ja.receive({ serverContent: { modelTurn: order.modelTurn } });
        t.call.mute();
        ja.receive({ serverContent: { inputTranscription: order.inputTranscription, outputTranscription: order.outputTranscription } });
      } else ja.receive({ serverContent: order });
      expect(t.queued).toBe(0);
      expect(t.rows.at(-1)).toMatchObject({ input: "물 두 잔 주세요.", output: "", final: false });
      if (end === "clear") t.call.clear();
      if (end === "stop") t.call.close();
      if (end === "mute") t.call.mute();
      if (end === "idle") t.expireIdle();
      else ja.receive({ serverContent: end === "interrupt" ? { interrupted: true } : { turnComplete: true } });
      if (end !== "clear") expect(t.rows.at(-1)).toMatchObject({ output: "水を二杯ください。", final: true });
      expect(t.queued).toBe(end === "complete" || end === "idle" ? 1 : 0);
    } finally { t.call.close(); }
  });

test("a late quantity mismatch retracts just this response, not the preceding greeting", async () => {
  const t = install();
  try {
    await t.connect();
    t.worklet.feed(100);
    const ja = t.sockets[1];
    ja.receive({ serverContent: { ...translated.serverContent, turnComplete: true } });
    t.worklet.feed(700);
    ja.receive({ serverContent: { ...translated.serverContent, inputTranscription: { text: "물", languageCode: "ko" },
      outputTranscription: { text: "水を" } } });
    expect(t.queued).toBe(2);
    ja.receive({ serverContent: { ...order, inputTranscription: { text: " 두 잔 주세요.", languageCode: "ko" },
      outputTranscription: { text: "三杯ください。" }, turnComplete: true } });
    expect(t.queued).toBe(2);
    expect(t.cancelled).toEqual([2]);
    expect(t.rows.at(-1)).toMatchObject({ input: "물 두 잔 주세요.", output: "", fallbackInput: "물 두 잔 주세요.", final: true });
  } finally { t.call.close(); }
});

test("canceling an unconfirmed amount leaves earlier same-direction playback protected against echo", async () => {
  const t = install();
  try {
    await t.connect();
    const [ko, ja] = t.sockets;
    t.worklet.feed(100);
    ja.receive(translated);
    for (let i = 0; i < 3; i++) ja.receive({ serverContent: { modelTurn: order.modelTurn } });
    ja.receive({ serverContent: { turnComplete: true } });
    t.context.currentTime = 0.1;
    t.worklet.feed(600);
    ja.receive({ serverContent: { ...translated.serverContent, inputTranscription: { text: "물 주세요.", languageCode: "ko" },
      outputTranscription: { text: "水を" } } });
    ja.receive({ serverContent: { outputTranscription: { text: "三杯ください。" }, turnComplete: true } });
    expect(t.queued).toBe(5);
    expect(t.cancelled).toEqual([5]);
    t.context.currentTime = 0.7;
    t.worklet.feed(1200);
    const reply = (text: string) => ko.receive({ serverContent: { inputTranscription: { text, languageCode: "ja" },
      outputTranscription: { text: "안녕" }, turnComplete: true } });
    reply("こんにちは");
    expect(t.rows.some(r => r.side === "them")).toBe(false);
    reply("さようなら");
    expect(t.rows.at(-1)).toMatchObject({ side: "them", input: "さようなら", output: "안녕" });
  } finally { t.call.close(); }
});

test("fans out identical PCM, keeps native echo cancellation, and turns off translation playback", async () => {
  const t = install();
  try {
    await t.connect();
    t.worklet.feed();
    const socket = t.sockets[1];
    const speech = socket.lastAudio;
    expect(speech.mimeType).toBe("audio/pcm;rate=16000");
    expect(atob(speech.data)).toHaveLength(640);
    expect(atob(speech.data)).not.toBe("\0".repeat(640));
    expect(t.sockets[0].lastAudio).toEqual(speech);
    socket.receive(translated);
    expect(t.rates).toEqual([16000, 24000]);
    expect(t.queued).toBe(1);
    t.worklet.feed(200, 0); // The capture feed supplies only mic PCM, not scheduled output.
    for (const channel of t.sockets) expect(atob(channel.lastAudio.data)).toBe("\0".repeat(640));
    t.worklet.feed(300, 2000); // A new speaker starts while first translation is still queued.
    expect(atob(socket.lastAudio.data)).toBe("\xd0\x07".repeat(320));
    expect(t.sockets[0].lastAudio).toEqual(socket.lastAudio);
    t.options.playVoice = false;
    socket.receive(translated);
    t.worklet.feed();
    expect(socket.lastAudio).toEqual(speech);
    expect(t.queued).toBe(1);
  } finally { t.call.close(); }
  expect(t.context.state).toBe("closed");
  expect(t.stopped).toBe(1);
  expect(t.sockets.map((s) => s.readyState)).toEqual([3, 3]);
  expect(t.worklet.port.onmessage).toBeNull();
});

test("uses translated directions to separate consecutive bubbles, not duplicate ASR", async () => {
  const t = install();
  try {
    await t.connect();
    const [ko, ja] = t.sockets;
    t.worklet.feed(100);
    expect(ko.lastAudio).toEqual(ja.lastAudio);
    ko.receive({ serverContent: { inputTranscription: translated.serverContent.inputTranscription } });
    ko.receive({ serverContent: { inputTranscription: { text: "안녕하세요" } } });
    expect(t.rows).toEqual([]);
    ja.receive(translated);
    t.worklet.feed(1000, 2000);
    ja.receive({ serverContent: { inputTranscription: { text: "水をください。" } } });
    ko.receive({ serverContent: { inputTranscription: { text: "水をください。" } } });
    ko.receive({ serverContent: { modelTurn: translated.serverContent.modelTurn, outputTranscription: { text: "물 주세요." },
    } });
    // A trailing ASR fragment can still update the closed Korean bubble, not reopen it.
    ja.receive({ serverContent: { inputTranscription: { text: "!", languageCode: "ko" } } });
    expect(t.queued).toBe(2);
    expect(t.rows.map(({ side, input, output, final }) => ({ side, input, output, final }))).toEqual([
      { side: "me", input: "안녕하세요", output: "こんにちは", final: false },
      { side: "me", input: "안녕하세요", output: "こんにちは", final: true },
      { side: "them", input: "水をください。", output: "물 주세요.", final: false },
      { side: "me", input: "안녕하세요!", output: "こんにちは", final: true },
    ]);
    expect(t.rows[0].id).toBe(t.rows[3].id);
    expect(t.rows[2].id).toBeGreaterThan(t.rows[0].id);
    expect(t.rows[0].startedAt).toBe(100);
    expect(t.rows[2].startedAt).toBe(1000);
  } finally { t.call.close(); }
  expect(t.rows.at(-1)).toMatchObject({ side: "them", final: true });
});

test("replays the observed Gemini sequence without publishing or playing same-language output", async () => {
  const t = install();
  try {
    await t.connect();
    const [ko, ja] = t.sockets;
    const original = (socket: typeof ko, text: string, languageCode?: string) =>
      socket.receive({ serverContent: { inputTranscription: { text, languageCode } } });
    const output = (socket: typeof ko, text: string) =>
      socket.receive({ serverContent: { outputTranscription: { text }, modelTurn: translated.serverContent.modelTurn } });
    t.worklet.feed(100);
    original(ko, "이거", "ko-KR");
    original(ja, "이거", "ko");
    original(ko, " 하나에 얼마", "ko");
    original(ja, " 하나에 얼마예요?", "ko");
    output(ja, "これ1つ");
    original(ko, " 예요?", "ko");
    output(ja, "いくらですか？");
    t.expireIdle(); // The recorded pause exceeds the transcript idle deadline.
    t.worklet.feed(6000);
    original(ko, "お 水 を 2"); // No language tag: kana provides source evidence.
    original(ja, "お 水 を 2");
    output(ko, "물");
    output(ja, "お水を2"); // echoTargetLanguage:false did not suppress this.
    original(ja, "杯 ください 。");
    original(ko, "杯 ください 。");
    output(ko, " 두 잔 주세요.");
    output(ja, "杯ください。");
    expect(t.queued).toBe(2);
    ko.receive({ serverContent: { turnComplete: true } });
    expect(t.queued).toBe(4); // two audio deltas for each real translation; no two echo deltas
    const latest = [...new Map(t.rows.map((row) => [row.id, row])).values()];
    expect(latest.map(({ side, startedAt, input, output }) => [side, startedAt, input, output])).toEqual([
      ["me", 100, "이거 하나에 얼마예요?", "これ1ついくらですか？"],
      ["them", 6000, "お 水 を 2杯 ください 。", "물 두 잔 주세요."],
    ]);
  } finally { t.call.close(); }
});

test("ignores ASR that matches the current playback but translates distinct speech over it", async () => {
  const t = install();
  try {
    await t.connect();
    const [ko, ja] = t.sockets;
    t.worklet.feed(100);
    ja.receive(translated);
    t.worklet.feed(600, 2000);
    const original = (text: string) => ({ inputTranscription: { text, languageCode: "ja" } });
    ko.receive({ serverContent: { ...translated.serverContent, ...original("こんにちは。") } });
    expect(t.queued).toBe(1);
    expect(t.rows.map((row) => row.side)).toEqual(["me"]);
    ko.receive({ serverContent: { ...translated.serverContent, ...original("お水を二杯ください。"), outputTranscription: { text: "물 두 잔 주세요." } } });
    expect(t.queued).toBe(1);
    ko.receive({ serverContent: { turnComplete: true } });
    expect(t.queued).toBe(2);
    expect(t.rows.at(-1)).toMatchObject({ side: "them", input: "お水を二杯ください。", output: "물 두 잔 주세요." });
  } finally { t.call.close(); }
});

test("holds output and untagged clauses through pauses until their source is known", async () => {
  const t = install();
  try {
    await t.connect();
    const ja = t.sockets[1];
    const input = (text: string) => ja.receive({ serverContent: { inputTranscription: { text } } });
    const output = (text: string) => ja.receive({ serverContent: { outputTranscription: { text } } });
    t.worklet.feed(100);
    input("2 ");
    output("2 ");
    expect(t.rows).toEqual([]);
    t.worklet.feed(500);
    input("잔");
    expect(t.rows.at(-1)).toMatchObject({ startedAt: 100, input: "2 잔", output: "" });
    t.worklet.feed(900);
    input(", 3 ");
    output("杯、3杯");
    expect(t.rows.at(-1)).toMatchObject({ input: "2 잔", output: "" });
    input("잔");
    expect(t.rows.at(-1)).toMatchObject({ id: 1, input: "2 잔, 3 잔", output: "" });
    ja.receive({ serverContent: { turnComplete: true } });
    expect(t.rows.at(-1)).toMatchObject({ id: 1, startedAt: 100, input: "2 잔, 3 잔", output: "2 杯、3杯" });
  } finally { t.call.close(); }
});

test("settles an ambiguous continuation on its established side without copying the other socket", async () => {
  const t = install();
  try {
    await t.connect();
    const [ko, ja] = t.sockets;
    t.worklet.feed(100);
    ja.receive(translated);
    t.worklet.feed(500);
    ko.receive({ serverContent: { inputTranscription: { text: " 99" } } });
    ja.receive({ serverContent: { inputTranscription: { text: " 2" }, outputTranscription: { text: " ２" }, turnComplete: true } });
    expect(t.rows.at(-1)).toMatchObject({ id: 1, side: "me", input: "안녕하세요 2", output: "こんにちは ２", final: true });
    expect(t.rows.every((row) => row.side === "me")).toBe(true);
  } finally { t.call.close(); }
});

test("plays the previous translation tail even before the next acoustic window has a source", async () => {
  const t = install();
  try {
    await t.connect();
    const [ko, ja] = t.sockets;
    t.worklet.feed(100);
    ja.receive(translated);
    t.worklet.feed(500);
    ja.receive({ serverContent: { outputTranscription: { text: "！" }, modelTurn: translated.serverContent.modelTurn } });
    expect(t.rows.at(-1)).toMatchObject({ id: 1, side: "me", output: "こんにちは！" });
    expect(t.queued).toBe(2);
    ko.receive({ serverContent: { inputTranscription: { text: "おはよう" }, outputTranscription: { text: "좋은 아침" } } });
    expect(t.rows.at(-1)).toMatchObject({ id: 2, side: "them", output: "좋은 아침" });
  } finally { t.call.close(); }
});

test("recognizes a changed source even when speaking frames are only 100 ms apart", async () => {
  const t = install();
  try {
    await t.connect();
    const [ko, ja] = t.sockets;
    t.worklet.feed(100);
    ja.receive(translated);
    t.worklet.feed(200);
    ja.receive({ serverContent: { inputTranscription: { text: "お水", languageCode: "ja" } } });
    ko.receive({ serverContent: { inputTranscription: { text: "お水", languageCode: "ja" }, outputTranscription: { text: "물" } } });
    expect(t.rows.at(-1)).toMatchObject({ id: 2, side: "them", startedAt: 200, input: "お水", output: "물" });
  } finally { t.call.close(); }
});

test("binds a delayed original to the old bubble without claiming the next acoustic window", async () => {
  const t = install();
  try {
    await t.connect();
    const [ko, ja] = t.sockets;
    t.worklet.feed(100);
    ja.receive(translated);
    t.worklet.feed(600);
    ja.receive({ serverContent: { inputTranscription: { text: "!", languageCode: "ko" } } });
    ko.receive({ serverContent: { outputTranscription: { text: "좋은 아침" } } });
    expect(t.rows.at(-1)).toMatchObject({ id: 1, side: "me", input: "안녕하세요!" });
    ko.receive({ serverContent: { inputTranscription: { text: "おはよう", languageCode: "ja" } } });
    expect(t.rows.at(-1)).toMatchObject({ id: 2, side: "them", startedAt: 600, input: "おはよう", output: "좋은 아침" });
  } finally { t.call.close(); }
});

test.each([true, false])("uses the new onset after provider completion (audio first: %s)", async (audioFirst) => {
  const t = install();
  try {
    await t.connect();
    const ja = t.sockets[1];
    t.worklet.feed(100);
    ja.receive(translated);
    ja.receive({ serverContent: { turnComplete: true } });
    t.worklet.feed(140); // Residual speech in the first window, after early provider completion.
    ja.receive({ serverContent: { inputTranscription: { text: "!" } } });
    expect(t.rows.at(-1)).toMatchObject({ id: 1, startedAt: 100, input: "안녕하세요!", final: true });

    t.worklet.feed(600);
    const audio = { serverContent: { modelTurn: translated.serverContent.modelTurn } };
    const input = { serverContent: { inputTranscription: { text: "잘 가세요.", languageCode: "ko" } } };
    ja.receive(audioFirst ? audio : input);
    ja.receive(audioFirst ? input : audio);
    ja.receive({ serverContent: { outputTranscription: { text: "さようなら。" }, turnComplete: true } });
    expect(t.queued).toBe(2);
    expect(new Set(t.rows.map((row) => row.id))).toEqual(new Set([1, 2]));
    expect(t.rows.at(-1)).toMatchObject({ id: 2, side: "me", startedAt: 600, input: "잘 가세요.", output: "さようなら。", final: true });
  } finally { t.call.close(); }
});

test("separates three same-speaker windows when completion arrives after the next onset", async () => {
  const t = install();
  try {
    await t.connect();
    const ja = t.sockets[1];
    t.worklet.feed(100);
    ja.receive(translated);
    t.worklet.feed(600);
    t.worklet.feed(620, 0);
    ja.receive({ serverContent: { turnComplete: true } });
    ja.receive({ serverContent: {
      inputTranscription: { text: "잘 가세요.", languageCode: "ko" },
      outputTranscription: { text: "さようなら。" }, modelTurn: translated.serverContent.modelTurn, turnComplete: true,
    } });
    t.worklet.feed(1100);
    ja.receive({ serverContent: {
      inputTranscription: { text: "물 주세요.", languageCode: "ko" },
      outputTranscription: { text: "お水をください。" }, modelTurn: translated.serverContent.modelTurn, turnComplete: true,
    } });
    expect(t.rows.filter((row) => row.final).map(({ id, input, startedAt }) => [id, input, startedAt])).toEqual([
      [1, "안녕하세요", 100], [2, "잘 가세요.", 600], [3, "물 주세요.", 1100],
    ]);
    expect(t.queued).toBe(3);
  } finally { t.call.close(); }
});

test.each(["turnComplete", "timer"] as const)("keeps the pending packet's capture window at %s", async (drain) => {
  const t = install();
  try {
    await t.connect();
    const ja = t.sockets[1];
    t.worklet.feed(100);
    ja.receive(translated);
    ja.receive({ serverContent: { turnComplete: true } });
    t.worklet.feed(140);
    t.worklet.feed(600);
    ja.receive({ serverContent: { inputTranscription: { text: "2" }, outputTranscription: { text: "二" },
      modelTurn: translated.serverContent.modelTurn } });
    expect(t.rows.at(-1)).toMatchObject({ id: 1, startedAt: 100, final: true });
    t.worklet.feed(1100); // Another acoustic window starts while the pending packet awaits delivery.
    if (drain === "turnComplete") ja.receive({ serverContent: { turnComplete: true } });
    else t.expireIdle();
    expect(t.rows.at(-1)).toMatchObject({ id: 2, startedAt: 600, input: "2", output: "二", final: true });
    expect(t.queued).toBe(2);
  } finally { t.call.close(); }
});

test.each(["labelled punctuation", "unlabelled audio"] as const)("keeps a late prior tail out of the other speaker's window (%s)", async (tail) => {
  const t = install();
  try {
    await t.connect();
    const [ko, ja] = t.sockets;
    t.worklet.feed(100);
    ja.receive(translated);
    ja.receive({ serverContent: { turnComplete: true } });
    t.worklet.feed(140);
    t.worklet.feed(600);
    ja.receive({ serverContent: tail === "labelled punctuation" ? { inputTranscription: { text: "!", languageCode: "ko" } }
      : { outputTranscription: { text: "！" }, modelTurn: translated.serverContent.modelTurn } });
    ko.receive({ serverContent: { inputTranscription: { text: "おはよう", languageCode: "ja" },
      outputTranscription: { text: "좋은 아침" }, turnComplete: true } });
    ja.receive({ serverContent: { turnComplete: true } });
    expect(t.rows.find((row) => row.side === "them")).toMatchObject({ startedAt: 600 });
    t.call.close(); // A retired socket's ASR-only tail publishes when the call closes.
    const late = t.rows.find((row) => row.input === "!" || row.output === "！");
    expect(late).toMatchObject({ startedAt: 140 });
    expect(t.queued).toBe(1); // An unpaired punctuation tail is text only.
  } finally { t.call.close(); }
});

test.each(["alternate", "source idle", "transcript idle"] as const)("does not reuse stale PCM onset after %s", async (boundary) => {
  const t = install();
  try {
    await t.connect();
    const [ko, ja] = t.sockets;
    t.worklet.feed(100);
    ja.receive(translated);
    if (boundary === "transcript idle") t.expireIdle();
    else ja.receive({ serverContent: { turnComplete: true } });
    t.worklet.feed(140);
    if (boundary === "alternate") {
      t.worklet.feed(600);
      ko.receive({ serverContent: { inputTranscription: { text: "はい", languageCode: "ja" },
        outputTranscription: { text: "네" }, turnComplete: true } });
    }
    if (boundary === "source idle") for (let at = 160; at < 3400; at += 20) t.worklet.feed(at, 50);
    const startedAt = boundary === "alternate" ? 1200 : boundary === "source idle" ? 3400 : 600;
    t.worklet.feed(startedAt);
    ja.receive({ serverContent: { inputTranscription: { text: "잘 가세요.", languageCode: "ko" },
      outputTranscription: { text: "さようなら。" }, turnComplete: true } });
    expect(t.rows.at(-1)).toMatchObject({ startedAt, input: "잘 가세요.", final: true });
  } finally { t.call.close(); }
});

test.each(["complete", "speaking", "pause"] as const)("interruption before a new original ends only the previous response (%s)", async (boundary) => {
  const t = install();
  try {
    await t.connect();
    const ja = t.sockets[1];
    t.worklet.feed(100);
    ja.receive({ serverContent: { ...translated.serverContent, turnComplete: boundary === "complete" } });
    const start = boundary === "pause" ? 600 : 140;
    t.worklet.feed(start);
    ja.receive({ serverContent: { interrupted: true, inputTranscription: { text: "둘", languageCode: "ko" } } });
    t.worklet.feed(start + 20);
    ja.receive({ serverContent: { outputTranscription: { text: "二" }, turnComplete: true } });
    expect(t.rows.filter((r) => r.final).map((r) => [r.startedAt, r.input, r.output])).toEqual([
      [100, "안녕하세요", "こんにちは"], [start, "둘", "二"],
    ]);
  } finally { t.call.close(); }
});

test("a source-only turn consumes its onset before fallback publication", async () => {
  const t = install();
  try {
    await t.connect();
    const [ko, ja] = t.sockets;
    t.worklet.feed(100);
    ja.receive({ serverContent: { ...translated.serverContent, turnComplete: true } });
    t.worklet.feed(600);
    ja.receive({ serverContent: { inputTranscription: { text: "둘", languageCode: "ko" } } });
    t.worklet.feed(1100);
    ko.receive({ serverContent: { inputTranscription: { text: "はい", languageCode: "ja" },
      outputTranscription: { text: "네" }, turnComplete: true } });
    expect(t.rows.filter((r) => r.final).map((r) => [r.startedAt, r.input])).toEqual([
      [100, "안녕하세요"], [600, "둘"], [1100, "はい"],
    ]);
  } finally { t.call.close(); }
});

test("a synchronous clear during pending output publication cancels its PCM", async () => {
  const t = install();
  try {
    await t.connect();
    const ja = t.sockets[1];
    t.worklet.feed(100);
    ja.receive({ serverContent: { outputTranscription: { text: "一" }, modelTurn: translated.serverContent.modelTurn } });
    t.options.onTurn = () => t.call.clear();
    ja.receive({ serverContent: { inputTranscription: { text: "하나", languageCode: "ko" } } });
    expect(t.queued).toBe(0);
  } finally { t.call.close(); }
});

test("a pause alone cannot distinguish a continuation from two unmarked utterances", async () => {
  const t = install();
  try {
    await t.connect();
    const ja = t.sockets[1];
    t.worklet.feed(100);
    ja.receive(translated);
    t.worklet.feed(600);
    ja.receive({ serverContent: { outputTranscription: { text: "二" } } });
    ja.receive({ serverContent: { inputTranscription: { text: "둘", languageCode: "ko" } } });
    t.call.close();
    expect(t.rows.filter((r) => r.final).map((r) => [r.input, r.output])).toEqual([["안녕하세요둘", "こんにちは二"]]);
  } finally { t.call.close(); }
});

test.each(["interrupt", "clear", "mute", "tail", "playing"] as const)("limits echo suppression to audible playback and its tail (%s)", async (mode) => {
  const t = install();
  try {
    await t.connect();
    const [ko, ja] = t.sockets;
    t.worklet.feed(100);
    ja.receive(translated);
    for (let i = 0; i < 5; i++) ja.receive({ serverContent: { modelTurn: translated.serverContent.modelTurn } });
    expect(t.queued).toBe(6); // 1.5 seconds scheduled.
    t.context.currentTime = 0.1;
    if (mode === "clear") t.call.clear();
    else if (mode === "mute") t.call.mute();
    else if (mode !== "playing") ja.receive({ serverContent: { interrupted: true } });
    t.context.currentTime = mode === "tail" ? 0.2 : 0.7;
    t.worklet.feed(800);
    ko.receive({ serverContent: { inputTranscription: { text: "こんにちは", languageCode: "ja" },
      outputTranscription: { text: "안녕" }, turnComplete: true } });
    expect(t.rows.some((r) => r.side === "them" && r.output === "안녕")).toBe(mode !== "tail" && mode !== "playing");
  } finally { t.call.close(); }
});

test("closing while finalizing a late original prevents a new publication and timer", async () => {
  const t = install();
  try {
    await t.connect();
    t.worklet.feed(100);
    const ja = t.sockets[1];
    ja.receive({ serverContent: { ...translated.serverContent, turnComplete: true } });
    ja.receive({ serverContent: { inputTranscription: { text: " 여러분", languageCode: "ko" } } });
    t.worklet.feed(140);
    const timers = t.timers;
    const ids: number[] = [];
    t.options.onTurn = (turn) => { ids.push(turn.id); if (turn.id === 1) throw new Error("final"); };
    ja.receive(translated);
    expect(t.reasons).toEqual(["upstream"]);
    expect(ids).toEqual([1]);
    expect(t.timers).toBe(timers);
    expect(t.queued).toBe(1);
  } finally { t.call.close(); }
});

test.each([true, false])("an interruption cannot complete the original that identifies the new owner (old output: %s)", async (oldOutput) => {
  const t = install();
  try {
    await t.connect();
    t.worklet.feed(100);
    const ja = t.sockets[1];
    ja.receive({ serverContent: { ...(oldOutput ? translated.serverContent : {}), interrupted: true,
      inputTranscription: translated.serverContent.inputTranscription } });
    t.worklet.feed(120);
    ja.receive({ serverContent: { outputTranscription: { text: "こんにちは" }, turnComplete: true } });
    expect(t.queued).toBe(0);
    expect(t.rows.filter((r) => r.final).map((r) => [r.input, r.output, r.fallbackInput])).toEqual([
      ["안녕하세요", "こんにちは", undefined],
    ]);
  } finally { t.call.close(); }
});

test("a throwing source-only consumer closes without arming the next speaker's idle timer", async () => {
  const t = install();
  try {
    await t.connect();
    t.worklet.feed(100);
    t.sockets[1].receive({ serverContent: { inputTranscription: { text: "하나", languageCode: "ko" } } });
    t.worklet.feed(600);
    let atFailure = 0;
    t.options.onTurn = () => { atFailure = t.timers; throw new Error("switch"); };
    t.sockets[0].receive({ serverContent: { inputTranscription: { text: "はい", languageCode: "ja" }, outputTranscription: { text: "네" } } });
    expect(t.reasons).toEqual(["upstream"]);
    expect(t.context.state).toBe("closed");
    expect(t.timers).toBe(atFailure);
  } finally { t.call.close(); }
});

test.each([[true, false], [false, false], [true, true]] as const)(
  "returning to a source-only speaker keeps the old fallback separate (middle output: %s, output first: %s)", async (middleOutput, outputFirst) => {
  const t = install();
  try {
    await t.connect();
    const [ko, ja] = t.sockets;
    t.worklet.feed(100);
    ja.receive({ serverContent: { inputTranscription: { text: "하나", languageCode: "ko" } } });
    t.worklet.feed(600);
    ko.receive({ serverContent: { inputTranscription: { text: "はい", languageCode: "ja" },
      outputTranscription: middleOutput ? { text: "네" } : undefined, turnComplete: true } });
    t.worklet.feed(1100);
    if (outputFirst) ja.receive({ serverContent: { outputTranscription: { text: "二" } } });
    ja.receive({ serverContent: { inputTranscription: { text: "둘", languageCode: "ko" },
      outputTranscription: outputFirst ? undefined : { text: "二" }, turnComplete: true } });
    t.call.close();
    expect(t.rows.filter((r) => r.final).map((r) => [r.side, r.startedAt, r.input, r.output, r.fallbackInput])).toEqual([
      ["me", 100, "하나", "", "하나"], ["them", 600, "はい", middleOutput ? "네" : "", middleOutput ? undefined : "はい"],
      ["me", 1100, "둘", "二", undefined],
    ]);
  } finally { t.call.close(); }
});

test("a confirmed same-speaker reply does not lend its onset to the next speaker", async () => {
  const t = install();
  try {
    await t.connect();
    const [ko, ja] = t.sockets;
    t.worklet.feed(100);
    ja.receive({ serverContent: { ...translated.serverContent, turnComplete: true } });
    t.worklet.feed(600);
    ja.receive({ serverContent: { outputTranscription: { text: "二" }, turnComplete: true } });
    ja.receive({ serverContent: { inputTranscription: { text: "둘", languageCode: "ko" }, turnComplete: true } });
    t.worklet.feed(1100);
    ko.receive({ serverContent: { inputTranscription: { text: "はい", languageCode: "ja" },
      outputTranscription: { text: "네" }, turnComplete: true } });
    const latest = [...new Map(t.rows.map((r) => [r.id, r])).values()];
    expect(latest.map((r) => [r.startedAt, r.input, r.output, r.final])).toEqual([
      [100, "안녕하세요", "こんにちは", true], [600, "둘", "二", true], [1100, "はい", "네", true],
    ]);
  } finally { t.call.close(); }
});

test.each(["interrupt", "other", "clear"] as const)("does not replay abandoned pending PCM after %s", async (mode) => {
  const t = install();
  try {
    await t.connect();
    const [ko, ja] = t.sockets;
    t.worklet.feed(100);
    const modelTurn = translated.serverContent.modelTurn;
    ja.receive({ serverContent: { outputTranscription: { text: "一" }, modelTurn } });
    ko.receive({ serverContent: { outputTranscription: { text: "네" }, modelTurn } });
    if (mode === "clear") t.call.clear();
    else ja.receive({ serverContent: { interrupted: true } });
    t.worklet.feed(150);
    if (mode === "other") ko.receive({ serverContent: { inputTranscription: { text: "はい", languageCode: "ja" }, turnComplete: true } });
    else ja.receive({ serverContent: { ...translated.serverContent, turnComplete: true } });
    expect(t.queued).toBe(1);
    expect(t.rows.filter((r) => r.final).map((r) => [r.input, r.output])).toEqual([
      mode === "other" ? ["はい", "네"] : ["안녕하세요", "こんにちは"],
    ]);
  } finally { t.call.close(); }
});

test("local source idle keeps delayed numeric chunks together before the next source", async () => {
  const t = install();
  try {
    await t.connect();
    const ja = t.sockets[1];
    t.worklet.feed(100);
    ja.receive({ serverContent: { inputTranscription: { text: "15,000", languageCode: "ko" } } });
    t.expireIdle();
    t.worklet.feed(3300);
    ja.receive({ serverContent: { outputTranscription: { text: "15" } } });
    ja.receive({ serverContent: { outputTranscription: { text: ",000" }, turnComplete: true } });
    ja.receive({ serverContent: { ...translated.serverContent, turnComplete: true } });
    expect(t.rows.filter((r) => r.final).map((r) => [r.id, r.input, r.output])).toEqual([
      [1, "15,000", ""], [1, "15,000", "15,000"], [2, "안녕하세요", "こんにちは"],
    ]);
  } finally { t.call.close(); }
});

test("a malformed setup ack fails closed without arming mic capture", async () => {
  const t = install();
  await t.opened;
  t.sockets[0].accept("ko");
  t.sockets[1].accept("ja", "false");
  await Promise.resolve();
  expect(t.reasons).toEqual(["upstream"]);
  expect(t.worklet).toBeUndefined();
  expect(t.sockets.map((s) => s.sent.length)).toEqual([1, 1]);
  expect(t.stopped).toBe(1);
});

test("a stalled worklet load releases the granted microphone at the startup deadline", async () => {
  const t = install(false, true);
  await t.micGranted;
  t.expireStartup();
  expect(t.reasons).toEqual(["mic-unavailable"]);
  expect(t.stopped).toBe(1);
  expect(t.context.state).toBe("closed");
  expect(t.sockets).toEqual([]);
});

test("a socket failure releases both sessions and the mic exactly once", async () => {
  const t = install();
  await t.connect();
  t.sockets[0].onclose?.();
  t.call.close();
  expect(t.reasons).toEqual(["upstream"]);
  expect(t.sockets.map((s) => s.readyState)).toEqual([3, 3]);
  expect(t.context.state).toBe("closed");
  expect(t.stopped).toBe(1);
});

test("mic permission does not consume the connect timeout and late permission is released after stop", async () => {
  const t = install(true);
  expect(t.timers).toBe(0);
  t.call.close();
  t.releaseMic();
  await Promise.resolve();
  expect(t.stopped).toBe(1);
  expect(t.context.state).toBe("closed");
  expect(t.sockets).toHaveLength(0);
});

test("a throwing turn consumer cannot keep the mic or sockets alive after close", async () => {
  const t = install();
  await t.connect();
  t.worklet.feed();
  t.sockets[1].receive(translated);
  t.options.onTurn = () => { throw new Error("final"); };
  expect(() => t.call.close()).toThrow("final");
  expect(t.stopped).toBe(1);
  expect(t.sockets.map((s) => s.readyState)).toEqual([3, 3]);
  expect(t.worklet.port.onmessage).toBeNull();
  expect(t.context.state).toBe("closed");
});

test("an acknowledged socket gets silent keepalive while its sibling is still connecting", async () => {
  const t = install();
  try {
    await t.opened;
    t.sockets[0].accept("ko");
    for (let i = 0; i < 3; i++) { t.advance(400); await Bun.sleep(120); }
    const keepalive = t.sockets[0].sent.slice(1);
    expect(keepalive.length).toBeGreaterThan(0);
    for (const frame of keepalive) expect(atob(JSON.parse(frame).realtimeInput.audio.data)).toBe("\0".repeat(3200));
    expect(t.sockets[1].sent).toEqual([]);
  } finally { t.call.close(); }
});

test("has no capture MessagePort to queue stale chunks before both sockets are ready", async () => {
  const t = install();
  try {
    await t.opened;
    t.sockets[0].accept("ko");
    expect(t.worklet).toBeUndefined();
    t.sockets[1].accept("ja");
    await t.armed;
    expect(t.sockets.map((socket) => socket.sent.length)).toEqual([1, 1]);
    t.worklet.feed(300, 4096);
    expect(t.sockets.map((socket) => socket.sent.length)).toEqual([2, 2]);
    expect(t.sockets[0].lastAudio).toEqual(t.sockets[1].lastAudio);
    expect(atob(t.sockets[1].lastAudio.data)).toBe("\0\x10".repeat(320));
  } finally { t.call.close(); }
});

test("start is one-shot and never runs after close", async () => {
  const t = install();
  t.call.start();
  await t.opened;
  t.call.close();
  t.call.start();
  expect(t.rates).toEqual([16000]);
  const fresh = install(false, false, false);
  fresh.call.close();
  fresh.call.start();
  await Bun.sleep(20);
  expect(fresh.rates).toEqual([]);
  expect(fresh.sockets).toHaveLength(0);
});

test("a keepalive on an over-buffered socket fails the call instead of queueing", async () => {
  const t = install();
  await t.connect();
  t.sockets[0].bufferedAmount = Number.MAX_SAFE_INTEGER;
  const before = t.sockets[0].sent.length;
  t.advance(400);
  await Bun.sleep(150);
  expect(t.sockets[0].sent.length).toBe(before);
  expect(t.reasons).toEqual(["upstream"]);
  expect(t.stopped).toBe(1);
});

test("idle acknowledged sockets keep receiving silence when capture pauses", async () => {
  const t = install();
  try {
    await t.connect();
    t.worklet.feed(); // a delivered mic frame, then capture pauses
    const before = t.sockets.map((socket) => socket.sent.length);
    for (let i = 0; i < 4; i++) { t.advance(400); await Bun.sleep(120); }
    t.sockets.forEach((socket, i) => {
      const fresh = socket.sent.slice(before[i]);
      expect(fresh.length).toBeGreaterThan(1);
      for (const frame of fresh) expect(atob(JSON.parse(frame).realtimeInput.audio.data)).toBe("\0".repeat(3200));
    });
  } finally { t.call.close(); }
});

test("no keepalive reaches a socket before its quiet period after acknowledgement", async () => {
  const t = install();
  try {
    await t.connect();
    t.advance(100);
    await Bun.sleep(120);
    for (const socket of t.sockets) expect(socket.sent.slice(1)).toEqual([]);
  } finally { t.call.close(); }
});

test("keepalive never splices silence into live speech with normal worklet jitter", async () => {
  const t = install();
  try {
    await t.connect();
    t.worklet.feed(100);
    t.advance(103);
    await Bun.sleep(120);
    t.worklet.feed();
    const speech = t.sockets[1].sent.slice(-2).map((frame) => atob(JSON.parse(frame).realtimeInput.audio.data));
    for (const chunk of speech) expect(chunk).toBe("\xe8\x03".repeat(320));
  } finally { t.call.close(); }
});

test("a throwing consumer on the idle finalization timer ends the call", async () => {
  const t = install();
  try {
    await t.connect();
    t.worklet.feed();
    t.sockets[1].receive(translated);
    t.options.onTurn = () => { throw new Error("final"); };
    t.advance(5000);
    expect(t.reasons).toEqual([]);
    t.expireIdle();
    expect(t.reasons).toEqual(["upstream"]);
    expect(t.stopped).toBe(1);
  } finally { t.call.close(); }
});

test("a crashed capture processor ends the call", async () => {
  const t = install();
  await t.connect();
  (t.worklet as unknown as { onprocessorerror: () => void }).onprocessorerror();
  expect(t.reasons).toEqual(["mic-unavailable"]);
  expect(t.stopped).toBe(1);
});

test("a throwing consumer on socket failure still reports the end", async () => {
  const t = install();
  await t.connect();
  t.worklet.feed();
  t.sockets[1].receive(translated);
  t.options.onTurn = () => { throw new Error("final"); };
  expect(() => t.sockets[0].onclose?.()).toThrow("final");
  expect(t.reasons).toEqual(["upstream"]);
  expect(t.stopped).toBe(1);
});
