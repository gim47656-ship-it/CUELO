import { expect, jest, test } from "bun:test";
import { GeminiDirection, type GeminiTurn } from "./direction";
import { MissedGeminiTranslations } from "@/components/translator/gemini-missed";

const audio = { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: btoa("\0\x10\0\x20") } }] } };
const noop = () => {};
const original = (text: string, languageCode = "ko-KR") => ({ inputTranscription: { text, languageCode } });

test("plays before ASR, skips silence, and keeps the transcript if voice is off", () => {
  const rows: GeminiTurn[] = [];
  const played: number[][] = [];
  const direction = new GeminiDirection("ko", () => 1, (turn) => rows.push(turn), (pcm) => played.push([...pcm]), noop);
  direction.receive(audio, true, 50); // This socket has not heard speech.
  expect(played).toEqual([]);
  direction.sentAudio(100, false); // A quiet clip still plays on provider evidence, before ASR.
  direction.receive({ modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: btoa("\0\0") } }] } }, true, 100);
  expect(played).toEqual([]);
  direction.receive(audio, true, 100);
  expect(played).toEqual([[4096, 8192]]);
  direction.receive({ modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: btoa("\x7f\0\x81\xff") } }] } }, true, 120);
  expect(played.at(-1)).toEqual([127, -127]);
  direction.receive({ ...audio, outputTranscription: { text: "ください。" } }, false, 200);
  direction.receive({ inputTranscription: { text: "주세요." } }, false, 300);
  direction.finish(true);
  expect(played).toHaveLength(2);
  expect(rows.at(-1)).toEqual({ id: 1, startedAt: 100, input: "주세요.", output: "ください。", final: true });
});

test.each([true, false])("clearing discards the old result rather than rendering its tail again (speaking: %s)", (speaking) => {
  let id = 0;
  const rows: GeminiTurn[] = [];
  const played: Int16Array[] = [];
  const direction = new GeminiDirection("ko", () => ++id, (turn) => rows.push(turn), (pcm) => played.push(pcm), noop);
  direction.sentAudio(100, speaking);
  direction.clear();
  direction.receive({ ...audio, inputTranscription: { text: "오래된 말" } }, true, 200);
  expect(rows).toEqual([]);
  expect(played).toEqual([]);
  direction.sentAudio(3200, true);
  direction.receive({ ...audio, inputTranscription: { text: "새 말" } }, true, 3300);
  direction.finish(true);
  expect(rows.at(-1)).toMatchObject({ id: 1, input: "새 말", final: true });
  expect(played).toHaveLength(1);
});

