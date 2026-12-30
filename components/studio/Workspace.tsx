"use client";

import { useCallback, useImperativeHandle, useLayoutEffect, useMemo, useReducer, useRef, useState, type RefObject } from "react";
import type { StudioAction, StudioFrame } from "@/native/studio/bridge";
import type { SessionList } from "@/lib/session-list-client";
import type { SessionInfo } from "@/lib/types";
import { getDraft, insertDraftIfEmpty, nextDraftRecovery, rekeyDraft, restoreDraftSubmission, setDraft, uncertainRecovery } from "@/lib/draft-store";
import { normalizeProjectKey } from "@/lib/project-ordering";
import { stripSuperModeHeader } from "@/lib/harness-contracts/super-mode";
import { useI18n } from "@/hooks/useI18n";
import { usePhoneComposer } from "@/hooks/useIsMobile";
import { useSyncedDisplaySettings } from "@/hooks/useDisplaySettings";
import { freshUsageReports, type UsageSnapshotController } from "@/hooks/useUsageSnapshot";
import type { ChatInputHandle } from "../ChatInput";
import { canRestoreUserMessage, getUserMessageDraftDocuments, getUserMessageDraftImages, getUserMessageText } from "../chat-input/attachments";
import { useNewSessionQuotaGuard } from "../chat-input/NewSessionQuotaGuard";
import { useSessionListState } from "../session-sidebar/session-list-state";
import { useNewSession } from "../session-sidebar/new-session";
import { useProjectRegistry } from "../session-sidebar/project-registry";
import { useSelectedProject } from "../session-sidebar/selected-project";
import { StudioCanvas } from "./Canvas";
import { editDraft, StudioComposer, type Receipt } from "./composer";
import { conversation, liveRows, queuedLabel, rendererError, sessionKey, sessionRows, sessionTitle, toolLabel } from "./projection";
import { useCurrentWork } from "../answer-status/useCurrentWork";
import { useAnswerStatusText } from "../answer-status/i18n";
import { activityLabel, turnLead } from "../answer-status/status-labels";
import { useStudioCommands } from "./commands";
import { useStudioCompletion } from "./completion";
import { useStudioQuestions } from "./questions";
import { turnActivity, useStudioColors, useStudioInspector } from "./inspector";
import { useStudioPanels } from "./panels";
import { lazyView } from "../app-shell/lazy-view";
import { useChannel, type SessionChannel } from "./session";

const AttachmentShelf = lazyView(async () => (await import("./AttachmentShelf")).AttachmentShelf);
const PromptManager = lazyView(async () => (await import("./PromptManager")).PromptManager);
const ResponsePanels = lazyView(async () => (await import("./ResponsePanels")).ResponsePanels);

interface Props {
  source: SessionChannel;
  sessionList: SessionList;
  session: SessionInfo | null;
  pending: SessionInfo | null;
  draftCwd: string | null;
  activeCwd: string | null;
  initialSessionId: string | null;
  initialCwdStatus: string;
  skipInitialProjectSelection: boolean;
  onInitialRestoreDone: () => void;
  refreshKey: number;
  onCwdChange: (cwd: string | null, project?: string | null) => void;
  onOpen: (session: SessionInfo, restore?: boolean) => void;
  onNew: (id: string, cwd: string) => void;
  onBack: () => void;
  onTool: (id: string, entry?: string) => void;
  onBranch: (id: string) => void | Promise<void>;
  modalOpen?: boolean;
  onRecover: () => void;
  onBackgroundTaskDone: () => void;
  chatInputRef: RefObject<ChatInputHandle | null>;
  unlockAudio: () => void;
  usage: UsageSnapshotController;
  dark: boolean;
}

type ControllerProps = Omit<Props, "usage"> & { usage?: UsageSnapshotController };

