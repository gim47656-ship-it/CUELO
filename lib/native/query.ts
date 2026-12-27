import { disable, load } from "./query.wasm";

interface Query {
  TEXT: WebAssembly.Global;
  PLAN: WebAssembly.Global;
  DATES: WebAssembly.Global;
  ORDER: WebAssembly.Global;
  lookup(n: number, terms: number, width: number, chat: boolean): number;
  literal_run(length: number): number;
  postings(n: number, width: number): number;
  chat_runs(n: number, start: number, end: number): number;
  admit(n: number, limit: number, room: number, reverse: boolean): number;
  newest(n: number): number;
  branch(length: number, leaf: number, ordered: boolean): number;
  select_hits(length: number, quota: number, current: boolean, previous: number): number;
  begin_file(room: number, expired: boolean, bytes: number, recall: boolean): number;
  settle_file(recall: boolean, gap: number, matches: number, room: number, size: number, maxBytes: number, projecting: boolean): void;
  snapshot(size: number, consumed: number, expired: boolean, same: boolean): number;
  projection_limit(remaining: number, files: number, size: number, recall: boolean): number;
  read_size(remaining: number, capacity: number, position: number, length: number): number;
}

const CHARS = 1 << 20;
const PLAN_WORDS = 1 << 20;
const ROWS = 4096;
const NONE = 0xffffffff;
const UNICODE = NONE - 1;

export function literalFilter(term: string) {
  const w = term.length <= 4096 ? load<Query>() : null;
  if (!w) return null;
  const text = new Uint16Array(w.memory.buffer, w.TEXT.value, term.length);
  for (let i = 0; i < term.length; i++) text[i] = term.charCodeAt(i);
  const run = w.literal_run(term.length);
  text.fill(0);
  if (!run) return null;
  const start = run >>> 16;
  const width = run & 65535;
  // Rust emits only a bounded literal, never regex syntax. No `u` flag:
  // Unicode simple folding would also match long s for ASCII s.
  return { pattern: new RegExp(term.slice(start, start + width), "i"), exact: width === term.length };
}

/** No host callbacks while a page is live. Rows and terms are plain strings
 * extracted by the caller, never the SDK objects, DOM ranges or message JSON. */
function page(strings: readonly string[], start: number, end: number, terms: readonly string[], width: number, stride: number) {
  const w = load<Query>();
  if (!w) return null;
  const text = new Uint16Array(w.memory.buffer, w.TEXT.value, CHARS);
  const plan = new Uint32Array(w.memory.buffer, w.PLAN.value, terms.length + stride * (end - start));
  const bytes = typeof Buffer === "undefined" ? null : Buffer.from(text.buffer, text.byteOffset, text.byteLength);
  let used = 0;
  let j = 0;
  function append(value: string) {
    if (bytes) bytes.write(value, used * 2, value.length * 2, "utf16le");
    else for (let i = 0; i < value.length; i++) text[used + i] = value.charCodeAt(i);
    used += value.length;
    plan[j++] = used;
  }
  try {
    for (let i = 0; i < terms.length; i++) append(terms[i]);
    for (let i = start; i < end; i++) append(strings[i]);
    if (!w.lookup(end - start, terms.length, width, stride === 1)) throw Error("Invalid query page");
    return plan.subarray(terms.length);
  } finally {
    text.fill(0, 0, used);
  }
}

function pages(strings: readonly string[], terms: readonly string[], width: number, stride: number,
  consume: (index: number, plan: Uint32Array | null, at: number) => void) {
  const capacity = terms.length <= 8 && terms.every(t => t.length && t.length <= 4096)
    ? CHARS - terms.reduce((total, t) => total + t.length, 0) : -1;
  for (let start = 0; start < strings.length;) {
    let end = start;
    let left = capacity;
    while (end < strings.length && end - start < ROWS && strings[end].length <= left) left -= strings[end++].length;
    // Never split a single SDK message in the middle of a match or case fold.
    const plan = end === start ? null : page(strings, start, end, terms, width, stride);
    if (end === start) end++;
    for (let i = start; i < end; i++) consume(i, plan, (i - start) * stride);
    start = end;
  }
}

