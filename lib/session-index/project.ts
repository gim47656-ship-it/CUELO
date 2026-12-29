import { isBackgroundLaunch } from "../tool-outcome";

/**
 * What the upkeep scan (`lib/upkeep/sessions.ts`, `task-cost.ts`) reads from one session JSONL line. Values are the
 * `JSON.parse` values of the kept fields; everything else is dropped so the index stays small. A successful `read` result
 * keeps only the UTF-8 size and a fingerprint of its stored JSON text (`contentBytes`, `contentHash`). A line whose
 * `message` is not an object, and an array line, are kept whole. Change the kept fields together with `INDEX_VERSION`.
 */
type Obj = Record<string, unknown>;

const isObject = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const has = (o: Obj, k: string) => Object.hasOwn(o, k);
const copy = (from: Obj, to: Obj, keys: readonly string[]) => {
  for (const k of keys) if (has(from, k)) to[k] = from[k];
};

const ENTRY_KEYS = ["type", "id", "parentId", "timestamp", "customType", "purpose", "provider", "usage", "cwd"] as const;
const MESSAGE_KEYS = ["role", "attribution", "timestamp", "usage", "model", "provider", "toolCallId", "credentialId", "toolName", "isError"] as const;
const DATA_TYPES = new Set(["mnemopi-recall", "mnemopi-recall-gated", "system-prompt-digest"]);
const COMMAND_TOOLS = new Set(["recall", "git_finalize", "git_integrate"]);
const RESULT_TEXT_TOOLS = new Set(["wait", "hub", "git_finalize"]);

const refusedBy = (v: unknown) => isObject(v) && typeof v.by === "string";

function projectCommands(commands: unknown[]): Obj[] {
  const out: Obj[] = [];
  for (const c of commands) {
    if (!isObject(c) || typeof c.exitCode !== "number" || c.mode !== "execute" || !COMMAND_TOOLS.has(c.tool as string)) continue;
    let pending: Obj | undefined;
    if (c.tool === "git_finalize" && isObject(c.inner)) {
      const inner = c.inner;
      if (refusedBy(inner.refused) || inner.scriptError === true) continue;
      if (inner.stage === "pending") pending = inner;
    }
    const row: Obj = {};
    copy(c, row, ["tool", "mode", "exitCode"]);
    if (pending) {
      const inner: Obj = {};
      copy(pending, inner, ["stage", "jobId"]);
      row.inner = inner;
    }
    out.push(row);
  }
  return out;
}

function projectJobs(jobs: unknown[]): Obj[] {
  const out: Obj[] = [];
  for (const j of jobs) {
    if (!isObject(j) || j.status !== "completed" || !has(j, "toolResultDetails")) continue;
    const row: Obj = {};
    copy(j, row, ["id", "status", "toolResultDetails"]);
    out.push(row);
  }
  return out;
}

function projectDetails(m: Obj, details: Obj): Obj | undefined {
  const out: Obj = {};
  copy(details, out, ["exitCode", "scriptError"]);
  if (details.stage === "pending") copy(details, out, ["stage", "jobId"]);
  // A launch is not a result. Do not retain the command labels, PIDs or streams.
  if (isBackgroundLaunch(m.toolName, details)) out.pendingJob = true;
  if (refusedBy(details.refused)) out.refused = { by: (details.refused as Obj).by };
  if (m.toolName === "bash" && Array.isArray(details.toolCommands)) {
    const commands = projectCommands(details.toolCommands);
    if (commands.length) out.toolCommands = commands;
  }
  if ((m.toolName === "wait" || m.toolName === "hub") && Array.isArray(details.jobs)) {
    const jobs = projectJobs(details.jobs);
    if (jobs.length) out.jobs = jobs;
  }
  return Object.keys(out).length ? out : undefined;
}

type OmittedResult = { raw: Buffer; chars: number };

