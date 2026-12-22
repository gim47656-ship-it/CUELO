import { isProviderRefusalMessage, normalizeTools } from "@oh-my-pi/pi-agent-core";
import { type AgentSession, type SessionManager } from "@oh-my-pi/pi-coding-agent";
import { PRESET_FULL } from "../tool-presets";
import { goalFromModeData } from "../goal-mode";
import { latestThinkingCeiling } from "../thinking-ceiling";
import { AgentSessionLike, ToolInfo } from "../omp-types";

const CODING_TOOL_NAMES: Record<string, true> = Object.fromEntries(
  PRESET_FULL.map((name) => [name, true]),
);

export const TOOL_SELECTION_ENTRY_TYPE = "cuelo-tool-selection";

export const STARTUP_PRESET = "cuelo-startup-preset";

// Only the coding preset is durable. Plugins and MCP tools come from the current registry.
export function resumedPreset(manager: SessionManager): string[] | undefined {
  const entry = manager.getEntriesView().findLast((item) => item.type === "custom" &&
    (item.customType === STARTUP_PRESET || item.customType === TOOL_SELECTION_ENTRY_TYPE));
  if (entry?.type !== "custom" || entry.customType !== STARTUP_PRESET || manager.getCueloToolSelection()) return;
  if (!Array.isArray(entry.data) || !entry.data.every((name) => PRESET_FULL.includes(name))) return;
  return entry.data;
}

export type RestoredRpcTools = (() => void) & { allOff: boolean; reapplyAfterStartup?: () => Promise<void> };

/**
 * Restore the picker selection independently of provider history. Anthropic
 * still needs older, withdrawn definitions to replay its declaration order.
 */
