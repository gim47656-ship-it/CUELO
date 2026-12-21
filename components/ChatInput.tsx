"use client";

import React, { useRef, useState, useCallback, useEffect, useId, forwardRef, KeyboardEvent, useLayoutEffect } from "react";
import { ActionButton } from "@seed-design/react";
import type { BuiltinSlashCommandResult, CompactResultInfo } from "@/hooks/useAgentSession";
import type { DeliveryRow } from "@/lib/answer-status/delivery";
import { SoundToggle } from "./SoundToggle";
import { LiveVoiceButton } from "./LiveVoiceButton";
import type { ModelRoleAssignment } from "@/lib/api-types";
import type { SlashCommandInfo } from "@/lib/omp-types";
import { clearDraft, getDraft, holdSubmittedAttachments, type SubmissionOutcome } from "@/lib/draft-store";
import { getClipboardFiles, type AttachedDocument } from "@/lib/document-attachments";
import type { AtQueryMatch } from "@/lib/file-fuzzy";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useI18n } from "@/hooks/useI18n";
import type { ThinkingCeiling } from "@/lib/thinking-ceiling";
import { MAIN_PRESETS, type MainPresetSelection } from "@/lib/hanse-resource-client";
import { UNKEYED_DRAFT_KEY, prepareQueuedSubmission, type AttachedImage } from "./chat-input/attachments";
import { dispatchSlashSubmission } from "./chat-input/slash-commands";
import { useAttachments } from "./chat-input/useAttachments";
import { useComposerDraft, type ChatInputHandle } from "./chat-input/useComposerDraft";
import { useCompletion } from "./chat-input/useCompletion";
import { ModelPicker, compareModelOptions, useModelPickerState, type ModelOption } from "./chat-input/ModelPicker";
import { AttachButton, CompactChip, FastChip, PresetChip, StopButton, StreamActions, SuperModeChip, ThinkingChip, ToolPresetChip } from "./chat-input/ComposerChips";
import { escapeLiteralMarker, isSuperModeEligible, prepareSuperModeSubmission } from "./chat-input/super-mode";
import { CompletionMenus } from "./chat-input/CompletionMenus";
import { ComposerNotices } from "./chat-input/ComposerNotices";
import { AttachmentTray } from "./chat-input/AttachmentTray";

export type { AttachedImage, ChatInputHandle };
export { prepareQueuedSubmission, dispatchSlashSubmission };
export { canRestoreUserMessage, getUserMessageDraftDocuments, getUserMessageDraftImages, getUserMessageText } from "./chat-input/attachments";
export { buildSlashCommandLayout } from "./chat-input/slash-commands";
export { prepareSuperModeSubmission } from "./chat-input/super-mode";
export { SUPER_MODE_INSTRUCTION, SUPER_MODE_MARKER, stripSuperModeHeader } from "../lib/harness-contracts/super-mode";
export { filterModelOptions } from "./chat-input/ModelPicker";
export { ModelErrorBanner, ModelScopeWarningBanner } from "./chat-input/ComposerNotices";
export { ComposerStartPlace, type StartPlaceProject } from "./chat-input/StartPlace";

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
  toolPreset?: "none" | "default" | "full";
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
  slashCommandsLoading?: boolean;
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
  /** Likely next message after a finished turn; shown in the empty composer and inserted (not sent) by Tab. */
  promptSuggestion?: string;
}

const COMPOSITION_END_ENTER_GRACE_MS = 100;

