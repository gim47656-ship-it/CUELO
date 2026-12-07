// Run against OMP_CORE_PATCH_TARGET: managed extension loading and a local TODO turn.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { AssistantMessage, ToolCall } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { labExtensionEntries } from "../../../lib/plugin-lab";

const core = process.env.OMP_CORE_PATCH_TARGET;
assert.ok(core, "OMP_CORE_PATCH_TARGET is required");
const managed = resolve(import.meta.dir, "../agent");
// config.yml is private and absent from the public mirror; this test checks the managed profile it defines.
if (!existsSync(join(managed, "config.yml"))) {
  console.log("Managed profile defaults: skipped (no private config.yml in the public mirror)");
  process.exit(0);
}
const root = await mkdtemp(join(tmpdir(), "cuelo-todo-nudge-"));
const agentDir = join(root, "agent");
try {
  // Resolve the explicitly selected SDK rather than the checkout's default import target.
  const coreUrl = (file: string) => pathToFileURL(resolve(core, "src", file)).href;
  await mkdir(agentDir);
  await symlink(join(managed, "extensions"), join(agentDir, "extensions"), "junction");
  const { setAgentDir } = await import(coreUrl("../../pi-utils/src/dirs.ts"));
  setAgentDir(agentDir);
  const { createAgentSession, discoverSessionExtensionPaths } = await import(coreUrl("sdk.ts"));
  const { Settings } = await import(coreUrl("config/settings.ts"));
  const { cfgTodoMidRunNudges, cfgTodoReminders, cfgTodoRemindersMax } = await import(coreUrl("tools/settings.ts"));
  const { cfgTtsrBuiltinRules } = await import(coreUrl("export/ttsr-settings.ts"));
  const settings = await Settings.loadReadOnly({ agentDir: managed, cwd: root });
  assert.equal(cfgTodoMidRunNudges.get(settings), "off");
  assert.equal(cfgTodoReminders.get(settings), true);
  assert.equal(cfgTtsrBuiltinRules.get(settings), false);
  const entries = await labExtensionEntries(managed);
  const offPlugins = ["scan-nudge", "recheck-hint", "test-weakening-watch", "requirement-carry", "goal-budget-hint",
    "unreaped-jobs", "screen-fast-path"];
  for (const id of offPlugins) assert.ok(!entries.some(entry => entry.id === id), id);
  for (const id of ["goal-lane", "argon-preflight", "errexit-reset", "vm-memory-guard", "todo-language",
    "tool-recovery-hint", "scratch-dependency-hint"]) {
    assert.ok(entries.some(entry => entry.id === id), id);
  }
  const paths = await discoverSessionExtensionPaths({ additionalExtensionPaths: entries.map(entry => entry.path) }, root, settings);
  const offExtensions = ["edit-lessons",
    "steering-reply-gate", "report-chart-guard", "docmap-route", "draft-coverage"];
  for (const id of offExtensions) assert.ok(!paths.some((path: string) => path.endsWith(`/${id}.ts`)), id);
  // helper-model-report-guard is on again (user decision 2026-12-07, config.yml disabledExtensions).
  for (const id of ["todo-nudge", "korean-reply-guard", "cross-review", "jev-runtime", "slop-gate", "secret-path-guard", "ask-autoselect-guard", "helper-model-report-guard"]) {
    assert.ok(paths.some((path: string) => path.endsWith(`/${id}.ts`)), id);
  }
  console.log(`Managed loader: excluded ${offExtensions.length} extensions and ${offPlugins.length} plugins; retained guard/tool paths`);
  const { initializeExtensions } = await import(coreUrl("modes/runtime-init.ts"));
  const { createAssistantMessageEventStream } = await import(coreUrl("../../pi-ai/src/utils/event-stream.ts"));
  const { getBundledModel } = await import(coreUrl("../../pi-catalog/src/models.ts"));
  const bundled = getBundledModel("openai", "gpt-4o-mini");
  assert.ok(bundled, "bundled fixture model");
  const model = { ...bundled, baseUrl: "http://127.0.0.1:9" };
  const writes: boolean[] = [];
  const { session } = await createAgentSession({
    cwd: root, agentDir, model, getApiKey: () => "synthetic-fixture-only",
    extensions: [(pi: ExtensionAPI) => {
      pi.on("tool_result", event => {
        if (event.toolName === "write") writes.push(event.isError);
      });
    }],
    settings: Settings.isolated({
      "todo.reminders": cfgTodoReminders.get(settings), "todo.midRunNudges": cfgTodoMidRunNudges.get(settings),
      "ttsr.builtinRules": cfgTtsrBuiltinRules.get(settings), "tools.approvalMode": "yolo", "compaction.enabled": false,
    }),
    toolNames: ["todo", "write"], disableExtensionDiscovery: true, enableMCP: false, enableLsp: false,
    skipPythonPreflight: true, bindProcessState: false, skills: [], rules: [], contextFiles: [],
  });
  // Prompt preflight validates registry credentials before the synthetic stream runs.
  session.modelRegistry.authStorage.keys.setConfig("openai", "synthetic-fixture-only");
  try {
    const errors: unknown[] = [];
    await initializeExtensions(session, {
      reportSendError: (_action: string, error: unknown) => errors.push(error),
      reportRuntimeError: (error: unknown) => errors.push(error),
    });
    session.setTodoPhases([{ name: "Plan", tasks: [{ content: "Keep tracking", status: "in_progress" }] }]);
    let requests = 0;
    let call = 0;
    session.agent.streamFn = () => {
      const stream = createAssistantMessageEventStream();
      const count = requests++ === 0 ? 13 : 0;
      const tools: ToolCall[] = Array.from({ length: count }, () => ({
        type: "toolCall", name: "write", id: `write-${++call}`,
        arguments: { path: `result-${call}.txt`, content: "fixture\n" },
      }));
      const message: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        content: tools.length ? tools : [{ type: "text", text: "Fixture done." }],
        stopReason: tools.length ? "toolUse" : "stop",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message });
        tools.forEach((toolCall, contentIndex) => stream.push({ type: "toolcall_end", toolCall, contentIndex, partial: message }));
        stream.push({ type: "done", reason: message.stopReason, message });
        stream.end(message);
      });
      return stream;
    };
    await session.prompt("Write the fixture files and stop without marking the TODO done.");
    await session.waitForRunEnd();
    assert.deepEqual(errors, []);
    assert.equal(writes.length, 13);
    assert.ok(writes.every(isError => !isError));
    // One completion reminder continues the turn; the core stays silent until the agent makes progress.
    assert.equal(requests, 3, "one completion reminder for a turn stopped with open todos");
    const messages = session.messages as { role: string; customType?: string; content?: unknown }[];
    assert.ok(!messages.some(message => message.role === "custom" && message.customType === "mid-run-todo-nudge"));
    assert.ok(messages.some(message => JSON.stringify(message.content ?? "").includes("incomplete todo item(s)")));
    console.log("Managed TODO turn: 13 writes, 1 completion reminder, no mid-run nudge");
  } finally {
    await session.dispose();
    session.modelRegistry.authStorage.close();
  }
  // 2026-11-29: the restored extension delivers one todo-init reminder to the model for
  // multistep work (five non-read calls across three kinds) that starts without a list.
  const { default: todoNudge } = await import("../agent/extensions/todo-nudge");
  const { session: nudged } = await createAgentSession({
    cwd: root, agentDir, model, getApiKey: () => "synthetic-fixture-only", extensions: [todoNudge],
    settings: Settings.isolated({ "todo.reminders": true, "todo.midRunNudges": "off", "tools.approvalMode": "yolo", "compaction.enabled": false }),
    toolNames: ["todo", "write", "bash", "wait"], disableExtensionDiscovery: true, enableMCP: false, enableLsp: false,
    skipPythonPreflight: true, bindProcessState: false, skills: [], rules: [], contextFiles: [],
  });
  nudged.modelRegistry.authStorage.keys.setConfig("openai", "synthetic-fixture-only");
  try {
    await initializeExtensions(nudged, { reportSendError: () => {}, reportRuntimeError: () => {} });
    const seen: boolean[] = [];
    let id = 0;
    nudged.agent.streamFn = (_model: unknown, context: { messages: unknown[] }) => {
      seen.push(JSON.stringify(context.messages).includes("todo 를 init"));
      const stream = createAssistantMessageEventStream();
      const steps: [string, Record<string, unknown>][] = seen.length === 1
        ? [["write", { path: "a.txt", content: "a\n" }], ["bash", { command: "true" }], ["wait", {}], ["write", { path: "b.txt", content: "b\n" }], ["bash", { command: "true" }]]
        : [];
      const tools: ToolCall[] = steps.map(([name, args]) => ({ type: "toolCall", name, id: `step-${++id}`, arguments: args }));
      const message: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        content: tools.length ? tools : [{ type: "text", text: "Fixture done." }], stopReason: tools.length ? "toolUse" : "stop",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message });
        tools.forEach((toolCall, contentIndex) => stream.push({ type: "toolcall_end", toolCall, contentIndex, partial: message }));
        stream.push({ type: "done", reason: message.stopReason, message });
        stream.end(message);
      });
      return stream;
    };
    const text = "첫째를 조사하고, 둘째를 수정하고, 셋째를 검증해줘";
    await nudged.extensionRunner!.emitInput(text, [], "interactive");
    await nudged.prompt(text);
    await nudged.waitForRunEnd();
    assert.deepEqual(seen, [false, true], "the init reminder reaches the next model request");
    const nudges = (nudged.messages as { role: string; customType?: string }[]).filter(m => m.role === "custom" && m.customType === "todo-nudge");
    assert.equal(nudges.length, 1, "one todo-nudge per request");
    console.log("Managed init reminder: delivered once to the model after the fifth non-read call");
  } finally {
    await nudged.dispose();
    nudged.modelRegistry.authStorage.close();
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
