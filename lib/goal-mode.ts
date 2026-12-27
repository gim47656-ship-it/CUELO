import type { GoalModeState } from "@oh-my-pi/pi-coding-agent/goals/state";
import { cfgGoalContinuationModes, cfgGoalEnabled } from "@oh-my-pi/pi-coding-agent/goals/settings";
import type { Goal } from "@oh-my-pi/pi-coding-agent/tools/details/goal";
import type { GoalModeSession, GoalStatusInfo } from "./omp-types";
import { agent, canContinue, Clock, GoalAction, GoalEffect, GoalEvent, GoalFact, GoalOp, SessionRuntime } from "./native/agent";

export type { GoalStatusInfo } from "./omp-types";

export type GoalSubcommand = "set" | "show" | "pause" | "resume" | "drop" | "budget";

const subcommands = new Map<GoalSubcommand, GoalOp>([
  ["show", GoalOp.Show], ["set", GoalOp.Set], ["pause", GoalOp.Pause], ["resume", GoalOp.Resume],
  ["drop", GoalOp.Drop], ["budget", GoalOp.Budget],
]);
const refusals = [
  "", "Goal mode is disabled. Enable it in settings (goal.enabled).", "Exit plan mode first.",
  "Usage: /goal <objective>, or /goal set <objective>.",
  "Goal mode is already active. Use /goal set to replace it, or /goal drop to start over.",
  "Usage: /goal set <objective>", "Resume the current goal first, or drop it before setting a new objective.",
  "No active goal to pause.", "No paused goal to resume.", "No goal to drop.",
  "Resume the goal before adjusting the budget.", "No active goal.", "Goal is already complete.", "Usage: /goal budget <N|off>",
];

export function latestModeChange(session: GoalModeSession) {
  const entries = session.sessionManager.getEntries() as Array<{ type?: string; mode?: string; data?: Record<string, unknown> }>;
  return entries.findLast(entry => entry?.type === "mode_change");
}

/**
 * Run modes whose name in `goal.continuationModes` enables auto-continuation
 * here. CUELO is an interactive host, so it honours the shipped default
 * (`["interactive"]`); `web` lets an operator turn continuation on for the
 * browser alone.
 */
const CONTINUATION_MODE_NAMES = ["interactive", "web"];

/** Mirrors the TUI: give the operator a moment before the next turn starts. */
export const GOAL_CONTINUATION_DELAY_MS = 800;

export interface GoalCommandResult {
  message?: string;
  error?: string;
  /** Objective to submit as a user prompt once the goal is recorded. */
  prompt?: string;
  status: GoalStatusInfo | null;
}

/** Split `/goal <sub> <rest>`; anything else is a bare objective. */
export function parseGoalCommand(args: string): { sub?: GoalSubcommand; rest: string } {
  const trimmed = args.trim();
  if (!trimmed) return { rest: "" };
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return { rest: trimmed };
  const first = match[1].toLowerCase();
  if (subcommands.has(first as GoalSubcommand)) {
    return { sub: first as GoalSubcommand, rest: match[2]?.trim() ?? "" };
  }
  return { rest: trimmed };
}

/** `off` clears the budget; anything else must be a positive integer. */
export function parseGoalBudget(raw: string): { budget?: number; error?: string } {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "off") return {};
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed) || parsed <= 0 || String(parsed) !== trimmed) {
    return { error: "Goal budget must be a positive integer or `off`." };
  }
  return { budget: parsed };
}

export function isGoalContinuationEnabled(modes: unknown): boolean {
  if (!Array.isArray(modes)) return false;
  return CONTINUATION_MODE_NAMES.some((mode) => modes.includes(mode));
}

export function toGoalStatus(state: GoalModeState | undefined): GoalStatusInfo | null {
  if (!state?.goal) return null;
  return {
    objective: state.goal.objective,
    status: state.goal.status,
    enabled: state.enabled === true,
    tokensUsed: state.goal.tokensUsed,
    ...(state.goal.tokenBudget !== undefined ? { tokenBudget: state.goal.tokenBudget } : {}),
    timeUsedSeconds: state.goal.timeUsedSeconds,
  };
}

/** Same lines the TUI prints for `/goal show`. */
export function formatGoalStatus(status: GoalStatusInfo): string {
  const used = status.tokensUsed.toLocaleString();
  const budget = status.tokenBudget !== undefined
    ? `${used} / ${status.tokenBudget.toLocaleString()} (${Math.max(0, status.tokenBudget - status.tokensUsed).toLocaleString()} left)`
    : `${used} (no budget)`;
  return [
    `Objective: ${status.objective}`,
    `Status: ${status.status}${status.enabled ? "" : " (paused)"}`,
    `Tokens: ${budget}`,
    `Time spent: ${formatDuration(status.timeUsedSeconds)}`,
  ].join("\n");
}

