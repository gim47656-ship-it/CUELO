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
  const { cfgTodoMidRunNudges, cfgTodoReminders } = await import(coreUrl("tools/settings.ts"));
  const { cfgTtsrBuiltinRules } = await import(coreUrl("export/ttsr-settings.ts"));
  const settings = await Settings.loadReadOnly({ agentDir: managed, cwd: root });
  assert.equal(cfgTodoMidRunNudges.get(settings), "off");
  assert.equal(cfgTodoReminders.get(settings), false);
  assert.equal(cfgTtsrBuiltinRules.get(settings), false);
  const entries = await labExtensionEntries(managed);
  const offPlugins = ["scan-nudge", "recheck-hint", "test-weakening-watch", "requirement-carry", "goal-budget-hint",
    "scratch-dependency-hint", "tool-recovery-hint", "unreaped-jobs", "screen-fast-path", "todo-language"];
  for (const id of offPlugins) assert.ok(!entries.some(entry => entry.id === id), id);
  for (const id of ["goal-lane", "argon-preflight", "errexit-reset", "vm-memory-guard"]) {
    assert.ok(entries.some(entry => entry.id === id), id);
  }
  const paths = await discoverSessionExtensionPaths({ additionalExtensionPaths: entries.map(entry => entry.path) }, root, settings);
  const offExtensions = ["todo-nudge", "korean-reply-guard", "edit-lessons", "helper-model-report-guard",
    "steering-reply-gate", "report-chart-guard", "docmap-route", "draft-coverage"];
  for (const id of offExtensions) assert.ok(!paths.some((path: string) => path.endsWith(`/${id}.ts`)), id);
  for (const id of ["cross-review", "jev-runtime", "slop-gate", "secret-path-guard", "ask-autoselect-guard"]) {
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
    assert.equal(requests, 2, "no reminder-driven continuation");
    const messages = session.messages as { role: string; customType?: string; content?: unknown }[];
    assert.ok(!messages.some(message =>
      message.role === "custom" && (message.customType === "mid-run-todo-nudge" || message.customType === "todo-nudge")
      || message.role === "developer" && JSON.stringify(message.content).includes("incomplete todo item(s)")));
    console.log("Managed TODO turn: 13 writes, 2 model requests, no reminder or continuation");
  } finally {
    await session.dispose();
    session.modelRegistry.authStorage.close();
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
