"use client";

import { useEffect, useState, useCallback, useMemo, useRef, type ReactNode } from "react";
import type { SessionInfo } from "@/lib/types";
import { isAgyId } from "@/lib/agy-chat";
import {
  PRIORITY_REFRESH_MS,
  buildPrioritySessionGroups,
  type NavigatorMode,
} from "@/lib/navigator-modes";
import {
  forgetSessions,
  isResultToCheck,
  markSessionOpened,
  parseResultReviewState,
  RESULT_REVIEW_STORAGE_KEY,
  mergeResultReviewStates,
  resultReviewToStore,
  type ResultReviewState,
} from "@/lib/result-review";
import { mergeProjectOrder, normalizeProjectKey, recentProjectPaths } from "@/lib/project-ordering";
import { useI18n } from "@/hooks/useI18n";
import { DirectoryPicker } from "./DirectoryPicker";
import { CloudProjectPicker } from "./CloudProjectPicker";
import { useTranslatorText } from "./translator/i18n";
import { missingSubdirectoryText, readWorktreeNotice, rememberWorktreeNotice, worktreeText, type SessionWorktreeNotice } from "@/lib/session-worktree/client";
import { useSessionBeside } from "./workspace/session-beside";
import { ArchivedSessionsSection } from "./session-sidebar/archived";
import { PiWebTitle } from "./session-sidebar/brand";
import { BulkClearDialog, type BulkClearScope } from "./session-sidebar/bulk-clear";
import { PriorityPanel, groupPriorityByState } from "./session-sidebar/priority-panel";
import { useProjectRegistry } from "./session-sidebar/project-registry";
import { ProjectGroup, TemporaryProjectsRow, buildProjectSections, type ProjectTreeView } from "./session-sidebar/project-tree";
import {
  loadUnreadSessionIds,
  saveUnreadSessionIds,
  sameIdSet,
  useRunningSessionPoll,
} from "./session-sidebar/session-activity";
import { type SessionListActions } from "./session-sidebar/session-row";
import { FavoriteSessionsSection } from "./session-sidebar/favorites";
import { forgetSessionMarks, toggleFavoriteSession, useFavoriteSessionIds } from "@/lib/session-marks";
import { useWorktrees } from "./session-sidebar/worktrees";

interface Props {
  selectedSessionId: string | null;
  optimisticSession?: SessionInfo | null;
  onSelectSession: (session: SessionInfo, isRestore?: boolean) => void;
  onNewSession?: (sessionId: string, cwd: string) => void;
  initialSessionId?: string | null;
  skipInitialProjectSelection?: boolean;
  onInitialRestoreDone?: () => void;
  refreshKey?: number;
  onSessionDeleted?: (sessionId: string) => void;
  /** A session left the list for the archive (also fired on restore, where the id is already gone from the shell). */
  onSessionArchived?: (sessionId: string) => void;
  selectedCwd?: string | null;
  onCwdChange?: (cwd: string | null, projectRoot?: string | null) => void;
  /** Fired when a session that is not currently selected stops running.
   *  The running snapshot has no outcome or Main identity, so consumers use a neutral tone. */
  onBackgroundTaskDone?: () => void;
  /** 「통역」 보기의 내용(안내 패널). 주어질 때만 보기 전환에 통역이 생긴다. */
  translatorPanel?: ReactNode;
  translatorActive?: boolean;
  /** The list's place (프로젝트 or 우선순위), chosen in the shell's rail. */
  navigatorMode?: NavigatorMode;
  /** Running, answer-waiting and unread sessions, for the rail badge, the phone top bar, the palette and the session tabs. */
  onActivityChange?: (activity: SessionActivity) => void;
}

export interface SessionActivity {
  running: number;
  /** Sessions whose run waits for the user's answer or approval (입력 필요). */
  waiting: readonly SessionInfo[];
  runningIds: ReadonlySet<string>;
  unreadIds: ReadonlySet<string>;
}

function sameSessionActivity(a: SessionActivity, b: SessionActivity): boolean {
  return a.running === b.running
    && sameIdSet(a.runningIds, b.runningIds)
    && sameIdSet(a.unreadIds, b.unreadIds)
    && a.waiting.length === b.waiting.length
    && a.waiting.every((session, index) => {
      const other = b.waiting[index];
      return session.id === other.id && session.name === other.name && session.firstMessage === other.firstMessage;
    });
}

