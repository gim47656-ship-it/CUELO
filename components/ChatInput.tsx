"use client";
import { required, Surface, dom, widget } from "@/components/workbench";

import { composerKey, workbench } from "@/lib/native/workbench";

import React, { useRef, useState, useCallback, useEffect, useId, forwardRef, KeyboardEvent, useLayoutEffect } from "react";
import { ActionButton } from "@seed-design/react";
import type { BuiltinSlashCommandResult, CompactResultInfo } from "@/hooks/useAgentSession";
import type { DeliveryRow } from "@/lib/answer-status/delivery";
import { SoundToggle } from "./SoundToggle";
import { lazyView, OnceVisited } from "./app-shell/lazy-view";
import type { ModelRoleAssignment } from "@/lib/api-types";
import type { SlashCommandInfo } from "@/lib/omp-types";
import { clearDraft, getDraft, holdSubmittedAttachments, type SubmissionOutcome } from "@/lib/draft-store";
import { getClipboardFiles, type AttachedDocument } from "@/lib/document-attachments";
import type { AtQueryMatch } from "@/lib/file-fuzzy";
import { usePhoneComposer } from "@/hooks/useIsMobile";
import { useI18n } from "@/hooks/useI18n";
import type { ThinkingCeiling } from "@/lib/thinking-ceiling";
import { MAIN_PRESETS, type MainPresetSelection } from "@/lib/hanse-resource-client";
import { UNKEYED_DRAFT_KEY, prepareQueuedSubmission, type AttachedImage } from "./chat-input/attachments";
import { dispatchSlashSubmission } from "./chat-input/slash-commands";
import { useAttachments } from "./chat-input/useAttachments";
import { isDraftPromotion, useComposerDraft, type ChatInputHandle } from "./chat-input/useComposerDraft";
import { useCompletion } from "./chat-input/useCompletion";
import { ModelPicker, useModelPickerState } from "./chat-input/ModelPicker";
import { availableModels } from "./chat-input/session-options";
import { AttachButton, CompactChip, FastChip, PresetChip, StopButton, StreamActions, SuperModeChip, ThinkingChip, ToolPresetChip } from "./chat-input/ComposerChips";
import { CompanyModeIndicator } from "./CompanyModeIndicator";
import { escapeLiteralMarker, isSuperModeEligible, prepareSuperModeSubmission } from "./chat-input/super-mode";
import { CompletionMenus } from "./chat-input/CompletionMenus";
import { ComposerNotices } from "./chat-input/ComposerNotices";
import { AttachmentTray } from "./chat-input/AttachmentTray";

const LiveVoiceButton = lazyView(async () => (await import("./LiveVoiceButton")).LiveVoiceButton);

export type { AttachedImage, ChatInputHandle };
export { prepareQueuedSubmission, dispatchSlashSubmission };
export { canRestoreUserMessage, getUserMessageDraftDocuments, getUserMessageDraftImages, getUserMessageText } from "./chat-input/attachments";
export { buildSlashCommandLayout } from "./chat-input/slash-commands";
export { prepareSuperModeSubmission } from "./chat-input/super-mode";
export { SUPER_MODE_INSTRUCTION, SUPER_MODE_MARKER, stripSuperModeHeader } from "../lib/harness-contracts/super-mode";
export { filterModelOptions } from "./chat-input/ModelPicker";
export { ModelErrorBanner, ModelScopeWarningBanner } from "./chat-input/ComposerNotices";