export interface Excerpt {
  row: number;
  at: number;
  left: number;
  right: number;
  more: boolean;
  flatten: boolean;
}

function flat(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

/** Terms are folded by the same host as the UI. For recall they are individual
 * non-whitespace words: flattening cannot create or erase a word match. */
export function excerpts(strings: readonly string[], terms: readonly string[], width: number): Excerpt[] {
  const results: Excerpt[] = [];
  pages(strings, terms, width, 4, (row, plan, offset) => {
    const at = plan ? plan[offset] : UNICODE;
    if (at === NONE) return;
    if (plan && at !== UNICODE) {
      const flags = plan[offset + 3];
      results.push({ row, at, left: plan[offset + 1], right: plan[offset + 2], more: !!(flags & 1), flatten: !!(flags & 2) });
      return;
    }
    // Host Unicode casing (including expansions), outsize messages/terms and
    // hosts with Wasm disabled retain JS UTF-16 indexOf offsets.
    const original = flat(strings[row]);
    const lower = original.toLowerCase();
    if (!terms.every(term => lower.includes(term))) return;
    const anchor = terms.reduce((best, term) => term.length > best.length ? term : best);
    const pos = lower.indexOf(anchor);
    const right = pos + width + 90;
    results.push({ row, at: pos, left: Math.max(0, pos - 50), right, more: right < original.length, flatten: original !== strings[row] });
  });
  return results;
}

/** Materialize only from the verified source, never from a folded Wasm copy. */
export function excerptText(text: string, match: Excerpt) {
  const { at, left, right, more, flatten } = match;
  const prefix = left ? "…" : "";
  const body = (flatten ? flat(text) : text).slice(left, right);
  return { snippet: prefix + body + (more ? "…" : ""), matchStart: prefix.length + at - left };
}

/** Bound transient references even while streaming a file too large to cache.
 * Signal a batch only after all offsets have left shared scratch memory. */
export function speechBatch<T extends { text: string }>(
  terms: readonly string[],
  width: number,
  accept: (row: T, match: Excerpt) => void,
) {
  const rows: T[] = [];
  const strings: string[] = [];
  let units = 0;
  function flush() {
    if (!rows.length) return;
    for (const match of excerpts(strings, terms, width)) accept(rows[match.row], match);
    rows.length = strings.length = units = 0;
  }
  return {
    flush,
    add(row: T) {
      rows.push(row);
      strings.push(row.text);
      units += row.text.length;
      if (rows.length === 256 || units >= 131072) flush();
    },
  };
}

// The same find request runs again on active-hit changes and DOM rewindowing.
// Keep the last edit and its predecessor for backspace. Validate the mutable
// array against a single snapshot, not just its length or object identity.
type Counts = { needle: string; counts: Uint32Array };
const countsByIndex = new WeakMap<readonly string[], Counts & { rows: string[]; previous?: Counts }>();

function chatCounts(index: readonly string[], needle: string) {
  const prior = countsByIndex.get(index);
  const unchanged = prior && prior.rows.length === index.length && prior.rows.every((text, i) => text === index[i]);
  if (unchanged) {
    if (prior.needle === needle) return prior.counts;
    if (prior.previous?.needle === needle) return prior.previous.counts;
  }
  const rows = unchanged ? prior.rows : index.slice();
  const counts = new Uint32Array(rows.length);
  // For short posting lists transfer only offsets. Cap enumeration so a
  // highly repetitive message (including overlapping hits) stays linear.
  const w = load<Query>();
  const plan = w && new Uint32Array(w.memory.buffer, w.PLAN.value);
  const narrow = prior && needle.includes(prior.needle);
  const candidates: string[] = [];
  const positions: number[] = [];
  const block = 1024;
  for (let base = 0; base < rows.length; base += block) {
    const n = Math.min(block, rows.length - base);
    let cursor = 0;
    for (let j = 0; j < n; j++) {
      const i = base + j;
      const text = rows[i];
      // Extending a query cannot produce hits in unchanged rows that missed it.
      if (!narrow || prior.counts[i] || prior.rows[i] !== text) {
        let at = text.indexOf(needle);
        const first = cursor;
        if (plan) {
          while (at >= 0 && cursor - first < 16) {
            plan[ROWS + cursor++] = at;
            at = text.indexOf(needle, at + 1);
          }
        }
        if (at >= 0) {
          cursor = first;
          candidates.push(text);
          positions.push(i);
        }
      }
      if (plan) plan[j] = cursor;
    }
    if (plan && w && cursor) {
      if (!w.postings(n, needle.length)) throw Error("Invalid chat postings");
      counts.set(plan.subarray(0, n), base);
    }
  }
  pages(candidates, [needle], needle.length, 1, (row, plan, offset) => {
    const i = positions[row];
    if (plan) counts[i] = plan[offset];
    else {
      const text = rows[i];
      for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) counts[i]++;
    }
  });
  countsByIndex.set(index, { rows, needle, counts, previous: unchanged ? { needle: prior.needle, counts: prior.counts } : undefined });
  return counts;
}

