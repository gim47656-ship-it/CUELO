import { disable, load } from "./records.wasm";

interface Records {
  INPUT: WebAssembly.Global;
  PLAN: WebAssembly.Global;
  ingest(bytes: number): number;
}

const INPUT_BYTES = 4 << 20;

/** Copy the plan before iterating: the index can suspend at any record. Word
 * zero is the byte cursor; each subsequent row is [start, end, rawStart,
 * rawEnd, textChars]. An absent rawStart means parse the original line. */
export function ingestPlan(bytes: Buffer): Uint32Array | null {
  // Don't compile a module for one small append. Larger than the scratch
  // region means a record spanned more than one entire file read.
  if (bytes.length < 1024 || bytes.length > INPUT_BYTES) return null;
  const w = load<Records>();
  if (!w) return null;
  try {
    const input = new Uint8Array(w.memory.buffer, w.INPUT.value, bytes.length);
    input.set(bytes);
    const words = w.ingest(bytes.length);
    input.fill(0);
    return words < 0 ? null : new Uint32Array(w.memory.buffer, w.PLAN.value, words).slice();
  } catch {
    disable();
    return null;
  }
}
