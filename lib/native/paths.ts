import type { FileIndexEntry } from "../file-fuzzy";
import { load } from "./paths.wasm";

type Matcher = {
  begin_query(length: number): number;
  page(units: number, rows: number): number;
  ends(): number;
  rank_rows(rows: number): number;
  finish_query(): number;
  hits(): number;
};

// Each browser island/server process has one Wasm index. No result or path
// references are kept alive after the owner of a listing releases it.
type Listing = { ordered: FileIndexEntry[]; paths: string[]; directories: Uint8Array; units: number; token: symbol };
const listings = new WeakMap<FileIndexEntry[], Listing>();
let resident: symbol | undefined;

/** Preserve JS locale collation within each depth, including equal names. */
export function orderPaths(entries: FileIndexEntry[]) {
  const levels: FileIndexEntry[][] = [];
  let units = 0;
  for (const entry of entries) {
    const path = entry.path;
    let depth = 0;
    for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) depth++;
    (levels[depth] ??= []).push(entry);
    units += path.length;
  }
  const ordered: FileIndexEntry[] = [];
  const paths: string[] = [];
  const directories = new Uint8Array(entries.length);
  for (const level of levels) {
    if (!level) continue;
    level.sort((a, b) => a.path.localeCompare(b.path));
    for (const row of level) {
      directories[ordered.length] = Number(row.isDir);
      ordered.push(row);
      paths.push(row.path);
    }
  }
  const list = { ordered, paths, directories, units, token: Symbol() };
  listings.set(ordered, list);
  return list;
}

// The public API also accepts hand-built mutable arrays. Validate before
// reusing any order or Wasm page; the array identity alone isn't a version.
function unchanged(list: Listing, entries: FileIndexEntry[]) {
  if (list.paths.length !== entries.length) return false;
  for (let i = 0; i < entries.length; i++) {
    if (list.paths[i] !== entries[i].path || list.directories[i] !== Number(entries[i].isDir)) return false;
  }
  return true;
}

function put(units: Uint16Array, offset: number, text: string) {
  for (let i = 0; i < text.length; i++) units[offset++] = text.charCodeAt(i);
  return offset;
}

function scan(vm: Matcher & { memory: WebAssembly.Memory }, list: Listing) {
  if (resident === list.token) {
    if (!vm.rank_rows(list.paths.length)) throw new Error("Invalid resident file index");
    return;
  }
  resident = undefined;
  const rows = Math.min(list.paths.length, 262_144);
  // The Git list can exceed Wasm's entire address budget. Stream oversized
  // listings in pages; all pages enter the same stable rank buckets.
  let capacity = Math.min(list.units + 1024, 12 << 20);
  for (let start = 0; start < list.paths.length;) {
    const offset = vm.page(capacity, rows);
    const text = new Uint16Array(vm.memory.buffer, offset, capacity);
    const ends = new Uint32Array(vm.memory.buffer, vm.ends(), rows);
    let used = 0;
    let count = 0;
    while (count < rows && start + count < list.paths.length) {
      const i = start + count;
      const folded = list.paths[i].toLowerCase();
      if (used + folded.length > capacity) {
        capacity = Math.max(capacity, folded.length);
        break;
      }
      used = put(text, used, folded);
      ends[count++] = used | (list.directories[i] << 31);
    }
    if (!count) continue;
    if (!vm.rank_rows(count)) throw new Error("Invalid file index page");
    if (count === list.paths.length) resident = list.token;
    start += count;
  }
}

export function rankPaths(entries: FileIndexEntry[], query: string, limit: number): FileIndexEntry[] {
  if (!entries.length || !limit) return [];
  // An arbitrarily long pasted token must not allocate a Wasm search table
  // when it cannot possibly match a path in this listing.
  if (query.length > 4096 && !entries.some(e => e.path.toLowerCase().length >= query.length)) return [];
  const known = listings.get(entries);
  const list = known && unchanged(known, entries) ? known : orderPaths(entries);
  const vm = load<Matcher>();
  if (!vm) throw new Error("CUELO file search requires WebAssembly");
  const queryAddress = vm.begin_query(query.length);
  put(new Uint16Array(vm.memory.buffer, queryAddress, query.length), 0, query);
  scan(vm, list);
  const count = vm.finish_query();
  const hits = new Uint32Array(vm.memory.buffer, vm.hits(), count);
  return Array.from(hits.subarray(0, limit), i => list.ordered[i]);
}