export function occurrenceCount(text: string, needle: string) {
  return needle ? chatCounts([text], needle)[0] : 0;
}

export function chatHits(index: readonly string[], needle: string, rendered: ReadonlyMap<number, number>, start: number, end: number) {
  const hits: { item: number; k: number }[] = [];
  if (!needle || !index.length) return hits;
  const counts = chatCounts(index, needle);
  const w = load<Query>();
  const from = Math.max(0, Math.ceil(start));
  const to = Math.min(index.length, Math.ceil(end));
  const dom = new Uint32Array(Math.max(0, to - from));
  for (let i = from; i < to; i++) dom[i - from] = Math.max(0, Math.ceil(rendered.get(i) ?? 0));
  function run(item: number, count: number) {
    for (let k = 0; k < count; k++) hits.push({ item, k });
  }
  if (!w) {
    for (let i = 0; i < index.length; i++) run(i, i >= from && i < to ? dom[i - from] : counts[i]);
    return hits;
  }
  const plan = new Uint32Array(w.memory.buffer, w.PLAN.value, ROWS * 2);
  for (let i = 0; i < counts.length; i += ROWS) {
    const n = Math.min(ROWS, counts.length - i);
    const begin = Math.max(0, Math.min(n, from - i));
    const finish = Math.max(0, Math.min(n, to - i));
    for (let j = 0; j < n; j++) plan[j * 2] = counts[i + j];
    for (let j = begin; j < finish; j++) plan[j * 2 + 1] = dom[i + j - from];
    const used = w.chat_runs(n, begin, finish);
    for (let j = 0; j < used; j += 2) run(i + plan[j], plan[j + 1]);
  }
  return hits;
}

/** Eligibility is resolved by the caller with the SDK's exact identity keys.
 * The kernel scans newest first across pages, then emits oldest first. */
export function admitRows(flags: Uint8Array, maxPerSession: number, room: number, newestFirst: boolean) {
  const w = load<Query>();
  const kept: number[] = [];
  let context = 0, duplicates = 0, offBranch = 0, capped = 0, overflow = 0;
  // slice(-0) historically retains all eligible rows.
  const limit = Math.trunc(maxPerSession) || flags.length;
  if (!w || limit < 0 || !Number.isInteger(room) || room < 0) {
    const fresh: number[] = [];
    for (let i = 0; i < flags.length; i++) {
      if (flags[i] === 1) context++;
      else if (flags[i] === 2) duplicates++;
      else if (flags[i] === 3) offBranch++;
      else fresh.push(i);
    }
    if (newestFirst) fresh.reverse();
    const local = fresh.slice(-limit);
    const rows = local.length > room ? local.slice(local.length - room) : local;
    return { rows, context, duplicates, offBranch, capped: fresh.length - local.length, overflow: local.length - rows.length };
  }
  const plan = new Uint32Array(w.memory.buffer, w.PLAN.value);
  for (let done = 0; done < flags.length; done += ROWS) {
    const n = Math.min(ROWS, flags.length - done);
    const base = newestFirst ? done : flags.length - done - n;
    plan.set(flags.subarray(base, base + n));
    const used = w.admit(n, Math.min(n, limit - kept.length - overflow), Math.min(n, room - kept.length), newestFirst);
    context += plan[ROWS];
    duplicates += plan[ROWS + 1];
    offBranch += plan[ROWS + 2];
    capped += plan[ROWS + 3];
    overflow += plan[ROWS + 4];
    for (let i = 5; i < used; i++) kept.push(base + plan[ROWS + i]);
  }
  return { rows: kept.reverse(), context, duplicates, offBranch, capped, overflow };
}

