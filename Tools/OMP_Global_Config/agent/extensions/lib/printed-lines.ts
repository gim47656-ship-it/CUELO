import { basename, resolve } from "node:path";
import type { AgentSession, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { localAgentSessions } from "@oh-my-pi/pi-coding-agent/thread/session-directory";

// The core counts only its own read, grep and edit output as displayed. 117 of 264 refusals in eight days were for lines a command had already
// printed with their numbers, and 2 of those 117 edits had a wrong number (doc/history/2026/12/29-work-friction).

type ToolSession = Parameters<typeof getEditStore>[0];
export type Printed = { command: string; cwd: string; text: string };

const HEADER = /^\[(.+)#([0-9A-Fa-f]{4})\]/;
const OPERATION = /^(?:PUT|CUT)\s+([^\s:@]+)/;
/** One `cd` before everything else. After any other, which folder a row came from is anyone's guess. */
const STARTS_IN = /^\s*(?:set\s+[-+]\w+\s*[;\n]\s*)?cd\s+("[^"]*"|'[^']*'|[^\s;&|()]+)\s*(?:&&|[;\n])/;
const WORD = /"[^"]*"|'[^']*'|[^\s;&|()<>"']+/g;
/** Only a command that asked for line numbers prints them; a file can hold `3:text` itself. */
const NUMBERS_LINES = /\b(?:rg|grep)\b[^;\n]*\s(?:-[A-Za-z]*n|--line-number\b)|\bcat\s+-[A-Za-z]*n|\bnl\b/;
const bare = (word: string) => word.replace(/^["']|["']$/g, "");

/**
 * The lines of `file` that command output showed with their number and their exact text: `rg -n`, `grep -n`, `cat -n` and `nl` rows. A row that
 * names no file counts only when the command names this one, and only in a run of consecutive rows that all match and hold more than punctuation,
 * so another file's `12:}` in the same output proves nothing.
 */
export function printedLines(file: string, lines: readonly string[], results: readonly Printed[]): number[] {
  const name = basename(file);
  const fileRow = new RegExp(`^(.*?${name.replace(/[.*+?^\${}()|[\]\\]/g, "\\$&")})[:-](\\d+)[:-](.*)$`);
  const row = /^[ \t]*(\d+)[:\t-](.*)$/;
  const shows = (number: string, text: string) => lines[Number(number) - 1] === text.replace(/\r$/, "");
  const seen = new Set<number>();
  for (const { command, cwd, text } of results) {
    if (!NUMBERS_LINES.test(command) || (!command.includes(name) && !text.includes(name))) continue;
    const moves = command.match(/\b(?:cd|pushd|popd)\b/g)?.length ?? 0;
    const start = STARTS_IN.exec(command);
    if (moves > (start ? 1 : 0)) continue;
    const folder = start ? resolve(cwd, bare(start[1])) : cwd;
    const isFile = (path: string) => resolve(folder, path) === file;
    const namesakes = (command.match(WORD) ?? []).map(bare).filter((word) => basename(word) === name);
    const named = namesakes.length > 0 && namesakes.every(isFile);
    let run: number[] = [];
    let valid = true;
    let telling = false;
    const close = () => {
      if (valid && telling) for (const line of run) seen.add(line);
      run = [];
      valid = true;
      telling = false;
    };
    for (const printed of text.split("\n")) {
      const own = fileRow.exec(printed);
      if (own && isFile(own[1])) {
        close();
        if (shows(own[2], own[3])) seen.add(Number(own[2]));
        continue;
      }
      const match = named ? row.exec(printed) : null;
      if (!match) {
        close();
        continue;
      }
      const number = Number(match[1]);
      if (run.length && number !== run.at(-1)! + 1) close();
      run.push(number);
      valid &&= shows(match[1], match[2]);
      telling ||= /[\p{L}\p{N}]{3}/u.test(match[2]);
    }
    close();
  }
  return [...seen];
}

/** The command results the model still has, as it received them. */
function recentOutput(branch: readonly SessionEntry[], cwd: string): Printed[] {
  const results = new Map<string, string>();
  const printed: Printed[] = [];
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index]!;
    if (entry.type === "compaction" || entry.type === "reset_boundary") break;
    if (entry.type !== "message") continue;
    const { message } = entry;
    if (message.role === "toolResult" && message.toolName === "bash") {
      results.set(message.toolCallId, message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n"));
    } else if (message.role === "assistant") {
      for (const block of message.content) {
        const text = block.type === "toolCall" ? results.get(block.id) : undefined;
        if (text === undefined || block.type !== "toolCall") continue;
        const { command, cwd: folder } = block.arguments;
        printed.push({ command: String(command ?? ""), cwd: typeof folder === "string" ? resolve(cwd, folder) : cwd, text });
      }
    }
  }
  return printed;
}

/** Records the lines an edit needs and a command already printed as displayed. Whatever it cannot confirm stays for the core to refuse. */
export function markPrintedLines(tools: ToolSession, input: string, output: () => Printed[]): void {
  const store = getEditStore(tools);
  let results: Printed[] | undefined;
  let file: string | undefined;
  const wanted = new Map<string, { path: string; tag: string; open: boolean; lines: number[] }>();
  for (const line of input.split("\n")) {
    const header = HEADER.exec(line);
    if (header) {
      const [, path, tag] = header;
      file = `${path}#${tag}`;
      if (!wanted.has(file)) wanted.set(file, { path: resolve(tools.cwd, path.trim()), tag: tag.toUpperCase(), open: false, lines: [] });
      continue;
    }
    const operation = file && OPERATION.exec(line);
    if (!operation) continue;
    const target = wanted.get(file!)!;
    const [from, to = from] = (operation[1].match(/\d+/g) ?? []).map(Number);
    // `N*` reaches as far as its block does.
    if (operation[1].includes("*")) target.open = true;
    for (let number = from ?? 1; number <= (to ?? 0) && target.lines.length < 10_000; number++) target.lines.push(number);
  }
  for (const { path, tag, open, lines } of wanted.values()) {
    const seen = store.seenLines(path, tag);
    // No record, or an empty one, restricts nothing. Adding lines would.
    if (!seen?.length) continue;
    const known = new Set(seen);
    if (!open && lines.every((number) => known.has(number))) continue;
    const text = store.byHashText(path, tag);
    if (text === null) continue;
    const added = printedLines(path, text.replaceAll("\r\n", "\n").split("\n"), results ??= output()).filter((number) => !known.has(number));
    if (added.length) store.recordSeenLines(path, tag, added);
  }
}

/** The session whose `edit` is about to run. A subagent that only shares the parent's runner has none here. */
export function markPrintedLinesFor(ctx: ExtensionContext, input: string): void {
  let session: AgentSession | undefined;
  for (const candidate of localAgentSessions()) {
    if (!candidate.isDisposed && candidate.sessionManager === ctx.sessionManager && candidate.getAgentId() === ctx.agent.id) session = candidate;
  }
  // `edit` keeps its tool session, which owns the snapshots, and the core has no other way to it.
  const tools = (session?.getToolByName("edit") as { session?: ToolSession } | undefined)?.session;
  if (session && tools) markPrintedLines(tools, input, () => recentOutput(session.sessionManager.getBranchView(), tools.cwd));
}
