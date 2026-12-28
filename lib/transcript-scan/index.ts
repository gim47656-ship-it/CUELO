import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { scanWasm } from "./wasm";

const MIN_PAYLOAD = 8192;
/** Large values that search and recall never read. `marker` hints at the record, and the
 * second field counts only right after the first value, where core writes it. */
const TOOL_RESULT = { marker: '"role":"toolResult"', fields: ["content", "details"] };
const CUSTOM = { marker: '"type":"custom"', fields: ["data"] };

/** Stands in for an emptied value until the parser shows where that value was. */
const MARK = randomUUID();
const STAND_INS = new Map([[34, `"${MARK}"`], [91, `["${MARK}"]`], [123, `{"${MARK}":0}`]]);

/** Empties the stand-in at `holder[field]`; false when something else is there. */
function settle(holder: Record<string, unknown>, field: string): boolean {
  const value = holder[field];
  if (value === MARK) holder[field] = "";
  else if (Array.isArray(value) && value[0] === MARK) holder[field] = [];
  else if (value && typeof value === "object" && Object.hasOwn(value, MARK)) holder[field] = {};
  else return false;
  return true;
}

function loadScanner() {
  try {
    const compiledScanner = new WebAssembly.Module(Buffer.from(scanWasm, "base64"));
    const { memory, INPUT, skip } = new WebAssembly.Instance(compiledScanner).exports;
    if (!(memory instanceof WebAssembly.Memory && INPUT instanceof WebAssembly.Global && typeof skip === "function")) return null;
    const input = new Uint8Array(memory.buffer, INPUT.value, 65536);
    // The offset after the value at `start`, or -1. Never yield while using the
    // shared scratch page. A split token is replayed from its first byte.
    return (line: Buffer, start: number) => {
      // Content is often short, so do not copy a whole page for it.
      for (let size = 4096, fresh = 1; start < line.length; size = input.length, fresh = 0) {
        const block = line.subarray(start, start + size);
        input.set(block);
        const offset = skip(block.length, fresh);
        if (offset >= 0) return start + offset;
        if (offset === -1) break;
        start += ~offset;
      }
      return -1;
    };
  } catch {
    // WebAssembly or SIMD may be unavailable or disabled by the host.
    return null;
  }
}

let valueEnd: ReturnType<typeof loadScanner> | undefined;

/** The record with proven JSON values emptied, keeping their kind. All other fields,
 * including keys after them, still go through the same parser as ordinary records. */
function envelope(line: Buffer): unknown {
  const header = line.subarray(0, 1024);
  let kind = TOOL_RESULT;
  let marker = header.indexOf(kind.marker);
  if (marker < 0) {
    kind = CUSTOM;
    marker = header.indexOf(kind.marker);
    if (marker < 0) return;
  }
  let key = header.indexOf(`"${kind.fields[0]}":`, marker + kind.marker.length);
  // A literal key after ',' or '{' cannot start at an escaped quote. If
  // the reduced document parses, we replaced only values of such keys.
  if (key < 1 || (line[key - 1] !== 44 && line[key - 1] !== 123)) return;
  if (valueEnd === undefined) valueEnd = loadScanner();
  if (!valueEnd || !isUtf8(line)) return;
  const emptied: string[] = [];
  let reduced = "";
  let copied = 0;
  for (const field of kind.fields) {
    const start = key + field.length + 3;
    if (line.toString("latin1", key, start) !== `"${field}":`) break;
    // Only strings, arrays and objects can be large.
    const standIn = STAND_INS.get(line[start]);
    if (!standIn) break;
    const end = valueEnd(line, start);
    if (end < 0) return;
    emptied.push(field);
    reduced += line.toString("utf8", copied, start) + standIn;
    copied = end;
    if (line[end] !== 44) break;
    key = end + 1;
  }
  if (!emptied.length) return;
  const entry = JSON.parse(reduced + line.toString("utf8", copied));
  // The marker is just a hint. A duplicate type, message, role or value may win,
  // and the key may belong to another object.
  const holder = kind === CUSTOM ? entry : entry?.message;
  if (entry?.type !== (kind === CUSTOM ? "custom" : "message") || (kind === TOOL_RESULT && holder?.role !== "toolResult")) return;
  if (emptied.every((field) => settle(holder, field))) return entry;
}