export function newestFirst<T extends { id: string; modified: string }>(files: readonly T[], recall: boolean): T[] {
  const w = files.length > 1 && files.length <= 65536 ? load<Query>() : null;
  if (w) {
    const dates = Float64Array.from(files, file => recall ? Date.parse(file.modified) || 0 : Date.parse(file.modified));
    new Float64Array(w.memory.buffer, w.DATES.value, files.length).set(dates);
    const start = w.newest(files.length);
    if (start >= 0) {
      const order = new Uint32Array(w.memory.buffer, w.ORDER.value + start * 4, files.length).slice();
      const sorted = Array.from(order, i => files[i]);
      if (recall) {
        for (let i = 0; i < sorted.length;) {
          let end = i + 1;
          while (end < sorted.length && dates[order[end]] === dates[order[i]]) end++;
          if (end > i + 1) {
            const tied = sorted.slice(i, end).sort((a, b) => a.id.localeCompare(b.id));
            for (let j = i; j < end; j++) sorted[j] = tied[j - i];
          }
          i = end;
        }
      }
      return sorted;
    }
  }
  // Preserve the host sort's non-transitive comparison for invalid UI dates.
  return [...files].sort((a, b) => recall
    ? (Date.parse(b.modified) || 0) - (Date.parse(a.modified) || 0) || a.id.localeCompare(b.id)
    : Date.parse(b.modified) - Date.parse(a.modified));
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
export function assignScopes<T extends Link>(links: T[], byId: ReadonlyMap<string, T>, path?: T[]): boolean {
  const n = links.length;
  if (!n) return true;
  if (n > PLAN_WORDS / 2) return false;
  const w = load<Query>();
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
    const visited = w.branch(n, leaf, !!path);
    if (visited < 0) return false;
    if (path) for (let i = 0; i < visited; i++) path.push(links[tree[2 * i + 1]]);
    const scopes = new Uint16Array(w.memory.buffer, w.TEXT.value, n);
    for (let i = 0; i < n; i++) {
      if (scopes[i]) links[i].scope = scopes[i] === 1 ? "current" : "hidden";
    }
    return true;
  } catch {
    disable();
    return false;
  }
}

/** Keep only the quota and one deadline batch live, even for dense files.
 * No clock callback runs while the plan is borrowed. */
export function selectHits<T extends { scope: Scope }>(matches: readonly T[], limit: number, batchSize: number, expired: () => boolean) {
  const w = load<Query>();
  const selected: T[] = [];
  const quota = Math.min(matches.length, Math.max(0, Math.ceil(limit))) || 0;
  let compactedHits = 0;
  let current = false;
  for (let start = 0; start < matches.length; start += batchSize) {
    if (expired()) return null;
    const n = Math.min(batchSize, matches.length - start);
    if (w) {
      const scopes = new Uint16Array(w.memory.buffer, w.TEXT.value, n);
      for (let i = 0; i < n; i++) {
        const { scope } = matches[start + i];
        scopes[i] = scope === "other" ? 0 : scope === "current" ? 1 : 2;
      }
      const count = w.select_hits(n, quota, current, selected.length);
      if (count < 0) throw Error("Invalid search selection");
      const plan = new Uint32Array(w.memory.buffer, w.PLAN.value, count + 3);
      compactedHits += plan[0];
      current = !!plan[1];
      selected.length = plan[2];
      for (let i = 0; i < count; i++) selected.push(matches[start + plan[3 + i]]);
    } else {
      for (let i = start; i < start + n; i++) {
        const row = matches[i];
        if (row.scope === "hidden") { compactedHits++; continue; }
        if (!current && row.scope === "current") {
          selected.length = 0;
          current = true;
        }
        if ((!current || row.scope === "current") && selected.length < quota) selected.push(row);
      }
    }
  }
  return { selected, compactedHits };
}

