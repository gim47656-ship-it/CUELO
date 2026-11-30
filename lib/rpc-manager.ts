import { cfgEnabledModels } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { isProviderRefusalMessage, normalizeTools } from "@oh-my-pi/pi-agent-core";
import { CompactionCancelledError } from "@oh-my-pi/pi-agent-core/compaction";
import {
  applyResolvedSystemPromptInputs,
  createAgentSession,
  type AgentSession,
  type CreateAgentSessionOptions,
  getAgentDir,
  initTheme,
  SessionManager,
} from "@oh-my-pi/pi-coding-agent";
import { buildAvailableSlashCommands } from "@oh-my-pi/pi-coding-agent/slash-commands/available-commands";
import { executeAcpBuiltinSlashCommand, type AcpBuiltinSlashCommandResult } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { parseSlashCommand, parseSubcommand } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/parse";
import { BUILTIN_SLASH_COMMAND_DEFS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { resolveRpcSkillInvocation } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { BUILTIN_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/tools/builtin-names";
import { readPlanFile } from "@oh-my-pi/pi-coding-agent/plan-mode/plan-files";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { cfgTaskAgentIdleTtlMs } from "@oh-my-pi/pi-coding-agent/task/settings";
import {
  readRpcSubagentTranscript,
  RpcSubagentRegistry,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { ASYNC_JOB_MANAGER_SHUTDOWN_REASON } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import type { ExtensionCustomFactory, ExtensionCustomOptions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { randomUUID } from "crypto";
import { appendFileSync, existsSync, writeFileSync } from "fs";
import { join } from "path";
import { validateAgentImages } from "./image-attachments";
import { getDocumentPromptUserMessage } from "./document-attachments";
import { invalidateModelsCache } from "./models-cache";
import { resolveVisibleModels } from "./model-scope";
import { selectNewSessionModel } from "./new-session-model";
import { cacheSessionPath, invalidateSessionListCache } from "./session-reader";
import { createSessionRecallTool } from "./session-recall";
import { bindFinalizeChecksTrust, canonicalProjectKey, discoverCodeWithoutProjectSettingsExtensions, isInsideProject, untrustedProjectSessionOptions } from "./project-trust";
import { labExtensionEntries, recordLabLoadResults, type LabExtensionEntry } from "./plugin-lab";
import { isPathWithinRoots } from "./path-security";
import { isProjectTrustRevokedFor, reconcileProjectTrust, type ProjectTrustHost } from "./project-trust-lifecycle";
import { resolveSessionSystemPrompts } from "./session-system-prompt";
import { registerA2uiAgentPrompt, withA2uiAgentPrompt } from "./a2ui/agent-prompt";
import { readConfiguredModelRoleRefs, readDefaultModelRole } from "./model-roles";
import { findModelWithRecovery, getOmpRuntime, getSettingsForCwd, recoverMissingModelRefs } from "./omp-runtime";
import { describeMissingModel } from "./model-discovery-recovery";
import { PRESET_FULL } from "./tool-presets";
import { computerTakeoverState, revokeComputerTakeover, setComputerTakeover, type ComputerTakeoverState } from "./computer-takeover";
import type { SlashCommandInfo } from "./omp-types";
import { getUpdateTurnAdmissionBlock, recordRuntimeActivity, UpdateTurnAdmissionError } from "./update-maintenance";
import { GoalModeController, goalFromModeData } from "./goal-mode";
import { registerRootReviver } from "./subagent-revive";
import { mergeSubagentSnapshot } from "./subagent-snapshots";
import { isThinkingCeiling, latestThinkingCeiling, THINKING_CEILING_ENTRY_TYPE } from "./thinking-ceiling";
import type {
  AgentSessionLike,
  ExtensionFormDialogResultLike,
  ExtensionInputResultLike,
  ExtensionUiContextLike,
  OmpImageContent,
  SessionOAuthAccountList,
  ToolInfo,
} from "./omp-types";
import type {
  ExtensionAskDialogQuestion,
  ExtensionAskDialogResult,
  ExtensionUiRequest,
  ExtensionUiResponse,
  ExtensionWidgetItem,
  SessionContext,
  SessionInfo,
  SessionMessageEntry,
  SubagentSnapshot,
} from "./types";
import { createHeadlessCustomUi, CUSTOM_UI_THEME, type HeadlessCustomUi } from "./custom-ui-terminal";
import { requiresBlockingAsk } from "../Tools/OMP_Global_Config/agent/extensions/ask-autoselect-guard";
import { archiveFormHtml, finishArchivedQuestion, updateUnansweredQuestions, type UnansweredReason } from "./unanswered-questions";
import {
  parseAskFormActivity,
  parseAskFormSnapshot,
  type PreparedAskForm,
  prepareAskForm,
  timedOutAskFormData,
  UnsupportedBooldeckError,
  validateAskFormSubmission,
} from "./ask-form/server";
import { ASK_FORM_ACTIVITY_PREFIX } from "./ask-form/types";
import { notifySessionWorktreeClosed, prepareResumedWorktree } from "./session-worktree/runtime";
import { isRetiredProvider } from "./retired-providers";

/** `extension_ui_input` data a timed ask dialog sends while the user is choosing or typing (components/ChatWindow.tsx). */
const EXTENSION_UI_ACTIVITY = "activity";

/**
 * Result for an ask whose deadline passed with no answer: each question takes its recommended option,
 * marked `timedOut` so the tool reports an auto-selection rather than a user choice. The SDK only arms
 * the deadline when every question carries a valid recommendation; anything else stays a cancellation.
 */
function timedOutAskResult(questions: ExtensionAskDialogQuestion[]): ExtensionAskDialogResult | undefined {
  const results = [];
  for (const question of questions) {
    const recommended = question.recommended === undefined ? undefined : question.options[question.recommended];
    if (!recommended) return undefined;
    results.push({
      id: question.id,
      question: question.question,
      options: question.options.map((option) => option.label),
      multi: question.multi ?? false,
      selectedOptions: [recommended.label],
      timedOut: true,
    });
  }
  return { kind: "submit", results };
}

/**
 * 서버가 받은 사용자 스티어링을 한 줄씩 남긴다. 세션 기록(steering:true)과 대조해
 * 모델 대화에 기록되지 않은 스티어링(전달 누락)을 측정하기 위한 것이다.
 * 본문은 남기지 않고 길이만 남긴다. 기록 실패는 스티어링 전달을 막지 않는다.
 */
function recordSteeringReceived(sessionId: string | undefined, via: "steer" | "prompt", text: unknown): void {
  try {
    appendFileSync(
      join(getAgentDir(), "steering-received.jsonl"),
      `${JSON.stringify({ ts: Date.now(), sessionId: sessionId ?? null, via, length: typeof text === "string" ? text.length : 0 })}\n`,
    );
  } catch {
    // 측정용 기록이다. 실패해도 전달 경로에는 영향이 없어야 한다.
  }
}

// ============================================================================
// Types
// ============================================================================

export interface AgentEvent {
  type: string;
  [key: string]: unknown;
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

type EventListener = (event: AgentEvent) => void;
export interface MessageUpdateCoalescer {
  push(event: AgentEvent): void;
  flush(): void;
  close(): void;
}

export interface SessionSnapshotEvent extends AgentEvent {
  type: "session_snapshot";
  sessionId: string;
  entryId: string;
  context: SessionContext;
}

export interface EventSubscriptionOptions {
  /** 열린 대화가 이 listener를 소유하는 동안 유휴 wrapper를 유지한다. */
  keepAlive?: boolean;
}

const MESSAGE_UPDATE_FRAME_MS = 33;
/** 도구 진행 한 줄의 상한. 화면은 실행 중 카드에 한 줄만 보이므로 bash처럼 누적 출력을 보내는 도구도 이만큼만 나른다. */
const TOOL_PROGRESS_MAX_CHARS = 240;

/**
 * core의 tool_execution_update(args 전체와 누적 partialResult를 싣는다)를 화면용 진행 한 줄로 줄인다. 글 내용의 마지막
 * 비지 않은 줄만 남기고, 글이 없으면(bash 터미널 카드처럼 details만 있는 갱신) 보내지 않는다.
 */
export function toToolProgressEvent(event: AgentEvent): AgentEvent | null {
  const partial = event.partialResult as { content?: unknown } | undefined;
  const parts = Array.isArray(partial?.content) ? partial.content as { type?: unknown; text?: unknown }[] : [];
  const text = parts.filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text as string).join("\n");
  const line = text.split(/\r?\n/).map((item) => item.trim()).filter(Boolean).at(-1);
  if (!line || typeof event.toolCallId !== "string") return null;
  return {
    type: "tool_execution_update",
    toolCallId: event.toolCallId,
    toolName: event.toolName,
    text: line.length > TOOL_PROGRESS_MAX_CHARS ? `${line.slice(0, TOOL_PROGRESS_MAX_CHARS - 1)}…` : line,
  };
}

export function createMessageUpdateCoalescer(emit: EventListener): MessageUpdateCoalescer {
  let pendingUpdate: AgentEvent | null = null;
  // 도구마다 마지막 진행만 남긴다. 다른 이벤트(tool_execution_end 포함) 앞에서 먼저 내보내 순서를 지킨다.
  const pendingTools = new Map<string, AgentEvent>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const flush = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (closed) return;
    const event = pendingUpdate;
    pendingUpdate = null;
    if (event) emit(event);
    const tools = [...pendingTools.values()];
    pendingTools.clear();
    for (const tool of tools) emit(tool);
  };

  const push = (event: AgentEvent) => {
    if (closed) return;
    if (event.type === "message_update" || (event.type === "tool_execution_update" && typeof event.toolCallId === "string")) {
      if (event.type === "message_update") pendingUpdate = event;
      else {
        pendingTools.delete(event.toolCallId as string);
        pendingTools.set(event.toolCallId as string, event);
      }
      if (!timer) {
        timer = setTimeout(() => {
          timer = undefined;
          flush();
        }, MESSAGE_UPDATE_FRAME_MS);
      }
      return;
    }
    flush();
    emit(event);
  };

  const close = () => {
    closed = true;
    pendingUpdate = null;
    pendingTools.clear();
    clearTimeout(timer);
    timer = undefined;
  };

  return { push, flush, close };
}


type PendingUiResponse = {
  resolve: (response: ExtensionUiResponse) => void | Promise<void>;
  cancel: () => void;
  /**
   * Restart the timeout on user activity; only timed asks that auto-select have it. A timed form passes
   * the values the browser reports with it (the text after `ASK_FORM_ACTIVITY_PREFIX`).
   */
  activity?: (payload?: string) => void;
};

type ActiveCustomUi = {
  readonly view: HeadlessCustomUi;
  close(): void;
};

type ExtensionUiRequestBody = Record<string, unknown> & {
  method: ExtensionUiRequest["method"];
  timeout?: number;
  expiresAt?: number;
};

type ExtensionBindingOptions = {
  forceEmptySystemPrompt?: boolean;
};

const RUNNING_STATE_EVENT_TYPES = new Set([
  "agent_start",
  "agent_end",
  "agent_pause",
  "agent_settled",
  "auto_compaction_start",
  "auto_compaction_end",
  "compaction_start",
  "compaction_end",
]);

const IDLE_RESET_EVENT_TYPES = new Set([
  "agent_end",
  "agent_settled",
  "auto_compaction_end",
  "compaction_end",
]);

const MAX_SUBAGENT_HISTORY = 128;

const HANDOFF_ALLOWED_COMMAND_TYPES: Record<string, true> = {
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
const CLOSING_REJECTED_COMMAND_TYPES: Record<string, true> = {
  bash: true,
  compact: true,
  follow_up: true,
  fork: true,
  handoff: true,
  prompt: true,
  steer: true,
};

const UPDATE_TURN_COMMAND_TYPES: Record<string, true> = {
  bash: true,
  compact: true,
  execute_slash_command: true,
  follow_up: true,
  goal: true,
  handoff: true,
  navigate_tree: true,
  prompt: true,
  steer: true,
};

function assertUpdateTurnAdmission(sessionId: string): void {
  const maintenance = getUpdateTurnAdmissionBlock(sessionId);
  if (maintenance) throw new UpdateTurnAdmissionError(maintenance);
}

// 모델·thinking 상태를 바꾸는 명령. Main 프리셋 transaction은 모델·계정·thinking을 한 동작으로 수행하므로,
// 그 사이에 끼어든 다른 mutation은 복원이 그 성공을 덮지 않도록 이 세션 안에서만 거절한다.
// 조회·중단·steer·follow_up·확장 응답은 그대로 통과한다.
const MODEL_MUTATION_COMMAND_TYPES: Record<string, true> = {
  set_model: true,
  set_role_model: true,
  set_thinking_level: true,
  set_thinking_ceiling: true,
  set_fast_mode: true,
};

type ForkBranchEntry = {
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

export interface RpcSessionStartOptions {
  /** A late reply must never mint a replacement transcript at a stale path. */
  requireExistingSession?: true;
  toolNames?: string[];
  /** Hard builtin-only admission policy, unlike the UI's toolNames preset. Re-pass on cold resume. */
  restrictTools?: string[];
  initialModel?: { provider: string; modelId: string };
  thinkingLevel?: ConfiguredThinkingLevel;
  /**
   * 저장 OAuth 계정을 stable storage position으로 지정한다. 세션이 등록·기동되기 전에
   * pin이 걸리므로 첫 명령이 provider에 닿을 때부터 그 계정이 쓰인다.
   */
  accountOauthPosition?: number;
}

type ProviderOAuthAccount = SessionOAuthAccountList["accounts"][number];

/** 이 세션에서 `provider`의 저장 OAuth 계정 목록. 화면이 읽는 것과 같은 목록이다. */
async function readProviderAccounts(
  session: AgentSessionLike,
  provider: string,
): Promise<{ ok: true; accounts: ProviderOAuthAccount[] } | { ok: false; reason: string }> {
  const authStorage = session.modelRegistry.authStorage;
  if (!authStorage?.oauth) {
    return { ok: false, reason: "이 세션은 OAuth 계정 목록을 읽을 수 없습니다." };
  }
  try {
    await authStorage.reload?.();
    return { ok: true, accounts: authStorage.oauth.accounts(provider, session.sessionId) };
  } catch (error) {
    return {
      ok: false,
      reason: `계정 목록을 읽지 못했습니다: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * 계정 자리를 바꾸기 전에 되돌릴 상태를 잡는다. 이전 모델의 provider와 바꿀 provider가 다를
 * 수 있으므로 **바꿀 provider**의 선호를 따로 잡는다 — provider가 다르면 이전 provider의
 * 선호는 손대지 않은 채 남으므로 되돌릴 것도 없다.
 */
export interface ProviderAccountSnapshot {
  provider: string;
  credentialId: number | undefined;
}

/** 스냅샷 조회 결과. 조회 실패를 "되돌릴 것 없음"으로 뭉개지 않는다. */
type ProviderAccountSnapshotResult =
  | { ok: true; snapshot: ProviderAccountSnapshot }
  | { ok: false; reason: string };

export async function snapshotProviderAccount(
  session: AgentSessionLike,
  provider: string,
): Promise<ProviderAccountSnapshotResult> {
  const listing = await readProviderAccounts(session, provider);
  if (!listing.ok) return { ok: false, reason: listing.reason };
  return { ok: true, snapshot: { provider, credentialId: listing.accounts.find((account) => account.active)?.credentialId } };
}

/** 스냅샷 상태로 되돌린다. 이전 선호가 없었으면 pin을 풀어 다음 요청이 다시 고르게 한다. */
export async function restoreProviderAccount(
  session: AgentSessionLike,
  snapshot: ProviderAccountSnapshot | undefined,
): Promise<boolean> {
  if (!snapshot) return false;
  const authStorage = session.modelRegistry.authStorage;
  if (!authStorage) return false;
  try {
    if (snapshot.credentialId !== undefined) {
      return authStorage.sessions?.pin(snapshot.provider, session.sessionId, snapshot.credentialId) ?? false;
    }
    return authStorage.sessions?.release(snapshot.provider, session.sessionId) ?? false;
  } catch {
    return false;
  }
}

/**
 * 자리 번호로 지정한 저장 OAuth 계정을 세션의 선호 계정으로 설정하고, 그 자리가 실제로
 * 설정됐는지 같은 목록을 다시 읽어 확인한다. 자리 이름은 roster의 `oauth-position`이고 pin은
 * durable credential id를 받으므로 화면이 읽는 것과 같은 목록에서 자리를 해석한다. 그 자리가
 * 없거나 설정되지 않으면 실패로 끝내고 다른 계정으로 대체하지 않는다.
 *
 * 이 확인이 보증하는 것은 **세션에 설정된 선호**뿐이다. 코어의 정상 재시도·사용량 한도
 * 폴백은 선호를 쓸 수 없을 때 다른 계정으로 넘어갈 수 있고, 그 정책은 여기서 바꾸지 않는다.
 */
export async function pinProviderAccount(
  session: AgentSessionLike,
  provider: string,
  oauthPosition: number,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!Number.isSafeInteger(oauthPosition) || oauthPosition < 0) {
    return { ok: false, reason: `OAuth 저장 위치 ${String(oauthPosition)}가 올바르지 않습니다.` };
  }
  if (!session.modelRegistry.authStorage?.sessions) {
    return { ok: false, reason: "이 세션은 OAuth 계정 pin을 지원하지 않습니다." };
  }
  const listing = await readProviderAccounts(session, provider);
  if (!listing.ok) return { ok: false, reason: listing.reason };
  if (listing.accounts.length === 0) return { ok: false, reason: "저장된 OAuth 계정이 없습니다." };
  const account = listing.accounts.find(
    (candidate, index) => (Number.isInteger(candidate.position) ? candidate.position : index) === oauthPosition,
  );
  if (!account) {
    return { ok: false, reason: `${provider} OAuth 저장 위치 ${oauthPosition}의 계정이 없습니다.` };
  }
  let pinned = false;
  try {
    pinned = session.modelRegistry.authStorage.sessions.pin(provider, session.sessionId, account.credentialId);
  } catch {
    pinned = false;
  }
  if (!pinned) {
    return {
      ok: false,
      reason: `${provider} OAuth 저장 위치 ${oauthPosition} 계정을 이 세션의 선호 계정으로 설정하지 못했습니다.`,
    };
  }
  const applied = await readProviderAccounts(session, provider);
  const appliedAccount = applied.ok
    ? applied.accounts.find(
        (candidate, index) => (Number.isInteger(candidate.position) ? candidate.position : index) === oauthPosition,
      )
    : undefined;
  if (appliedAccount?.active !== true) {
    return {
      ok: false,
      reason: `${provider} OAuth 저장 위치 ${oauthPosition}이 이 세션의 선호 계정으로 설정되지 않았습니다.`,
    };
  }
  return { ok: true };
}

/**
 * 프리셋 transaction이 실패했을 때 세 단계를 스냅샷으로 되돌린다. 각 복원의 **실제 결과**를
 * 그대로 돌려주므로 호출자는 되돌아간 것과 안 된 것을 구분해 보고할 수 있다.
 *
 * configured thinking은 모델 복원이 다시 clamp할 수 있으므로 모델 뒤에 되돌리고 값을 확인한다.
 */
async function rollbackModelTransaction(
  session: AgentSessionLike,
  snapshot: {
    previousModel: AgentSessionLike["model"];
    previousRole: string | undefined;
    previousThinking: string | undefined;
    account: ProviderAccountSnapshot | undefined;
  },
): Promise<{ model: boolean; account: boolean; thinking: boolean }> {
  const model = await restoreModel(session, snapshot.previousModel, snapshot.previousRole);
  const account = snapshot.account === undefined
    ? true
    : await restoreProviderAccount(session, snapshot.account);
  let thinking = true;
  if (snapshot.previousThinking !== undefined && session.configuredThinkingLevel() !== snapshot.previousThinking) {
    try {
      session.setThinkingLevel(snapshot.previousThinking);
    } catch {
      // 아래에서 실제 값으로 판정한다.
    }
    thinking = session.configuredThinkingLevel() === snapshot.previousThinking;
  }
  return { model, account, thinking };
}

/** 복원 결과를 그대로 말로 옮긴다. 실패한 항목이 있으면 성공을 주장하지 않는다. */
function describeRollback(result: { model: boolean; account: boolean; thinking: boolean }): string {
  const failed: string[] = [];
  if (!result.model) failed.push("모델");
  if (!result.account) failed.push("계정 선호");
  if (!result.thinking) failed.push("thinking 강도");
  return failed.length === 0
    ? "모델·계정·강도를 되돌렸습니다."
    : `${failed.join("·")} 복원에 실패했습니다 — 이전 상태로 돌아가지 않았습니다.`;
}

/** 이 세션에 기록된 마지막 model_change의 role. 되돌릴 때 그 role 기록도 함께 되돌린다. */
function lastModelChangeRole(session: AgentSessionLike): string | undefined {
  try {
    const branch: unknown = session.sessionManager.getBranch();
    if (!Array.isArray(branch)) return undefined;
    for (let index = branch.length - 1; index >= 0; index -= 1) {
      const entry = branch[index] as { type?: unknown; role?: unknown } | undefined;
      if (entry?.type === "model_change") return typeof entry.role === "string" ? entry.role : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** 방금 바꾼 모델을 스냅샷으로 되돌린다. 아직 그대로면 복원할 것이 없다. */
async function restoreModel(
  session: AgentSessionLike,
  previousModel: AgentSessionLike["model"],
  previousRole: string | undefined,
): Promise<boolean> {
  if (!previousModel) return false;
  const current = session.model;
  if (current?.provider === previousModel.provider && current?.id === previousModel.id) return true;
  try {
    await session.setModel(previousModel, previousRole);
    return true;
  } catch {
    return false;
  }
}

const CODING_TOOL_NAMES: Record<string, true> = Object.fromEntries(
  PRESET_FULL.map((name) => [name, true]),
);

const CUSTOM_UI_KEYBINDINGS = KeybindingsManager.inMemory();

const TOOL_SELECTION_ENTRY_TYPE = "cuelo-tool-selection";

type RestoredRpcTools = (() => void) & { allOff: boolean; reapplyAfterStartup?: () => Promise<void> };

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
    for (const name of session.getEnabledToolNames()) {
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

function withExtensionTools(session: AgentSessionLike, toolNames: string[]): string[] {
  if (toolNames.length === 0) return [];

  const extensionToolNames = session
    .getAllToolNames()
    .filter((name) => CODING_TOOL_NAMES[name] !== true);

  return [...new Set([...toolNames, ...extensionToolNames])];
}

/** Tool descriptors for the browser's tool picker. */
function listTools(session: AgentSessionLike): ToolInfo[] {
  return session.getAllToolNames().map((name) => ({
    name,
    description: session.getToolByName(name)?.description ?? "",
  }));
}

type AvailableCommandsSession = Parameters<typeof buildAvailableSlashCommands>[0];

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
 * Browser-native builtins with no shared SDK handler; advertised with their
 * canonical registry metadata. `/goal` is a mode command omp implements as a
 * TUI-only handler, so it never reaches ACP discovery; CUELO drives the same
 * GoalRuntime itself (lib/goal-mode.ts) and advertises it here.
 */
export const BROWSER_NATIVE_SLASH_COMMANDS = ["fork", "goal"] as const;

/**
 * Browser-native commands take precedence over same-named SDK commands. Shared text/ACP builtins
 * and every discovered extension/custom/MCP/file/skill command otherwise come from SDK discovery.
 * Browser-native /fork is added explicitly because it has no shared SDK handler yet. /handoff
 * gained one in omp 18, so it now arrives through discovery like every other shared builtin.
 * /goal is listed here for its own reason: omp implements it as a TUI-only mode handler, so ACP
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

  const discovered = await buildAvailableSlashCommands(session as unknown as AvailableCommandsSession);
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

/**
 * 세션이 소유한 async job manager의 drain용 좁은 모양. 코어 `AgentSession.asyncJobManager`다.
 * 코어(18.9.0 이후 upstream)는 top-level 세션마다 자기 manager를 만들고 child에는 부모의 manager를
 * 그대로 넘기므로, manager 전체가 곧 이 세션 트리다.
 */
interface DrainableJobManager {
  cancelAll(filter?: undefined, reason?: unknown): void;
  waitForAll(): Promise<void>;
}

const DRAIN_SETTLE_POLL_MS = 100;

function drainJobManagerOf(inner: object): DrainableJobManager | undefined {
  const manager = "asyncJobManager" in inner ? inner.asyncJobManager : undefined;
  if (!manager || typeof manager !== "object" || !("cancelAll" in manager) || !("waitForAll" in manager)) return undefined;
  if (typeof manager.cancelAll !== "function" || typeof manager.waitForAll !== "function") return undefined;
  // 두 메서드를 위에서 확인했다. AgentSessionLike는 이 코어 멤버를 계약에 두지 않는다.
  const checked = manager as DrainableJobManager;
  return checked;
}

/** 안전 idle 판정에 쓰는 async job manager의 좁은 모양(같은 코어 `asyncJobManager`). */
interface BackgroundJobManager {
  getRunningJobs(): unknown[];
  hasPendingDeliveries(): boolean;
  waitForAll(): Promise<void>;
}

function backgroundJobManagerOf(inner: object): BackgroundJobManager | undefined {
  const manager = "asyncJobManager" in inner ? inner.asyncJobManager : undefined;
  if (!manager || typeof manager !== "object") return undefined;
  if (!("getRunningJobs" in manager) || typeof manager.getRunningJobs !== "function") return undefined;
  if (!("hasPendingDeliveries" in manager) || typeof manager.hasPendingDeliveries !== "function") return undefined;
  if (!("waitForAll" in manager) || typeof manager.waitForAll !== "function") return undefined;
  // 세 메서드를 위에서 확인했다. AgentSessionLike는 이 코어 멤버를 계약에 두지 않는다.
  return manager as BackgroundJobManager;
}

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

/** `work`가 `deadline` 전에 끝나면 true. 늦으면 기다리지 않고 false다. */
async function settlesBefore(work: Promise<unknown>, deadline: number): Promise<boolean> {
  const { promise: expired, resolve } = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
  try {
    return await Promise.race([work.then(() => true), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** One string per loaded Plugin Lab set: ids, entry paths, and the newest file time of each plugin. */
function labSignatureOf(entries: readonly LabExtensionEntry[]): string {
  return entries.map((entry) => entry.signature).join("|");
}

// ============================================================================
// AgentSessionWrapper
// Wraps AgentSession with the same interface the rest of the app expects
// ============================================================================

export class AgentSessionWrapper {
  private listeners: EventListener[] = [];
  private pendingUiResponses = new Map<string, PendingUiResponse>();
  private keepAliveListeners = new Set<EventListener>();
  private pendingUiRequests = new Map<string, AgentEvent>();
  private activeCustomUis = new Map<string, ActiveCustomUi>();
  private extensionStatuses = new Map<string, string>();
  private extensionWidgets = new Map<string, ExtensionWidgetItem>();
  private promptRunning = false;
  /**
   * 수락했지만 아직 SDK `input` hook을 기다리는 genuine 프롬프트 수. 그 사이에도 세션은 실행
   * 중이어야 idle 전용 삭제·idle 종료가 받은 입력을 버리지 않는다(#42). 겹칠 수 있어 개수로 센다.
   */
  private pendingInputAdmissions = 0;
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
  private _alive = true;
  // 삭제 경로가 건 닫힘 예약. 세션 파일을 건드리기 전에 세워지고, 이후
  // 도착한 새 작업 명령은 거부된다.
  private closing = false;
  /**
   * 이 세션이 시작할 때 프로젝트 자체 코드(`.omp/extensions`·tools·MCP)를 실었는지.
   * 신뢰 저장소는 시작 때 한 번만 읽히므로, 저장된 승인과 실제 실행 상태를 가르는 값이다.
   */
  projectCodeLoaded = false;
  /** True when this session uses the runtime's shared Settings instance (cwd equals the server's cwd). */
  sharesRuntimeSettings = false;
  /** Plugin Lab extension set this session loaded (`labSignatureOf`); `reload` restarts the session when it changed. */
  labSignature = "";
  /** The wrapper that took over this one's event listeners on a Plugin Lab restart. */
  private handedOverTo: AgentSessionWrapper | null = null;
  private backgroundSettleWatch: Promise<void> | null = null;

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
      notifyRunningChange();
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
          }
          return operation;
        } catch (error) {
          if (error instanceof UpdateTurnAdmissionError) {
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

  isRunning(): boolean {
    return this._alive && (
      this.promptRunning
      || this.pendingInputAdmissions > 0
      || this.handoffRunning
      || this.inner.isStreaming
      || this.inner.isRunActive
      || this.inner.isCompacting
      || this.inner.isBashRunning
      || this.subagents.getSubagents().length > 0
    );
  }

  /**
   * 지금 종료해도 잃을 작업이 없는지. `isRunning()`에 더해, 턴이 끝난 뒤에도 남는
   * background job·배달 대기 결과, 응답을 기다리는 확장 UI, 다음 연속 턴을 걸어 둔
   * active goal, 이미 걸린 닫힘 예약을 모두 진행 중인 작업으로 본다.
   */
  isSafelyIdle(): boolean {
    if (!this._alive || this.closing || this.isRunning() || this.pendingUiResponses.size > 0) return false;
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
   * 실행 중 job이 모두 끝나면 실행 상태 알림을 한 번 다시 보낸다. 배달이 억제된 job은
   * 끝나도 턴을 깨우지 않아 다른 전이 이벤트가 없으므로, 보류된 신뢰 변경이 그 끝을
   * 놓치지 않게 한다. 타이머 없이 job promise에만 걸며 한 번에 하나만 둔다.
   */
  watchBackgroundWork(): void {
    if (this.backgroundSettleWatch || !this._alive) return;
    const manager = backgroundJobManagerOf(this.inner);
    if (!manager || manager.getRunningJobs().length === 0) return;
    this.backgroundSettleWatch = manager.waitForAll()
      .catch(() => {})
      .finally(() => {
        this.backgroundSettleWatch = null;
        if (this._alive) notifyRunningChange();
      });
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
    return type === "prompt"
      || type === "steer"
      || type === "follow_up"
      || type === "handoff"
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
        isBusy: () => this.promptRunning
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
      const error = new UpdateTurnAdmissionError(maintenance);
      this.emit({ type: "prompt_error", errorMessage: error.message });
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
    for (const l of this.listeners) l(event);
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.keepAliveListeners.size > 0 || this.isRunning() || this.pendingUiResponses.size > 0) {
        this.resetIdleTimer();
        return;
      }
      void this.shutdown("idle").catch((error) => {
        console.error("[pi-web] failed to shut down idle session:", error instanceof Error ? error.message : error);
      });
    }, 10 * 60 * 1000);
  }

  private persistBashOnlySession(): void {
    const manager = this.inner.sessionManager;
    const sessionFile = manager.getSessionFile();
    if (!sessionFile || existsSync(sessionFile)) return;

    const header = manager.getHeader();
    if (!header) return;

    const content = [header, ...manager.getEntries()]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n";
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
    if (!sessionFile || !existsSync(sessionFile)) {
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
    this.resetIdleTimer();
    const type = command.type as string;
    if (this.shouldWaitForExtensions(type)) await this.waitForExtensionsBound();
    if (UPDATE_TURN_COMMAND_TYPES[type] === true) assertUpdateTurnAdmission(this.sessionId);
    if (this.restrictTools !== undefined &&
      (type === "execute_slash_command" || (type === "bash" && !this.restrictTools.includes("bash")))) {
      throw new Error("Command is unavailable in this restricted session");
    }
    // 확장 바인딩을 기다리는 동안 삭제가 예약될 수 있으므로 그 await 뒤에서 판정한다.
    // 여기를 통과한 prompt는 동기적으로 실행 중이 된다(genuine 입력은 input hook 동안
    // pendingInputAdmissions로, 그 뒤 promptRunning으로). 반대로 예약이 먼저 잡혔다면
    // 이 명령이 작업을 시작하는 일은 없다.
    if (this.closing && CLOSING_REJECTED_COMMAND_TYPES[type] === true) {
      throw new Error("Session is closing");
    }
    if (this.handoffRunning && HANDOFF_ALLOWED_COMMAND_TYPES[type] !== true) {
      throw new Error("Cannot modify the session while a handoff is in progress");
    }
    // 프리셋 transaction은 모델·계정·thinking을 한 동작으로 바꾼다. 그 사이(또는 그 앞)에
    // 다른 model/thinking 변경이 끼어들면 복원이 그 성공을 덮을 수 있으므로, 프리셋이 낀
    // 겹침만 이 세션 안에서 거절한다. 평범한 모델 변경끼리는 기존처럼 겹쳐도 된다.
    const presetRequest = type === "set_model"
      && (command.thinkingLevel !== undefined || command.oauthPosition !== undefined);
    if (MODEL_MUTATION_COMMAND_TYPES[type] === true && (this.presetMutation || (presetRequest && this.modelMutations > 0))) {
      throw new Error("Cannot change the model while another model change is in progress");
    }
    // 프리셋 transaction 동안의 프롬프트만 막는다. continuation 같은 내부 프롬프트와
    // steer·follow_up·abort는 진행 중인 턴의 semantics를 그대로 유지한다.
    if (type === "prompt" && !internalPrompt && this.presetMutation) {
      throw new Error("Cannot send a prompt while a Main preset is being applied");
    }

    if (type === "prompt" || type === "steer" || type === "follow_up") {
      this.syncPlanModeFromSession();
    }

    if (type === "prompt" || type === "steer" || type === "follow_up") {
      const imageError = validateAgentImages(command.images);
      if (imageError) throw new Error(imageError);
    }

    switch (type) {
      case "prompt": {
        if (this.inner.isBashRunning) {
          throw new Error("Cannot send a prompt while a shell command is running");
        }
        // A turn the operator asked for means the next continuation is wanted,
        // and supersedes one already scheduled.
        this.goalMode.onUserPrompt();
        // Fire and forget — events come via subscribe
        let promptMessage = command.message as string;
        let promptImages = command.images as OmpImageContent[] | undefined;
        const streamingBehavior = command.streamingBehavior as "steer" | "followUp" | undefined;
        // genuine 사용자 요청일 때만 SDK `input` 이벤트(요청 단위 guard 리셋)를 발화한다.
        // 내부 지시문과 실행 중 턴에 큐잉되는 steer/follow_up 입력은 새 요청이 아니다.
        const genuine = isGenuineUserRequest(internalPrompt, streamingBehavior);
        // hook을 기다리는 동안에도 실행 중으로 센다. 해제는 모델 턴 없이 끝나는 분기이거나
        // promptRunning을 세우는 같은 동기 구간이라 그 사이에 idle로 보이는 틈이 없다.
        if (genuine) {
          this.pendingInputAdmissions += 1;
          notifyRunningChange();
        }
        let promptRun: Promise<unknown>;
        try {
          if (genuine) {
            // 요청 경계를 세우기 전에 SDK의 `input` 이벤트를 실제로 전달한다. 요청 단위
            // 상태(예: command-guard의 task budget)를 이 요청에서 리셋하는 유일한 지원
            // 경로이고, 대화형 호스트와 같은 계약(변환/handled)을 그대로 따른다.
            const applied = await this.emitGenuineUserInput(promptMessage, promptImages);
            if (applied === null) return null;
            promptMessage = applied.text;
            promptImages = applied.images;
            if (!promptMessage && !promptImages?.length) return null;
            // 강제 삭제·종료는 실행 중인 세션도 기다리지 않으므로, hook 사이에 닫힘이
            // 잡혔거나 세션이 끝났으면 늦은 모델 턴을 열지 않는다.
            if (this.closing || !this._alive) throw new Error("Session is closing");
            assertUpdateTurnAdmission(this.sessionId);
          }
          const skill = resolveRpcSkillInvocation(this.inner, promptMessage);
          promptRun = skill
            ? this.inner.buildUserSkillPrompt(skill.skill, skill).then((built) => {
                assertUpdateTurnAdmission(this.sessionId);
                return this.inner.promptCustomMessage({
                  customType: SKILL_PROMPT_MESSAGE_TYPE,
                  content: promptImages?.length
                    ? [{ type: "text" as const, text: built.message }, ...promptImages]
                    : built.message,
                  display: true,
                  details: built.details,
                  attribution: "user",
                }, { ...(streamingBehavior ? { streamingBehavior } : {}), queueChipText: promptMessage });
              })
            : this.inner.prompt(promptMessage, {
                ...(promptImages?.length ? { images: promptImages } : {}),
                ...(streamingBehavior ? { streamingBehavior } : {}),
                userInitiated: true,
              });
          this.promptRunning = true;
        } finally {
          if (genuine) {
            this.pendingInputAdmissions -= 1;
            if (!this.promptRunning) notifyRunningChange();
          }
        }
        notifyRunningChange();
        promptRun.then(() => {
          this.promptRunning = false;
          this.resetIdleTimer();
          if (!streamingBehavior) this.emit({ type: "prompt_done" });
          notifyRunningChange();
        }).catch((error) => {
          this.promptRunning = false;
          this.resetIdleTimer();
          invalidateSessionListCache();
          this.emit({
            type: "prompt_error",
            errorMessage: error instanceof Error ? error.message : String(error),
          });
          if (!streamingBehavior) this.emit({ type: "prompt_done" });
          notifyRunningChange();
        });
        return null;
      }

      case "abort":
        this.goalMode.onAbort();
        await this.withFinalRunningNotification(() => this.inner.abort());
        return null;

      case "get_state": {
        const model = this.inner.model;
        const contextUsage = this.inner.getContextUsage();
        return {
          sessionId: this.inner.sessionId,
          sessionFile: this.inner.sessionFile ?? "",
          isStreaming: this.inner.isStreaming,
          isPromptRunning: this.promptRunning,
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
          contextUsage: contextUsage
            ? { percent: contextUsage.percent, contextWindow: contextUsage.contextWindow, tokens: contextUsage.tokens }
            : null,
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
          // 접은 공급자(B.AI)로는 새로 전환하지 않는다. 이미 그 모델로 열린 세션의 기록은 그대로다.
          if (isRetiredProvider(provider)) throw new Error(`${provider} is no longer offered`);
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
          // 호출자가 쓴 철자가 아니라 레지스트리가 돌려준 공급자로도 한 번 더 막는다.
          if (isRetiredProvider(model.provider)) throw new Error(`${model.provider} is no longer offered`);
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
          // 역할 고정은 그대로 두고, 접은 공급자 모델로 세션이 넘어가는 것만 막는다.
          if (isRetiredProvider(model.provider)) throw new Error(`${model.provider} is no longer offered`);
          await this.inner.setModel(model, role);
          invalidateModelsCache();
          invalidateSessionListCache();
          return { id: model.id, provider: model.provider, role };
        } finally {
          this.modelMutations -= 1;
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
          await newManager.newSession({ parentSession: currentSessionFile });
          await newManager.ensureOnDisk();
          newSessionFile = newManager.getSessionFile() as string;
        } else {
          // Fork after some history: copy path up to (but not including) the fork point
          const sourceManager = await SessionManager.open(currentSessionFile, sessionDir);
          const forkedPath = sourceManager.createBranchedSession(entry.parentId);
          if (!forkedPath) throw new Error("Failed to create forked session");
          newSessionFile = forkedPath;
        }

        const newSessionId = (await SessionManager.open(newSessionFile, sessionDir)).getSessionId();
        cacheSessionPath(newSessionId, newSessionFile);
        invalidateSessionListCache();
        await this.shutdownAfterCommittedFork(newSessionId);
        return { cancelled: false, newSessionId };
      }

      case "handoff": {
        // Keep the web RPC exclusive while the SDK commits its in-place handoff.
        if (this.handoffRunning || this.promptRunning || this.inner.isStreaming || this.inner.isCompacting || this.inner.isBashRunning) {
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

      case "steer": {
        const steerImages = command.images as Array<{ type: "image"; data: string; mimeType: string }> | undefined;
        recordSteeringReceived(this.sessionId, "steer", command.message);
        await this.inner.steer(command.message as string, steerImages?.length ? steerImages : undefined);
        return null;
      }

      case "follow_up": {
        const followImages = command.images as Array<{ type: "image"; data: string; mimeType: string }> | undefined;
        await this.inner.followUp(command.message as string, followImages?.length ? followImages : undefined);
        return null;
      }

      case "get_tools": {
        const active = new Set<string>(this.inner.getActiveToolNames());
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
        if (this.promptRunning || this.inner.isStreaming || this.inner.isCompacting || this.inner.isBashRunning) {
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
      void this.inner.dispose?.();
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

  /**
   * 업데이트 drain 전용. 턴 `abort`만으로는 이 세션이 띄운 background task child와 bash가
   * 계속 돈다(2026-09-28 사무실 배포: drain 뒤에도 child가 bash를 새로 띄웠고 cutover가 설치
   * 폴더 잠금으로 실패했다). async job(task child·bash·eval)을 모두 취소하고, job이 아닌 child
   * 턴(IRC wake)은 child 세션을 직접 abort한다. 취소된 job은 결과를 배달하지 않으므로 이
   * 세션의 턴을 다시 깨우지 않는다. 시간 안에 job과 child가 모두 끝났으면 true.
   */
  async stopBackgroundWorkForDrain(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    const manager = drainJobManagerOf(this.inner);
    // 재시작 drain은 kill이 아니다. 코어는 이 이유로 끊긴 task child를 tombstone 없이 park하므로
    // 새 서버에서 `write agent://<id>`로 되살릴 수 있다(lib/subagent-revive.ts). 이유 없이 취소하면
    // "signal"로 분류돼 영구 종료 표시가 남는다.
    manager?.cancelAll(undefined, ASYNC_JOB_MANAGER_SHUTDOWN_REASON);
    for (const child of this.subagents.getSubagents()) {
      void AgentRegistry.global().get(child.id)?.session?.abort().catch(() => {});
    }
    const jobsSettled = manager ? await settlesBefore(manager.waitForAll(), deadline) : true;
    while (this.subagents.getSubagents().length > 0 && Date.now() < deadline) {
      await delay(DRAIN_SETTLE_POLL_MS);
    }
    return jobsSettled && this.subagents.getSubagents().length === 0;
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
    this.pendingUiRequests.set(id, event);
    this.emit(event);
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
    const receipt = Promise.withResolvers<void>();
    let admitted = false;
    void this.inner.prompt(text, {
      images: images.length ? images : undefined, streamingBehavior: "aside", userInitiated: true,
      expandPromptTemplates: false, runCommands: false, throwOnDrop: true,
      onPromptAdmitted: () => { admitted = true; receipt.resolve(); },
    }).then(() => receipt.resolve(), error => {
      if (!admitted) receipt.reject(error);
      else this.emit({ type: "prompt_error", errorMessage: error instanceof Error ? error.message : String(error) });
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
          if (error instanceof UnsupportedBooldeckError) throw error;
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
        { method: "select", title, options, ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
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

// ============================================================================
// Session registry
// ============================================================================

declare global {
  var __ompSessions: Map<string, AgentSessionWrapper> | undefined;
  var __ompStartLocks: Map<string, Promise<{ session: AgentSessionWrapper; realSessionId: string }>> | undefined;
  var __ompStartingSessionCwds: Map<string, number> | undefined;
  // 삭제가 진행 중인 세션 id. 프로세스 메모리에만 존재하고 삭제가 끝나거나
  // 실패하면 즉시 비워진다(영속 tombstone이 아니다).
  var __ompClosingSessionIds: Set<string> | undefined;
  // 새 세션 생성 요청의 멱등 키(createRequestId) → 그 요청이 시작한 세션.
  var __ompNewSessionRequests: Map<string, NewSessionRequestEntry> | undefined;
  // 삭제 중인 worktree의 canonical 경로. 그 아래 cwd로는 새 세션을 띄우지 않는다.
  var __ompRemovingWorktrees: Set<string> | undefined;
  // Plugin Lab restart: session id → stopped wrapper whose open event streams the next start adopts.
  var __cueloLabListenerHandovers: Map<string, ListenerHandover> | undefined;
}

type ListenerHandover = { from: AgentSessionWrapper; keepAlive: ReadonlySet<EventListener> };

function getListenerHandovers(): Map<string, ListenerHandover> {
  if (!globalThis.__cueloLabListenerHandovers) globalThis.__cueloLabListenerHandovers = new Map();
  return globalThis.__cueloLabListenerHandovers;
}

function getRegistry(): Map<string, AgentSessionWrapper> {
  if (!globalThis.__ompSessions) {
    globalThis.__ompSessions = new Map();
    const cleanup = () => globalThis.__ompSessions?.forEach((s) => s.destroy("process-exit"));
    process.once("exit", cleanup);
    process.once("SIGINT", cleanup);
    process.once("SIGTERM", cleanup);
  }
  return globalThis.__ompSessions;
}

function getLocks(): Map<string, Promise<{ session: AgentSessionWrapper; realSessionId: string }>> {
  if (!globalThis.__ompStartLocks) globalThis.__ompStartLocks = new Map();
  return globalThis.__ompStartLocks;
}

function getClosingSessionIds(): Set<string> {
  if (!globalThis.__ompClosingSessionIds) globalThis.__ompClosingSessionIds = new Set();
  return globalThis.__ompClosingSessionIds;
}

/**
 * 보호된 세션 삭제의 시작점. 살아 있는 래퍼에는 닫힘을 예약해 새 명령을 막고,
 * 동시에 같은 id의 재기동(startRpcSession)도 막는다. 삭제 중에 이미 시작 중이던
 * 기동은 등록 직전에 다시 검사되어 취소되므로, 삭제된 파일 위에 세션이 남지 않는다.
 *
 * 예약은 한 번에 한 주인만 가진다. 이미 다른 삭제가 이 id를 잡고 있으면
 * reserved:false다. 그러지 않으면 먼저 끝난 쪽의 release가 아직 파일을 지우는
 * 중인 다른 삭제의 보호를 걷어내 버린다.
 * `onlyWhenIdle`이면 실행 중인 세션도 예약하지 않고 reserved:false를 돌려준다.
 * release는 성공·실패 어느 쪽이든 삭제가 끝난 뒤 반드시 호출하며, 자기 예약만
 * 푼다(중복 호출은 무시).
 */
export function beginGuardedSessionDeletion(
  sessionId: string,
  { onlyWhenIdle = false }: { onlyWhenIdle?: boolean } = {},
): { reserved: boolean; release: () => void } {
  const closing = getClosingSessionIds();
  if (closing.has(sessionId)) return { reserved: false, release: () => {} };

  const session = getRegistry().get(sessionId);
  const running = session
    ? !session.beginClose({ onlyWhenIdle })
    : onlyWhenIdle && getRunningRpcSessionIds().includes(sessionId);
  if (running) return { reserved: false, release: () => {} };

  closing.add(sessionId);
  let released = false;
  return {
    reserved: true,
    release: () => {
      if (released) return;
      released = true;
      closing.delete(sessionId);
      session?.cancelClose();
    },
  };
}

function getStartingSessionCwds(): Map<string, number> {
  if (!globalThis.__ompStartingSessionCwds) globalThis.__ompStartingSessionCwds = new Map();
  return globalThis.__ompStartingSessionCwds;
}

function trackStartingSession(cwd: string): () => void {
  const startingCwds = getStartingSessionCwds();
  // 신뢰 저장소와 같은 키여야 신뢰 적용이 시작 중인 세션을 정확히 기다린다.
  const key = canonicalProjectKey(cwd);
  startingCwds.set(key, (startingCwds.get(key) ?? 0) + 1);
  return () => {
    const remaining = (startingCwds.get(key) ?? 1) - 1;
    if (remaining > 0) startingCwds.set(key, remaining);
    else startingCwds.delete(key);
  };
}

function getRemovingWorktrees(): Set<string> {
  if (!globalThis.__ompRemovingWorktrees) globalThis.__ompRemovingWorktrees = new Set();
  return globalThis.__ompRemovingWorktrees;
}

/**
 * worktree 삭제를 예약한다. 그 경로 아래에 아직 잃을 작업이 있는 세션(`isSafelyIdle()`이 아닌 세션:
 * 턴·Maker·background job·배달 대기·active goal)이나 시작 중인 세션이 있으면 예약하지 않고 그 목록을
 * 돌려준다. 예약이 걸린 동안 `startRpcSession()`은 그 아래 cwd로 세션을 띄우지 않는다. 확인과 예약이
 * 같은 동기 구간이라 세션 시작과 삭제가 겹쳐도 둘 중 하나만 진행된다.
 */
export function reserveWorktreeRemoval(worktreePath: string): { busy: string[]; release: () => void } {
  const key = canonicalProjectKey(worktreePath);
  const root = new Set([key]);
  const busy: string[] = [];
  for (const [sessionId, session] of getRegistry()) {
    if (session.isAlive() && !session.isSafelyIdle() && isPathWithinRoots(canonicalProjectKey(session.cwd), root)) {
      busy.push(session.sessionId || sessionId);
    }
  }
  for (const startingKey of getStartingSessionCwds().keys()) {
    if (isPathWithinRoots(startingKey, root)) busy.push(`starting:${startingKey}`);
  }
  if (busy.length > 0) return { busy, release: () => {} };
  const removing = getRemovingWorktrees();
  removing.add(key);
  let released = false;
  return {
    busy,
    release: () => {
      if (released) return;
      released = true;
      removing.delete(key);
    },
  };
}

export function getRpcSession(sessionId: string): AgentSessionWrapper | undefined {
  return getRegistry().get(sessionId);
}

function runtimeMessageText(entry: SessionMessageEntry): string {
  if (entry.message.role === "bashExecution") return "";
  const content = entry.message.content;
  const text = typeof content === "string"
    ? content
    : content
      .map((block) => block.type === "text" ? block.text : "")
      .filter(Boolean)
      .join(" ");
  return getDocumentPromptUserMessage(text);
}

function runtimeMessageActivityMs(entry: SessionMessageEntry): number | undefined {
  if (entry.message.role !== "user" && entry.message.role !== "assistant") return undefined;
  if (typeof entry.message.timestamp === "number") return entry.message.timestamp;
  const timestamp = new Date(entry.timestamp).getTime();
  return Number.isNaN(timestamp) ? undefined : timestamp;
}

/**
 * Return live sessions that should be visible in the session list. Pi delays
 * the first JSONL flush until an assistant message exists, so an accepted new
 * prompt must temporarily be described from its in-memory SessionManager.
 */
export function getRpcSessionInfos(): SessionInfo[] {
  const sessions: SessionInfo[] = [];
  for (const session of getRegistry().values()) {
    if (!session.isAlive()) continue;

    const manager = session.inner.sessionManager;
    const header = manager.getHeader();
    const entries = manager.getEntries() as unknown as Array<
      { type: string; timestamp: string } | SessionMessageEntry
    >;
    const messages = entries.filter((entry): entry is SessionMessageEntry => entry.type === "message");
    const firstUserMessage = messages.find((entry) => entry.message.role === "user");
    const sessionFile = manager.getSessionFile() ?? session.sessionFile;
    const persisted = Boolean(sessionFile && existsSync(sessionFile));

    // An ensure_session call creates an idle, empty runtime while the composer
    // loads commands. Do not leak it into history before a prompt is accepted.
    if (!persisted && (!session.isRunning() || !firstUserMessage)) continue;

    const created = header?.timestamp
      ?? entries[0]?.timestamp
      ?? new Date().toISOString();
    const headerTimestamp = new Date(created).getTime();
    let lastActivityMs = Number.isNaN(headerTimestamp) ? Date.now() : headerTimestamp;
    for (const message of messages) {
      const activityMs = runtimeMessageActivityMs(message);
      if (activityMs !== undefined) lastActivityMs = Math.max(lastActivityMs, activityMs);
    }

    sessions.push({
      path: sessionFile ?? "",
      id: header?.id ?? session.sessionId,
      cwd: header?.cwd ?? session.cwd,
      name: manager.getSessionName(),
      created,
      modified: new Date(lastActivityMs).toISOString(),
      messageCount: messages.length,
      firstMessage: firstUserMessage ? runtimeMessageText(firstUserMessage) || "(no messages)" : "(no messages)",
      transient: !persisted,
    });
  }
  return sessions;
}

/**
 * 프로젝트 신뢰 변경이 보는 세션 집합. 등록된 wrapper와, 신뢰를 읽은 뒤 아직 등록되지 않은
 * 시작 중 세션(같은 canonical key)을 그대로 넘긴다.
 */
export const projectTrustHost: ProjectTrustHost = {
  sessions: () => getRegistry().values(),
  isStarting: (key) => getStartingSessionCwds().has(key),
};

export function getRunningRpcSessionIds(): string[] {
  const ids = new Set<string>();
  for (const [sessionId, session] of getRegistry()) {
    if (session.isRunning()) ids.add(session.sessionId || sessionId);
  }
  return [...ids];
}

/** Read-only checkout use, including idle live conversations and actual worker/job directories. */
export function getLiveSessionWorktreeUses(): Array<{ id: string; cwd: string }> {
  const uses: Array<{ id: string; cwd: string }> = [];
  for (const [id, session] of getRegistry()) {
    if (!session.isAlive()) continue;
    uses.push({ id: session.sessionId || id, cwd: session.cwd });
    for (const raw of backgroundJobManagerOf(session.inner)?.getRunningJobs() ?? []) {
      const job = raw as { id?: string; process?: { cwd?: string }; cwd?: string; ownerId?: string };
      const owner = job.ownerId ? AgentRegistry.global().get(job.ownerId)?.session : undefined;
      uses.push({ id: job.id ?? id, cwd: job.process?.cwd ?? job.cwd ?? owner?.sessionManager.getCwd() ?? session.cwd });
    }
  }
  for (const agent of AgentRegistry.global().list()) {
    if (agent.kind !== "sub" || !AgentRegistry.global().isRunning(agent)) continue;
    const parent = agent.parentId ? AgentRegistry.global().get(agent.parentId)?.session : undefined;
    const cwd = agent.session?.sessionManager.getCwd() ?? parent?.sessionManager.getCwd();
    if (cwd) uses.push({ id: agent.id, cwd });
  }
  for (const cwd of getStartingSessionCwds().keys()) uses.push({ id: `starting:${cwd}`, cwd });
  return uses;
}

/** 사람 답(ask·승인 등 확장 UI)을 기다리며 멈춘 세션. 사이드바 「확인할 결과」와 업데이트 영수증이 쓴다. */
export function getWaitingRpcSessionIds(): string[] {
  const ids = new Set<string>();
  for (const [sessionId, session] of getRegistry()) {
    if (session.isWaitingForUser()) ids.add(session.sessionId || sessionId);
  }
  return [...ids];
}

/** 실행 중인 세션 목록을 업데이트·롤백 복구용 영수증에 기록한다. */
export function notifyRunningChange(): void {
  const restrictTools: Record<string, readonly string[]> = {};
  for (const sessionId of getRunningRpcSessionIds()) {
    const tools = getRpcSession(sessionId)?.restrictTools;
    if (tools !== undefined) restrictTools[sessionId] = tools;
  }
  recordRuntimeActivity(getRunningRpcSessionIds(), getWaitingRpcSessionIds(), restrictTools);
  // 보류된 신뢰 변경이 없으면 map 크기만 보고 돌아온다.
  reconcileProjectTrust(projectTrustHost);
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

/**
 * Get or create an AgentSession for the given session.
 * For new sessions (sessionFile === ""), omp generates its own id.
 * New sessions resolve enabledModels before construction so the initial model,
 * thinking pin, and SDK scopedModels share one settings snapshot.
 * Pass options.toolNames to pre-configure a new session's active tools (empty = all disabled).
 */
export async function startRpcSession(
  sessionId: string,
  sessionFile: string,
  cwd: string | undefined,
  options: RpcSessionStartOptions = {},
): Promise<{ session: AgentSessionWrapper; realSessionId: string }> {
  const { initialModel, thinkingLevel, accountOauthPosition } = options;
  const toolNames = sessionFile ? undefined : options.toolNames;
  const restrictTools = options.restrictTools === undefined ? undefined : [...new Set(options.restrictTools)];
  if (restrictTools?.some((name) => !(BUILTIN_TOOL_NAMES as readonly string[]).includes(name))) {
    throw new Error("restrictTools accepts builtin tool names only");
  }
  const registry = getRegistry();
  const locks = getLocks();

  // 삭제가 진행 중인 세션은 다시 띄우지 않는다. 곧 지워질 파일 위에 세션이
  // 생기면 그 세션에서 한 작업이 그대로 사라진다.
  if (getClosingSessionIds().has(sessionId)) {
    throw new Error("Session is closing");
  }

  const existing = registry.get(sessionId);
  if (existing?.isAlive()) {
    if (restrictTools !== undefined && (existing.restrictTools === undefined ||
      restrictTools.length !== existing.restrictTools.length ||
      restrictTools.some((name) => !existing.restrictTools!.includes(name)))) {
      throw new Error("Cannot change a live session's tool admission policy");
    }
    return { session: existing, realSessionId: sessionId };
  }

  const inflight = locks.get(sessionId);
  if (inflight) {
    const result = await inflight;
    if (restrictTools !== undefined && (result.session.restrictTools === undefined ||
      restrictTools.length !== result.session.restrictTools.length ||
      restrictTools.some((name) => !result.session.restrictTools!.includes(name)))) {
      throw new Error("Cannot change a live session's tool admission policy");
    }
    return result;
  }

  assertUpdateTurnAdmission(sessionId);
  const starting = (async () => {
    // Some extensions access the SDK's global theme even outside the terminal UI.
    initTheme({ watch: false });
    const agentDir = getAgentDir();
    const sessionManager = sessionFile
      ? await SessionManager.open(sessionFile, undefined, undefined, options.requireExistingSession ? { throwIfMissing: true } : undefined)
      : (() => {
        if (options.requireExistingSession) throw new Error("Original session is missing");
        if (!cwd) throw new Error("cwd is required for a new session");
        return SessionManager.create(cwd, undefined);
      })();
    if (options.requireExistingSession && sessionManager.getSessionId() !== sessionId) throw new Error("Original session changed");
    const releaseResumeWorktree = sessionFile
      ? await prepareResumedWorktree(sessionManager)
      : undefined;
    const sessionCwd = sessionManager.getCwd();
    const finishStartingSession = trackStartingSession(sessionCwd);

    try {
      if (isPathWithinRoots(canonicalProjectKey(sessionCwd), getRemovingWorktrees())) {
        throw new Error("Worktree is being removed");
      }
      const runtime = await getOmpRuntime();
      const settings = await getSettingsForCwd(sessionCwd);

      // Determine which tools to pass based on requested toolNames.
      let toolsOption: string[] | undefined;
      if (toolNames !== undefined) {
        // toolNames === [] -> "all off" (an empty allow-list disables every tool).
        // Otherwise DO NOT pass a builtin-only allow-list: passing CODING_TOOL_NAMES
        // set allowedToolNames to coding builtins only, which filtered every
        // extension/package-provided tool (e.g. subagents, web access) out of the
        // tool registry — so they were unavailable in CUELO sessions even though the
        // `omp` CLI keeps them. Leaving the allow-list unset lets the SDK register all
        // tools (and activate extension tools); we narrow the ACTIVE set below.
        toolsOption = toolNames.length === 0 ? [] : undefined;
      }
      if (restrictTools !== undefined) toolsOption = restrictTools;

      // Gate untrusted project code so opening a repository in a browser tab does
      // not run its `.omp/extensions`, `.omp/tools`, `.mcp.json` servers, or the
      // extension roots its settings files configure, nor let its settings switch
      // off user-level extensions (see lib/project-trust.ts). Only a gated
      // project pays for the extra discovery, which runs without those roots and
      // drops project-local entries, so user-level extensions keep working;
      // trusted and clean projects take omp's own load path.
      const untrusted = await untrustedProjectSessionOptions(sessionCwd, agentDir, settings, (gatedSettings) =>
        discoverCodeWithoutProjectSettingsExtensions(gatedSettings, sessionCwd),
      );
      // An untrusted project whose settings change `disabledExtensions` gets a private
      // copy without that change; revived children below must read the same copy.
      const sessionSettings = untrusted?.settings ?? settings;

      // Plugin Lab extensions are user-level code like `~/.omp/agent/extensions`: they load for
      // every project. A gated project's preloaded list wins over `additionalExtensionPaths`
      // inside omp, so they join that list there, with the same project-path filter.
      const labEntries = await labExtensionEntries(agentDir).catch((error: unknown) => {
        console.error("[plugin-lab] failed to list lab extensions:", error instanceof Error ? error.message : error);
        return [] as LabExtensionEntry[];
      });
      const labPaths = labEntries.map((entry) => entry.path);
      if (untrusted && labPaths.length > 0) {
        const kept = new Set(untrusted.preloadedExtensionPaths);
        untrusted.preloadedExtensionPaths = [
          ...untrusted.preloadedExtensionPaths,
          ...labPaths.filter((path) => !kept.has(path) && !isInsideProject(path, sessionCwd)),
        ];
      }

      // `SYSTEM.md` / `APPEND_SYSTEM.md` / `TITLE_SYSTEM.md`, resolved against this session's cwd the
      // way the CLI resolves them against its own (lib/session-system-prompt.ts).
      const systemPrompts = await resolveSessionSystemPrompts(sessionCwd);

      const { modelRegistry } = runtime;
      // Every configured role and the explicitly requested model execute through
      // this shared registry — child spawns resolve their model inside the core
      // against it — so repair any of them the process-wide startup discovery left
      // out before this session can resolve one. A registry that has them all pays
      // nothing; only a missing provider fetches, once per window.
      await recoverMissingModelRefs(modelRegistry, [
        ...readConfiguredModelRoleRefs(settings),
        ...(initialModel ? [initialModel] : []),
      ]);
      const scope = await resolveVisibleModels(modelRegistry, cfgEnabledModels.get(settings), settings);
      const defaultRole = readDefaultModelRole(settings);
      // 역할 selector의 effort(`default: anthropic/claude-opus-5:xhigh`)가 새 세션 초기
      // thinking level의 정본이다. 호출자가 모델이나 level을 직접 넘겼으면 그쪽이 이기고,
      // 대화가 이미 있는 세션은 transcript의 thinking_level_change를 따른다. 여기서 싣지
      // 않으면 세션은 설정 기본값(예: auto)으로 열려 역할 selector의 xhigh가 사라진다.
      const roleThinkingLevel = initialModel ? undefined : defaultRole?.thinkingLevel;
      const hasExistingMessages = sessionManager.buildSessionContext().messages.length > 0;
      const initial = selectNewSessionModel(scope, {
        hasExistingMessages,
        ...(initialModel ? { requestedModel: initialModel } : {}),
        ...(defaultRole ? { defaultModel: defaultRole } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(roleThinkingLevel ? { defaultThinkingLevel: roleThinkingLevel } : {}),
      });
      bindFinalizeChecksTrust(sessionManager, sessionCwd, agentDir, untrusted === undefined);
      // A browser-runtime tool context without a bound manager is not a plain CLI call.
      Reflect.set(globalThis, Symbol.for("cuelo.finalizeChecksBrowser"), true);
      const sessionOptions: CreateAgentSessionOptions = {
        // Opening a finished session (SSE, history, cold resume) must not call the model; the
        // wrapper starts hint compression on the first real turn instead.
        deferHintCompression: true,
        cwd: sessionCwd,
        agentDir,
        settings: sessionSettings,
        sessionManager,
        modelRegistry,
        hasUI: true,
        ...(initial.model ? { model: initial.model } : {}),
        ...(initial.thinkingLevel ? { thinkingLevel: initial.thinkingLevel } : {}),
        ...(initial.scopedModels.length > 0 ? { scopedModels: initial.scopedModels } : {}),
        ...(toolsOption !== undefined ? { toolNames: toolsOption, restrictToolNames: true } : {}),
        // Read-only recall of earlier transcripts for this top-level session. The SDK
        // drops explicit custom tools when the tool list is restricted (tools off), and
        // subagents and revived children never inherit them.
        customTools: [createSessionRecallTool()],
        ...(toolsOption === undefined ? { topLevelExtensions: [registerA2uiAgentPrompt] } : {}),
        ...(untrusted ?? {}),
        ...(!untrusted && labPaths.length > 0 ? { additionalExtensionPaths: labPaths } : {}),
        // The CLI hands `TITLE_SYSTEM.md` to the session the same way; without it the
        // core's automatic title uses its bundled prompt without language guidance.
        ...(systemPrompts.titlePrompt ? { titleSystemPrompt: systemPrompts.titlePrompt } : {}),
      };
      // omp's own applier, so a prompt file goes through the same templates the
      // CLI renders it with instead of overwriting the whole system prompt. The web
      // chat's card instructions follow APPEND_SYSTEM.md. Restricted sessions do not load inline extensions.
      applyResolvedSystemPromptInputs(sessionOptions, systemPrompts.systemPrompt, withA2uiAgentPrompt(systemPrompts.appendPrompt, toolsOption === undefined));
      // The SDK exposes its agent to IRC before createAgentSession returns.
      // Recheck after startup awaits, before it can publish that raw agent.
      assertUpdateTurnAdmission(sessionManager.getSessionId());
      const { session: inner, eventBus, subagentEventBus, setToolUIContext, extensionsResult } = await createAgentSession(sessionOptions);
      // A lab extension that fails to import or throws in its factory is skipped by omp;
      // its error becomes the plugin's `problem`, and a clean load clears an old one.
      if (labEntries.length > 0 && toolsOption === undefined) {
        const errors = new Map(extensionsResult.errors.map(({ path, error }) => [path, error]));
        void recordLabLoadResults(
          Object.fromEntries(labEntries.map((entry) => [entry.id, errors.get(entry.path) ?? null])),
          agentDir,
        ).catch((error: unknown) => {
          console.error("[plugin-lab] failed to record load results:", error instanceof Error ? error.message : error);
        });
      }

      const session = inner as unknown as AgentSessionLike;
      restoreThinkingCeiling(session);
      const stopResumeToolReplay = await restoreRpcSessionTools(inner, toolNames, restrictTools);

      // If specific tool names were requested (non-empty), set the active tools to the
      // requested builtin coding tools PLUS all extension/package tools, so installed
      // extensions stay usable in CUELO just like in the `omp` CLI.
      if (restrictTools === undefined && toolNames && toolNames.length > 0) {
        await session.setActiveToolsByName(withExtensionTools(session, toolNames));
      }

      const wrapper = new AgentSessionWrapper(session, eventBus, stopResumeToolReplay, restrictTools, agentDir);
      wrapper.projectCodeLoaded = untrusted === undefined;
      // The runtime's shared Settings instance must never carry a per-session takeover override.
      wrapper.sharesRuntimeSettings = sessionSettings === runtime.settings;
      wrapper.labSignature = labSignatureOf(labEntries);
      wrapper.bindToolUiContext(
        setToolUIContext as unknown as (uiContext: ExtensionUiContextLike, hasUI: boolean) => void,
      );
      // 계정 지정은 세션 등록·기동 전에 끝난다. 실패하면 이 세션을 올리지 않고 요청을
      // 실패시킨다 — 첫 명령이 provider에 닿기 전에 정해지고, 다른 계정으로 대체하지 않는다.
      if (accountOauthPosition !== undefined) {
        // pin 대상 provider는 지금 이 세션이 실제로 쓸 모델의 provider다 — 요청이 모델을
        // 지정하지 않았으면 기본 모델이 정해져 있고, 그 provider의 목록에서 자리를 해석한다.
        const pinProvider = session.model?.provider;
        if (!pinProvider) {
          wrapper.destroy("start-aborted");
          throw new Error("이 세션의 provider를 알 수 없어 OAuth 계정을 지정하지 못했습니다.");
        }
        const pinned = await pinProviderAccount(session, pinProvider, accountOauthPosition);
        if (!pinned.ok) {
          wrapper.destroy("start-aborted");
          throw new Error(pinned.reason);
        }
      }
      // When all tools are disabled, clear the system prompt entirely.
      // omp's buildSystemPrompt always produces a non-empty prompt even with no
      // tools; keep this forced after extension discovery and reloads as well.
      if (toolNames?.length === 0) {
        wrapper.setForceEmptySystemPrompt(true);
      }

      const realSessionId = inner.sessionId as string;
      // 기동은 파일 I/O를 여러 번 기다리므로, 그 사이에 삭제가 예약됐을 수 있다.
      // 레지스트리에 넣기 직전(동기 구간)에 다시 확인해 삭제 대상 위에 세션이
      // 남지 않게 한다.
      const closing = getClosingSessionIds();
      if (closing.has(sessionId) || closing.has(realSessionId)) {
        wrapper.destroy("start-aborted");
        throw new Error("Session is closing");
      }
      // 이 세션이 신뢰를 읽은 뒤 해제가 저장됐다면 프로젝트 코드를 실은 채로 등록하지 않는다.
      // 해제 직후의 변경 기록이 있을 때만 저장소를 다시 읽는다.
      if (wrapper.projectCodeLoaded && isProjectTrustRevokedFor(sessionCwd)) {
        wrapper.destroy("start-aborted");
        throw new Error("Project trust was revoked while this session was starting. Please try again.");
      }
      wrapper.start(() => inner.startHintCompression());

      const realSessionFile = inner.sessionFile as string | undefined;
      if (realSessionFile) cacheSessionPath(realSessionId, realSessionFile);

      // 재시작 뒤 Main이 `write agent://<child>`를 보내면 그 child를 이 세션의 문맥으로 되살린다
      // (lib/subagent-revive.ts). 설정은 CLI와 같은 `task.agentIdleTtlMs`를 따른다.
      const unregisterReviver = realSessionFile
        ? registerRootReviver(
          realSessionFile,
          inner.getAgentId() ?? MAIN_AGENT_ID,
          createPersistedSubagentReviverFactory({
            session: inner,
            authStorage: runtime.authStorage,
            modelRegistry,
            settings: sessionSettings,
            enableLsp: toolsOption === undefined,
            eventBus,
            subagentEventBus,
          }),
          () => Math.trunc(Number(cfgTaskAgentIdleTtlMs.get(runtime.settings)) || 0),
        )
        : undefined;
      wrapper.onDestroy(() => {
        unregisterReviver?.();
        registry.delete(realSessionId);
      });
      registry.set(realSessionId, wrapper);
      // A Plugin Lab restart parked the stopped wrapper's open event streams for this id.
      const handover = getListenerHandovers().get(realSessionId);
      if (handover) {
        getListenerHandovers().delete(realSessionId);
        handover.from.handOverListenersTo(wrapper, handover.keepAlive);
      }
      wrapper.beginExtensionBinding({
        forceEmptySystemPrompt: toolNames?.length === 0 ||
          stopResumeToolReplay?.allOff === true,
      });

      return { session: wrapper, realSessionId };
    } finally {
      finishStartingSession();
      releaseResumeWorktree?.();
    }
  })().finally(() => {
    locks.delete(sessionId);
  });

  locks.set(sessionId, starting);
  return starting;
}

type NewSessionRequestEntry = {
  starting: Promise<{ session: AgentSessionWrapper; realSessionId: string }>;
  expiresAt: number;
};

// 래퍼의 idle 종료(10분)와 같은 길이. 그 뒤에는 키가 가리킬 살아 있는 세션이 없다.
const NEW_SESSION_REQUEST_TTL_MS = 10 * 60 * 1000;

function getNewSessionRequests(): Map<string, NewSessionRequestEntry> {
  if (!globalThis.__ompNewSessionRequests) globalThis.__ompNewSessionRequests = new Map();
  return globalThis.__ompNewSessionRequests;
}

/**
 * 새 세션을 시작한다. 서버가 세션을 만든 뒤 응답이 유실되면 클라이언트는 같은
 * `createRequestId`로 다시 보낸다. 그때 세션을 하나 더 만들면 앞의 세션은 확장에
 * session_start까지 보낸 채 idle 종료까지 고아로 남으므로, 같은 키에는 그 요청이 시작한
 * 살아 있는 세션을 돌려준다. 시작이 실패했거나 세션이 이미 닫혔으면 새로 만든다.
 * 키가 없으면 매번 새 세션이다.
 */
export async function startNewRpcSession(
  createRequestId: string | undefined,
  cwd: string,
  options: RpcSessionStartOptions = {},
): Promise<{ session: AgentSessionWrapper; realSessionId: string }> {
  // startRpcSession은 키를 공유하는 동시 호출을 한 세션으로 합치므로 시작 키는 요청마다 새로 만든다.
  const start = () => startRpcSession(`__new__${randomUUID()}`, "", cwd, options);
  if (!createRequestId) return start();

  const requests = getNewSessionRequests();
  const now = Date.now();
  for (const [key, entry] of requests) {
    if (entry.expiresAt <= now) requests.delete(key);
  }

  for (;;) {
    const prior = requests.get(createRequestId);
    if (!prior) break;
    const reused = await prior.starting.catch(() => null);
    if (reused?.session.isAlive()) return reused;
    // 기다리는 사이 다른 재전송이 이미 새로 시작했으면 그쪽을 따른다.
    if (requests.get(createRequestId) === prior) {
      requests.delete(createRequestId);
      break;
    }
  }

  const entry: NewSessionRequestEntry = { starting: start(), expiresAt: now + NEW_SESSION_REQUEST_TTL_MS };
  requests.set(createRequestId, entry);
  entry.starting.catch(() => {
    if (requests.get(createRequestId) === entry) requests.delete(createRequestId);
  });
  return entry.starting;
}