export function SessionSidebar({ selectedSessionId, optimisticSession, onSelectSession, onNewSession, initialSessionId, skipInitialProjectSelection, onInitialRestoreDone, refreshKey, onSessionDeleted, onSessionArchived, selectedCwd: selectedCwdProp, onCwdChange, onBackgroundTaskDone, translatorPanel, translatorActive = false, navigatorMode = "projects", onActivityChange }: Props) {
  const { tt } = useTranslatorText();
  const { t, locale } = useI18n();
  const [allSessions, setAllSessions] = useState<SessionInfo[]>([]);
  const sessionsForDisplay = useMemo(
    () => (optimisticSession && !allSessions.some((session) => session.id === optimisticSession.id)
      ? [optimisticSession, ...allSessions]
      : allSessions),
    [allSessions, optimisticSession],
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedCwd, setSelectedCwd] = useState<string | null>(null);
  const [homeDir, setHomeDir] = useState<string>("");
  const [cloudProjects, setCloudProjects] = useState(false);
  const [projectFilter, setProjectFilter] = useState("");
  // navigatorMode comes from the rail (AppShell owns it and its stored value).
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(() => new Set());
  // Every project starts collapsed on each load: only a click in this view opens one, and nothing
  // - selecting a session, a finished answer, a refresh - opens one on the user's behalf.
  const [openProjects, setOpenProjects] = useState<Set<string>>(() => new Set());
  const [hoveredProject, setHoveredProject] = useState<string | null>(null);
  const [projectMenuOpen, setProjectMenuOpen] = useState<string | null>(null);
  const [showHiddenProjects, setShowHiddenProjects] = useState(false);
  // 임시·시스템 경로 프로젝트는 별도 그룹으로만 분리한다: 기본 접힘, 검색 중에는 결과를 노출한다.
  const [temporaryProjectsOpen, setTemporaryProjectsOpen] = useState(false);
  const [editingProjectAlias, setEditingProjectAlias] = useState<string | null>(null);
  const [projectAliasDraft, setProjectAliasDraft] = useState("");
  const [projectMutationError, setProjectMutationError] = useState<string | null>(null);
  const [customPathOpen, setCustomPathOpen] = useState(false);
  const [customPathError, setCustomPathError] = useState<string | null>(null);
  const [customPathValidating, setCustomPathValidating] = useState(false);
  // Worktree switcher state
  const worktrees = useWorktrees(selectedCwd, setSelectedCwd, refreshKey);
  const { worktreeState, currentWt, refreshWorktrees, resetWorktreeMenu } = worktrees;
  const [issueReference, setIssueReference] = useState("");
  const [issueBusy, setIssueBusy] = useState(false);
  const [issueError, setIssueError] = useState<string | null>(null);
  const issueRequestRef = useRef<{ issue: string; cwd: string; id: string } | null>(null);
  const wtDropdownRef = useRef<HTMLDivElement>(null);
  const projectAliasInputRef = useRef<HTMLInputElement>(null);
  const projectAliasCancelRef = useRef(false);
  const [sessionRefreshDone, setSessionRefreshDone] = useState(false);
  const [runningSessionIds, setRunningSessionIds] = useState<Set<string>>(() => new Set());
  // 사람 답(ask·승인)을 기다리며 멈춘 세션. 실행 중이지만 「확인할 결과」에 들고 줄에 「답 기다림」으로 보인다.
  const [waitingSessionIds, setWaitingSessionIds] = useState<Set<string>>(() => new Set());
  const [unreadSessionIds, setUnreadSessionIds] = useState<Set<string>>(() => loadUnreadSessionIds());
  // 즐겨찾기: the browser's favourite sessions (stored under the earlier 「고정」 key).
  const pinnedSessionIds = useFavoriteSessionIds();
  // 「확인할 결과」 필터: 세션마다 이 브라우저에서 마지막으로 연 때. 저장소는 hydration 뒤에 읽는다.
  const [resultReview, setResultReview] = useState<ResultReviewState | null>(null);
  const [reviewFilterOn, setReviewFilterOn] = useState(false);
  const previousRunningSessionIdsRef = useRef<Set<string>>(new Set());
  // Once polling has delivered a snapshot it is the source of truth for
  // running state; late /api/sessions responses must not overwrite it.
  const runningPollAuthoritativeRef = useRef(false);
  const sessionRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    let raw: string | null = null;
    try {
      raw = window.localStorage.getItem(RESULT_REVIEW_STORAGE_KEY);
    } catch {
      // 저장소를 못 쓰면 이 탭에서만 센다.
    }
    setResultReview(parseResultReviewState(raw, Date.now()));
    // 다른 탭이 연 세션도 이 탭의 판정에 바로 반영한다. 더할 것이 없으면 같은 객체라 다시 쓰지 않는다.
    const onStorage = (event: StorageEvent) => {
      if (event.key !== RESULT_REVIEW_STORAGE_KEY || event.newValue === null) return;
      const other = parseResultReviewState(event.newValue, Date.now());
      setResultReview((prev) => (prev ? mergeResultReviewStates(prev, other) : prev));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const { projectRegistry, projectRegistryLoaded, projectMutationBusy, applyProjectRegistryUpdates } = useProjectRegistry(refreshKey);
  useEffect(() => {
    if (!editingProjectAlias) return;
    projectAliasInputRef.current?.select();
  }, [editingProjectAlias]);


  const loadSessions = useCallback(async (showLoading = false, force = false) => {
    try {
      if (showLoading) setLoading(true);
      const res = await fetch(force ? "/api/sessions?force=1" : "/api/sessions", {
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json() as { sessions: SessionInfo[]; runningSessionIds?: string[] };
      setAllSessions(data.sessions);
      // Treat the fetched running set as an initial fallback only. Once the
      // lightweight poll is live, a slow session-list fetch cannot overwrite it.
      if (!runningPollAuthoritativeRef.current) {
        setRunningSessionIds(new Set(data.runningSessionIds ?? []));
      }
      setError(null);
      if (!showLoading) {
        setSessionRefreshDone(true);
        if (sessionRefreshTimerRef.current) clearTimeout(sessionRefreshTimerRef.current);
        sessionRefreshTimerRef.current = setTimeout(() => setSessionRefreshDone(false), 2000);
      }
    } catch (e) {
      setError(String(e));
    } finally {
      if (showLoading) setLoading(false);
    }
  }, []);

  // Local markers belong to a session's identity, so drop them only when the
  // session itself is deleted.
  const handleSessionDeleted = useCallback((sessionId: string) => {
    setUnreadSessionIds((current) => {
      if (!current.has(sessionId)) return current;
      const next = new Set(current);
      next.delete(sessionId);
      return next;
    });
    forgetSessionMarks([sessionId]);
    setResultReview((current) => current && forgetSessions(current, [sessionId]));
    onSessionDeleted?.(sessionId);
    void loadSessions();
  }, [loadSessions, onSessionDeleted]);

  // 일괄 삭제는 대화 기록을 실제로 지운다(숨김이 아니다). 화면의 실행 표시는 안내일 뿐이고,
  // 삭제 여부를 정하는 실행 여부 판정은 서버(DELETE ?skipRunning=1, 409)가 맡는다.
  const [bulkClearScope, setBulkClearScope] = useState<BulkClearScope | null>(null);
  const [bulkClearBusy, setBulkClearBusy] = useState(false);
  const [bulkClearError, setBulkClearError] = useState<string | null>(null);

  const closeBulkClear = useCallback(() => {
    if (bulkClearBusy) return;
    setBulkClearScope(null);
    setBulkClearError(null);
  }, [bulkClearBusy]);

  const runBulkClear = useCallback(async (targets: readonly SessionInfo[]) => {
    setBulkClearBusy(true);
    setBulkClearError(null);

    const deleted: string[] = [];
    const skippedRunning: string[] = [];
    const failed: string[] = [];
    for (const session of targets) {
      if (session.transient || isAgyId(session.id)) continue;
      try {
        const response = await fetch(`/api/sessions/${encodeURIComponent(session.id)}?skipRunning=1`, { method: "DELETE" });
        if (response.status === 409) {
          skippedRunning.push(session.id);
          continue;
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        deleted.push(session.id);
      } catch {
        failed.push(session.name?.trim() || session.id.slice(0, 8));
      }
    }

    if (skippedRunning.length > 0) {
      // 서버가 실행 중이라고 판정한 세션은 화면 표시에도 즉시 반영한다.
      runningPollAuthoritativeRef.current = true;
      setRunningSessionIds((current) => {
        if (skippedRunning.every((id) => current.has(id))) return current;
        const next = new Set(current);
        for (const id of skippedRunning) next.add(id);
        return next;
      });
    }

    if (deleted.length > 0) {
      const removed = new Set(deleted);
      const dropRemoved = (current: Set<string>) => {
        if (!deleted.some((id) => current.has(id))) return current;
        return new Set([...current].filter((id) => !removed.has(id)));
      };
      setUnreadSessionIds(dropRemoved);
      forgetSessionMarks(deleted);
      setResultReview((current) => current && forgetSessions(current, deleted));
      // 선택 중이던 세션이 사라지면 상위 화면이 스스로 정리하도록 알린다.
      for (const id of deleted) onSessionDeleted?.(id);
    }
    await loadSessions();
    setBulkClearBusy(false);
    if (failed.length > 0) {
      setBulkClearError(t("sidebar.clearSessionsFailed", { count: failed.length, names: failed.join(", ") }));
      return;
    }
    // 서버가 지켜낸 실행 중 세션이 남았으면 그 사실을 보여준 채로 창을 유지한다.
    if (skippedRunning.length > 0) return;
    setBulkClearScope(null);
  }, [loadSessions, onSessionDeleted, t]);

  // Bumped whenever a session is archived/restored so the Archived section
  // refetches; the main list simply reloads (archived rows are now hidden).
  const [archiveRefreshKey, setArchiveRefreshKey] = useState(0);
  const handleSessionArchived = useCallback((sessionId: string) => {
    setArchiveRefreshKey((k) => k + 1);
    loadSessions();
    onSessionArchived?.(sessionId);
  }, [loadSessions, onSessionArchived]);

  const initialLoadDone = useRef(false);
  useEffect(() => {
    const isFirst = !initialLoadDone.current;
    initialLoadDone.current = true;
    loadSessions(isFirst, !isFirst);
  }, [loadSessions, refreshKey]);


  useEffect(() => {
    if (navigatorMode !== "priority") return;
    const refreshPriority = () => {
      if (document.visibilityState === "visible") void loadSessions(false, true);
    };
    refreshPriority();
    const timer = window.setInterval(refreshPriority, PRIORITY_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [loadSessions, navigatorMode]);

  // The running poll hands over a new Set every 2.5s; the shell hears only real changes.
  const lastActivityRef = useRef<SessionActivity | null>(null);
  useEffect(() => {
    const activity: SessionActivity = {
      running: runningSessionIds.size,
      waiting: allSessions.filter((session) => waitingSessionIds.has(session.id)),
      runningIds: runningSessionIds,
      unreadIds: unreadSessionIds,
    };
    const last = lastActivityRef.current;
    if (last && sameSessionActivity(last, activity)) return;
    lastActivityRef.current = activity;
    onActivityChange?.(activity);
  }, [allSessions, onActivityChange, runningSessionIds, unreadSessionIds, waitingSessionIds]);

  // Persist unread markers so they survive a browser refresh before the user
  // has actually opened the completed session.
  useEffect(() => {
    saveUnreadSessionIds(unreadSessionIds);
  }, [unreadSessionIds]);

  useEffect(() => {
    if (!resultReview) return;
    try {
      const storage = window.localStorage;
      storage.setItem(RESULT_REVIEW_STORAGE_KEY, resultReviewToStore(storage.getItem(RESULT_REVIEW_STORAGE_KEY), resultReview, Date.now()));
    } catch {
      // ignore storage quota / privacy-mode errors
    }
  }, [resultReview]);

  const togglePinnedSession = toggleFavoriteSession;

  useRunningSessionPoll(runningPollAuthoritativeRef, setRunningSessionIds, setWaitingSessionIds);

  // The session open in the 옆 창 is on screen like the selected one: finishing there is not a
  // background completion and leaves nothing unread.
  const besideSessionId = useSessionBeside()?.besideSessionId ?? null;
  useEffect(() => {
    const previous = previousRunningSessionIdsRef.current;
    const completedInBackground = [...previous].filter((id) => !runningSessionIds.has(id) && id !== selectedSessionId && id !== besideSessionId);
    const newlyRunning = [...runningSessionIds].filter((id) => !previous.has(id));

    if (completedInBackground.length > 0 || newlyRunning.length > 0) {
      setUnreadSessionIds((prev) => {
        const next = new Set(prev);
        runningSessionIds.forEach((id) => next.delete(id));
        completedInBackground.forEach((id) => next.add(id));
        return next;
      });
    }
    const hasUnlistedRunningSession = newlyRunning.some(
      (id) => !allSessions.some((session) => session.id === id),
    );
    if (completedInBackground.length > 0 || hasUnlistedRunningSession) {
      loadSessions(false, true);
    }
    if (completedInBackground.length > 0) {
      onBackgroundTaskDone?.();
    }

    previousRunningSessionIdsRef.current = runningSessionIds;
  }, [runningSessionIds, selectedSessionId, besideSessionId, allSessions, loadSessions, onBackgroundTaskDone]);

  useEffect(() => {
    const onScreen = [selectedSessionId, besideSessionId].filter((id): id is string => id !== null);
    if (onScreen.length === 0) return;
    setUnreadSessionIds((prev) => {
      if (!onScreen.some((id) => prev.has(id))) return prev;
      const next = new Set(prev);
      onScreen.forEach((id) => next.delete(id));
      return next;
    });
  }, [selectedSessionId, besideSessionId]);

  // 열어 둔 세션은 본 것이다. 연 동안 활동이 늘어도(그 세션이 끝나도) 다시 남긴다.
  const selectedReviewSession = selectedSessionId
    ? sessionsForDisplay.find((session) => session.id === selectedSessionId)
    : undefined;
  const selectedActivity = selectedReviewSession?.conversationModified ?? selectedReviewSession?.modified;
  const resultReviewReady = resultReview !== null;
  useEffect(() => {
    if (!selectedSessionId || selectedActivity === undefined || !resultReviewReady) return;
    setResultReview((prev) => prev && markSessionOpened(prev, { id: selectedSessionId, modified: selectedActivity }, Date.now()));
  }, [selectedSessionId, selectedActivity, resultReviewReady]);

  useEffect(() => {
    fetch("/api/home").then((r) => r.json()).then((d: { home?: string; cloudProjects?: boolean }) => {
      if (d.home) setHomeDir(d.home);
      setCloudProjects(d.cloudProjects === true);
    }).catch(() => {});
  }, []);

  const restoredRef = useRef(false);

  /** Resolve the project root for a cwd from the freshest data available */
  const projectRootFor = useCallback((cwd: string | null): string | null => {
    if (!cwd) return null;
    if (worktreeState && worktreeState.forCwd === cwd) return worktreeState.projectRoot;
    // Any path in the loaded worktree list belongs to that project — covers
    // worktrees without sessions, so switching to them keeps the row mounted.
    if (worktreeState?.worktrees.some((w) => w.path === cwd)) return worktreeState.projectRoot;
    const match = sessionsForDisplay.find((s) => s.cwd === cwd);
    return match?.projectRoot ?? cwd;
  }, [worktreeState, sessionsForDisplay]);

  // Notify parent only when the effective cwd actually changes (not when
  // projectRootFor identity changes due to session/worktree refreshes).
  const lastNotifiedCwdRef = useRef<string | null>(null);
  useEffect(() => {
    if (lastNotifiedCwdRef.current === selectedCwd) return;
    lastNotifiedCwdRef.current = selectedCwd;
    onCwdChange?.(selectedCwd, projectRootFor(selectedCwd));
  }, [selectedCwd, onCwdChange, projectRootFor]);

  // Sync the worktree switcher to the selected session's cwd. Sessions of all
  // worktrees in a project share one list, so clicking a session from another
  // worktree should move the effective cwd there. Only fires when the prop
  // value changes, so a manual switcher change is not snapped back.
  const lastSyncedCwdPropRef = useRef<string | null>(null);
  useEffect(() => {
    if (selectedCwdProp && selectedCwdProp !== lastSyncedCwdPropRef.current) {
      lastSyncedCwdPropRef.current = selectedCwdProp;
      setSelectedCwd(selectedCwdProp);
    }
  }, [selectedCwdProp]);

  // Auto-select cwd and restore session from URL on first load
  useEffect(() => {
    if (allSessions.length === 0 || skipInitialProjectSelection) return;

    if (selectedCwd === null) {
      // If restoring a session, set cwd to match that session
      if (initialSessionId && !restoredRef.current) {
        restoredRef.current = true;
        const target = allSessions.find((s) => s.id === initialSessionId);
        if (target) {
          setSelectedCwd(target.cwd);
          onSelectSession(target, true);
          return;
        }
        // Session not found — notify parent so it can show the placeholder
        onInitialRestoreDone?.();
      }
      if (!projectRegistryLoaded) return;
      const registryByKey = new Map(projectRegistry.projects.map((entry) => [entry.key, entry]));
      const projects = mergeProjectOrder(allSessions.length > 0 ? recentProjectPaths(allSessions) : [], projectRegistry.projects)
        .filter((project) => !registryByKey.get(normalizeProjectKey(project))?.hidden);
      if (projects.length > 0) setSelectedCwd(projects[0]);
    }
  }, [allSessions, selectedCwd, initialSessionId, skipInitialProjectSelection, onSelectSession, onInitialRestoreDone, projectRegistry, projectRegistryLoaded]);

  const commitCustomPath = useCallback(async (candidate: string) => {
    const path = candidate.trim();
    if (!path || customPathValidating) return;

    setCustomPathValidating(true);
    setCustomPathError(null);
    try {
      const res = await fetch("/api/cwd/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: path }),
      });
      const data = await res.json().catch(() => ({})) as { cwd?: string; error?: string };
      if (!res.ok || data.error) {
        setCustomPathError(data.error ?? t("workspace.unable"));
        return;
      }
      const selectedPath = data.cwd ?? path;
      const projectKey = normalizeProjectKey(selectedPath);
      const registryEntry = projectRegistry.projects.find((entry) => entry.key === projectKey);
      if (registryEntry?.hidden === true) {
        try {
          await applyProjectRegistryUpdates([{
            key: projectKey,
            path: selectedPath,
            hidden: false,
          }]);
        } catch {
          // Displaying a validated project must not depend on metadata storage.
        }
      }
      setSelectedCwd(selectedPath);
      setCustomPathOpen(false);
    } catch {
      setCustomPathError(t("workspace.unable"));
    } finally {
      setCustomPathValidating(false);
    }
  }, [applyProjectRegistryUpdates, customPathValidating, projectRegistry.projects, t]);

  const handleCustomPathClick = useCallback(() => {
    setCustomPathOpen(true);
    setCustomPathError(null);
  }, []);

  // Close the project actions menu on outside click.
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (wtDropdownRef.current && !wtDropdownRef.current.contains(e.target as Node)) {
        setProjectMenuOpen(null);
        resetWorktreeMenu();
        setHoveredProject(null);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [resetWorktreeMenu]);

  // Clicking a session moves the effective cwd to that session's worktree.
  // Done on the click path (not via the selectedCwd prop sync) so it also
  // works when the prop value won't change — e.g. re-clicking the already
  // open session after manually switching worktrees.
  const handleSelectSessionFromList = useCallback((s: SessionInfo) => {
    if (s.cwd) setSelectedCwd(s.cwd);
    onSelectSession(s);
  }, [onSelectSession]);

  const handleNewSession = useCallback((project = selectedCwd) => {
    if (!project) return;
    // Generate a temporary UUID client-side — no backend call needed.
    // Pi will be spawned lazily when the user sends the first message.
    const tempId = typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
    setSelectedCwd(project);
    onNewSession?.(tempId, project);
  }, [selectedCwd, onNewSession]);

  const handleIssueSession = useCallback(async () => {
    const cwd = worktreeState?.projectRoot;
    const issue = issueReference.trim();
    if (!cwd || !issue || issueBusy) return;
    setIssueBusy(true);
    setIssueError(null);
    const prior = issueRequestRef.current;
    const createRequestId = prior?.issue === issue && prior.cwd === cwd ? prior.id
      : typeof crypto.randomUUID === "function" ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
    issueRequestRef.current = { issue, cwd, id: createRequestId };
    try {
      const response = await fetch("/api/agent/new", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd, issue, type: "ensure_session", createRequestId }),
      });
      const data = await response.json() as { sessionId?: string; cwd?: string; worktree?: SessionWorktreeNotice; error?: string };
      if (!response.ok || !data.sessionId || !data.cwd) throw new Error(data.error ?? `HTTP ${response.status}`);
      rememberWorktreeNotice(data.cwd, data.worktree);
      issueRequestRef.current = null;
      setIssueReference("");
      setSelectedCwd(data.cwd);
      refreshWorktrees();
      onSelectSession({ id: data.sessionId, cwd: data.cwd, projectRoot: cwd, path: "", created: new Date().toISOString(), modified: new Date().toISOString(), messageCount: 0, firstMessage: "(no messages)", transient: true });
    } catch (error) { setIssueError(error instanceof Error ? error.message : String(error)); }
    finally { setIssueBusy(false); }
  }, [worktreeState, issueReference, issueBusy, onSelectSession, refreshWorktrees]);

  // The priority view has no project context, so a session started from it runs in the
  // dated scratch folder that `/api/default-cwd` creates (and allow-lists) on demand.
  const [scratchSessionBusy, setScratchSessionBusy] = useState(false);
  const [scratchSessionError, setScratchSessionError] = useState<string | null>(null);
  const handleNewScratchSession = useCallback(async () => {
    setScratchSessionBusy(true);
    setScratchSessionError(null);
    try {
      const res = await fetch("/api/default-cwd", { method: "POST" });
      const data = await res.json().catch(() => ({})) as { cwd?: string; error?: string };
      if (!res.ok || !data.cwd) throw new Error(data.error ?? `HTTP ${res.status}`);
      handleNewSession(data.cwd);
    } catch (err) {
      setScratchSessionError(t("sidebar.newScratchSessionFailed", { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setScratchSessionBusy(false);
    }
  }, [handleNewSession, t]);

  const toggleProjectCollapsed = useCallback((project: string) => {
    setOpenProjects((current) => {
      const next = new Set(current);
      if (next.has(project)) next.delete(project);
      else next.add(project);
      return next;
    });
  }, []);

  const selectedProject = projectRootFor(selectedCwd);
  const selectedProjectKey = selectedProject === null ? null : normalizeProjectKey(selectedProject);
  const projectRegistryByKey = useMemo(
    () => new Map(projectRegistry.projects.map((entry) => [entry.key, entry])),
    [projectRegistry.projects],
  );
  const discoveredProjectPaths = recentProjectPaths(sessionsForDisplay);
  // 선택된 프로젝트가 이미 목록에 있으면 그대로 둔다. 표기만 다른 같은 폴더를 다시 넣으면
  // 정규화 키로 합쳐 둔 행이 하나 더 생긴다.
  if (selectedProject !== null) {
    const selectedKey = normalizeProjectKey(selectedProject);
    if (!discoveredProjectPaths.some((project) => normalizeProjectKey(project) === selectedKey)) {
      discoveredProjectPaths.unshift(selectedProject);
    }
  }
  const orderedProjectPaths = mergeProjectOrder(discoveredProjectPaths, projectRegistry.projects);
  const projectPaths = orderedProjectPaths.filter((project) => (
    showHiddenProjects || !projectRegistryByKey.get(normalizeProjectKey(project))?.hidden
  ));
  const hasHiddenProjects = orderedProjectPaths.some(
    (project) => projectRegistryByKey.get(normalizeProjectKey(project))?.hidden,
  );

  const resetProjectMenu = () => {
    setProjectMenuOpen(null);
    resetWorktreeMenu();
  };

  const handleProjectHidden = async (project: string, hidden: boolean) => {
    resetProjectMenu();
    try {
      await applyProjectRegistryUpdates([{ key: normalizeProjectKey(project), path: project, hidden }]);
      if (hidden && selectedProjectKey && selectedProjectKey === normalizeProjectKey(project)) {
        setSelectedCwd(null);
      }
      if (!hidden && !orderedProjectPaths.some((path) => (
        normalizeProjectKey(path) !== normalizeProjectKey(project)
        && projectRegistryByKey.get(normalizeProjectKey(path))?.hidden
      ))) {
        setShowHiddenProjects(false);
      }
    } catch {
      // Keep the current registry-backed row state when the update fails.
    }
  };

  const startProjectAliasEdit = (project: string) => {
    const alias = projectRegistryByKey.get(normalizeProjectKey(project))?.alias ?? "";
    projectAliasCancelRef.current = false;
    setProjectMutationError(null);
    setProjectAliasDraft(alias);
    setEditingProjectAlias(project);
    resetProjectMenu();
  };

  const commitProjectAliasEdit = async (project: string) => {
    if (projectAliasCancelRef.current) {
      projectAliasCancelRef.current = false;
      setEditingProjectAlias(null);
      return;
    }
    const alias = projectAliasDraft.trim();
    const currentAlias = projectRegistryByKey.get(normalizeProjectKey(project))?.alias ?? "";
    if (alias === currentAlias) {
      setEditingProjectAlias(null);
      return;
    }
    setProjectMutationError(null);
    try {
      await applyProjectRegistryUpdates([{
        key: normalizeProjectKey(project),
        path: project,
        alias: alias || null,
      }]);
      setEditingProjectAlias(null);
    } catch {
      setProjectMutationError(t("sidebar.projectUpdateFailed"));
    }
  };

  const handleMoveProject = async (project: string, delta: -1 | 1) => {
    if (projectFilter) return;
    const visibleIndex = projectPaths.indexOf(project);
    const targetIndex = visibleIndex + delta;
    if (visibleIndex < 0 || targetIndex < 0 || targetIndex >= projectPaths.length) return;

    const visibleProjects = new Set(projectPaths);
    const visibleSlots = orderedProjectPaths
      .map((path, index) => visibleProjects.has(path) ? index : -1)
      .filter((index) => index >= 0);
    const nextOrder = [...orderedProjectPaths];
    const sourceSlot = visibleSlots[visibleIndex];
    const targetSlot = visibleSlots[targetIndex];
    [nextOrder[sourceSlot], nextOrder[targetSlot]] = [nextOrder[targetSlot], nextOrder[sourceSlot]];
    resetProjectMenu();
    try {
      await applyProjectRegistryUpdates(nextOrder.map((path, order) => ({
        key: normalizeProjectKey(path),
        path,
        order,
      })));
    } catch {
      // Keep the current order when the update fails.
    }
  };

  // Per-project activity counts (running / unread) for the project rows, keyed
  // the same way as recentProjectPaths (normalized projectRoot ?? cwd). Small
  // data set — cheap to recompute.
  const projectActivity = useMemo(() => {
    const counts = new Map<string, { running: number; unread: number }>();
    for (const session of sessionsForDisplay) {
      const project = session.projectRoot ?? session.cwd;
      if (!project) continue;
      const key = normalizeProjectKey(project);
      let entry = counts.get(key);
      if (!entry) { entry = { running: 0, unread: 0 }; counts.set(key, entry); }
      if (runningSessionIds.has(session.id)) entry.running++;
      if (unreadSessionIds.has(session.id)) entry.unread++;
    }
    return counts;
  }, [sessionsForDisplay, runningSessionIds, unreadSessionIds]);
  const {
    sessionsByProject,
    normalizedProjectFilter,
    projectFilterActive,
    projectGroups,
    temporaryProjectGroups,
    temporaryProjectActivity,
    temporaryProjectsVisible,
    projectSections,
    ambiguousNames,
  } = buildProjectSections({
    sessionsForDisplay,
    projectPaths,
    projectRegistryByKey,
    pinnedSessionIds,
    projectFilter,
    selectedProjectKey,
    projectActivity,
    temporaryProjectsOpen,
  });
  const resultsToCheck = useMemo(
    () => (resultReview
      ? sessionsForDisplay.filter((session) => isResultToCheck(session, runningSessionIds, resultReview, waitingSessionIds))
      : []),
    [resultReview, runningSessionIds, sessionsForDisplay, waitingSessionIds],
  );
  // 「확인할 결과」를 켜면 같은 목록·묶음 그대로, 이미 걸러 온 세션만 개수 제한 없이 보인다. 이 목록에서
  // 눌러 연 세션은 확인한 것이 되지만, 다른 세션을 누를 때까지 그 줄을 남겨 눈앞에서 사라지지 않게 한다.
  const reviewFilterActive = reviewFilterOn && resultReview !== null;
  const [keptReviewId, setKeptReviewId] = useState<string | null>(null);
  const priorityGroups = useMemo(
    () => buildPrioritySessionGroups(
      reviewFilterActive
        ? sessionsForDisplay.filter((session) => (session.id === keptReviewId && !runningSessionIds.has(session.id)) || resultsToCheck.includes(session))
        : sessionsForDisplay,
      runningSessionIds,
      new Date(),
      locale,
      t("navigator.priority"),
      pinnedSessionIds,
      t("sessionMenu.favorites"),
      reviewFilterActive ? Infinity : undefined,
    ),
    [keptReviewId, locale, pinnedSessionIds, resultsToCheck, reviewFilterActive, runningSessionIds, sessionsForDisplay, t],
  );
  // The 우선순위 place groups by state, most urgent first: 입력 필요 (the run waits for the user's answer),
  // 실행 중, 확인할 결과, 고정, then 끝남 split by day. The data is the same running/waiting snapshot and
  // result-review state as before; only the grouping is drawn from it here.
  const priorityStateGroups = useMemo(
    () => groupPriorityByState(priorityGroups, resultsToCheck, runningSessionIds, waitingSessionIds, t),
    [priorityGroups, resultsToCheck, runningSessionIds, t, waitingSessionIds],
  );
  const selectSessionFromReview = useCallback((session: SessionInfo) => {
    setKeptReviewId(session.id);
    handleSelectSessionFromList(session);
  }, [handleSelectSessionFromList]);


  const showWorktreeSwitcher = Boolean(
    worktreeState?.isGit
    && worktreeState.isTopLevel
    && selectedCwd
    && selectedProject === worktreeState.projectRoot
  );
  const issueText = worktreeText[locale.startsWith("ko") ? "ko" : locale.startsWith("zh") ? "zh" : "en"];
  const worktreeNotice = readWorktreeNotice(selectedCwd);

  // 프로젝트 범위는 화면에 보이는 5개나 검색 결과가 아니라 그 프로젝트의 전체 세션이다.
  const bulkClearTargets: SessionInfo[] = (() => {
    if (!bulkClearScope) return [];
    const source = bulkClearScope.kind === "project"
      ? sessionsByProject.get(normalizeProjectKey(bulkClearScope.project)) ?? []
      : priorityGroups.flatMap((group) => group.sessions);
    const seen = new Set<string>();
    return source.filter((session) => {
      if (session.transient || isAgyId(session.id) || seen.has(session.id)) return false;
      seen.add(session.id);
      return true;
    });
  })();
  const bulkClearEligible = bulkClearTargets.filter((session) => !runningSessionIds.has(session.id));
  const countClearableSessions = (sessions: readonly SessionInfo[]) => {
    const seen = new Set<string>();
    for (const session of sessions) {
      if (session.transient || isAgyId(session.id) || runningSessionIds.has(session.id) || seen.has(session.id)) continue;
      seen.add(session.id);
    }
    return seen.size;
  };
  // 통역 보기는 프로젝트·우선 보기 위에 얹힌다. 그 두 보기의 선택(과 저장값)은 그대로 남아,
  // 통역에서 돌아오면 떠나기 전 보기로 돌아간다.
  const translatorOn = translatorPanel !== undefined && translatorActive;
  const ProjectPicker = cloudProjects ? CloudProjectPicker : DirectoryPicker;

  const handleSessionForked = useCallback((newSessionId: string, source: SessionInfo) => {
    void loadSessions(false, true);
    handleSelectSessionFromList({ ...source, id: newSessionId, name: undefined, transient: false });
  }, [handleSelectSessionFromList, loadSessions]);

  const sessionListActions = useMemo<SessionListActions>(() => ({
    onRenamed: () => { void loadSessions(); },
    onDeleted: handleSessionDeleted,
    onArchived: handleSessionArchived,
    onForked: handleSessionForked,
  }), [handleSessionArchived, handleSessionDeleted, handleSessionForked, loadSessions]);

  // 즐겨찾기 lists favourites above the projects; they also stay under their project.
  const favoriteSessions = useMemo(
    () => sessionsForDisplay.filter((session) => pinnedSessionIds.has(session.id)),
    [pinnedSessionIds, sessionsForDisplay],
  );
  const showFavorites = !loading && projectRegistryLoaded && !error && !normalizedProjectFilter;

  const projectTree: ProjectTreeView = {
    homeDir,
    selectedCwd,
    setSelectedCwd,
    selectedProjectKey,
    ambiguousNames,
    openProjects,
    toggleProjectCollapsed,
    expandedProjects,
    setExpandedProjects,
    normalizedProjectFilter,
    projectFilterActive,
    projectPaths,
    projectActivity,
    hoveredProject,
    setHoveredProject,
    projectMenuOpen,
    setProjectMenuOpen,
    wtDropdownRef,
    editingProjectAlias,
    setEditingProjectAlias,
    projectAliasDraft,
    setProjectAliasDraft,
    projectAliasInputRef,
    projectAliasCancelRef,
    startProjectAliasEdit,
    commitProjectAliasEdit,
    projectMutationBusy,
    projectRegistryByKey,
    handleMoveProject,
    handleProjectHidden,
    resetProjectMenu,
    worktrees,
    showWorktreeSwitcher,
    handleNewSession,
    sessionsByProject,
    countClearableSessions,
    bulkClearBusy,
    setBulkClearError,
    setBulkClearScope,
    selectedSessionId,
    runningSessionIds,
    unreadSessionIds,
    pinnedSessionIds,
    handleSelectSessionFromList,
    togglePinnedSession,
    sessionListActions,
  };

  return (
    // tabIndex -1: 탭 순서에 끼지 않되, 모달을 띄운 트리거가 메뉴와 함께
    // 사라졌을 때 초점을 돌려줄 수 있는 대상은 남겨 둔다.
    <div className="session-navigator" tabIndex={-1} style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden", outline: "none" }}>
      {customPathOpen && (
        <ProjectPicker
          busy={customPathValidating}
          error={customPathError}
          onCancel={() => {
            setCustomPathOpen(false);
            setCustomPathError(null);
          }}
          onSelect={(path) => void commitCustomPath(path)}
        />
      )}
      {bulkClearScope && (
        <BulkClearDialog
          scope={bulkClearScope}
          eligible={bulkClearEligible.length}
          runningExcluded={bulkClearTargets.length - bulkClearEligible.length}
          busy={bulkClearBusy}
          error={bulkClearError}
          onCancel={closeBulkClear}
          onConfirm={() => void runBulkClear(bulkClearEligible)}
        />
      )}


      <div
        className="session-navigator-header"
        style={{
          padding: "4px 10px",
          flexShrink: 0,
        }}
      >
        <div className="session-navigator-titlebar" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <PiWebTitle />
          {/* 12px: 모바일에서 두 아이콘 버튼의 확장된 터치 표적이 서로 겹치지 않는 간격. */}
          <div style={{ display: "flex", gap: 12 }}>
            {/* 옆 새로고침 버튼과 같은 계열의 아이콘 버튼. 의미는 title/aria-label이
                그대로 들고 있고, 기능·위치·비활성 조건은 바뀌지 않는다. */}
            <button
              className="navigator-icon-action"
              onClick={() => handleNewSession()}
              disabled={!selectedCwd}
              style={{
                display: "flex", alignItems: "center", justifyContent: "center",
                background: "var(--bg-hover)",
                border: 0,
                color: selectedCwd ? "var(--text-muted)" : "var(--text-dim)",
                cursor: selectedCwd ? "pointer" : "not-allowed",
                width: 32, height: 32,
                padding: 0,
                borderRadius: "var(--radius-control)",
                fontSize: 12,
                flexShrink: 0,
                transition: "background 0.12s, color 0.12s",
              }}
              title={selectedCwd ? t("sidebar.newSessionTitle", { path: selectedCwd }) : t("sidebar.selectProject")}
              aria-label={selectedCwd ? t("sidebar.newSessionTitle", { path: selectedCwd }) : t("sidebar.selectProject")}
              onMouseEnter={(event) => {
                if (!selectedCwd) return;
                event.currentTarget.style.background = "var(--bg-selected)";
                event.currentTarget.style.color = "var(--accent)";
              }}
              onMouseLeave={(event) => {
                event.currentTarget.style.background = "var(--bg-hover)";
                event.currentTarget.style.color = selectedCwd ? "var(--text-muted)" : "var(--text-dim)";
              }}
            >
              <svg width="14" height="14" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
                <line x1="6" y1="1" x2="6" y2="11" />
                <line x1="1" y1="6" x2="11" y2="6" />
              </svg>
            </button>
            <button
              className={`navigator-icon-action${sessionRefreshDone ? " is-success" : ""}`}
              onClick={() => loadSessions(false, true)}
              style={{
                display: "flex", alignItems: "center", justifyContent: "center",
                background: sessionRefreshDone ? "var(--success-soft)" : "var(--bg-hover)",
                border: 0,
                color: sessionRefreshDone ? "var(--success)" : "var(--text-muted)",
                cursor: "pointer",
                width: 32, height: 32,
                borderRadius: "var(--radius-control)",
                padding: 0,
                flexShrink: 0,
                transition: "background 0.3s, color 0.3s",
              }}
              onMouseEnter={(event) => {
                if (sessionRefreshDone) return;
                event.currentTarget.style.background = "var(--bg-selected)";
                event.currentTarget.style.color = "var(--accent)";
              }}
              onMouseLeave={(event) => {
                if (sessionRefreshDone) return;
                event.currentTarget.style.background = "var(--bg-hover)";
                event.currentTarget.style.color = "var(--text-muted)";
              }}
              title={t("sidebar.refresh")}
            >
              {sessionRefreshDone ? (
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="var(--success)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              ) : (
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                  <path d="M3 3v5h5" />
                </svg>
              )}
            </button>
          </div>
        </div>
        {showWorktreeSwitcher && (
          <form onSubmit={(event) => { event.preventDefault(); void handleIssueSession(); }} style={{ marginTop: 8 }}>
            <label htmlFor="session-issue" style={{ display: "block", fontSize: 12, color: "var(--text-muted)" }}>{issueText.issueLabel}</label>
            <div style={{ display: "flex", gap: 4, marginTop: 4 }}>
              <input id="session-issue" value={issueReference} disabled={issueBusy}
                onChange={(event) => { setIssueReference(event.target.value); setIssueError(null); }}
                placeholder={issueText.issuePlaceholder} aria-describedby={issueError ? "session-issue-error" : undefined}
                aria-invalid={Boolean(issueError)}
                style={{ minWidth: 0, flex: 1, padding: "6px 8px", fontSize: 12, background: "var(--bg)", color: "var(--text)", border: 0, borderRadius: "var(--radius-control)" }} />
              <button type="submit" disabled={issueBusy || !issueReference.trim()} title={issueText.issueStart} aria-label={issueText.issueStart}
                style={{ minWidth: 32, padding: "4px 8px", border: 0, borderRadius: "var(--radius-control)", background: "var(--bg-hover)", color: "var(--text)", cursor: issueBusy ? "wait" : "pointer" }}>
                {issueBusy ? "…" : "↵"}
              </button>
            </div>
            {issueBusy && <div role="status" style={{ fontSize: 12 }}>{issueText.issueBusy}</div>}
            {issueError && <div id="session-issue-error" role="alert" style={{ fontSize: 12, color: "var(--danger)", overflowWrap: "anywhere" }}>{issueError}</div>}
          </form>
        )}
        {(worktreeNotice || (currentWt && !currentWt.isMain)) && (
          <div role="status" title={selectedCwd ?? undefined} style={{ marginTop: 4, fontSize: 12, color: "var(--text-muted)", overflowWrap: "anywhere" }}>
            {worktreeNotice?.branch ?? currentWt?.branch}
            {worktreeNotice?.fallback && <div>{issueText.fallbackBase.replace("{branch}", worktreeNotice.base)}</div>}
            {worktreeNotice?.missingSubdirectory && <div>{missingSubdirectoryText[locale.startsWith("ko") ? "ko" : locale.startsWith("zh") ? "zh" : "en"].replace("{path}", worktreeNotice.missingSubdirectory)}</div>}
          </div>
        )}

      </div>
      {cloudProjects && !translatorOn && (
        <button type="button" className="navigator-cloud-project" onClick={handleCustomPathClick}
          style={{ margin: "10px 12px 0", minHeight: 44, flexShrink: 0, border: 0, borderRadius: "var(--radius-control)", background: "var(--bg)", color: "var(--text)", fontSize: 13, fontWeight: 600, cursor: "pointer" }}>
          {t("cloudProjects.launch")}
        </button>
      )}


      {/* The place itself is chosen in the shell's rail; the list only names it and carries its tools. */}
      <div className="navigator-mode-bar">
        <h2 className="navigator-place-title">
          {translatorOn ? tt("translator.tab") : navigatorMode === "projects" ? t("sidebar.projects") : t("navigator.priority")}
        </h2>
        <span className="navigator-mode-spacer" />
        {!translatorOn && navigatorMode === "projects" && (
          <button
            type="button"
            onClick={() => setShowHiddenProjects((show) => !show)}
            disabled={!hasHiddenProjects}
            title={t("sidebar.projectShowHidden")}
            aria-label={t("sidebar.projectShowHidden")}
            aria-pressed={showHiddenProjects}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              width: 26,
              height: 26,
              padding: 0,
              border: "none",
              borderRadius: "var(--radius-control)",
              background: showHiddenProjects ? "var(--bg-selected)" : "transparent",
              color: showHiddenProjects ? "var(--accent)" : "var(--text-dim)",
              cursor: hasHiddenProjects ? "pointer" : "default",
              opacity: hasHiddenProjects ? 1 : 0.45,
              flexShrink: 0,
            }}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z" />
              <circle cx="12" cy="12" r="2.5" />
              {!showHiddenProjects && <path d="m4 4 16 16" />}
            </svg>
          </button>
        )}
        {!translatorOn && navigatorMode === "projects" && (
          <button
            className="navigator-add-project"
            type="button"
            onClick={handleCustomPathClick}
            title={t("sidebar.addProject")}
            aria-label={t("sidebar.addProject")}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              width: 28,
              height: 28,
              padding: 0,
              border: "none",
              borderRadius: "var(--radius-control)",
              background: "var(--bg-hover)",
              color: "var(--text-muted)",
              cursor: "pointer",
              transition: "background 0.12s, color 0.12s",
            }}
            onMouseEnter={(event) => {
              event.currentTarget.style.background = "var(--bg-hover)";
              event.currentTarget.style.color = "var(--text)";
            }}
            onMouseLeave={(event) => {
              event.currentTarget.style.background = "var(--bg-hover)";
              event.currentTarget.style.color = "var(--text-muted)";
            }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2h7.5A2.5 2.5 0 0 1 21 9.5v7A2.5 2.5 0 0 1 18.5 19h-13A2.5 2.5 0 0 1 3 16.5v-9Z" />
              <path d="M15.5 10.5v5M13 13h5" />
            </svg>
          </button>
        )}
      </div>
      {translatorOn && translatorPanel}
      {!translatorOn && navigatorMode === "projects" && (
        <label className="navigator-search" style={{ position: "relative", display: "block", margin: "0 8px 8px" }}>
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            aria-hidden="true"
            style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", color: "var(--text-dim)", pointerEvents: "none" }}
          >
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <input
            className="navigator-search-input"
            type="search"
            value={projectFilter}
            onChange={(event) => setProjectFilter(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                setProjectFilter("");
                event.currentTarget.blur();
              }
            }}
            placeholder={t("sidebar.searchProjectsAndSessions")}
            aria-label={t("sidebar.searchProjectsAndSessions")}
            style={{
              width: "100%",
              height: 34,
              padding: "0 10px 0 32px",
              border: 0,
              borderRadius: "var(--radius-control)",
              outline: "none",
              background: "var(--bg-hover)",
              color: "var(--text)",
              fontFamily: "var(--font-mono)",
              fontSize: 11,
            }}
          />
        </label>
      )}

      {!translatorOn && navigatorMode === "projects" && (
      <div
        id="navigator-projects-panel"
        className="navigator-session-list"
        style={{ flex: "1 1 auto", overflowY: "auto", minHeight: 80, padding: "0 6px 10px" }}
      >
        {(loading || !projectRegistryLoaded) && (
          <div style={{ padding: "12px 8px", color: "var(--text-muted)", fontSize: 12 }}>
            {t("sidebar.loading")}
          </div>
        )}
        {error && (
          <div style={{ padding: "10px 8px", color: "var(--danger)", fontSize: 12 }}>
            {error}
          </div>
        )}
        {projectMutationError && (
          <div style={{ padding: "10px 8px", color: "var(--danger)", fontSize: 12 }}>
            {projectMutationError}
          </div>
        )}
        {!loading && projectRegistryLoaded && !error && projectGroups.length === 0 && (
          <div style={{ padding: "12px 8px", color: "var(--text-muted)", fontSize: 12 }}>
            {normalizedProjectFilter ? t("sidebar.noMatchingProjects") : t("sidebar.noSessions")}
          </div>
        )}
        {showFavorites && (
          <FavoriteSessionsSection
            sessions={favoriteSessions}
            selectedSessionId={selectedSessionId}
            runningSessionIds={runningSessionIds}
            unreadSessionIds={unreadSessionIds}
            onSelectSession={handleSelectSessionFromList}
            onToggleFavorite={togglePinnedSession}
            actions={sessionListActions}
          />
        )}
        {!loading && projectRegistryLoaded && !error && projectSections.map((entry) => (
          entry.kind === "temporary" ? (
            <TemporaryProjectsRow
              key="navigator-temporary-projects"
              temporaryProjectsVisible={temporaryProjectsVisible}
              temporaryProjectCount={temporaryProjectGroups.length}
              temporaryProjectActivity={temporaryProjectActivity}
              setTemporaryProjectsOpen={setTemporaryProjectsOpen}
            />
          ) : (
            <ProjectGroup key={entry.group.project} group={entry.group} tree={projectTree} />
          )
        ))}
      </div>
      )}

      {!translatorOn && navigatorMode === "priority" && (
        <PriorityPanel
          loading={loading}
          error={error}
          priorityGroups={priorityGroups}
          priorityStateGroups={priorityStateGroups}
          countClearableSessions={countClearableSessions}
          scratchSessionBusy={scratchSessionBusy}
          scratchSessionError={scratchSessionError}
          handleNewScratchSession={handleNewScratchSession}
          bulkClearBusy={bulkClearBusy}
          setBulkClearError={setBulkClearError}
          setBulkClearScope={setBulkClearScope}
          resultReview={resultReview}
          setResultReview={setResultReview}
          resultsToCheck={resultsToCheck}
          reviewFilterActive={reviewFilterActive}
          setReviewFilterOn={setReviewFilterOn}
          setKeptReviewId={setKeptReviewId}
          selectedSessionId={selectedSessionId}
          runningSessionIds={runningSessionIds}
          waitingSessionIds={waitingSessionIds}
          unreadSessionIds={unreadSessionIds}
          pinnedSessionIds={pinnedSessionIds}
          selectSessionFromReview={selectSessionFromReview}
          handleSelectSessionFromList={handleSelectSessionFromList}
          togglePinnedSession={togglePinnedSession}
          sessionListActions={sessionListActions}
        />
      )}

      {!translatorOn && (
        <ArchivedSessionsSection
          refreshKey={archiveRefreshKey}
          selectedSessionId={selectedSessionId}
          onSelectSession={handleSelectSessionFromList}
          onRestored={handleSessionArchived}
        />
      )}

    </div>
  );
}
