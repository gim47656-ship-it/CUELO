import { join } from "node:path";

// The checks put in front of a computer cell, and their removal from what the model is shown. The executed arguments stay in
// the transcript; a model that sees the checks there takes them for its own style and writes them out again every turn.

export const LOOKUP = /\b(?:computer|desktop)\s*\.\s*window\s*\(\s*(?=([\s\S]{0,200}))/g;
const WRONG = "'identity changed: not a permitted window'";
const MOVED = "'identity changed: read this window before input'";
const QUOTED = String.raw`'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|` + "`[^`$\\\\]*`";
// A cell that ends in: input; fixed wait; screenshot of the same window. Waits between inputs and for long jobs stay as written.
const FINAL_WAIT = new RegExp(String.raw`((?:^|[;\n])\s*await (\w+)\.(?:click|doubleClick|press|type|scroll|drag)\((?:[^()'"` + "`" + String.raw`]|${QUOTED})*\)\s*;?\s*)`
  + String.raw`(await new Promise\(\s*\(?(\w+)\)?\s*=>\s*setTimeout\(\s*\4\s*,\s*(\d{4,5})\s*\)\s*\))(?=\s*;?\s*(?:(?:const|let)\s+\w+\s*=\s*)?await \2\.screenshot\(\s*\)\s*;?\s*$)`);
// With any of these the input may not run, or the cell's variables do not reach the wait (computer.run).
const BRANCHES = /\b(?:if|else|for|while|do|switch|case|try|catch|function|return|desktop)\b|&&|\|\||\?|\.\s*run\s*\(/;
const LITERALS = new RegExp(QUOTED, "g");
const SETTLE = JSON.stringify(join(import.meta.dir, "settle.ts"));

export interface Guard {
  python: boolean;
  /** The cell's one literal lookup, as written. */
  lookup: string;
  marker: string;
  /** Apps the window must match, or must not. */
  permitted: { match: boolean; pattern: string };
  /** `xid:pid` of the window read last; set only for a cell that sends input. */
  viewer?: string;
  /** Patterns of viewer windows by kind, for "app\ntitle"; when set, the receipt names the kind the window belongs to. */
  viewers?: Record<string, string>;
}

// The guard resolves the cell's own lookup once, checks the real app, and replaces every lookup in the cell with that window's id.
// Before input that lookup must still give the window read last: a title that moved to another window refuses.
export function guardCell(code: string, { python, lookup, marker, permitted, viewer, viewers }: Guard): string {
  const win = `_cuelo_${marker.slice(0, 8)}`;
  const pattern = JSON.stringify(permitted.pattern);
  const pinned = viewer ? `'${viewer.split(":")[0]}'` : /^["'`]?\d/.test(lookup) ? lookup : `${win}.id`;
  let cell = code;
  for (const m of Array.from(code.matchAll(LOOKUP)).reverse()) {
    const at = m.index + m[0].length;
    cell = cell.slice(0, at) + pinned + cell.slice(at + lookup.length);
  }
  if (python) {
    return `import re\n${win} = await computer.window(${lookup})\n`
      + `if ${permitted.match ? "not " : ""}re.search(${pattern}, ${win}.app, re.I): raise RuntimeError(${WRONG})\n`
      + (viewer ? `if f'{${win}.id}:{${win}.pid}' != '${viewer}': raise RuntimeError(${MOVED})\n` : "")
      + `print(f'${marker}:{${win}.id}:{${win}.pid}'${viewers ? ` + (${Object.entries(viewers).map(([kind, windows]) => `':${kind}' if re.search(${JSON.stringify(windows)}, ${win}.app + '\\n' + ${win}.title, re.I) else `).join("")}'')` : ""})\n${cell}`;
  }
  const straight = viewer && !BRANCHES.test(code.replace(LITERALS, "''"));
  // The written wait stays beside its replacement for authoredCell.
  const settling = straight ? cell.replace(FINAL_WAIT, (_, input: string, target: string, written: string, __, ms: string) =>
    `${input}console.log(await ${win}_settle(${target}, ${ms})/*${written}*/)`) : cell;
  // Loaded before any input, so a load failure sends nothing.
  return `const ${win} = await computer.window(${lookup}); if (${permitted.match ? "!" : ""}new RegExp(${pattern}, 'i').test(${win}.app)) throw Error(${WRONG}); `
    + (viewer ? `if (${win}.id + ':' + ${win}.pid !== '${viewer}') throw Error(${MOVED}); ` : "")
    + (settling === cell ? "" : `const { settle: ${win}_settle } = await import(${SETTLE}); `)
    + `console.log('${marker}:' + ${win}.id + ':' + ${win}.pid${viewers ? ` + (${Object.entries(viewers).map(([kind, windows]) => `new RegExp(${JSON.stringify(windows)}, 'i').test(${win}.app + '\\n' + ${win}.title) ? ':${kind}' : `).join("")}'')` : ""});\n${settling}`;
}

// A leading line that only checks a window: the guard itself, or a copy a model wrote from it.
const JS_GUARD = /^const (_cuelo_\w+) = await computer\.window\(([^\n]+?)\);(?: ?if \([^\n]*?\) throw Error\('identity changed[^'\n]*'\);)+(?: ?const \{ settle: \w+ \} = await import\([^\n]*?\);)?(?: ?console\.log\([^\n]*?\);)? *(?:\n|$)/;
const PY_GUARD = /^import re\n(_cuelo_\w+) = await computer\.window\(([^\n]+)\)\n(?:if [^\n]*: raise RuntimeError\('identity changed[^\n]*\n)+print\([^\n]*\)\n/;
const BOUND_GUARD = /^if str\(\w+\.id\) != '\d+' or \w+\.pid != \d+: raise RuntimeError\('identity changed'\)\n(await [^\n]+)\nprint\('[\w-]+:verified'\)$/m;
const AX_CELL = /^await computer\.run\(async \(\{desktop,wait\}, p, viewers\) => \{[\s\S]*\}, \{args:\[(\{.*\}), "[^\n]*"\]\}\)\.then\(r => console\.log\('[\w-]+:' \+ [^\n]*$/;
const RECEIPT = /^[0-9a-f]{8}-[0-9a-f-]{27}:(?:\d+:\d+(?::(?:remote|winboat))?|(verified|observed|miss))(\n|$)/gm;

/** The cell as the model wrote it. Code that carries no added checks comes back unchanged. */
export function authoredCell(code: string): string {
  const ax = code.match(AX_CELL);
  if (ax) return `// cuelo-ax ${ax[1]}`;
  let cell = code.replace(BOUND_GUARD, (_, call: string) => call);
  for (let guard; (guard = cell.match(JS_GUARD) ?? cell.match(PY_GUARD));) {
    const [line, win, lookup] = guard;
    const pinned = line!.match(/!==? '(\d+):\d+'/)?.[1];
    const rest = cell.slice(line!.length)
      .replace(new RegExp(String.raw`(\b(?:computer|desktop)\s*\.\s*window\s*\(\s*)(?:${win}\.id${pinned ? `|'${pinned}'` : ""})`, "g"), (_, call: string) => call + lookup)
      .replace(new RegExp(String.raw`console\.log\(await ${win}_settle\(\w+, \d+\)/\*(.*?)\*/\)`, "s"), (_, written: string) => written);
    // A cell that goes on using the checked window needs its line.
    if (new RegExp(String.raw`\b${win}\b`).test(rest)) break;
    cell = rest;
  }
  return cell;
}

type Block = { type: string; id?: string; name?: string; text?: string; arguments?: { code?: unknown } };
type Message = { role: string; content?: unknown; toolCallId?: string };

/** The request's messages without the added checks and their receipts; undefined when there are none. */
export function authoredMessages<T extends Message>(messages: readonly T[]): T[] | undefined {
  // Call id to whether it was the one-step AX form, whose verdict word is its only answer.
  const cells = new Map<string, boolean>();
  let changed = false;
  const mapBlocks = (message: T, edit: (block: Block) => Block): T => {
    if (!Array.isArray(message.content)) return message;
    const content = (message.content as Block[]).map(edit);
    if (content.every((block, i) => block === (message.content as Block[])[i])) return message;
    changed = true;
    return { ...message, content };
  };
  const shown = messages.map((message) => {
    if (message.role === "assistant") {
      return mapBlocks(message, (block) => {
        const code = block.type === "toolCall" && block.name === "eval" ? block.arguments?.code : undefined;
        if (typeof code !== "string") return block;
        const cell = authoredCell(code);
        if (cell === code) return block;
        if (block.id) cells.set(block.id, AX_CELL.test(code));
        return { ...block, arguments: { ...block.arguments, code: cell } };
      });
    }
    const ax = message.role === "toolResult" && message.toolCallId ? cells.get(message.toolCallId) : undefined;
    if (ax === undefined) return message;
    return mapBlocks(message, (block) => {
      const text = block.type === "text" ? block.text?.replace(RECEIPT, (_, verdict: string | undefined, end: string) => ax && verdict ? verdict + end : "") : undefined;
      return text === undefined || text === block.text ? block : { ...block, text: text || "(no output)" };
    });
  });
  return changed ? shown : undefined;
}
