import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import readDedupe, { restoreOrphanedReferences } from "../read-dedupe";

type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;
type Result = { content: Array<{ type: string; text: string }>; details: { readReference?: string; readReferenceBody?: string; totalLines?: number } } | undefined;

const BODY = `1|# Task Guard\n${"2|rule text line\n".repeat(60)}`;
const HINT = "\n\n[You have received this identical output 3 times. Re-reading 'rule://task-guard' will not change it — proceed with the edit.]";

function harness(path: string, earlier: { content: unknown; isError?: boolean }) {
  let handler: Handler | undefined;
  readDedupe({ on: (name: string, fn: Handler) => { if (name === "tool_result") handler = fn; } } as unknown as ExtensionAPI);
  const branch = [
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path } }] } },
    { type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "read", isError: earlier.isError ?? false, content: earlier.content } },
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "read", arguments: { path } }] } },
  ];
  const run = (event: Record<string, unknown> = {}, agent: Record<string, unknown> = { kind: "main", id: "Main" }) =>
    handler!(
      { type: "tool_result", toolName: "read", toolCallId: "c2", input: { path }, content: [{ type: "text", text: BODY }], details: { totalLines: 61 }, isError: false, ...event },
      { agent, sessionManager: { getBranch: () => branch } },
    ) as Result;
  return { run };
}

const text = (value: string) => [{ type: "text", text: value }];

describe("read dedupe", () => {
  test("a rule re-read without a hashline header becomes a reference that stores its body", () => {
    const result = harness("rule://task-guard", { content: text(BODY) }).run();
    expect(result?.content).toEqual([{ type: "text", text: "Unchanged since your last read of rule://task-guard; that result above is current." }]);
    expect(result?.details).toEqual({ totalLines: 61, readReference: "c1", readReferenceBody: BODY });
  });

  test("advisor, eval-dispatched, image, multi-block and short results keep their body", () => {
    const h = harness("rule://task-guard", { content: text(BODY) });
    expect(h.run({}, { kind: "sub", id: "advisor" })).toBeUndefined();
    expect(h.run({ parentToolCallId: "eval-1" })).toBeUndefined();
    expect(h.run({ content: [...text(BODY), { type: "image", data: "x", mimeType: "image/png" }] })).toBeUndefined();
    // Two blocks whose newline-joined text equals the earlier single block must not match.
    const [head, tail] = [BODY.slice(0, 100), BODY.slice(101)];
    expect(h.run({ content: [...text(head), ...text(tail)] })).toBeUndefined();
    expect(harness("rule://task-guard", { content: [...text(head), ...text(tail)] }).run()).toBeUndefined();
    expect(harness("short", { content: text("tiny") }).run({ content: text("tiny") })).toBeUndefined();
  });

  test("an earlier failed read is not a reference target", () => {
    expect(harness("rule://task-guard", { content: text(BODY), isError: true }).run()).toBeUndefined();
  });

  test("a result ending like the core repeat hint is never deduped", () => {
    // Core-appended or file text: nothing structural tells them apart, so both keep the body.
    expect(harness("rule://task-guard", { content: text(BODY) }).run({ content: text(BODY + HINT) })).toBeUndefined();
    expect(harness("rule://task-guard", { content: text(BODY + HINT) }).run({ content: text(BODY + HINT) })).toBeUndefined();
  });

  test("context restores a reference whose target is pruned or gone, and leaves live or pruned references alone", () => {
    const body = { role: "toolResult", toolCallId: "c1", content: text(BODY) };
    const ref = { role: "toolResult", toolCallId: "c2", content: text("ref"), details: { readReference: "c1", readReferenceBody: BODY } };
    expect(restoreOrphanedReferences([body, ref])).toBeUndefined();
    expect(restoreOrphanedReferences([{ ...body, prunedAt: 1, content: text("[pruned]") }, ref])?.[1]?.content).toEqual(text(BODY));
    expect(restoreOrphanedReferences([ref])?.[0]?.content).toEqual(text(BODY));
    expect(restoreOrphanedReferences([{ ...ref, prunedAt: 1 }])).toBeUndefined();
  });
});