export const ChatInput = forwardRef<ChatInputHandle, Props>(function ChatInput({
  onSend, onAbort, onSteer, onFollowUp, isStreaming, model, isAutoModelSelection, modelNames, modelList, modelError, modelScopeWarnings, onModelChange,
  onMainPresetChange,
  mainPresetActiveAlias,
  modelRoles, onRoleModelChange, modelSwitching,
  onCompact, onAbortCompaction, isCompacting, compactError, compactResult, toolPreset, onToolPresetChange,
  thinkingLevel, effectiveThinkingLevel, thinkingCeiling, onThinkingLevelChange, availableThinkingLevels, thinkingLevelMap,
  fastMode = null, fastModeBusy = false, onFastModeToggle,
  retryInfo, deliveryRows = [], inputHistory = [], onRecallQueue, onRemoveQueuedMessage,
  slashCommands, slashCommandsLoading, onLoadSlashCommands,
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
  promptSuggestion,
}: Props, ref) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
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
  const lastCompositionEndAtRef = useRef(0);
  const valueRef = useRef(value);
  useLayoutEffect(() => { valueRef.current = value; });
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
    setSuperMode(false);
  }
  const restoreSuperMode = useCallback(() => setSuperMode(true), []);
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

  const clearInput = useCallback(() => {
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
  }, [clearDocuments, clearImages, draftKey, setAttachmentError, setSavedPromptOpen, setSavedPromptToken]);

  /**
   * Hands attachments to a send callback while their draft keeps listing them, until the callback
   * reports them accepted by the server or put back into a draft. An unclear outcome keeps them.
   */
  const sendHoldingAttachments = useCallback((documents: readonly AttachedDocument[] | undefined, send: () => unknown): void => {
    const release = holdSubmittedAttachments(draftKeyRef.current ?? UNKEYED_DRAFT_KEY, documents);
    const result = send();
    void Promise.resolve(result).then(
      (outcome) => release(outcome === "accepted" || outcome === "returned" ? outcome : undefined),
      () => undefined,
    );
  }, []);

  const handleSend = useCallback(async () => {
    const rawMessage = value.trim();
    const commandMessage = commandValue.trim();
    const msg = commandMessage.startsWith("/") || commandMessage.startsWith("!")
      ? commandMessage
      : rawMessage;
    if (!msg && !attachedImages.length && !readyDocuments.length) return;
    if (isStreaming || isExtractingDocument) return;
    onAudioUnlock?.();
    const images = attachedImages.length ? attachedImages : undefined;
    const documents = readyDocuments.length ? readyDocuments : undefined;
    if (msg.startsWith("/")) {
      const handled = await dispatchSlashSubmission(
        msg,
        slashCommands,
        onBuiltinCommand,
        (prompt) => sendHoldingAttachments(documents, () => onSend(escapeLiteralMarker(prompt), images, documents)),
        setAttachmentError,
        Boolean(images || documents),
        onLoadSlashCommands,
      );
      if (handled) clearInput();
      return;
    }
    clearInput();
    const submission = prepareSuperModeSubmission(msg, superMode, persistent);
    if (submission.consumed) setSuperMode(false);
    sendHoldingAttachments(documents, () => onSend(submission.message, images, documents));
  }, [
    value,
    commandValue,
    attachedImages,
    readyDocuments,
    isExtractingDocument,
    isStreaming,
    onBuiltinCommand,
    slashCommands,
    onLoadSlashCommands,
    onSend,
    clearInput,
    onAudioUnlock,
    sendHoldingAttachments,
    setAttachmentError,
    superMode,
    persistent,
  ]);

  const hasInputText = Boolean(value.trim());
  const canSend = !isExtractingDocument
    && (hasInputText || attachedImages.length > 0 || readyDocuments.length > 0);
  const canQueueStreamingMessage = canSend;
  // Touch screens have no Tab key: with an empty composer the send button inserts the suggestion instead.
  const canInsertSuggestion = Boolean(promptSuggestion) && !isStreaming && !canSend && !isExtractingDocument && value.length === 0;

  const sendQueued = useCallback(async (mode: "steer" | "followup") => {
    const rawMessage = value.trim();
    const commandMessage = commandValue.trim();
    const msg = commandMessage.startsWith("/") || commandMessage.startsWith("!")
      ? commandMessage
      : rawMessage;
    const submission = prepareQueuedSubmission(escapeLiteralMarker(msg), attachedImages, readyDocuments, isExtractingDocument);
    if (!submission) return;
    onAudioUnlock?.();
    const streamingBehavior = mode === "steer" ? "steer" : "followUp";
    if (msg.startsWith("/")) {
      const handled = await dispatchSlashSubmission(
        msg,
        slashCommands,
        onBuiltinCommand,
        (prompt) => {
          if (!onPromptWithStreamingBehavior) throw new Error("Cannot queue this command while the session is busy.");
          sendHoldingAttachments(submission.documents, () => onPromptWithStreamingBehavior(escapeLiteralMarker(prompt), streamingBehavior, submission.images, submission.documents));
        },
        setAttachmentError,
        Boolean(submission.images?.length || submission.documents?.length),
        onLoadSlashCommands,
      );
      if (handled) clearInput();
      return;
    }
    clearInput();
    if (mode === "steer" && onSteer) {
      sendHoldingAttachments(submission.documents, () => onSteer(submission.message, submission.images, submission.documents));
    } else if (mode === "followup" && onFollowUp) {
      sendHoldingAttachments(submission.documents, () => onFollowUp(submission.message, submission.images, submission.documents));
    }
  }, [
    value,
    commandValue,
    attachedImages,
    readyDocuments,
    isExtractingDocument,
    slashCommands,
    onLoadSlashCommands,
    onBuiltinCommand,
    onPromptWithStreamingBehavior,
    onSteer,
    onFollowUp,
    clearInput,
    onAudioUnlock,
    sendHoldingAttachments,
    setAttachmentError,
  ]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      const nativeEvent = e.nativeEvent;
      const recentlyComposed = Date.now() - lastCompositionEndAtRef.current < COMPOSITION_END_ENTER_GRACE_MS;
      const isComposing =
        isComposingRef.current ||
        nativeEvent.isComposing ||
        nativeEvent.keyCode === 229;

      if (e.key === "Enter" && !e.shiftKey && (isComposing || recentlyComposed)) {
        if (recentlyComposed) e.preventDefault();
        return;
      }

      if (historyMenuOpen && !isComposing) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setHistoryActiveIndex((i) => Math.min(Math.max(0, inputHistory.length - 1), i + 1));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setHistoryActiveIndex((i) => Math.max(0, i - 1));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setHistoryMenuOpen(false);
          return;
        }
        if ((e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) && inputHistory[historyActiveIndex]) {
          e.preventDefault();
          applyHistoryInput(inputHistory[historyActiveIndex]);
          return;
        }
      }
      if (savedPromptOpen && savedPromptToken && !isComposing) {
        if (savedPromptMenuRef.current?.handleKeyDown(e)) return;
      }

      if (slashMenuOpen && slashQuery !== null) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("down"));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("up"));
          return;
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("right"));
          return;
        }
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("left"));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setSlashMenuOpen(false);
          return;
        }
        if ((e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) && displayedSlashCommands[slashActiveIndex]) {
          e.preventDefault();
          applySlashCommand(displayedSlashCommands[slashActiveIndex]);
          return;
        }
      }

      // @ file menu — skip while composing so IME candidate navigation
      // (arrows/Enter/Tab) is never intercepted.
      if (atMenuOpen && atQuery !== null && !isComposing) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setAtActiveIndex((i) => Math.min(Math.max(0, atMatches.length - 1), i + 1));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setAtActiveIndex((i) => Math.max(0, i - 1));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setAtMenuOpen(false);
          return;
        }
        if ((e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) && atMatches[atActiveIndex]) {
          e.preventDefault();
          applyAtCompletion(atMatches[atActiveIndex]);
          return;
        }
      }

      if (e.key === "ArrowUp" && !isComposing && !isStreaming && inputHistory.length > 0 && value.trim().length === 0) {
        e.preventDefault();
        setSlashMenuOpen(false);
        setAtMenuOpen(false);
        setHistoryActiveIndex(inputHistory.length - 1);
        setHistoryMenuOpen(true);
        return;
      }

      // Esc stops the agent when no slash/@/history menu or IME composition is active.
      if (e.key === "Escape" && !isComposing && isStreaming && onAbort) {
        e.preventDefault();
        onAbort();
        return;
      }

      // Esc cancels a selected super mode while idle; the request text stays.
      if (e.key === "Escape" && !isComposing && !isStreaming && superMode) {
        e.preventDefault();
        setSuperMode(false);
        return;
      }

      // Tab puts the suggested next message into the empty composer without sending it.
      if (e.key === "Tab" && !e.shiftKey && !isComposing && !isStreaming && promptSuggestion && value.length === 0) {
        e.preventDefault();
        valueRef.current = promptSuggestion;
        setValue(promptSuggestion);
        return;
      }

      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        if (isStreaming && (onSteer || onFollowUp)) {
          // Default Enter sends as steer if available, else followup
          sendQueued(onSteer ? "steer" : "followup");
        } else {
          handleSend();
        }
      }
    },
    [isStreaming, onSteer, onFollowUp, onAbort, slashMenuOpen, slashQuery, displayedSlashCommands, slashActiveIndex, applySlashCommand, sendQueued, handleSend, getNextSlashIndex, atMenuOpen, atQuery, atMatches, atActiveIndex, applyAtCompletion, historyMenuOpen, inputHistory, historyActiveIndex, applyHistoryInput, value, savedPromptOpen, savedPromptToken, savedPromptMenuRef, setAtActiveIndex, setAtMenuOpen, setHistoryActiveIndex, setSlashActiveIndex, setSlashMenuOpen, promptSuggestion, superMode]
  );

  const handleInput = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
  }, []);

  // Explorer에서 복사한 파일은 clipboardData.files/items로 들어온다. 파일이 하나라도
  // 있으면 기본 텍스트 붙여넣기 대신 첨부 경로로 보내고, 지원하지 않는 형식은
  // processAttachmentFiles가 이름과 함께 오류로 알린다(조용히 버리지 않는다).
  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    const files = getClipboardFiles(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    void processAttachmentFiles(files);
  }, [processAttachmentFiles]);

  // Build model options: prefer modelList (has provider info), fallback to modelNames
  const modelOptions: ModelOption[] = (() => {
    if (modelList && modelList.length > 0) {
      return modelList.map((m) => ({ provider: m.provider, modelId: m.id, name: m.name })).sort(compareModelOptions);
    }
    return Object.entries(modelNames ?? {}).map(([modelId, name]) => ({
      provider: model?.provider ?? "unknown",
      modelId,
      name,
    })).sort(compareModelOptions);
  })();
  // 지금 자리 표시는 세션·새 대화가 실제로 고른 값에서만 나온다. 브라우저 전역 기억으로
  // 계정 자리를 메우지 않는다 — 같은 모델의 다른 계정(RIN·MIO)을 다른 세션에 잘못 표시한다.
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
    setControlsMenuOpen((open) => !open);
  }

  if (previousMobile !== isMobile) {
    setPreviousMobile(isMobile);
    if (!isMobile) {
      setControlsMenuOpen(false);
      setToolDropdownOpen(false);
    }
  }

  // 휴대폰에서는 액션 줄을 한 줄로 둔다. 아래 컨트롤은 그때 실행 옵션 안으로 옮겨 가고,
  // 실행 중에는 지시·후속 메시지가 비활성 모델 칩 자리로 내려가 입력란이 한 줄을 다 쓴다.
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
    <div
      className="chat-composer"
      style={{
        flexShrink: 0,
        background: "transparent",
        padding: "0 16px 8px",
      }}
    >
      {/* Hidden file input */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        style={{ display: "none" }}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          void processAttachmentFiles(files);
          e.target.value = "";
        }}
      />
      <div className="chat-column-cap" style={{ maxWidth: "var(--reading-measure)", margin: "0 auto" }}>
        <ComposerNotices
          modelError={modelError}
          modelScopeWarnings={modelScopeWarnings}
          deliveryRows={deliveryRows}
          onRecallQueue={onRecallQueue}
          onRemoveQueuedMessage={onRemoveQueuedMessage}
          retryInfo={retryInfo}
          compactResult={compactResult}
          compactError={compactError}
          attachmentError={attachmentError}
          setAttachmentError={setAttachmentError}
        />
        <AttachmentTray
          attachedImages={attachedImages}
          attachedDocuments={attachedDocuments}
          transcriptionDocuments={transcriptionDocuments}
          removeImage={attachments.removeImage}
          removeDocument={attachments.removeDocument}
          runTranscription={attachments.runTranscription}
          cancelTranscription={attachments.cancelTranscription}
          requestTranscriptionPlan={attachments.requestTranscriptionPlan}
        />

        {/* Main input */}
        <div ref={composerAnchorRef} style={{ position: "relative", minWidth: 0 }}>
          <CompletionMenus
            completion={completion}
            inputHistory={inputHistory}
            value={value}
            cwd={cwd}
            sessionTitle={sessionTitle}
            slashCommandsLoading={slashCommandsLoading}
          />
          {startPlace}
          {usageBand}
          <div
            className={`chat-composer-field${bashMode ? " is-bash" : ""}${isStreaming ? " is-streaming" : ""}`}
            style={{
              minWidth: 0,
              display: "flex",
              gap: 8,
              alignItems: "center",
              background: "var(--bg)",
              border: 0,
              borderRadius: "var(--seed-radius-r3)",
              padding: "10px 10px 10px 14px",
              transition: "background 0.15s",
            } as React.CSSProperties}
          >
          <textarea
            className="chat-composer-textarea"
            ref={textareaRef}
            aria-controls={savedPromptOpen ? "saved-prompt-menu" : undefined}
            aria-describedby={superMode ? superModeNoticeId : undefined}
            value={value}
            onChange={(e) => {
              valueRef.current = e.target.value;
              setValue(e.target.value);
              setHistoryMenuOpen(false);
              updateAtQuery(e.target.value, e.target.selectionStart);
            }}
            onSelect={(e) => {
              const el = e.currentTarget;
              updateAtQuery(el.value, el.selectionStart);
            }}
            onKeyDown={handleKeyDown}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              isComposingRef.current = false;
              lastCompositionEndAtRef.current = Date.now();
              const el = e.currentTarget;
              updateAtQuery(el.value, el.selectionStart);
            }}
            onInput={handleInput}
            onPaste={handlePaste}
            placeholder={
              isStreaming && (onSteer || onFollowUp)
                ? t("chat.steerPlaceholder")
                : isStreaming ? t("chat.agentPlaceholder")
                : promptSuggestion && !isMobile ? t("chat.promptSuggestionPlaceholder", { text: promptSuggestion })
                : promptSuggestion && canInsertSuggestion ? t("chat.promptSuggestionPlaceholderTouch", { text: promptSuggestion })
                : t("chat.messagePlaceholder")
            }
            rows={1}
            style={{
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
            }}
          />

          {isStreaming ? (isMobile ? null : (
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0, alignSelf: "flex-end" }}>
              {streamActions}
            </div>
          )) : (
            <button
              className="chat-composer-send"
              onClick={canInsertSuggestion ? () => {
                if (!promptSuggestion) return;
                valueRef.current = promptSuggestion;
                setValue(promptSuggestion);
              } : handleSend}
              disabled={!canSend && !canInsertSuggestion}
              aria-busy={isExtractingDocument || undefined}
              aria-label={canInsertSuggestion ? t("chat.insertSuggestion") : isMobile ? (superModeApplies ? t("chat.sendSuper") : t("chat.send")) : undefined}
              title={isExtractingDocument ? t("chat.attachExtractingWait") : undefined}
              style={{
                flexShrink: 0,
                alignSelf: "flex-end",
                display: "flex", alignItems: "center", justifyContent: "center", gap: 6,
                minWidth: isMobile ? 44 : undefined,
                padding: isMobile ? 0 : "7px 14px",
                background: canSend ? "var(--accent-soft)" : canInsertSuggestion ? "var(--bg-hover)" : "var(--bg-raised)",
                border: "none",
                borderRadius: "var(--radius-control)",
                color: canSend ? "var(--accent-hover)" : canInsertSuggestion ? "var(--text)" : "var(--text-dim)",
                cursor: canSend || canInsertSuggestion ? "pointer" : "not-allowed",
                fontSize: 13,
                fontWeight: 600,
                letterSpacing: "-0.01em",
                transition: "background 0.15s, color 0.15s",
              }}
            >
              {canInsertSuggestion ? (
                <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polyline points="11 2 11 8 3 8" />
                  <polyline points="6 5 3 8 6 11" />
                </svg>
              ) : (
                <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <line x1="2" y1="7" x2="11" y2="7" />
                  <polyline points="7.5 3 12 7 7.5 11" />
                </svg>
              )}
              {isMobile ? null : canInsertSuggestion ? t("chat.insertSuggestion") : superModeApplies ? t("chat.sendSuper") : t("chat.send")}
            </button>
          )}
          </div>
        </div>


        {/* Bash mode status label */}
        {bashMode && (
          <div className="text-xs px-2 py-1" style={{ color: bashExcluded ? "var(--text-muted)" : "var(--accent)", marginTop: 4 }}>
             {t("chat.shell")} · {bashExcluded ? t("chat.outputLocal") : t("chat.outputModel")}
          </div>
        )}

        {/* 슈퍼모드를 고른 동안 보내기 전에 무엇이 달라지는지 알린다. 해제는 칩, 이 줄의 단추, 입력란의 Esc로 한다. */}
        {superMode && (
          <div
            id={superModeNoticeId}
            role="status"
            className="text-xs px-2 py-1"
            style={{ display: "flex", alignItems: "flex-start", gap: 8, marginTop: 4, color: superModeApplies ? "var(--accent)" : "var(--text-muted)" }}
          >
            <div style={{ flex: 1, minWidth: 0 }}>
              {superModeApplies ? t("chat.superModeNotice")
                : isStreaming ? t("chat.superModeStreamingNotice") : t("chat.superModeCommandNotice")}
              {superModeApplies && (
                <div className="flex flex-wrap items-center gap-2 mt-1">
                  <button
                    type="button"
                    className={`composer-chip${persistent || manualPersistent ? " is-active" : ""}`}
                    aria-pressed={!!persistent || manualPersistent}
                    aria-describedby={`${superModeNoticeId}-persistent`}
                    disabled={!persistentProvider && !manualPersistent}
                    onClick={() => {
                      if (manualPersistent) setValue(value.trimStart().replace(/^\+persistent[ \t]*(?:\r?\n|$)/, ""));
                      else setPersistent(persistent ? undefined : persistentProvider);
                    }}
                    style={{ minHeight: 36, paddingInline: 10, opacity: persistentProvider || manualPersistent ? 1 : 0.6 }}
                  >
                    <span aria-hidden="true">∞</span> {t("chat.persistent")}
                    {(persistent || manualPersistent) && <span aria-hidden="true">✓</span>}
                  </button>
                  <span id={`${superModeNoticeId}-persistent`} style={{ flex: "1 1 160px", color: "var(--text-muted)" }}>
                    {attachedDocuments.length > 0 ? t("chat.persistentDocument")
                      : codexUnavailable ? t("chat.persistentUnavailable")
                      : manualPersistent && persistentProvider !== "openai-codex" ? t("chat.persistentMismatch")
                      : !persistentProvider ? t("chat.persistentModel")
                      : persistentProvider === "openai-codex" ? t("chat.persistentCodex")
                      : `${t("chat.persistentApi")} ${t("chat.persistentUsage")}`}
                    {attachedDocuments.length === 0 && (persistent || manualPersistent) && !value.trim().replace(/^\+persistent(?:\s|$)/, "").trim() && ` ${t("chat.persistentText")}`}
                  </span>
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => setSuperMode(false)}
              style={{ flexShrink: 0, background: "none", border: 0, padding: 0, color: "var(--text-muted)", cursor: "pointer", fontSize: 12, textDecoration: "underline" }}
            >
              {t("chat.superModeCancel")}
            </button>
          </div>
        )}


        {/* Bottom bar: attachment + model | run options + stop + voice.
            Session usage (context, limits, cache, tok/s) is the one-line band above the field.
            좁은 폭에서는 왼쪽 묶음이 줄어들어 한 줄에 들어간다. 왼쪽이 최소 내용 폭(44px 표적들과
            모델 칩 최소 44px)보다 좁아져야 할 때는 오른쪽 묶음이 둘째 줄로 내려간다. */}
        <div className="composer-action-bar" style={{
          marginTop: 8,
          display: "flex",
          alignItems: "center",
          gap: 6,
        }}>

          {/* LEFT: attach + model selector (idle) or steer/followup toggle (streaming) */}
          {/* 모바일에서는 basis 0으로 둔다. basis가 auto면 flex-wrap이 줄어들기 전의
              최대 폭으로 줄바꿈을 결정해 버려, 들어갈 수 있는데도 두 줄이 된다. 대신 최소 폭을
              min-content로 둬 줄바꿈 판정이 실제 최소 내용 폭을 본다. 0이면 오른쪽 묶음이 같은
              줄에 남고 왼쪽 버튼들이 서로 겹쳐 그려졌다(통화 중 라벨이 붙으면 거의 0까지 눌렸다). */}
          <div style={{ flex: isMobile ? "1 1 0%" : "0 0 auto", minWidth: isMobile ? "min-content" : 0, display: "flex", alignItems: "center", gap: 2 }}>
            {(!isMobile || !isStreaming) && attachButton}
            {/* Main 프리셋 — [프리셋][모델][추론] 묶음의 첫 칩. roster의 Main 후보를 한 번에 적용한다.
                라벨을 접은 모바일에서는 첨부·음성과 같은 정사각 아이콘 버튼이 된다. */}
            {!isMobile && presetControl}
            {/* Model selector — visible always, disabled while the session or switch is busy.
                모바일에서는 남는 공간을 채운다. width 0은 최소 내용 기여에서 모델 이름 폭을 빼고
                (실제 폭은 flex 1 1 0%가 정한다), minWidth 44는 다른 버튼과 같은 손가락 표적을 남긴다. */}
            {!(isMobile && isStreaming) && (modelOptions.length > 0 || currentName || modelError) && onModelChange && (
                <ModelPicker
                  picker={picker}
                  dropdownRef={dropdownRef}
                  modelDropdownPanelRef={modelDropdownPanelRef}
                  isMobile={isMobile}
                  isStreaming={isStreaming}
                  modelSwitching={modelSwitching}
                  model={model}
                  isAutoModelSelection={isAutoModelSelection}
                  modelOptions={modelOptions}
                  presetProvider={presetProvider}
                  currentName={currentName}
                  modelRoles={modelRoles}
                  onModelChange={onModelChange}
                  onRoleModelChange={onRoleModelChange}
                />
            )}
            {isMobile && isStreaming && (
              <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                {streamActions}
              </div>
            )}
            {/* 추론 강도 — 모델 chip 오른쪽의 제 칩. 「auto ≤ X」도 여기서 고른다. 휴대폰에서는 프리셋·빠른
                모드와 함께 실행 옵션 안으로 들어가고, 지금 값은 title/aria-label에 남는다. */}
            {!isMobile && thinkingControl}
            {!isMobile && fastControl}
            {!isMobile && superModeControl}
            {!isMobile && currentReasoningText && (
              <span style={{ flexShrink: 0, padding: "0 6px", fontSize: 12, color: "var(--text-muted)", whiteSpace: "nowrap" }}>
                {currentReasoningText}
              </span>
            )}
          </div>

          {/* RIGHT: one collapsed run-options group, then the always-reachable
              stop and voice controls. 둘째 줄로 내려가도 화면보다 넓으면 줄어든다 —
              줄어드는 것은 라이브 묶음의 상태 글자뿐이고 버튼은 그대로라 종료 버튼이 밖으로 밀리지 않는다. */}
          <div ref={controlsMenuRef} data-dismissible-layer={controlsMenuOpen || undefined}
            onKeyDown={(event) => {
              if (!controlsMenuOpen || event.key !== "Escape" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              event.stopPropagation();
              setToolDropdownOpen(false);
              setThinkingDropdownOpen(false);
              setControlsMenuOpen(false);
              event.currentTarget.querySelector("button")?.focus();
            }}
            style={{
            flex: "0 1 auto",
            minWidth: 0,
            display: "flex",
            alignItems: "center",
            justifyContent: "flex-end",
            position: "relative",
            marginLeft: "auto",
            gap: isMobile ? 4 : 2,
          }}>
            {/* 좁은 폭에서는 아이콘 버튼으로 바꾼다. 이 버튼이 글자 폭을 계속 차지하면
                액션 줄이 한 줄에 들어가지 못해 모델 이름 쪽이 먼저 잘려 나간다.
                이름은 title/aria-label에 그대로 남고 동작도 같다. */}
            {isMobile ? (
              <button
                type="button"
                className={`composer-icon-button${controlsMenuOpen ? " is-active" : ""}`}
                title={t("chat.moreControls")}
                aria-label={t("chat.moreControls")}
                aria-expanded={controlsMenuOpen}
                onClick={toggleControls}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <line x1="4" y1="7" x2="20" y2="7" /><line x1="4" y1="17" x2="20" y2="17" />
                  <circle cx="10" cy="7" r="2.2" /><circle cx="16" cy="17" r="2.2" />
                </svg>
              </button>
            ) : (
              <ActionButton
                type="button"
                variant="neutralWeak"
                size="small"
                layout="withText"
                title={controlsMenuOpen ? undefined : t("chat.moreControls")}
                aria-label={t("chat.moreControls")}
                aria-expanded={controlsMenuOpen}
                onClick={toggleControls}
              >
                {t("chat.moreControls")}
              </ActionButton>
            )}
            <div
              className="composer-run-options"
              role="group"
              aria-label={t("chat.moreControls")}
              style={{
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
              }}
            >
            {/* 휴대폰: 액션 줄을 한 줄로 두려고 프리셋·추론·빠른 모드(실행 중이면 첨부까지)가 여기로 온다. */}
            {isMobile && (
              <>
                {isStreaming && attachButton}
                {presetControl}
                {thinkingControl}
                {fastControl}
                {superModeControl}
              </>
            )}
            {!isStreaming && onToolPresetChange && (
              <ToolPresetChip
                toolDropdownRef={toolDropdownRef}
                toolDropdownOpen={toolDropdownOpen}
                setToolDropdownOpen={setToolDropdownOpen}
                isStreaming={isStreaming}
                toolPreset={toolPreset}
                onToolPresetChange={onToolPresetChange}
              />
            )}

            {!isStreaming && onCompact && (
              <CompactChip isCompacting={isCompacting} isStreaming={isStreaming} onCompact={onCompact} onAbortCompaction={onAbortCompaction} />
            )}
            {isMobile && soundControl}
            {/* 휴대폰에서는 바로 아래 실행 옵션 단추가 같은 일을 한다. 여기 두면 폭이 모자라 이 단추만 둘째 줄로 내려갔다. */}
            {controlsMenuOpen && !isMobile && (
              <button
                className="composer-icon-button is-active"
                type="button"
                 title={t("chat.collapseControls")}
                 aria-label={t("chat.collapseControls")}
                aria-expanded={true}
                onClick={() => {
                  setToolDropdownOpen(false);
                  setThinkingDropdownOpen(false);
                  setControlsMenuOpen(false);
                }}
                style={{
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
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = "var(--bg-selected)";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = "var(--bg-hover)";
                }}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            )}
            </div>

            {isStreaming && (
              <StopButton isMobile={isMobile} onAbort={onAbort} />
            )}

            <LiveVoiceButton
              sessionId={sessionId}
              onEnsureSession={onEnsureSession}
              onTranscriptPersisted={onLiveTranscriptPersisted}
            />

            {!isMobile && soundControl}
          </div>

        </div>

      </div>
    </div>
  );
});