interface Props {
  /** The outcome (when known) decides when attachments handed over stop needing draft protection. */
  onSend: (message: string, images?: AttachedImage[], documents?: AttachedDocument[]) => void | Promise<SubmissionOutcome | void>;
  onAbort: () => void;
  onSteer?: (message: string, images?: AttachedImage[], documents?: AttachedDocument[]) => void | Promise<SubmissionOutcome | void>;
  onFollowUp?: (message: string, images?: AttachedImage[], documents?: AttachedDocument[]) => void | Promise<SubmissionOutcome | void>;
  onPromptWithStreamingBehavior?: (message: string, behavior: "steer" | "followUp", images?: AttachedImage[], documents?: AttachedDocument[]) => void | Promise<SubmissionOutcome | void>;
  isStreaming: boolean;
  model?: { provider: string; modelId: string } | null;
  isAutoModelSelection?: boolean;
  modelNames?: Record<string, string>;
  modelList?: { id: string; name: string; provider: string; codexPersistent?: boolean }[];
  modelError?: string | null;
  /** Diagnostics from resolving `enabledModels`, e.g. a pattern that matched nothing. */
  modelScopeWarnings?: string[];
  onModelChange?: (provider: string, modelId: string) => void;
  /**
   * Main 프리셋 하나를 이 대화에 적용한다 — 모델·계정·thinking auto를 한 동작으로 보낸다.
   * 적용은 기존 선택 경로로만 가고, 실패하면 이전 선택이 유지된다. 성공했을 때만 `true`를
   * 돌려주며, 화면 표시는 그 값이 아니라 아래 `mainPresetActiveAlias`가 정한다.
   */
  onMainPresetChange?: (preset: MainPresetSelection) => Promise<boolean>;
  /**
   * 지금 대화에 실제로 적용된 프리셋 자리. 세션은 모델 + 런타임이 답한 계정 자리 + Auto 설정,
   * 새 대화는 그 대화에 대기 중인 선택에서 계산해 넘긴다 — 화면에서 계정 자리를 추측하지 않는다.
   */
  mainPresetActiveAlias?: string | null;
  /** omp's model roles (default/smol/slow/plan/commit/…) with their assignments. */
  modelRoles?: ModelRoleAssignment[];
  onRoleModelChange?: (role: string) => void;
  modelSwitching?: boolean;
  onCompact?: () => void;
  onAbortCompaction?: () => void;
  isCompacting?: boolean;
  compactError?: string | null;
  compactResult?: CompactResultInfo | null;
  onLoadTools?: (sid: string) => Promise<void>;
  toolPreset?: "none" | "default" | "full" | "custom" | "unknown";
  onToolPresetChange?: (preset: "none" | "default" | "full") => void;
  thinkingLevel?: "auto" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  effectiveThinkingLevel?: string;
  /** 「Auto, 최대 X」의 X. `auto`와만 짝을 이루며 `null`이면 상한 없음. */
  thinkingCeiling?: ThinkingCeiling | null;
  /** `ceiling`은 `auto`와 함께만 온다. 그냥 `auto`나 구체 level은 상한을 푼다. */
  onThinkingLevelChange?: (
    level: "auto" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max",
    ceiling?: ThinkingCeiling | null,
  ) => void;
  /**
   * 이 세션 모델 family의 Fast(priority tier). `null`은 아직 모름 — 실행 중이 아닌 세션이다.
   * `enabled`는 요청, `active`는 지금 모델·계정에서 실제로 실리는지.
   */
  fastMode?: { enabled: boolean; active: boolean } | null;
  fastModeBusy?: boolean;
  onFastModeToggle?: () => void;
  availableThinkingLevels?: string[] | null;
  thinkingLevelMap?: Record<string, string | null> | null;
  retryInfo?: { attempt: number; maxAttempts: number; errorMessage?: string } | null;
  /** Inputs sent while the run is busy, with their observed delivery stage (lib/answer-status/delivery.ts). */
  deliveryRows?: readonly DeliveryRow[];
  inputHistory?: string[];
  onRecallQueue?: () => void;
  /** Cancels one queued message; the rest of the queue and the running turn stay as they are. */
  onRemoveQueuedMessage?: (queue: "steering" | "followUp", text: string) => void;
  slashCommands?: SlashCommandInfo[];
  onLoadSlashCommands?: () => Promise<SlashCommandInfo[]> | SlashCommandInfo[];
  onBuiltinCommand?: (message: string) => Promise<BuiltinSlashCommandResult>;
  soundEnabled?: boolean;
  onSoundToggle?: () => void;
  onAudioUnlock?: () => void;
  draftKey?: string;
  /** Session working directory — enables the @ file autocomplete menu */
  cwd?: string | null;
  sessionTitle?: string | null;
  /** Session this composer writes to — enables the live voice call. */
  sessionId?: string;
  /** Creates the session for an unsent conversation so a call can start from it. */
  onEnsureSession?: () => Promise<string | null>;
  /** Reloads the chat after a finalized live voice turn is durably stored. */
  onLiveTranscriptPersisted?: (sessionId: string) => void | Promise<void>;
  /** Shown above the input on the empty new-session screen: where the first message starts. */
  startPlace?: React.ReactNode;
  /** The session's one-line usage band, rendered directly above the input field. */
  usageBand?: React.ReactNode;
}