const gaps = [null, "time", "bytes", "results", "changed", "unreadable"] as const;
type Gap = typeof gaps[number];
type ReadStop = "time" | "bytes" | null;

export function beginFile(room: number, expired: () => boolean, bytes?: number): ReadStop | "results" {
  // Do not sample the clock after a full page, even with an injected clock.
  const late = room <= 0 ? false : expired();
  const w = load<Query>();
  const code = w ? w.begin_file(room, late, bytes ?? 0, bytes === undefined)
    : room <= 0 ? 3 : late ? 1 : bytes !== undefined && bytes <= 0 ? 2 : 0;
  return code === 1 ? "time" : code === 2 ? "bytes" : code === 3 ? "results" : null;
}

export function readSize(remaining: number, capacity: number, position: number, length: number) {
  return load<Query>()?.read_size(remaining, capacity, position, length)
    ?? (remaining > 0 ? Math.min(capacity, remaining) : position < length ? -1 : 0);
}

export function projectionLimit(remaining: number, files: number, sourceBytes?: number) {
  return load<Query>()?.projection_limit(remaining, files, sourceBytes ?? 0, sourceBytes !== undefined)
    ?? (!files ? 0 : sourceBytes === undefined ? remaining : Math.min(remaining, Math.max(16_384, sourceBytes / 8)));
}

export function snapshotStop(size: number, consumed: number, expired: boolean, same: boolean) {
  const code = load<Query>()?.snapshot(size, consumed, expired, same)
    ?? (expired ? 1 : consumed < size || !same ? 4 : 0);
  return code === 1 ? "time" : code === 4 ? "changed" : null;
}

function settlement(recall: boolean, gap: Gap, matches: number, room: number, size: number, maxBytes: number, projecting: boolean) {
  const w = load<Query>();
  if (w) {
    w.settle_file(recall, gaps.indexOf(gap), matches, room, size, maxBytes, projecting);
    const plan = new Uint32Array(w.memory.buffer, w.PLAN.value, 3);
    return { gap: gaps[plan[0]], flags: plan[1], count: plan[2] };
  }
  if (!recall) {
    const count = room < matches ? Math.max(0, Math.ceil(room)) : matches;
    return { gap: gap ?? (count < matches ? "results" as const : null), flags: 1, count };
  }
  const stop = gap === "bytes" || gap === "time";
  const flags = (gap === "bytes" ? 0 : 1) | (stop ? (size > maxBytes ? 10 : 2) : 0)
    | (!gap && (matches || projecting) ? 16 : 0);
  return { gap, flags, count: gap && gap !== "unreadable" ? matches : 0 };
}

export function publishHits(gap: ReadStop, matches: number, room: number) {
  const plan = settlement(false, gap, matches, room, 0, 0, false);
  return { count: plan.count, stop: gap ?? (plan.gap === "results" ? "results" as const : null) };
}

export function recallFile(gap: Exclude<Gap, "results">, matches: number, size: number, maxBytes: number, projecting: boolean) {
  const { flags, count } = settlement(true, gap, matches, 0, size, maxBytes, projecting);
  return { scanned: flags & 1, stop: !!(flags & 2), oversized: !!(flags & 8), verify: !!(flags & 16), withheld: count };
}
