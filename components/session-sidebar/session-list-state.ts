"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionInfo } from "@/lib/types";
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

/**
 * The session list and everything derived from it per browser: the fetched list, the running / waiting
 * snapshot (the lightweight poll is authoritative once it has delivered), unread and pinned markers, and
 * the result-review record.
 */
export function useSessionListState({
  optimisticSession,
  selectedSessionId,
  refreshKey,
  navigatorMode,
  onSessionDeleted,
  onBackgroundTaskDone,
  onActivityChange,
}: {
  optimisticSession: SessionInfo | null | undefined;
  selectedSessionId: string | null;
  refreshKey: number | undefined;
  navigatorMode: NavigatorMode;
  onSessionDeleted?: (sessionId: string) => void;
  onBackgroundTaskDone?: () => void;
  onActivityChange?: (activity: SessionActivity) => void;
}) {
  const [allSessions, setAllSessions] = useState<SessionInfo[]>([]);
  const sessionsForDisplay = useMemo(
    () => (optimisticSession && !allSessions.some((session) => session.id === optimisticSession.id)
      ? [optimisticSession, ...allSessions]
      : allSessions),
    [allSessions, optimisticSession],
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sessionRefreshDone, setSessionRefreshDone] = useState(false);
  const [runningSessionIds, setRunningSessionIds] = useState<Set<string>>(() => new Set());
  // 사람 답(ask·승인)을 기다리며 멈춘 세션. 실행 중이지만 「확인할 결과」에 들고 줄에 「답 기다림」으로 보인다.
  const [waitingSessionIds, setWaitingSessionIds] = useState<Set<string>>(() => new Set());
  const [unreadSessionIds, setUnreadSessionIds] = useState<Set<string>>(() => loadUnreadSessionIds());
  const [pinnedSessionIds, setPinnedSessionIds] = useState<Set<string>>(() => new Set());
  // 「확인할 결과」 필터: 세션마다 이 브라우저에서 마지막으로 연 때. 저장소는 hydration 뒤에 읽는다.
  const [resultReview, setResultReview] = useState<ResultReviewState | null>(null);
  const previousRunningSessionIdsRef = useRef<Set<string>>(new Set());
  // Once polling has delivered a snapshot it is the source of truth for
  // running state; late /api/sessions responses must not overwrite it.
  const runningPollAuthoritativeRef = useRef(false);
  const sessionRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    setPinnedSessionIds(loadPinnedSessionIds());
  }, []);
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
