import { expect, test } from "bun:test";
import { FastTranslationTurns, type FastTurn } from "./translator-draft";
import { findTranslatorLanguage } from "./translator-languages";

const mine = findTranslatorLanguage("ko")!;
const theirs = findTranslatorLanguage("ja")!;
const pcm = new Int16Array([3, 4]);

function call(pair = { mine, theirs }) {
  const turns = new Map<number, FastTurn>();
  const audio: number[] = [];
  const packets: number[] = [];
  const missed: FastTurn[] = [];
  const engine = new FastTranslationTurns(pair, {
    update: (turn) => { turns.set(turn.id, turn); },
    remove: (id) => { turns.delete(id); },
    play: (samples, id) => { audio.push(id); packets.push(samples[0]); },
    cancel: () => {},
    untranslated: (turn) => { missed.push(turn); },
  }, true);
  return { engine, turns, audio, packets, missed };
}

test("a heard sentence the model never translates gets the text translation once", () => {
  // 2026-11-17 ja-mixed round 3: the Japanese order got no translated text at all.
  const { engine, turns, missed } = call();
  engine.input(mine, " この店の焼きそばを二つください。", 0);
  engine.tick(3000);
  expect(missed.map((turn) => turn.input)).toEqual([" この店の焼きそばを二つください。"]);
  engine.tick(3500);
  expect(missed).toHaveLength(1);
  engine.fill(missed[0].id, "이 가게 야키소바 두 개 주세요.", 3600);
  expect([...turns.values()]).toMatchObject([{ input: " この店の焼きそばを二つください。", output: "이 가게 야키소바 두 개 주세요.", final: true }]);
});

test("late model text replaces the text translation, and a fallback after model text is ignored", () => {
  const { engine, turns, missed } = call();
  engine.input(mine, " こんにちは", 0);
  engine.tick(3000);
  engine.fill(missed[0].id, "안녕하세요(글)", 3200);
  engine.output(mine, "안녕하세요", 4700);
  engine.tick(8000);
  expect([...turns.values()]).toMatchObject([{ output: "안녕하세요", final: true }]);

  const second = call();
  second.engine.input(mine, " ありがとう", 0);
  second.engine.tick(3000);
  second.engine.output(mine, "고마워요", 4000);
  second.engine.fill(second.missed[0].id, "감사합니다(글)", 4100);
  second.engine.tick(8000);
  expect([...second.turns.values()]).toMatchObject([{ output: "고마워요" }]);
});

test("an echo of the session's own output language asks for no text translation", () => {
  const { engine, missed } = call();
  engine.input(theirs, " こんにちは", 0);
  engine.tick(3000);
  expect(missed).toEqual([]);
});

test("a turn reopened by a whitespace-only late output never asks for a second text translation", () => {
  const { engine, missed } = call();
  engine.input(mine, " こんにちは", 0);
  engine.tick(3000);
  engine.fill(missed[0].id, "", 3200);
  engine.output(mine, " ", 4000);
  engine.tick(8000);
  expect(missed.map((turn) => turn.id)).toEqual([0]);
});

test("whitespace-only model output keeps a filled text translation", () => {
  const { engine, turns, missed } = call();
  engine.input(mine, " こんにちは", 0);
  engine.tick(3000);
  engine.fill(missed[0].id, "안녕하세요", 3200);
  engine.output(mine, " ", 4000);
  engine.tick(8000);
  expect([...turns.values()].map((turn) => turn.output.trim())).toEqual(["안녕하세요"]);
});

test("a filled turn settled twice by whitespace still takes the model's late translation", () => {
  const { engine, turns, missed } = call();
  engine.input(mine, " こんにちは", 0);
  engine.tick(3000);
  engine.fill(missed[0].id, "대체", 3000);
  engine.output(mine, " ", 3001);
  engine.tick(5800);
  engine.output(mine, "번역", 5801);
  engine.tick(9000);
  expect([...turns.values()].map((turn) => [turn.id, turn.output])).toEqual([[0, "번역"]]);
});

test("model text after a fill in the same output run replaces the fill instead of appending", () => {
  const { engine, turns, missed } = call();
  engine.input(mine, " こんにちは", 0);
  engine.tick(3000);
  engine.output(mine, " ", 4000);
  engine.fill(missed[0].id, "안녕(글)", 4010);
  engine.output(mine, "안녕하세요", 4020);
  expect([...turns.values()].map((turn) => turn.output)).toEqual(["안녕하세요"]);
});

