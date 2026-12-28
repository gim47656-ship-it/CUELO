import { isUtf8 } from "node:buffer";
import { scanWasm } from "./wasm";

const MIN_PAYLOAD = 8192;
const TOOL = '"role":"toolResult"';
const STRING = '"content":"';
const BLOCK = '"content":[{"type":"text","text":"';

function loadScanner() {
  try {
    const compiledScanner = new WebAssembly.Module(Buffer.from(scanWasm, "base64"));
    const { memory, INPUT, scan } = new WebAssembly.Instance(compiledScanner).exports;
    if (!(memory instanceof WebAssembly.Memory && INPUT instanceof WebAssembly.Global && typeof scan === "function")) return null;
    const input = new Uint8Array(memory.buffer, INPUT.value, 65536);
    // Never yield while using the shared scratch page. A split escape is
    // replayed from the last complete character on the next iteration.
    return (line: Buffer, start: number) => {
      while (start < line.length) {
        const block = line.subarray(start, start + input.length);
        input.set(block);
        const offset = scan(block.length);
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

let stringEnd: ReturnType<typeof loadScanner> | undefined;

/** Only elide a proven JSON string value. All other fields, including keys
 * after the payload, still go through the same parser as ordinary records. */
function toolEnvelope(line: Buffer): unknown {
  const header = line.subarray(0, 1024);
  const role = header.indexOf(TOOL);
  if (role < 0) return;
  let token = STRING;
  let key = header.indexOf(token, role + TOOL.length);
  if (key < 0) {
    token = BLOCK;
    key = header.indexOf(token, role + TOOL.length);
  }
  // A literal key after ',' or '{' cannot start at an escaped quote. If
  // the reduced document parses, we replaced only a content or text value.
  if (key < 1 || (line[key - 1] !== 44 && line[key - 1] !== 123)) return;
  if (stringEnd === undefined) stringEnd = loadScanner();
  if (!stringEnd || !isUtf8(line)) return;
  const start = key + token.length;
  const end = stringEnd(line, start);
  if (end - start < MIN_PAYLOAD) return;
  const entry = JSON.parse(line.toString("utf8", 0, start) + line.toString("utf8", end));
  // The marker is just a hint. A duplicate message or role may win.
  if (entry?.message?.role === "toolResult") return entry;
}

function parseTool(line: Buffer): unknown {
  if (line.length < MIN_PAYLOAD || stringEnd === null) return;
  try {
    return toolEnvelope(line);
  } catch (error) {
    // A damaged envelope still goes through the original parser. Disable
    // the accelerator if the runtime itself failed.
    if (!(error instanceof SyntaxError)) stringEnd = null;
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
    return parseTool(chunk.subarray(start, end)) ?? this.parse(chunk.toString("utf8", start, end));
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
