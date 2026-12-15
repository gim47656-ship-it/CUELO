"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from "react";
import type { SessionInfo } from "@/lib/types";
import type { SessionList } from "@/lib/session-list-client";
import { PRIORITY_REFRESH_MS, type NavigatorMode } from "@/lib/navigator-modes";
import {
  forgetSessions,
  markSessionOpened,
  parseResultReviewState,
  RESULT_REVIEW_STORAGE_KEY,
  mergeResultReviewStates,
  resultReviewToStore,
  type ResultReviewState,
} from "@/lib/result-review";
import { useSessionBeside } from "../workspace/session-beside";
import type { SessionActivity } from "../SessionSidebar";
import {
  loadPinnedSessionIds,
  loadUnreadSessionIds,
  savePinnedSessionIds,
  saveUnreadSessionIds,
  useRunningSessionPoll,
} from "./session-activity";

function loadResultReview() {
  if (typeof window === "undefined") return null;
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(RESULT_REVIEW_STORAGE_KEY);
  } catch {
    // Storage can be blocked; keep this tab's review state in memory.
  }
  return parseResultReviewState(raw, Date.now());
}

/**
 * The session list and everything derived from it per browser: the fetched list, the running / waiting
 * snapshot (the lightweight poll is authoritative once it has delivered), unread and pinned markers, and
 * the result-review record.
 */