test("a fill that arrives after clear() changes nothing", () => {
  const { engine, turns, missed } = call();
  engine.input(mine, " こんにちは", 0);
  engine.tick(3000);
  turns.clear();
  engine.clear();
  engine.fill(missed[0].id, "안녕하세요", 3200);
  expect(turns.size).toBe(0);
});

test("stop() asks for no text translation and drops a pending one", () => {
  const pending = call();
  pending.engine.input(mine, " こんにちは", 0);
  pending.engine.tick(3000);
  pending.engine.stop(3100);
  pending.turns.clear();
  pending.engine.fill(pending.missed[0].id, "안녕하세요", 3200);
  expect(pending.turns.size).toBe(0);

  const stopped = call();
  stopped.engine.input(mine, " ありがとう", 0);
  stopped.engine.stop(500);
  expect(stopped.missed).toEqual([]);
});

test("output-first text appears live, then disappears when no input claims it, without playing audio", () => {
  const { engine, turns, audio } = call();
  engine.output(theirs, "明日お会いしましょう", 0);
  engine.audio(theirs, pcm, 100);
  engine.tick(900);
  expect(turns.size).toBe(1);
  expect(audio).toEqual([]);
  engine.tick(2900);
  expect(turns.size).toBe(0);
  engine.input(theirs, "明日お会いしましょう", 3100);
  engine.tick(4000);
  expect(turns.size).toBe(0);
  expect(audio).toEqual([]);
});

test("translated text arriving seconds after its input joins that input", () => {
  const { engine, turns } = call();
  engine.input(theirs, " 안녕하세요", 0);
  engine.tick(3000);
  engine.output(theirs, "こんにちは", 4700);
  engine.tick(8000);
  expect([...turns.values()]).toMatchObject([{ input: " 안녕하세요", output: "こんにちは", final: true }]);
});

test("a tail after a translated turn shows live and is dropped when it settles", () => {
  // 2026-11-26 ko→ja log: 「안녕하세요」 became やあ, then みなさん and こんにちは without input.
  const { engine, turns } = call();
  engine.input(theirs, " 안녕하세요", 0);
  engine.output(theirs, "やあ", 300);
  engine.tick(4000);
  engine.output(theirs, "みなさん", 10_000);
  engine.tick(11_000);
  expect(turns.size).toBe(2);
  engine.tick(14_000);
  expect([...turns.values()].map((turn) => turn.output)).toEqual(["やあ"]);
});

test("an unattributed result settles as text only; a later turn cannot release its PCM", () => {
  const { engine, turns, audio } = call();
  engine.input(theirs, "2026", 0);
  engine.output(theirs, "二千二十六", 150);
  engine.audio(theirs, pcm, 200);
  engine.tick(3000);
  expect([...turns.values()]).toMatchObject([{ final: true, output: "二千二十六" }]);
  engine.input(theirs, "내일 만나요", 3100);
  engine.output(theirs, "明日会いましょう", 3200);
  expect(audio).toEqual([]);
  engine.audio(theirs, pcm, 3300);
  expect(audio).toEqual([[...turns.values()][1].id]);
});

test("a speaker switch keeps both directions and does not play the previous target's echo", () => {
  const { engine, turns, audio } = call();
  for (const target of [mine, theirs]) engine.input(target, "새벽에 만나요.", 100);
  engine.output(mine, "새벽에 만나요.", 500);
  engine.audio(mine, pcm, 520);
  engine.output(theirs, "夜明けに会いましょう。", 600);
  engine.audio(theirs, pcm, 660);
  expect(audio).toEqual([[...turns.values()][0].id]);

  for (const target of [mine, theirs]) engine.input(target, "京都から出ます。", 800);
  engine.output(mine, "요.", 900); // Tail of the old same-language run.
  engine.audio(mine, pcm, 910);
  engine.audio(theirs, pcm, 950); // No longer enough evidence to attribute new packets to the old turn.
  engine.input(mine, " 早く", 2000);
  engine.output(mine, "교토에서 출발해요.", 2200);
  engine.audio(mine, pcm, 2260);
  engine.output(theirs, "京都から出ます。", 2300);
  engine.audio(theirs, pcm, 2350);
  engine.stop(2400);
  expect([...turns.values()].map(({ input, output, final }) => [input, output, final])).toEqual([
    ["새벽에 만나요.", "夜明けに会いましょう。", true],
    ["京都から出ます。 早く", "교토에서 출발해요.", true],
  ]);
  expect(audio).toEqual([...turns.keys()]);
});

