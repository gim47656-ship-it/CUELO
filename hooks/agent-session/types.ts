import type { AgentMessage, BlockingExtensionUiRequest, CompactedWork, ExtensionStatusItem, ExtensionUiRequest, ExtensionWidgetItem, SessionInfo, SessionTreeNode, SubagentSnapshot } from "@/lib/types";
import type { ContextUsage, GoalStatusInfo, SlashCommandInfo } from "@/lib/omp-types";
import type { ModelRoleAssignment } from "@/lib/api-types";
import type { AttachedDocument } from "@/lib/document-attachments";
import type { TodoPhase } from "@/lib/todo-state";

export interface SessionData {
  /** The server's name for this exact body; sending it back downloads the transcript only if it changed. */
  etag?: string;
  /** Length of the downloaded JSON, the measure of what keeping this transcript costs. */
  chars?: number;
  sessionId: string;
  filePath: string;
  totalActiveMs: number;
  tree: SessionTreeNode[];
  leafId: string | null;
  contextUsage?: ContextUsage;
  context: {
    messages: AgentMessage[];
    entryIds: string[];
    thinkingLevel: string;
    configuredThinkingLevel?: string;
    thinkingCeiling?: string | null;
    /** History the latest compaction hid, kept only for dispatch, verdict and todo state. */
    compactedWork?: CompactedWork | null;
    /** Older tool output is shortened; the full transcript replaces it. */
    brief?: true;
    model: { provider: string; modelId: string } | null;
  };
}

export interface StreamingState {
  isStreaming: boolean;
  streamingMessage: Partial<AgentMessage> | null;
}

export type StreamAction =
  | { type: "start" }
  | { type: "update"; message: Partial<AgentMessage> }
  | { type: "end" }
  | { type: "reset" };

export interface AgentEvent {
  type: string;
  [key: string]: unknown;
}

export interface CompactCommandResult {
  tokensBefore?: number;
  estimatedTokensAfter?: number;
}

export interface LastAssistantTextResponse {
  text?: string;
}

export type AgentStateResponse = {
  contextUsage?: { percent: number | null; contextWindow: number; tokens: number | null } | null;
  systemPrompt?: string;
  thinkingLevel?: string;
  configuredThinkingLevel?: string;
  thinkingCeiling?: string | null;
  fastModeEnabled?: boolean;
  fastModeActive?: boolean;
  isStreaming?: boolean;
  isPromptRunning?: boolean;
  isBashRunning?: boolean;
  isCompacting?: boolean;
  /** Elapsed time of the compaction in flight, as the server saw it start. */
  compaction?: { elapsedMs: number; reason: string | null } | null;
  isHandoffRunning?: boolean;
  /** Tool calls the SDK is executing now (agent.state.pendingToolCalls). A reloaded view registers their progress keys. */
  pendingToolCalls?: string[];
  pendingExtensionUiIds?: string[];
  extensionStatuses?: ExtensionStatusItem[];
  extensionWidgets?: ExtensionWidgetItem[];
  queuedMessages?: { steering?: string[]; followUp?: string[] } | null;
  subagents?: SubagentSnapshot[];
  /** The harness tracker's own todo list - the state the todo tool records are written from. */
  todoPhases?: TodoPhase[] | null;
  goal?: GoalStatusInfo | null;
};

export interface GoalCommandResponse {
  message?: string;
  error?: string;
  prompt?: string;
  status?: GoalStatusInfo | null;
}

export interface QueuedMessages {
  steering: string[];
  followUp: string[];
}

/**
 * Fast(priority tier) 상태. `enabled`는 이 세션 모델 family에 요청돼 있는지, `active`는 그 요청이
 * 지금 모델·계정에서 실제로 실리는지다. `null`은 아직 모른다 — 실행 중이 아닌 세션은 서버가 답하지
 * 않으므로, 꺼짐으로 단정하지 않는다.
 */
export type FastModeState = { enabled: boolean; active: boolean } | null;

export type CompactionClock = { startedAt: number; reason: string | null };

export type ExtensionUiDialogRequest = Extract<
  ExtensionUiRequest,
  { method: "select" | "confirm" | "input" | "editor" | "ask" | "form" | "plan_review" }
