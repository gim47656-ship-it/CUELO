import { expect, test } from "bun:test";
import { mkdtemp, readFile, unlink, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCompactionV2RequestFromBody } from "@oh-my-pi/pi-agent-core/compaction/compaction-v2-streaming";
import { createInitialAssistantMessage } from "@oh-my-pi/pi-ai/providers/assistant-stream";
import { buildTransformedCodexRequestBody } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { outputMeta, postProcessToolResult } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { OutputSink } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";

const cwd = process.cwd();
const loaded = await loadExtensions([import.meta.resolveSync("../compact-tool-output.ts")], cwd);
const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, cwd, SessionManager.inMemory(cwd), {} as never);
const model = getBundledModel<"openai-codex-responses">("openai-codex", "gpt-6.3-astra");
runner.initialize(loaded.runtime, { getModel: () => model } as never);
runner.onError(error => { throw new Error(error.error); });
const input = { command: "bun test" };
const event = { type: "tool_result", toolCallId: "call_1", toolName: "bash", isError: false, input } as const;
const content = (text: string) => [{ type: "text" as const, text }];
const status = "\n\nCommand exited with code 0";
const warning = "warning: retrying temporary worker connection\r\n";
const block = "request: retry\n  at worker.ts:53\n  at pool.ts:11\n";

// Decode exactly what the marker tells the reader, independently of the run finder.
function expand(text: string) {
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    const match = /^\[repeat previous (\d+) line\(s\) (\d+) more times; original: local:\/\/7.log:raw\]$/.exec(line);
    if (!match) lines.push(line);
    else {
      const previous = lines.slice(-Number(match[1]));
      for (let i = 0; i < Number(match[2]); i++) lines.push(...previous);
    }
  }
  return lines.join("\n");
}

async function payloads(text: string) {
  const call = createInitialAssistantMessage(model.api, model.provider, model.id);
  call.content.push({ type: "toolCall", id: event.toolCallId, name: "bash", arguments: input });
  call.stopReason = "toolUse";
  const body = await buildTransformedCodexRequestBody(model, { messages: [call, {
    role: "toolResult", toolCallId: event.toolCallId, toolName: "bash", content: content(text), isError: false, timestamp: 1,
  }] }, { reasoning: "high" });
  const compact = buildCompactionV2RequestFromBody(model, body);
  return [JSON.stringify(body.input), JSON.stringify(compact.body.input)];
}

test("SDK: one complete spill, independent head/tail runs and smaller Codex and V2 inputs", async () => {
  expect(loaded.errors).toEqual([]);
  expect([...loaded.extensions[0]!.handlers.keys()]).toEqual(["tool_result"]);
  const dir = await mkdtemp(join(tmpdir(), "compact-output-"));
  const path = join(dir, "7.log");
  try {
    const raw = "START\n" + warning.repeat(100) + "ERROR retained first\n" + block.repeat(2200) + "ERROR retained last\n" + warning.repeat(100) + "END\n";
    const sink = new OutputSink({ allocateArtifact: async () => ({ id: "7", path }), headBytes: 16000 });
    sink.push(raw);
    const summary = await sink.dump();
    // The SDK normalizes CRLF on capture. The extension must preserve those stored bytes verbatim.
    const stored = await readFile(path, "utf8");
    expect(stored).toBe(raw.replaceAll("\r\n", "\n"));
    const meta = outputMeta().truncationFromSummary(summary, { direction: "tail" }).get();
    expect(meta?.truncation?.direction).toBe("middle");
    const source = await postProcessToolResult({ content: content(summary.output + status), details: { exitCode: 0, meta } }, "bash");
    const original = source.content[0]!;
    if (original.type !== "text") throw new Error("Missing SDK text");
    const before = original.text;
    const result = await runner.emitToolResult({ ...event, content: source.content, details: source.details });
    expect(result?.isError).toBe(false);
    expect(result?.details).toEqual(source.details);
    const first = result?.content?.[0];
    if (first?.type !== "text") throw new Error("Missing compressed preview");
    expect(original.text).toBe(before);
    expect(expand(first.text)).toBe(before);
    expect(await readFile(path, "utf8")).toBe(stored);
    for (const item of ["START", "ERROR retained first", "elided", "ERROR retained last", "END", status, "Read local://7.log for full output", "local://7.log:raw"]) {
      expect(first.text).toContain(item);
    }
    const base = await payloads(before);
    const folded = await payloads(first.text);
    for (const [index, serialized] of folded.entries()) {
      expect(serialized).toContain("ERROR retained last");
      expect(serialized.length).toBeLessThan(base[index]!.length / 4);
    }
    console.log("preview, Codex, V2 (chars):", [before.length, ...base.map(s => s.length)], "->", [first.text.length, ...folded.map(s => s.length)]);
  } finally {
    if (await Bun.file(path).exists()) await unlink(path);
    await rmdir(dir);
  }
});

const truncation = { artifactId: "7" };
const details = { exitCode: 0, meta: { truncation } };
const footer = status + "\n\n[Showing lines 100-400 of 400. Read local://7.log for full output]";
const body = warning.repeat(60) + block.repeat(74) + "request: retry\n  at worker.ts:53\n";
const sample = { ...event, details, content: content(body + footer) };

test("exact count, partial block, no stale reference or second folding", async () => {
  const result = await runner.emitToolResult(sample);
  const first = result?.content?.[0];
  if (first?.type !== "text") throw new Error("Missing compressed preview");
  expect(first.text).toContain("1 line(s) 59 more times");
  expect(first.text).toContain("3 line(s) 73 more times");
  expect(expand(first.text)).toBe(body + footer);
  expect(await runner.emitToolResult({ ...sample, content: [first] })).toBeUndefined();
  expect(await runner.emitToolResult({ ...sample, details: { exitCode: 0, meta: { truncation: { artifactId: "8" } } } })).toBeUndefined();
});

test("no unbacked, failed, raw, nested, async, sensitive, anchored, mixed or unique output is rewritten", async () => {
  for (const change of [
    { toolName: "read", input: { path: "local://7.log:raw" } }, { input: { command: "cat local://7.log:raw" } },
    { parentToolCallId: "eval" }, { isError: true }, { details: undefined }, { details: { exitCode: 0 } },
    ...[{ exitCode: 1 }, { timedOut: true }, { outputIncomplete: true }, { async: {} }, { service: {} }, { backgroundJobs: [{}] },
      { meta: { truncation, artifactError: "write" } }, { meta: { truncation: { ...truncation, artifactElidedBytes: 1 } } },
      { meta: { truncation, limits: { columnTruncated: {} } } }].map(override => ({ details: { ...details, ...override } })),
    { content: content(body) }, { content: [...sample.content, ...content("extra")] }, { content: content("[a.ts#1234]\n" + body + footer) },
    { content: content(body + "password=example" + footer) }, { content: content(Array.from({ length: 2000 }, (_, i) => `step ${i}`).join("\n") + footer) },
  ]) expect(await runner.emitToolResult({ ...sample, ...change })).toBeUndefined();
});
