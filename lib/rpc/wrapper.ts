import { readColdTransiently } from "@oh-my-pi/pi-coding-agent/session/cold-store";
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
import { labExtensionEntries, type LabExtensionEntry } from "../plugin-lab";
import { readConfiguredModelRoleRefs } from "../model-roles";
import { findModelWithRecovery, recoverMissingModelRefs } from "../omp-runtime";
import { describeMissingModel } from "../model-discovery-recovery";
import { computerTakeoverState, revokeComputerTakeover, setComputerTakeover, type ComputerTakeoverState } from "../computer-takeover";
import { getUpdateTurnAdmissionBlock, UpdateTurnAdmissionError } from "../update-maintenance";
import { GoalModeController } from "../goal-mode";
import { mergeSubagentSnapshot } from "../subagent-snapshots";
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
import { RUNNING_STATE_EVENT_TYPES, IDLE_RESET_EVENT_TYPES, runEndingOf } from "./events";
import type { AgentEvent, EventListener, SessionSnapshotEvent, EventSubscriptionOptions } from "./events";
import { HANDOFF_ALLOWED_COMMAND_TYPES, CLOSING_REJECTED_COMMAND_TYPES, UPDATE_TURN_COMMAND_TYPES, assertUpdateTurnAdmission, MODEL_MUTATION_COMMAND_TYPES, resolveForkEntryId, getAvailableSlashCommands } from "./commands";
import type { ForkBranchEntry } from "./commands";
import { snapshotProviderAccount, pinProviderAccount, rollbackModelTransaction, describeRollback, lastModelChangeRole } from "./model-account";
import type { ProviderAccountSnapshot } from "./model-account";
import { TOOL_SELECTION_ENTRY_TYPE, withExtensionTools, listTools } from "./tools";
import type { RestoredRpcTools } from "./tools";
import { DRAIN_DELIVERY_GRACE_MS, DRAIN_SETTLE_POLL_MS, drainJobManagerOf, backgroundJobManagerOf, delay } from "./job-manager";
import { captureQueue, type DrainQueueAgent, type DrainState } from "./drain";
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

/**
 * genuine 사용자 요청 판별식. SDK `input` 이벤트(요청 단위 상태 — 예: command-guard의
 * task budget — 를 이 요청에서 리셋하는 유일한 지원 경로)를 발화할지 정한다.
 *
 * - `internalPrompt`: 하네스가 보내는 내부 지시문. 사용자 요청이 아니다.
 * - `streamingBehavior`: 실행 중인 턴에 큐잉되는 steer/follow_up 입력. 제품 의미의 독립
 *   사용자 prompt가 아니라 이미 진행 중인 요청의 연속이므로 새 예산·새 경계를 만들지 않는다.
 */
