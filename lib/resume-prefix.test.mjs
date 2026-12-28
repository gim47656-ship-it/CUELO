import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { buildTransformedCodexRequestBody } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { markPerCallContextMessage } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { PersistentThinking } from "@oh-my-pi/pi-coding-agent/session/persistent-thinking";
import { createAgentSession, ModelRegistry, SessionManager, Settings } from "@oh-my-pi/pi-coding-agent";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as subject from "./rpc-manager.ts";
import { resumePrefixFixture } from "./test-resume-prefix.mjs";
import { keepResumedHead } from "./harness-contracts/resumed-head.ts";
import { getPresetFromTools, getToolNamesForPreset } from "./tool-presets.ts";
import { sentText } from "../Tools/OMP_Global_Config/agent/extensions/lib/sent-text.ts";
import persistentReplay from "../Tools/OMP_Global_Config/agent/extensions/persistent-replay.ts";

const { model, fixture, capture } = resumePrefixFixture({ AuthStorage, getBundledModel, streamAnthropic, createAgentSession, ModelRegistry, Settings });
const hash = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const blocks = (prompt) => prompt.map((text, index) => ({ index, label: text.split("\n", 1)[0].slice(0, 48), hash: hash(text) }));

async function reload(f, session, reply, extra = {}, cacheWrite = 0) {
  // Persist a successful reply carrying the captured provider controls.
  const manager = session.sessionManager;
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "fixture request" }], timestamp: 1 });
  manager.appendMessage({
    role: "assistant", content: [{ type: "text", text: "fixture reply" }],
    api: model.api, provider: model.provider, model: model.id, timestamp: cacheWrite ? Date.now() : 2,
    stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    requestControls: { ...reply.controls, messageIndex: 1 },
  });
  manager.appendCustomEntry("session_exit", { reason: "idle" });
  await manager.flush();
  const file = manager.getSessionFile();
  await session.dispose();
  return f.create(await SessionManager.open(file), extra);
}

for (const goalActive of [true, false]) {
  test(`reload preserves declared order with a ${goalActive ? "selected" : "paused"} goal`, async (t) => {
    const f = await fixture(t);
    const before = await f.create(SessionManager.create(f.cwd, join(f.root, "sessions")));
    await before.setActiveToolsByName(["read", "bash", "goal"]);
    if (!goalActive) {
      // The definition was sent while goal mode was active, then withdrawn.
      const first = await capture(before);
      before.agent.replaceMessages([{ role: "user", content: "fixture request", timestamp: 1 }, {
        ...before.agent.state.messages.at(-1), stopReason: "stop", errorMessage: undefined,
        content: [{ type: "text", text: "fixture reply" }], requestControls: { ...first.controls, messageIndex: 1 },
      }]);
      await before.setActiveToolsByName(["read", "bash"]);
    }
    const previous = await capture(before);
    const resumed = await reload(f, before, previous);
    await subject.restoreRpcSessionTools(resumed);
    const next = await capture(resumed);
    assert.deepEqual(next.controls.tools.declared, previous.controls.tools.declared);
    assert.deepEqual(next.controls.tools.active, previous.controls.tools.active);
    assert.deepEqual(next.payload.tools, previous.payload.tools);
    console.log(JSON.stringify({ goalActive, before: blocks(previous.prompt), after: blocks(next.prompt) }));
    if (goalActive) assert.deepEqual(blocks(next.prompt), blocks(previous.prompt));
  });
}

// Every CUELO session has extensions that extend the system prompt, which is what made core give up a held head.
const release = (words) => ({
  extensions: [(pi) => {
    const sent = sentText(pi);
    pi.on("before_agent_start", (event, ctx) => ({
      systemPrompt: [...event.systemPrompt, ...sent(ctx, "fixture", [`${words} fixture text`])],
    }));
  }],
  customTools: [{ name: "fixture_tool", label: "Fixture", description: `${words} fixture text`,
    parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: {} }) }],
});
const words = ({ payload }) => ["tools", "system"].map((part) => /(\w+) fixture text/.exec(JSON.stringify(payload[part]))?.[1]);

const bind = session => initializeExtensions(session, {
  reportSendError: (_action, error) => { throw error; },
  reportRuntimeError: error => { throw error; },
});

