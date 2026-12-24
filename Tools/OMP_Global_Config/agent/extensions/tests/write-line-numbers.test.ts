import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import writeLineNumbers, { LINE_NUMBERS_NOTE, lineNumbers } from "../write-line-numbers";

type Content = Array<{ type: string; text?: string }>;
type Handler = (event: Record<string, unknown>) => { content: Content } | undefined;

const dir = mkdtempSync(join(tmpdir(), "write-line-numbers-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let handler!: Handler;
writeLineNumbers({ on: (_name: string, fn: Handler) => { handler = fn; } } as unknown as ExtensionAPI);

const session = { cwd: dir, hasUI: false, enableLsp: false, settings: Settings.isolated({ "edit.mode": "hashline" }), getSessionFile: () => null, getSessionSpawns: () => "*" } as never;
const joined = (content: Content) => content.map((block) => block.text ?? "").join("\n");

/** The core tool writes the file, then the extension sees the result the model would get. */
async function write(path: string, content: string, event: Record<string, unknown> = {}) {
  const result = await new WriteTool(session).execute("w", { path, content } as never);
  return joined((handler({ toolName: "write", input: { path, content }, content: result.content, isError: false, ...event }) ?? result).content);
}

const source = Array.from({ length: 12 }, (_, i) => `export function step${i}(value: number) {\n  if (value > ${i}) return value - ${i};\n\n  return value;\n}`).join("\n\n") + "\n";

test("an edit taken from the reported numbers replaces the intended line", async () => {
  const text = await write("steps.ts", source);
  expect(text).toContain(LINE_NUMBERS_NOTE);
  const row = /^(\d+):if \(value > 7\)/m.exec(text) ?? /^(\d+):export function step7/m.exec(text);
  const target = Number(row![1]) + (row![0].includes("function") ? 1 : 0);
  const tag = /^\[(.+#[0-9A-F]{4})\]/.exec(text)![1];
  const edited = await new EditTool(session, "hashline").execute("e", { input: `[${tag}]\nPUT ${target}.=${target}:\n+  if (value >= 7) return 0;` } as never);
  expect(edited.isError).not.toBe(true);
  expect(readFileSync(join(dir, "steps.ts"), "utf8")).toBe(source.replace("  if (value > 7) return value - 7;", "  if (value >= 7) return 0;"));
});

test("every line with a word on it is at most two lines from line 1 or a numbered line, and numbers match the file", () => {
  const lines = source.split("\n");
  const rows = lineNumbers(source).map((row) => ({ line: Number(row.slice(0, row.indexOf(":"))), text: row.slice(row.indexOf(":") + 1).replace("…", "") }));
  for (const { line, text } of rows) expect(lines[line - 1]!.trim()).toStartWith(text);
  lines.forEach((line, index) => {
    if (/\w/.test(line)) expect(Math.min(index, ...rows.map((row) => Math.abs(row.line - index - 1)))).toBeLessThanOrEqual(2);
  });
});

test("a CRLF file with a BOM keeps the numbers of the text the model sent", async () => {
  writeFileSync(join(dir, "Form1.vb"), "\uFEFFOld\r\n");
  const text = await write("Form1.vb", source);
  expect(readFileSync(join(dir, "Form1.vb"), "utf8")).toStartWith("\uFEFFexport function step0(value: number) {\r\n");
  expect(text).toContain(lineNumbers(source).join("\n"));
});

test("a six-line file gets its numbers", async () => {
  expect(await write("six.txt", "a\nb\nc\nd\ne\nf\n")).toEndWith(`${LINE_NUMBERS_NOTE}\n3:c\n6:f`);
});

test("text that no longer matches the tag, files under three lines, failures and eval writes stay as they were", async () => {
  // A formatter rewrote the file, so the tag belongs to other text.
  expect(await write("steps.ts", source, { input: { path: "steps.ts", content: `${source}\n// more\n` } })).not.toContain(LINE_NUMBERS_NOTE);
  expect(await write("short.ts", "export const a = 1;\nexport const b = 2;\n")).not.toContain(LINE_NUMBERS_NOTE);
  expect(await write("steps.ts", source, { isError: true })).not.toContain(LINE_NUMBERS_NOTE);
  expect(await write("steps.ts", source, { parentToolCallId: "eval-1" })).not.toContain(LINE_NUMBERS_NOTE);
});

test("a long file stays within the row limit and a cut row never splits a character", () => {
  const rows = lineNumbers(Array.from({ length: 5_000 }, (_, i) => `${"가".repeat(39)}😀 ${i}`).join("\n"));
  expect(rows.length).toBeLessThanOrEqual(200);
  for (const row of rows) expect(row.isWellFormed()).toBe(true);
});