function projectMessage(m: Obj, line: string, omitted?: OmittedResult): Obj {
  const out: Obj = {};
  copy(m, out, MESSAGE_KEYS);
  if (m.role === "toolResult" && isObject(m.details)) {
    const details = projectDetails(m, m.details);
    if (details) out.details = details;
  }
  if (!has(m, "content")) return out;
  const content = m.content;
  const failed = has(m, "isError") && m.isError !== false && m.isError !== null;
  const resultText = m.role === "toolResult" && (failed || RESULT_TEXT_TOOLS.has(m.toolName as string));
  // Every tool result keeps its text length only, so the scan can sum tool output without storing it.
  if (m.role === "toolResult") {
    out.contentChars = omitted ? omitted.chars : typeof content === "string" ? content.length
      : Array.isArray(content) ? content.reduce<number>((n, b) => n + (isObject(b) && typeof b.text === "string" ? b.text.length : 0), 0) : 0;
  }
  if (m.role === "toolResult" && !failed && m.toolName === "read") {
    // Size and fingerprint of the stored JSON value text, not of a re-serialised value (escapes and spacing count).
    const text = omitted?.raw ?? rawMember(line, ["message", "content"]);
    out.contentBytes = Buffer.byteLength(text);
    out.contentHash = Bun.hash(text).toString(16);
  }
  if (m.role === "assistant") {
    out.content = Array.isArray(content)
      ? content.filter((b): b is Obj => isObject(b) && b.type === "toolCall").map((b) => {
          const block: Obj = {};
          copy(b, block, ["type", "id", "name", "arguments"]);
          return block;
        })
      : null;
  } else if (m.role === "user" || m.role === "developer" || resultText) {
    out.content = typeof content === "string" ? content : Array.isArray(content) ? content.map((b) => (isObject(b) && has(b, "text") ? { text: b.text } : null)) : null;
  }
  return out;
}

/** One JSONL line -> what the upkeep scan reads from it, or undefined when the scan would skip it. */
export function projectLine(line: string, omitted?: OmittedResult): unknown {
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!entry || typeof entry !== "object") return undefined;
  if (Array.isArray(entry)) return entry;
  const e = entry as Obj;
  const message = e.message;
  if (message !== undefined && message !== null && !isObject(message)) return e;
  const out: Obj = {};
  copy(e, out, ENTRY_KEYS);
  const custom = e.type === "custom" || e.type === "custom_message";
  const asyncResult = custom && e.customType === "async-result";
  if (e.type === "custom_message" || asyncResult) copy(e, out, ["content"]);
  if (asyncResult) copy(e, out, ["details"]);
  if (custom && DATA_TYPES.has(e.customType as string)) copy(e, out, ["data"]);
  if (e.type === "session_init" || (e.type === "custom" && e.customType === "memory_recall")) {
    const block = e.type === "session_init" ? (Array.isArray(e.systemPrompt) ? e.systemPrompt.at(-1) : undefined)
      : isObject(e.data) ? e.data.text : undefined;
    if (typeof block === "string" && block) out.blockDigest = Bun.SHA256.hash(block, "hex");
    if (e.type === "session_init" && e.agent === "maker") out.makerModel = typeof e.resolvedModel === "string" ? e.resolvedModel : "";
  }
  if (isObject(message)) out.message = projectMessage(message, line, omitted);
  return out;
}

const isSpace = (c: number) => c === 32 || c === 9 || c === 10 || c === 13;

function skipSpace(s: string, i: number): number {
  while (isSpace(s.charCodeAt(i))) i++;
  return i;
}

/** End (exclusive) of the string token opening at `i`. */
function stringEnd(s: string, i: number): number {
  for (let from = i + 1; ; ) {
    const quote = s.indexOf('"', from);
    let slashes = 0;
    while (s.charCodeAt(quote - 1 - slashes) === 92) slashes++;
    if (slashes % 2 === 0) return quote + 1;
    from = quote + 1;
  }
}

/** End (exclusive) of the value opening at `i`. */
function valueEnd(s: string, i: number): number {
  const c = s.charCodeAt(i);
  if (c === 34) return stringEnd(s, i);
  if (c === 123 || c === 91) {
    for (let depth = 0; ; ) {
      const ch = s.charCodeAt(i);
      if (ch === 34) {
        i = stringEnd(s, i);
        continue;
      }
      if (ch === 123 || ch === 91) depth++;
      else if ((ch === 125 || ch === 93) && --depth === 0) return i + 1;
      i++;
    }
  }
  while (i < s.length && !isSpace(s.charCodeAt(i)) && s.charCodeAt(i) !== 44 && s.charCodeAt(i) !== 125 && s.charCodeAt(i) !== 93) i++;
  return i;
}

/** Source text of the member at `path` in a line `JSON.parse` already accepted; the last duplicate key wins, as in `JSON.parse`. */
function rawMember(s: string, path: readonly string[]): string {
  let start = skipSpace(s, 0);
  let end = s.length;
  for (const key of path) {
    let found: [number, number] | undefined;
    let i = skipSpace(s, start + 1);
    while (s.charCodeAt(i) !== 125) {
      const keyEnd = stringEnd(s, i);
      const valueStart = skipSpace(s, skipSpace(s, keyEnd) + 1);
      const valueStop = valueEnd(s, valueStart);
      if (JSON.parse(s.slice(i, keyEnd)) === key) found = [valueStart, valueStop];
      i = skipSpace(s, valueStop);
      if (s.charCodeAt(i) === 44) i = skipSpace(s, i + 1);
    }
    [start, end] = found!;
  }
  return s.slice(start, end);
}
