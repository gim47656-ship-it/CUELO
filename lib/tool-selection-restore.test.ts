import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent";
import type { AgentSessionWrapper } from "./rpc-manager";

async function toolNames(session: AgentSessionWrapper, activeOnly = true): Promise<string[]> {
  const tools = await session.send({ type: "get_tools" }) as { name: string; active: boolean }[];
  return tools.filter((tool) => !activeOnly || tool.active).map((tool) => tool.name).sort();
}

async function installTool(agentDir: string, name: string, event?: "session_start" | "session_clear"): Promise<void> {
  const id = name.replaceAll("_", "-");
  const plugin = join(agentDir, "cuelo-plugins", id);
  await mkdir(plugin, { recursive: true });
  await writeFile(join(plugin, "plugin.json"), JSON.stringify({
    id, name, description: "Selection fixture", createdAt: "2026-11-24T00:00:00Z",
    extension: "index.ts", tools: [name],
  }));
  const register = `pi.registerTool({ name: ${JSON.stringify(name)}, label: "Fixture", description: "Selection fixture",
    parameters: { type: "object", properties: {} }, execute: async () => ({ content: [] }) });`;
  await writeFile(join(plugin, "index.ts"), `export default function(pi) {
    ${event ? `pi.on(${JSON.stringify(event)}, () => { ${register} });` : register}
  }`);
}

async function stop(session: AgentSessionWrapper): Promise<void> {
  await session.shutdown("tool-selection-test");
  await session.inner.dispose?.();
}

const models = [
  ["anthropic-messages", "anthropic", "claude-sonnet-5-5"],
  ["openai-codex-responses", "openai-codex", "gpt-6-sol"],
] as const;

