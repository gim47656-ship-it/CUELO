import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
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

// The shipped profile loads this extension, and the two guards the user restored on 2026-11-29 after the
// 11-28 slimming disabled them (missing todos, untranslated English) stay enabled.
test("managed config keeps read-dedupe, todo-nudge and korean-reply-guard enabled with todo reminders on", async () => {
  const config = Bun.YAML.parse(await Bun.file(new URL("../../config.yml", import.meta.url)).text()) as {
    disabledExtensions?: string[]; todo?: { reminders?: boolean };
  };
  const disabled = config.disabledExtensions ?? [];
  for (const id of ["read-dedupe", "todo-nudge", "korean-reply-guard"]) expect(disabled).not.toContain(`extension-module:${id}`);
  expect(config.todo?.reminders).not.toBe(false);
});