// Real SDK read output (hashline mode, with the meta-notice wrapper the agent uses) for the subset path.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "read-dedupe-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const FILE = "data.ts";
const ROWS = Array.from({ length: 80 }, (_, i) => `export const value${i + 1} = "row ${i + 1} of the subset read fixture";`);
const write = (rows: readonly string[]) => fs.writeFileSync(path.join(dir, FILE), `${rows.join("\n")}\n`);
// A fresh session per read: the core appends its repeat-read hint from the third identical read in one session on.
async function sdkRead(readPath: string): Promise<string> {
  const settings = Settings.isolated({ "edit.mode": "hashline" });
  const tool = wrapToolWithMetaNotice(new ReadTool({ cwd: dir, hasUI: false, settings, getSessionFile: () => null, getSessionSpawns: () => "*" } as never));
  const result = await tool.execute("sdk", { path: readPath });
  expect(result.content).toHaveLength(1);
  const output = (result.content[0] as { text: string }).text;
  expect(output).not.toContain("You have received this identical output");
  return output;
}

type Entry = { type: string; message?: Record<string, unknown> };
const call = (id: string, name: string, args: Record<string, unknown> = {}) => ({ type: "toolCall", id, name, arguments: args });
const assistant = (...calls: unknown[]): Entry => ({ type: "message", message: { role: "assistant", content: calls } });
const toolResult = (id: string, content: unknown, extra: Record<string, unknown> = {}): Entry => ({
  type: "message",
  message: { role: "toolResult", toolCallId: id, toolName: "read", isError: false, content, ...extra },
});

function runOn(branch: readonly Entry[], readPath: string, body: string): Result {
  let handler: Handler | undefined;
  readDedupe({ on: (name: string, fn: Handler) => { if (name === "tool_result") handler = fn; } } as unknown as ExtensionAPI);
  return handler!(
    { type: "tool_result", toolName: "read", toolCallId: "cur", input: { path: readPath }, content: text(body), details: { totalLines: 80 }, isError: false },
    { agent: { kind: "main", id: "Main" }, sessionManager: { getBranch: () => branch } },
  ) as Result;
}

