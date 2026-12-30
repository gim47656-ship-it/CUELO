import { readColdTransiently } from "@oh-my-pi/pi-coding-agent/session/cold-store";
import { isSyntheticToolResultMessage, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { hasVisibleAssistantContent } from "@oh-my-pi/pi-ai/utils/empty-completion-retry";
import { CompactionCancelledError } from "@oh-my-pi/pi-agent-core/compaction";
import { type AgentSession, getAgentDir, SessionManager } from "@oh-my-pi/pi-coding-agent";
import { executeAcpBuiltinSlashCommand, type AcpBuiltinSlashCommandResult } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { parseSlashCommand, parseSubcommand } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/parse";
import { resolveRpcSkillInvocation } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { SKILL_PROMPT_MESSAGE_TYPE, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { readPlanFile } from "@oh-my-pi/pi-coding-agent/plan-mode/plan-files";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { readRpcSubagentTranscript, RpcSubagentRegistry } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { ASYNC_JOB_MANAGER_SHUTDOWN_REASON } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ExtensionCustomFactory, ExtensionCustomOptions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AsyncLocalStorage } from "node:async_hooks";
import { cfgProvidersAutoThinkingMaxEffort } from "@oh-my-pi/pi-coding-agent/session/settings";
import { randomUUID } from "crypto";
import { existsSync, writeFileSync } from "fs";
import { access, appendFile } from "fs/promises";
import { join } from "path";
import { requestsCodexPersistent, superModeTask, SUPER_MODE_MARKER } from "../harness-contracts/super-mode";
import { validateAgentImages } from "../image-attachments";
import { invalidateModelsCache } from "../models-cache";
import { cacheSessionPath, invalidateSessionListCache } from "../session-reader";
import { recordedSessionStats } from "../session-statistics";
import { labExtensionEntries, type LabExtensionEntry } from "../plugin-lab";
import { readConfiguredModelRoleRefs } from "../model-roles";
import { findModelWithRecovery, recoverMissingModelRefs } from "../omp-runtime";
import { describeMissingModel } from "../model-discovery-recovery";
import { computerTakeoverState, revokeComputerTakeover, setComputerTakeover, type ComputerTakeoverState } from "../computer-takeover";
import { getUpdateTurnAdmissionBlock, UpdateTurnAdmissionError } from "../update-maintenance";
import { GoalModeController, latestModeChange } from "../goal-mode";
import { SubagentHistory } from "./subagent-history";
import { isThinkingCeiling, latestThinkingCeiling, THINKING_CEILING_ENTRY_TYPE } from "../thinking-ceiling";
import { AgentSessionLike, ExtensionFormDialogResultLike, ExtensionInputResultLike, ExtensionUiContextLike, OmpImageContent } from "../omp-types";
import { ExtensionAskDialogResult, ExtensionUiRequest, ExtensionUiResponse, ExtensionWidgetItem, SessionContext, SubagentSnapshot } from "../types";
import { createHeadlessCustomUi, CUSTOM_UI_THEME } from "../custom-ui-terminal";
import { requiresBlockingAsk } from "../harness-contracts/ask-autoselect-guard";
import { companyModeOn } from "../harness-contracts/company-mask";
import { prepareCompanyImages } from "../company-mode-server";
import { archiveFormHtml, finishArchivedQuestion, updateUnansweredQuestions, type UnansweredReason } from "../unanswered-questions";
import { InvalidAskDeckError, parseAskFormActivity, parseAskFormSnapshot, type PreparedAskForm, prepareAskForm, timedOutAskFormData, validateAskFormSubmission } from "../ask-form/server";
import { ASK_FORM_ACTIVITY_PREFIX } from "../ask-form/types";
import { notifySessionWorktreeClosed } from "../session-worktree/runtime";
import { isRetiredModel } from "../harness-contracts/retired-providers.mjs";
import { EXTENSION_UI_ACTIVITY, selectRequestOptions, timedOutAskResult, CUSTOM_UI_KEYBINDINGS } from "./extension-ui";
import type { PendingUiResponse, ActiveCustomUi, ExtensionUiRequestBody, ExtensionBindingOptions } from "./extension-ui";
import { runEndingOf } from "./events";
import {
  Activation, agent, Bind, Dialog, DialogEffect, Drain, EventEffect, Fact, Finish, Life, Overlay,
  Release, Reload, restorePlan, Review, reviewPlan, SessionRuntime, State, Stop, ViewEffect,
} from "../native/agent";
import type { AgentEvent, EventListener, SessionSnapshotEvent, EventSubscriptionOptions } from "./events";
import { assertUpdateTurnAdmission, resolveForkEntryId, getAvailableSlashCommands } from "./commands";
import type { ForkBranchEntry } from "./commands";
import { snapshotProviderAccount, pinProviderAccount, rollbackModelTransaction, describeRollback, lastModelChangeRole } from "./model-account";
import type { ProviderAccountSnapshot } from "./model-account";
import { TOOL_SELECTION_ENTRY_TYPE, withExtensionTools, listTools } from "./tools";
import type { RestoredRpcTools } from "./tools";
import { drainJobManagerOf, backgroundJobManagerOf, delay } from "./job-manager";
import { captureQueue, restoreQueue, type DrainQueueAgent, type DrainState } from "./drain";
import { getListenerHandovers, notifyRunningChange, notifySessionFailed, scheduleRunningChange, trackSessionTeardown } from "./registry";
import { startRpcSession } from "./start";
import { workCard, continueWork } from "./work-card";

/**
 * 서버가 받은 사용자 스티어링을 한 줄씩 남긴다. 세션 기록(steering:true)과 대조해
 * 모델 대화에 기록되지 않은 스티어링(전달 누락)을 측정하기 위한 것이다.
 * 본문은 남기지 않고 길이만 남긴다. 기록 실패는 스티어링 전달을 막지 않는다.
 */
function recordSteeringReceived(sessionId: string | undefined, via: "steer" | "prompt", text: unknown): void {
  // 요청 경로를 막지 않도록 비동기로 남긴다. 줄마다 ts가 있어 순서는 대조에 영향이 없다.
  appendFile(
    join(getAgentDir(), "steering-received.jsonl"),
    `${JSON.stringify({ ts: Date.now(), sessionId: sessionId ?? null, via, length: typeof text === "string" ? text.length : 0 })}\n`,
  ).catch(() => {
    // 측정용 기록이다. 실패해도 전달 경로에는 영향이 없어야 한다.
  });
}

// The SDK prepares memory before before_agent_start and otherwise uses the entire
// RPC message as its query. Decorate only this session's first-turn lookup: guards,
// the model and the transcript must still receive the original request.
const focusedRecall = new WeakSet<NonNullable<ReturnType<AgentSession["getMnemopiSessionState"]>>>();
function focusSuperModeRecall(session: AgentSessionLike): void {
  const state = (session as Partial<Pick<AgentSession, "getMnemopiSessionState">>).getMnemopiSessionState?.();
  if (!state || state.hasRecalledForFirstTurn || focusedRecall.has(state)) return;
  const prepare = state.beforeAgentStartPrompt.bind(state);
  state.beforeAgentStartPrompt = (prompt, ...args) => prepare(superModeTask(prompt), ...args);
  focusedRecall.add(state);
}

/** One string per loaded Plugin Lab set: ids, entry paths, and the newest file time of each plugin. */
export function labSignatureOf(entries: readonly LabExtensionEntry[]): string {
  return entries.map((entry) => entry.signature).join("|");
}

// The SDK's local classifier sees the model ladder but not the user's ceiling.
// Share only a scoped predicate with the separately loaded harness extension.
// The harness resolves the predicate by process-global symbol, including
// when Next loads the sender and the wrapper through different route bundles.
const effortKey = Symbol.for("cuelo.webAutoMax.scope");
const effortHost = globalThis as typeof globalThis & { [effortKey]?: AsyncLocalStorage<WeakRef<AgentSessionLike>> };
const effortScope = effortHost[effortKey] ??= new AsyncLocalStorage<WeakRef<AgentSessionLike>>();
Reflect.set(globalThis, Symbol.for("cuelo.webAutoMax"), (provider: string, id: string) => {
  const session = effortScope.getStore()?.deref();
  if (!session || session.model?.provider !== provider || session.model.id !== id) return false;
  return (session.thinkingLevelCeiling ?? "max") === "max" &&
    cfgProvidersAutoThinkingMaxEffort.get(session.settings) === "max";
});

/** Child agents whose turns already go through the update fence. */
const fencedChildAgents = new WeakSet<object>();

// Inspect only the last step, before the provider projection can discard
// synthetic result markers. A skipped call emits tool_execution_start too;
// that event alone is not progress. Loop notices can follow the actual result.
function modelStep(messages: readonly AgentMessage[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "user" || (message.role === "custom" && message.attribution === "user")) return "input";
    if (message.role === "toolResult") {
      if (!isSyntheticToolResultMessage(message)) return "tool";
      if (message.details?.source === "assistant_stop_length") return "cut";
    }
    if (message.role === "assistant") {
      if (!message.content.some(block => block.type === "toolCall") && hasVisibleAssistantContent(message)) return "visible";
      break;
    }
  }
  return "none";
}

export class AgentSessionWrapper {
  private listeners: EventListener[] = [];
  private pendingUiResponses = new Map<string, PendingUiResponse & { ticket: number }>();
  private keepAliveListeners = new Set<EventListener>();
  private pendingUiRequests = new Map<string, AgentEvent>();
  private activeCustomUis = new Map<string, ActiveCustomUi>();
  private extensionStatuses = new Map<string, string>();
  private extensionWidgets = new Map<string, ExtensionWidgetItem>();
  private readonly runtime = new SessionRuntime();
  private effortSession?: WeakRef<AgentSessionLike>;
  private get _alive() { return !this.runtime.has(State.Dead); }
  // When the compaction in flight began here and what triggered it, so a reopened tab's
  // banner keeps counting from the real start instead of from zero.
  private compactionStarted: { at: number; reason: string | null } | null = null;
  private extensionBindingPromise: Promise<void> | null = null;
  private unsubscribe: (() => void) | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private onDestroyCallback: (() => void) | null = null;
  private shutdownPromise: Promise<void> | null = null;
  private readonly subagents: RpcSubagentRegistry;
  private subagentHistory?: SubagentHistory;
  private goalModeController: GoalModeController | null = null;
  private drainAbort: Promise<void> | null = null;
  /** How the current or last run was cut short: it failed, or `abort` stopped it. Null once a run starts or goes on. */
  get runEnding(): "failed" | "stopped" | null {
    const state = this.runtime.life(Life.Read);
    return state & State.Failed ? "failed" : state & State.Stopped ? "stopped" : null;
  }
  set runEnding(value: "failed" | "stopped" | null) {
    this.runtime.life(Life.Ending, value === "failed" ? State.Failed : value === "stopped" ? State.Stopped : 0);
  }
  /** True when this session uses the runtime's shared Settings instance (cwd equals the server's cwd). */
  sharesRuntimeSettings = false;
  /** Plugin Lab extension set this session loaded (`labSignatureOf`); `reload` restarts the session when it changed. */
  labSignature = "";
  /** The wrapper that took over this one's event listeners on a Plugin Lab restart. */
  private handedOverTo: AgentSessionWrapper | null = null;