function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${total % 60}s`;
  return `${total}s`;
}

/**
 * Rebuild a `Goal` from a persisted `mode_change` entry. Anything missing a
 * field means the record is not usable and goal mode should not be restored.
 */
export function goalFromModeData(data: unknown): Goal | undefined {
  if (!data || typeof data !== "object") return undefined;
  const goal = (data as Record<string, unknown>).goal;
  if (!goal || typeof goal !== "object") return undefined;
  const value = goal as Record<string, unknown>;
  if (
    typeof value.id !== "string"
    || typeof value.objective !== "string"
    || typeof value.status !== "string"
    || typeof value.tokensUsed !== "number"
    || typeof value.timeUsedSeconds !== "number"
    || typeof value.createdAt !== "number"
    || typeof value.updatedAt !== "number"
  ) {
    return undefined;
  }
  return {
    id: value.id,
    objective: value.objective,
    status: value.status as Goal["status"],
    tokenBudget: typeof value.tokenBudget === "number" ? value.tokenBudget : undefined,
    tokensUsed: value.tokensUsed,
    timeUsedSeconds: value.timeUsedSeconds,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

export interface GoalModeControllerOptions {
  /**
   * Runs one continuation turn. The wrapper supplies this so the turn carries
   * the same running-state bookkeeping as a browser-sent prompt.
   */
  runContinuation: (prompt: string) => Promise<void>;
  /** True while a turn (prompt, compaction, shell) is already in flight. */
  isBusy: () => boolean;
  onStatusChange?: (status: GoalStatusInfo | null) => void;
  /** Overridable so tests do not have to wait out the operator's grace period. */
  continuationDelayMs?: number;
  /** Startup already restored the provider-recorded tool selection. */
  restoredToolSelection?: boolean;
}

/**
 * The half of omp's goal mode that does not belong to the TUI: entering and
 * leaving the mode, the goal tool, and the continuation loop that keeps the
 * agent working towards the objective between turns.
 *
 * omp ships goal mode as `InteractiveMode` methods driven by `handleTui`, so
 * `/goal` never reached ACP/text hosts like this one — the browser forwarded
 * it to the model as an ordinary prompt. This drives the same `GoalRuntime`
 * the TUI does, so a goal survives moving between the two.
 */
export class GoalModeController {
  #session: GoalModeSession;
  #options: GoalModeControllerOptions;
  /** Tool set to restore on exit; also marks "we entered the mode". */
  #previousTools: string[] | undefined;
  #continuationTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #runtime: SessionRuntime;
  #restorePromise: Promise<void> | undefined;

  constructor(session: GoalModeSession, options: GoalModeControllerOptions, runtime = new SessionRuntime()) {
    this.#runtime = runtime;
    this.#session = session;
    this.#options = options;
  }

  getStatus(): GoalStatusInfo | null {
    return toGoalStatus(this.#session.getGoalModeState?.());
  }

  get enabled(): boolean {
    return this.#session.getGoalModeState?.()?.enabled === true;
  }

  /** The next continuation turn is waiting out its grace period. */
  get continuationScheduled(): boolean {
    return !!this.#runtime.goal(GoalEvent.Scheduled);
  }

  dispose(): void {
    this.#apply(this.#runtime.goal(GoalEvent.Dispose));
  }

  /**
   * Re-attach to a goal persisted by an earlier run of this session — the TUI
   * or a previous browser session. `onThreadResumed` pauses a goal that was
   * active when its process went away, so nothing auto-continues until the
   * operator asks for it.
   */
  restore(): Promise<void> {
    this.#restorePromise ??= this.#restore();
    return this.#restorePromise;
  }

  async #restore(): Promise<void> {
    if (this.#session.getGoalModeState?.()) return;
    const mode = latestModeChange(this.#session);
    const recorded = mode?.mode === "goal" || mode?.mode === "goal_paused";
    const goal = recorded ? goalFromModeData(mode.data) : undefined;
    const next = agent().goal_command(GoalOp.Restore, (recorded ? GoalFact.Recorded : 0)
      | (goal ? GoalFact.Arg : 0) | (recorded && !this.#goalSettingEnabled() ? GoalFact.Disabled : 0));
    switch (next) {
      case GoalAction.None: return;
      case GoalAction.Clear:
        this.#session.goalRuntime.clearAccounting();
        this.#session.sessionManager.appendModeChange("none");
        return;
      case GoalAction.Forget:
        this.#session.sessionManager.appendModeChange("none");
        return;
      case GoalAction.Restore:
        if (!goal) throw new Error("Missing goal record");
        this.#session.setGoalModeState?.({ enabled: mode?.mode === "goal", mode: "active", goal });
        break;
      default: throw new Error(`Unexpected goal recovery: ${next}`);
    }
    const restored = await this.#session.goalRuntime.onThreadResumed();
    const tools = agent().goal_command(GoalOp.Restored, (restored?.goal ? GoalFact.Recorded : 0)
      | (this.#options.restoredToolSelection ? GoalFact.RestoredTools : 0));
    if (tools === GoalAction.None) return;
    this.#previousTools = this.#baseTools();
    if (tools === GoalAction.Install) await this.#install(this.#previousTools);
    this.#notifyStatus();
  }

  /** Dispatch `/goal [subcommand] [args]`. */
  async handleCommand(args: string): Promise<GoalCommandResult> {
    // A goal persisted by an earlier run is restored in the background at
    // attach; act on the settled state, not a half-restored one.
    await this.restore().catch(() => {});
    const { sub, rest } = parseGoalCommand(args);
    const op = sub ? subcommands.get(sub)! : GoalOp.Bare;
    const decision = agent().goal_command(op, this.#facts()
      | (this.#goalSettingEnabled() ? 0 : GoalFact.Disabled)
      | (this.#session.getPlanModeState?.()?.enabled ? GoalFact.Plan : 0) | (rest ? GoalFact.Arg : 0));
    if (decision < 0) return this.#fail(refusals[-decision]);
    const runtime = this.#session.goalRuntime;
    switch (decision) {
      case GoalAction.Show: {
        const status = this.getStatus();
        return status ? { message: formatGoalStatus(status), status } : this.#fail("No goal set.");
      }
      case GoalAction.Create:
      case GoalAction.Resume:
      case GoalAction.Replace: {
        const replacing = decision === GoalAction.Replace;
        const resuming = decision === GoalAction.Resume;
        const tools = replacing ? undefined : this.#baseTools();
        const state = resuming ? await runtime.resumeGoal() : replacing
          ? await runtime.replaceGoal({ objective: rest }) : await runtime.createGoal({ objective: rest });
        if (tools) {
          this.#previousTools = tools;
          await this.#install(tools);
        }
        this.#session.setGoalModeState?.(state);
        const event = resuming ? GoalEvent.Resume : replacing ? GoalEvent.Replace : GoalEvent.Create;
        const effects = this.#runtime.goal(event, +this.#session.isStreaming);
        if (effects & GoalEffect.Steer) await this.#session.sendGoalModeContext({ deliverAs: "steer" });
        this.#apply(effects);
        if (resuming) return { message: "Goal mode resumed.", status: this.getStatus() };
        return { message: replacing ? "Goal replaced." : "Goal mode enabled.", prompt: rest, status: this.getStatus() };
      }
      case GoalAction.Pause:
      case GoalAction.Drop: {
        const pause = decision === GoalAction.Pause;
        if (pause) await runtime.pauseGoal();
        else await runtime.dropGoal();
        await this.#exit(false);
        return { message: pause ? "Goal mode paused." : "Goal dropped.", status: this.getStatus() };
      }
      case GoalAction.Budget: {
        const { budget, error } = parseGoalBudget(rest);
        if (error) return this.#fail(error);
        await runtime.onBudgetMutated(budget);
        this.#apply(this.#runtime.goal(GoalEvent.Budget));
        return {
          message: budget === undefined ? "Goal budget cleared." : `Goal budget set to ${budget.toLocaleString()}.`,
          status: this.getStatus(),
        };
      }
      default: throw new Error(`Unexpected goal command: ${decision}`);
    }
  }

  /**
   * Reconcile with a tool-set change made elsewhere (the browser's tool preset
   * picker). While a goal is live the goal tool has to survive it, or the
   * agent loses the ability to complete or drop the goal it is working on.
   */
  reconcileToolNames(toolNames: string[]): string[] {
    if (agent().goal_command(GoalOp.Reconcile, this.#facts()) !== GoalAction.KeepTool) return toolNames;
    this.#previousTools = toolNames.filter((name) => name !== "goal");
    return [...new Set([...toolNames, "goal"])];
  }

  /** A real prompt from the operator means the next continuation is wanted. */
  onUserPrompt(): void {
    this.#apply(this.#runtime.goal(GoalEvent.User));
  }

  onAbort(): void {
    this.#apply(this.#runtime.goal(GoalEvent.Abort));
  }

  #facts() {
    const state = this.#session.getGoalModeState?.();
    return (state ? GoalFact.Recorded : 0) | (state?.enabled ? GoalFact.Enabled : 0)
      | (state?.goal?.status === "paused" ? GoalFact.Paused : 0)
      | (state?.goal?.status === "complete" ? GoalFact.Complete : 0);
  }

  async handleSessionEvent(event: { type: string; [key: string]: unknown }): Promise<void> {
    let effects: number;
    switch (event.type) {
      case "agent_start": effects = this.#runtime.goal(GoalEvent.Start); break;
      case "tool_execution_start": effects = this.#runtime.goal(GoalEvent.Tool); break;
      case "agent_end":
        effects = this.#runtime.goal(GoalEvent.End, this.#session.getGoalModeState?.()?.mode === "exiting" ? 8 : 0);
        break;
      case "goal_updated": {
        const state = event.state as GoalModeState | undefined;
        effects = this.#runtime.goal(GoalEvent.Update, (state?.goal?.status === "dropped" ? 1 : 0)
          | (state?.enabled ? 2 : 0) | (this.#previousTools ? 4 : 0));
        break;
      }
      default: return;
    }
    if (effects & (GoalEffect.Dropped | GoalEffect.Completed)) {
      await this.#exit(!!(effects & GoalEffect.Completed));
    } else this.#apply(effects);
  }

  #baseTools() {
    return this.#session.getEnabledToolNames().filter(name => name !== "goal");
  }

  #install(tools: string[]) {
    return this.#session.setActiveToolsByName([...new Set([...tools, "goal"])]);
  }

  async #exit(completed: boolean): Promise<void> {
    const previousTools = this.#previousTools;
    if (previousTools) await this.#session.setActiveToolsByName(previousTools);
    if (completed) {
      const goal = this.#session.getGoalModeState?.()?.goal;
      this.#session.setGoalModeState?.(undefined);
      this.#session.sessionManager.appendModeChange("none");
      this.#session.sessionManager.appendCustomEntry("goal-completed", {
        objective: goal?.objective,
        tokensUsed: goal?.tokensUsed,
        tokenBudget: goal?.tokenBudget,
        timeUsedSeconds: goal?.timeUsedSeconds,
      });
    }
    this.#previousTools = undefined;
    this.#apply(this.#runtime.goal(GoalEvent.Exit));
  }

  #apply(effects: number) {
    if (effects & GoalEffect.Cancel) {
      clearTimeout(this.#continuationTimer);
      this.#continuationTimer = undefined;
    }
    if (effects & GoalEffect.Save) this.#previousTools = this.#baseTools();
    if (effects & GoalEffect.Notify) this.#notifyStatus();
    if (!(effects & GoalEffect.Schedule)) return;
    const ticket = this.#runtime.clock(Clock.Arm, 0, !!this.#continuation(false));
    if (!ticket) return;
    const timer = this.#continuationTimer = setTimeout(() => {
      if (this.#continuationTimer === timer) this.#continuationTimer = undefined;
      void this.#runContinuation(ticket);
    }, this.#options.continuationDelayMs ?? GOAL_CONTINUATION_DELAY_MS);
  }

  #continuation(firing: boolean) {
    const state = this.#session.getGoalModeState?.();
    if (!state?.enabled) return;
    if (!canContinue(isGoalContinuationEnabled(cfgGoalContinuationModes.get(this.#session.settings)),
      !!this.#session.getPlanModeState?.()?.enabled, state.goal.status === "active",
      firing && this.#options.isBusy())) return;
    return this.#session.goalRuntime.buildContinuationPrompt();
  }

  async #runContinuation(ticket: number): Promise<void> {
    let prompt: string | undefined;
    try {
      prompt = this.#continuation(true);
    } catch (error) {
      this.#runtime.clock(Clock.Fire, ticket, false);
      console.error("[cuelo] failed to prepare the goal continuation:", error);
      return;
    }
    if (!this.#runtime.clock(Clock.Fire, ticket, !!prompt) || !prompt) return;
    try {
      await this.#options.runContinuation(prompt);
    } catch {
      this.#runtime.clock(Clock.Rejected, ticket);
    }
  }

  #fail(error: string): GoalCommandResult {
    return { error, status: this.getStatus() };
  }

  #goalSettingEnabled(): boolean {
    return cfgGoalEnabled.get(this.#session.settings) !== false;
  }

  #notifyStatus(): void {
    this.#options.onStatusChange?.(this.getStatus());
  }
}