function useStudioList(props: ControllerProps) {
  const { session, pending, draftCwd, sessionList, refreshKey, onNew, onOpen } = props;
  const activity = useSessionListState({
    sessionList, selectedSessionId: pending?.id ?? session?.id ?? null, optimisticSession: pending ?? session,
    navigatorMode: "priority", onBackgroundTaskDone: props.onBackgroundTaskDone,
  });
  const { allSessions, sessionsForDisplay, runningSessionIds, waitingSessionIds, unreadSessionIds, pinnedSessionIds } = activity;
  const { projectRegistry, projectRegistryLoaded } = useProjectRegistry(refreshKey);
  const [selectedCwd, setSelectedCwd] = useState<string | null>(null);
  useSelectedProject({
    selectedCwd, setSelectedCwd, selectedCwdProp: session?.cwd ?? draftCwd ?? props.activeCwd,
    onCwdChange: props.onCwdChange, worktreeState: null, allSessions, complete: sessionList.complete,
    sessionsForDisplay, initialSessionId: props.initialSessionId, skipInitialProjectSelection: props.skipInitialProjectSelection,
    onSelectSession: onOpen, onInitialRestoreDone: props.onInitialRestoreDone, projectRegistry, projectRegistryLoaded,
  });
  const start = useNewSession({ selectedCwd, setSelectedCwd, onNewSession: onNew, scratchScope: pending?.id ?? session?.id ?? draftCwd });
  const projects = useMemo(() => new Map(projectRegistry.projects.map(project => [project.key, project])), [projectRegistry]);
  const visible = useMemo(() => sessionsForDisplay.filter(row => row.id && (row.id === session?.id || row.id === pending?.id
    || (projectRegistryLoaded && !projects.get(normalizeProjectKey(row.projectRoot ?? row.cwd))?.hidden))),
    [session?.id, pending?.id, sessionsForDisplay, projects, projectRegistryLoaded]);
  const rows = useMemo(() => sessionRows(visible, { runningSessionIds, waitingSessionIds, unreadSessionIds, pinnedSessionIds }, projects),
    [visible, runningSessionIds, waitingSessionIds, unreadSessionIds, pinnedSessionIds, projects]);
  return { visible, rows, start, loading: activity.loading || !projectRegistryLoaded };
}

