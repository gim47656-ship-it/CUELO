import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { GeminiDirection, type GeminiTurn } from "./direction";
import { MissedGeminiTranslations } from "@/components/translator/gemini-missed";

const audio = { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: btoa("\0\x10\0\x20") } }] } };

test("plays before ASR, skips silence, and keeps the transcript if voice is off", () => {
  const rows: GeminiTurn[] = [];
  const played: number[][] = [];
  const direction = new GeminiDirection(() => 1, (turn) => rows.push(turn), (pcm) => played.push([...pcm]));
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

test("clearing discards the old result rather than rendering its tail again", () => {
  let id = 0;
  const rows: GeminiTurn[] = [];
  const played: Int16Array[] = [];
  const direction = new GeminiDirection(() => ++id, (turn) => rows.push(turn), (pcm) => played.push(pcm));
  direction.sentAudio(100, true);
  direction.clear();
  direction.receive({ ...audio, inputTranscription: { text: "오래된 말" } }, true, 200);
  expect(rows).toEqual([]);
  expect(played).toEqual([]);
  direction.sentAudio(3200, true);
  direction.receive({ ...audio, inputTranscription: { text: "새 말" } }, true, 3300);
  direction.finish(true);
  expect(rows.at(-1)).toMatchObject({ id: 2, input: "새 말", final: true });
  expect(played).toHaveLength(1);
});

test("provider text separates late output and a new quiet utterance across finalized turns", async () => {
  const misses = new MissedGeminiTranslations();
  const fallback = Promise.withResolvers<string>();
  const rows = new Map<number, { turn: GeminiTurn; output: string }>();
  let id = 0;
  const channel = new GeminiDirection(() => ++id, (turn) => misses.update(String(turn.id), turn,
    (output) => { rows.set(turn.id, { turn, output }); }, () => fallback.promise), () => {});
  const quietRows: GeminiTurn[] = [];
  let quietId = 0;
  const quiet = new GeminiDirection(() => ++quietId, (turn) => quietRows.push(turn), () => {});
  const delayedRows: GeminiTurn[] = [];
  let delayedId = 0;
  const delayed = new GeminiDirection(() => ++delayedId, (turn) => delayedRows.push(turn), () => {});
  try {
    channel.sentAudio(100, true);
    channel.receive({ inputTranscription: { text: "이거 하나에 얼마예요?" } }, false, 200);
    quiet.sentAudio(100, true);
    quiet.receive({ inputTranscription: { text: "안녕하세요." }, outputTranscription: { text: "こんにちは。" } }, false, 200);
    delayed.sentAudio(100, true);
    delayed.receive({ outputTranscription: { text: "おはよう。" } }, false, 200);
    await Bun.sleep(3100);
    expect(rows.get(1)?.turn.final).toBe(true);
    expect(quietRows.at(-1)?.final).toBe(true);

    channel.sentAudio(3400, true);
    channel.receive({ outputTranscription: { text: "これは一ついくらですか？" } }, false, 3500);
    channel.receive({ inputTranscription: { text: "물 두 잔 주세요." } }, false, 3550);
    fallback.resolve("discard the old fallback");
    await fallback.promise;
    expect(rows.get(1)?.output).toBe("これは一ついくらですか？");
    expect(rows.get(2)?.turn).toEqual({ id: 2, input: "물 두 잔 주세요.", output: "", startedAt: 3400, final: false });

    quiet.sentAudio(3400, false);
    quiet.receive({ inputTranscription: { text: "잘 가세요." } }, false, 3500);
    quiet.finish(true);
    expect(quietRows.at(-1)).toEqual({ id: 2, input: "잘 가세요.", output: "", startedAt: 3500, final: true });
    expect(quietRows.findLast((row) => row.id === 1)?.output).toBe("こんにちは。");

    delayed.receive({ inputTranscription: { text: "좋은 아침." } }, false, 3500);
    delayed.finish(true);
    expect(delayedRows.at(-1)).toEqual({ id: 1, input: "좋은 아침.", output: "おはよう。", startedAt: 100, final: true });
  } finally {
    channel.finish(false);
    quiet.finish(false);
    delayed.finish(false);
  }
});

test("new audio and provider completion keep an output-first second turn apart", () => {
  const rows = new Map<number, GeminiTurn>();
  let id = 0;
  const direction = new GeminiDirection(() => ++id, (turn) => rows.set(turn.id, turn), () => {});
  try {
    direction.sentAudio(100, true);
    direction.receive({ inputTranscription: { text: "안녕." }, outputTranscription: { text: "こんにちは。" }, turnComplete: true }, false, 200);
    direction.sentAudio(400, true); // An isolated cough, with no provider transcript.
    direction.sentAudio(4000, true);
    direction.receive({ outputTranscription: { text: "さようなら。" } }, false, 4050);
    direction.receive({ inputTranscription: { text: "잘 가." }, turnComplete: true }, false, 4100);
    expect([...rows.values()]).toEqual([
      { id: 1, input: "안녕.", output: "こんにちは。", startedAt: 100, final: true },
      { id: 2, input: "잘 가.", output: "さようなら。", startedAt: 4000, final: true },
    ]);
  } finally { direction.finish(false); }
});

test("real worklet discards a partial old chunk before acknowledging the switch", () => {
  let Capture!: new (options: { processorOptions: { chunkSamples: number } }) => {
    port: { onmessage(event: { data: { epoch: number } }): void };
    process(inputs: Float32Array[][]): boolean;
  };
  const messages: (number | number[])[] = [];
  runInNewContext(readFileSync(new URL("../../public/interpreter-draft/capture.js", import.meta.url), "utf8"), {
    AudioWorkletProcessor: class {
      port = { postMessage: (message: number | ArrayBuffer) =>
        messages.push(typeof message === "number" ? message : [...new Int16Array(message)]) };
    },
    registerProcessor: (_: string, capture: typeof Capture) => { Capture = capture; },
  });
  const worklet = new Capture({ processorOptions: { chunkSamples: 4 } });
  worklet.process([[Float32Array.of(0.5, 0.5)]]);
  expect(messages).toEqual([]);
  worklet.port.onmessage({ data: { epoch: 1 } });
  expect(messages).toEqual([1]);
  worklet.process([[Float32Array.of(-0.25, -0.25, -0.25, -0.25)]]);
  expect(messages).toEqual([1, [-8192, -8192, -8192, -8192]]);
});
