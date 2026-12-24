// Replays the real revive hook and captures the first Anthropic request before network.
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { resumePrefixFixture } from "../../../lib/test-resume-prefix.mjs";
import { compactSkills } from "../agent/extensions/prompt-compact";

if (!process.env.OMP_RESUME_TEST_ROOT) {
  const root = mkdtempSync(join(tmpdir(), "omp-resume-prefix-"));
  const home = join(root, "home");
  mkdirSync(home);
  try {
    // ci-local runs up to 12 core test files at once; this file took 27.8 s there versus 3.1 s alone, so Bun's 5 s per-test default timed out.
    const child = spawnSync(process.execPath, ["test", "--timeout", "20000", import.meta.path], {
      env: { ...process.env, ANTHROPIC_API_KEY: "test-key-not-used", HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: join(home, ".omp/agent"), OMP_RESUME_TEST_ROOT: root },
      stdio: "inherit",
    });
    process.exitCode = child.status ?? 1;
  } finally { rmSync(root, { recursive: true, force: true }); }
} else {
  const core = resolve(process.env.OMP_CORE_PATCH_TARGET ?? join(import.meta.dirname, "../../../node_modules/@oh-my-pi/pi-coding-agent"));
  const load = (file: string) => import(join(dirname(core), file));
  const { createAgentSession, ModelRegistry, SessionManager, Settings } = await load("pi-coding-agent/src/index.ts");
  const { replayRevivedAgentStart } = await load("pi-coding-agent/src/task/executor.ts");
  const { AuthStorage } = await load("pi-ai/src/index.ts");
  const { streamAnthropic } = await load("pi-ai/src/providers/anthropic.ts");
  const { getBundledModel } = await load("pi-catalog/src/models.ts");
  const { fixture: createFixture, capture } = resumePrefixFixture({ AuthStorage, getBundledModel, streamAnthropic, createAgentSession, ModelRegistry, Settings });
  const { createHash } = await import("node:crypto");
  test("revived Maker first request matches pre-revive effective blocks and preserves the raw base", async t => {
    const f = await createFixture(t);
    const base = ["stable head", "<skills>\n- debugging: full description\n- testing: full description\n</skills>", "<project-context>fixture</project-context>"];
    const triggers = { debugging: "fixture debugging", testing: "fixture testing" };
    const expected = base.map(block => compactSkills(block, triggers));
    assert.notDeepEqual(expected, base, "the fixture must exercise a real prompt transformation");
    const extension = (pi: { on: (event: string, handler: (event: { systemPrompt: string[] }) => unknown) => void }) => {
      pi.on("before_agent_start", event => ({ systemPrompt: event.systemPrompt.map(block => compactSkills(block, triggers)), messages: [{ customType: "fixture-notice", content: "must not duplicate", display: false }] }));
    };
    const before = await f.create(SessionManager.inMemory(f.cwd), { systemPrompt: base, extensions: [extension], taskDepth: 1, agentName: "maker", requireYieldTool: false });
    // Run normal turn preparation so the hook commits the effective session head.
    const sent = await capture(before, { prepareTurn: true });
    assert.deepEqual(sent.prompt, expected);
    const resumed = await f.create(SessionManager.inMemory(f.cwd), { systemPrompt: base, extensions: [extension], taskDepth: 1, agentName: "maker", requireYieldTool: false });
    await replayRevivedAgentStart(resumed);
    const next = await capture(resumed);
    const digests = (parts: string[]) => parts.map(text => ({ label: text.split("\n")[0], hash: createHash("sha256").update(text).digest("hex").slice(0, 16) }));
    console.log(JSON.stringify({ before: digests(sent.prompt), after: digests(next.prompt) }));
    assert.deepEqual(next.payload.system, sent.payload.system);
    assert.deepEqual(resumed.baseSystemPrompt, base);
    assert.equal(resumed.agent.state.messages.some((message: object) => "customType" in message && message.customType === "fixture-notice"), false);
  });
}