export function useSessionListState({
  optimisticSession,
  selectedSessionId,
  sessionList,
  navigatorMode,
  onSessionDeleted,
  onBackgroundTaskDone,
  onActivityChange,
}: {
  optimisticSession: SessionInfo | null | undefined;
  selectedSessionId: string | null;
  sessionList: SessionList;
  navigatorMode: NavigatorMode;
  onSessionDeleted?: (sessionId: string) => void;
  onBackgroundTaskDone?: () => void;
  onActivityChange?: (activity: SessionActivity) => void;
}) {
  const { sessions: allSessions, pending, error, refresh, runningSessionIds: initialRunning } = sessionList;
  const sessionsForDisplay = useMemo(
    () => (optimisticSession && !allSessions.some((session) => session.id === optimisticSession.id)
      ? [optimisticSession, ...allSessions]
      : allSessions),
    [allSessions, optimisticSession],
  );
  const loading = pending && allSessions.length === 0;
  const [sessionRefreshDone, setSessionRefreshDone] = useState(false);
  const [polledRunning, setPolledRunning] = useState<Set<string> | null>(null);
  const runningSessionIds = useMemo(() => polledRunning ?? new Set(initialRunning), [polledRunning, initialRunning]);
  const setRunningSessionIds = useCallback((action: SetStateAction<Set<string>>) => {
    setPolledRunning(prev => typeof action === "function" ? action(prev ?? runningSessionIds) : action);
  }, [runningSessionIds]);
  // 사람 답(ask·승인)을 기다리며 멈춘 세션. 실행 중이지만 「확인할 결과」에 들고 줄에 「답 기다림」으로 보인다.
  const [waitingSessionIds, setWaitingSessionIds] = useState<Set<string>>(() => new Set());
  const [unreadSessionIds, setUnreadSessionIds] = useState<Set<string>>(() => loadUnreadSessionIds());
  const [pinnedSessionIds, setPinnedSessionIds] = useState(loadPinnedSessionIds);
  const [resultReview, setResultReview] = useState<ResultReviewState | null>(loadResultReview);
  const previousRunningSessionIdsRef = useRef<Set<string>>(new Set());
  // Once polling has delivered a snapshot it is the source of truth for
  // running state; late /api/sessions responses must not overwrite it.
  const runningPollAuthoritativeRef = useRef(false);
  useEffect(() => {
    // 다른 탭이 연 세션도 이 탭의 판정에 바로 반영한다. 더할 것이 없으면 같은 객체라 다시 쓰지 않는다.
    const onStorage = (event: StorageEvent) => {
      if (event.key !== RESULT_REVIEW_STORAGE_KEY || event.newValue === null) return;
      const other = parseResultReviewState(event.newValue, Date.now());
      setResultReview((prev) => (prev ? mergeResultReviewStates(prev, other) : prev));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const loadSessions = useCallback((_showLoading?: boolean, force = false) => refresh(force), [refresh]);

  // Local markers belong to a session's identity, so drop them only when the
  // session itself is deleted.
  const handleSessionDeleted = useCallback((sessionId: string) => {
    setUnreadSessionIds((current) => {
      if (!current.has(sessionId)) return current;
      const next = new Set(current);
      next.delete(sessionId);
      return next;
    });
    setPinnedSessionIds((current) => {
      if (!current.has(sessionId)) return current;
      const next = new Set(current);
      next.delete(sessionId);
      return next;
    });
    setResultReview((current) => current && forgetSessions(current, [sessionId]));
    onSessionDeleted?.(sessionId);
    void loadSessions();
  }, [loadSessions, onSessionDeleted]);

  // Bumped whenever a session is archived/restored so the Archived section
  // refetches; the main list simply reloads (archived rows are now hidden).
  const [archiveRefreshKey, setArchiveRefreshKey] = useState(0);
  const handleSessionArchived = useCallback(() => {
    setArchiveRefreshKey((k) => k + 1);
    loadSessions();
  }, [loadSessions]);

  const loaded = !pending && !error;
  const [hasLoaded, setHasLoaded] = useState(loaded);
  const [wasLoaded, setWasLoaded] = useState(loaded);
  if (loaded !== wasLoaded) {
    setWasLoaded(loaded);
    setSessionRefreshDone(hasLoaded && loaded);
    if (loaded && !hasLoaded) setHasLoaded(true);
  }
  useEffect(() => {
    if (!sessionRefreshDone) return;
    const timer = setTimeout(() => setSessionRefreshDone(false), 2000);
    return () => clearTimeout(timer);
  }, [sessionRefreshDone]);

  const previousMode = useRef(navigatorMode);
  useEffect(() => {
    // Startup also restores the saved mode. Its in-flight list already covers that transition.
    if (pending && hasLoaded) return;
    if (!pending && navigatorMode === "priority" && previousMode.current !== navigatorMode && document.visibilityState === "visible") {
      void refresh(true);
    }
    previousMode.current = navigatorMode;
  }, [navigatorMode, pending, refresh, hasLoaded]);
  useEffect(() => {
    if (navigatorMode !== "priority" || pending) return;
    const refreshPriority = () => {
      if (document.visibilityState === "visible") void loadSessions(false, true);
    };
    const timer = window.setInterval(refreshPriority, PRIORITY_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [loadSessions, navigatorMode, pending]);

  useEffect(() => {
    onActivityChange?.({
      running: runningSessionIds.size,
      waiting: allSessions.filter((session) => waitingSessionIds.has(session.id)),
    });
  }, [allSessions, onActivityChange, runningSessionIds, waitingSessionIds]);

  // Persist unread markers so they survive a browser refresh before the user
  // has actually opened the completed session.
  useEffect(() => {
    saveUnreadSessionIds(unreadSessionIds);
  }, [unreadSessionIds]);

  useEffect(() => {
    savePinnedSessionIds(pinnedSessionIds);
  }, [pinnedSessionIds]);

  useEffect(() => {
    if (!resultReview) return;
    try {
      const storage = window.localStorage;
      storage.setItem(RESULT_REVIEW_STORAGE_KEY, resultReviewToStore(storage.getItem(RESULT_REVIEW_STORAGE_KEY), resultReview, Date.now()));
    } catch {
      // ignore storage quota / privacy-mode errors
    }
  }, [resultReview]);

  const togglePinnedSession = useCallback((sessionId: string) => {
    setPinnedSessionIds((current) => {
      const next = new Set(current);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  }, []);

  // The poll always sends a full snapshot; keep its subscription stable across list responses.
  const applyPoll = useCallback((action: SetStateAction<Set<string>>) => {
    setPolledRunning(prev => typeof action === "function" ? action(prev ?? new Set<string>()) : action);
  }, []);
  useRunningSessionPoll(runningPollAuthoritativeRef, applyPoll, setWaitingSessionIds);

  // The session open in the 옆 창 is on screen like the selected one: finishing there is not a
  // background completion and leaves nothing unread.
  const besideSessionId = useSessionBeside()?.besideSessionId ?? null;
  const checkRunning = useRef(new Set<string>());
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
    // A poll may get ahead of the list. Check these IDs once the full response is available.
    for (const id of newlyRunning) checkRunning.current.add(id);
    let missing = false;
    if (!pending) {
      for (const id of checkRunning.current) {
        if (runningSessionIds.has(id) && !allSessions.some(session => session.id === id)) {
          missing = true;
          break;
        }
      }
      checkRunning.current.clear();
    }
    if (completedInBackground.length > 0 || missing) {
      loadSessions(false, true);
    }
    if (completedInBackground.length > 0) {
      onBackgroundTaskDone?.();
    }

    previousRunningSessionIdsRef.current = runningSessionIds;
  }, [runningSessionIds, selectedSessionId, besideSessionId, allSessions, loadSessions, onBackgroundTaskDone, pending]);

  if ((selectedSessionId && unreadSessionIds.has(selectedSessionId)) || (besideSessionId && unreadSessionIds.has(besideSessionId))) {
    const next = new Set(unreadSessionIds);
    if (selectedSessionId) next.delete(selectedSessionId);
    if (besideSessionId) next.delete(besideSessionId);
    setUnreadSessionIds(next);
  }

  // 열어 둔 세션은 본 것이다. 연 동안 활동이 늘어도(그 세션이 끝나도) 다시 남긴다.
  const selectedReviewSession = selectedSessionId
    ? sessionsForDisplay.find((session) => session.id === selectedSessionId)
    : undefined;
  const selectedActivity = selectedReviewSession?.conversationModified ?? selectedReviewSession?.modified;
  const [opened, setOpened] = useState<{ id: string | null; activity?: string }>({ id: null });
  if (opened.id !== selectedSessionId || opened.activity !== selectedActivity) {
    setOpened({ id: selectedSessionId, activity: selectedActivity });
    if (selectedSessionId && selectedActivity !== undefined) {
      setResultReview(prev => prev && markSessionOpened(prev, { id: selectedSessionId, modified: selectedActivity }, Date.now()));
    }
  }

  return {
    allSessions,
    sessionsForDisplay,
    loading,
    error,
    sessionRefreshDone,
    loadSessions,
    runningSessionIds,
    setRunningSessionIds,
    runningPollAuthoritativeRef,
    waitingSessionIds,
    unreadSessionIds,
    setUnreadSessionIds,
    pinnedSessionIds,
    setPinnedSessionIds,
    resultReview,
    setResultReview,
    handleSessionDeleted,
    archiveRefreshKey,
    handleSessionArchived,
    togglePinnedSession,
  };
}