function parseLarge(line: Buffer): unknown {
  if (line.length < MIN_PAYLOAD || valueEnd === null) return;
  try {
    return envelope(line);
  } catch (error) {
    // A damaged envelope still goes through the original parser. Disable
    // the accelerator if the runtime itself failed.
    if (!(error instanceof SyntaxError)) valueEnd = null;
  }
}

/** One file, split on LF bytes. Only completed lines reach the parser. */
export class SearchRecords {
  /** `onMalformed` gets each non-blank line that is not one JSON value. */
  constructor(private readonly onMalformed?: (line: string) => void) {}

  private first = true;
  private parts: Buffer[] = [];
  private decoder?: TextDecoder;
  private pending = "";

  consume(chunk: Buffer, visit: (entry: unknown) => void, expired: () => boolean): boolean {
    let start = 0;
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
      if (expired()) return false;
      visit(this.read(chunk, start, end));
      start = end + 1;

      // Decode runs of small records together. Each jump ends at an LF and
      // is too short to skip a candidate payload. LF cannot split UTF-8.
      let last = end;
      while (last + 1 < chunk.length) {
        const next = chunk.lastIndexOf(10, last + MIN_PAYLOAD);
        if (next <= last) break;
        last = next;
      }
      if (last === end) continue;
      const text = chunk.toString("utf8", start, last + 1);
      let from = 0;
      for (let lf = text.indexOf("\n"); lf >= 0; lf = text.indexOf("\n", from)) {
        if (expired()) return false;
        visit(this.parse(text.slice(from, lf)));
        from = lf + 1;
      }
      start = last + 1;
    }
    if (start < chunk.length) this.keepTail(chunk.subarray(start));
    return true;
  }

  /** Only at EOF, never when a byte or time limit cut off the read. */
  finish(): unknown {
    return this.parts.length || this.decoder ? this.read(Buffer.alloc(0), 0, 0) : null;
  }

  private keepTail(tail: Buffer) {
    // Keep at most four reads for the byte scanner. For exceptional lines
    // stream the original text instead of building a second giant buffer.
    if (!this.decoder) {
      if (this.parts.length < 4) {
        this.parts.push(Buffer.from(tail));
        return;
      }
      this.decoder = new TextDecoder("utf-8", { ignoreBOM: !this.first });
      for (const part of this.parts) this.pending += this.decoder.decode(part, { stream: true });
      this.parts.length = 0;
    }
    this.pending += this.decoder.decode(tail, { stream: true });
  }

  private read(chunk: Buffer, start: number, end: number): unknown {
    const first = this.first;
    this.first = false;
    if (this.decoder) {
      const line = this.pending + this.decoder.decode(chunk.subarray(start, end));
      this.pending = "";
      this.decoder = undefined;
      return this.parse(line);
    }
    if (this.parts.length) {
      this.parts.push(chunk.subarray(start, end));
      chunk = Buffer.concat(this.parts);
      this.parts.length = 0;
      start = 0;
      end = chunk.length;
    }
    // A UTF-8 BOM is special at the start of a file, not of each line.
    if (first && end >= 3 && chunk[0] === 0xef && chunk[1] === 0xbb && chunk[2] === 0xbf) start = 3;
    if (end === start) return null;
    return parseLarge(chunk.subarray(start, end)) ?? this.parse(chunk.toString("utf8", start, end));
  }

  private parse(raw: string): unknown {
    try {
      return JSON.parse(raw);
    } catch {
      // A torn line is skipped like the session reader skips it.
      if (this.onMalformed && /[^\t\r ]/.test(raw)) this.onMalformed(raw);
      return null;
    }
  }
}