  constructor(
    public readonly inner: AgentSessionLike,
    eventBus: ConstructorParameters<typeof RpcSubagentRegistry>[0],
    private readonly stopResumeToolReplay?: RestoredRpcTools,
    readonly restrictTools?: readonly string[],
    private readonly questionArchiveDir?: string,
  ) {
    // The pinned SDK uses the same Agent instance for both fresh prompts and
    // autonomous continuations. Guard before it claims a run or dequeues input,
    // including if the SDK scheduled the dispatch before the ack was written.
    const agent = inner.agent as Partial<Pick<AgentSession["agent"], "prompt" | "continue">>;
    if (agent?.prompt) agent.prompt = this.fenceSdkDispatch(agent.prompt);
    if (agent?.continue) agent.continue = this.fenceSdkDispatch(agent.continue);
    // SDK extension actions do not go through send(). Refuse new submissions
    // before preprocessing and keep any earlier submissions visible to the ack.
    const session = inner as AgentSessionLike & Partial<Pick<AgentSession, "sendCustomMessage" | "sendUserMessage">>;
    if (session.sendCustomMessage) session.sendCustomMessage = this.fenceSdkDispatch(session.sendCustomMessage, true);
    if (session.sendUserMessage) session.sendUserMessage = this.fenceSdkDispatch(session.sendUserMessage, true);
    if (session.steer) session.steer = this.fenceSdkDispatch(session.steer, true);
    if (session.followUp) session.followUp = this.fenceSdkDispatch(session.followUp, true);
    this.subagents = new RpcSubagentRegistry(eventBus, (frame) => {
      const effects = this.runtime.event(frame.type);
      if (!effects) return;
      (this.subagentHistory ??= new SubagentHistory(this.runtime)).observe(frame, this.subagents);
      const event = frame as unknown as AgentEvent;
      this.emit(event);
      if (effects & EventEffect.Reset) this.resetIdleTimer();
      if (effects & EventEffect.DeferNotify) scheduleRunningChange();
      if (effects & EventEffect.Notify) notifyRunningChange();
    });
    this.subagents.setSubscriptionLevel("progress");
  }

  private fenceSdkDispatch<F extends (...args: never[]) => Promise<unknown>>(dispatch: F, trackSubmission = false): F {
    return new Proxy(dispatch, {
      apply: (target, receiver, args) => {
        try {
          assertUpdateTurnAdmission(this.sessionId);
          const operation = Reflect.apply(target, receiver, args) as ReturnType<F>;
          if (trackSubmission) {
            this.runtime.life(Life.Submit);
            const settled = () => { this.runtime.life(Life.Submitted); };
            void operation.then(settled, settled);
          } else this.runtime.life(Life.Refuse, 0);
          return operation;
        } catch (error) {
          if (error instanceof UpdateTurnAdmissionError) {
            this.runtime.life(Life.Refuse, 1);
            // The SDK can consume a detached send/continuation's rejection.
            console.warn(`[update-drain] ${this.sessionId}: ${error.message} — SDK turn rejected`);
          }
          return Promise.reject(error);
        }
      },
    });
  }

  private getSubagentSnapshots(): SubagentSnapshot[] {
    return this.subagentHistory?.snapshot(this.subagents) ?? [];
  }

  get sessionId(): string {
    return this.inner.sessionId;
  }

  get sessionFile(): string {
    return this.inner.sessionFile ?? "";
  }

  get cwd(): string {
    return this.inner.sessionManager.getCwd();
  }

  isAlive(): boolean {
    return this._alive;
  }

  /** 사용자 답(ask·승인 등 확장 UI)을 기다리는 중인지. 재시작 뒤 자동 재개 대상에서 빼는 근거다. */
  isWaitingForUser(): boolean {
    return !!this.runtime.life(Life.Waiting);
  }

  get isPromptRunning(): boolean {
    return this.runtime.has(State.Prompt);
  }

  isRunning(): boolean {
    return !!this.runtime.life(Life.Running, +this.sdkBusy());
  }

  private sdkBusy(): boolean {
    return this._alive && !!(this.inner.isStreaming || this.inner.isRunActive || this.inner.isCompacting ||
      this.inner.isBashRunning || this.subagents.getSubagents().length > 0);
  }

  /**
   * 지금 종료해도 잃을 작업이 없는지. `isRunning()`에 더해, 턴이 끝난 뒤에도 남는
   * background job·배달 대기 결과, 응답을 기다리는 확장 UI, 다음 연속 턴을 걸어 둔
   * active goal, 이미 걸린 닫힘 예약을 모두 진행 중인 작업으로 본다.
   */
  isSafelyIdle(): boolean {
    if (!this.runtime.life(Life.Safe, +this.sdkBusy())) return false;
    if (this.inner.queuedMessageCount > 0) return false;
    if ("hasAdmittedSubmission" in this.inner && this.inner.hasAdmittedSubmission === true) return false;
    if ("hasPendingWake" in this.inner && this.inner.hasPendingWake === true) return false;
    const manager = backgroundJobManagerOf(this.inner);
    if (manager && (manager.getRunningJobs().length > 0 || manager.hasPendingDeliveries())) return false;
    // 배달됐지만 아직 턴에 주입되지 않은 결과(코어 yield queue)도 곧 턴을 다시 깨운다.
    if (this.inner.wakeSources !== undefined) return false;
    const goal = this.inner.getGoalModeState?.();
    return !(goal?.enabled && goal.goal.status === "active");
  }

  /**
   * 삭제 직전의 닫힘 예약. 실행 여부 판정과 예약 표시가 같은 동기 구간에서
   * 끝나므로, 그 사이에 다른 요청이 끼어들어 새 프롬프트를 시작할 수 없다.
   * `onlyWhenIdle`이면 예약 시점에 실행 중인 세션은 예약하지 않고 false를 돌려준다.
   * 이미 종료된 세션은 더 잃을 작업이 없으므로 true다.
   */
  beginClose({ onlyWhenIdle = false }: { onlyWhenIdle?: boolean } = {}): boolean {
    return !!this.runtime.life(Life.Close, onlyWhenIdle ? (this.sdkBusy() ? 2 : 1) : 0);
  }

  /**
   * 삭제가 실패해 세션을 계속 쓸 때 예약을 되돌린다. 이미 종료가 시작됐다면
   * 되돌릴 것이 없으므로 그대로 둔다(멈춘 채 남는 래퍼를 만들지 않는다).
   */
  cancelClose(): void {
    this.runtime.life(Life.CancelClose);
  }

  bindToolUiContext(setter: (uiContext: ExtensionUiContextLike, hasUI: boolean) => void): void {
    setter(this.createExtensionUiContext(), true);
  }

  /**
   * Add a ceiling alongside the SDK's quota and extension gates. Input at a
   * queue boundary resets the resample count. Live steering can instead
   * interrupt an in-flight generation inside the same SDK turn: the core
   * may keep its own count and stop earlier. Never reopen a turn it ended.
   */
  bindModelLoop(session: AgentSession): void {
    let run: WeakRef<AbortSignal> | undefined;
    let step: ReturnType<typeof modelStep> = "none";
    session.addDisposer(session.agent.addBeforeModelCallHook((signal, context) => {
      // A fresh dispatch can begin with a resumed transcript ending in old cuts.
      step = signal && run?.deref() !== signal ? "none" : modelStep(context.messages);
    }));
    session.addDisposer(session.agent.addBeforeModelCall((_context, signal) => {
      const fresh = signal !== run?.deref();
      if (fresh) run = signal ? new WeakRef(signal) : undefined;
      const progress = step === "input" || step === "tool" || step === "visible";
      if (!this.runtime.allowSample(fresh, progress, step === "cut")) {
        return { stop: true, reason: "Tool calls repeatedly exceeded the model output limit" };
      }
    }));
  }


  /**
   * `onAgentStart` runs once, on the session's first `agent_start`. It lets the caller hold work
   * (hint compression) that must not run while a finished session is only being opened.
   */
  start(onAgentStart?: () => void): void {
    if (!this.runtime.activate(Activation.Start)) return;
    this.syncPlanModeFromSession();
    void this.goalMode.restore().catch((error) => {
      console.error(
        "[cuelo] failed to restore goal mode:",
        error instanceof Error ? error.message : error,
      );
    });
    this.unsubscribe = this.inner.subscribe((sdkEvent) => {
      const effects = this.runtime.event(sdkEvent.type);
      if (!effects) return;
      if (effects & EventEffect.Hint) onAgentStart?.();
      // SDK interfaces need no index signature; web consumers retain every event field unchanged.
      const event = sdkEvent as AgentEvent;
      if (effects & EventEffect.Invalidate) invalidateSessionListCache();
      if (effects & EventEffect.Reset) this.resetIdleTimer();
      if (effects & (EventEffect.Compact | EventEffect.Reason)) {
        const reason = typeof event.reason === "string" ? event.reason : null;
        this.compactionStarted = {
          at: effects & EventEffect.Compact ? Date.now() : this.compactionStarted?.at ?? Date.now(),
          reason: reason ?? this.compactionStarted?.reason ?? null,
        };
      } else if (effects & EventEffect.Clear) {
        this.compactionStarted = null;
      }
      this.emit(event);
      if (effects & EventEffect.Notify) notifyRunningChange();
      if (!(effects & EventEffect.Goal)) return;
      void this.goalMode.handleSessionEvent(event).catch((error) => {
        console.error(
          "[cuelo] goal mode failed to handle a session event:",
          error instanceof Error ? error.message : error,
        );
      });
    });
    this.resetIdleTimer();
    notifyRunningChange();
  }

  setForceEmptySystemPrompt(force: boolean): void {
    this.runtime.activate(Activation.SetEmpty, force);
    this.applyForcedEmptySystemPrompt();
  }

  beginExtensionBinding(options: ExtensionBindingOptions = {}): void {
    void this.ensureExtensionsBound(options).catch((err) => {
      console.error("[cuelo] failed to dispatch session_start to extensions:", err instanceof Error ? err.message : err);
    });
  }

  async waitUntilReady(): Promise<void> {
    await this.waitForExtensionsBound();
  }

