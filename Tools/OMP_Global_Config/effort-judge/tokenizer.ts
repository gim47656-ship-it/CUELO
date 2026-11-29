// SPDX-License-Identifier: Apache-2.0
// Adapted from Mixdog v1.5.0 effort_judge/tokenizer.rs (Copyright 2026 tribgames).
// Only the layout of the SHA-pinned v7 tokenizer is supported.
interface Added { content: string; id: number; lstrip: boolean; rstrip: boolean }
interface File {
  model: { vocab: Record<string, number>; merges: [string, string][] };
  added_tokens: Added[];
  post_processor: { single: ({ Sequence: object } | { SpecialToken: { id: string } })[]; special_tokens: Record<string, { ids: number[] }> };
}

export function createTokenizer(data: Buffer) {
  const json: File = JSON.parse(data.toString('utf8'));
  const { vocab, merges } = json.model;
  const chars = new Map<string, number>();
  for (const token in vocab) if (token.length === 1 || (token.length === 2 && token.codePointAt(0)! > 0xffff)) chars.set(token, vocab[token]);
  const bytes = Array.from({ length: 256 }, (_, b) => vocab[`<0x${b.toString(16).toUpperCase().padStart(2, '0')}>`]);
  const added = json.added_tokens.sort((a, b) => b.content.length - a.content.length);
  // A v7 id fits in 18 bits, so a pair has an exact 36-bit number key.
  const base = 262144;
  const ranks = new Map<number, number>();
  const merged = new Uint32Array(merges.length);
  for (let rank = 0; rank < merges.length; rank++) {
    const [a, b] = merges[rank];
    const left = vocab[a], right = vocab[b], out = vocab[a + b];
    if (left === undefined || right === undefined || out === undefined) continue;
    const key = left * base + right;
    if (!ranks.has(key)) ranks.set(key, rank);
    merged[rank] = out;
  }
  const { single, special_tokens } = json.post_processor;
  const seq = single.findIndex(entry => 'Sequence' in entry);
  const special = (entry: typeof single[number]) => 'SpecialToken' in entry ? special_tokens[entry.SpecialToken.id].ids : [];
  const prefix = single.slice(0, seq).flatMap(special), suffix = single.slice(seq + 1).flatMap(special);
  const encoder = new TextEncoder();

  function segment(text: string, out: number[]) {
    const ids: number[] = [];
    for (const ch of text) {
      const id = chars.get(ch === ' ' ? '▁' : ch);
      if (id !== undefined) ids.push(id);
      else for (const byte of encoder.encode(ch)) ids.push(bytes[byte]);
    }
    // Heap key = rank then original position. A consumed right neighbor is
    // marked with next = -2; stale heap entries can never resurrect a pair.
    const n = ids.length, next = new Int32Array(n), prev = new Int32Array(n), heap: number[] = [];
    const offer = (i: number) => {
      const j = next[i];
      if (j < 0) return;
      const r = ranks.get(ids[i] * base + ids[j]);
      if (r === undefined) return;
      const key = r * n + i;
      let h = heap.length;
      while (h > 0 && heap[(h - 1) >> 1] > key) { heap[h] = heap[(h - 1) >> 1]; h = (h - 1) >> 1; }
      heap[h] = key;
    };
    for (let i = 0; i < n; i++) { next[i] = i + 1 < n ? i + 1 : -1; prev[i] = i - 1; offer(i); }
    while (heap.length) {
      const key = heap[0], last = heap.pop()!;
      if (heap.length) {
        let h = 0;
        for (;;) {
          let c = 2 * h + 1;
          if (c >= heap.length) break;
          if (c + 1 < heap.length && heap[c + 1] < heap[c]) c++;
          if (heap[c] >= last) break;
          heap[h] = heap[c]; h = c;
        }
        heap[h] = last;
      }
      const i = key % n, j = next[i], rank = Math.floor(key / n);
      if (j < 0 || ranks.get(ids[i] * base + ids[j]) !== rank) continue;
      ids[i] = merged[rank]; next[i] = next[j]; next[j] = -2;
      if (next[i] >= 0) prev[next[i]] = i;
      if (prev[i] >= 0) offer(prev[i]);
      offer(i);
    }
    for (let i = 0; i >= 0 && i < n; i = next[i]) out.push(ids[i]);
  }
  function encode(text: string) {
    const ids: number[] = [];
    while (text.length) {
      let first = text.length, hit: Added | undefined;
      for (const token of added) {
        const at = text.indexOf(token.content);
        if (at >= 0 && at < first) { first = at; hit = token; }
      }
      const before = text.slice(0, first);
      if (before) segment(hit?.lstrip ? before.trimEnd() : before, ids);
      if (!hit) break;
      ids.push(hit.id); text = text.slice(first + hit.content.length);
      if (hit.rstrip) text = text.trimStart();
    }
    return ids;
  }
  return { prefix, suffix, encode };
}
