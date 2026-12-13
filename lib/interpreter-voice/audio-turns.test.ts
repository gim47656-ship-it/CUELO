import { expect, test } from "bun:test";
import { AudioTurns, overlapDetected, SPEAKER_BUFFER_MS, type AudioTurn } from "./audio-turns";
import { confidentSide, languageSide, singleVoiceSide, speakerBoundary } from "./speakers";
import { shouldChunkMonologue } from "./chunks";
import { TRANSLATOR_LANGUAGES } from "../translator-languages";
const voiced = () => new Int16Array(2400).fill(8000);
const quiet = () => new Int16Array(2400);
function capture(holdMs = 0) {
  const committed: AudioTurn[] = [], sent: { id: number; samples: number }[] = [];
  const turns = new AudioTurns({ open: () => {}, append: (audio, turn) => sent.push({ id: turn.id, samples: audio.length }), commit: (turn) => committed.push({ ...turn }) });
  turns.holdMs = holdMs;
  return { turns, committed, sent };
}
test("700 ms silence commits once, flushes rolling audio and never commits idle silence", () => {
  const { turns, committed, sent } = capture(SPEAKER_BUFFER_MS);
  for (let i = 0; i < 10; i++) turns.push(voiced(), "me");
  expect(sent).toHaveLength(0);
  for (let i = 0; i < 7; i++) turns.push(quiet());
  expect(committed).toEqual([{ id: 0, startMs: 0, endMs: 1000, side: "me" }]);
  expect(sent.reduce((n, x) => n + x.samples, 0)).toBe(17 * 2400);
  for (let i = 0; i < 10; i++) turns.push(quiet());
  turns.finish();
  expect(committed).toHaveLength(1);
});
test("an anonymous change splits buffered speech once without assigning either language", () => {
  const { turns, committed, sent } = capture(SPEAKER_BUFFER_MS);
  for (let i = 0; i < 25; i++) turns.push(voiced());
  turns.separate(800); // already sent
  turns.separate(1650);
  turns.separate(1650);
  turns.finish();
  expect(committed.map(t => [t.startMs, t.endMs, t.side])).toEqual([[0, 1650, undefined], [1650, 2500, undefined]]);
  expect(sent.reduce((n, x) => n + x.samples, 0)).toBe(60000);
});

test("a mixed interval reaches both turns with distinct harmonics and no missing samples", () => {
  const audio = [new Int16Array(60000), new Int16Array(60000)], lengths = [0, 0];
  const turns = new AudioTurns({
    open() {}, commit() {},
    append(chunk, turn) {
      audio[turn.id].set(chunk, lengths[turn.id]);
      lengths[turn.id] += chunk.length;
    },
  });
  turns.holdMs = SPEAKER_BUFFER_MS;
  const voice = (hz: number, i: number) => {
    const phase = 2 * Math.PI * hz * i / 24000;
    return Math.round(6500 * Math.sin(phase) + 3200 * Math.sin(2 * phase) + 1200 * Math.sin(3 * phase));
  };
  const mix = Int16Array.from({ length: 60000 }, (_, i) =>
    (i < 43200 ? voice(110, i) : 0) + (i >= 36000 ? voice(183, i) : 0));
  for (let i = 0; i < mix.length; i += 2400) turns.push(mix.slice(i, i + 2400));
  turns.separate(1650, 300);
  turns.separate(1650, 300);
  turns.finish();
  expect(lengths).toEqual([45360, 26160]);
  const offset = mix.length - lengths[1];
  const restored = mix.map((_, i) => audio[0][i] + (audio[1][i - offset] ?? 0));
  expect(restored.every((v, i) => v === mix[i])).toBe(true);
  for (const side of [0, 1]) {
    let own = 0, other = 0;
    for (let i = 36000; i < 43200; i++) {
      const sample = audio[side][i - (side ? offset : 0)];
      own += sample * voice(side ? 183 : 110, i);
      other += sample * voice(side ? 110 : 183, i);
    }
    expect(own).toBeGreaterThan(3 * Math.abs(other));
  }
});

