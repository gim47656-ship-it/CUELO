import assert from "node:assert/strict";
import test from "node:test";
import { BUILTIN_SLASH_COMMANDS_INTERNAL } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";

import { getAvailableSlashCommands, BROWSER_NATIVE_SLASH_COMMANDS } from "./rpc-manager";
import { WEB_SLASH_HOST_FEATURES } from "./rpc/commands";

type SlashSession = Parameters<typeof getAvailableSlashCommands>[0];

/** Only the fields slash discovery reads; the rest of AgentSession is deliberately absent. */
function makeSession(promptTemplates: { name: string; description: string; source: string }[] = []): SlashSession {
  return {
    extensionRunner: undefined,
    isSpotlightCompactionAvailable: () => false,
    customCommands: [],
    mcpPromptCommands: [],
    skills: [],
    skillsSettings: { enableSkillCommands: false },
    setSlashCommands() {},
    sessionManager: { getCwd: () => process.cwd() },
    promptTemplates,
  } as unknown as SlashSession;
}

test("advertises browser-native fork and SDK handoff with canonical metadata", async () => {
  const commands = await getAvailableSlashCommands(makeSession());
  const byName = new Map(commands.map((command) => [command.name, command]));

  assert.equal(byName.get("fork")?.source, "builtin");
  // omp 18 gave /handoff a shared SDK handler, so it reaches the palette
  // through discovery — with the registry's ACP description — rather than the
  // browser-native injection /fork still needs.
  assert.equal(byName.get("handoff")?.source, "builtin");
  assert.equal(byName.get("handoff")?.input?.hint, "[--local | focus instructions]");
  assert.equal(new Set(byName.keys()).size, commands.length);
});

test("advertises shared SDK builtins but not TUI-only commands", async () => {
  const commands = await getAvailableSlashCommands(makeSession());
  const byName = new Map(commands.map((command) => [command.name, command]));

  // Shared text/ACP builtins come through the SDK discovery pipeline.
  assert.equal(byName.get("compact")?.source, "builtin");
  assert.ok(!byName.get("compact")?.subcommands?.some(sub => sub.name === "spotlight"));
  assert.equal(byName.get("plan")?.source, "builtin");
  assert.equal(byName.get("plan")?.input?.hint, "[on|off|prompt]");

  // TUI-only commands without a shared handler are not advertised, nor are shared handlers
  // that need a host controller the web runtime lacks.
  assert.equal(byName.has("settings"), false);
  assert.equal(byName.has("loop"), false);
  assert.equal(byName.has("guided-goal"), false);
});

test("every advertised SDK builtin has an executable browser path", async () => {
  const commands = await getAvailableSlashCommands(makeSession());
  const browserNative = new Set<string>(BROWSER_NATIVE_SLASH_COMMANDS);
  const canonicalByName = new Map(BUILTIN_SLASH_COMMANDS_INTERNAL.map((command) => [command.name, command]));

  for (const command of commands.filter((entry) => entry.source === "builtin")) {
    const canonical = canonicalByName.get(command.name);
    assert.ok(canonical, `/${command.name} must come from the canonical SDK registry`);
    assert.equal(
      Boolean(canonical.handle) || browserNative.has(command.name),
      true,
      `/${command.name} is advertised without a shared or browser-native handler`,
    );
  }

  const webHosted = (entry: (typeof BUILTIN_SLASH_COMMANDS_INTERNAL)[number]) => !entry.hostFeature || WEB_SLASH_HOST_FEATURES[entry.hostFeature];
  for (const command of BUILTIN_SLASH_COMMANDS_INTERNAL.filter((entry) => entry.handle && webHosted(entry))) {
    assert.equal(
      commands.some((entry) => entry.source === "builtin" && entry.name === command.name),
      true,
      `shared SDK command /${command.name} must remain available`,
    );
  }
});

test("advertises goal mode with its subcommands", async () => {
  const commands = await getAvailableSlashCommands(makeSession());
  const goal = commands.find((command) => command.name === "goal");

  // omp's shared /goal handler needs a host goal controller the web runtime lacks, so
  // discovery skips it; CUELO drives the same GoalRuntime and advertises it here.
  assert.equal(goal?.source, "builtin");
  assert.deepEqual(
    goal?.subcommands?.map((sub) => sub.name),
    ["set", "show", "pause", "resume", "drop", "budget"],
  );
  assert.equal(goal?.input?.hint, "[objective]");
});

test("retains prompt templates alongside the SDK command registry", async () => {
  const commands = await getAvailableSlashCommands(makeSession([
    { name: "review", description: "Review the current change", source: "/tmp/review.md" },
  ]));

  assert.deepEqual(
    commands.find((command) => command.name === "review"),
    {
      name: "review",
      description: "Review the current change",
      source: "prompt",
      path: "/tmp/review.md",
    },
  );
});
