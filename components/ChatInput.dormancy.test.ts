import assert from "node:assert/strict";
import test from "node:test";
import { buildSlashCommandLayout } from "./ChatInput";
import { filterSlashCommands } from "./chat-input/slash-commands";

type SlashCommand = Parameters<typeof buildSlashCommandLayout>[0][number];

test("slash matches keep the best source per name and rank descriptions after names", () => {
  const matches = filterSlashCommands("run", true, [
    { source: "extension", name: "start", description: "Run a check" },
    { source: "skill", name: "Run2" },
    { source: "skill", name: "rerun" },
    { source: "extension", name: "run10" },
    { source: "extension", name: "run2" },
    { source: "custom", name: "run" },
  ], () => "run");
  assert.deepEqual(matches.map(({ name }) => name), ["run", "run2", "run10", "rerun", "start"]);
});

test("uses the rendered slash command order for selection indices", () => {
  const dormant: SlashCommand = {
    name: "skill:alpha",
    description: "Dormant skill",
    source: "skill" as const,
  };
  const active: SlashCommand = {
    name: "skill:beta",
    description: "Active skill",
    source: "skill" as const,
  };
  const builtin: SlashCommand = {
    name: "compact",
    description: "Compact",
    source: "builtin" as const,
  };

  const layout = buildSlashCommandLayout(
    [dormant, active, builtin],
    { alpha: true, beta: false },
  );

  assert.deepEqual(
    layout.commands.map((command) => command.name),
    ["compact", "skill:beta", "skill:alpha"],
  );
  assert.deepEqual(
    layout.groups.flatMap((group) => group.items.map((item) => item.index)),
    [0, 1, 2],
  );
});
