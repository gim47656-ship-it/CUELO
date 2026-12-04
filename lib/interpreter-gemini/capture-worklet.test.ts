import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Loads the real public/interpreter-draft/capture.js the Gemini speaker switch depends on.
function loadProcessor() {
  type Port = { onmessage?: (event: { data: unknown }) => void; posted: unknown[]; postMessage(data: unknown): void };
  let Processor: (new (options: { processorOptions: { chunkSamples: number } }) => { port: Port; process(inputs: Float32Array[][]): boolean }) | undefined;
  class AudioWorkletProcessor {
    port: Port = { posted: [], postMessage(data) { this.posted.push(data); } };
  }
  const source = readFileSync(join(import.meta.dir, "../../public/interpreter-draft/capture.js"), "utf8");
  new Function("AudioWorkletProcessor", "registerProcessor", source)(AudioWorkletProcessor, (_name: string, ctor: typeof Processor) => { Processor = ctor; });
  return new Processor!({ processorOptions: { chunkSamples: 256 } });
}

test("an epoch reset drops the partial old-speaker chunk and acks the epoch", () => {
  const processor = loadProcessor();
  processor.process([[new Float32Array(128).fill(0.5)]]); // half a chunk of the previous speaker
  processor.port.onmessage?.({ data: { epoch: 3 } });
  expect(processor.port.posted).toEqual([3]);
  processor.process([[new Float32Array(128).fill(-0.5)]]);
  processor.process([[new Float32Array(128).fill(-0.5)]]);
  const chunk = new Int16Array(processor.port.posted[1] as ArrayBuffer);
  expect(chunk).toHaveLength(256);
  expect(chunk.every((sample) => sample < 0)).toBe(true); // only fresh post-switch audio
});