test.each(models)("cold resume preserves %s explicit tool selection", async (api, provider, modelId) => {
  // Bun and the SDK cache home/plugin paths at import. Never replace process-wide
  // environment, resolver or runtime state in the app test runner.
  if (!process.env.CUELO_TOOL_SELECTION_CHILD) {
    const home = await mkdtemp(join(tmpdir(), "cuelo-tool-selection-"));
    try {
      const child = Bun.spawn([process.execPath, "test", "-t", api, import.meta.path], {
        env: {
          PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
          HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: join(home, ".omp", "agent"),
          CUELO_EXTERNAL_UPDATE_ROOT: home, CUELO_TOOL_SELECTION_CHILD: "1",
          CUELO_TEST_DEADLINE_SCALE: process.env.CUELO_TEST_DEADLINE_SCALE,
          // Unlike cache warming, the SDK's startup HEAD is unconditional for the official origin.
          ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
        },
        stdout: "pipe", stderr: "pipe",
      });
      const [status, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ]);
      expect(status, stdout + stderr).toBe(0);
      expect(stderr).toContain("1 pass");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
    return;
  }
  const { AuthStorage } = await import("@oh-my-pi/pi-ai");
  const { ModelRegistry, Settings } = await import("@oh-my-pi/pi-coding-agent");
  const { getAgentDir, getPluginsDir } = await import("@oh-my-pi/pi-utils");
  const { startNewRpcSession, startRpcSession } = await import("./rpc-manager");
  const home = process.env.HOME!;
  const agentDir = process.env.PI_CODING_AGENT_DIR!;
  const cwd = join(home, "project");
  await mkdir(cwd);
  await mkdir(agentDir, { recursive: true });
  const authStorage = await AuthStorage.create(join(agentDir, "agent.db"));
  const settings = Settings.isolated({
    "tools.commands": false, "memory.backend": "off", "goal.enabled": true,
    "skills.enabled": false, "includeWorkspaceTree": false,
    "mcp.shared": false, "lsp.shared": false, "providers.cacheWarming": "off", "providers.openaiWebsockets": "off",
  });
  const modelRegistry = new ModelRegistry(authStorage, join(agentDir, "models.yml"));
  authStorage.keys.setRuntime(provider, "fixture-key-no-network");
  globalThis.__ompRuntimePromise = Promise.resolve({ agentDir, settings, authStorage, modelRegistry });
  let session: AgentSessionWrapper | undefined;
  try {
    expect(getAgentDir()).toBe(agentDir);
    expect(getPluginsDir()).toBe(join(home, ".omp", "plugins"));
    await installTool(agentDir, "selected_fixture");
    const started = await startNewRpcSession(undefined, cwd, { initialModel: { provider, modelId } });
    const { realSessionId } = started;
    session = started.session;
    await session.waitUntilReady();
    expect(session.inner.model).toMatchObject({ api, provider, id: modelId });
    const defaults = await toolNames(session);
    expect(defaults).toEqual(expect.arrayContaining(["read", "bash", "selected_fixture"]));

    const manager = session.inner.sessionManager;
    manager.appendMessage({ role: "user", content: "fixture request", timestamp: 1 });
    manager.appendMessage({
      role: "assistant", content: [{ type: "text", text: "fixture reply" }], api, provider, model: modelId,
      timestamp: 2, stopReason: "stop",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    });
    await manager.flush();
    const file = session.sessionFile!;
    const reopen = async (toolNames?: string[]) => {
      const previousSession = session!;
      await stop(previousSession);
      ({ session } = await startRpcSession(realSessionId, file, undefined, { toolNames }));
      expect(session).not.toBe(previousSession);
      await session.waitUntilReady();
      expect(session.inner.model).toMatchObject({ api, provider, id: modelId });
    };

    await reopen();
    expect(await toolNames(session)).toEqual(defaults);
    await session.send({ type: "set_tools", toolNames: ["read"] });
    const selected = await toolNames(session);
    expect(selected).toContain("selected_fixture");
    expect(selected).not.toContain("bash");
    await installTool(agentDir, "late_fixture");
    await reopen();
    expect(await toolNames(session, false)).toContain("late_fixture");
    expect(await toolNames(session)).toEqual(selected);

    await installTool(agentDir, "startup_fixture", "session_start");
    await installTool(agentDir, "event_fixture", "session_clear");
    await reopen(["read", "bash", "edit", "write"]);
    expect(await toolNames(session, false)).toContain("startup_fixture");
    expect(await toolNames(session)).toEqual(selected);

    const append = spyOn(session.inner.sessionManager, "appendEntriesAtomically")
      .mockRejectedValueOnce(new Error("fixture write failed"));
    try {
      await expect(session.send({ type: "set_tools", toolNames: [] })).rejects.toThrow("fixture write failed");
      expect(await toolNames(session)).toEqual(selected);
    } finally {
      append.mockRestore();
    }
    await reopen();
    expect(await toolNames(session)).toEqual(selected);

    // Publish the same catalog snapshot deferred MCP discovery publishes, after
    // session_start has settled. No server, model request or tool execution.
    const mcp = (name: string) => ({
      name: `mcp__fixture_${name}`, label: name, description: "Catalog fixture", mcpServerName: "fixture",
      mcpToolName: name, parameters: { type: "object" as const, properties: {} },
      execute: async () => ({ content: [], details: null }),
    });
    const kept = mcp("kept"), unchosen = mcp("unchosen");
    const sdk = () => session!.inner as unknown as AgentSession;
    const modelTools = () => sdk().agent.state.tools.map((tool) => tool.name).sort();
    const activeSchemas = async () => (await sdk().agent.buildSideRequestContext([])).tools!.map((tool) => tool.name).sort();
    // A reload drains initial MCP discovery; its empty snapshot must not race
    // the catalog delivered by this fixture.
    await sdk().reloadMCPServers();
    await sdk().refreshMCPTools([kept]);
    expect(await toolNames(session, false)).toContain(kept.name);
    expect(modelTools()).toEqual(selected);
    await session.send({ type: "set_tools", toolNames: ["read"] });
    const withKept = modelTools();
    expect(withKept).toContain(kept.name);
    await reopen();
    expect(modelTools()).not.toContain(kept.name);
    await sdk().reloadMCPServers();
    await sdk().refreshMCPTools([kept, unchosen]);
    await sdk().extensionRunner!.emit({ type: "session_clear" });
    expect(await toolNames(session, false)).toEqual(expect.arrayContaining([kept.name, unchosen.name, "event_fixture"]));
    expect(sdk().getEnabledToolNames().sort()).toEqual(withKept);
    expect(modelTools()).toEqual(withKept);
    expect(await activeSchemas()).toEqual(withKept);

    await session.send({ type: "set_tools", toolNames: [] });
    expect(await toolNames(session)).toEqual([]);
    await reopen();
    expect(await toolNames(session)).toEqual([]);
    expect(session.inner.agent.state?.systemPrompt).toEqual([]);
    await sdk().reloadMCPServers();
    await sdk().refreshMCPTools([unchosen]);
    expect(await toolNames(session, false)).toContain(unchosen.name);
    expect(modelTools()).toEqual([]);
    expect(await activeSchemas()).toEqual([]);

    await session.send({ type: "goal", args: "fixture objective" });
    await session.send({ type: "set_tools", toolNames: [] });
    const goalTools = await toolNames(session);
    expect(goalTools).toContain("goal");
    await reopen();
    expect(await toolNames(session)).toEqual(goalTools);
    expect(session.inner.getGoalModeState?.()?.goal.status).toBe("paused");

    // The SDK can keep the agent object while changing the transcript identity.
    await session.send({ type: "set_tools", toolNames: ["read"] });
    expect(await sdk().newSession()).toBe(true);
    const fresh = mcp("fresh");
    await sdk().refreshMCPTools([fresh]);
    expect(await activeSchemas()).toContain(fresh.name);

    await stop(session);
    const presetSettings = Settings.isolated({
      "tools.commands": true, "tools.commandDocs": "catalog", "find.enabled": "on",
      "mcp.selection": "per-request", "mcp.shared": false, "lsp.shared": false,
      "memory.backend": "off", "skills.enabled": false, "includeWorkspaceTree": false,
      "providers.cacheWarming": "off", "providers.openaiWebsockets": "off",
    });
    globalThis.__ompRuntimePromise = Promise.resolve({ agentDir, settings: presetSettings, authStorage, modelRegistry });
    for (const preset of [["read", "bash", "edit", "write"], ["read", "bash", "edit", "write", "grep", "glob"], []]) {
      const fresh = await startNewRpcSession(undefined, cwd, { initialModel: { provider, modelId }, toolNames: preset });
      session = fresh.session;
      await session.waitUntilReady();
      const before = await sdk().agent.buildSideRequestContext([]);
      const mounts = sdk().getMountedToolCommandNames();
      if (preset.length) expect(modelTools()).toContain("find");
      else expect(modelTools()).toEqual([]);
      const file = session.sessionFile!;
      // The SDK does not write a message-free session on flush alone.
      await sdk().sessionManager.ensureOnDisk();
      await stop(session);
      const reopened = await startRpcSession(fresh.realSessionId, file, undefined, { requireExistingSession: true });
      expect(reopened.realSessionId).toBe(fresh.realSessionId);
      session = reopened.session;
      await session.waitUntilReady();
      const after = await sdk().agent.buildSideRequestContext([]);
      expect(after.tools).toEqual(before.tools);
      expect(sdk().getMountedToolCommandNames()).toEqual(mounts);
      if (!preset.length) expect(session.inner.agent.state?.systemPrompt).toEqual([]);
      if (preset.length === 4) {
        await session.send({ type: "set_tools", toolNames: ["read"] });
        await stop(session);
        ({ session } = await startRpcSession(fresh.realSessionId, file, undefined));
        expect(await toolNames(session)).not.toContain("bash");
      }
      if (!preset.length) {
        await stop(session);
        ({ session } = await startRpcSession(fresh.realSessionId, file, undefined, { restrictTools: ["read"] }));
        expect(await toolNames(session)).toEqual([]);
      }
      await stop(session);
    }
    globalThis.__ompRuntimePromise = Promise.resolve({ agentDir, settings, authStorage, modelRegistry });
    const restrictTools = ["read", "bash"];
    const draft = await startNewRpcSession(undefined, cwd, { initialModel: { provider, modelId }, restrictTools });
    session = draft.session;
    expect(await toolNames(session)).toEqual(["bash", "read"]);
    await session.send({ type: "set_tools", toolNames: ["read", "write"] });
    const draftFile = session.sessionFile!;
    expect(await Bun.file(draftFile).exists()).toBe(true);
    await stop(session);
    ({ session } = await startRpcSession(draft.realSessionId, draftFile, undefined, { restrictTools }));
    expect(await toolNames(session)).toEqual(["read"]);
    expect(await toolNames(session, false)).toEqual(["bash", "read"]);
    expect(modelTools()).toEqual(["read"]);
    expect(await activeSchemas()).toEqual(["read"]);
  } finally {
    if (session) await stop(session);
    delete globalThis.__ompRuntimePromise;
    authStorage.close();
  }
// A cold SDK import takes ~2.5s alone; concurrent local finalize checks slowed the child past 15s (0.10.440 publish).
// The parent spawns that child, so it gets 5s more than the child's own limit to see the child's result.
}, { timeout: (process.env.CUELO_TOOL_SELECTION_CHILD ? 15_000 : 20_000) * (Number(process.env.CUELO_TEST_DEADLINE_SCALE) || 1) });