for (const [name, { warm, moved, sent, cli }] of Object.entries({
  "leaves a cached conversation's prefix alone": { warm: true, sent: ["Old", "Old"] },
  "leaves the same prefix alone on a CLI resume without the app": { warm: true, cli: true, sent: ["Old", "Old"] },
  "refreshes both on a mode switch": { warm: true, moved: "mode", sent: ["New", "New"] },
  "refreshes both when the session forces a new head": { warm: true, moved: "fold", sent: ["New", "New"] },
  "does not suppress a message-layer rewrite": { warm: true, moved: "message", sent: ["New", "Old"] },
  "reaches a conversation whose cache is cold": { sent: ["New", "New"] },
})) {
  test(`a release that rewords a tool and guidance ${name}`, async (t) => {
    const f = await fixture(t);
    const before = await f.create(SessionManager.create(f.cwd, join(f.root, "sessions")), release("Old"));
    await bind(before);
    const previous = await capture(before, { prepareTurn: true });
    assert.deepEqual(words(previous), ["Old", "Old"]);
    const resumed = await reload(f, before, previous, release("New"), warm ? 9000 : 0);
    if (!cli) {
      keepResumedHead(resumed);
      await subject.restoreRpcSessionTools(resumed);
    }
    await bind(resumed);
    if (moved === "message") resumed.notePrefixRewrite();
    if (moved === "mode") await resumed.setActiveToolsByName(resumed.getActiveToolNames(), { modeSwitch: true });
    if (moved === "fold") await resumed.forceHeadFold();
    const next = await capture(resumed, { prepareTurn: true });
    assert.deepEqual(words(next), sent);
    if (sent[0] === "New") return;
    assert.deepEqual(next.payload.tools, previous.payload.tools);
    assert.deepEqual(next.payload.system, previous.payload.system);
  });
}

for (const scenario of ["resume", "different anchor", "different clock text", "reasoning off", "ordinary"]) {
  test(`Codex historical clocks after a restart: ${scenario}`, async (t) => {
    const f = await fixture(t);
    const codex = getBundledModel("openai-codex", "gpt-6.3-astra");
    const create = async manager => {
      const session = await f.create(manager, { model: codex, thinkingLevel: scenario === "ordinary" ? "high" : "persistent", extensions: [persistentReplay] });
      await bind(session);
      return session;
    };
    const manager = SessionManager.create(f.cwd, join(f.root, "sessions"));
    const first = await create(manager);
    const sessionId = first.sessionId;
    const start = Date.now() - 20_000;
    const messages = [];
    const transient = { role: "developer", content: "this call only", timestamp: start };
    markPerCallContextMessage(transient);
    const submit = (clock, run, time, options = { reasoning: "persistent" }) =>
      clock.transform({ messages: [...messages, transient] }, codex, { sessionId, ...options }, run, time);
    const uninterrupted = new PersistentThinking({ root: true });
    for (const delta of [0, 3000]) {
      const time = start + delta;
      const user = { role: "user", content: `fixture ${delta}`, timestamp: time };
      messages.push(user);
      manager.appendMessage(user);
      assert.deepEqual(submit(first.persistentThinking, start, time + 1), submit(uninterrupted, start, time + 1));
      const reply = {
        role: "assistant", api: codex.api, provider: codex.provider, model: codex.id, timestamp: time + 50,
        content: [{ type: "text", text: "received" }], stopReason: "stop",
        usage: { input: 1, output: 1, cacheRead: 9000, cacheWrite: 0, totalTokens: 9002, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      messages.push(reply);
      manager.appendMessage(reply);
    }
    await first.extensionRunner.emit({ type: "session_shutdown", reason: "shutdown" });
    const file = manager.getSessionFile();
    await manager.flush();
    await first.dispose();
    const reopened = await SessionManager.open(file);
    const snapshot = reopened.getBranchView().findLast(e => e.customType === "cuelo-codex-clocks");
    if (scenario === "ordinary") {
      assert.equal(snapshot, undefined);
      await reopened.close();
      return;
    }
    assert.ok(snapshot);
    assert.doesNotMatch(JSON.stringify(snapshot.data), /fixture|received|deadline|Persistent mode/);
    if (scenario === "different clock text") {
      const changed = structuredClone(snapshot.data);
      changed.ticks[1][5] = "wrong";
      reopened.appendCustomEntry(snapshot.customType, changed);
    }
    const resumed = await create(reopened);
    if (scenario === "different anchor") messages[2] = { ...messages[2], timestamp: start + 4000 };
    messages.push({ role: "user", content: "resume", timestamp: start + 6000 });
    const options = { reasoning: "persistent", forceReasoningOff: scenario === "reasoning off" };
    const wire = clock => buildTransformedCodexRequestBody(codex, submit(clock, start + 6000, start + 6001, options), { sessionId, ...options });
    const body = await wire(resumed.persistentThinking);
    const fresh = await wire(new PersistentThinking({ root: true }));
    if (scenario === "resume") {
      assert.notDeepEqual(body.input, fresh.input);
      assert.deepEqual(body, await wire(uninterrupted));
    } else assert.deepEqual(body, fresh);
  });
}

test("cold RPC resume preserves the default selection including a mounted command", async (t) => {
  const f = await fixture(t);
  const command = "fixture_command";
  const options = {
    settings: Settings.isolated({ "tools.commands": true, "memory.backend": "off", "skills.enabled": false, "dev.autoqa": false }),
    customTools: [{ name: command, label: "Fixture command", description: "Fixture command", loadMode: "discoverable",
      parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: {} }) }],
  };
  const before = await f.create(SessionManager.create(f.cwd, join(f.root, "sessions")), options);
  assert.ok(before.getMountedToolCommandNames().includes(command), "the command must be mounted, not declared to the provider");
  assert.ok(before.getToolByName(command));
  const previous = await capture(before);
  const enabled = [...before.getEnabledToolNames()].sort();
  const resumed = await reload(f, before, previous, options);
  await subject.restoreRpcSessionTools(resumed);
  assert.deepEqual([...resumed.getEnabledToolNames()].sort(), enabled);
  assert.ok(resumed.getMountedToolCommandNames().includes(command));
  assert.deepEqual((await capture(resumed)).controls.tools.active, previous.controls.tools.active);
});

