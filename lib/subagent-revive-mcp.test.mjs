import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { createAgentSession, ModelRegistry, SessionManager, Settings } from "@oh-my-pi/pi-coding-agent";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { createRootDispatchFactory } from "./subagent-revive.ts";

// The real core persists, reopens and revives the child; no request is sent. The guidance a spawn was sent must be
// in the revived child's descriptions too, or its first request rewrites the whole cached prefix.
const MCP_LINES = { bash: "o2ctl mcp mount", eval: "mcp=help://eval/mcp" };

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "cuelo-revive-mcp-"));
  const cwd = join(root, "project"), agentDir = join(root, "agent"), sessions = join(root, "sessions");
  for (const dir of [cwd, agentDir, sessions]) await mkdir(dir);
  const authStorage = await AuthStorage.create(join(agentDir, "agent.db"));
  // An offline provider: the child must resolve a model and a key, but nothing is sent.
  await writeFile(join(agentDir, "models.yml"), "providers:\n  fixture:\n    baseUrl: http://127.0.0.1:9/v1\n    api: openai-completions\n    apiKey: fixture\n    models:\n      - id: offline\n        contextWindow: 64000\n        maxTokens: 4096\n");
  const modelRegistry = new ModelRegistry(authStorage, join(agentDir, "models.yml"));
  const model = modelRegistry.getAll().find((entry) => entry.provider === "fixture");
  const settings = Settings.isolated({ "memory.backend": "off", "skills.enabled": false, "dev.autoqa": false, "task.workerThreads": 0 });
  const previous = MCPManager.instance();
  const mcpManager = new MCPManager(cwd);
  MCPManager.setInstance(mcpManager);
  const open = [];
  t.after(async () => {
    for (const session of open.reverse()) await session.dispose();
    MCPManager.setInstance(previous);
    authStorage.close();
    await rm(root, { recursive: true, force: true });
  });
  const create = async (sessionManager, extra) => {
    const result = await createAgentSession({
      cwd, agentDir, authStorage, modelRegistry, settings, model, sessionManager, enableLsp: false, enableIrc: false,
      disableExtensionDiscovery: true, preloadedCustomToolPaths: [], rules: [], skills: [], contextFiles: [],
      promptTemplates: [], slashCommands: [], skipPythonPreflight: true, cacheWarming: "off", ...extra,
    });
    open.push(result.session);
    return result;
  };
  const parentFile = join(sessions, "main.jsonl");
  const parent = await create(await SessionManager.open(parentFile, undefined, undefined, { initialCwd: cwd, suppressBreadcrumb: true }), { agentId: "Main", enableMCP: false });
  const dispatch = createRootDispatchFactory(new Map([[parentFile, createPersistedSubagentReviverFactory({
    session: parent.session, authStorage, modelRegistry, settings, enableLsp: false,
    eventBus: parent.eventBus, subagentEventBus: parent.subagentEventBus,
  })]]));

  async function revive(id, init) {
    const file = join(sessions, "main", `${id}.jsonl`);
    await mkdir(join(sessions, "main"), { recursive: true });
    const manager = await SessionManager.open(file, undefined, undefined, { initialCwd: cwd, suppressBreadcrumb: true });
    // With `read`, `eval` lists its guides as `help://` pointers, as every real child does.
    manager.appendSessionInit({ systemPrompt: ["Fixture."], task: "fixture", tools: ["read", "bash", "eval"], spawns: "", ...init });
    manager.appendMessage({ role: "user", content: "fixture request", timestamp: 1 });
    manager.appendMessage({
      role: "assistant", content: [{ type: "text", text: "fixture reply" }], api: model.api, provider: model.provider, model: model.id,
      timestamp: 2, stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    });
    await manager.flush();
    await manager.close();
    const ref = AgentRegistry.global().register({ id, displayName: id, parentId: "Main", kind: "sub", status: "parked", sessionFile: file });
    t.after(() => AgentRegistry.global().unregister(id));
    const reviver = await dispatch(ref);
    assert.equal(typeof reviver, "function");
    const session = await reviver(ref);
    open.push(session);
    return session;
  }
  return { create, cwd, mcpManager, revive };
}

const described = (session) => Object.fromEntries(Object.keys(MCP_LINES).map((name) => [name, session.agent.state.tools.find((tool) => tool.name === name).description]));

test("a revived child describes bash and eval exactly as its spawn did, MCP guidance included", { timeout: 60_000 }, async (t) => {
  const f = await setup(t);
  const { session: spawned } = await f.create(SessionManager.inMemory(f.cwd), {
    agentId: "Spawned", parentAgentId: "Main", parentTaskPrefix: "Spawned", taskDepth: 1, toolNames: ["read", "bash", "eval"], enableMCP: true, mcpManager: f.mcpManager,
  });
  const before = described(spawned);
  for (const [name, line] of Object.entries(MCP_LINES)) assert.ok(before[name].includes(line), `${name} spawn`);
  assert.deepEqual(described(await f.revive("Open", {})), before);
});

test("a child that never had MCP servers revives without the MCP guidance", { timeout: 60_000 }, async (t) => {
  const f = await setup(t);
  for (const [id, init] of [["NoServers", { mcpServers: [] }], ["Restricted", { restrictToolNames: true }]]) {
    const after = described(await f.revive(id, init));
    for (const [name, line] of Object.entries(MCP_LINES)) assert.ok(!after[name].includes(line), `${id} ${name}`);
  }
});