function isGenuineUserRequest(internalPrompt: boolean, streamingBehavior: string | undefined): boolean {
  return !internalPrompt && streamingBehavior === undefined;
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

const MAX_SUBAGENT_HISTORY = 128;

/** One string per loaded Plugin Lab set: ids, entry paths, and the newest file time of each plugin. */
export function labSignatureOf(entries: readonly LabExtensionEntry[]): string {
  return entries.map((entry) => entry.signature).join("|");
}

// The SDK's local classifier sees the model ladder but not the user's ceiling.
// Share only a scoped predicate with the separately loaded harness extension.
const effortScope = new AsyncLocalStorage<WeakRef<AgentSessionLike>>();
Reflect.set(globalThis, Symbol.for("cuelo.webAutoMax"), (provider: string, id: string) => {
  const session = effortScope.getStore()?.deref();
  if (!session || session.model?.provider !== provider || session.model.id !== id) return false;
  return (session.thinkingLevelCeiling ?? "max") === "max" &&
    cfgProvidersAutoThinkingMaxEffort.get(session.settings) === "max";
});

/** Child agents whose turns already go through the update fence. */
const fencedChildAgents = new WeakSet<object>();

export class AgentSessionWrapper {
  private listeners: EventListener[] = [];
  private pendingUiResponses = new Map<string, PendingUiResponse>();
  private keepAliveListeners = new Set<EventListener>();
  private pendingUiRequests = new Map<string, AgentEvent>();
  private activeCustomUis = new Map<string, ActiveCustomUi>();
  private extensionStatuses = new Map<string, string>();
  private extensionWidgets = new Map<string, ExtensionWidgetItem>();
  private promptRunning = false;
  // Input hooks can overlap. The first to open a turn invalidates its peers, even if
  // that turn ends before they return. A stop also invalidates pending queued inputs.
  private pendingInputAdmissions = 0;
  private promptGeneration = 0;
  private abortGeneration = 0;
  // A failed preparation may settle before its peers. A dispatch or stop supersedes it.
  private rejectedInputEpoch?: number;
  private pendingSdkSubmissions = 0;
  /** 진행 중인 모델 mutation 수. 평범한 변경끼리는 겹칠 수 있으므로 개수로 센다. */
  private modelMutations = 0;
  /**
   * Main 프리셋 transaction이 이 세션의 모델·계정·thinking을 소유하는 동안 true. 그 동안에는
   * 다른 모델 변경과 프롬프트까지 거절해, 실패 복원이 다른 성공을 덮거나 진행 중인 턴이 바뀐
   * 모델과 겹치지 않게 한다.
   */
  private presetMutation = false;
  // Set while the handoff RPC is in flight so state polls and the running-set
  // stay honest during the long oneshot generation + session transition.
  private handoffRunning = false;
  // When the compaction in flight began here and what triggered it, so a reopened tab's
  // banner keeps counting from the real start instead of from zero.
  private compactionStarted: { at: number; reason: string | null } | null = null;
  private extensionsBound = false;
  private extensionBindingPromise: Promise<void> | null = null;
  private extensionBindingError: unknown = null;
  private forceEmptySystemPrompt = false;
  private unsubscribe: (() => void) | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private onDestroyCallback: (() => void) | null = null;
  private shutdownPromise: Promise<void> | null = null;
  private readonly subagents: RpcSubagentRegistry;
  // The SDK registry removes terminal entries after emitting their lifecycle frame.
  // Keep a bounded per-session copy so state requests can still expose history.
  private readonly subagentHistory = new Map<string, SubagentSnapshot>();
  private goalModeController: GoalModeController | null = null;
  private drainAbort: Promise<void> | null = null;
  /** 업데이트가 스스로 열려던 턴을 막았고 그 뒤로 새 턴이 없었다. */
  private refusedTurn = false;
  /** How the current or last run was cut short: it failed, or `abort` stopped it. Null once a run starts or goes on. */
  runEnding: "failed" | "stopped" | null = null;
  private _alive = true;
  // 삭제 경로가 건 닫힘 예약. 세션 파일을 건드리기 전에 세워지고, 이후
  // 도착한 새 작업 명령은 거부된다.
  private closing = false;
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
      const event = frame as unknown as AgentEvent;
      this.rememberSubagentFrame(event);
      this.emit(event);
      this.resetIdleTimer();
      // Progress frames repeat while a subagent runs; lifecycle frames change running state and flush at once.
      if (event.type === "subagent_progress") scheduleRunningChange();
      else notifyRunningChange();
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
            this.pendingSdkSubmissions += 1;
            const settled = () => { this.pendingSdkSubmissions -= 1; };
            void operation.then(settled, settled);
          } else this.refusedTurn = false;
          return operation;
        } catch (error) {
          if (error instanceof UpdateTurnAdmissionError) {
            this.refusedTurn = true;
            // The SDK can consume a detached send/continuation's rejection.
            console.warn(`[update-drain] ${this.sessionId}: ${error.message} — SDK turn rejected`);
          }
          return Promise.reject(error);
        }
      },
    });
  }

  private rememberSubagentSnapshot(snapshot: SubagentSnapshot): void {
    this.subagentHistory.set(snapshot.id, mergeSubagentSnapshot(this.subagentHistory.get(snapshot.id), snapshot));
    if (this.subagentHistory.size <= MAX_SUBAGENT_HISTORY) return;
    const removable = [...this.subagentHistory.values()]
      .filter((entry) => entry.status !== "pending" && entry.status !== "running")
      .sort((left, right) => left.lastUpdate - right.lastUpdate);
    while (this.subagentHistory.size > MAX_SUBAGENT_HISTORY && removable.length > 0) {
      const oldest = removable.shift();
      if (oldest) this.subagentHistory.delete(oldest.id);
    }
  }

  private rememberSubagentFrame(event: AgentEvent): void {
    if (event.type === "subagent_progress") {
      const payload = event.payload as { progress?: { id?: string } } | undefined;
      const id = payload?.progress?.id;
      if (!id) return;
      const live = this.subagents.getSubagents().find((entry) => entry.id === id);
      if (live) this.rememberSubagentSnapshot(live as unknown as SubagentSnapshot);
      return;
    }
    if (event.type !== "subagent_lifecycle") return;
    const payload = event.payload as {
      id?: string;
      index?: number;
      agent?: string;
      agentSource?: "bundled" | "user" | "project";
      description?: string;
      status?: "started" | "completed" | "failed" | "aborted";
      sessionFile?: string;
      parentToolCallId?: string;
    } | undefined;
    if (!payload?.id || !payload.status) return;
    const live = this.subagents.getSubagents().find((entry) => entry.id === payload.id);
    if (payload.status === "started") {
      if (live) this.rememberSubagentSnapshot(live as unknown as SubagentSnapshot);
      return;
    }
    const previous = (live as unknown as SubagentSnapshot | undefined) ?? this.subagentHistory.get(payload.id);
    const terminalStatus: SubagentSnapshot["status"] = payload.status === "failed"
      ? "failed"
      : payload.status === "aborted"
        ? "aborted"
        : "completed";
    this.rememberSubagentSnapshot({
      id: payload.id,
      index: payload.index ?? previous?.index ?? 0,
      agent: payload.agent ?? previous?.agent ?? payload.id,
      agentSource: payload.agentSource ?? previous?.agentSource ?? "bundled",
      description: payload.description ?? previous?.description,
      status: terminalStatus,
      task: previous?.task,
      assignment: previous?.assignment,
      sessionFile: payload.sessionFile ?? previous?.sessionFile,
      lastUpdate: Date.now(),
      parentToolCallId: payload.parentToolCallId ?? previous?.parentToolCallId,
      progress: previous?.progress
        ? { ...previous.progress, status: terminalStatus }
        : undefined,
    });
  }

  private getSubagentSnapshots(): SubagentSnapshot[] {
    for (const live of this.subagents.getSubagents()) {
      const snapshot = live as unknown as SubagentSnapshot;
      this.rememberSubagentSnapshot(snapshot);
    }
    const snapshots = new Map(this.subagentHistory);
    // A live entry the bounded history had to evict is still listed.
    for (const live of this.subagents.getSubagents()) {
      if (!snapshots.has(live.id)) snapshots.set(live.id, live as unknown as SubagentSnapshot);
    }
    return [...snapshots.values()].sort((left, right) => {
      const leftActive = left.status === "pending" || left.status === "running";
      const rightActive = right.status === "pending" || right.status === "running";
      if (leftActive !== rightActive) return leftActive ? -1 : 1;
      if (leftActive) return left.index - right.index || left.id.localeCompare(right.id);
      return right.lastUpdate - left.lastUpdate || left.id.localeCompare(right.id);
    });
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
    for (const id of this.pendingUiResponses.keys()) {
      if (this.pendingUiRequests.get(id)?.background !== true) return true;
    }
    return false;
  }

  get isPromptRunning(): boolean {
    return this.promptRunning || this.pendingInputAdmissions > 0;
  }

  isRunning(): boolean {
    return this._alive && (
      this.turnActive
      || this.inner.isBashRunning
      || this.subagents.getSubagents().length > 0
    );
  }

  /**
   * A close reserved by beginClose(), or a shutdown already awaiting session_shutdown hooks.
   * Idle expiry, Plugin Lab restart and fork reach shutdown() without beginClose(); work admitted
   * in that window would start on a session destroy() is about to dispose. beginClose() keeps
   * reading `closing` alone, so a running session still refuses an idle-only reservation.
   */
  private get refusesNewWork(): boolean {
    return this.closing || this.shutdownPromise !== null;
  }

  /**
   * 지금 종료해도 잃을 작업이 없는지. `isRunning()`에 더해, 턴이 끝난 뒤에도 남는
   * background job·배달 대기 결과, 응답을 기다리는 확장 UI, 다음 연속 턴을 걸어 둔
   * active goal, 이미 걸린 닫힘 예약을 모두 진행 중인 작업으로 본다.
   */
  isSafelyIdle(): boolean {
    if (!this._alive || this.refusesNewWork || this.isRunning() || this.pendingUiResponses.size > 0) return false;
    if (this.pendingSdkSubmissions > 0 || this.inner.queuedMessageCount > 0) return false;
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
    if (!this._alive) return true;
    if (onlyWhenIdle && !this.closing && this.isRunning()) return false;
    this.closing = true;
    return true;
  }

  /**
   * 삭제가 실패해 세션을 계속 쓸 때 예약을 되돌린다. 이미 종료가 시작됐다면
   * 되돌릴 것이 없으므로 그대로 둔다(멈춘 채 남는 래퍼를 만들지 않는다).
   */
  cancelClose(): void {
    if (!this._alive || this.shutdownPromise) return;
    this.closing = false;
  }

  bindToolUiContext(setter: (uiContext: ExtensionUiContextLike, hasUI: boolean) => void): void {
    setter(this.createExtensionUiContext(), true);
  }


  /**
   * `onAgentStart` runs once, on the session's first `agent_start`. It lets the caller hold work
   * (hint compression) that must not run while a finished session is only being opened.
   */
  start(onAgentStart?: () => void): void {
    this.syncPlanModeFromSession();
    void this.goalMode.restore().catch((error) => {
      console.error(
        "[cuelo] failed to restore goal mode:",
        error instanceof Error ? error.message : error,
      );
    });
    let agentStarted = false;
    this.unsubscribe = this.inner.subscribe((sdkEvent) => {
      if (!agentStarted && sdkEvent.type === "agent_start") {
        agentStarted = true;
        onAgentStart?.();
      }
      // SDK interfaces need no index signature; web consumers retain every event field unchanged.
      const event = sdkEvent as AgentEvent;
      if (event.type === "agent_end") {
        invalidateSessionListCache();
      }
      if (IDLE_RESET_EVENT_TYPES.has(event.type)) this.resetIdleTimer();
      if (event.type === "agent_start") this.runEnding = null;
      if (event.type === "auto_compaction_start" || event.type === "compaction_start") {
        const reason = typeof event.reason === "string" ? event.reason : null;
        this.compactionStarted = {
          at: this.compactionStarted?.at ?? Date.now(),
          reason: reason ?? this.compactionStarted?.reason ?? null,
        };
      } else if (event.type === "auto_compaction_end" || event.type === "compaction_end") {
        this.compactionStarted = null;
      }
      this.emit(event);
      if (RUNNING_STATE_EVENT_TYPES.has(event.type)) notifyRunningChange();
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
    this.forceEmptySystemPrompt = force;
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
    if (options.forceEmptySystemPrompt) this.forceEmptySystemPrompt = true;
    if (this.extensionsBound) {
      this.applyForcedEmptySystemPrompt();
      return Promise.resolve();
    }
    if (this.extensionBindingPromise) return this.extensionBindingPromise;

    this.extensionBindingError = null;
    this.extensionBindingPromise = (async () => {
      if (!this._alive) return;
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
      await this.stopResumeToolReplay?.reapplyAfterStartup?.();
      this.extensionsBound = true;
      this.applyForcedEmptySystemPrompt();
      console.log(`[cuelo] session_start dispatched to extensions for session ${this.inner.sessionId}`);
    })().catch((err) => {
      this.extensionBindingError = err;
      throw err;
    });

    return this.extensionBindingPromise;
  }

  private async waitForExtensionsBound(): Promise<void> {
    try {
      if (this.extensionBindingPromise) await this.extensionBindingPromise;
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }
    if (this.extensionBindingError) {
      throw this.extensionBindingError instanceof Error
        ? this.extensionBindingError
        : new Error(String(this.extensionBindingError));
    }
  }

  private shouldWaitForExtensions(type: string): boolean {
    return type === "handoff"
      || type === "get_work_card"
      || type === "continue_work"
      || type === "get_commands"
      || type === "execute_slash_command"
      || type === "goal"
      || type === "set_tools"
      || (type === "get_tools" && this.stopResumeToolReplay?.reapplyAfterStartup !== undefined);
  }

  private async withFinalRunningNotification<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } finally {
      this.resetIdleTimer();
      notifyRunningChange();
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
    if (this.forceEmptySystemPrompt && this.inner.agent.state) {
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
        isBusy: () => this.isPromptRunning
          || this.handoffRunning
          || this.inner.isStreaming
          || this.inner.isCompacting
          || this.inner.isBashRunning,
        runContinuation: (prompt) => this.runGoalContinuation(prompt),
        onStatusChange: (status) => this.emit({ type: "goal_status", status }),
      });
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
    if (maintenance) {
      this.refusedTurn = true;
      const error = new UpdateTurnAdmissionError(maintenance);
      // The update, or its failure, wakes this session again.
      this.emit({ type: "prompt_error", errorMessage: error.message, runContinues: true });
      throw error;
    }
    this.promptRunning = true;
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
      this.promptRunning = false;
      this.resetIdleTimer();
      this.emit({ type: "prompt_done" });
      notifyRunningChange();
    }
  }

  private syncPlanModeFromSession(): void {
    let state = this.inner.getPlanModeState?.();
    if (!state) {
      const entries = this.inner.sessionManager.getEntries() as Array<{
        type?: string;
        mode?: string;
        data?: Record<string, unknown>;
      }>;
      let persistedMode: (typeof entries)[number] | undefined;
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        if (entries[index]?.type !== "mode_change") continue;
        persistedMode = entries[index];
        break;
      }
      const planFilePath = persistedMode?.data?.planFilePath;
      if (persistedMode?.mode === "plan" && typeof planFilePath === "string" && planFilePath.length > 0) {
        state = {
          enabled: true,
          planFilePath,
          workflow: persistedMode.data?.workflow === "sequential" ? "sequential" : "parallel",
          reentry: true,
        };
        this.inner.setPlanModeState?.(state);
      }
    }

    if (state?.enabled) {
      this.inner.setPlanProposalHandler?.((title) => this.handlePlanProposal(title));
    }
  }

  private async handlePlanProposal(title: string): Promise<{
    content: Array<{ type: "text"; text: string }>;
    details?: unknown;
  }> {
    const state = this.inner.getPlanModeState?.();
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
      choice = JSON.parse(responseValue) as { action?: unknown; feedback?: unknown };
    } catch {
      // Treat malformed or stale browser responses as a request to keep planning.
    }

    const details = { planFilePath, title: resolvedTitle, planExists: true };
    if (choice.action === "approve") {
      this.inner.setPlanReferencePath?.(planFilePath);
      this.inner.setPlanProposalHandler?.(null);
      this.inner.setPlanModeState?.(undefined);
      this.inner.sessionManager.appendModeChange("none");
      return {
        content: [{
          type: "text",
          text: `Plan approved at ${planFilePath}. Plan mode exited; proceed with the implementation.`,
        }],
        details,
      };
    }

    if (state.planFilePath !== planFilePath) {
      this.inner.setPlanModeState?.({ ...state, planFilePath });
      this.inner.sessionManager.appendModeChange("plan", { planFilePath });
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
    for (const listener of this.listeners.slice()) {
      try { listener(event); } catch (error) { console.error("[pi-web] event listener failed", error); }
    }
    const ending = runEndingOf(event);
    // What already cut the run short stands: the user's stop can leave the transcript of a failed run, and a failed run can end aborted.
    if (!ending || (event.type === "agent_end" && this.runEnding)) return;
    this.runEnding = ending;
    if (ending === "failed") notifySessionFailed(this.sessionId);
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.expireIfIdle(), 10 * 60 * 1000);
  }

  private expireIfIdle(): void {
    if (this.keepAliveListeners.size > 0 || this.isRunning() || this.pendingUiResponses.size > 0) {
      return this.resetIdleTimer();
    }
    // queuedMessageCount also includes hidden advisor cards. Keep only user input alive.
    const { steering, followUp } = this.inner.getQueuedMessages();
    if (steering.length || followUp.length) return this.resetIdleTimer();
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
      this.keepAliveListeners.add(listener);
      this.resetIdleTimer();
    }
    for (const event of this.pendingUiRequests.values()) listener(event);
    return () => {
      // After a Plugin Lab restart the listener lives on the wrapper that took over.
      const host = this.listenerHost();
      const i = host.listeners.indexOf(listener);
      if (i !== -1) host.listeners.splice(i, 1);
      const releasedKeepAlive = host.keepAliveListeners.delete(listener);
      if (releasedKeepAlive && host.keepAliveListeners.size === 0 && host._alive) {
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
      if (keepAlive.has(listener)) this.keepAliveListeners.add(listener);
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

  /**
   * omp binds extensions once per AgentSession, so a changed Plugin Lab set needs a new
   * session object. Shut this one down and start it again through `startRpcSession` (same id
   * and file, the path an idle-expired session revives through); that start moves the open
   * event streams over. Returns false when the lab set is unchanged.
   */
  private async restartForLabPlugins(): Promise<boolean> {
    const entries = await labExtensionEntries().catch((error: unknown) => {
      console.error("[plugin-lab] failed to list lab extensions:", error instanceof Error ? error.message : error);
      return null;
    });
    if (entries === null || labSignatureOf(entries) === this.labSignature) return false;
    const sessionFile = this.inner.sessionFile as string | undefined;
    if (!sessionFile || !(await access(sessionFile).then(() => true, () => false))) {
      throw new Error("Plugin Lab changes load once this session has a saved message. Send one or start a new session, then /reload.");
    }
    if (!this.isSafelyIdle()) {
      throw new Error("Plugin Lab changes need an idle session. Wait for the running work to finish, then /reload again.");
    }
    const sessionId = this.sessionId;
    // shutdown() clears the keep-alive set, so remember it first. The handover is parked before
    // the start: if this start fails, the next request that revives the id still picks the streams up.
    getListenerHandovers().set(sessionId, { from: this, keepAlive: new Set(this.keepAliveListeners) });
    await this.shutdown("plugin-lab-restart");
    await startRpcSession(sessionId, sessionFile, undefined, this.restrictTools === undefined ? {} : { restrictTools: [...this.restrictTools] });
    return true;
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
    return effortScope.run(new WeakRef(this.inner), () => this.dispatchCommand(command, internalPrompt));
  }

  private assertCommandAvailable(type: string): void {
    if (UPDATE_TURN_COMMAND_TYPES[type] === true) assertUpdateTurnAdmission(this.sessionId);
    if (this.refusesNewWork && CLOSING_REJECTED_COMMAND_TYPES[type] === true) {
      throw new Error("Session is closing");
    }
    if (this.handoffRunning && HANDOFF_ALLOWED_COMMAND_TYPES[type] !== true) {
      throw new Error("Cannot modify the session while a handoff is in progress");
    }
  }

  private async dispatchInput(
    type: "prompt" | "steer" | "follow_up",
    command: Record<string, unknown>,
    internalPrompt: boolean,
  ): Promise<null> {
    const streamingBehavior = command.streamingBehavior as "steer" | "followUp" | undefined;
    const main = type === "prompt" && !streamingBehavior;
    const generation = this.promptGeneration;
    const abort = this.abortGeneration;
    // A scheduled wake has no input hook and must not jump ahead of a user waiting in one.
    const lateWake = internalPrompt && this.pendingInputAdmissions > 0;
    const checkAdmission = () => {
      if (abort !== this.abortGeneration) throw new Error("Input cancelled before dispatch");
      if (!this._alive) throw new Error("Session is closing");
      this.assertCommandAvailable(type);
      if (type !== "prompt") return;
      if (main && (this.promptRunning || lateWake || generation !== this.promptGeneration)) {
        throw new Error("Cannot send another prompt while the session is busy");
      }
      if (!internalPrompt && this.presetMutation) throw new Error("Cannot send a prompt while a Main preset is being applied");
      if (this.inner.isBashRunning) throw new Error("Cannot send a prompt while a shell command is running");
    };
    checkAdmission();
    const imageError = validateAgentImages(command.images);
    if (imageError) throw new Error(imageError);
    let images = command.images as OmpImageContent[] | undefined;
    let message = command.message as string;
    let promptRun: Promise<unknown>;
    if (main) {
      this.runEnding = null;
      this.pendingInputAdmissions++;
    }
    try {
      if (main) notifyRunningChange();
      await this.waitForExtensionsBound();
      checkAdmission();
      this.syncPlanModeFromSession();
      if (images?.length && companyModeOn()) {
        images = await prepareCompanyImages(images);
        checkAdmission();
      }
      if (type === "steer") {
        recordSteeringReceived(this.sessionId, "steer", message);
        await this.inner.steer(message, images?.length ? images : undefined);
        return null;
      }
      if (type === "follow_up") {
        await this.inner.followUp(message, images?.length ? images : undefined);
        return null;
      }

      this.goalMode.onUserPrompt();
      const genuine = isGenuineUserRequest(internalPrompt, streamingBehavior);
      if (genuine) {
        const applied = await this.emitGenuineUserInput(message, images);
        if (applied === null) return null;
        ({ text: message, images } = applied);
        if (!message && !images?.length) return null;
        checkAdmission();
        if (message.startsWith(SUPER_MODE_MARKER)) focusSuperModeRecall(this.inner);
      }

      const skill = resolveRpcSkillInvocation(this.inner, message);
      if (skill) {
        const build = this.inner.buildUserSkillPrompt(skill.skill, skill);
        const dispatch = (built: Awaited<typeof build>) => {
          checkAdmission();
          return this.inner.promptCustomMessage({
            customType: SKILL_PROMPT_MESSAGE_TYPE,
            content: images?.length ? [{ type: "text" as const, text: built.message }, ...images] : built.message,
            display: true,
            details: built.details,
            attribution: "user",
          }, { ...(streamingBehavior ? { streamingBehavior } : {}), queueChipText: message });
        };
        // Queued skill failures use the existing prompt_error channel. A main prompt
        // is not accepted by the HTTP caller until its preparation has succeeded.
        promptRun = main ? dispatch(await build) : build.then(dispatch);
      } else {
        promptRun = this.inner.prompt(message, {
          ...(images?.length ? { images } : {}),
          ...(streamingBehavior ? { streamingBehavior } : {}),
          ...(genuine && this.inner.model?.provider === "openai-codex" && this.inner.model.id === "gpt-6.3-astra" &&
            requestsCodexPersistent(command.message as string) && requestsCodexPersistent(message)
            ? { codexPersistent: true } : {}),
          userInitiated: true,
        });
      }
      if (main) {
        this.promptGeneration++;
        this.promptRunning = true;
        this.rejectedInputEpoch = undefined;
      }
    } catch (error) {
      if (main && generation === this.promptGeneration && abort === this.abortGeneration) {
        this.rejectedInputEpoch = abort;
      }
      throw error;
    } finally {
      if (main) {
        this.pendingInputAdmissions--;
        if (!this.isPromptRunning) {
          // The HTTP rejection already reports the error to the sender. Notify
          // once, only if no peer actually ran and no stop superseded the failure.
          const rejected = this.rejectedInputEpoch === this.abortGeneration;
          this.rejectedInputEpoch = undefined;
          if (rejected && !this.runEnding && !this.isRunning()) {
            this.runEnding = "failed";
            notifySessionFailed(this.sessionId);
          }
          notifyRunningChange();
        }
      }
    }
    notifyRunningChange();
    const finish = () => {
      if (main) this.promptRunning = false;
      this.resetIdleTimer();
    };
    promptRun.then(() => {
      finish();
      if (main) this.emit({ type: "prompt_done" });
      notifyRunningChange();
    }, (error) => {
      finish();
      invalidateSessionListCache();
      this.emit({
        type: "prompt_error",
        errorMessage: error instanceof Error ? error.message : String(error),
        runContinues: !main && this.isRunning(),
      });
      if (main) this.emit({ type: "prompt_done" });
      notifyRunningChange();
    });
    return null;
  }

  private async dispatchCommand(command: Record<string, unknown>, internalPrompt: boolean): Promise<unknown> {
    this.resetIdleTimer();
    const type = command.type as string;
    if (type === "prompt" || type === "steer" || type === "follow_up") {
      return this.dispatchInput(type, command, internalPrompt);
    }
    if (this.shouldWaitForExtensions(type)) await this.waitForExtensionsBound();
    this.assertCommandAvailable(type);
    if (this.restrictTools !== undefined &&
      (type === "execute_slash_command" || (type === "bash" && !this.restrictTools.includes("bash")))) {
      throw new Error("Command is unavailable in this restricted session");
    }
    // 프리셋 transaction은 모델·계정·thinking을 한 동작으로 바꾼다. 그 사이(또는 그 앞)에
    // 다른 model/thinking 변경이 끼어들면 복원이 그 성공을 덮을 수 있으므로, 프리셋이 낀
    // 겹침만 이 세션 안에서 거절한다. 평범한 모델 변경끼리는 기존처럼 겹쳐도 된다.
    const presetRequest = type === "set_model"
      && (command.thinkingLevel !== undefined || command.oauthPosition !== undefined);
    if (MODEL_MUTATION_COMMAND_TYPES[type] === true && (this.presetMutation || (presetRequest && this.modelMutations > 0))) {
      throw new Error("Cannot change the model while another model change is in progress");
    }
    if (type === "bash" || type === "compact" || type === "handoff" || type === "continue_work") this.runEnding = null;

    switch (type) {
      case "abort":
        this.abortGeneration++;
        this.goalMode.onAbort();
        if (this.isRunning()) this.runEnding = "stopped";
        // Without this reason the core treats the stop as internal, and a notice or background result
        // that lands while the run stops opens a new turn. They wait for the next prompt instead.
        await this.withFinalRunningNotification(() => this.inner.abort({ reason: USER_INTERRUPT_LABEL }));
        return null;

      case "get_state": {
        const usage = this.inner.getContextUsage();
        const contextUsage = usage
          ? { percent: usage.percent, contextWindow: usage.contextWindow, tokens: usage.tokens }
          : null;
        if (command.contextOnly === true) return { contextUsage };
        const model = this.inner.model;
        return {
          sessionId: this.inner.sessionId,
          sessionFile: this.inner.sessionFile ?? "",
          isStreaming: this.inner.isStreaming,
          isPromptRunning: this.isPromptRunning,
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
          isHandoffRunning: this.handoffRunning,
          autoCompactionEnabled: this.inner.autoCompactionEnabled,
          autoRetryEnabled: this.inner.autoRetryEnabled,
          model: model ? { id: model.id, provider: model.provider } : undefined,
          messageCount: 0,
          pendingMessageCount: this.inner.queuedMessageCount,
          queuedMessages: {
            steering: [...this.inner.getQueuedMessages().steering],
            followUp: [...this.inner.getQueuedMessages().followUp],
          },
          contextUsage,
          systemPrompt: [this.inner.agent.state?.systemPrompt ?? ""].flat().join("\n"),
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
        const { provider, modelId, role, oauthPosition, thinkingLevel } = command as {
          provider: string;
          modelId: string;
          role?: string;
          oauthPosition?: number;
          thinkingLevel?: string;
        };
        // 프리셋 transaction은 모델·계정·thinking을 한 동작으로 바꾸므로, 이 동안 다른
        // model/thinking/prompt mutation은 send()에서 거부된다. 실패 복원이 다른 명령의
        // 성공을 덮지 않게 하는 세션 안 보호다.
        const presetTransaction = thinkingLevel !== undefined || oauthPosition !== undefined;
        this.modelMutations += 1;
        if (presetTransaction) this.presetMutation = true;
        try {
          // 접은 공급자(B.AI, TypeSafe)나 다른 공급자가 파는 Jev로는 새로 전환하지 않는다. 이미 그 모델로 열린 세션의 기록은 그대로다.
          if (isRetiredModel(provider, modelId)) throw new Error(`${provider}/${modelId} is no longer offered`);
          // modelRegistry.find() takes (provider, modelId) as two arguments — passing a
          // pre-joined "provider/modelId" selector leaves modelId undefined and throws
          // inside the SDK before we ever get a chance to report "model not found".
          // A direct model change is an explicit user request, so it may bypass
          // the background spacing window. Provider-scoped in-flight discovery
          // remains shared, preventing concurrent clicks from multiplying fetches.
          const lookup = await findModelWithRecovery(this.inner.modelRegistry, provider, modelId, {
            forceDiscovery: true,
          });
          if (lookup.miss) throw new Error(describeMissingModel(lookup.miss));
          const model = lookup.model;
          // 호출자가 쓴 철자가 아니라 레지스트리가 돌려준 모델로도 한 번 더 막는다.
          if (isRetiredModel(model.provider, model.id)) throw new Error(`${model.provider}/${model.id} is no longer offered`);
          // 되돌릴 상태는 **변경 전에** 잡는다: 전환 전 모델과 그 role 기록, 설정된 thinking,
          // 그리고 바꿀 provider의 기존 선호 계정. 모델 변경·계정 설정·thinking 적용은 이
          // 명령 하나의 동작이므로, 어느 단계든 실패하면 이 스냅샷으로 복원한 뒤 오류로 끝난다.
          const previousModel = this.inner.model;
          // 되돌릴 수 있는 단계가 하나라도 있을 때만 스냅샷을 읽는다 — 평범한 모델 변경에
          // thinking·branch 조회를 얹지 않는다.
          const mayRollback = oauthPosition !== undefined || thinkingLevel !== undefined;
          const previousRole = mayRollback ? lastModelChangeRole(this.inner) : undefined;
          const previousThinking = thinkingLevel !== undefined ? this.inner.configuredThinkingLevel() : undefined;
          // 계정을 되돌릴 수 있어야 계정을 바꾼다 — 스냅샷을 못 읽으면 아무것도 바꾸지 않고
          // 실패한다(변경 뒤에 되돌릴 근거가 없는 상태를 만들지 않는다).
          let accountSnapshot: ProviderAccountSnapshot | undefined;
          if (oauthPosition !== undefined) {
            const snapshot = await snapshotProviderAccount(this.inner, model.provider);
            if (!snapshot.ok) throw new Error(`${snapshot.reason} 계정 변경을 시작하지 않았습니다.`);
            accountSnapshot = snapshot.snapshot;
          }
          // omp records the role a model change came from, so the transcript and
          // the `/model` carousel agree on which role is currently driving.
          await this.inner.setModel(model, role);
          // 계정 지정은 모델 변경과 한 동작이다. 자리가 없거나 설정되지 않으면 방금 바꾼 모델을
          // 되돌려 기존 모델·선호를 유지하고 오류로 끝낸다 — 다른 계정으로 대체하지 않는다.
          if (oauthPosition !== undefined) {
            const pinned = await pinProviderAccount(this.inner, model.provider, oauthPosition);
            if (!pinned.ok) {
              // pin이 이미 선호를 바꿨을 수 있으므로 모델만이 아니라 계정도 함께 되돌린다.
              const restored = await rollbackModelTransaction(this.inner, {
                previousModel, previousRole, previousThinking, account: accountSnapshot,
              });
              throw new Error(`${pinned.reason} ${describeRollback(restored)}`);
            }
          }
          // thinking auto도 같은 동작의 한 단계다. 적용이 실패하면 모델·계정·강도를 모두
          // 스냅샷으로 되돌린다 — 실패를 삼키고 성공으로 보고하지 않는다.
          if (thinkingLevel !== undefined) {
            try {
              this.inner.setThinkingLevel(thinkingLevel);
            } catch (error) {
              const reason = `thinking level ${thinkingLevel} 적용에 실패했습니다: ${error instanceof Error ? error.message : String(error)}`;
              const restored = await rollbackModelTransaction(this.inner, {
                previousModel, previousRole, previousThinking, account: accountSnapshot,
              });
              throw new Error(`${reason} ${describeRollback(restored)}`);
            }
          }
          invalidateModelsCache();
          invalidateSessionListCache();
          return { id: model.id, provider: model.provider, ...(role ? { role } : {}) };
        } finally {
          if (presetTransaction) this.presetMutation = false;
          this.modelMutations -= 1;
        }
      }

      case "set_role_model": {
        const role = command.role as string;
        this.modelMutations += 1;
        try {
          // The role's model is resolved against the shared registry, so a model that
          // is missing from this process's catalog must be repaired before the lookup
          // fails: child spawns resolve their model the same way.
          await recoverMissingModelRefs(this.inner.modelRegistry, readConfiguredModelRoleRefs(this.inner.settings));
          const model = this.inner.resolveRoleModel(role);
          if (!model) throw new Error(`No model configured for role "${role}"`);
          // 역할 고정은 그대로 두고, 접은 모델로 세션이 넘어가는 것만 막는다.
          if (isRetiredModel(model.provider, model.id)) throw new Error(`${model.provider}/${model.id} is no longer offered`);
          await this.inner.setModel(model, role);
          invalidateModelsCache();
          invalidateSessionListCache();
          return { id: model.id, provider: model.provider, role };
        } finally {
          this.modelMutations -= 1;
        }
      }

      case "get_work_card":
      case "continue_work": {
        if (this.restrictTools !== undefined || this.forceEmptySystemPrompt || !this.isSafelyIdle()) throw new Error("Work handoff unavailable");
        const manager = this.inner.sessionManager;
        const leaf = manager.getLeafId();
        const card = await workCard(manager);
        if (!this.isSafelyIdle() || manager.getLeafId() !== leaf) throw new Error("Session changed during handoff");
        if (type === "get_work_card") return { card, leaf };
        if (!card || !leaf || command.leaf !== leaf) throw new Error("Refresh the work card before continuing");
        assertUpdateTurnAdmission(this.sessionId);
        this.handoffRunning = true;
        notifyRunningChange();
        try {
          const { target, file } = await continueWork(manager, card);
          cacheSessionPath(target, file);
          invalidateSessionListCache();
          return { newSessionId: target };
        } finally {
          this.handoffRunning = false;
          notifyRunningChange();
        }
      }
      case "fork": {
        if (this.inner.isBashRunning) {
          throw new Error("Cannot fork while a shell command is running");
        }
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
        // Keep the web RPC exclusive while the SDK commits its in-place handoff.
        if (this.handoffRunning || this.isPromptRunning || this.inner.isStreaming || this.inner.isCompacting || this.inner.isBashRunning) {
          throw new Error("Cannot hand off while the session is busy");
        }
        const customInstructions = command.customInstructions as string | undefined;
        this.handoffRunning = true;
        notifyRunningChange();
        try {
          await this.inner.compact(customInstructions, { mode: "handoff" });
          // The session id and file are unchanged, so only the cached listing
          // (modified time, token counts) has gone stale.
          invalidateSessionListCache();
          return { cancelled: false };
        } catch (error) {
          if (error instanceof CompactionCancelledError) return { cancelled: true };
          throw error;
        } finally {
          this.handoffRunning = false;
          notifyRunningChange();
        }
      }

      case "navigate_tree": {
        if (this.inner.isBashRunning) {
          throw new Error("Cannot navigate while a shell command is running");
        }
        const result = await this.inner.navigateTree(command.targetId as string, {});
        return { cancelled: result.cancelled };
      }

      case "set_thinking_level": {
        const level = command.level as string;
        this.modelMutations += 1;
        try {
          this.inner.setThinkingLevel(level);
          // setThinkingLevel clamps xhigh→high for models where supportsXhigh()===false.
          // If the model has DeepSeek thinking compat (reasoningEffortMap maps xhigh→max),
          // force the state back so the compat layer can use it correctly.
          if (level === "xhigh" && (this.inner.model as { compat?: { thinkingFormat?: string } } | null)?.compat?.thinkingFormat === "deepseek" && this.inner.agent?.state) {
            this.inner.agent.state.thinkingLevel = "xhigh";
          }
          invalidateSessionListCache();
          return null;
        } finally {
          this.modelMutations -= 1;
        }
      }

      case "set_thinking_ceiling": {
        // 「Auto, 최대 X」. 상한을 세션에 적용하고 CUELO custom entry로 남긴다 — custom entry는
        // 모델 문맥에 들어가지 않고, 다음 기동 때 `restoreThinkingCeiling`이 읽는다.
        const ceiling = command.ceiling ?? null;
        if (ceiling !== null && !isThinkingCeiling(ceiling)) {
          throw new Error(`Invalid thinking ceiling: ${String(ceiling)}`);
        }
        this.modelMutations += 1;
        try {
          this.inner.setThinkingLevelCeiling(ceiling ?? undefined);
          const sessionManager = this.inner.sessionManager;
          if (latestThinkingCeiling(sessionManager.getBranch()) !== ceiling) {
            sessionManager.appendCustomEntry(THINKING_CEILING_ENTRY_TYPE, { ceiling });
          }
          invalidateSessionListCache();
          return null;
        } finally {
          this.modelMutations -= 1;
        }
      }

      case "set_fast_mode": {
        // SDK rpc-mode의 `set_fast_mode`와 같은 의미. 켜기가 거절되면 이 모델에 Fast가 없다는 뜻이고,
        // 끄기는 실패로 보지 않는다. 응답은 언제나 세션이 실제로 가진 상태다.
        if (typeof command.enabled !== "boolean") throw new Error("set_fast_mode requires a boolean enabled");
        this.modelMutations += 1;
        try {
          const supported = this.inner.setFastMode(command.enabled);
          if (command.enabled && !supported) throw new Error("Fast mode is unavailable for the current model.");
          invalidateSessionListCache();
          return { enabled: this.inner.isFastModeEnabled(), active: this.inner.isFastModeActive() };
        } finally {
          this.modelMutations -= 1;
        }
      }

      case "compact": {
        try {
          return await this.withFinalRunningNotification(() =>
            this.inner.compact(command.customInstructions as string | undefined)
          );
        } finally {
          invalidateSessionListCache();
        }
      }

      case "set_session_name": {
        const name = (command.name as string | undefined)?.trim();
        if (!name) throw new Error("Session name cannot be empty");
        await this.inner.sessionManager.setSessionName(name, "user");
        invalidateSessionListCache();
        return null;
      }

      case "get_session_stats": {
        return {
          ...this.inner.getSessionStats(),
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
          reloadPlugins: async () => {
            await this.waitForExtensionsBound();
            this.extensionStatuses.clear();
            this.extensionWidgets.clear();
            await this.inner.reload();
            await this.inner.refreshSkills?.();
            this.applyForcedEmptySystemPrompt();
            invalidateModelsCache();
          },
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

      case "reload": {
        await this.waitForExtensionsBound();
        if (await this.restartForLabPlugins()) return { success: true, restarted: true };
        this.extensionStatuses.clear();
        this.extensionWidgets.clear();
        await this.inner.reload();
        await this.inner.refreshSkills?.();
        this.applyForcedEmptySystemPrompt();
        invalidateModelsCache();
        return { success: true };
      }

      case "abort_compaction": {
        this.inner.abortCompaction();
        return null;
      }

      case "extension_ui_response": {
        const response = command as ExtensionUiResponse;
        await this.pendingUiResponses.get(response.id)?.resolve(response);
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
        if (this.isPromptRunning || this.inner.isStreaming || this.inner.isCompacting || this.inner.isBashRunning) {
          throw new Error("Cannot run a shell command while the session is busy");
        }
        const execution = this.inner.executeBash(
          command.command as string,
          undefined,
          { excludeFromContext: command.excludeFromContext as boolean | undefined },
        );
        notifyRunningChange();
        try {
          const result = await execution;
          this.persistBashOnlySession();
          return result;
        } finally {
          this.resetIdleTimer();
          invalidateSessionListCache();
          notifyRunningChange();
        }
      }

      case "abort_bash": {
        this.inner.abortBash();
        return null;
      }

      default:
        throw new Error(`Unsupported command: ${type}`);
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
    if (!this._alive) return;
    this._alive = false;
    console.info(`[cuelo] session closed ${this.sessionId} reason=${reason}`, caller?.split("\n").slice(1, 7).join(" | ") ?? "");
    // Back to the configured `refuse`; this Settings instance is also what revived children read.
    revokeComputerTakeover(this.inner.settings);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.inner.isBashRunning) this.inner.abortBash();
    this.unsubscribe?.();
    this.goalModeController?.dispose();
    this.subagents.dispose();
    this.subagentHistory.clear();
    this.keepAliveListeners.clear();
    for (const pending of this.pendingUiResponses.values()) pending.cancel();
    for (const custom of this.activeCustomUis.values()) custom.close();
    this.pendingUiResponses.clear();
    this.pendingUiRequests.clear();
    try {
      trackSessionTeardown(this.sessionId, this.inner.sessionManager, this.inner.dispose?.());
    } finally {
      try {
        this.onDestroyCallback?.();
      } finally {
        notifyRunningChange();
        // Best-effort worktree sweep; reading cwd must not break teardown.
        let closedCwd: string | undefined;
        try {
          closedCwd = this.cwd;
        } catch {
          closedCwd = undefined;
        }
        if (closedCwd) void notifySessionWorktreeClosed(closedCwd);
      }
    }
  }

  async shutdown(reason = "unspecified"): Promise<void> {
    const caller = reason === "unspecified" ? new Error("close caller").stack : undefined;
    if (this.shutdownPromise) return this.shutdownPromise;
    if (!this._alive) return;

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
    return this._alive && this.refusedTurn && !this.isRunning();
  }

  /**
   * 지금은 턴이 없지만 곧 스스로 턴을 연다(목표 이어 가기 대기, 확장이 보낸 턴의 준비). drain은 실행 중으로 다룬다.
   * 업데이트가 막은 턴도 센다. 세지 않으면 그 세션은 새 서버에서 이어지지 않는다.
   */
  willContinue(): boolean {
    return this._alive && (this.pendingSdkSubmissions > 0 || this.goalModeController?.continuationScheduled === true || this.refusedTurn);
  }

  /** 답을 기다리는 대화상자나 확장 화면이 떠 있다. 보관함에 남는 질문은 세지 않는다. */
  hasOpenDialog(): boolean {
    return this._alive && (this.isWaitingForUser() || this.activeCustomUis.size > 0);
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
    const agent = this.inner.agent as unknown as DrainQueueAgent;
    if (state.steering) agent.replaceQueue("steering", [...state.steering, ...agent.peekSteeringQueue()]);
    if (state.followUp) agent.replaceQueue("followUp", [...state.followUp, ...agent.peekFollowUpQueue()]);
  }

  /** drain이 멈춘 목표를 다시 켠다. 그 사이 끝났거나 지운 목표면 아무 일도 없다. */
  async resumeDrainedGoal(): Promise<void> {
    await this.goalMode.handleCommand("resume");
  }

  /** 아직 서버를 붙잡고 있는 실행. 대기열·목표·보관된 질문·named service는 실행이 아니므로 세지 않는다. */
  private drainHolds(): string[] {
    if (!this._alive) return [];
    return [
      ...(this.drainAbort ? ["abort"] : []),
      ...(this.turnActive ? ["turn"] : []),
      ...(this.inner.isBashRunning ? ["bash"] : []),
      ...(this.subagents.getSubagents().length > 0 ? ["children"] : []),
      ...((backgroundJobManagerOf(this.inner)?.getRunningJobs().length ?? 0) > 0 ? ["jobs"] : []),
      ...(this.hasOpenDialog() ? ["dialog"] : []),
    ];
  }

  private get turnActive(): boolean {
    return this.isPromptRunning || this.handoffRunning
      || this.inner.isStreaming || this.inner.isRunActive || this.inner.isCompacting;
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
    let jobsSettled = manager === undefined;
    let settling: Promise<void> | null = null;
    let quietSince = 0;
    for (let round = 0; this._alive && !isClosed(); round += 1) {
      if (!this.drainAbort && (this.turnActive || this.inner.isBashRunning)) {
        this.drainAbort = this.send({ type: "abort" }).then(
          () => undefined,
          (reason: unknown) => { error = reason instanceof Error ? reason.message : String(reason); },
        ).finally(() => { this.drainAbort = null; });
      }
      // abort 신호를 받는 대화상자는 스스로 닫힌다. 그다음에도 남아 턴을 붙잡는 것만 닫는다. 보관함 질문은 새 서버에 남으므로 둔다.
      if (round > 0) this.closeBlockingUi();
      if (manager) {
        manager.cancelAll(undefined, ASYNC_JOB_MANAGER_SHUTDOWN_REASON);
        if (!settling) {
          jobsSettled = false;
          settling = manager.waitForAll().catch(() => {}).then(() => { jobsSettled = true; settling = null; });
        }
      }
      for (const { id } of this.subagents.getSubagents()) {
        const child = AgentRegistry.global().get(id)?.session;
        if (!child || abortingChildren.has(id)) continue;
        this.fenceChildTurns(child);
        abortingChildren.add(id);
        void child.abort().catch(() => {}).finally(() => abortingChildren.delete(id));
      }
      // 취소가 바로 끝난 job을 한 간격 더 기다리지 않게 먼저 양보한다.
      await delay(0);
      const now = Date.now();
      if (this.drainHolds().length === 0 && jobsSettled) {
        // 배달·기록 중인 결과는 잠깐만 기다린다. 새 턴은 열리지 않으므로 이것 때문에 정지를 미루지는 않는다.
        quietSince ||= now;
        const delivering = this.pendingSdkSubmissions > 0
          || ("hasAdmittedSubmission" in this.inner && this.inner.hasAdmittedSubmission === true)
          || backgroundJobManagerOf(this.inner)?.hasPendingDeliveries() === true;
        if (!delivering || now - quietSince >= DRAIN_DELIVERY_GRACE_MS) break;
      } else quietSince = 0;
      if (now >= deadline) break;
      await delay(Math.min(DRAIN_SETTLE_POLL_MS, deadline - now));
    }
    const held = this.drainHolds();
    if (this._alive && !jobsSettled && !held.includes("jobs")) held.push("jobs");
    return { held, ...(error ? { error } : {}) };
  }

  private closeBlockingUi(): void {
    for (const [id, pending] of this.pendingUiResponses) {
      if (this.pendingUiRequests.get(id)?.background !== true) pending.cancel();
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

  private emitCustomUiRender(id: string, lines: string[]): void {
    const event = {
      type: "extension_ui_request",
      id,
      method: "custom",
      lines,
    } as ExtensionUiRequest as AgentEvent;
    const opened = !this.pendingUiRequests.has(id);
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
    let hidden = false;
    let presented = false;
    const onError = (error: unknown) => {
      // Hiding an overlay must not settle the request, even if view cleanup fails.
      if (hidden || !this.activeCustomUis.has(id)) return;
      finish(() => resolve(undefined as T));
      this.emit({
        type: "extension_error",
        extensionPath: `custom-ui:${id}`,
        event: "custom_ui",
        error: error instanceof Error ? error.message : String(error),
      });
    };
    const view = createHeadlessCustomUi((lines) => {
      if (hidden) return;
      this.emitCustomUiRender(id, lines);
      if (presented || hidden) return;
      presented = true;
      if (options?.overlay && options.onHandle) {
        try {
          // The web modal holds focus for as long as it is shown.
          options.onHandle({ get closed() { return hidden; }, close: hide, isFocused: () => !hidden });
        } catch (error) {
          onError(error);
        }
      }
    }, onError);
    // The web already presents all custom views in a modal. Like the TUI, the
    // extension's overlay handle may hide the view without settling custom().
    const hide = () => {
      if (hidden) return;
      hidden = true;
      try {
        view.dispose();
      } finally {
        this.clearCustomUiRender(id);
      }
    };
    const finish = (settle: () => void) => {
      if (!this.activeCustomUis.delete(id)) return;
      signal?.removeEventListener("abort", onAbort);
      try {
        hide();
      } finally {
        settle();
      }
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
    if (!this._alive || this.closing || this.handoffRunning) throw new Error("Session unavailable for a question answer.");
    assertUpdateTurnAdmission(this.sessionId);
    if (images.length && companyModeOn()) images = await prepareCompanyImages(images);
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
    /** Receives what a timed form's browser reports with each activity (its current values); false drops a stale report, which then does not restart the wait. */
    onActivityPayload?: (payload: string) => boolean,
    archive?: { toolCallId: string; prepared: PreparedAskForm; interrupted?: () => boolean },
  ): Promise<T> {
    if (signal?.aborted) return Promise.resolve(defaultValue);

    const id = randomUUID();
    if (archive) this.recordAsk(id, archive.toolCallId, archive.prepared);
    const fullRequest = {
      type: "extension_ui_request",
      id,
      ...request,
      ...(timeout ? { timeout, expiresAt: Date.now() + timeout } : {}),
    };

    const { promise, resolve } = Promise.withResolvers<T>();
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const cleanup = () => {
      clearTimeout(timeoutId);
      signal?.removeEventListener("abort", onAbort);
      this.pendingUiRequests.delete(id);
      this.pendingUiResponses.delete(id);
      notifyRunningChange();
    };
    // Submit, cancel, abort and timeout can race; only the first one settles.
    const settle = (value: T, reason: UnansweredReason | "answered", notifyClosed = false) => {
      if (settled) return;
      if (archive && this.questionArchiveDir) finishArchivedQuestion(id, reason, this.questionArchiveDir);
      settled = true;
      cleanup();
      if (notifyClosed) this.emit({ ...fullRequest, closed: true } as AgentEvent);
      resolve(value);
    };
    const onAbort = () => settle(defaultValue, archive?.interrupted?.() ? "interrupted" : "cancelled", true);
    // The server stops waiting at the deadline, so the browser surface is closed with it.
    const armTimeout = () => {
      if (timeoutId) clearTimeout(timeoutId);
      timeoutId = setTimeout(() => settle(timeoutValue ? timeoutValue() : defaultValue, "timeout", true), timeout);
    };

    if (timeout) armTimeout();
    signal?.addEventListener("abort", onAbort, { once: true });

    this.pendingUiRequests.set(id, fullRequest as AgentEvent);
    this.pendingUiResponses.set(id, {
      resolve: (response) => {
        settle(parseResponse(response), "value" in response ? "answered" : "cancelled");
        this.emit({ type: "extension_ui_closed", id });
      },
      cancel: () => settle(defaultValue, "session-closed"),
      ...(timeout && timeoutValue
        ? {
          activity: (payload) => {
            if (payload !== undefined && onActivityPayload?.(payload) === false) return;
            armTimeout();
            // Replays after a reconnect carry the extended deadline; the live surface is not re-sent,
            // so its in-progress selection and typing stay intact.
            const stored = this.pendingUiRequests.get(id);
            if (stored) this.pendingUiRequests.set(id, { ...stored, expiresAt: Date.now() + timeout } as AgentEvent);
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
        if (!this._alive || this.closing) throw new Error("Session closed before posting the inbox question.");
        const id = randomUUID();
        this.recordAsk(id, toolCallId, prepared);
        const request: AgentEvent = { type: "extension_ui_request", method: "form", background: true, form: prepared.model, id };
        const close = (reason: UnansweredReason | "answered") => {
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
          resolve: response => delivering ??= deliver(response).finally(() => { delivering = undefined; }),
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
        const lastSeq = new Map<string, number>();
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
          (payload) => {
            const activity = parseAskFormActivity(payload);
            if (!activity) return false;
            if (activity.editor === null) {
              if (lastSeq.size > 0) return false;
            } else {
              if (activity.seq <= (lastSeq.get(activity.editor) ?? 0)) return false;
              lastSeq.set(activity.editor, activity.seq);
            }
            snapshot = activity.snapshot;
            return true;
          },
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