test("cold RPC resume keeps a coding command the startup preset left out off", async (t) => {
  const f = await fixture(t);
  const options = { settings: Settings.isolated({ "tools.commands": true, "memory.backend": "off", "skills.enabled": false, "dev.autoqa": false }) };
  const before = await f.create(SessionManager.create(f.cwd, join(f.root, "sessions")), options);
  assert.ok(before.getMountedToolCommandNames().includes("glob"), "glob must start as a mounted command");
  const preset = ["read", "bash", "edit", "write"];
  await before.setActiveToolsByName(subject.withExtensionTools(before, preset));
  before.sessionManager.appendCustomEntry("cuelo-startup-preset", preset);
  const previous = await capture(before);
  const enabled = [...before.getEnabledToolNames()].sort();
  assert.ok(!enabled.includes("glob"));
  const resumed = await reload(f, before, previous, options);
  await subject.restoreRpcSessionTools(resumed);
  assert.deepEqual([...resumed.getEnabledToolNames()].sort(), enabled);
  // The eval description lists the enabled names, so a stray one rewrites the whole cached conversation.
  assert.deepEqual((await capture(resumed)).payload.tools, previous.payload.tools);
});

test("the tool picker reads full while glob is mounted as a command", async (t) => {
  const f = await fixture(t);
  const options = { settings: Settings.isolated({ "tools.commands": true, "memory.backend": "off", "skills.enabled": false, "dev.autoqa": false }) };
  const session = await f.create(SessionManager.create(f.cwd, join(f.root, "sessions")), options);
  const wrapper = new subject.AgentSessionWrapper(session, new EventBus());
  for (const preset of ["full", "default"]) {
    await session.setActiveToolsByName(subject.withExtensionTools(session, getToolNamesForPreset(preset)));
    assert.equal(session.getMountedToolCommandNames().includes("glob"), preset === "full");
    assert.equal(getPresetFromTools(await wrapper.send({ type: "get_tools" })), preset);
  }
});

test("fresh sessions and explicit startup presets bypass recorded replay", async (t) => {
  const f = await fixture(t);
  const session = await f.create(SessionManager.inMemory(f.cwd));
  const stream = session.agent.streamFn;
  const active = session.getEnabledToolNames();
  assert.equal(await subject.restoreRpcSessionTools(session), undefined);
  assert.equal(session.agent.streamFn, stream);
  const before = await capture(session);
  assert.equal(await subject.restoreRpcSessionTools(session, []), undefined);
  const after = await capture(session);
  assert.deepEqual(after.payload.tools, before.payload.tools);
  assert.deepEqual(session.getEnabledToolNames(), active);
});

test("an already-dropped goal stays dropped and explicit set_tools disables seeding", async (t) => {
  const f = await fixture(t);
  const session = await f.create(SessionManager.create(f.cwd, join(f.root, "sessions")));
  await session.setActiveToolsByName(["read", "bash"]);
  const previous = await capture(session);
  const resumed = await reload(f, session, previous);
  const stop = await subject.restoreRpcSessionTools(resumed);
  assert.deepEqual((await capture(resumed)).controls.tools, previous.controls.tools);
  const wrapper = new subject.AgentSessionWrapper(resumed, { on: () => () => {} }, stop);
  await wrapper.send({ type: "set_tools", toolNames: [] });
  assert.deepEqual((await capture(resumed)).payload.tools ?? [], []);
});

