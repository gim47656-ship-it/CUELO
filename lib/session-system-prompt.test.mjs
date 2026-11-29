import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { resolveSessionSystemPrompts } = await jiti.import("./session-system-prompt.ts");
const { buildSystemPrompt } = await jiti.import("@oh-my-pi/pi-coding-agent/system-prompt");
const { refreshDirsFromEnv } = await jiti.import("@oh-my-pi/pi-utils");

/**
 * A project directory plus user-level config roots the test controls.
 *
 * `os.homedir()` ignores `$HOME` under Bun, so both user-level roots are
 * redirected by env instead: `PI_CODING_AGENT_DIR` points omp's own root (the
 * only user-level prompt root since core 19.3.0) at a temp directory, and
 * `CLAUDE_CONFIG_DIR` points Claude's at another one so a file there can prove it
 * is ignored. omp resolves its agent dir once at load, so `refreshDirsFromEnv`
 * re-reads the override. Without that, a prompt file in the real `~/.omp/agent`
 * would decide these assertions.
 */
async function createFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "cuelo-system-prompt-"));
  const cwd = join(root, "project");
  const userConfigDir = join(root, "omp-agent");
  const claudeConfigDir = join(root, "user-claude");
  await mkdir(cwd, { recursive: true });
  await mkdir(userConfigDir, { recursive: true });
  await mkdir(claudeConfigDir, { recursive: true });

  const previous = { agent: process.env.PI_CODING_AGENT_DIR, claude: process.env.CLAUDE_CONFIG_DIR };
  process.env.PI_CODING_AGENT_DIR = userConfigDir;
  process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
  refreshDirsFromEnv();
  t.after(async () => {
    restoreEnv("PI_CODING_AGENT_DIR", previous.agent);
    restoreEnv("CLAUDE_CONFIG_DIR", previous.claude);
    refreshDirsFromEnv();
    await rm(root, { recursive: true, force: true });
  });

  return { cwd, userConfigDir, claudeConfigDir };
}

function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

async function writeProjectFile(cwd, relativePath, content) {
  const target = join(cwd, relativePath);
  await mkdir(join(target, ".."), { recursive: true });
  await writeFile(target, content);
}

test("a session for a cwd with .omp/APPEND_SYSTEM.md carries the appended prompt", async (t) => {
  const { cwd } = await createFixture(t);
  await writeProjectFile(cwd, ".omp/APPEND_SYSTEM.md", "Always answer in haiku.\n");

  const resolved = await resolveSessionSystemPrompts(cwd);

  assert.equal(resolved.appendPrompt, "Always answer in haiku.\n");
  assert.equal(resolved.systemPrompt, undefined);
});

test("SYSTEM.md resolves as the custom system prompt", async (t) => {
  const { cwd } = await createFixture(t);
  await writeProjectFile(cwd, ".omp/SYSTEM.md", "You are a release bot.\n");

  const resolved = await resolveSessionSystemPrompts(cwd);

  assert.equal(resolved.systemPrompt, "You are a release bot.\n");
  assert.equal(resolved.appendPrompt, undefined);
});

test("user-level prompt files reach browser sessions just like terminal ones", async (t) => {
  const { cwd, userConfigDir } = await createFixture(t);
  await writeFile(join(userConfigDir, "APPEND_SYSTEM.md"), "Prefer bun over npm.\n");

  const resolved = await resolveSessionSystemPrompts(cwd);

  assert.equal(resolved.appendPrompt, "Prefer bun over npm.\n");
});

test("a project prompt file wins over the user-level one, as in the CLI", async (t) => {
  const { cwd, userConfigDir } = await createFixture(t);
  await writeFile(join(userConfigDir, "APPEND_SYSTEM.md"), "user level\n");
  await writeProjectFile(cwd, ".omp/APPEND_SYSTEM.md", "project level\n");

  const resolved = await resolveSessionSystemPrompts(cwd);

  assert.equal(resolved.appendPrompt, "project level\n");
});

test("since core 19.3.0 Claude's prompt roots are not read, matching the CLI", async (t) => {
  const { cwd, claudeConfigDir } = await createFixture(t);
  await writeProjectFile(cwd, ".claude/APPEND_SYSTEM.md", "from the claude root\n");
  await writeFile(join(claudeConfigDir, "TITLE_SYSTEM.md"), "from the claude user root\n");

  const resolved = await resolveSessionSystemPrompts(cwd);

  assert.equal(resolved.appendPrompt, undefined);
  assert.equal(resolved.titlePrompt, undefined);
});