test("equal fundamentals with different harmonics retain the matching voice in both turns", () => {
  const tracks: number[][] = [[], []];
  const turns = new AudioTurns({
    open() {}, commit() {}, append(chunk, turn) { tracks[turn.id].push(...chunk); },
  });
  turns.holdMs = SPEAKER_BUFFER_MS;
  const wave = (i: number, harmonic: number) => {
    const phase = 2 * Math.PI * 135 * i / 24000;
    return Math.round(2000 * Math.sin(phase) + 6500 * Math.sin(harmonic * phase));
  };
  const raw = Int16Array.from({ length: 60000 }, (_, i) =>
    (i < 43200 ? wave(i, 3) : 0) + (i >= 36000 ? wave(i, 7) : 0));
  for (let i = 0; i < raw.length; i += 2400) turns.push(raw.slice(i, i + 2400));
  turns.separate(1650, 300);
  turns.finish();
  const offset = raw.length - tracks[1].length;
  expect(offset).toBeLessThanOrEqual(36000);
  expect(tracks[0].length).toBeGreaterThanOrEqual(43200);
  expect(raw.every((v, i) => (tracks[0][i] ?? 0) + (tracks[1][i - offset] ?? 0) === v)).toBe(true);
  for (const side of [0, 1]) {
    let own = 0, other = 0;
    for (let i = 36000; i < 43200; i++) {
      const sample = tracks[side][i - (side ? offset : 0)];
      own += sample * wave(i, side ? 7 : 3);
      other += sample * wave(i, side ? 3 : 7);
    }
    expect(own).toBeGreaterThan(2 * Math.abs(other));
  }
});

test("close pitches with matching timbre need a directional handoff", () => {
  for (const incomingHz of [150, 155]) {
    const tracks: number[][] = [[], []];
    const turns = new AudioTurns({
      open() {}, commit() {}, append(chunk, turn) { tracks[turn.id].push(...chunk); },
    });
    turns.holdMs = SPEAKER_BUFFER_MS;
    const wave = (i: number, hz: number) => {
      const p = 2 * Math.PI * hz * i / 24000;
      return 4000 * Math.sin(p) + 2100 * Math.sin(2 * p) + 1100 * Math.sin(3 * p);
    };
    const mix = Int16Array.from({ length: 60000 }, (_, i) => {
      const t = Math.min(1, Math.max(0, (i - 36000) / 7200));
      return Math.round((1 - t) * wave(i, 150) + t * wave(i, incomingHz));
    });
    for (let i = 0; i < mix.length; i += 2400) turns.push(mix.slice(i, i + 2400));
    turns.separate(1650, 300);
    turns.finish();
    if (incomingHz === 150) {
      expect(tracks.map(track => track.length)).toEqual([39600, 20400]);
      continue;
    }
    const offset = mix.length - tracks[1].length;
    expect(offset).toBeLessThanOrEqual(36000);
    expect(tracks[0].length).toBeGreaterThanOrEqual(43200);
    expect(mix.every((v, i) => (tracks[0][i] ?? 0) + (tracks[1][i - offset] ?? 0) === v)).toBe(true);
    for (const side of [0, 1]) {
      let error = 0, mixedError = 0;
      for (let i = 36000; i < 43200; i++) {
        const t = (i - 36000) / 7200;
        const target = side ? t * wave(i, incomingHz) : (1 - t) * wave(i, 150);
        error += (tracks[side][i - side * offset] - target) ** 2;
        mixedError += (mix[i] - target) ** 2;
      }
      expect(error).toBeLessThan(mixedError / 2);
    }
  }
});

test("a clipped margin cannot supply a timbre reference from inside the mixture", () => {
  const { turns, committed } = capture(SPEAKER_BUFFER_MS);
  const raw = Int16Array.from({ length: 69600 }, (_, i) => {
    const phase = 2 * Math.PI * 187.5 * i / 24000;
    return Math.round(3000 * Math.sin(phase) + (i >= 36000 && i < 43200 ? 11000 * Math.sin(5 * phase) : 0));
  });
  for (let i = 0; i < raw.length; i += 2400) turns.push(raw.slice(i, i + 2400));
  turns.separate(1650, 300);
  turns.finish();
  expect(committed.map(t => [t.startMs, t.endMs])).toEqual([[0, 1650], [1650, 2900]]);
});

test("identical or unavailable references keep a single midpoint cut", () => {
  const { turns, committed, sent } = capture(SPEAKER_BUFFER_MS);
  for (let i = 0; i < 25; i++) turns.push(voiced());
  turns.separate(1650, 300);
  turns.finish();
  expect(committed.map(t => [t.startMs, t.endMs])).toEqual([[0, 1650], [1650, 2500]]);
  expect(sent.reduce((n, x) => n + x.samples, 0)).toBe(60000);
});

test("a late analysis protects its boundary only while in flight and within the cap", () => {
  for (const packets of [2, 5, 7, 8]) {
    const { turns, committed } = capture(SPEAKER_BUFFER_MS);
    for (let i = 0; i < 25; i++) turns.push(voiced());
    const end = turns.now;
    for (let i = 0; i < packets; i++) {
      turns.holdMs = turns.adaptiveHold(2400, end);
      turns.push(voiced());
    }
    expect(turns.pendingSamples).toBe((packets > 7 ? 15 : 13 + packets) * 2400);
    turns.separate(end - 1300);
    turns.holdMs = turns.adaptiveHold(2400);
    turns.push(voiced());
    turns.finish();
    expect(committed.map(t => t.startMs)).toEqual(packets > 7 ? [0] : [0, 1200]);
  }
});

