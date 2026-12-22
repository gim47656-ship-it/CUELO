import { buildAvailableSlashCommands } from "@oh-my-pi/pi-coding-agent/slash-commands/available-commands";
import { BUILTIN_SLASH_COMMAND_DEFS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { SlashCommandInfo } from "../omp-types";
import { getUpdateTurnAdmissionBlock, UpdateTurnAdmissionError } from "../update-maintenance";
import { AgentSessionLike } from "../omp-types";

export const HANDOFF_ALLOWED_COMMAND_TYPES: Record<string, true> = {
  abort: true,
  abort_compaction: true,
  extension_ui_input: true,
  extension_ui_response: true,
  get_commands: true,
  get_last_assistant_text: true,
  get_session_stats: true,
  get_state: true,
  get_subagent_messages: true,
  get_subagents: true,
  get_tools: true,
};

// 삭제를 위해 닫힘이 예약된 세션에서 새로 시작하면 안 되는 명령. 곧 지워질
// 기록에 쓰거나, 시작해도 결과를 돌려받지 못하는 작업들이다. 조회·중단·
// 확장 UI 응답은 종료 경로가 그대로 쓰므로 막지 않는다.
export const CLOSING_REJECTED_COMMAND_TYPES: Record<string, true> = {
  bash: true,
  compact: true,
  follow_up: true,
  fork: true,
  continue_work: true,
  handoff: true,
  prompt: true,
  steer: true,
};

export const UPDATE_TURN_COMMAND_TYPES: Record<string, true> = {
  bash: true,
  compact: true,
  continue_work: true,
  execute_slash_command: true,
  follow_up: true,
  goal: true,
  handoff: true,
  navigate_tree: true,
  prompt: true,
  steer: true,
};

export function assertUpdateTurnAdmission(sessionId: string): void {
  const maintenance = getUpdateTurnAdmissionBlock(sessionId);
  if (maintenance) throw new UpdateTurnAdmissionError(maintenance);
}

// 모델·thinking 상태를 바꾸는 명령. Main 프리셋 transaction은 모델·계정·thinking을 한 동작으로 수행하므로,
// 그 사이에 끼어든 다른 mutation은 복원이 그 성공을 덮지 않도록 이 세션 안에서만 거절한다.
// 조회·중단·steer·follow_up·확장 응답은 그대로 통과한다.
export const MODEL_MUTATION_COMMAND_TYPES: Record<string, true> = {
  set_model: true,
  set_role_model: true,
  set_thinking_level: true,
  set_thinking_ceiling: true,
  set_fast_mode: true,
};

export type ForkBranchEntry = {
  id?: string;
  type?: string;
  message?: { role?: string };
};

export function resolveForkEntryId(
  entries: readonly ForkBranchEntry[],
  requestedEntryId?: unknown,
): string | undefined {
  if (typeof requestedEntryId === "string" && requestedEntryId.length > 0) return requestedEntryId;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.type === "message" && entry.message?.role === "user" && entry.id) return entry.id;
  }
  return undefined;
}

type AvailableCommandsSession = Parameters<typeof buildAvailableSlashCommands>[0];

/**
 * Host features the web runtime gives SDK builtins. executeAcpBuiltinSlashCommand runs here without the
 * host controllers omp's /loop, /goal and /guided-goal handlers need (runLoopCommand, runGoalCommand,
 * startGuidedGoal), so those stay off the palette: /loop and /guided-goal would only answer that the mode
 * is unavailable, and /goal runs on CUELO's own GoalRuntime below. /plan keeps its listing.
 */
export const WEB_SLASH_HOST_FEATURES: Parameters<typeof buildAvailableSlashCommands>[1] = { plan: true, loop: false, goal: false };

function appendSlashCommand(
  commands: SlashCommandInfo[],
  seenNames: Set<string>,
  command: SlashCommandInfo,
): void {
  const name = command.name.trim();
  if (!name || seenNames.has(name)) return;
  seenNames.add(name);
  commands.push({ ...command, name });
}

/**
 * Browser-native builtins with no usable shared SDK handler; advertised with their
 * canonical registry metadata. `/goal` needs a host goal controller in omp, which the
 * web runtime does not provide (WEB_SLASH_HOST_FEATURES); CUELO drives the same
 * GoalRuntime itself (lib/goal-mode.ts) and advertises it here.
 */
export const BROWSER_NATIVE_SLASH_COMMANDS = ["fork", "goal"] as const;

/**
 * Browser-native commands take precedence over same-named SDK commands. Shared text/ACP builtins
 * and every discovered extension/custom/MCP/file/skill command otherwise come from SDK discovery.
 * Browser-native /fork is added explicitly because it has no shared SDK handler yet. /handoff
 * gained one in omp 18, so it now arrives through discovery like every other shared builtin.
 * /goal is listed here for its own reason: the web host turns off omp's goal feature, so
 * discovery never returns it even though the canonical registry does define it.
 */
export async function getAvailableSlashCommands(session: AgentSessionLike): Promise<SlashCommandInfo[]> {
  const commands: SlashCommandInfo[] = [];
  const seenNames = new Set<string>();

  for (const name of BROWSER_NATIVE_SLASH_COMMANDS) {
    const builtin = BUILTIN_SLASH_COMMAND_DEFS.find((def) => def.name === name);
    if (!builtin) continue;
    const hint = builtin.inlineHint;
    appendSlashCommand(commands, seenNames, {
      name: builtin.name,
      aliases: builtin.aliases,
      description: builtin.description,
      source: "builtin",
      ...(hint ? { input: { hint } } : {}),
      ...(builtin.subcommands ? { subcommands: builtin.subcommands } : {}),
    });
  }

  const discovered = await buildAvailableSlashCommands(session as unknown as AvailableCommandsSession, WEB_SLASH_HOST_FEATURES);
  for (const command of discovered) {
    appendSlashCommand(commands, seenNames, command);
  }

  // Prompt templates are a separate SDK resource from custom commands and
  // file-based commands, so retain them explicitly in the browser contract.
  for (const template of session.promptTemplates) {
    appendSlashCommand(commands, seenNames, {
      name: template.name,
      description: template.description,
      source: "prompt",
      ...(template.source ? { path: template.source } : {}),
    });
  }

  return commands;
}