>;
export type ExtensionUiCustomRequest = Extract<ExtensionUiRequest, { method: "custom" }>;

/**
 * Whether the answer to an extension request is in flight or failed to reach
 * the agent. The request stays on screen in both cases; a failure is
 * retryable.
 */
export type ExtensionResponseState = {
  id: string;
  status: "sending" | "failed";
  error?: string;
};
export type NoticeType = "info" | "success" | "warning" | "error";

export type NoticeItem = {
  id: string;
  message: string;
  type: NoticeType;
  exiting?: boolean;
};

export type NoticeState = {
  visible: NoticeItem[];
  pending: NoticeItem[];
};

export type NoticeAction =
  | { type: "add"; notice: NoticeItem }
  | { type: "mark_oldest_exiting" }
  | { type: "remove"; id: string };

export type AgentPhase =
  | { kind: "waiting_model" }
  | { kind: "running_command" }
  | { kind: "running_tools"; tools: { id: string; name: string; args: unknown }[] }
  | null;

export interface CompactResultInfo {
  reason: "manual" | "threshold" | "overflow" | "auto" | string;
  tokensBefore: number;
  estimatedTokensAfter: number;
}


export type BuiltinSlashCommandResult =
  | { handled: false }
  | { handled: true; message?: string; error?: string; prompt?: string; action?: "openSessionStats" };

export type AgentCompletionOutcome = "completed" | "failed" | "aborted" | "unknown";

export interface AgentCompletionResult {
  outcome: AgentCompletionOutcome;
  sessionId: string | null;
  provider?: string;
  credentialId?: number;
  /** 그 답을 만든 모델 id. */
  model?: string;
}

export interface UseAgentSessionOptions {
  session: SessionInfo | null;
  newSessionCwd: string | null;
  newSessionAutoWorktree?: boolean;
  initialData?: SessionData | null;
  transitioning?: boolean;
  /** Only a mounted DOM transcript owns browser scroll listeners. */
  transcriptMounted?: boolean;
  onAgentEnd?: (completion: AgentCompletionResult) => void;
  onAttentionNeeded?: (request: BlockingExtensionUiRequest) => void;
  onSessionCreated?: (session: SessionInfo) => void;
  onSessionForked?: (newSessionId: string) => void;
  modelsRefreshKey?: number;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  onBranchDataChange?: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  onSessionStatsPanelOpen?: () => void;
  onCopyBlocked?: (text: string) => boolean;
  setToolPreset?: (preset: "none" | "default" | "full") => void;
}

export type ThinkingLevelOption = "auto" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type EventStreamConnectionStatus = "connected" | "timeout" | "closed";

export type EventStreamConnectionResult = {
  status: EventStreamConnectionStatus;
  source: EventSource;
};

export type EventStreamConnectionAttempt = {
  source: EventSource;
  promise: Promise<EventStreamConnectionResult>;
  pending: boolean;
};

export interface SessionSnapshotPayload {
  sessionId: string;
  entryId: string;
  context: {
    messages: AgentMessage[];
    entryIds: string[];
    compactedWork?: CompactedWork | null;
  };
}

export interface ChatInputHandle {
  insertText: (text: string) => void;
  insertIfEmpty: (content: string, targetDraftKey?: string) => void;
  addAttachments: (files: File[]) => void;
  restoreSubmission: (
    text: string,
    images?: Array<{ data: string; mimeType: string }>,
    documents?: AttachedDocument[],
    targetDraftKey?: string,
  ) => void;
}

export interface AttachedImage {
  data: string;
  mimeType: string;
  previewUrl: string;
}

export type SelectedModel = { provider: string; modelId: string };
export type ModelEntry = { id: string; name: string; provider: string };
export type ModelsResponse = {
  models: Record<string, string>;
  modelList?: ModelEntry[];
  defaultModel?: SelectedModel | null;
  thinkingLevels?: Record<string, string[]>;
  thinkingLevelMaps?: Record<string, Record<string, string | null>>;
  thinkingLevelPins?: Record<string, string>;
  roles?: ModelRoleAssignment[];
  modelError?: string;
  modelScopeWarnings?: string[];
};

export type SlashCommandsResponse = {
  commands?: SlashCommandInfo[];
};

export type InboxForm = Extract<ExtensionUiRequest, { method: "form" }>;