test("resolution is per-cwd, so one server serves projects with different prompts", async (t) => {
  const { cwd: first } = await createFixture(t);
  const { cwd: second } = await createFixture(t);
  await writeProjectFile(first, ".omp/APPEND_SYSTEM.md", "first project\n");
  await writeProjectFile(second, ".omp/APPEND_SYSTEM.md", "second project\n");

  assert.equal((await resolveSessionSystemPrompts(first)).appendPrompt, "first project\n");
  assert.equal((await resolveSessionSystemPrompts(second)).appendPrompt, "second project\n");
});

test("a project with no prompt files leaves the session on omp's default prompt", async (t) => {
  const { cwd } = await createFixture(t);

  assert.deepEqual(await resolveSessionSystemPrompts(cwd), {
    systemPrompt: undefined,
    appendPrompt: undefined,
    titlePrompt: undefined,
  });
});

test("TITLE_SYSTEM.md follows the same user-level lookup as the CLI's title prompt", async (t) => {
  const { cwd, userConfigDir } = await createFixture(t);
  await writeFile(join(userConfigDir, "TITLE_SYSTEM.md"), "Title in the user's language.\n");

  const resolved = await resolveSessionSystemPrompts(cwd);

  assert.equal(resolved.titlePrompt, "Title in the user's language.\n");
  assert.equal(resolved.systemPrompt, undefined);
  assert.equal(resolved.appendPrompt, undefined);
});

test("a project TITLE_SYSTEM.md wins over the user-level one, and only for its own cwd", async (t) => {
  const { cwd: withOverride, userConfigDir } = await createFixture(t);
  // Same user-level root, so the only difference between the two cwds is the project file.
  const withoutOverride = join(withOverride, "..", "other-project");
  await mkdir(withoutOverride, { recursive: true });
  await writeFile(join(userConfigDir, "TITLE_SYSTEM.md"), "user level\n");
  await writeProjectFile(withOverride, ".omp/TITLE_SYSTEM.md", "project level\n");

  assert.equal((await resolveSessionSystemPrompts(withOverride)).titlePrompt, "project level\n");
  assert.equal((await resolveSessionSystemPrompts(withoutOverride)).titlePrompt, "user level\n");
});

test("an untrusted project's prompt files still load — they are data, not code", async (t) => {
  const { cwd } = await createFixture(t);
  // `.omp/extensions` is what makes a project require trust; a prompt file is
  // deliberately outside that gate (see docs/project-trust.md).
  await mkdir(join(cwd, ".omp", "extensions"), { recursive: true });
  await writeProjectFile(cwd, ".omp/APPEND_SYSTEM.md", "untrusted but loaded\n");

  const resolved = await resolveSessionSystemPrompts(cwd);

  assert.equal(resolved.appendPrompt, "untrusted but loaded\n");
});

test("the resolved append prompt is folded into the rendered system prompt", async (t) => {
  const { cwd } = await createFixture(t);
  await writeProjectFile(cwd, ".omp/APPEND_SYSTEM.md", "Ship notes go in CHANGELOG.md.\n");

  const resolved = await resolveSessionSystemPrompts(cwd);
  // What `createAgentSession` does with `appendSystemPrompt`, minus the session:
  // the prompt a session for this cwd ends up carrying.
  const { systemPrompt } = await buildSystemPrompt({
    cwd,
    resolvedAppendSystemPrompt: resolved.appendPrompt,
  });

  assert.ok(systemPrompt.join("\n").includes("Ship notes go in CHANGELOG.md."));
});

test("the resolved SYSTEM.md replaces the default prompt body", async (t) => {
  const { cwd } = await createFixture(t);
  await writeProjectFile(cwd, ".omp/SYSTEM.md", "You only write commit messages.\n");

  const resolved = await resolveSessionSystemPrompts(cwd);
  const { systemPrompt } = await buildSystemPrompt({
    cwd,
    resolvedCustomPrompt: resolved.systemPrompt,
  });

  assert.ok(systemPrompt.join("\n").includes("You only write commit messages."));
});