test("resume seeding does not leak into an in-place new session", async (t) => {
  const f = await fixture(t);
  const session = await f.create(SessionManager.create(f.cwd, join(f.root, "sessions")));
  await session.setActiveToolsByName(["read", "bash", "goal"]);
  const resumed = await reload(f, session, await capture(session));
  await subject.restoreRpcSessionTools(resumed);
  await resumed.newSession();
  await resumed.setActiveToolsByName(["read", "bash"]);
  const fresh = await f.create(SessionManager.inMemory(f.cwd));
  await fresh.setActiveToolsByName(["read", "bash"]);
  assert.deepEqual((await capture(resumed)).controls.tools, (await capture(fresh)).controls.tools);
});

for (const mode of ["goal_paused", "goal"]) {
  test(`a persisted ${mode} after the last reply wins over its active tools`, async (t) => {
    const f = await fixture(t);
    const session = await f.create(SessionManager.create(f.cwd, join(f.root, "sessions")));
    await session.setActiveToolsByName(mode === "goal_paused" ? ["read", "bash", "goal"] : ["read", "bash"]);
    const resumed = await reload(f, session, await capture(session));
    resumed.sessionManager.appendModeChange(mode);
    await subject.restoreRpcSessionTools(resumed);
    assert.equal((await capture(resumed)).controls.tools.active.includes("goal"), mode === "goal");
  });
}

test("API refusal controls are ignored just as in core provider replay", async (t) => {
  const f = await fixture(t);
  const session = await f.create(SessionManager.create(f.cwd, join(f.root, "sessions")));
  await session.setActiveToolsByName(["read", "bash"]);
  const previous = await capture(session);
  const resumed = await reload(f, session, previous);
  const reply = resumed.sessionManager.buildSessionContext().messages.findLast((message) => message.role === "assistant");
  resumed.sessionManager.appendMessage({
    ...reply, stopReason: "error", stopDetails: { type: "refusal" },
    requestControls: { ...reply.requestControls, tools: { declared: ["read", "goal"], active: ["read", "goal"], deferred: [] } },
  });
  await subject.restoreRpcSessionTools(resumed);
  assert.deepEqual((await capture(resumed)).controls.tools.active, previous.controls.tools.active);
});

for (const allOff of [false, true]) {
  test(`a new plugin ${allOff ? "does not override all-off" : "is appended after the recorded tools"}`, async (t) => {
    const f = await fixture(t);
    const session = await f.create(SessionManager.create(f.cwd, join(f.root, "sessions")));
    await session.setActiveToolsByName(allOff ? [] : ["read", "bash"]);
    const previous = await capture(session);
    const resumed = await reload(f, session, previous, {
      customTools: [{ name: "fixture_plugin", label: "Fixture", description: "fixture",
        parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: {} }) }],
    });
    await subject.restoreRpcSessionTools(resumed);
    const next = await capture(resumed);
    assert.deepEqual(next.controls.tools.declared, allOff ? [] : [...previous.controls.tools.declared, "fixture_plugin"]);
  });
}

test("all-off plus a new goal does not enable new plugins, and missing tools do not imply all-off", async (t) => {
  const f = await fixture(t);
  const plugin = { name: "fixture_plugin", label: "Fixture", description: "fixture",
    parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: {} }) };
  const session = await f.create(SessionManager.create(f.cwd, join(f.root, "sessions")));
  await session.setActiveToolsByName([]);
  const resumed = await reload(f, session, await capture(session), { customTools: [plugin] });
  resumed.sessionManager.appendModeChange("goal");
  const stop = await subject.restoreRpcSessionTools(resumed);
  assert.equal(stop.allOff, false);
  assert.deepEqual(resumed.getEnabledToolNames(), ["goal"]);
  const missing = await f.create(SessionManager.create(f.cwd, join(f.root, "other-sessions")), { customTools: [plugin] });
  await missing.setActiveToolsByName(["fixture_plugin"]);
  const reopened = await reload(f, missing, await capture(missing));
  const missingStop = await subject.restoreRpcSessionTools(reopened);
  assert.equal(missingStop.allOff, false);
  assert.deepEqual(reopened.getEnabledToolNames(), []);
});