export const ChatInput = forwardRef<ChatInputHandle, Props>(function ChatInput({
  onSend, onAbort, onSteer, onFollowUp, isStreaming, model, isAutoModelSelection, modelNames, modelList, modelError, modelScopeWarnings, onModelChange,
  onMainPresetChange,
  mainPresetActiveAlias,
  modelRoles, onRoleModelChange, modelSwitching,
  onCompact, onAbortCompaction, isCompacting, compactError, compactResult, onLoadTools, toolPreset, onToolPresetChange,
  thinkingLevel, effectiveThinkingLevel, thinkingCeiling, onThinkingLevelChange, availableThinkingLevels, thinkingLevelMap,
  fastMode = null, fastModeBusy = false, onFastModeToggle,
  retryInfo, deliveryRows = [], inputHistory = [], onRecallQueue, onRemoveQueuedMessage,
  slashCommands, onLoadSlashCommands,
  onBuiltinCommand,
  soundEnabled, onSoundToggle, onAudioUnlock,
  onPromptWithStreamingBehavior,
  draftKey,
  cwd,
  sessionTitle,
  sessionId,
  onEnsureSession,
  onLiveTranscriptPersisted,
  startPlace,
  usageBand,
}: Props, ref) {
  const { t } = useI18n();
  const isMobile = usePhoneComposer();
  const [value, setValue] = useState(() => (draftKey ? getDraft(draftKey)?.value ?? "" : ""));
  const picker = useModelPickerState();
  const { setModelDropdownOpen, setModelFilter } = picker;
  const [presetDropdownOpen, setPresetDropdownOpen] = useState(false);
  const [presetDropdownRect, setPresetDropdownRect] = useState<{ top: number; bottom: number; left: number; width: number } | null>(null);
  const [toolDropdownOpen, setToolDropdownOpen] = useState(false);
  const [thinkingDropdownOpen, setThinkingDropdownOpen] = useState(false);
  const [thinkingDropdownRect, setThinkingDropdownRect] = useState<{ top: number; bottom: number; left: number; width: number } | null>(null);
  const [controlsMenuOpen, setControlsMenuOpen] = useState(false);
  const [previousMobile, setPreviousMobile] = useState(isMobile);
  const draftKeyRef = useRef(draftKey);
  const attachments = useAttachments({ draftKey, draftKeyRef, sessionId, t });
  const {
    attachedImages, attachedDocuments, readyDocuments, isExtractingDocument, transcriptionDocuments,
    attachmentError, setAttachmentError, processAttachmentFiles, clearImages, clearDocuments,
  } = attachments;
  const commandValue = value.trimStart();
  const bashMode = attachedImages.length === 0 && attachedDocuments.length === 0 && commandValue.startsWith("!");
  const bashExcluded = bashMode && commandValue.startsWith("!!");
  const [atQuery, setAtQuery] = useState<AtQueryMatch | null>(null);
  const [historyMenuOpen, setHistoryMenuOpen] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const modelDropdownPanelRef = useRef<HTMLDivElement>(null);
  const presetDropdownRef = useRef<HTMLDivElement>(null);
  const presetDropdownPanelRef = useRef<HTMLDivElement>(null);
  const toolDropdownRef = useRef<HTMLDivElement>(null);
  const thinkingDropdownRef = useRef<HTMLDivElement>(null);
  const controlsMenuRef = useRef<HTMLDivElement>(null);
  const composerAnchorRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(-Infinity);
  const valueRef = useRef(value);
  useLayoutEffect(() => { valueRef.current = value; });
  // An async slash result owns neither edits made while it ran nor a remounted editor's draft.
  const draftRevision = useRef(0);
  useLayoutEffect(() => () => { draftRevision.current++; }, [value, attachedImages, attachedDocuments]);
  // 슈퍼모드는 이 입력창의 다음 일반 요청 하나에만 붙는다. 저장하지 않고, 다른 대화로 옮기면 꺼진다.
  const [superMode, setSuperMode] = useState(false);
  const [persistent, setPersistent] = useState<"openai" | "openai-codex">();
  // The document manifest precedes the Super Mode header, so the extension cannot authenticate its position.
  const codexUnavailable = model?.provider === "openai-codex" && model.modelId === "gpt-6.3-astra" &&
    modelList?.some((m) => m.provider === model.provider && m.id === model.modelId && m.codexPersistent === false);
  const persistentProvider = attachedDocuments.length === 0 && !codexUnavailable && model?.modelId === "gpt-6.3-astra" &&
    (model.provider === "openai" || model.provider === "openai-codex") ? model.provider : undefined;
  const manualPersistent = /^\+persistent[ \t]*(?:\r?\n|$)/.test(value.trimStart());
  if (persistent && (!superMode || persistent !== persistentProvider || manualPersistent)) setPersistent(undefined);
  const [superModeDraftKey, setSuperModeDraftKey] = useState(draftKey);
  if (superModeDraftKey !== draftKey) {
    setSuperModeDraftKey(draftKey);
    // A new chat getting its id keeps the choice for the next request; the paid option is picked again.
    if (!isDraftPromotion(superModeDraftKey, draftKey)) setSuperMode(false);
    setPersistent(undefined);
  }
  const restoreSuperMode = useCallback(() => setSuperMode(true), [setSuperMode]);
  const superModeNoticeId = useId();

  useComposerDraft({ ref, draftKey, draftKeyRef, value, setValue, valueRef, textareaRef, setAtQuery, setHistoryMenuOpen, attachments, onSuperModeRestored: restoreSuperMode });

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    if (value) ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
  }, [value]);

  const completion = useCompletion({
    value, setValue, valueRef, commandValue, draftKey, draftKeyRef, textareaRef, composerAnchorRef,
    cwd, isStreaming, slashCommands, onLoadSlashCommands, inputHistory, atQuery, setAtQuery, historyMenuOpen, setHistoryMenuOpen, t,
  });
  const {
    historyMenuRef, historyActiveIndex, setHistoryActiveIndex, applyHistoryInput,
    savedPromptOpen, setSavedPromptOpen, savedPromptToken, setSavedPromptToken, savedPromptMenuRef,
    slashMenuOpen, setSlashMenuOpen, slashQuery, slashActiveIndex, setSlashActiveIndex, displayedSlashCommands, getNextSlashIndex, applySlashCommand,
    atMenuOpen, setAtMenuOpen, atActiveIndex, setAtActiveIndex, atMatches, applyAtCompletion, updateAtQuery,
  } = completion;

  function clearInput() {
    valueRef.current = "";
    setValue("");
    setAtQuery(null);
    setSavedPromptToken(null);
    setSavedPromptOpen(false);
    setHistoryMenuOpen(false);
    if (draftKey) clearDraft(draftKey);
    if (draftKeyRef.current && draftKeyRef.current !== draftKey) clearDraft(draftKeyRef.current);
    clearImages();
    clearDocuments();
    setAttachmentError(null);
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
  }

  /**
   * Hands attachments to a send callback while their draft keeps listing them, until the callback
   * reports them accepted by the server or put back into a draft. An unclear outcome keeps them.
   */
  function sendHoldingAttachments(documents: readonly AttachedDocument[] | undefined, send: () => unknown): void {
    const release = holdSubmittedAttachments(draftKeyRef.current ?? UNKEYED_DRAFT_KEY, documents);
    const result = send();
    void Promise.resolve(result).then(
      (outcome) => release(outcome === "accepted" || outcome === "returned" ? outcome : undefined),
      () => undefined,
    );
  }

  const msg = value.trim();
  const submission = React.useMemo(() => prepareQueuedSubmission(msg, attachedImages, readyDocuments, isExtractingDocument),
    [msg, attachedImages, readyDocuments, isExtractingDocument]);
  const canSend = !!submission;
  const canQueueStreamingMessage = canSend;
  async function submit(mode: 0 | 1 | 2) {
    if (!submission) return;
    const { images, documents } = submission;
    const action = workbench().submission(!!msg, !!images, !!documents, isExtractingDocument, msg.startsWith("/"), isStreaming, mode);
    if (!action) return;
    onAudioUnlock?.();
    if (action === 1) {
      const revision = draftRevision.current;
      const handled = await dispatchSlashSubmission(msg, slashCommands, onBuiltinCommand, prompt => {
        const literal = escapeLiteralMarker(prompt);
        if (mode === 0) return sendHoldingAttachments(documents, () => onSend(literal, images, documents));
        if (!onPromptWithStreamingBehavior) throw new Error("Cannot queue this command while the session is busy.");
        sendHoldingAttachments(documents, () => onPromptWithStreamingBehavior(literal, mode === 1 ? "steer" : "followUp", images, documents));
      }, setAttachmentError, Boolean(images || documents), onLoadSlashCommands);
      if (handled && draftRevision.current === revision) clearInput();
      return;
    }
    clearInput();
    if (action === 2) {
      const prompt = prepareSuperModeSubmission(msg, superMode, persistent);
      if (prompt.consumed) setSuperMode(false);
      sendHoldingAttachments(documents, () => onSend(prompt.message, images, documents));
    } else {
      const queue = action === 3 ? onSteer : onFollowUp;
      if (queue) sendHoldingAttachments(documents, () => queue(escapeLiteralMarker(msg), images, documents));
    }
  }
  const handleSend = () => submit(0);
  const sendQueued = (mode: "steer" | "followup") => submit(mode === "steer" ? 1 : 2);

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    const nativeEvent = e.nativeEvent;
    const action = composerKey(e.key, {
      shift: e.shiftKey, modified: e.ctrlKey || e.metaKey, phone: isMobile,
      composing: isComposingRef.current || nativeEvent.isComposing || nativeEvent.keyCode === 229,
      elapsed: e.timeStamp - lastCompositionEndAtRef.current,
      history: historyMenuOpen, historyItem: Boolean(inputHistory[historyActiveIndex]),
      saved: savedPromptOpen && Boolean(savedPromptToken),
      slash: slashMenuOpen && slashQuery !== null,
      slashItem: Boolean(displayedSlashCommands[slashActiveIndex] || completion.commandsLoading || completion.retryCommands),
      at: atMenuOpen && atQuery !== null,
      // Enter and Tab belong to the open lookup until it has a definitive answer.
      atItem: Boolean(atMatches[atActiveIndex] || completion.filePending || completion.retryFiles),
      hasHistory: inputHistory.length > 0, blank: !msg, streaming: isStreaming,
      abort: Boolean(onAbort), superMode, steer: Boolean(onSteer), follow: Boolean(onFollowUp),
    }, () => Boolean(savedPromptMenuRef.current?.handleKeyDown(e)));
    if (action === "pass") return;
    e.preventDefault();
    switch (action) {
      case "historyDown": case "historyUp":
        setHistoryActiveIndex(i => workbench().menu_index(i, inputHistory.length, action === "historyDown")); break;
      case "closeHistory": setHistoryMenuOpen(false); break;
      case "acceptHistory": applyHistoryInput(inputHistory[historyActiveIndex]); break;
      case "slashDown": setSlashActiveIndex(getNextSlashIndex("down")); break;
      case "slashUp": setSlashActiveIndex(getNextSlashIndex("up")); break;
      case "slashRight": setSlashActiveIndex(getNextSlashIndex("right")); break;
      case "slashLeft": setSlashActiveIndex(getNextSlashIndex("left")); break;
      case "closeSlash": setSlashMenuOpen(false); break;
      case "acceptSlash":
        if (displayedSlashCommands[slashActiveIndex]) applySlashCommand(displayedSlashCommands[slashActiveIndex]);
        else completion.retryCommands?.();
        break;
      case "atDown": case "atUp":
        setAtActiveIndex(i => workbench().menu_index(i, atMatches.length, action === "atDown")); break;
      case "closeAt": setAtMenuOpen(false); break;
      case "acceptAt":
        if (atMatches[atActiveIndex]) applyAtCompletion(atMatches[atActiveIndex]);
        else completion.retryFiles?.();
        break;
      case "openHistory":
        setSlashMenuOpen(false);
        setAtMenuOpen(false);
        setHistoryActiveIndex(inputHistory.length - 1);
        setHistoryMenuOpen(true);
        break;
      case "abort": onAbort?.(); break;
      case "cancelSuper": setSuperMode(false); break;
      case "send": void handleSend(); break;
      case "steer": case "followup": void sendQueued(action); break;
    }
  }

  function handleInput({ currentTarget }: React.FormEvent<HTMLTextAreaElement>) {
    currentTarget.style.height = "auto";
    currentTarget.style.height = `${Math.min(currentTarget.scrollHeight, 200)}px`;
  }

  // Explorer에서 복사한 파일은 clipboardData.files/items로 들어온다. 파일이 하나라도
  // 있으면 기본 텍스트 붙여넣기 대신 첨부 경로로 보내고, 지원하지 않는 형식은
  // processAttachmentFiles가 이름과 함께 오류로 알린다(조용히 버리지 않는다).
  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    const files = getClipboardFiles(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    void processAttachmentFiles(files);
  }, [processAttachmentFiles]);

  const modelOptions = availableModels(modelList, modelNames, model?.provider);
  // 지금 자리 표시는 세션·새 대화가 실제로 고른 값에서만 나온다. 브라우저 전역 기억으로
  // 계정 자리를 메우지 않는다 — 같은 모델의 다른 계정을 다른 세션에 잘못 표시한다.
  const activePresetAlias = mainPresetActiveAlias ?? null;
  // 프리셋이 걸려 있으면 모델 칩은 그 provider의 모델만 내놓는다. 계정 자리는 프리셋이 정한 그대로다.
  const presetProvider = MAIN_PRESETS.find((entry) => entry.alias === activePresetAlias)?.provider ?? null;

  const displayModelName = model
    ? (modelOptions.find((o) => o.modelId === model.modelId && o.provider === model.provider)?.name ?? model.modelId)
    : null;
  const currentName = displayModelName;

  // 아직 값이 오지 않았거나 "auto"(미결정)로만 왔으면 추정하지 않고 표기를 숨긴다. 수동 level은 칩이 이미 그 값이다.
  const effectiveThinkingDisplay = (thinkingLevel ?? "auto") === "auto" && effectiveThinkingLevel && effectiveThinkingLevel !== "auto"
    ? (thinkingLevelMap?.[effectiveThinkingLevel] ?? effectiveThinkingLevel)
    : null;
  const currentReasoningText = onThinkingLevelChange && effectiveThinkingDisplay
    ? t("chat.currentReasoning", { level: effectiveThinkingDisplay })
    : null;

  // Close dropdowns on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (
        dropdownRef.current && !dropdownRef.current.contains(e.target as Node) &&
        modelDropdownPanelRef.current && !modelDropdownPanelRef.current.contains(e.target as Node)
      ) {
        setModelDropdownOpen(false);
        setModelFilter("");
      }
      if (presetDropdownRef.current && !presetDropdownRef.current.contains(e.target as Node) &&
        presetDropdownPanelRef.current && !presetDropdownPanelRef.current.contains(e.target as Node)
      ) {
        setPresetDropdownOpen(false);
      }
      if (toolDropdownRef.current && !toolDropdownRef.current.contains(e.target as Node)) {
        setToolDropdownOpen(false);
      }
      if (thinkingDropdownRef.current && !thinkingDropdownRef.current.contains(e.target as Node)) {
        setThinkingDropdownOpen(false);
      }
      if (controlsMenuRef.current && !controlsMenuRef.current.contains(e.target as Node)) {
        setControlsMenuOpen(false);
      }
      if (historyMenuRef.current && !historyMenuRef.current.contains(e.target as Node) && !textareaRef.current?.contains(e.target as Node)) {
        setHistoryMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [historyMenuRef, setModelDropdownOpen, setModelFilter]);

  function toggleControls(event: React.MouseEvent<HTMLButtonElement>) {
    // Clicking a button need not focus it. Keep Escape inside this layer.
    event.currentTarget.focus({ preventScroll: true });
    setModelDropdownOpen(false);
    setModelFilter("");
    if (!controlsMenuOpen && sessionId && toolPreset === "unknown") void onLoadTools?.(sessionId);
    setControlsMenuOpen((open) => !open);
  }

  if (previousMobile !== isMobile) {
    setPreviousMobile(isMobile);
    if (!isMobile) {
      setControlsMenuOpen(false);
      setToolDropdownOpen(false);
    }
  }

  // Keep both timing choices below the field and the attachment button beside it on a busy phone.
  const attachButton = <AttachButton hasAttachments={Boolean(attachedImages.length || attachedDocuments.length)} fileInputRef={fileInputRef} />;
  const presetControl = onMainPresetChange && MAIN_PRESETS.length > 0 ? (
    <PresetChip
      presetDropdownRef={presetDropdownRef}
      presetDropdownPanelRef={presetDropdownPanelRef}
      presetDropdownOpen={presetDropdownOpen}
      setPresetDropdownOpen={setPresetDropdownOpen}
      presetDropdownRect={presetDropdownRect}
      setPresetDropdownRect={setPresetDropdownRect}
      setModelDropdownOpen={setModelDropdownOpen}
      setModelFilter={setModelFilter}
      isMobile={isMobile}
      isStreaming={isStreaming}
      modelSwitching={modelSwitching}
      activePresetAlias={activePresetAlias}
      onMainPresetChange={onMainPresetChange}
    />
  ) : null;
  const thinkingControl = onThinkingLevelChange ? (
    <ThinkingChip
      thinkingDropdownRef={thinkingDropdownRef}
      thinkingDropdownOpen={thinkingDropdownOpen}
      setThinkingDropdownOpen={setThinkingDropdownOpen}
      thinkingDropdownRect={thinkingDropdownRect}
      setThinkingDropdownRect={setThinkingDropdownRect}
      setModelDropdownOpen={setModelDropdownOpen}
      setModelFilter={setModelFilter}
      setPresetDropdownOpen={setPresetDropdownOpen}
      isMobile={isMobile}
      isStreaming={isStreaming}
      modelSwitching={modelSwitching}
      thinkingLevel={thinkingLevel}
      thinkingCeiling={thinkingCeiling}
      thinkingLevelMap={thinkingLevelMap}
      availableThinkingLevels={availableThinkingLevels}
      onThinkingLevelChange={onThinkingLevelChange}
    />
  ) : null;
  const fastControl = onFastModeToggle ? (
    <FastChip fastMode={fastMode} fastModeBusy={fastModeBusy} isStreaming={isStreaming} modelSwitching={modelSwitching} onFastModeToggle={onFastModeToggle} />
  ) : null;
  const superModeControl = <SuperModeChip superMode={superMode} onToggle={() => setSuperMode((on) => !on)} />;
  // 지금 입력이 실제로 슈퍼모드를 받는지: 실행 중 지시, 후속 메시지와 명령(/, !)에는 붙지 않는다.
  const superModeApplies = superMode && !isStreaming && isSuperModeEligible(commandValue);
  const streamActions = (
    <StreamActions
      mobile={isMobile}
      onSteer={onSteer}
      onFollowUp={onFollowUp}
      sendQueued={sendQueued}
      canQueueStreamingMessage={canQueueStreamingMessage}
      isExtractingDocument={isExtractingDocument}
    />
  );
  const soundControl = onSoundToggle !== undefined
    ? <SoundToggle soundEnabled={soundEnabled ?? true} onToggle={onSoundToggle} />
    : null;

  return (
    <Surface name="composer_view" facts={[
        isMobile,
        isStreaming,
        superModeApplies,
        bashMode,
        bashExcluded,
        superMode,
        persistent,
        manualPersistent,
        attachedDocuments.length > 0,
        codexUnavailable,
        persistentProvider !== "openai-codex",
        persistentProvider,
        persistentProvider === "openai-codex",
        attachedDocuments.length === 0,
        superModeApplies && value.trim().replace(/^\+persistent(?:\s|$)/, "").trim(),
        modelOptions.length > 0,
        currentName,
        modelError,
        onModelChange,
        currentReasoningText,
        onToolPresetChange,
        onCompact,
        controlsMenuOpen
    ]} bindings={{
      chatComposer: () => dom<"div">({
        style: {
          flexShrink: 0,
          background: "transparent",
          padding: "0 16px 8px",
        },
      }),
      fileInputRef: () => dom<"input">({
        ref: fileInputRef,
        multiple: true,
        style: { display: "none" },
        onChange: (e) => {
          const files = Array.from(e.target.files ?? []);
          void processAttachmentFiles(files);
          e.target.value = "";
        },
      }),
      chatColumnCap: () => dom<"div">({ style: { maxWidth: "var(--reading-measure)", margin: "0 auto" } }),
      composerNotices: () => widget(ComposerNotices, {
        mobile: isMobile,
        modelError,
        modelScopeWarnings,
        deliveryRows,
        onRecallQueue,
        onRemoveQueuedMessage,
        retryInfo,
        compactResult,
        compactError,
        attachmentError,
        setAttachmentError,
      }),
      attachmentTray: () => widget(AttachmentTray, {
        attachedImages,
        maskingImages: attachments.maskingImages,
        attachedDocuments,
        transcriptionDocuments,
        removeImage: attachments.removeImage,
        removeDocument: attachments.removeDocument,
        runTranscription: attachments.runTranscription,
        cancelTranscription: attachments.cancelTranscription,
        requestTranscriptionPlan: attachments.requestTranscriptionPlan,
      }),
      composerAnchorRef: () => dom<"div">({ ref: composerAnchorRef, style: { position: "relative", minWidth: 0 } }),
      completionMenus: () => widget(CompletionMenus, { completion, inputHistory, value, cwd, sessionTitle }),
      startPlace: () => startPlace,
      usageBand: () => usageBand,
      field: () => dom<"div">({
        className: `chat-composer-field${bashMode ? " is-bash" : ""}${isStreaming ? " is-streaming" : ""}`,
        style: {
          minWidth: 0,
          display: "flex",
          gap: 8,
          alignItems: "center",
          background: "var(--bg)",
          border: 0,
          borderRadius: "var(--seed-radius-r3)",
          padding: "10px 10px 10px 14px",
          transition: "background 0.15s",
        } as React.CSSProperties,
      }),
      attachButton: () => attachButton,
      chatComposerTextarea: () => dom<"textarea">({
        ref: textareaRef,
        enterKeyHint: isMobile && isStreaming ? "enter" : undefined,
        "aria-controls": savedPromptOpen ? "saved-prompt-menu" : undefined,
        "aria-describedby": superMode ? superModeNoticeId : undefined,
        value,
        onChange: (e) => {
          valueRef.current = e.target.value;
          setValue(e.target.value);
          setHistoryMenuOpen(false);
          updateAtQuery(e.target.value, e.target.selectionStart);
        },
        onSelect: (e) => {
          const el = e.currentTarget;
          updateAtQuery(el.value, el.selectionStart);
        },
        onKeyDown: handleKeyDown,
        onCompositionStart: () => {
          isComposingRef.current = true;
        },
        onCompositionEnd: (e) => {
          isComposingRef.current = false;
          lastCompositionEndAtRef.current = e.timeStamp;
          const el = e.currentTarget;
          updateAtQuery(el.value, el.selectionStart);
        },
        onInput: handleInput,
        onPaste: handlePaste,
        placeholder: isStreaming && (onSteer || onFollowUp)
          ? t(isMobile ? "chat.mobileQueuePlaceholder" : "chat.steerPlaceholder")
          : isStreaming ? t("chat.agentPlaceholder")
          : t("chat.messagePlaceholder"),
        rows: 1,
        style: {
          flex: 1,
          minWidth: 0,
          width: "100%",
          background: "none",
          border: "none",
          outline: "none",
          resize: "none",
          color: "var(--text)",
          fontSize: 14,
          lineHeight: 1.6,
          fontFamily: "inherit",
          minHeight: 24,
          maxHeight: 200,
          overflow: "auto",
        },
      }),
      desktopStreamActions: () => dom<"div">({
        style: { display: "flex", alignItems: "center", gap: 6, flexShrink: 0, alignSelf: "flex-end" },
      }),
      streamActions: () => streamActions,
      chatComposerSend: () => dom<"button">({
        onClick: handleSend,
        disabled: !canSend,
        "aria-busy": isExtractingDocument || undefined,
        "aria-label": isMobile ? (superModeApplies ? t("chat.sendSuper") : t("chat.send")) : undefined,
        title: isExtractingDocument ? t("chat.attachExtractingWait") : undefined,
        style: {
          flexShrink: 0,
          alignSelf: "flex-end",
          display: "flex", alignItems: "center", justifyContent: "center", gap: 6,
          minWidth: isMobile ? 44 : undefined,
          padding: isMobile ? 0 : "7px 14px",
          background: canSend ? "var(--accent-soft)" : "var(--bg-raised)",
          border: "none",
          borderRadius: "var(--radius-control)",
          color: canSend ? "var(--accent-hover)" : "var(--text-dim)",
          cursor: canSend ? "pointer" : "not-allowed",
          fontSize: 13,
          fontWeight: 600,
          letterSpacing: "-0.01em",
          transition: "background 0.15s, color 0.15s",
        },
      }),
      sendIcon: () => (
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <line x1="2" y1="7" x2="11" y2="7" />
          <polyline points="7.5 3 12 7 7.5 11" />
        </svg>
      ),
      shellHint: () => dom<"div">({ style: { color: bashExcluded ? "var(--text-muted)" : "var(--accent)", marginTop: 4 } }),
      superModeNotice: () => dom<"div">({
        id: superModeNoticeId,
        style: { display: "flex", alignItems: "flex-start", gap: 8, marginTop: 4, color: superModeApplies ? "var(--accent)" : "var(--text-muted)" },
      }),
      superModeStatus: () => dom<"div">({ style: { flex: 1, minWidth: 0 } }),
      persistentChip: () => dom<"button">({
        className: `composer-chip${persistent || manualPersistent ? " is-active" : ""}`,
        "aria-pressed": !!persistent || manualPersistent,
        "aria-describedby": `${superModeNoticeId}-persistent`,
        disabled: !persistentProvider && !manualPersistent,
        onClick: () => {
          if (manualPersistent) setValue(value.trimStart().replace(/^\+persistent[ \t]*(?:\r?\n|$)/, ""));
          else setPersistent(persistent ? undefined : persistentProvider);
        },
        style: { minHeight: 36, paddingInline: 10, opacity: persistentProvider || manualPersistent ? 1 : 0.6 },
      }),
      infinity: () => dom<"span">({
        id: `${superModeNoticeId}-persistent`,
        style: { flex: "1 1 160px", color: "var(--text-muted)" },
      }),
      persistentUsage: () => `${t("chat.persistentApi")} ${t("chat.persistentUsage")}`,
      persistentText: () => ` ${t("chat.persistentText")}`,
      cancelSuperMode: () => dom<"button">({
        onClick: () => setSuperMode(false),
        style: { flexShrink: 0, background: "none", border: 0, padding: 0, color: "var(--text-muted)", cursor: "pointer", fontSize: 12, textDecoration: "underline" },
      }),
      composerActionBar: () => dom<"div">({
        style: {
          marginTop: 8,
          display: "flex",
          alignItems: "center",
          gap: 6,
        },
      }),
      actionGroup: () => dom<"div">({
        style: { flex: isMobile ? "1 1 0%" : "0 0 auto", minWidth: isMobile ? "min-content" : 0, display: "flex", alignItems: "center", gap: 2 },
      }),
      companyModeIndicator: () => widget(CompanyModeIndicator, {}),
      presetControl: () => presetControl,
      modelPicker: () => widget(ModelPicker, {
        picker,
        dropdownRef,
        modelDropdownPanelRef,
        isMobile,
        isStreaming,
        modelSwitching,
        model,
        isAutoModelSelection,
        modelOptions,
        presetProvider,
        currentName,
        modelRoles,
        onModelChange,
        onRoleModelChange,
      }),
      composerMobileActions: () => dom<"div">({
        onMouseDown: (event) => {
          // Do not hide the soft keyboard between consecutive messages.
          if (event.button === 0 && document.activeElement === textareaRef.current) event.preventDefault();
        },
      }),
      thinkingControl: () => thinkingControl,
      fastControl: () => fastControl,
      superModeControl: () => superModeControl,
      reasoning: () => dom<"span">({
        style: { flexShrink: 0, padding: "0 6px", fontSize: 12, color: "var(--text-muted)", whiteSpace: "nowrap" },
      }),
      currentReasoningText: () => currentReasoningText,
      controlsMenuRef: () => dom<"div">({
        ref: controlsMenuRef,
        "data-dismissible-layer": controlsMenuOpen || undefined,
        onKeyDown: (event) => {
          if (!controlsMenuOpen || event.key !== "Escape" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          setToolDropdownOpen(false);
          setThinkingDropdownOpen(false);
          setControlsMenuOpen(false);
          event.currentTarget.querySelector("button")?.focus();
        },
        style: {
          flex: "0 1 auto",
          minWidth: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "flex-end",
          position: "relative",
          marginLeft: "auto",
          gap: isMobile ? 4 : 2,
        },
      }),
      chatMoreControls: () => dom<"button">({
        className: `composer-icon-button${controlsMenuOpen ? " is-active" : ""}`,
        title: t("chat.moreControls"),
        "aria-label": t("chat.moreControls"),
        "aria-expanded": controlsMenuOpen,
        onClick: toggleControls,
      }),
      controlsIcon: () => (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <line x1="4" y1="7" x2="20" y2="7" /><line x1="4" y1="17" x2="20" y2="17" />
          <circle cx="10" cy="7" r="2.2" /><circle cx="16" cy="17" r="2.2" />
        </svg>
      ),
      actionButton: () => widget(ActionButton, {
        type: "button",
        variant: "neutralWeak",
        size: "small",
        layout: "withText",
        title: controlsMenuOpen ? undefined : t("chat.moreControls"),
        "aria-label": t("chat.moreControls"),
        "aria-expanded": controlsMenuOpen,
        onClick: toggleControls,
      }),
      composerRunOptions: () => dom<"div">({
        "aria-label": t("chat.moreControls"),
        style: {
          // 휴대폰에서는 세 칸 격자로 둔다. 줄바꿈 flex는 360px 폭에서 마지막 단추 하나만 둘째 줄로 내려 보냈다.
          // 칸은 0까지 줄 수 있어 글자를 키운 폰에서도 화면 폭(maxWidth)을 넘지 않고 칩 글자가 말줄임된다.
          display: controlsMenuOpen ? (isMobile ? "grid" : "flex") : "none",
          gridTemplateColumns: isMobile ? "repeat(3, minmax(0, max-content))" : undefined,
          alignItems: "center",
          gap: 1,
          position: "absolute",
          right: 0,
          bottom: "100%",
          marginBottom: "var(--seed-dimension-x1)",
          zIndex: 60,
          padding: 1,
          width: "max-content",
          maxWidth: "calc(100vw - 32px)",
          flexWrap: "wrap",
          justifyContent: "flex-end",
          border: 0,
          borderRadius: "var(--seed-radius-r2)",
          background: "var(--bg-raised)",
          boxShadow: "var(--seed-shadow-s2)",
        },
      }),
      toolPresetChip: () => widget(ToolPresetChip, {
        toolDropdownRef,
        toolDropdownOpen,
        setToolDropdownOpen,
        isStreaming,
        toolPreset,
        onToolPresetChange: required(onToolPresetChange),
      }),
      compactChip: () => widget(CompactChip, { isCompacting, isStreaming, onCompact: required(onCompact), onAbortCompaction }),
      soundControl: () => soundControl,
      composerIconButton: () => dom<"button">({
        title: t("chat.collapseControls"),
        "aria-label": t("chat.collapseControls"),
        "aria-expanded": true,
        onClick: () => {
          setToolDropdownOpen(false);
          setThinkingDropdownOpen(false);
          setControlsMenuOpen(false);
        },
        style: {
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          width: 36,
          height: 32,
          padding: 0,
          marginLeft: 0,
          background: "var(--bg-hover)",
          border: "none",
          borderRadius: "0 9px 9px 0",
          color: "var(--text)",
          cursor: "pointer",
          transition: "background 0.12s, color 0.12s",
        },
        onMouseEnter: (e) => {
          e.currentTarget.style.background = "var(--bg-selected)";
        },
        onMouseLeave: (e) => {
          e.currentTarget.style.background = "var(--bg-hover)";
        },
      }),
      closeIcon: () => (
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <line x1="18" y1="6" x2="6" y2="18" />
          <line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      ),
      stopButton: () => widget(StopButton, { isMobile, onAbort }),
      onceVisited: () => widget(OnceVisited, { active: controlsMenuOpen }),
      liveVoiceButton: () => widget(LiveVoiceButton, {
        showStart: controlsMenuOpen,
        sessionId,
        onEnsureSession,
        onTranscriptPersisted: onLiveTranscriptPersisted,
      }),
    }} translate={t} />
  );
});
