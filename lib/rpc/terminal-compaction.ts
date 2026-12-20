import { DEFAULT_RESERVE_TOKENS, resolveThresholdTokens } from "@oh-my-pi/pi-agent-core/compaction";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent";
import { cfgCompactionAsyncEnabled, cfgCompactionThresholdTokens } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { resolveModelCompactionSettings } from "@oh-my-pi/pi-coding-agent/session/model-compaction-threshold";
import { isTerminalTextAssistantAnswer } from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import { isClosedTodo } from "@oh-my-pi/pi-coding-agent/tools/details/todo";

/** The raw agent ends before SDK maintenance. The session ends (or pauses) after it.
 * Keep the regular pre-prompt check, including on cold resume, and never disable
 * overflow recovery. This requires a private Settings instance. */
export function deferTerminalCompaction(session: AgentSession) {
  const { settings } = session;
  let raised: number | undefined;
  let suspendedSpeculation = false;
  function restore() {
    if (raised === undefined) return;
    if (cfgCompactionThresholdTokens.get(settings) === raised) cfgCompactionThresholdTokens.clearOverride(settings);
    if (suspendedSpeculation) cfgCompactionAsyncEnabled.clearOverride(settings);
    raised = undefined;
    suspendedSpeculation = false;
  }
  session.subscribe(event => {
    if (event.type === "agent_end" || event.type === "agent_pause" || event.type === "agent_start") restore();
  });
  session.agent.subscribe(event => {
    if (event.type === "agent_start") restore();
    if (event.type !== "agent_end" || raised !== undefined) return;
    const tail = event.messages.at(-1);
    const model = session.model;
    if (!model || !isTerminalTextAssistantAnswer(tail) || tail.model !== model.id || tail.provider !== model.provider) return;
    const goal = session.getGoalModeState();
    // The current prompt itself remains admitted until post-turn maintenance returns.
    if (session.hasWakeAfterTurn() || session.queuedMessageCount ||
        (goal?.enabled && goal.goal.status === "active") || session.getTodoPhases().some(p => p.tasks.some(t => !isClosedTodo(t)))) return;
    const policy = resolveModelCompactionSettings(settings, model);
    const window = model.contextWindow;
    if (!window) return;
    const threshold = resolveThresholdTokens(window, policy);
    // Keep at least half of the configured headroom, never less than the summary reserve.
    const ceiling = window - Math.max(policy.reserveTokens ?? DEFAULT_RESERVE_TOKENS, Math.ceil((window - threshold) / 2));
    if (!session.autoCompactionEnabled || !(ceiling > threshold) || settings.getProvenance(cfgCompactionThresholdTokens) === "runtime") return;
    raised = ceiling;
    cfgCompactionThresholdTokens.override(settings, ceiling);
    if (policy.asyncEnabled && settings.getProvenance(cfgCompactionAsyncEnabled) !== "runtime") {
      suspendedSpeculation = true;
      cfgCompactionAsyncEnabled.override(settings, false);
    }
  });
}
