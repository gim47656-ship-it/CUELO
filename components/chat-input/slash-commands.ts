/** The slash-command palette: built-in commands, ranking and grouping, and submitting a slash message. */
import type { BuiltinSlashCommandResult } from "@/hooks/useAgentSession";
import type { SlashCommandInfo } from "@/lib/omp-types";

export type LocalBuiltinSlashCommand = {
  name: string;
  descriptionKey: string;
  source: "builtin";
};

export type SlashCommandPaletteItem = SlashCommandInfo | LocalBuiltinSlashCommand;

export type SlashCommandSource = SlashCommandPaletteItem["source"];

export const BUILTIN_SLASH_COMMANDS: LocalBuiltinSlashCommand[] = [
  { name: "compact", descriptionKey: "chat.commandCompact", source: "builtin" },
  { name: "reload", descriptionKey: "chat.commandReload", source: "builtin" },
  { name: "name", descriptionKey: "chat.commandName", source: "builtin" },
  { name: "session", descriptionKey: "chat.commandSession", source: "builtin" },
  { name: "copy", descriptionKey: "chat.commandCopy", source: "builtin" },
];

export const SLASH_SOURCES: SlashCommandSource[] = ["builtin", "extension", "custom", "mcp_prompt", "prompt", "file", "skill"];

export const SLASH_SOURCE_GROUP_LABEL_KEYS: Record<SlashCommandSource, string> = {
  builtin: "chat.builtIn",
  extension: "chat.extensions",
  custom: "chat.customCommands",
  mcp_prompt: "chat.mcpPrompts",
  prompt: "chat.prompts",
  file: "chat.fileCommands",
  skill: "chat.skills",
};

export const SLASH_SOURCE_ORDER: Record<SlashCommandSource, number> = {
  builtin: 0,
  extension: 1,
  custom: 2,
  mcp_prompt: 3,
  prompt: 4,
  file: 5,
  skill: 6,
};

export function slashMatchRank(command: SlashCommandPaletteItem, query: string, t: (key: string) => string): number {
  const name = command.name.toLowerCase();
  const description = getSlashDescription(command, t).toLowerCase();
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  if (description.includes(query)) return 3;
  return 4;
}

export function getSlashDescription(command: SlashCommandPaletteItem, t: (key: string) => string): string {
  return "descriptionKey" in command ? t(command.descriptionKey) : command.description ?? "";
}

// Skill slash commands are named "skill:<skillName>"; look the skill up in the
// dormancy map fetched from /api/skills. Unknown skills are treated as active.
export function isDormantSkillCommand(command: SlashCommandPaletteItem, dormancy: Record<string, boolean>): boolean {
  if (command.source !== "skill" || !command.name.startsWith("skill:")) return false;
  return dormancy[command.name.slice("skill:".length)] === true;
}

export function buildSlashCommandLayout(
  commands: SlashCommandPaletteItem[],
  dormancy: Record<string, boolean>,
) {
  let index = 0;
  const groups = SLASH_SOURCES
    .map((source) => {
      const sourceCommands = commands.filter((command) => command.source === source);
      const orderedCommands = source === "skill"
        ? [
            ...sourceCommands.filter((command) => !isDormantSkillCommand(command, dormancy)),
            ...sourceCommands.filter((command) => isDormantSkillCommand(command, dormancy)),
          ]
        : sourceCommands;
      return {
        source,
        items: orderedCommands.map((command) => ({ command, index: index++ })),
      };
    })
    .filter((group) => group.items.length > 0);

  return {
    commands: groups.flatMap((group) => group.items.map(({ command }) => command)),
    groups,
  };
}

const COMMAND_NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Palette entries matching `/query`, best match first and one entry per name. */
export function filterSlashCommands(
  slashQuery: string | null,
  isStreaming: boolean,
  slashCommands: SlashCommandInfo[] | undefined,
  t: (key: string) => string,
): SlashCommandPaletteItem[] {
  if (slashQuery === null) return [];
  const commands = [...(isStreaming ? [] : BUILTIN_SLASH_COMMANDS), ...(slashCommands ?? [])];
  const seenNames = new Set<string>();
  return [...commands]
    .filter((command) => {
      const name = command.name.toLowerCase();
      const description = getSlashDescription(command, t).toLowerCase();
      return name.includes(slashQuery) || description.includes(slashQuery);
    })
    .sort((a, b) => {
      const rankDelta = slashMatchRank(a, slashQuery, t) - slashMatchRank(b, slashQuery, t);
      if (rankDelta !== 0) return rankDelta;
      return SLASH_SOURCE_ORDER[a.source] - SLASH_SOURCE_ORDER[b.source]
        || COMMAND_NAME_COLLATOR.compare(a.name, b.name);
    })
    .filter((command) => {
      const normalizedName = command.name.toLowerCase();
      if (seenNames.has(normalizedName)) return false;
      seenNames.add(normalizedName);
      return true;
    });
}

export async function dispatchSlashSubmission(
  message: string,
  commands: SlashCommandInfo[] | undefined,
  onBuiltinCommand: ((message: string) => Promise<BuiltinSlashCommandResult>) | undefined,
  sendPrompt: (message: string) => void,
  showError: (message: string) => void,
  hasAttachments: boolean,
  loadCommands?: () => Promise<SlashCommandInfo[]> | SlashCommandInfo[],
): Promise<boolean> {
  const name = message.slice(1).split(/\s/, 1)[0];
  try {
    const discovered = commands?.length ? commands : await loadCommands?.() ?? [];
    const command = [...BUILTIN_SLASH_COMMANDS, ...discovered]
      .find((entry) => entry.name === name || ("aliases" in entry && entry.aliases?.includes(name)));
    if (hasAttachments && (!command || command.source === "builtin")) {
      showError(`/${name} cannot run with attachments. Remove them and retry.`);
      return false;
    }
    const result = await onBuiltinCommand?.(message);
    if (result?.handled) {
      if (result.error) return false;
      if (result.prompt) sendPrompt(result.prompt);
      return true;
    }
    if (command && command.source !== "builtin") {
      sendPrompt(message);
      return true;
    }
    showError(`/${name} is not available in this web session.`);
    return false;
  } catch (error) {
    showError(error instanceof Error ? error.message : String(error));
    return false;
  }
}
