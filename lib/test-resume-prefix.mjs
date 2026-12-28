import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Sessions on the real core Agent preparation and Anthropic request builder, stopped before any HTTP call.
 * The caller passes the core's modules: the app tests use the installed SDK, core-resume-prefix-test.ts the
 * core it was pointed at.
 */
export function resumePrefixFixture({ AuthStorage, getBundledModel, streamAnthropic, createAgentSession, ModelRegistry, Settings }) {
  const model = getBundledModel("anthropic", "claude-sonnet-5-5");
  const captures = new WeakMap();

  async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), "cuelo-resume-prefix-"));
    const cwd = join(root, "project");
    const agentDir = join(root, "agent");
    await mkdir(cwd);
    await mkdir(agentDir);
    const authStorage = await AuthStorage.create(join(agentDir, "agent.db"));
    authStorage.keys.setRuntime("anthropic", "test-key-not-used");
    const modelRegistry = new ModelRegistry(authStorage, join(agentDir, "models.yml"));
    const sessions = [];
    t.after(async () => {
      for (const session of sessions.reverse()) await session.dispose();
      authStorage.close();
      await rm(root, { recursive: true, force: true });
    });
    const settings = Settings.isolated({
      "goal.enabled": true, "tools.commands": false, "memory.backend": "off",
      "skills.enabled": false, "includeWorkspaceTree": false, "dev.autoqa": false,
    });
    const create = async (manager, extra = {}) => {
      const { session } = await createAgentSession({
        cwd, agentDir, authStorage, modelRegistry, settings, model,
        sessionManager: manager, getApiKey: () => "test-key-not-used",
        enableMCP: false, enableLsp: false, enableIrc: false,
        disableExtensionDiscovery: true, preloadedCustomToolPaths: [],
        rules: [], skills: [], contextFiles: [], promptTemplates: [], slashCommands: [],
        skipPythonPreflight: true, cacheWarming: "off", deferHintCompression: true,
        ...extra,
      });
      sessions.push(session);
      session.agent.streamFn = (requestModel, context, options) => streamAnthropic(requestModel, context, {
        ...options, apiKey: "test-key-not-used", maxRetries: 0,
        onPayload(params) { captures.set(session, structuredClone(params)); throw new Error("captured before network"); },
      });
      return session;
    };
    return { cwd, root, create };
  }

  // onPayload runs after replay/requestControls construction; throwing there prevents the HTTP call.
  async function capture(session, { prepareTurn = false } = {}) {
    captures.delete(session);
    await (prepareTurn ? session : session.agent).prompt("fixture request");
    const payload = captures.get(session);
    assert.ok(payload, "the real Anthropic request builder reached onPayload");
    const reply = session.agent.state.messages.at(-1);
    assert.equal(reply?.role, "assistant");
    assert.match(reply.errorMessage ?? "", /captured before network/);
    return { payload, controls: reply.requestControls, prompt: session.agent.state.systemPrompt };
  }

  return { model, fixture, capture };
}