  private ensureExtensionsBound(options: ExtensionBindingOptions = {}): Promise<void> {
    const binding = this.runtime.activate(Activation.Bind, options.forceEmptySystemPrompt);
    if (binding === Bind.Done) {
      this.applyForcedEmptySystemPrompt();
      return Promise.resolve();
    }
    if (binding === Bind.Join) {
      if (!this.extensionBindingPromise) throw new Error("Missing extension startup");
      return this.extensionBindingPromise;
    }
    // Publish the join target before a startup hook can reenter this wrapper.
    const pending = Promise.withResolvers<void>();
    this.extensionBindingPromise = pending.promise;
    void (async () => {
      // omp wires extensions the same way for every non-interactive host; reuse
      // its shared initializer so CUELO sessions expose exactly the action set
      // `omp --mode rpc` does, then layer our browser-backed UI context on top.
      await initializeExtensions(this.inner as never, {
        uiContext: this.createExtensionUiContext() as never,
        reportSendError: (action, error) => this.emit({
          type: "extension_error",
          extensionPath: action,
          event: "send",
          error: error.message,
        }),
        reportRuntimeError: (error) => this.emit({
          type: "extension_error",
          extensionPath: error.extensionPath,
          event: error.event,
          error: error.error,
        }),
        onShutdown: () => this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "notify",
          notifyType: "warning",
          message: "Extension requested shutdown, but shutdown is not supported in CUELO.",
        } as ExtensionUiRequest as AgentEvent),
      });
      let action = this.runtime.activate(Activation.Bound, !!this.stopResumeToolReplay?.reapplyAfterStartup);
      if (action === Bind.Replay) {
        await this.stopResumeToolReplay?.reapplyAfterStartup?.();
        action = this.runtime.activate(Activation.Bound);
      }
      if (action !== Bind.Ready) return;
      this.applyForcedEmptySystemPrompt();
      console.log(`[cuelo] session_start dispatched to extensions for session ${this.inner.sessionId}`);
    })().then(pending.resolve, err => {
      this.runtime.activate(Activation.Failed);
      pending.reject(err);
    });

    return this.extensionBindingPromise;
  }

  private async waitForExtensionsBound(): Promise<void> {
    try {
      if (this.extensionBindingPromise) await this.extensionBindingPromise;
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }
  }

  private async shutdownAfterCommittedFork(newSessionId: string): Promise<void> {
    try {
      await this.shutdown("fork");
    } catch (error) {
      // The forked session is already persisted. Cleanup failures must not
      // hide its id from the browser and strand the committed transition.
      console.error(
        `[cuelo] fork created session ${newSessionId}, but wrapper shutdown failed:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  private applyForcedEmptySystemPrompt(): void {
    if (this.runtime.activate(Activation.Empty) && this.inner.agent.state) {
      this.inner.agent.state.systemPrompt = [];
    }
  }
  /**
   * Goal mode lives server-side so an active goal keeps working through the
   * continuation loop whether or not a browser tab is watching.
   */
  private get goalMode(): GoalModeController {
    if (!this.goalModeController) {
      this.goalModeController = new GoalModeController(this.inner, {
        restoredToolSelection: this.stopResumeToolReplay !== undefined,
        isBusy: () => !!this.runtime.life(Life.GoalBusy, +(this.inner.isStreaming || this.inner.isCompacting || this.inner.isBashRunning)),
        runContinuation: (prompt) => this.runGoalContinuation(prompt),
        onStatusChange: (status) => this.emit({ type: "goal_status", status }),
      }, this.runtime);
    }
    return this.goalModeController;
  }

  /**
   * Send one goal continuation turn. It is a hidden custom message rather than
   * a prompt so it does not appear as something the operator typed, but the
   * browser must still see the session go busy, exactly as for a real prompt.
   */
  private async runGoalContinuation(prompt: string): Promise<void> {
    const maintenance = getUpdateTurnAdmissionBlock(this.sessionId);
    if (!this.runtime.life(Life.StartGoal, +!!maintenance)) {
      if (!maintenance) throw new Error("Missing update admission block");
      const error = new UpdateTurnAdmissionError(maintenance);
      // The update, or its failure, wakes this session again.
      this.emit({ type: "prompt_error", errorMessage: error.message, runContinues: true });
      throw error;
    }
    notifyRunningChange();
    try {
      await this.inner.promptCustomMessage({
        customType: "goal-continuation",
        content: prompt,
        display: false,
        attribution: "user",
      });
    } catch (error) {
      this.emit({
        type: "prompt_error",
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      this.runtime.life(Life.FinishGoal);
      this.resetIdleTimer();
      this.emit({ type: "prompt_done" });
      notifyRunningChange();
    }
  }

  private syncPlanModeFromSession(): void {
    const current = this.inner.getPlanModeState?.();
    const mode = current ? undefined : latestModeChange(this.inner);
    const path = mode?.data?.planFilePath;
    const action = restorePlan(current?.enabled, mode?.mode, path);
    if (action === 2 && typeof path === "string") {
      this.inner.setPlanModeState?.({
        enabled: true, planFilePath: path, reentry: true,
        workflow: mode?.data?.workflow === "sequential" ? "sequential" : "parallel",
      });
    }
    if (action) {
      this.inner.setPlanProposalHandler?.(title => this.handlePlanProposal(title));
    }
  }

  private async handlePlanProposal(title: string): Promise<{
    content: Array<{ type: "text"; text: string }>;
    details?: unknown;
  }> {
    const state = this.inner.getPlanModeState?.();
    const vm = agent();
    if (!state?.enabled || !this.inner.preparePlanForReview) {
      throw new Error("Plan mode is not active.");
    }

    const review = await this.inner.preparePlanForReview(title);
    const planFilePath = review.details?.planFilePath;
    const resolvedTitle = review.details?.title;
    if (!planFilePath || !resolvedTitle) {
      throw new Error("The proposed plan could not be resolved.");
    }

    const planContent = await readPlanFile(planFilePath, {
      cwd: this.cwd,
      localProtocolOptions: {
        getArtifactsDir: () => this.inner.sessionManager.getArtifactsDir(),
        getSessionId: () => this.inner.sessionManager.getSessionId(),
      },
    });
    if (!planContent?.trim()) {
      throw new Error(`Plan file not found at ${planFilePath}`);
    }

    const responseValue = await this.requestExtensionUi(
      { method: "plan_review", title: resolvedTitle, planFilePath, planContent },
      JSON.stringify({ action: "refine" }),
      (response) => "value" in response ? response.value : JSON.stringify({ action: "refine" }),
    );
    let choice: { action?: unknown; feedback?: unknown } = {};
    try {
      choice = JSON.parse(responseValue) ?? {};
    } catch {
      // Treat malformed or stale browser responses as a request to keep planning.
    }

    const details = { planFilePath, title: resolvedTitle, planExists: true };
    let action = reviewPlan(choice.action === "approve", state.planFilePath !== planFilePath);
    while (action !== Review.Approved && action !== Review.Refine) {
      switch (action) {
        case Review.Reference: this.inner.setPlanReferencePath?.(planFilePath); break;
        case Review.Exit:
          this.inner.setPlanProposalHandler?.(null);
          this.inner.setPlanModeState?.(undefined);
          break;
        case Review.Commit: this.inner.sessionManager.appendModeChange("none"); break;
        case Review.Move:
          this.inner.setPlanModeState?.({ ...state, planFilePath });
          break;
        case Review.Persist: this.inner.sessionManager.appendModeChange("plan", { planFilePath }); break;
        default: throw new Error(`Unexpected plan review effect: ${action}`);
      }
      action = vm.review_step(action, 0);
    }
    if (action === Review.Approved) {
      return {
        content: [{
          type: "text",
          text: `Plan approved at ${planFilePath}. Plan mode exited; proceed with the implementation.`,
        }],
        details,
      };
    }

    const feedback = typeof choice.feedback === "string" ? choice.feedback.trim() : "";
    return {
      content: [{
        type: "text",
        text: [
          "Plan refinement requested.",
          feedback ? `User feedback:\n${feedback}` : "",
          `Update the plan file, then submit it again with \`propose\`. Use this title: ${JSON.stringify(resolvedTitle)}.`,
        ].filter(Boolean).join("\n\n"),
      }],
      details,
    };
  }

  /**
   * 세션 파일에 이미 기록된 정본 snapshot을 같은 세션 SSE listener에 알린다.
   * 저장보다 먼저 emit하지 않으며, 재연결 복구는 영속 transcript의 초기 snapshot이 맡는다.
   */
  publishSessionSnapshot(entryId: string, context: SessionContext): void {
    this.emit({
      type: "session_snapshot",
      sessionId: this.sessionId,
      entryId,
      context,
    } satisfies SessionSnapshotEvent);
  }


  private emit(event: AgentEvent): void {
    // A failed SSE write can unsubscribe itself while this event is being dispatched.
    const count = this.listeners.length;
    const listeners = count > 1 ? this.listeners.slice() : this.listeners;
    for (let i = 0; i < count; i++) {
      const listener = listeners[i];
      try { listener(event); } catch (error) { console.error("[pi-web] event listener failed", error); }
    }
    const ending = runEndingOf(event);
    if (ending && this.runtime.ending(ending, event.type === "agent_end")) notifySessionFailed(this.sessionId);
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) {
      this.idleTimer.refresh();
      return;
    }
    const delay = this.runtime.life(Life.Timeout);
    if (delay) this.idleTimer = setTimeout(() => this.expireIfIdle(), delay);
  }

  private expireIfIdle(): void {
    // Only visible queues count here. Hidden advisor notices do not keep a session alive.
    const held = this.runtime.activate(Activation.Held) || this.sdkBusy();
    const queued = held ? undefined : this.inner.getQueuedMessages();
    const expiry = this.runtime.life(Life.Expiry, +!!(held || queued?.steering.length || queued?.followUp.length));
    if (!expiry) return;
    if (expiry > 1) return this.resetIdleTimer();
    void this.shutdown("idle").catch((error) => {
      console.error("[cuelo] failed to shut down idle session:", error);
    });
  }

  private persistBashOnlySession(): void {
    const manager = this.inner.sessionManager;
    const sessionFile = manager.getSessionFile();
    if (!sessionFile || existsSync(sessionFile)) return;

    const header = manager.getHeader();
    if (!header) return;

    const content = readColdTransiently(() => [header, ...manager.getEntries()]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n");
    writeFileSync(sessionFile, content, { encoding: "utf8", flag: "wx" });

    // omp normally delays the first flush until an assistant message exists.
    // A leading shell command has no assistant message, so mark this SDK
    // manager as flushed after writing its own generated entries.
    (manager as unknown as { flushed: boolean }).flushed = true;
    cacheSessionPath(this.inner.sessionId, sessionFile);
  }

  onEvent(listener: EventListener, options: EventSubscriptionOptions = {}): () => void {
    this.listeners.push(listener);
    if (options.keepAlive) {
      const attach = this.runtime.activate(Activation.Attach, !this.keepAliveListeners.has(listener));
      this.keepAliveListeners.add(listener);
      if (attach) this.resetIdleTimer();
    }
    for (const event of this.pendingUiRequests.values()) listener(event);
    return () => {
      // After a Plugin Lab restart the listener lives on the wrapper that took over.
      const host = this.listenerHost();
      const i = host.listeners.indexOf(listener);
      if (i !== -1) host.listeners.splice(i, 1);
      const releasedKeepAlive = host.keepAliveListeners.delete(listener);
      if (releasedKeepAlive && host.runtime.activate(Activation.Release)) {
        host.resetIdleTimer();
      }
    };
  }

  /** Everything on screen waiting for the user, including inbox forms and custom views that do not block the turn. */
  getPendingUiRequests(): ExtensionUiRequest[] {
    return [...this.pendingUiRequests.values()] as unknown as ExtensionUiRequest[];
  }

  getPendingExtensionUiIds(): string[] {
    return [...this.pendingUiResponses.keys()];
  }

  private listenerHost(): AgentSessionWrapper {
    return this.handedOverTo ? this.handedOverTo.listenerHost() : this;
  }

  private adoptListeners(listeners: readonly EventListener[], keepAlive: ReadonlySet<EventListener>): void {
    for (const listener of listeners) {
      this.listeners.push(listener);
      if (keepAlive.has(listener) && !this.keepAliveListeners.has(listener)) {
        this.runtime.activate(Activation.Attach, true);
        this.keepAliveListeners.add(listener);
      }
    }
    this.resetIdleTimer();
  }

  /** Move this stopped wrapper's open event streams to the wrapper that now serves its session. */
  handOverListenersTo(next: AgentSessionWrapper, keepAlive: ReadonlySet<EventListener>): void {
    const listeners = this.listeners;
    this.listeners = [];
    this.handedOverTo = next;
    next.adoptListeners(listeners, keepAlive);
  }

  private async reloadPlugins(checkLab: boolean): Promise<boolean> {
    await this.waitForExtensionsBound();
    const vm = agent();
    let action: Reload = vm.reload_step(Reload.Begin, +checkLab);
    let file: string | undefined;
    const sessionId = this.sessionId;
    for (;;) {
      let result = false;
      switch (action) {
        case Reload.List: {
          const entries = await labExtensionEntries().catch((error: unknown) => {
            console.error("[plugin-lab] failed to list lab extensions:", error instanceof Error ? error.message : error);
            return null;
          });
          result = entries !== null && labSignatureOf(entries) !== this.labSignature;
          break;
        }
        case Reload.Access:
          file = this.inner.sessionFile;
          result = !!file && await access(file).then(() => true, () => false);
          break;
        case Reload.Unsaved:
          throw new Error("Plugin Lab changes load once this session has a saved message. Send one or start a new session, then /reload.");
        case Reload.Check: result = this.isSafelyIdle(); break;
        case Reload.Idle:
          throw new Error("Plugin Lab changes need an idle session. Wait for the running work to finish, then /reload again.");
        case Reload.Park:
          // A failed start leaves the listeners parked for the next revival.
          getListenerHandovers().set(sessionId, { from: this, keepAlive: new Set(this.keepAliveListeners) });
          await this.shutdown("plugin-lab-restart");
          break;
        case Reload.Start:
          if (!file) throw new Error("Plugin Lab restart lost its saved session");
          await startRpcSession(sessionId, file, undefined, this.restrictTools === undefined ? {} : { restrictTools: [...this.restrictTools] });
          break;
        case Reload.Restarted: return true;
        case Reload.Reset:
          this.extensionStatuses.clear();
          this.extensionWidgets.clear();
          await this.inner.reload();
          break;
        case Reload.Refresh: await this.inner.refreshSkills?.(); break;
        case Reload.Restore:
          this.applyForcedEmptySystemPrompt();
          invalidateModelsCache();
          return false;
        default: throw new Error(`Unexpected reload effect: ${action}`);
      }
      action = vm.reload_step(action, +result);
    }
  }

  onDestroy(cb: () => void): void {
    this.onDestroyCallback = cb;
  }

  /**
   * 하네스가 보내는 내부 지시문 전송. RPC 입력은 이 자리를 채울 수 없으므로 내부
   * 지시문이 genuine 사용자 요청으로 계상될 수 없고, 내부 지시문이 자기 자신을 새
   * 요청으로 다시 발화시키는 재귀도 막힌다.
   *
   * native task guard(`agent/extensions/command-guard`)의 요청 단위 budget은
   * `session_start`(세션 초기화 때 1회)와 extension `input` 이벤트에서만 리셋된다.
   * `input`은 genuine 입력 경계(`emitGenuineUserInput`)에서만 전달되므로, 이 경로로
   * 들어온 내부 turn은 별도의 사용자 요청 예산을 새로 받지 않는다.
   */
  async sendInternalPrompt(message: string): Promise<unknown> {
    return this.send({ type: "prompt", message }, true);
  }

  /**
   * genuine 사용자 입력을 SDK의 `input` 이벤트로 전달한다. 요청 단위 상태(예:
   * command-guard의 task budget)를 이 요청에서 리셋하는 지원 경로이고, 대화형 입력
   * 컨트롤러와 같은 계약을 따른다: `handled`면 확장이 입력을 가져갔으므로 null을
   * 돌려주고 호출자는 모델 턴을 열지 않는다. `text`/`images`가 오면 그것이 이번
   * 입력이다. 내부 지시문은 이 함수를 지나지 않는다.
   */
  private async emitGenuineUserInput(
    text: string,
    images: OmpImageContent[] | undefined,
  ): Promise<{ text: string; images: OmpImageContent[] | undefined } | null> {
    const runner = this.inner.extensionRunner;
    if (!runner?.hasHandlers?.("input")) return { text, images };
    const result: ExtensionInputResultLike | undefined = await runner.emitInput?.(text, images, "rpc");
    if (!result) return { text, images };
    if (result.handled === true) {
      console.log(`[cuelo] input event consumed by an extension for session ${this.inner.sessionId}`);
      return null;
    }
    return {
      text: result.text !== undefined ? result.text.trim() : text,
      images: result.images !== undefined ? result.images : images,
    };
  }

  /**
   * RPC 명령 실행. `internalPrompt`은 하네스가 넣는 내부 지시문 표시로, RPC 입력은
   * 이 인자를 채울 수 없다. 따라서 내부 지시문이 genuine 사용자 요청 경계를 새로
   * 열 수 없다.
   */
  async send(command: Record<string, unknown>, internalPrompt = false): Promise<unknown> {
    this.resetIdleTimer();
    const type = command.type as string;
    const key = this.runtime.open(type, internalPrompt, command.streamingBehavior,
      command.thinkingLevel !== undefined || command.oauthPosition !== undefined);
    if (typeof key === "string" && key !== "extension_ui_input" && key !== "extension_ui_response") {
      return this.applySdkEffect(key, command);
    }
    return effortScope.run(this.effortSession ??= new WeakRef(this.inner), () =>
      typeof key === "string" ? this.applySdkEffect(key, command) : this.dispatchCommand(key, type, command));
  }

  private finishCommand(key: number, failed: boolean, error?: unknown) {
    // A consumed input can be the last peer to settle an earlier rejection.
    const checkBusy = failed || this.runtime.has(State.DeferredRejection);
    const effects = this.runtime.finish(key, failed, checkBusy && this.sdkBusy());
    if (effects & Finish.Timer) this.resetIdleTimer();
    if (effects & Finish.Models) invalidateModelsCache();
    if (effects & Finish.Invalidate) invalidateSessionListCache();
    if (effects & Finish.Error) this.emit({
      type: "prompt_error",
      errorMessage: error instanceof Error ? error.message : String(error),
      runContinues: !!(effects & Finish.Continues),
    });
    if (effects & Finish.Done) this.emit({ type: "prompt_done" });
    if (effects & Finish.Failure) notifySessionFailed(this.sessionId);
    if (effects & Finish.Notify) notifyRunningChange();
  }

  private async dispatchInput(
    command: Record<string, unknown>,
    step: (extra?: number) => string,
    accepted: (run: Promise<unknown>) => void,
  ): Promise<null> {
    const streamingBehavior = command.streamingBehavior as "steer" | "followUp" | undefined;
    const imageError = validateAgentImages(command.images);
    if (imageError) throw new Error(imageError);
    let images = command.images as OmpImageContent[] | undefined;
    let message = command.message as string;
    let facts = 0;
    let skill: ReturnType<typeof resolveRpcSkillInvocation> = null;
    let effect: string;
    for (;;) {
      effect = step(facts);
      facts = 0;
      switch (effect) {
        case "prepare":
        case "prepareMain":
          if (effect === "prepareMain") notifyRunningChange();
          await this.waitForExtensionsBound();
          continue;
        case "syncPlan":
          this.syncPlanModeFromSession();
          if (images?.length && companyModeOn()) facts = Fact.Images;
          continue;
        case "images":
          if (!images) throw new Error("Missing input images");
          images = await prepareCompanyImages(images);
          continue;
        case "steer":
          recordSteeringReceived(this.sessionId, "steer", message);
          await this.inner.steer(message, images?.length ? images : undefined);
          return null;
        case "follow_up":
          await this.inner.followUp(message, images?.length ? images : undefined);
          return null;
        case "startPrompt": this.goalMode.onUserPrompt(); continue;
        case "hook": {
          const applied = await this.emitGenuineUserInput(message, images);
          if (!applied || (!applied.text && !applied.images?.length)) facts = Fact.Consumed;
          else {
            ({ text: message, images } = applied);
            if (message.startsWith(SUPER_MODE_MARKER)) facts = Fact.Super;
          }
          continue;
        }
        case "focus": focusSuperModeRecall(this.inner); continue;
        case "resolve":
        case "resolveUser": {
          skill = resolveRpcSkillInvocation(this.inner, message);
          if (skill) facts = Fact.Skill;
          else if (effect === "resolveUser" && this.inner.model?.provider === "openai-codex" && this.inner.model.id === "gpt-6.3-astra") {
            const original = requestsCodexPersistent(command.message as string);
            const applied = command.message === message ? original : requestsCodexPersistent(message);
            facts = Fact.Astra | (original ? Fact.OriginalRequest : 0) | (applied ? Fact.AppliedRequest : 0);
          }
          continue;
        }
        case "end": return null;
      }
      break;
    }
    let pending: Promise<unknown>;
    if (effect === "prompt" || effect === "persistent") {
      pending = this.inner.prompt(message, {
        ...(images?.length ? { images } : {}),
        ...(streamingBehavior ? { streamingBehavior } : {}),
        ...(effect === "persistent" ? { codexPersistent: true } : {}),
        userInitiated: true,
      });
    } else {
      if (!skill) throw new Error(`Unexpected prompt effect: ${effect}`);
      const build = this.inner.buildUserSkillPrompt(skill.skill, skill);
      const submit = (built: Awaited<typeof build>) => {
        if (step() !== "custom") throw new Error("Unexpected skill effect");
        return this.inner.promptCustomMessage({
          customType: SKILL_PROMPT_MESSAGE_TYPE,
          content: images?.length ? [{ type: "text" as const, text: built.message }, ...images] : built.message,
          display: true,
          details: built.details,
          attribution: "user",
        }, { ...(streamingBehavior ? { streamingBehavior } : {}), queueChipText: message });
      };
      // The HTTP request waits for a main skill's preparation, not its turn.
      // Queued skills report preparation failure through prompt_error instead.
      if (effect === "buildQueued") {
        accepted(build.then(built => {
          const run = submit(built);
          step();
          return run;
        }));
        return null;
      }
      pending = submit(await build);
    }
    const outcome = step();
    if (outcome !== "acceptMain" && outcome !== "acceptQueued") throw new Error(`Unexpected acceptance: ${outcome}`);
    accepted(pending);
    return null;
  }

  private async dispatchCommand(key: number, type: string, command: Record<string, unknown>): Promise<unknown> {
    let detached = false;
    let failed = false;
    const step = (extra = 0) => {
      const facts = extra |
        (this.stopResumeToolReplay?.reapplyAfterStartup ? Fact.Replay : 0) |
        (this.restrictTools ? Fact.Restricted : 0) |
        (this.restrictTools?.includes("bash") ? Fact.HasBash : 0) |
        (this.inner.isBashRunning ? Fact.Bash : 0) |
        (this.inner.isStreaming ? Fact.Streaming : 0) |
        (this.inner.isCompacting ? Fact.Compacting : 0) |
        (type === "abort" && this.sdkBusy() ? Fact.Running : 0);
      let effect = this.runtime.step(key, type, facts);
      if (effect === "fence") {
        assertUpdateTurnAdmission(this.sessionId);
        effect = this.runtime.step(key, type, facts);
      }
      return effect;
    };
    try {
      let effect = step();
      if (effect === "wait") {
        await this.waitForExtensionsBound();
        effect = step();
      }
      if (effect === "validate") {
        return await this.dispatchInput(command, step, run => {
          detached = true;
          notifyRunningChange();
          void run.then(() => this.finishCommand(key, false), error => this.finishCommand(key, true, error));
        });
      }
      return await this.applySdkEffect(effect, command, step);
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      if (!detached) this.finishCommand(key, failed);
    }
  }

  private async applySdkEffect(effect: string, command: Record<string, unknown>, step?: (extra?: number) => string): Promise<unknown> {
    switch (effect) {
      case "abort":
        this.goalMode.onAbort();
        // Without this reason the core treats the stop as internal, and a notice or background result
        // that lands while the run stops opens a new turn. They wait for the next prompt instead.
        await this.inner.abort({ reason: USER_INTERRUPT_LABEL });
        return null;

      case "get_state": {
        const usage = this.inner.getContextUsage();
        const contextUsage = usage
          ? { percent: usage.percent, contextWindow: usage.contextWindow, tokens: usage.tokens }
          : null;
        if (command.contextOnly === true) return { contextUsage };
        const model = this.inner.model;
        const system = this.inner.agent.state?.systemPrompt;
        const queued = this.inner.getQueuedMessages();
        const state = this.runtime.life(Life.Read);
        return {
          sessionId: this.inner.sessionId,
          sessionFile: this.inner.sessionFile ?? "",
          isStreaming: this.inner.isStreaming,
          isPromptRunning: !!(state & State.Prompt),
          isBashRunning: this.inner.isBashRunning,
          isCompacting: this.inner.isCompacting,
          // The tool calls the SDK is executing now (it adds them at tool_execution_start and drops them at the
          // end or when the run stops), so a reloaded view can attach the progress that follows. omp-types narrows
          // agent.state to the fields CUELO already read; this one is read through the same SDK object.
          pendingToolCalls: [...((this.inner.agent.state as { pendingToolCalls?: ReadonlySet<string> } | undefined)?.pendingToolCalls ?? [])],
          // Elapsed rather than a timestamp: the browser may run on a device whose clock differs.
          compaction: this.inner.isCompacting && this.compactionStarted
            ? { elapsedMs: Math.max(0, Date.now() - this.compactionStarted.at), reason: this.compactionStarted.reason }
            : null,
          isHandoffRunning: !!(state & State.Handoff),
          autoCompactionEnabled: this.inner.autoCompactionEnabled,
          autoRetryEnabled: this.inner.autoRetryEnabled,
          model: model ? { id: model.id, provider: model.provider } : undefined,
          messageCount: 0,
          pendingMessageCount: this.inner.queuedMessageCount,
          queuedMessages: {
            steering: [...queued.steering],
            followUp: [...queued.followUp],
          },
          contextUsage,
          systemPrompt: Array.isArray(system) ? system.join("\n") : system ?? "",
          thinkingLevel: this.inner.agent.state?.thinkingLevel ?? "off",
          configuredThinkingLevel: this.inner.configuredThinkingLevel() ?? "off",
          thinkingCeiling: this.inner.thinkingLevelCeiling ?? null,
          computerTakeover: this.computerTakeover(),
          // SDK rpc-mode `get_state`와 같은 이름: 요청(enabled)과 실제 적용(active)을 따로 준다.
          fastModeEnabled: this.inner.isFastModeEnabled(),
          fastModeActive: this.inner.isFastModeActive(),
          extensionStatuses: this.getExtensionStatuses(),
          extensionWidgets: this.getExtensionWidgets(),
          pendingExtensionUiIds: this.getPendingExtensionUiIds(),
          subagents: this.getSubagentSnapshots(),
          // The tracker's own list, not a transcript reading: a todo change the harness makes
          // outside the todo tool carries no tool record and no other event mentions it, so this
          // snapshot (bootstrap/reconnect) plus the `todo_changed` event is what keeps a client
          // strip on the same list the terminal HUD shows. An empty list is authoritative.
          todoPhases: this.inner.getTodoPhases(),
          goal: this.goalMode.getStatus(),
        };
      }
      case "get_subagents":
        return { subagents: this.getSubagentSnapshots() };

      case "get_subagent_messages": {
        const selector = command as {
          subagentId?: string;
          sessionFile?: string;
          fromByte?: number;
        };
        const transcriptFile = this.subagents.resolveSessionFile(selector);
        return readRpcSubagentTranscript(transcriptFile, selector.fromByte);
      }


      case "set_model": {
        if (!step) throw new Error("Missing model transaction");
        const { provider, modelId, role, oauthPosition, thinkingLevel } = command as {
          provider: string;
          modelId: string;
          role?: string;
          oauthPosition?: number;
          thinkingLevel?: string;
        };
        if (isRetiredModel(provider, modelId)) throw new Error(`${provider}/${modelId} is no longer offered`);
        const lookup = await findModelWithRecovery(this.inner.modelRegistry, provider, modelId, { forceDiscovery: true });
        if (lookup.miss) throw new Error(describeMissingModel(lookup.miss));
        const model = lookup.model;
        if (isRetiredModel(model.provider, model.id)) throw new Error(`${model.provider}/${model.id} is no longer offered`);
        const options = (oauthPosition !== undefined ? Fact.Account : 0) | (thinkingLevel !== undefined ? Fact.Thinking : 0);
        const previousModel = this.inner.model;
        const previousRole = options ? lastModelChangeRole(this.inner) : undefined;
        const previousThinking = thinkingLevel !== undefined ? this.inner.configuredThinkingLevel() : undefined;
        let account: ProviderAccountSnapshot | undefined;
        let rejection: string | undefined;
        for (;;) {
          const action = step(options | (rejection === undefined ? 0 : Fact.Rejected));
          switch (action) {
            case "snapshot": {
              const snapshot = await snapshotProviderAccount(this.inner, model.provider);
              if (!snapshot.ok) throw new Error(`${snapshot.reason} 계정 변경을 시작하지 않았습니다.`);
              account = snapshot.snapshot;
              break;
            }
            case "applyModel":
              await this.inner.setModel(model, role);
              break;
            case "pin": {
              if (oauthPosition === undefined) throw new Error("Missing account position");
              const pinned = await pinProviderAccount(this.inner, model.provider, oauthPosition);
              if (!pinned.ok) rejection = pinned.reason;
              break;
            }
            case "think":
              if (thinkingLevel === undefined) throw new Error("Missing thinking level");
              try { this.inner.setThinkingLevel(thinkingLevel); }
              catch (error) {
                rejection = `thinking level ${thinkingLevel} 적용에 실패했습니다: ${error instanceof Error ? error.message : String(error)}`;
              }
              break;
            case "rollback": {
              const restored = await rollbackModelTransaction(this.inner, { previousModel, previousRole, previousThinking, account });
              throw new Error(`${rejection} ${describeRollback(restored)}`);
            }
            case "end": return { id: model.id, provider: model.provider, ...(role ? { role } : {}) };
            default: throw new Error(`Unexpected model effect: ${action}`);
          }
        }
      }

      case "set_role_model": {
        const role = command.role as string;
        await recoverMissingModelRefs(this.inner.modelRegistry, readConfiguredModelRoleRefs(this.inner.settings));
        const model = this.inner.resolveRoleModel(role);
        if (!model) throw new Error(`No model configured for role "${role}"`);
        if (isRetiredModel(model.provider, model.id)) throw new Error(`${model.provider}/${model.id} is no longer offered`);
        await this.inner.setModel(model, role);
        return { id: model.id, provider: model.provider, role };
      }

      case "cardGuard": {
        if (!step || step(this.isSafelyIdle() ? Fact.Idle : 0) !== "readCard") throw new Error("Unexpected work card effect");
        const manager = this.inner.sessionManager;
        const leaf = manager.getLeafId();
        const card = await workCard(manager);
        const idle = this.isSafelyIdle();
        const next = step((idle ? Fact.Idle : 0) | (idle && manager.getLeafId() === leaf ? Fact.SameLeaf : 0)
          | (card && leaf && command.leaf === leaf ? Fact.CurrentCard : 0));
        if (next === "end") return { card, leaf };
        if (next !== "continue_work" || !card) throw new Error("Unexpected work handoff effect");
        notifyRunningChange();
        const { target, file } = await continueWork(manager, card);
        cacheSessionPath(target, file);
        return { newSessionId: target };
      }
      case "fork": {
        const sessionManager = this.inner.sessionManager;
        const entryId = resolveForkEntryId(
          sessionManager.getBranch() as ForkBranchEntry[],
          command.entryId,
        );
        if (!entryId) throw new Error("No user message to fork from yet");
        const currentSessionFile = this.inner.sessionFile;

        if (!currentSessionFile) return { cancelled: true };

        const entry = sessionManager.getEntry(entryId);
        if (!entry) throw new Error("Invalid entry ID for forking");

        const sessionDir = sessionManager.getSessionDir();
        let newSessionFile: string;

        if (!entry.parentId) {
          // Fork before the first message: create an empty session linked to this one
          const newManager = SessionManager.create(sessionManager.getCwd(), sessionDir);
          try {
            await newManager.newSession({ parentSession: currentSessionFile });
            await newManager.ensureOnDisk();
            newSessionFile = newManager.getSessionFile() as string;
          } finally {
            await newManager.close();
          }
        } else {
          // Fork after some history: copy path up to (but not including) the fork point
          const sourceManager = await SessionManager.open(currentSessionFile, sessionDir);
          try {
            const forkedPath = sourceManager.createBranchedSession(entry.parentId);
            if (!forkedPath) throw new Error("Failed to create forked session");
            newSessionFile = forkedPath;
          } finally {
            await sourceManager.close();
          }
        }

        const fork = await SessionManager.open(newSessionFile, sessionDir);
        let newSessionId: string;
        try {
          newSessionId = fork.getSessionId();
        } finally {
          await fork.close();
        }
        cacheSessionPath(newSessionId, newSessionFile);
        invalidateSessionListCache();
        await this.shutdownAfterCommittedFork(newSessionId);
        return { cancelled: false, newSessionId };
      }

      case "handoff": {
        const customInstructions = command.customInstructions as string | undefined;
        notifyRunningChange();
        try {
          await this.inner.compact(customInstructions, { mode: "handoff" });
          return { cancelled: false };
        } catch (error) {
          if (error instanceof CompactionCancelledError) return { cancelled: true };
          throw error;
        }
      }

      case "navigate_tree": {
        const result = await this.inner.navigateTree(command.targetId as string, {});
        return { cancelled: result.cancelled };
      }

      case "set_thinking_level": {
        const level = command.level as string;
        this.inner.setThinkingLevel(level);
        // The SDK clamps xhigh to high, but DeepSeek's compatibility layer maps xhigh to max.
        if (level === "xhigh" && (this.inner.model as { compat?: { thinkingFormat?: string } } | null)?.compat?.thinkingFormat === "deepseek" && this.inner.agent?.state) {
          this.inner.agent.state.thinkingLevel = "xhigh";
        }
        return null;
      }

      case "set_thinking_ceiling": {
        // 「Auto, 최대 X」. 상한을 세션에 적용하고 CUELO custom entry로 남긴다 — custom entry는
        // 모델 문맥에 들어가지 않고, 다음 기동 때 `restoreThinkingCeiling`이 읽는다.
        const ceiling = command.ceiling ?? null;
        if (ceiling !== null && !isThinkingCeiling(ceiling)) {
          throw new Error(`Invalid thinking ceiling: ${String(ceiling)}`);
        }
        this.inner.setThinkingLevelCeiling(ceiling ?? undefined);
        const sessionManager = this.inner.sessionManager;
        if (latestThinkingCeiling(sessionManager.getBranch()) !== ceiling) {
          sessionManager.appendCustomEntry(THINKING_CEILING_ENTRY_TYPE, { ceiling });
        }
        return null;
      }

      case "set_fast_mode": {
        // SDK rpc-mode의 `set_fast_mode`와 같은 의미. 켜기가 거절되면 이 모델에 Fast가 없다는 뜻이고,
        // 끄기는 실패로 보지 않는다. 응답은 언제나 세션이 실제로 가진 상태다.
        if (typeof command.enabled !== "boolean") throw new Error("set_fast_mode requires a boolean enabled");
        const supported = this.inner.setFastMode(command.enabled);
        if (command.enabled && !supported) throw new Error("Fast mode is unavailable for the current model.");
        return { enabled: this.inner.isFastModeEnabled(), active: this.inner.isFastModeActive() };
      }

      case "compact": {
        return this.inner.compact(command.customInstructions as string | undefined);
      }

      case "set_session_name": {
        const name = (command.name as string | undefined)?.trim();
        if (!name) throw new Error("Session name cannot be empty");
        await this.inner.sessionManager.setSessionName(name, "user");
        return null;
      }

      case "get_session_stats": {
        return {
          ...recordedSessionStats(this.inner.getSessionStats(), this.inner.messages),
          sessionName: this.inner.sessionManager.getSessionName(),
        };
      }

      case "get_last_assistant_text": {
        return { text: this.inner.getLastAssistantText() ?? "" };
      }

      case "set_auto_compaction": {
        this.inner.setAutoCompactionEnabled(command.enabled as boolean);
        return null;
      }

      case "clear_queue": {
        return this.inner.clearQueue();
      }

      case "remove_queued_message": {
        const queue = command.queue;
        if (typeof command.message !== "string") throw new Error("message must be a string");
        if (queue !== "steering" && queue !== "followUp") throw new Error('queue must be "steering" or "followUp"');
        return { removed: this.inner.removeQueuedMessage(command.message, queue) };
      }

      case "get_tools": {
        // `glob` can be enabled as a bash command without being a top-level tool.
        const active = new Set<string>(this.inner.getEnabledToolNames());
        return listTools(this.inner).map((t) => ({
          name: t.name,
          description: t.description,
          active: active.has(t.name),
        }));
      }

      case "get_commands": {
        return { commands: await getAvailableSlashCommands(this.inner) };
      }

      case "goal": {
        return await this.goalMode.handleCommand((command.args as string | undefined) ?? "");
      }

      case "execute_slash_command": {
        const message = command.message as string;
        // The web client buffers command output and has no host-local OAuth callback/cancel flow.
        // Keep its existing refusal; the local CLI can drive upstream's interactive reauthentication.
        if (message.startsWith("/mcp")) {
          const parsed = parseSlashCommand(message);
          if (parsed?.name === "mcp" && parseSubcommand(parsed.args).verb === "reauth") {
            return {
              handled: true,
              output: ["MCP reauthentication is not supported in the CUELO web client. Run /mcp reauth <name> in the server's local omp terminal."],
            };
          }
        }
        const output: string[] = [];
        const result: AcpBuiltinSlashCommandResult = await executeAcpBuiltinSlashCommand(message, {
          session: this.inner as never,
          sessionManager: this.inner.sessionManager,
          settings: this.inner.settings,
          cwd: this.cwd,
          output: (text) => {
            output.push(text);
          },
          refreshCommands: () => {},
          reloadPlugins: async () => { await this.reloadPlugins(false); },
        });
        if (result === false) return { handled: false, output };
        return {
          handled: true,
          output,
          ...("prompt" in result ? { prompt: result.prompt } : {}),
        };
      }


      case "set_tools": {
        const toolNames = command.toolNames as string[];
        const ceiling = this.restrictTools;
        const session = this.inner as AgentSessionLike & Pick<
          AgentSession, "getMountedToolCommandNames" | "runToolRegistryMutation" | "setActiveToolPresentation" | "explicitToolSelection"
        >;
        await session.runToolRegistryMutation(async () => {
          const selected = ceiling === undefined
            ? withExtensionTools(session, toolNames)
            : toolNames.filter((name) => ceiling.includes(name));
          const previousTools = session.getEnabledToolNames();
          const previousMounts = session.getMountedToolCommandNames();
          const allOff = toolNames.length === 0;
          let applied = false;
          try {
            await session.setActiveToolsByName(ceiling === undefined ? this.goalMode.reconcileToolNames(selected) : selected);
            applied = true;
            const manager = session.sessionManager;
            const committed = selected.filter((name) => session.getToolByName(name) !== undefined);
            await manager.appendEntriesAtomically(() => manager.appendCustomEntry(TOOL_SELECTION_ENTRY_TYPE, {
              toolNames: committed,
              allOff,
            }));
            session.explicitToolSelection = new Set(committed);
          } catch (error) {
            // Do not publish a live selection the session file could not commit.
            if (ceiling === undefined) this.goalMode.reconcileToolNames(previousTools);
            if (applied) await session.setActiveToolPresentation(previousTools, previousMounts);
            this.applyForcedEmptySystemPrompt();
            throw error;
          }
          this.stopResumeToolReplay?.();
          this.setForceEmptySystemPrompt(allOff);
        });
        return null;
      }

      case "reload":
        return await this.reloadPlugins(true) ? { success: true, restarted: true } : { success: true };

      case "abort_compaction": {
        this.inner.abortCompaction();
        return null;
      }

      case "extension_ui_response": {
        const response = command as ExtensionUiResponse;
        const delivery = this.pendingUiResponses.get(response.id)?.resolve(response);
        if (delivery) await delivery;
        return null;
      }

      case "extension_ui_input": {
        this.handleExtensionUiInput(command.id as string, command.data as string);
        return null;
      }

      case "set_auto_retry": {
        this.inner.setAutoRetryEnabled(command.enabled as boolean);
        return null;
      }

      case "bash": {
        const execution = this.inner.executeBash(
          command.command as string,
          undefined,
          { excludeFromContext: command.excludeFromContext as boolean | undefined },
        );
        notifyRunningChange();
        const result = await execution;
        this.persistBashOnlySession();
        return result;
      }

      case "abort_bash": {
        this.inner.abortBash();
        return null;
      }

      default:
        throw new Error(`Unsupported SDK effect: ${effect}`);
    }
  }

  /** The user-granted computer takeover for this session only (see lib/computer-takeover.ts). */
  computerTakeover(): ComputerTakeoverState | null {
    // Only hand-built session doubles lack a Settings object; every SDK session has one.
    const settings: AgentSessionLike["settings"] | undefined = this.inner.settings;
    return settings ? computerTakeoverState(settings, this.sharesRuntimeSettings) : null;
  }

  setComputerTakeover(enabled: boolean): ComputerTakeoverState {
    if (!this._alive) throw new Error("Session is not running");
    return setComputerTakeover(this.inner.settings, this.sharesRuntimeSettings, enabled);
  }

  /**
   * `reason` names the caller in the server log. A session that ends without this line was disposed
   * by something other than the wrapper; an unnamed caller also logs its stack, taken where it called.
   */
  destroy(reason = "unspecified", caller = reason === "unspecified" ? new Error("close caller").stack : undefined): void {
    if (!this.runtime.life(Life.Destroy)) return;
    console.info(`[cuelo] session closed ${this.sessionId} reason=${reason}`, caller?.split("\n").slice(1, 7).join(" | ") ?? "");
    // Continue cleanup after a failing host effect (including session disposal),
    // but propagate the failure rather than reporting a successful shutdown.
    let failure: { error: unknown } | undefined;
    let bash = false;
    for (let effect = this.runtime.release(bash); effect !== Release.Done; effect = this.runtime.release(bash)) {
      try {
        switch (effect) {
          case Release.Revoke: revokeComputerTakeover(this.inner.settings); break;
          case Release.Timer:
            if (this.idleTimer) clearTimeout(this.idleTimer);
            this.idleTimer = null;
            // Read the live SDK flag only after revoking takeover and the timer.
            bash = !!this.inner.isBashRunning;
            break;
          case Release.Bash: this.inner.abortBash(); break;
          case Release.Unsubscribe: this.unsubscribe?.(); break;
          case Release.Goal: this.goalModeController?.dispose(); break;
          case Release.Children:
            this.subagentHistory = undefined;
            this.keepAliveListeners.clear();
            this.subagents.dispose();
            break;
          case Release.Questions:
            for (const pending of this.pendingUiResponses.values()) {
              try { pending.cancel(); } catch (error) { failure ??= { error }; }
            }
            for (const custom of this.activeCustomUis.values()) {
              try { custom.close(); } catch (error) { failure ??= { error }; }
            }
            this.pendingUiResponses.clear();
            this.pendingUiRequests.clear();
            break;
          case Release.Dispose: trackSessionTeardown(this.sessionId, this.inner.sessionManager, this.inner.dispose?.()); break;
          case Release.Unregister: this.onDestroyCallback?.(); break;
          case Release.Notify: notifyRunningChange(); break;
          case Release.Worktree: {
            let cwd: string;
            try { cwd = this.cwd; } catch { break; }
            if (cwd) void notifySessionWorktreeClosed(cwd);
            break;
          }
        }
      } catch (error) { failure ??= { error }; }
    }
    if (failure) throw failure.error;
  }

  async shutdown(reason = "unspecified"): Promise<void> {
    const caller = reason === "unspecified" ? new Error("close caller").stack : undefined;
    const action = this.runtime.life(Life.Shutdown);
    if (action === 2) {
      if (!this.shutdownPromise) throw new Error("Missing shutdown operation");
      return this.shutdownPromise;
    }
    if (!action) return;

    this.shutdownPromise = (async () => {
      try {
        try {
          await this.waitForExtensionsBound();
        } catch (error) {
          console.error(
            "[pi-web] extension binding failed before session shutdown:",
            error instanceof Error ? error.message : error,
          );
        }
        await this.inner.extensionRunner?.emit?.({ type: "session_shutdown", reason: "quit" });
      } finally {
        this.destroy(reason, caller);
      }
    })();
    return this.shutdownPromise;
  }

  /** 업데이트 drain이 보낸 abort가 아직 돌아오지 않았다. 업데이트가 실패하면 재개는 이것이 끝난 뒤에 깨운다. */
  get drainAbortPending(): boolean {
    return this.drainAbort !== null;
  }

  /** 업데이트가 막은 턴이 남아 멈춰 있다. 그 업데이트가 교체 없이 끝났으면 다시 깨워야 이어진다. */
  get awaitsRefusedTurn(): boolean {
    return this._alive && this.runtime.has(State.Refused) && !this.isRunning();
  }

  /**
   * 지금은 턴이 없지만 곧 스스로 턴을 연다(목표 이어 가기 대기, 확장이 보낸 턴의 준비). drain은 실행 중으로 다룬다.
   * 업데이트가 막은 턴도 센다. 세지 않으면 그 세션은 새 서버에서 이어지지 않는다.
   */
  willContinue(): boolean {
    return !!this.runtime.life(Life.Continue, +(this.goalModeController?.continuationScheduled === true));
  }

  /** 답을 기다리는 대화상자나 확장 화면이 떠 있다. 보관함에 남는 질문은 세지 않는다. */
  hasOpenDialog(): boolean {
    return !!this.runtime.life(Life.OpenDialog);
  }

  /** drain이 새 서버로 넘길 대기열과 목표. */
  drainState(): DrainState {
    const agent = this.inner.agent as Partial<DrainQueueAgent> | undefined;
    const goal = this.inner.getGoalModeState?.();
    return {
      ...(typeof agent?.peekDeliveringMessages === "function" ? captureQueue(agent as DrainQueueAgent) : {}),
      ...(goal?.enabled && goal.goal.status === "active" ? { goal: true } : {}),
    };
  }

  /** drain이 적어 둔 대기열을 되돌린다. 먼저 받은 메시지이므로 그 사이 쌓인 메시지 앞에 둔다. 넣기만 하고 턴은 열지 않는다. */
  restoreDrainQueue(state: DrainState): void {
    restoreQueue(this.inner.agent as unknown as DrainQueueAgent, state);
  }

  /** drain이 멈춘 목표를 다시 켠다. 그 사이 끝났거나 지운 목표면 아무 일도 없다. */
  async resumeDrainedGoal(): Promise<void> {
    await this.goalMode.handleCommand("resume");
  }

  private drainFacts(): number {
    if (!this._alive) return 0;
    const manager = backgroundJobManagerOf(this.inner);
    return (this.drainAbort ? Drain.Abort : 0) |
      (this.inner.isStreaming || this.inner.isRunActive || this.inner.isCompacting ? Drain.Turn : 0) |
      (this.inner.isBashRunning ? Drain.Bash : 0) |
      (this.subagents.getSubagents().length ? Drain.Children : 0) |
      (manager?.getRunningJobs().length ? Drain.Jobs : 0) |
      (this.hasOpenDialog() ? Drain.Dialog : 0) |
      (("hasAdmittedSubmission" in this.inner && this.inner.hasAdmittedSubmission === true) ||
        manager?.hasPendingDeliveries() ? Drain.Delivering : 0);
  }

  /**
   * 업데이트 drain 전용. 이 세션의 실행(턴·압축·bash·task child·background job)을 모두 멈추고, `deadline`까지 남은
   * 실행의 이름을 돌려준다(비어 있으면 다 멈췄다). 한 번 보고 끝내지 않고 다 멈출 때까지 다시 멈춘다: abort 직후 대기 메시지가
   * 새 턴을 열거나, 멈추던 child가 새 job을 띄울 수 있다. `isClosed`가 true면(업데이트가 먼저 끝남) 더 건드리지 않는다.
   *
   * job은 재시작 이유로 취소한다. 코어는 이 이유로 끊긴 task child를 tombstone 없이 park하므로 새 서버에서
   * `write agent://<id>`로 되살릴 수 있다(lib/subagent-revive.ts). 커밋·push 중이라 취소를 거절하는 job은 끝나기를 기다린다.
   * named service는 서버와 같은 cgroup이라 교체 때 함께 끝난다. 업데이트가 실패하면 그대로 살아 있도록 여기서 멈추지 않는다.
   */
  async stopForDrain(deadline: number, isClosed: () => boolean = () => false): Promise<{ held: string[]; error?: string }> {
    const manager = drainJobManagerOf(this.inner);
    const abortingChildren = new Set<string>();
    let error: string | undefined;
    const vm = agent();
    const key = vm.drain_open(deadline);
    let settling: Promise<void> | null = null;
    const facts = () => this.drainFacts() | (manager ? Drain.Manager : 0) | (settling ? Drain.Settling : 0);
    try {
      while (!isClosed()) {
        const actions = this.runtime.drain(key, 0, facts());
        if (!actions) break;
        if (actions & Stop.Abort) {
          this.drainAbort = this.send({ type: "abort" }).then(
            () => undefined,
            (reason: unknown) => { error = reason instanceof Error ? reason.message : String(reason); },
          ).finally(() => { this.drainAbort = null; });
        }
        if (actions & Stop.Dialog) this.closeBlockingUi();
        if (actions & Stop.Jobs) manager?.cancelAll(undefined, ASYNC_JOB_MANAGER_SHUTDOWN_REASON);
        if (manager && actions & Stop.Wait) {
          settling = manager.waitForAll().catch(() => {}).then(() => { settling = null; });
        }
        if (actions & Stop.Children) for (const { id } of this.subagents.getSubagents()) {
          const child = AgentRegistry.global().get(id)?.session;
          if (!child || abortingChildren.has(id)) continue;
          this.fenceChildTurns(child);
          abortingChildren.add(id);
          void child.abort().catch(() => {}).finally(() => abortingChildren.delete(id));
        }
        await delay(0);
        const wait = this.runtime.drain(key, 1, facts(), Date.now());
        if (!wait) break;
        await delay(wait);
      }
      const mask = this.runtime.drain(key, 2, facts());
      const held = ["abort", "turn", "bash", "children", "jobs", "dialog"].filter((_, i) => mask & (1 << i));
      return { held, ...(error ? { error } : {}) };
    } finally {
      vm.drain_free(key);
    }
  }

  private closeBlockingUi(): void {
    for (const pending of this.pendingUiResponses.values()) {
      if (this.runtime.respond(pending.ticket, Dialog.Blocking)) pending.cancel();
    }
    for (const custom of this.activeCustomUis.values()) custom.close();
  }

  /** 멈춘 child가 대기 메시지로 새 턴을 열지 못하게 부모와 같은 업데이트 차단을 건다. 차단이 풀리면 그대로 통과한다. */
  private fenceChildTurns(child: object): void {
    const agent = "agent" in child ? child.agent as Partial<Pick<AgentSession["agent"], "prompt" | "continue">> | undefined : undefined;
    if (!agent || fencedChildAgents.has(agent)) return;
    fencedChildAgents.add(agent);
    if (agent.prompt) agent.prompt = this.fenceSdkDispatch(agent.prompt);
    if (agent.continue) agent.continue = this.fenceSdkDispatch(agent.continue);
  }

  private getExtensionStatuses(): Array<{ key: string; text: string }> {
    return Array.from(this.extensionStatuses, ([key, text]) => ({ key, text }));
  }

  private getExtensionWidgets(): ExtensionWidgetItem[] {
    return Array.from(this.extensionWidgets.values());
  }

  private emitCustomUiRender(id: string, lines: string[], opened: boolean): void {
    const event = {
      type: "extension_ui_request",
      id,
      method: "custom",
      lines,
    } as ExtensionUiRequest as AgentEvent;
    this.pendingUiRequests.set(id, event);
    this.emit(event);
    if (opened) notifyRunningChange();
  }

  private clearCustomUiRender(id: string): void {
    if (!this.pendingUiRequests.delete(id)) return;
    this.emit({
      type: "extension_ui_request",
      id,
      method: "custom",
      lines: [],
      closed: true,
    } as ExtensionUiRequest as AgentEvent);
    notifyRunningChange();
  }

  private handleExtensionUiInput(id: string, data: string): void {
    if (typeof data !== "string") return;
    const custom = this.activeCustomUis.get(id);
    if (!custom) {
      // A timed ask dialog reports choosing/typing so the recommendation never overwrites an answer in progress.
      if (data === EXTENSION_UI_ACTIVITY) this.pendingUiResponses.get(id)?.activity?.();
      else if (data.startsWith(ASK_FORM_ACTIVITY_PREFIX)) {
        this.pendingUiResponses.get(id)?.activity?.(data.slice(ASK_FORM_ACTIVITY_PREFIX.length));
      }
      return;
    }
    try {
      custom.view.handleInput(data);
    } catch (error) {
      custom.close();
      this.emit({
        type: "extension_error",
        extensionPath: `custom-ui:${id}`,
        event: "custom_ui_input",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private requestExtensionCustomUi<T>(
    factory: ExtensionCustomFactory<T>,
    options?: ExtensionCustomOptions,
  ): Promise<T> {
    if (!this._alive || typeof factory !== "function") return Promise.resolve(undefined as T);
    const signal = options?.signal;
    if (signal?.aborted) return Promise.reject(signal.reason);

    const id = randomUUID();
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const ticket = this.runtime.overlay(0, Overlay.Open);
    const visible = () => !!this.runtime.overlay(ticket, Overlay.Visible);
    const onError = (error: unknown) => {
      // Hiding an overlay must not settle the request, even if view cleanup fails.
      if (!finish(() => resolve(undefined as T), Overlay.Error)) return;
      this.emit({
        type: "extension_error",
        extensionPath: `custom-ui:${id}`,
        event: "custom_ui",
        error: error instanceof Error ? error.message : String(error),
      });
    };
    const view = createHeadlessCustomUi((lines) => {
      const action = this.runtime.overlay(ticket, Overlay.Render);
      if (!(action & ViewEffect.Render)) return;
      this.emitCustomUiRender(id, lines, !!(action & ViewEffect.First));
      if (!(action & ViewEffect.First) || !visible()) return;
      if (options?.overlay && options.onHandle) {
        try {
          // The web modal holds focus for as long as it is shown.
          options.onHandle({ get closed() { return !visible(); }, close: hide, isFocused: visible });
        } catch (error) {
          onError(error);
        }
      }
    }, onError);
    // The web already presents all custom views in a modal. Like the TUI, the
    // extension's overlay handle may hide the view without settling custom().
    const dispose = (action: number) => {
      if (!(action & ViewEffect.Dispose)) return;
      try { view.dispose(); }
      finally { if (action & ViewEffect.Clear) this.clearCustomUiRender(id); }
    };
    const hide = () => dispose(this.runtime.overlay(ticket, Overlay.Hide));
    const finish = (settle: () => void, event = Overlay.Finish) => {
      const action = this.runtime.overlay(ticket, event);
      if (!(action & ViewEffect.Settle)) return false;
      this.activeCustomUis.delete(id);
      signal?.removeEventListener("abort", onAbort);
      try {
        dispose(action);
      } finally {
        settle();
      }
      return true;
    };
    const onAbort = () => finish(() => reject(signal?.reason));
    const done = (value: T) => finish(() => resolve(value));
    this.activeCustomUis.set(id, { view, close: () => finish(() => resolve(undefined as T)) });
    signal?.addEventListener("abort", onAbort, { once: true });

    void Promise.try(async () => {
      const output = await view.run(() => factory(view.ui, CUSTOM_UI_THEME, CUSTOM_UI_KEYBINDINGS, done));
      await view.mount(output);
    }).catch(onError);
    return promise;
  }

  private recordAsk(id: string, toolCallId: string, prepared: PreparedAskForm): void {
    if (!this.questionArchiveDir) return;
    try {
      updateUnansweredQuestions(items => {
        // A hard stop cannot run cleanup: the pending record already has the correct recovery reason.
        items.push({ id, sessionId: this.sessionId, cwd: this.cwd, toolCallId, createdAt: Date.now(), reason: "restart",
          html: archiveFormHtml(prepared.form), ...(this.restrictTools ? { restrictTools: this.restrictTools } : {}) });
        return true;
      }, this.questionArchiveDir);
    } catch {
      console.warn("[ask archive] Cannot save this question; its live form remains available.");
    }
  }

  async admitQuestionAnswer(text: string, images: OmpImageContent[] = []): Promise<void> {
    const check = () => {
      if (!this.runtime.life(Life.Answer)) throw new Error("Session unavailable for a question answer.");
      assertUpdateTurnAdmission(this.sessionId);
    };
    check();
    if (images.length && companyModeOn()) {
      images = await prepareCompanyImages(images);
      check();
    }
    const receipt = Promise.withResolvers<void>();
    let admitted = false;
    void this.inner.prompt(text, {
      images: images.length ? images : undefined, streamingBehavior: "aside", userInitiated: true,
      expandPromptTemplates: false, runCommands: false, throwOnDrop: true,
      onPromptAdmitted: () => { admitted = true; receipt.resolve(); },
    }).then(() => receipt.resolve(), error => {
      if (!admitted) receipt.reject(error);
      else this.emit({ type: "prompt_error", errorMessage: error instanceof Error ? error.message : String(error), runContinues: this.isRunning() });
    });
    await receipt.promise;
  }

  private requestExtensionUi<T>(
    request: ExtensionUiRequestBody,
    defaultValue: T,
    parseResponse: (response: ExtensionUiResponse) => T,
    timeout?: number,
    signal?: AbortSignal,
    /** Value to settle with when the timeout fires; also lets user activity restart the timeout. */
    timeoutValue?: () => T,
    /** The server stores only the most recently accepted form snapshot. */
    onSnapshot?: (snapshot: unknown) => void,
    archive?: { toolCallId: string; prepared: PreparedAskForm; interrupted?: () => boolean },
  ): Promise<T> {
    if (signal?.aborted || !this._alive) return Promise.resolve(defaultValue);

    const id = randomUUID();
    const ticket = this.runtime.question(false, timeout);
    if (archive) this.recordAsk(id, archive.toolCallId, archive.prepared);
    const fullRequest = {
      type: "extension_ui_request",
      id,
      ...request,
      ...(timeout ? { timeout, expiresAt: this.runtime.deadline(ticket) } : {}),
    };

    const { promise, resolve } = Promise.withResolvers<T>();
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      clearTimeout(timeoutId);
      signal?.removeEventListener("abort", onAbort);
      this.pendingUiRequests.delete(id);
      this.pendingUiResponses.delete(id);
      notifyRunningChange();
    };
    // Submit, cancel, abort and timeout can race; only the first one settles.
    const settle = (value: T, reason: UnansweredReason | "answered", event: Dialog) => {
      const action = this.runtime.respond(ticket, event);
      if (action === DialogEffect.Ignore) return;
      if (archive && this.questionArchiveDir) finishArchivedQuestion(id, reason, this.questionArchiveDir);
      cleanup();
      if (action === DialogEffect.Terminal) this.emit({ ...fullRequest, closed: true } as AgentEvent);
      if (action === DialogEffect.Closed) this.emit({ type: "extension_ui_closed", id });
      resolve(value);
    };
    const onAbort = () => settle(defaultValue, archive?.interrupted?.() ? "interrupted" : "cancelled", Dialog.Interrupt);
    // The server stops waiting at the deadline, so the browser surface is closed with it.
    const armTimeout = () => {
      if (timeoutId) clearTimeout(timeoutId);
      timeoutId = setTimeout(() => settle(timeoutValue ? timeoutValue() : defaultValue, "timeout", Dialog.Interrupt), timeout);
    };

    if (timeout) armTimeout();
    signal?.addEventListener("abort", onAbort, { once: true });

    this.pendingUiRequests.set(id, fullRequest as AgentEvent);
    this.pendingUiResponses.set(id, {
      ticket,
      resolve: (response) => {
        settle(parseResponse(response), "value" in response ? "answered" : "cancelled", Dialog.Submit);
      },
      cancel: () => settle(defaultValue, "session-closed", Dialog.Close),
      ...(timeout && timeoutValue
        ? {
          activity: (payload) => {
            const report = payload !== undefined && onSnapshot ? parseAskFormActivity(payload) : undefined;
            if (report === null) return;
            const expiresAt = this.runtime.activity(ticket, report);
            if (!expiresAt) return;
            if (report) onSnapshot?.(report.snapshot);
            armTimeout();
            // Replays after a reconnect carry the extended deadline; the live surface is not re-sent,
            // so its in-progress selection and typing stay intact.
            const stored = this.pendingUiRequests.get(id);
            if (stored) this.pendingUiRequests.set(id, { ...stored, expiresAt });
          },
        }
        : {}),
    });
    notifyRunningChange();
    this.emit(fullRequest as AgentEvent);
    return promise;
  }

  private createExtensionUiContext(): ExtensionUiContextLike {
    return {
      timeoutStartsOnPresentation: false,
      askDialog: (questions, opts) => this.requestExtensionUi(
        { method: "ask", questions, ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
        undefined,
        (response) => {
          if (!("value" in response)) return undefined;
          try {
            return JSON.parse(response.value) as ExtensionAskDialogResult;
          } catch {
            return undefined;
          }
        },
        opts?.timeout,
        opts?.signal,
        () => timedOutAskResult(questions),
      ),
      postInboxForm: async (html, toolCallId, format, signal) => {
        // The host is the last boundary even when the harness extension was not loaded.
        if (requiresBlockingAsk(html)) throw new Error("This decision requires a blocking ask. Omit background and autoSelectRecommended.");
        const prepared = await prepareAskForm(html, { cwd: this.cwd, signal });
        signal?.throwIfAborted();
        if (!this.runtime.life(Life.Inbox)) throw new Error("Session closed before posting the inbox question.");
        const id = randomUUID();
        const ticket = this.runtime.question(true);
        this.recordAsk(id, toolCallId, prepared);
        const request: AgentEvent = { type: "extension_ui_request", method: "form", background: true, form: prepared.model, id };
        const close = (reason: UnansweredReason | "answered") => {
          const event = reason === "session-closed" ? Dialog.Close : Dialog.Submit;
          if (this.runtime.respond(ticket, event) !== DialogEffect.Closed) return;
          if (this.questionArchiveDir) finishArchivedQuestion(id, reason, this.questionArchiveDir);
          this.pendingUiRequests.delete(id);
          this.pendingUiResponses.delete(id);
          this.emit({ type: "extension_ui_closed", id });
          notifyRunningChange();
        };
        let delivering: Promise<void> | undefined;
        const deliver = async (response: ExtensionUiResponse) => {
          const prefix = `Inbox question ${toolCallId}: `;
          let text = prefix + "dismissed by the user, without an answer or approval.";
          const images: OmpImageContent[] = [];
          if (!("cancelled" in response && response.cancelled)) {
            if (!("value" in response)) throw new Error("Expected a form answer.");
            const checked = validateAskFormSubmission(prepared, parseAskFormSnapshot(response.value));
            if ("error" in checked) throw new Error(checked.error);
            const answer = await format({ data: checked.data });
            text = prefix + "the user's answer (not approval):";
            for (const block of answer) {
              if (block.type === "text") text += "\n" + block.text;
              else images.push(block);
            }
          }
          await this.admitQuestionAnswer(text, images);
          close("cancelled" in response && response.cancelled ? "dismissed" : "answered");
        };
        this.pendingUiRequests.set(id, request);
        this.pendingUiResponses.set(id, {
          ticket,
          resolve: response => {
            const action = this.runtime.respond(ticket, Dialog.Deliver);
            if (action === DialogEffect.Join) return delivering;
            if (action !== DialogEffect.Start) return;
            // Publish the Promise before a formatter can reenter with another response.
            delivering = Promise.resolve().then(() => deliver(response)).catch(error => {
              this.runtime.respond(ticket, Dialog.Retry);
              throw error;
            });
            return delivering;
          },
          cancel: () => close("session-closed"),
        });
        this.emit(request);
        notifyRunningChange();
      },
      formDialog: async (html, opts) => {
        let prepared: PreparedAskForm;
        try {
          prepared = await prepareAskForm(html, { cwd: this.cwd, signal: opts?.signal });
        } catch (error) {
          if (error instanceof InvalidAskDeckError) throw error;
          return undefined;
        }
        if (opts?.signal?.aborted) return undefined;
        // Latest values the browser reported while a timed form was being filled in. Each card counts its
        // reports; a report that arrives after a newer one from the same card is dropped, and once ordered
        // reports arrive an old-format one cannot roll them back (#83). The card edited last wins.
        let snapshot: unknown;
        return this.requestExtensionUi<ExtensionFormDialogResultLike | undefined>(
          { method: "form", form: prepared.model, ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
          undefined,
          (response) => {
            if (!("value" in response)) return undefined;
            const checked = validateAskFormSubmission(prepared, parseAskFormSnapshot(response.value));
            // Thrown before anything settles: the request stays open and the browser reports the failure.
            if ("error" in checked) throw new Error(checked.error);
            return { data: checked.data };
          },
          opts?.timeout,
          opts?.signal,
          () => ({ data: timedOutAskFormData(prepared, snapshot), timedOut: true }),
          value => { snapshot = value; },
          opts?.askToolCallId ? { toolCallId: opts.askToolCallId, prepared, interrupted: opts.askInterrupted } : undefined,
        );
      },
      select: (title, options, opts) => this.requestExtensionUi(
        { method: "select", title, ...selectRequestOptions(options), ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
        undefined,
        (response) => "value" in response ? response.value : undefined,
        opts?.timeout,
        opts?.signal,
      ),
      confirm: (title, message, opts) => this.requestExtensionUi(
        { method: "confirm", title, message, ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
        false,
        (response) => "confirmed" in response ? response.confirmed : false,
        opts?.timeout,
        opts?.signal,
      ),
      input: (title, placeholder, opts) => this.requestExtensionUi(
        { method: "input", title, ...(placeholder !== undefined ? { placeholder } : {}), ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
        undefined,
        (response) => "value" in response ? response.value : undefined,
        opts?.timeout,
        opts?.signal,
      ),
      editor: (title, prefill, opts) => this.requestExtensionUi(
        { method: "editor", title, ...(prefill !== undefined ? { prefill } : {}), ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
        undefined,
        (response) => "value" in response ? response.value : undefined,
        opts?.timeout,
        opts?.signal,
      ),
      notify: (message, type) => {
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "notify",
          message,
          notifyType: type,
        } as ExtensionUiRequest as AgentEvent);
      },
      onTerminalInput: () => () => {},
      setStatus: (key, text) => {
        if (text === undefined) this.extensionStatuses.delete(key);
        else this.extensionStatuses.set(key, text);
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "setStatus",
          statusKey: key,
          statusText: text,
        } as ExtensionUiRequest as AgentEvent);
      },
      setWorkingMessage: () => {},
      setWorkingVisible: () => {},
      setWorkingIndicator: () => {},
      setHiddenThinkingLabel: () => {},
      setWidget: (key, content, options) => {
        if (content !== undefined && !Array.isArray(content)) return;
        if (content === undefined) {
          this.extensionWidgets.delete(key);
        } else {
          this.extensionWidgets.set(key, {
            key,
            lines: content,
            placement: options?.placement ?? "aboveEditor",
          });
        }
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "setWidget",
          widgetKey: key,
          widgetLines: content,
          widgetPlacement: options?.placement,
        } as ExtensionUiRequest as AgentEvent);
      },
      setFooter: () => {},
      setHeader: () => {},
      setTitle: (title) => {
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "setTitle",
          title,
        } as ExtensionUiRequest as AgentEvent);
      },
      custom: (factory, options) => this.requestExtensionCustomUi(factory, options),
      pasteToEditor: (text) => {
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "set_editor_text",
          text,
        } as ExtensionUiRequest as AgentEvent);
      },
      setEditorText: (text) => {
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "set_editor_text",
          text,
        } as ExtensionUiRequest as AgentEvent);
      },
      getEditorText: () => "",
      addAutocompleteProvider: () => {},
      theme: CUSTOM_UI_THEME,
      getAllThemes: () => [],
      getTheme: () => undefined,
      setTheme: () => ({ success: false, error: "Theme switching is not supported in CUELO extension UI yet" }),
      getToolsExpanded: () => false,
      setToolsExpanded: () => {},
    };
  }
}
