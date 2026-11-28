import assert from "node:assert/strict";
import test from "node:test";

let Processor;
globalThis.AudioWorkletProcessor = class {
  constructor() {
    this.port = { posted: [], postMessage(buffer) { this.posted.push(new Int16Array(buffer)); }, onmessage: null };
  }
};
globalThis.registerProcessor = (_name, processor) => { Processor = processor; };
await import("./capture.js");

const FRAMES = 128;
const DELAY = 48;

/** Feeds the worklet one render quantum at a time: a noise-like playback mix, its delayed echo at the mic, optional speech. */
function call({ guard }) {
  const node = new Processor({ processorOptions: { chunkSamples: FRAMES, cancelPlayback: true } });
  node.port.onmessage({ data: { guard } });
  const history = [];
  let seed = 7;
  let t = 0;
  return {
    node,
    block({ playing = true, speech = 0 } = {}) {
      const reference = new Float32Array(FRAMES);
      const mic = new Float32Array(FRAMES);
      for (let i = 0; i < FRAMES; i++, t++) {
        seed = (seed * 1103515245 + 12345) >>> 0;
        history[t] = playing ? (seed / 0xffffffff - 0.5) * 0.6 : 0;
        reference[i] = history[t];
        mic[i] = 0.5 * (history[t - DELAY] ?? 0) + speech * Math.sin(t * 2 * Math.PI * 440 / 24000);
      }
      node.process([[mic], [reference]]);
      return node.port.posted.at(-1);
    },
  };
}

const peak = (chunk) => chunk.reduce((max, sample) => Math.max(max, Math.abs(sample)), 0);

test("the guard closes the mic during playback while the subtraction has not locked", () => {
  const session = call({ guard: true });
  assert.equal(peak(session.block({ speech: 0.3 })), 0);
});

test("once the subtraction locks, speech over the playback passes and the bare echo stays closed", () => {
  const session = call({ guard: true });
  for (let i = 0; i < 40; i++) session.block();
  assert.ok(session.node.playback.gain > 0.4, "locked on the echo while the guard was closed");
  assert.equal(peak(session.block()), 0, "echo alone stays closed");
  const overlap = session.block({ speech: 0.3 });
  assert.ok(peak(overlap) > 0.25 * 0x7fff, "speech over the playback is sent");
});

test("after playback ends the hold tail stays closed even when locked", () => {
  const session = call({ guard: true });
  for (let i = 0; i < 40; i++) session.block();
  for (let i = 0; i < 3; i++) session.block({ playing: false });
  assert.equal(peak(session.block({ playing: false, speech: 0.3 })), 0, "sound in the hold tail is not sent");
});