test("provider text separates late output and a new quiet utterance across finalized turns", async () => {
  const misses = new MissedGeminiTranslations();
  const fallback = Promise.withResolvers<string>();
  const rows = new Map<number, { turn: GeminiTurn; output: string }>();
  let id = 0;
  const channel = new GeminiDirection("ko", () => ++id, (turn) => misses.update(String(turn.id), turn,
    (output) => { rows.set(turn.id, { turn, output }); }, () => fallback.promise), noop, noop);
  const quietRows: GeminiTurn[] = [];
  let quietId = 0;
  const quiet = new GeminiDirection("ko", () => ++quietId, (turn) => quietRows.push(turn), noop, noop);
  const delayedRows: GeminiTurn[] = [];
  let delayedId = 0;
  const delayed = new GeminiDirection("ko", () => ++delayedId, (turn) => delayedRows.push(turn), noop, noop);
  const standbyRows = new Map<number, GeminiTurn>();
  let standbyId = 0;
  const standby = new GeminiDirection("ja", () => ++standbyId, (turn) => standbyRows.set(turn.id, turn), noop, noop);
  try {
    channel.sentAudio(100, true);
    channel.receive(original("이거 하나에 얼마예요?"), false, 200);
    quiet.sentAudio(100, true);
    quiet.receive({ inputTranscription: { text: "안녕하세요." }, outputTranscription: { text: "こんにちは。" } }, false, 200);
    delayed.sentAudio(100, true);
    delayed.receive({ outputTranscription: { text: "おはよう。" } }, false, 200);
    standby.sentAudio(100, true); // First acoustic segment produced nothing on this standby socket.
    await Bun.sleep(3100);
    expect(rows.get(1)?.turn.final).toBe(true);
    expect(quietRows.at(-1)?.final).toBe(true);

    channel.sentAudio(3400, true);
    channel.receive({ outputTranscription: { text: "これは一ついくらですか？" } }, false, 3500);
    channel.receive(original("물 두 잔 주세요."), false, 3550);
    fallback.resolve("discard the old fallback");
    await fallback.promise;
    expect(rows.get(1)?.output).toBe("これは一ついくらですか？");
    expect(rows.has(2)).toBe(false);
    channel.finish(true);
    expect(rows.get(2)?.turn).toMatchObject({ id: 2, input: "물 두 잔 주세요.", fallbackInput: "물 두 잔 주세요.", output: "", startedAt: 3400, final: true });

    quiet.sentAudio(3400, false);
    quiet.receive(original("잘 가세요."), false, 3500);
    quiet.finish(true);
    expect(quietRows.at(-1)).toEqual({ id: 2, input: "잘 가세요.", fallbackInput: "잘 가세요.", output: "", startedAt: 3400, final: true });
    expect(quietRows.findLast((row) => row.id === 1)?.output).toBe("こんにちは。");

    delayed.receive({ inputTranscription: { text: "좋은 아침." } }, false, 3500);
    standby.sentAudio(3400, true);
    standby.receive({ outputTranscription: { text: "물 주세요." } }, false, 3450);
    expect([...standbyRows.values()]).toEqual([{ id: 1, input: "", output: "물 주세요.", startedAt: 3400, final: false }]);
    standby.receive({ ...original("水をください。", "ja-JP"), turnComplete: true }, false, 3500);
    expect([...standbyRows.values()]).toEqual([{ id: 1, input: "水をください。", output: "물 주세요.", startedAt: 3400, final: true }]);
    delayed.finish(true);
    expect(delayedRows.at(-1)).toEqual({ id: 1, input: "좋은 아침.", output: "おはよう。", startedAt: 100, final: true });
  } finally {
    channel.finish(false);
    quiet.finish(false);
    delayed.finish(false);
    standby.finish(false);
  }
});

test("new audio and provider completion keep an output-first second turn apart", () => {
  const rows = new Map<number, GeminiTurn>();
  let id = 0;
  const direction = new GeminiDirection("ko", () => ++id, (turn) => rows.set(turn.id, turn), noop, noop);
  try {
    direction.sentAudio(100, true);
    direction.receive({ inputTranscription: { text: "안녕." }, outputTranscription: { text: "こんにちは。" }, turnComplete: true }, false, 200);
    direction.sentAudio(400, true); // An isolated cough, with no provider transcript.
    direction.sentAudio(4000, true);
    direction.sentAudio(4500, true); // Pause before the provider sends a delta; keep the first onset.
    direction.receive({ outputTranscription: { text: "さようなら。" } }, false, 4550);
    direction.receive({ inputTranscription: { text: "잘 가." }, turnComplete: true }, false, 4600);
    expect([...rows.values()]).toEqual([
      { id: 1, input: "안녕.", output: "こんにちは。", startedAt: 100, final: true },
      { id: 2, input: "잘 가.", output: "さようなら。", startedAt: 4000, final: true },
    ]);
  } finally { direction.finish(false); }
});

test("drops English ASR from the KO to VI original without dropping Vietnamese output", () => {
  const rows: GeminiTurn[] = [];
  const direction = new GeminiDirection("ko", () => 1, (turn) => rows.push(turn), noop, noop);
  direction.sentAudio(100, true);
  direction.receive(original("what she told me about", "en-US"), false, 150);
  expect(rows).toEqual([]);
  direction.receive({ ...original("안녕하세요"), outputTranscription: { text: "Xin chào.", languageCode: "vi" } }, false, 180);
  direction.receive(original("So, we're going to do this.", "en"), false, 190);
  direction.receive({ inputTranscription: { text: "!" } }, false, 195);
  direction.finish(true);
  expect(rows.at(-1)).toEqual({ id: 1, startedAt: 100, input: "안녕하세요!", output: "Xin chào.", final: true });
  expect(rows.every(({ input }) => !/[a-z]/i.test(input))).toBe(true);
});

