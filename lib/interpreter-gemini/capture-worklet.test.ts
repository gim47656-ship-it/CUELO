import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

function loadProcessor(cancelPlayback = true, chunkSamples = 256) {
  type Port = { onmessage?: (event: { data: unknown }) => void; posted: unknown[]; postMessage(data: unknown): void };
  let Processor: (new (options: { processorOptions: { chunkSamples: number; cancelPlayback: boolean } }) => { port: Port; process(inputs: Float32Array[][]): boolean }) | undefined;
  class AudioWorkletProcessor {
    port: Port = { posted: [], postMessage(data) { this.posted.push(data); } };
  }
  const source = readFileSync(join(import.meta.dir, "../../public/interpreter-draft/capture.js"), "utf8");
  new Function("AudioWorkletProcessor", "registerProcessor", "sampleRate", source)(AudioWorkletProcessor,
    (_name: string, ctor: typeof Processor) => { Processor = ctor; }, 16000);
  return new Processor!({ processorOptions: { chunkSamples, cancelPlayback } });
}

const frame = (amplitude: number) => new Float32Array(128).fill(amplitude);

test.each([1280, 1284])("subtracts feedback delayed by %i samples and preserves overlapping speech", (delay) => {
  const processor = loadProcessor(true, 128);
  const ref = new Float32Array(12_800);
  const talk = new Float32Array(128);
  const mic = new Float32Array(128);
  let seed = 404;
  const noise = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed / 0x80000000;
  };
  for (let i = 0; i < ref.length; i++) ref[i] = 0.4 * noise();
  let echoEnergy = 0, residualEnergy = 0, speakerEnergy = 0;
  for (let at = 0; at < ref.length; at += 128) {
    const talking = at >= 6400;
    for (let i = 0; i < mic.length; i++) {
      const echo = 0.65 * (ref[at + i - delay] ?? 0);
      talk[i] = talking ? 0.32 * noise() : 0;
      mic[i] = echo + talk[i];
      if (talking) echoEnergy += echo ** 2;
    }
    processor.process([[mic], [ref.subarray(at, at + 128)]]);
    const sent = new Int16Array(processor.port.posted.pop() as ArrayBuffer);
    expect(sent).toHaveLength(128);
    if (talking) for (let i = 0; i < sent.length; i++) {
      residualEnergy += (sent[i] / 32768 - talk[i]) ** 2;
      speakerEnergy += talk[i] ** 2;
    }
  }
  expect(10 * Math.log10(echoEnergy / residualEnergy)).toBeGreaterThan(30);
  expect(residualEnergy).toBeLessThan(speakerEnergy / 1000);
});

test("capture without cancellation still honors direct mute messages from the other engines", () => {
  const processor = loadProcessor(false);
  processor.process([[frame(0.5)], [frame(0.5)]]);
  processor.port.onmessage?.({ data: { muted: true } });
  processor.process([[frame(0.5)]]);
  expect([...new Int16Array(processor.port.posted[0] as ArrayBuffer)]).toEqual([
    ...Array(128).fill(16383), ...Array(128).fill(0),
  ]);
});