export async function restoreRpcSessionTools(
  session: AgentSession,
  toolNames?: string[],
  restrictTools?: readonly string[],
): Promise<RestoredRpcTools | undefined> {
  if (toolNames !== undefined && restrictTools === undefined) return;
  const manager = session.sessionManager;
  // Picker changes affect the whole session, not just the conversation branch
  // where the change was made. A tree navigation must not revert permissions.
  const entries = manager.getEntriesView();
  const selectionIndex = entries.findLastIndex((entry) => entry.type === "custom" && entry.customType === TOOL_SELECTION_ENTRY_TYPE);
  const selection = entries[selectionIndex];
  const recorded = restrictTools === undefined && session.model?.api === "anthropic-messages"
    ? manager.buildSessionContext().messages.findLast((message) =>
      message.role === "assistant" && !isProviderRefusalMessage(message) && message.requestControls?.tools,
    )
    : undefined;
  const tools = recorded?.role === "assistant" ? recorded.requestControls?.tools : undefined;
  if (!selection && !tools) return;

  let active: string[];
  let allOff: boolean;
  if (selection?.type === "custom") {
    const data = selection.data as { toolNames?: unknown; allOff?: unknown } | undefined;
    active = Array.isArray(data?.toolNames) ? data.toolNames.filter((name) => typeof name === "string") : [];
    allOff = data?.allOff === true;
    if (restrictTools === undefined) {
      const modeIndex = entries.findLastIndex((entry) => entry.type === "mode_change");
      const mode = entries[modeIndex];
      if (mode?.type === "mode_change") {
        // The live picker keeps goal for an existing active or paused goal;
        // a later manual pause/drop instead removes it.
        if ((mode.mode === "goal" || (mode.mode === "goal_paused" && modeIndex < selectionIndex))
          && goalFromModeData(mode.data)) {
          if (!active.includes("goal")) active.push("goal");
        } else if (modeIndex > selectionIndex && (mode.mode === "none" || mode.mode === "goal_paused")) {
          active = active.filter((name) => name !== "goal");
        }
      }
    }
  } else if (tools) {
    active = [...tools.active];
    allOff = active.length === 0;
    const branch = manager.getBranchView();
    const replyIndex = branch.findLastIndex((entry) =>
      entry.type === "message" && entry.message.role === "assistant" &&
      recorded?.role === "assistant" && entry.message.requestControls === recorded.requestControls,
    );
    const mode = replyIndex < 0 ? undefined
      : branch.findLast((entry, index) => index > replyIndex && entry.type === "mode_change");
    if (mode?.type === "mode_change") {
      if (mode.mode === "goal" && !active.includes("goal")) active.push("goal");
      else if (mode.mode === "none" || mode.mode === "goal_paused") active = active.filter((name) => name !== "goal");
    }
    allOff = allOff && active.length === 0;
  } else {
    return;
  }
  const declared = tools ? new Set(tools.declared) : undefined;
  if (!selection && tools?.active.length && declared) {
    const mounted = new Set(session.getMountedToolCommandNames());
    const preset = resumedPreset(manager);
    for (const name of session.getEnabledToolNames()) {
      // A coding tool the startup preset left out stays off. Turning it back on would change
      // the eval description and make the provider reprocess the whole conversation.
      if (preset && CODING_TOOL_NAMES[name] && !preset.includes(name)) continue;
      if (!declared.has(name) && (mounted.has(name) || !session.hasBuiltInTool(name))) active.push(name);
    }
  }
  if (selection) session.explicitToolSelection = new Set(restrictTools === undefined
    ? active : active.filter((name) => restrictTools.includes(name)));
  const applySelection = () => session.setActiveToolsByName(active.filter((name) =>
    session.getToolByName(name) !== undefined && (restrictTools === undefined || restrictTools.includes(name)),
  ));
  await applySelection();
  let replay = true;
  const restored: RestoredRpcTools = Object.assign(() => { replay = false; }, { allOff });
  if (selection) {
    // session_start can both register new tools and change activation. Reapply
    // the stored picker choice once registration and startup hooks finish.
    restored.reapplyAfterStartup = applySelection;
  }
  if (!declared) return restored;

  const agent = session.agent;
  const stream = agent.streamFn;
  agent.streamFn = (model, context, options) => {
    if (!replay || model.api !== "anthropic-messages" || !context.tools?.length) {
      return stream(model, context, options);
    }
    const latest = context.messages.findLast((message) =>
      message.role === "assistant" && !isProviderRefusalMessage(message) && message.requestControls?.tools,
    );
    const currentDeclared = latest?.role === "assistant" ? latest.requestControls?.tools?.declared : undefined;
    if (!currentDeclared) return stream(model, context, options);
    const available = new Set([
      ...context.tools.map((tool) => tool.name),
      ...(context.inactiveTools ?? []).map((tool) => tool.name),
    ]);
    const missing = currentDeclared.flatMap((name) => {
      if (!declared.has(name) || available.has(name)) return [];
      const tool = session.getToolByName(name);
      return tool ? [tool] : [];
    });
    if (missing.length === 0) return stream(model, context, options);
    const definitions = normalizeTools(missing, {
      injectIntent: agent.intentTracing,
      intentDescription: agent.intentDescription,
      pruneDescriptions: agent.prunesToolDescriptions(model),
    }) ?? [];
    return stream(model, {
      ...context,
      inactiveTools: [...(context.inactiveTools ?? []), ...definitions],
    }, options);
  };
  return restored;
}

export function withExtensionTools(session: AgentSessionLike, toolNames: string[]): string[] {
  if (toolNames.length === 0) return [];

  const extensionToolNames = session
    .getAllToolNames()
    .filter((name) => CODING_TOOL_NAMES[name] !== true);

  return [...new Set([...toolNames, ...extensionToolNames])];
}

/** Tool descriptors for the browser's tool picker. */
export function listTools(session: AgentSessionLike): ToolInfo[] {
  return session.getAllToolNames().map((name) => ({
    name,
    description: session.getToolByName(name)?.description ?? "",
  }));
}

/**
 * 세션 기록의 마지막 「Auto, 최대 X」 상한을 방금 만든 세션에 다시 건다. 생성 옵션
 * `thinkingLevelCeiling`은 넓힐 수 없는 spawn 상한이라 쓰지 않는다 — 그러면 다시 연 세션에서
 * 상한을 올릴 수 없다. 복원은 기록을 새로 남기지 않아(`record: false`) 세션을 열기만 해서는
 * 파일이 바뀌지 않는다.
 */
export function restoreThinkingCeiling(session: Pick<AgentSessionLike, "sessionManager" | "setThinkingLevelCeiling">): void {
  const ceiling = latestThinkingCeiling(session.sessionManager.getBranch());
  if (ceiling !== null) session.setThinkingLevelCeiling(ceiling, false);
}