test("an untranslated turn falls back only on source-tagged text, never untagged or off-pair ASR", () => {
  const rows: GeminiTurn[] = [];
  const direction = new GeminiDirection("ko", () => 1, (turn) => rows.push(turn), noop, noop);
  direction.sentAudio(100, true);
  direction.receive(original("what", "en"), false, 150);
  direction.receive({ inputTranscription: { text: "unlabelled" } }, false, 160);
  direction.finish(true);
  expect(rows).toEqual([]);
  direction.sentAudio(200, true);
  direction.receive(original("얼마예요?"), false, 210);
  direction.receive({ inputTranscription: { text: "unlabelled" } }, false, 220);
  direction.finish(true);
  expect(rows).toEqual([{ id: 1, startedAt: 200, input: "얼마예요?", fallbackInput: "얼마예요?", output: "", final: true }]);
});

test("late source ASR updates the same final fallback turn when there is no fresh audio", () => {
  const rows: GeminiTurn[] = [];
  const direction = new GeminiDirection("ko", () => 1, (turn) => rows.push(turn), noop, noop);
  direction.sentAudio(100, true);
  direction.receive({ ...original("물"), turnComplete: true }, false, 200);
  direction.receive(original(" 주세요"), false, 300);
  direction.finish(true);
  expect(rows.map(({ id, fallbackInput, final }) => [id, fallbackInput, final])).toEqual([[1, "물", true], [1, "물 주세요", true]]);
});

test("late output streams on the sealed id until completion, idle or a new utterance", () => {
  jest.useFakeTimers();
  try {
    for (const end of ["complete", "fresh-mic", "idle", "next", "stop"]) {
      const rows: GeminiTurn[] = [];
      let id = 0;
      const channel = new GeminiDirection("ja", () => ++id, (turn) => rows.push(turn), noop, noop);
      channel.sentAudio(0, true);
      channel.receive(original("15,000", "ja"), false, 1);
      jest.advanceTimersByTime(3001);
      expect(rows.at(-1)).toMatchObject({ id: 1, final: true, fallbackInput: "15,000" });
      if (end === "fresh-mic") channel.sentAudio(3005, true);
      channel.receive({ outputTranscription: { text: "15" } }, false, 3010);
      expect(rows.at(-1)).toMatchObject({ id: 1, output: "15", final: false });
      channel.receive({ outputTranscription: { text: ",000" }, turnComplete: end === "complete" || end === "fresh-mic" }, false, 3020);
      expect(rows.some((turn) => turn.final && turn.output === "15")).toBe(false);
      if (end === "idle") jest.advanceTimersByTime(3001);
      if (end === "next") {
        channel.sentAudio(3100, true);
        channel.receive({ ...original("はい", "ja"), outputTranscription: { text: "네" }, turnComplete: true }, false, 3200);
        expect(rows.at(-1)).toMatchObject({ id: 2, output: "네", final: true });
      }
      if (end === "stop") channel.finish(true);
      expect(rows.findLast((turn) => turn.id === 1)).toMatchObject({ input: "15,000", output: "15,000", final: true });
      channel.finish(false);
    }
  } finally { jest.useRealTimers(); }
});

test.each([true, false])("a late original does not absorb the next output-first reply (provider completion: %s)", (providerComplete) => {
  const rows = new Map<number, GeminiTurn>();
  let id = 0;
  const channel = new GeminiDirection("ko", () => ++id, (turn) => rows.set(turn.id, turn), noop, noop);
  try {
    channel.sentAudio(0, true);
    channel.receive({ outputTranscription: { text: "こんにちは" }, turnComplete: providerComplete }, false, 10);
    if (!providerComplete) channel.seal();
    channel.receive(original("안녕"), false, 100);
    channel.sentAudio(400, true, true);
    channel.receive({ outputTranscription: { text: "ありがとう" } }, false, 410);
    channel.receive({ ...original("고마워"), turnComplete: true }, false, 430);
    expect([...rows.values()].map(({ input, output, final }) => [input, output, final])).toEqual([
      ["안녕", "こんにちは", true], ["고마워", "ありがとう", true],
    ]);
  } finally { channel.finish(false); }
});