test("a delayed source estimate can finish before the adaptive deadline", async () => {
  const job = Promise.withResolvers<Int16Array | undefined>();
  const committed: AudioTurn[] = [];
  const turns = new AudioTurns({ open() {}, append() {}, commit(t) { committed.push(t); }, separateSources: () => job.promise });
  turns.holdMs = SPEAKER_BUFFER_MS;
  for (let i = 0; i < 25; i++) turns.push(voiced());
  turns.separate(1650, 300);
  for (let i = 0; i < 7; i++) {
    turns.holdMs = turns.adaptiveHold(2400);
    turns.push(voiced());
  }
  job.resolve(new Int16Array(11520).fill(3000));
  await job.promise;
  turns.finish();
  expect(committed.map(t => [t.startMs, t.endMs])).toEqual([[0, 1890], [1410, 3200]]);
});

test("asynchronous separation preserves later frames and ignores stale estimates", async () => {
  for (const mode of ["ready", "late", "clear", "offline", "uncertain", "failed"]) {
    const job = Promise.withResolvers<Int16Array | undefined>();
    const audio: number[][] = [[], []];
    const committed: AudioTurn[] = [];
    const turns = new AudioTurns({
      open() {}, commit(turn) { committed.push(turn); },
      append(samples, turn) { audio[turn.id].push(...samples); },
      separateSources() { return job.promise; },
    });
    turns.holdMs = SPEAKER_BUFFER_MS;
    for (let i = 0; i < 25; i++) turns.push(voiced());
    turns.separate(1650, 300);
    expect(committed).toHaveLength(0);
    if (mode === "clear") turns.discard();
    if (mode === "offline") turns.settleHandoff();
    const extra = mode === "late" ? 5 : 2;
    for (let i = 0; i < extra; i++) turns.push(voiced().fill(9000 + i));
    if (mode === "failed") job.reject(new Error("inference failed"));
    else job.resolve(mode === "uncertain" ? undefined : new Int16Array(11520).fill(3000));
    await Promise.resolve();
    turns.finish();
    if (mode === "clear") {
      expect(committed.map(t => t.id)).toEqual([1]);
      expect(audio[1].length).toBe(4800);
    } else {
      const split = mode === "ready";
      expect(audio[0].length).toBe(split ? 45360 : 39600);
      const offset = split ? 33840 : 39600;
      expect(audio[1].length).toBe(60000 + extra * 2400 - offset);
      expect(audio[1].every((v, i) => i + offset < 60000
        ? v + (audio[0][i + offset] ?? 0) === 8000
        : v === 9000 + Math.floor((i + offset - 60000) / 2400))).toBe(true);
    }
  }
});

test("a slow separator preserves two consecutive confirmed handoffs", () => {
  const starts: number[] = [];
  const turns = new AudioTurns({
    open() {}, append() {}, commit(turn) { starts.push(turn.startMs); },
    separateSources: () => new Promise<Int16Array>(() => {}),
  });
  turns.holdMs = SPEAKER_BUFFER_MS;
  for (let i = 0; i < 25; i++) turns.push(voiced());
  turns.separate(1470, 100);
  for (let i = 0; i < 3; i++) turns.push(voiced());
  turns.separate(2150, 100);
  turns.finish();
  expect(starts).toEqual([0, 1470, 2150]);
});

test("a correction to the previous short turn cannot label an anonymous split", () => {
  const { turns, committed } = capture(SPEAKER_BUFFER_MS);
  turns.push(voiced());
  turns.finish();
  turns.correct(0, "them");
  for (let i = 0; i < 25; i++) turns.push(voiced());
  turns.separate(1400);
  turns.finish();
  expect(committed.slice(1).map(t => t.side)).toEqual([undefined, undefined]);
});