test("recorded Korean to Japanese prefix and tail do not wait for the output transcript", () => {
  const { engine, packets } = call();
  // ko-ja-ko.wav: original arrival times rounded to ms; use packet numbers instead of 24 kHz PCM.
  const times = [2269, 2663, 3068, 3474, 3879, 4281, 4685, 5090, 5493, 5892, 6303, 6710, 7101,
    7506, 7940, 8398, 8863, 9240, 9630, 10030, 10424, 10781, 11119, 11509, 11910, 12324];
  for (const [index, at] of times.entries()) {
    if (index === 2) {
      engine.input(theirs, " 안", 2918);
      engine.input(theirs, "녕하세요", 2956);
      expect(packets).toEqual([0, 1]);
    }
    if (index === 14) engine.output(theirs, "駅", 7698);
    engine.tick(at);
    engine.audio(theirs, Int16Array.of(index), at);
  }
  expect(packets).toEqual(times.map((_, i) => i));
});

test("a new speaker does not inherit held audio even while the previous run keeps arriving", () => {
  const { engine, packets } = call();
  engine.input(theirs, "2026", 0); // No identifiable source in this turn.
  for (let i = 1; i <= 4; i++) engine.audio(theirs, Int16Array.of(i), 390 * i);
  engine.input(theirs, "다음 사람이에요", 1600);
  engine.audio(theirs, Int16Array.of(5), 1700); // Could still belong to the first speaker.
  expect(packets).toEqual([]);
  engine.input(theirs, " 반갑습니다", 2850);
  engine.audio(theirs, Int16Array.of(6), 3000);
  expect(packets).toEqual([6]);
});

test("voice off discards pre-roll, including packets arriving before a transcript", () => {
  const { engine, packets } = call();
  engine.audio(theirs, Int16Array.of(1), 0);
  engine.setVoice(false);
  engine.audio(theirs, Int16Array.of(2), 200);
  engine.setVoice(true);
  engine.input(theirs, "안녕하세요", 300);
  engine.audio(theirs, Int16Array.of(3), 400);
  expect(packets).toEqual([3]);
});

test("audio-first same-language input discards the entire echo run", () => {
  const { engine, packets } = call();
  engine.audio(theirs, Int16Array.of(1), 0);
  engine.input(theirs, "こんにちは", 650);
  engine.audio(theirs, Int16Array.of(2), 900);
  engine.stop(1100);
  expect(packets).toEqual([]);
});

test("a second sentence in the same source language keeps its continuous audio run", () => {
  const { engine, packets } = call();
  for (let i = 0; i <= 20; i++) {
    if (i === 1) engine.input(theirs, "안녕하세요.", 100);
    if (i === 5) engine.input(theirs, "내일 봐요.", 1650);
    if (i === 15) engine.output(theirs, "明日", 6000);
    engine.audio(theirs, Int16Array.of(i), 400 * i);
  }
  expect(packets).toEqual(Array.from({ length: 21 }, (_, i) => i));
});

test("fresh audio after a gap waits for fresh source evidence, not the last turn", () => {
  const { engine, packets } = call();
  engine.input(theirs, "안녕하세요.", 0);
  engine.output(theirs, "こんにちは", 300);
  engine.audio(theirs, Int16Array.of(1), 400);
  engine.tick(1640);
  engine.audio(theirs, Int16Array.of(2), 1650);
  engine.input(theirs, "ありがとう", 1950);
  engine.stop(2000);
  expect(packets).toEqual([1]);
});

test("Japanese and Taiwan Chinese keep the same text-only safety rule as Japanese and Chinese", () => {
  const tw = findTranslatorLanguage("zh-tw")!;
  for (const pair of [{ mine: theirs, theirs: tw }, { mine: tw, theirs }]) {
    const { engine, packets } = call(pair);
    engine.input(tw, "ありがとうございます", 100);
    engine.audio(tw, pcm, 200);
    expect(packets).toEqual([]);
  }
});
