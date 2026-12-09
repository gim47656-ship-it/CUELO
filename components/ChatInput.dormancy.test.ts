import assert from "node:assert/strict";
import test from "node:test";
import { buildSlashCommandLayout } from "./ChatInput";

type SlashCommand = Parameters<typeof buildSlashCommandLayout>[0][number];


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