test("buffered speaker boundary rewinds detection lag without losing or duplicating samples", () => {
  const { turns, committed, sent } = capture(SPEAKER_BUFFER_MS);
  for (let i = 0; i < 30; i++) turns.push(voiced(), "me");
  turns.identify("them", 2500);
  expect(committed[0]).toEqual({ id: 0, startMs: 0, endMs: 2500, side: "me" });
  for (let i = 0; i < 20; i++) turns.push(voiced());
  turns.finish();
  expect(committed.map((item) => [item.side, item.startMs, item.endMs])).toEqual([["me", 0, 2500], ["them", 2500, 5000]]);
  expect(sent.filter((item) => item.id === 0).reduce((n, x) => n + x.samples, 0)).toBe(60000);
  expect(sent.reduce((n, x) => n + x.samples, 0)).toBe(120000);
});
test("a boundary already sent cuts at detection, never retroactively", () => {
  const { turns, committed } = capture();
  for (let i = 0; i < 30; i++) turns.push(voiced(), "me");
  turns.identify("them", 2500);
  expect(committed).toHaveLength(1);
  expect(committed[0].endMs).toBe(3000);
  turns.push(voiced()); turns.finish();
  expect(committed[1].side).toBe("them");
});
test("short and low-confidence voice matches never switch speakers; clear margins do", () => {
  expect(confidentSide([{ side: "them", score: 0.9 }], 0.3)).toBeUndefined();
  expect(confidentSide([{ side: "them", score: 0.4 }], 1)).toBeUndefined();
  expect(confidentSide([{ side: "them", score: 0.65 }, { side: "me", score: 0.6 }], 1)).toBeUndefined();
  expect(confidentSide([{ side: "me", score: 0.2 }, { side: "them", score: 0.75 }], 1)).toBe("them");
  expect(languageSide("この店の김치찌개を二つください", TRANSLATOR_LANGUAGES[0], TRANSLATOR_LANGUAGES[3])).toBe("them");
});
test("overlap uses powerset overlap frames and minimum support, not speaker changes", () => {
  expect(overlapDetected(1, 5)).toBe(false);
  expect(overlapDetected(2, 10)).toBe(true);
  expect(overlapDetected(9, 100)).toBe(false);
  expect(overlapDetected(10, 100)).toBe(true);
  expect(overlapDetected(0, 0)).toBe(false);
});
test("new utterance's first confident voice replaces the provisional previous side without a phantom split", () => {
  const { turns, committed } = capture(SPEAKER_BUFFER_MS);
  for (let i = 0; i < 12; i++) turns.push(voiced(), "me");
  for (let i = 0; i < 7; i++) turns.push(quiet());
  for (let i = 0; i < 12; i++) turns.push(voiced());
  turns.identify("them", turns.now - 500);
  expect(committed).toHaveLength(1);
  expect(turns.current?.side).toBe("them");
  turns.finish();
  expect(committed.map((turn) => turn.side)).toEqual(["me", "them"]);
});
test("score crossover estimates the audio boundary rather than the worker arrival time", () => {
  const boundary = speakerBoundary({ endMs: 3000, matches: [{ side: "me", score: .5 }, { side: "them", score: .3 }] },
    { endMs: 3250, matches: [{ side: "me", score: .1 }, { side: "them", score: .5 }] }, "me", "them");
  expect(boundary).toBeCloseTo(2583.333, 2);
});
test("artificial monologue chunks require a minimum clause, unlike real short replies", () => {
  expect(shouldChunkMonologue("네.", 20000)).toBe(false);
  expect(shouldChunkMonologue("긴 문장".repeat(15) + ".", 7000)).toBe(false);
  expect(shouldChunkMonologue("긴 문장".repeat(15) + ".", 8000)).toBe(true);
  expect(shouldChunkMonologue("긴 문장".repeat(15), 10000)).toBe(false);
  expect(shouldChunkMonologue("긴 문장".repeat(15), 15000)).toBe(true);
});
test("one enrolled voice assigns clearly distinct voices; uncertainty is not a voice change", () => {
  expect(singleVoiceSide([{ side: "me", score: 0.2 }], 1)).toBe("them");
  expect(singleVoiceSide([{ side: "me", score: 0.4 }], 1)).toBeUndefined();
  expect(singleVoiceSide([{ side: "me", score: 0.2 }], .3)).toBeUndefined();
  expect(singleVoiceSide([{ side: "me", score: .3 }, { side: "them", score: .3 }], 1)).toBeUndefined();
});
test("R4-ANT-2: single-profile score crossing rewinds the boundary in both directions", () => {
  expect(speakerBoundary({ endMs: 3000, matches: [{ side: "me", score: .8 }] }, { endMs: 3250, matches: [{ side: "me", score: .1 }] }, "me", "them")).toBe(2625);
  expect(speakerBoundary({ endMs: 3000, matches: [{ side: "me", score: .1 }] }, { endMs: 3250, matches: [{ side: "me", score: .8 }] }, "them", "me")).toBe(2625);
});
test("discard drops buffered speech without reusing ids or committing an old turn", () => {
  const { turns, sent, committed } = capture(SPEAKER_BUFFER_MS);
  turns.push(voiced(), "me"); turns.discard();
  turns.push(voiced()); turns.finish();
  expect(sent).toEqual([{ id: 1, samples: 2400 }]);
  expect(committed).toEqual([{ id: 1, startMs: 100, endMs: 200, side: undefined }]);
});