export function allowedLink(frame: StudioFrame, url: string) {
  if (url.length > 4096 || !/^https?:\/\//.test(url) || /[\s\u0000-\u001f\\<>"\ud800-\udfff]/u.test(url)) return false;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) return false;
  // Preserve balanced parentheses inside the destination; never grant a
  // prefix, embedded redirect target or a URL with unmatched delimiters.
  let depth = 0;
  for (const c of url) {
    if (c === "(") depth++;
    if (c === ")" && --depth < 0) return false;
  }
  if (depth) return false;
  return frame.messages.some(({ text }) => {
    for (let i = text.indexOf(url); i !== -1; i = text.indexOf(url, i + url.length)) {
      const end = i + url.length;
      if ((i === 0 || /[\s<"'(\[]/.test(text[i - 1])) && (end === text.length || /[\s>"')\]]/.test(text[end]))) return true;
    }
    return false;
  });
}

export function useStudioController(props: ControllerProps) {
  const { session, source, pending, draftCwd, activeCwd, onTool } = props;
  const { locale, t } = useI18n();
  const ko = locale === "ko";
  const phone = usePhoneComposer();
  const snapshot = useChannel(source);
  const { visible, rows, start, loading } = useStudioList(props);
  const cwd = session?.cwd ?? draftCwd ?? activeCwd;
  const draftKey = session?.id ?? (draftCwd ? `new:${draftCwd}` : null);
  const active = session ? sessionKey(session.id) : draftKey ? `draft:${source.key}` : null;
  // Do not even project the old model, queue or notices across a pane change.
  const state = active && (!session || session.id === snapshot?.activeSessionId) ? snapshot : null;
  const { hideThinkingBlock } = useSyncedDisplaySettings(cwd);
  const [composer, setComposer] = useState(() => ({ source, input: new StudioComposer(draftKey ?? "") }));
  let input = composer.input;
  if (composer.source !== source) {
    input = new StudioComposer(draftKey ?? "");
    setComposer({ source, input });
  }
  const [, refreshDraft] = useReducer((n: number) => n + 1, 0);
  const latest = useRef<SessionChannel | null>(source);
  const picker = useRef<HTMLInputElement>(null);
  const picking = useRef<SessionChannel | null>(null);
  const colors = useStudioColors();
  const manual = useRef<(() => void) | null>(null);
  const onAttachments = useCallback((files: File[]) => {
    if (!input.key || !files.length || input.uploading || latest.current !== source) return;
    input.queueFiles(files);
    refreshDraft();
  }, [input, source]);
  useLayoutEffect(() => {
    latest.current = source;
    if (draftKey && input.key !== draftKey) {
      if (input.key.startsWith("new:") && session) input.promote(draftKey);
      else input.reconnect(draftKey);
      refreshDraft();
    }
    return () => { latest.current = null; };
  }, [draftKey, input, source, session]);

  useImperativeHandle(props.chatInputRef, () => ({
    insertText(text) {
      if (!input.key) return;
      const before = getDraft(input.key)?.value ?? "";
      editDraft(input.key, before + (before && !before.endsWith(" ") ? " " : "") + text);
      input.syncEditor();
      refreshDraft();
    },
    insertIfEmpty(text, target = input.key) {
      if (target) insertDraftIfEmpty(target, text);
      if (target === input.key) input.syncEditor();
      refreshDraft();
    },
    rekeyDraft(previous, next) {
      if (previous === input.key) input.promote(next);
      else rekeyDraft(previous, next);
      refreshDraft();
    },
    restoreSubmission(text, images, documents, target = input.key) {
      const restored = stripSuperModeHeader(text);
      if (target === input.key && target) {
        input.restore(target, restored.text, images, documents, restored.superMode);
        input.syncEditor(undefined, true);
      } else if (target) {
        restoreDraftSubmission(target, restored.text, images, documents);
      }
      refreshDraft();
    },
    replaceMessage(message) {
      const draft = getDraft(input.key);
      if (!input.key || !canRestoreUserMessage(draft?.value ?? "", draft?.images.length ?? 0, 0, draft?.documents.length ?? 0)) return;
      const restored = stripSuperModeHeader(getUserMessageText(message));
      input.superMode = restored.superMode;
      setDraft(input.key, { value: restored.text, images: getUserMessageDraftImages(message), documents: getUserMessageDraftDocuments(message) });
      input.syncEditor();
      refreshDraft();
    },
    addAttachments: onAttachments,
  }), [input, onAttachments]);

  const busy = !!(state?.agentRunning || state?.bashRunning);
  const streaming = !!state?.streamState.isStreaming;
  const messages = state?.messages;
  const entries = state?.entryIds;
  const history = useMemo(() => conversation(messages ?? [], entries ?? [], busy, streaming, hideThinkingBlock, ko),
    [messages, entries, busy, streaming, hideThinkingBlock, ko]);
  const live = state ? liveRows(state, ko) : [];
  const queued = state ? [...state.queuedMessages.steering, ...state.queuedMessages.followUp]
    .map(queuedLabel) : [];
  const selected = state !== null;
  const transitioning = !!pending || props.initialCwdStatus === "validating" || (!!active && !selected);
  const blocked = transitioning || input.switching || input.uploading || !!state?.loading || !!state?.error || !!state?.modelSwitching || !!state?.isCompacting;
  const ready = selected && !blocked;
  const completions = useStudioCompletion(input, selected && !transitioning && !props.modalOpen ? draftKey : null, cwd, refreshDraft, t);
  const obscured = !!props.modalOpen || !!completions.menu;
  const responses = useStudioQuestions(state, source, !transitioning && !obscured);
  const modal = obscured || !!responses.panels?.custom;
  const canComplete = selected && !!draftKey && !transitioning && !modal && !state?.loading && !state?.error;
  const { question } = responses;
  const draft = draftKey ? getDraft(draftKey) : null;
  const attachments = (draft?.images.length ?? 0) + (draft?.documents.length ?? 0);
  const recovery = draftKey ? nextDraftRecovery(draftKey) : undefined;
  const model = state?.displayModel;
  const { st } = useAnswerStatusText();
  const { runActivity, stripRequest, stripFlow } = useCurrentWork(state, cwd ?? undefined);
  const open = !busy && stripRequest.start < 0 ? state?.compactedWork?.openRequest : null;
  const flow = open ? (entries?.at(-1) === open.throughEntryId ? open.summary.flow : null) : stripFlow;
  // Send translated status only, never the underlying commands or result bodies.
  const progress = transitioning || !state ? ""
    : runActivity ? activityLabel(runActivity, t, name => toolLabel(name, ko))
    : flow ? turnLead(flow, false, st) : "";
  const activity = useMemo(() => turnActivity(messages ?? [], cwd ?? undefined, ko), [messages, cwd, ko]);
  const catalog = useStudioCommands({ state, session, locale, active: !!active, visible, recovery,
    busy, blocked, queued: !!queued.length, hasProcess: history.hasProcess, superMode: input.superMode });
  const inspector = useStudioInspector(state, catalog, activity, freshUsageReports(props.usage), ko, progress);
  const reading = useStudioPanels({ source, active, session, state, cwd, transitioning, files: activity.files,
    overview: inspector.inspector, sessions: rows, tools: catalog.all, onTool, ko });
  const notice = state?.notices.findLast(item => !item.exiting && item.type === "error");
  useLayoutEffect(() => {
    // Keep the SDK's actionable explanation after its transient toast expires.
    if (notice) input.commandError = rendererError(notice.message);
  }, [input, notice]);
  let problem: string | undefined;
  if (!active && (props.initialCwdStatus === "error" || start.scratchSessionError)) {
    problem = ko ? "폴더를 열 수 없습니다. 프로젝트에서 다른 폴더를 선택해 주세요." : "Couldn’t open the folder. Choose another in Projects.";
  } else if (state?.error || props.sessionList.error) {
    problem = ko ? "대화를 불러오지 못했습니다. 새로 고침을 눌러 주세요." : "Couldn’t load the conversation. Try reloading.";
  } else if (responses.error || state?.extensionResponse?.status === "failed" || notice || input.commandError || state?.modelError) {
    const raw = responses.error || state?.extensionResponse?.error || notice?.message || input.commandError || state?.modelError;
    problem = raw ? rendererError(raw) : ko ? "요청에 실패했습니다. 작업 도구에서 확인하세요." : "The request failed. Check the workspace for details.";
  }
  const uncertain = uncertainRecovery(recovery);
  if (uncertain) {
    const warning = ko ? "이전 요청이 이미 전송됐을 수 있습니다. 다시 보내기 전에 대화를 확인하세요."
      : "Your previous message may already have arrived. Check the conversation before sending it again.";
    problem = problem ? `${warning}\n${problem}` : warning;
  }
  const status = attachments ? (ko ? `첨부 파일 ${attachments}개` : `Attachments: ${attachments}`)
    : state?.isCompacting ? t("chat.runStatus.compacting") : question ? (ko ? "입력 필요" : "Input needed")
    : busy ? progress || (ko ? "실행 중" : "Running") : undefined;
  const frame: StudioFrame = {
    title: "CUELO", locale, dark: props.dark, ...colors, ...inspector,
    ...(input.superMode ? { mode: ko ? "슈퍼모드 · 다음 요청" : "Super mode · next prompt" } : {}),
    active, sessions: rows, messages: selected ? (live.length ? history.rows.concat(live) : history.rows) : [],
    heading: session ? sessionTitle(session) : draftCwd ? (ko ? "새 대화" : "New conversation") : (ko ? "세션" : "Sessions"),
    context: progress && cwd ? `${progress} · ${cwd}` : progress || cwd || undefined,
    ...(problem ? { error: problem } : {}),
    ...(uncertain ? { recovery: { label: ko ? "요청 확인" : "Review message", tool: `recover:${recovery}` } } : {}),
    loading: transitioning || !!state?.loading || (!active && loading) || start.scratchSessionBusy,
    status: responses.loading ? t("chat.responseSending") : completions.notice ?? status,
    canComplete, completion: canComplete ? completions.reply : undefined, escapeStops: !modal,
    escapeTool: !modal && !busy && input.superMode && catalog.commands.has("super") ? "super" : undefined,
    // During a swap only the compare-and-set patch may populate an empty
    // editor: the initial-draft path does not acknowledge its replacement.
    ...(draft?.value && !input.openingDraft ? { draft: draft.value } : {}),
    ...(input.key === draftKey && input.patch ? { draftPatch: input.patch } : {}),
    placeholder: t(busy ? (phone ? "chat.mobileQueuePlaceholder" : "chat.steerPlaceholder") : "chat.messagePlaceholder"),
    touch: phone, steerOnEnter: !phone, canSteer: ready && !!state?.agentRunning, canSendFiles: ready && attachments > 0,
    ...(model ? { model: model.modelId } : {}),
    running: busy || !!state?.isCompacting,
    canStop: !!state && !transitioning && (busy || state.isCompacting),
    canSend: ready, canQueue: ready && !!state?.agentRunning,
    queued, question, tools: reading.tools, inspector: reading.inspector,
  };

  const openWorkspace = () => onTool("workspace");
  const onAction = (action: StudioAction, takeDraft?: () => void): Promise<Receipt> | void => {
    if (modal && action.type !== "draft") {
      if (action.type === "send") return Promise.resolve({ ticket: action.ticket, ok: false, error: ko ? "열린 창을 닫아 주세요." : "Close the dialog first." });
      return;
    }
    if (action.type === "open") {
      if (latest.current !== source) return;
      const target = visible.find(row => sessionKey(row.id) === action.key);
      if (target) props.onOpen(target);
      return;
    }
    if (action.key !== (active ?? "") || latest.current !== source) {
      if (action.type === "send") return Promise.resolve({ ticket: action.ticket, ok: false, error: ko ? "대화가 바뀌었습니다." : "Conversation changed." });
      return;
    }
    switch (action.type) {
      case "back": if (active) props.onBack(); return;
      case "new":
        if (start.scratchSessionBusy || transitioning) return;
        if (cwd) start.handleNewSession(cwd);
        else void start.handleNewScratchSession();
        return;
      case "reload":
        input.commandError = undefined;
        refreshDraft();
        void props.sessionList.refresh(true);
        if (state?.error) props.onRecover();
        else if (session && state) void state.refreshLiveTranscript(session.id);
        return;
      case "focus": return; // Rune owns keyboard focus; browser visibility drives SDK recovery.
      case "complete":
        if (canComplete && state) completions.complete(action, state, session?.name);
        return;
      case "dismissFiles": completions.dismissFiles(action.ticket); return;
      case "pick":
        if (canComplete) completions.pick(action);
        return;
      case "draft":
        if (active && input.key) {
          const patch = input.patch;
          input.edited(action.text);
          if (!patch || action.text !== patch.after) completions.edited(action.text);
          if (patch) refreshDraft();
        }
        return;
      case "send": {
        if (!state || !ready || !draftKey) return Promise.resolve({ ticket: action.ticket, ok: false, error: ko ? "대화를 확인해 주세요." : "Check the active conversation." });
        props.unlockAudio();
        completions.invalidate();
        input.commandError = undefined;
        const armed = input.superMode;
        const result = input.send(action, state, () => latest.current === source, ko, takeDraft);
        if (attachments || armed !== input.superMode) refreshDraft();
        return result.then(receipt => {
          if (latest.current === source) refreshDraft();
          return receipt;
        });
      }
      case "stop":
        if (!state || !frame.canStop) return;
        if (state.isCompacting && !busy) void state.handleAbortCompaction();
        else void state.handleAbort();
        return;
      case "answer": return responses.answer(action);
      case "tool": {
        if (reading.activate(action.id)) return;
        if (!catalog.commands.has(action.id)) return;
        if (recovery && action.id === `recover:${recovery}`) {
          if (!ready || !draftKey || draftKey !== input.key || !input.recover(recovery)) return;
          completions.invalidate();
          refreshDraft();
          return;
        }
        if (action.id === "attach") { picking.current = source; picker.current?.click(); return; }
        const project = catalog.projects.get(action.id);
        if (project) { start.handleNewSession(project); return; }
        const select = catalog.handlers.get(action.id);
        if (action.id !== "super" && !select) { onTool(action.id); return; }
        if (!state || !ready || input.switching || input.uploading || source.agent.read() !== state) return;
        if (action.id === "super") { input.superMode = !input.superMode; refreshDraft(); return; }
        if (!select) return;
        input.commandError = undefined;
        input.switching = true;
        refreshDraft();
        void (async () => {
          try {
            await select({ state, branch: props.onBranch, manual: () => manual.current?.() });
          } catch (error) {
            input.commandError = rendererError(error instanceof Error ? error.message : String(error));
          } finally {
            input.switching = false;
            if (latest.current === source) refreshDraft();
          }
        })();
        return;
      }
      case "detail": {
        if (!frame.messages.some(row => row.detail === action.id)) return;
        if (action.id === "process") reading.activate("log");
        else if (history.details.has(action.id)) onTool("messages", history.details.get(action.id));
        return;
      }
      case "link":
        if (allowedLink(frame, action.url)) window.open(action.url, "_blank", "noopener,noreferrer");
        return;
    }
  };

  const acceptFiles = (files: File[]) => {
    if (files.length && picking.current === source && latest.current === source) onAttachments(files);
    picking.current = null;
  };
  const reconnect = () => {
    completions.invalidate();
    input.reconnect();
    refreshDraft();
  };
  return { frame, onAction, openWorkspace, reconnect, picker, acceptFiles, manual,
    revealInspector: reading.focus,
    panels: responses.panels,
    onFiles: ready && !modal ? onAttachments : undefined,
    manager: completions.menu ? { prompt: completions.menu, replace: completions.replace, close: completions.close, cwd, title: session?.name } : null,
    media: draftKey && (input.showFiles || attachments) ? { input, refresh: refreshDraft } : null,
    quota: state && draftCwd && !session ? { eligible: ready && !busy && !state.activeSessionId } : null };
}

export function StudioWorkspace(props: Props) {
  const { frame, onAction, openWorkspace, reconnect, picker, acceptFiles, quota, media, manual, onFiles, manager, panels, revealInspector } = useStudioController(props);
  return <>
    <div style={{ display: "contents" }} inert={!!panels?.custom}>
      <StudioCanvas frame={frame} onAction={onAction} openWorkspace={openWorkspace} reconnect={reconnect} onFiles={onFiles} revealInspector={revealInspector} />
    </div>
    {panels && <ResponsePanels key={props.source.key} {...panels} />}
    {manager && <PromptManager {...manager} />}
    <input ref={picker} hidden type="file" multiple onChange={event => {
      const files = Array.from(event.currentTarget.files ?? []);
      event.currentTarget.value = "";
      acceptFiles(files);
    }} />
    {media && <AttachmentShelf key={`${props.source.key}:${media.input.mediaGeneration}`} {...media} sessionId={props.session?.id} />}
    {quota && <StudioQuota key={props.source.key} source={props.source} usage={props.usage} eligible={quota.eligible} manualRef={manual} />}
  </>;
}

function StudioQuota({ source, usage, eligible, manualRef }: { source: SessionChannel; usage: UsageSnapshotController; eligible: boolean; manualRef: RefObject<(() => void) | null> }) {
  const state = useChannel(source);
  const select = useCallback<Parameters<typeof useNewSessionQuotaGuard>[0]["select"]>((preset, automatic) => {
    const current = source.agent.read();
    return current ? current.handleMainPresetChange(preset, automatic) : Promise.resolve(false);
  }, [source]);
  const { banner, manual } = useNewSessionQuotaGuard({ eligible, provider: state?.displayModel?.provider, modelId: state?.displayModel?.modelId,
    automaticModel: !!state?.isAutoModelSelection, usage, select });
  useImperativeHandle(manualRef, () => manual, [manual]);
  return banner ? <div className="studio-quota">{banner}</div> : null;
}