test("speech preceding a standalone interruption belongs to the next original", () => {
  let id = 0;
  const rows = new Map<number, GeminiTurn>();
  const channel = new GeminiDirection("ko", () => ++id, turn => rows.set(turn.id, turn), noop, noop);
  try {
    channel.sentAudio(100, true);
    channel.receive({ ...original("하나"), outputTranscription: { text: "一" } }, true, 120);
    channel.sentAudio(140, true);
    channel.receive({ interrupted: true }, true, 150);
    channel.receive({ ...original("둘"), outputTranscription: { text: "二" }, turnComplete: true }, true, 160);
    expect([...rows.values()].map(t => [t.startedAt, t.input, t.output])).toEqual([[100, "하나", "一"], [140, "둘", "二"]]);
  } finally { channel.finish(false); }
});

test("interruption retains attributed text and separates the next speaking window", () => {
  let id = 0;
  const rows = new Map<number, GeminiTurn>();
  const played: Int16Array[] = [];
  const channel = new GeminiDirection("ko", () => ++id, (turn) => rows.set(turn.id, turn), (pcm) => played.push(pcm), noop);
  try {
    channel.sentAudio(100, true);
    channel.receive({ ...original("하나"), outputTranscription: { text: "一" }, ...audio }, true, 120);
    channel.receive({ interrupted: true, ...audio }, true, 150);
    channel.receive(original("!"), true, 200);
    channel.receive({ ...original("셋"), outputTranscription: { text: "三" }, turnComplete: true, ...audio }, true, 850, 800);
    expect([...rows.values()]).toEqual([
      { id: 1, startedAt: 100, input: "하나!", output: "一", final: true },
      { id: 2, startedAt: 800, input: "셋", output: "三", final: true },
    ]);
    expect(played).toHaveLength(2);
  } finally { channel.finish(false); }
});

test.each(["quiet", "speaking", "completed"] as const)("interrupted output stays with its old row before a new original (%s)", (mode) => {
  let id = 0;
  const rows = new Map<number, GeminiTurn>();
  const played: Int16Array[] = [];
  const channel = new GeminiDirection("ko", () => ++id, (turn) => rows.set(turn.id, turn), (pcm) => played.push(pcm), noop);
  try {
    channel.sentAudio(100, true);
    channel.receive({ ...original("합계 12"), outputTranscription: { text: mode === "quiet" ? "合計は12" : "合計は1" },
      turnComplete: mode !== "speaking" }, true, 120);
    channel.sentAudio(140, mode !== "quiet");
    channel.receive({ ...original("둘"), interrupted: true, ...audio,
      outputTranscription: mode === "quiet" ? undefined : { text: "2" } }, true, 150);
    channel.sentAudio(160, true);
    channel.receive({ outputTranscription: { text: "二" }, turnComplete: true }, true, 180);
    expect([...rows.values()]).toEqual([
      { id: 1, startedAt: 100, input: "합계 12", output: "合計は12", final: true },
      { id: 2, startedAt: 140, input: "둘", output: "二", final: true },
    ]);
    expect(played).toHaveLength(0);
  } finally { channel.finish(false); }
});

test.each(["no PCM", "idle"] as const)("late numeric continuation stays on the same row (%s)", (mode) => {
  jest.useFakeTimers();
  const rows: GeminiTurn[] = [];
  let id = 0;
  const channel = new GeminiDirection("ko", () => ++id, (turn) => rows.push(turn), noop, noop);
  try {
    channel.sentAudio(100, true);
    channel.receive({ ...original("합계 12"), turnComplete: mode === "no PCM" }, false, 120);
    if (mode === "idle") {
      jest.advanceTimersByTime(3001);
      channel.sentAudio(3200, false);
    }
    channel.receive({ outputTranscription: { text: "合計は1" } }, false, 3250);
    channel.receive({ interrupted: true, outputTranscription: { text: "2" },
      ...(mode === "no PCM" ? original("개") : {}) }, false, 3300);
    expect(rows.filter((r) => r.final && r.output).map((r) => [r.id, r.input, r.output])).toEqual([
      [1, mode === "no PCM" ? "합계 12개" : "합계 12", "合計は12"],
    ]);
  } finally { channel.finish(false); jest.useRealTimers(); }
});
