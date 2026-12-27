import { disable, load } from "./records.wasm";

interface Records {
  INPUT: WebAssembly.Global;
  PLAN: WebAssembly.Global;
  ingest(bytes: number): number;
  branch(length: number, leaf: number): number;
  select_hits(length: number, quota: number): number;
}

const INPUT_BYTES = 4 << 20;
const PLAN_WORDS = 1 << 20;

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

// Plain records built by the transcript reader, never caller-owned objects.
export type Scope = "current" | "hidden" | "other";
type Link = {
  ordinal: number;
  parentId?: string | null;
  type: string;
  firstKeptEntryId?: string;
  activeLeafId?: string | null;
  scope: Scope;
};

/** Preserve JS string identity (including unpaired surrogates) and last-key
 * wins in the host map. Only numeric ordinals cross into the branch walker. */
export function assignScopes(links: Link[], byId: ReadonlyMap<string, Link>): boolean {
  const n = links.length;
  if (!n) return true;
  if (n <= 4 || n > PLAN_WORDS / 2) return false;
  const w = load<Records>();
  if (!w) return false;
  const active = links[n - 1].activeLeafId;
  const leaf = active === null ? n : (active ? byId.get(active)?.ordinal : undefined) ?? n - 1;
  try {
    const tree = new Uint32Array(w.memory.buffer, w.PLAN.value, n * 2);
    for (let i = 0; i < n; i++) {
      const { parentId, type, firstKeptEntryId } = links[i];
      tree[2 * i] = parentId ? byId.get(parentId)?.ordinal ?? n : n;
      tree[2 * i + 1] = type !== "compaction" ? 0xffffffff
        : firstKeptEntryId === undefined ? n : byId.get(firstKeptEntryId)?.ordinal ?? n;
    }
    if (!w.branch(n, leaf)) return false;
    const scopes = new Uint8Array(w.memory.buffer, w.INPUT.value, n);
    for (let i = 0; i < n; i++) {
      if (scopes[i]) links[i].scope = scopes[i] === 1 ? "current" : "hidden";
    }
    return true;
  } catch {
    disable();
    return false;
  }
}

/** One deadline batch, in transcript order. [compacted count, ...batch offsets]. */
export function selectHits(matches: readonly { scope: Scope }[], start: number, end: number, limit: number): Uint32Array | null {
  const n = end - start;
  const quota = Math.min(n, Math.max(0, Math.ceil(limit)));
  if (n <= 4 || n > INPUT_BYTES || quota >= PLAN_WORDS) return null;
  const w = load<Records>();
  if (!w) return null;
  try {
    const scopes = new Uint8Array(w.memory.buffer, w.INPUT.value, n);
    for (let i = 0; i < n; i++) {
      const { scope } = matches[start + i];
      scopes[i] = scope === "other" ? 0 : scope === "current" ? 1 : 2;
    }
    const count = w.select_hits(n, quota);
    return count < 0 ? null : new Uint32Array(w.memory.buffer, w.PLAN.value, count + 1).slice();
  } catch {
    disable();
    return null;
  }
}