describe("subset read reference", () => {
  test("a ranged re-read inside an earlier full read becomes a reference that keeps the header and notice, and restores when the target goes", async () => {
    write(ROWS);
    const full = await sdkRead(FILE);
    const ranged = await sdkRead(`${FILE}:20-30`);
    const header = full.split("\n", 1)[0]!;
    expect(header).toMatch(/^\[data\.ts#[0-9A-F]{4}\]$/);
    expect(ranged.split("\n", 1)[0]).toBe(header);
    expect(ranged).toContain("\n20:export const value20");
    expect(ranged).toMatch(/\n\n\[Showing lines \d+-\d+ of 80\. Use :\d+- to continue\]$/);
    expect(ranged.length).toBeGreaterThan(512);
    const notice = ranged.slice(ranged.lastIndexOf("\n\n"));
    const first = ranged.split("\n")[1]!.split(":", 1)[0];
    const last = ranged.slice(0, ranged.lastIndexOf("\n\n")).split("\n").at(-1)!.split(":", 1)[0];

    const branch = [assistant(call("e1", "read", { path: FILE })), toolResult("e1", text(full)), assistant(call("g1", "grep", { pattern: "x" })), toolResult("g1", text("hit")), assistant(call("cur", "read", { path: `${FILE}:20-30` }))];
    const result = runOn(branch, `${FILE}:20-30`, ranged);
    expect(result?.content).toEqual(text(`${header}\nAlready present in your earlier read of ${FILE} above (lines ${first}-${last}); unchanged.${notice}`));
    expect(result?.details).toEqual({ totalLines: 80, readReference: "e1", readReferenceBody: ranged });

    const target = { role: "toolResult", toolCallId: "e1", content: text(full) };
    const ref = { role: "toolResult", toolCallId: "cur", content: result!.content, details: result!.details };
    expect(restoreOrphanedReferences([target, ref])).toBeUndefined();
    expect(restoreOrphanedReferences([{ ...target, prunedAt: 1, content: text("[pruned]") }, ref])?.[1]?.content).toEqual(text(ranged));
    expect(restoreOrphanedReferences([ref])?.[0]?.content).toEqual(text(ranged));
  });

  test("a file changed between the reads keeps the body, even outside the read range or by one byte", async () => {
    write(ROWS);
    const full = await sdkRead(FILE);
    const branch = [assistant(call("e1", "read", { path: FILE })), toolResult("e1", text(full)), assistant(call("cur", "read", { path: `${FILE}:20-30` }))];
    write(ROWS.map((row, i) => (i === 69 ? row.replace("row", "rOw") : row)));
    const afterOutside = await sdkRead(`${FILE}:20-30`);
    expect(afterOutside.split("\n", 1)[0]).not.toBe(full.split("\n", 1)[0]);
    expect(runOn(branch, `${FILE}:20-30`, afterOutside)).toBeUndefined();
    // Same header but one changed byte inside the range: the line slice no longer matches.
    write(ROWS);
    const ranged = await sdkRead(`${FILE}:20-30`);
    expect(runOn(branch, `${FILE}:20-30`, ranged.replace("row 25 of", "row 25 0f"))).toBeUndefined();
    expect(runOn(branch, `${FILE}:20-30`, ranged)?.details?.readReference).toBe("e1");
  });

  test("edit, write, bash, unknown tools, user turns and compaction between the reads are barriers", async () => {
    write(ROWS);
    const full = await sdkRead(FILE);
    const ranged = await sdkRead(`${FILE}:20-30`);
    const earlier = [assistant(call("e1", "read", { path: FILE })), toolResult("e1", text(full))];
    const current = assistant(call("cur", "read", { path: `${FILE}:20-30` }));
    expect(runOn([...earlier, current], `${FILE}:20-30`, ranged)?.details?.readReference).toBe("e1");
    for (const name of ["edit", "write", "bash", "eval", "ast_edit", "task"]) {
      expect(runOn([...earlier, assistant(call("m1", name, { path: FILE })), toolResult("m1", text("ok")), current], `${FILE}:20-30`, ranged)).toBeUndefined();
      // In the current read's own message, or after the earlier read in its message.
      expect(runOn([...earlier, assistant(call("m1", name), call("cur", "read", { path: `${FILE}:20-30` }))], `${FILE}:20-30`, ranged)).toBeUndefined();
      expect(runOn([assistant(call("e1", "read", { path: FILE }), call("m1", name)), toolResult("e1", text(full)), toolResult("m1", text("ok")), current], `${FILE}:20-30`, ranged)).toBeUndefined();
    }
    expect(runOn([...earlier, { type: "message", message: { role: "user", content: "go on" } }, current], `${FILE}:20-30`, ranged)).toBeUndefined();
    expect(runOn([...earlier, { type: "message", message: { role: "bashExecution", command: "sed -i x data.ts" } }, current], `${FILE}:20-30`, ranged)).toBeUndefined();
    expect(runOn([...earlier, { type: "compaction" }, current], `${FILE}:20-30`, ranged)).toBeUndefined();
    expect(runOn([...earlier, { type: "branch_summary" }, current], `${FILE}:20-30`, ranged)).toBeUndefined();
  });

  test("a pruned or failed newer read stops the search; a newer reference is skipped; another file is not a target", async () => {
    write(ROWS);
    const full = await sdkRead(FILE);
    const ranged = await sdkRead(`${FILE}:20-30`);
    const current = assistant(call("cur", "read", { path: `${FILE}:20-30` }));
    const older = [assistant(call("e1", "read", { path: FILE })), toolResult("e1", text(full))];
    const newer = (extra: Record<string, unknown>) => [assistant(call("e2", "read", { path: FILE })), toolResult("e2", text(full), extra)];
    for (const extra of [{ prunedAt: 1 }, { isError: true }]) {
      expect(runOn([...newer(extra), current], `${FILE}:20-30`, ranged)).toBeUndefined();
      // Its body is unknown, so it may show a newer state of the file than the older read.
      expect(runOn([...older, ...newer(extra), current], `${FILE}:20-30`, ranged)).toBeUndefined();
    }
    const reference = { details: { readReference: "e0", readReferenceBody: full } };
    expect(runOn([...newer(reference), current], `${FILE}:20-30`, ranged)).toBeUndefined();
    expect(runOn([...older, ...newer(reference), current], `${FILE}:20-30`, ranged)?.details?.readReference).toBe("e1");
    // Same rows, another path: not the same file.
    expect(runOn([assistant(call("e1", "read", { path: "other.ts" })), toolResult("e1", text(full)), current], `${FILE}:20-30`, ranged)).toBeUndefined();
  });

  test("a newer read that showed a changed file blocks falling back to an older read with the current body", async () => {
    write(ROWS);
    const full = await sdkRead(FILE);
    const ranged = await sdkRead(`${FILE}:20-30`);
    const tail = await sdkRead(`${FILE}:60-80`);
    write(ROWS.map((row, i) => (i === 24 ? row.replace("row", "rOw") : row)));
    const changed = await sdkRead(FILE);
    write(ROWS);
    const current = assistant(call("cur", "read", { path: `${FILE}:20-30` }));
    const older = [assistant(call("e1", "read", { path: FILE })), toolResult("e1", text(full))];
    // A -> B -> A: the newest read showed another snapshot.
    expect(runOn([...older, assistant(call("e2", "read", { path: FILE })), toolResult("e2", text(changed)), current], `${FILE}:20-30`, ranged)).toBeUndefined();
    // Another range of the same snapshot keeps the older read current.
    const sameSnapshot = [...older, assistant(call("e2", "read", { path: `${FILE}:60-80` })), toolResult("e2", text(tail)), current];
    expect(runOn(sameSnapshot, `${FILE}:20-30`, ranged)?.details?.readReference).toBe("e1");
    // Without a snapshot header a newer non-containing read may show a changed file.
    const rows = Array.from({ length: 40 }, (_, i) => `rule line ${i + 1} with some explanatory text`);
    const plain = [
      assistant(call("e1", "read", { path: "rule://guard" })),
      toolResult("e1", text(rows.join("\n"))),
      assistant(call("e2", "read", { path: "rule://guard:31-40" })),
      toolResult("e2", text(rows.slice(30).join("\n"))),
      assistant(call("cur", "read", { path: "rule://guard:10-30" })),
    ];
    expect(runOn(plain, "rule://guard:10-30", rows.slice(9, 30).join("\n"))).toBeUndefined();
  });

  test("the byte-identical path still works across unrelated calls, unlike subset matching", async () => {
    write(ROWS);
    const full = await sdkRead(FILE);
    const older = [assistant(call("e1", "read", { path: FILE })), toolResult("e1", text(full))];
    const current = assistant(call("cur", "read", { path: FILE }));
    const header = full.split("\n", 1)[0]!;
    expect(runOn([...older, current], FILE, full)?.content).toEqual(text(`${header}\nUnchanged since your last read of ${FILE}; that result above is current.`));
    for (const name of ["edit", "write", "bash", "todo", "lsp"]) {
      const branch = [...older, assistant(call("m1", name, { path: "other.ts" })), toolResult("m1", text("ok")), current];
      expect(runOn(branch, FILE, full)?.details?.readReference).toBe("e1");
      expect(runOn(branch, FILE, full + "\n")).toBeUndefined();
    }
  });

  test("context restores a reference whose live target was masked without prunedAt", async () => {
    write(ROWS);
    const full = await sdkRead(FILE);
    const ranged = await sdkRead(`${FILE}:20-30`);
    const masked = { role: "toolResult", toolCallId: "e1", content: text("[read result elided by shake]") };
    const subsetRef = { role: "toolResult", toolCallId: "cur", content: text("ref"), details: { readReference: "e1", readReferenceBody: ranged } };
    const exactRef = { role: "toolResult", toolCallId: "c2", content: text("ref"), details: { readReference: "e1", readReferenceBody: full } };
    expect(restoreOrphanedReferences([{ ...masked, content: text(full) }, subsetRef, exactRef])).toBeUndefined();
    const restored = restoreOrphanedReferences([masked, subsetRef, exactRef]);
    expect(restored?.[1]?.content).toEqual(text(ranged));
    expect(restored?.[2]?.content).toEqual(text(full));
    // A target that still has text but no longer contains the referenced rows, or lost its single text block.
    expect(restoreOrphanedReferences([{ ...masked, content: text(ranged) }, exactRef])?.[1]?.content).toEqual(text(full));
    expect(restoreOrphanedReferences([{ ...masked, content: [...text(full), { type: "image", data: "x", mimeType: "image/png" }] }, subsetRef])?.[1]?.content).toEqual(text(ranged));
  });

  test("no reference when the note would not be shorter than the body", () => {
    const rows = Array.from({ length: 40 }, (_, i) => `rule line ${i + 1} with some explanatory text`);
    const slice = rows.slice(9, 30).join("\n");
    const longPath = `rule://${"g".repeat(slice.length)}`;
    const branch = [assistant(call("e1", "read", { path: longPath })), toolResult("e1", text(rows.join("\n"))), assistant(call("cur", "read", { path: `${longPath}:10-30` }))];
    expect(slice.length).toBeGreaterThan(512);
    expect(runOn(branch, `${longPath}:10-30`, slice)).toBeUndefined();
  });

  test("reads not contiguously inside the earlier result keep their body", async () => {
    write(ROWS);
    const full = await sdkRead(FILE);
    const head = await sdkRead(`${FILE}:1-30`);
    const gapped = await sdkRead(`${FILE}:10-25,40-60`);
    expect(gapped).toContain("\n…\n");
    // A full read is not inside an earlier ranged read.
    expect(runOn([assistant(call("e1", "read", { path: `${FILE}:1-30` })), toolResult("e1", text(head)), assistant(call("cur", "read", { path: FILE }))], FILE, full)).toBeUndefined();
    // A multi-range read with a gap row is not one contiguous slice.
    expect(runOn([assistant(call("e1", "read", { path: FILE })), toolResult("e1", text(full)), assistant(call("cur", "read", { path: `${FILE}:10-25,40-60` }))], `${FILE}:10-25,40-60`, gapped)).toBeUndefined();
    // A header-less read never matches a hashline result.
    const plain = full.split("\n").slice(1).join("\n");
    expect(runOn([assistant(call("e1", "read", { path: FILE })), toolResult("e1", text(full)), assistant(call("cur", "read", { path: `${FILE}:raw` }))], `${FILE}:raw`, plain)).toBeUndefined();
  });

  test("an unnumbered subset reports its line positions in the earlier result", () => {
    const rows = Array.from({ length: 40 }, (_, i) => `12:34:56 rule line ${i + 1} with some explanatory text`);
    const earlier = rows.join("\n");
    const slice = rows.slice(9, 30).join("\n");
    const branch = [assistant(call("e1", "read", { path: "rule://guard" })), toolResult("e1", text(earlier)), assistant(call("cur", "read", { path: "rule://guard:10-30" }))];
    const result = runOn(branch, "rule://guard:10-30", slice);
    expect(result?.content).toEqual(text("Already present in your earlier read of rule://guard above (lines 10-30); unchanged."));
    expect(result?.details).toEqual({ totalLines: 80, readReference: "e1", readReferenceBody: slice });
    expect(runOn(branch, "rule://guard:10-30", slice + "\n\n")).toBeUndefined();
  });
});
