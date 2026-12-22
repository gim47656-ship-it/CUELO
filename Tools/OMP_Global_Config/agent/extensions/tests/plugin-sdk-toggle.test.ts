import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

// Real SDK load/bind proves shared session event-bus composition, independent of factory mocks.
test("SDK plugin loading and single-disable isolation for the bundled tool plugins", async () => {
  const ids = ["tool-recovery-hint", "todo-language"];
  // todo-language appends kind counts beside the agent folder; keep them out of the repository.
  const eventsDir = await mkdtemp(join(tmpdir(), "todo-language-events-"));
  const previousEventsPath = process.env.CUELO_TODO_LANGUAGE_EVENTS_PATH;
  process.env.CUELO_TODO_LANGUAGE_EVENTS_PATH = join(eventsDir, "events.jsonl");
  try {
  for (const disabled of [undefined, ...ids]) {
    const paths = ids.filter(id => id !== disabled).map(id => new URL(`../../cuelo-plugins/${id}/index.ts`, import.meta.url).pathname);
    const loaded = await loadExtensions(paths, process.cwd());
    expect(loaded.errors).toEqual([]);
    const session = SessionManager.inMemory(process.cwd());
    const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, process.cwd(), session, {} as never);
    runner.onError(error => { throw new Error(error.error); });
    await runner.emit({ type: "session_start" });
    await runner.emitInput("코드 확인", undefined, "rpc");
    const todo = await runner.emitToolCall({ type: "tool_call", toolName: "todo", toolCallId: "todo", input: { op: "init", items: ["確認する"] } });
    const recovery = await runner.emitToolResult({ type: "tool_result", toolName: "eval", toolCallId: "eval", input: {}, isError: true, details: undefined, content: [{ type: "text", text: "ENOBUFS" }] });
    expect(todo?.block === true).toBe(disabled !== "todo-language");
    expect(JSON.stringify(recovery ?? {}).includes("[다시 하는 법]")).toBe(disabled !== "tool-recovery-hint");
    console.log(`SDK toggle ${disabled ?? "all-enabled"}: isolated behavior observed`);
    await runner.emit({ type: "session_shutdown" });
  }
  } finally {
    if (previousEventsPath === undefined) delete process.env.CUELO_TODO_LANGUAGE_EVENTS_PATH;
    else process.env.CUELO_TODO_LANGUAGE_EVENTS_PATH = previousEventsPath;
    await rm(eventsDir, { recursive: true, force: true });
  }
});
