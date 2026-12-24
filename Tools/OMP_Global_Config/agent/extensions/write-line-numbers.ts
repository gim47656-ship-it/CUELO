import { hashlineFileHash } from "@oh-my-pi/pi-natives";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

// A hashline `edit` addresses lines by number, but `write` returns only the tag. Models counted from memory instead: 26 of 93 such
// edits in two weeks of sessions were rejected or replaced the wrong line (doc/history/2026/12/24-write-line-numbers).
// Numbering every third line puts each line next to a numbered one for about a fifth of the file's text. A file too long for that
// (over 600 lines) gets wider steps instead of a longer list.
const STEP = 3;
const MAX_ROWS = 200;
const WIDTH = 40;
const HEADER = /^\[.+#([0-9A-F]{4})\]\n/;
export const LINE_NUMBERS_NOTE = "Line numbers under this tag, every few lines. Edit from them; no re-read needed:";

export function lineNumbers(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const step = Math.max(STEP, Math.ceil(lines.length / MAX_ROWS));
  const rows: string[] = [];
  let last = 0;
  lines.forEach((line, index) => {
    const row = line.trim();
    // A blank or closing line identifies nothing; the next line with a word on it takes its place.
    if (index + 1 - last < step || !/[\p{L}\p{N}]/u.test(row)) return;
    last = index + 1;
    // Never end on half of a surrogate pair: providers reject the request.
    rows.push(`${last}:${row.length > WIDTH ? `${row.slice(0, WIDTH).replace(/[\uD800-\uDBFF]$/, "")}…` : row}`);
  });
  return rows;
}

export default function writeLineNumbers(pi: ExtensionAPI): void {
  pi.on("tool_result", (event) => {
    // An eval-dispatched write returns to the kernel, not to the model.
    if (event.toolName !== "write" || event.isError || event.parentToolCallId !== undefined) return;
    const [block, ...rest] = event.content;
    const content = event.input.content;
    if (block?.type !== "text" || typeof content !== "string") return;
    // The tag covers the file as saved. If a formatter changed it, numbers for the text the model sent would be wrong.
    if (HEADER.exec(block.text)?.[1] !== hashlineFileHash(content)) return;
    const rows = lineNumbers(content);
    if (rows.length === 0) return;
    return { content: [{ ...block, text: `${block.text}\n${LINE_NUMBERS_NOTE}\n${rows.join("\n")}` }, ...rest] };
  });
}
