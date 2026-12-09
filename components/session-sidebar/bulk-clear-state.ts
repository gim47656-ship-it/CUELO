"use client";

import { useCallback, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { SessionInfo } from "@/lib/types";
import { isAgyId } from "@/lib/agy-chat";
import { forgetSessions, type ResultReviewState } from "@/lib/result-review";
import { normalizeProjectKey } from "@/lib/project-ordering";
import { useI18n } from "@/hooks/useI18n";
import type { BulkClearScope } from "./bulk-clear";

/** A bulk clear skips what cannot be deleted from the list: transient and Agy sessions, and repeats. */
function isClearable(session: SessionInfo, seen: Set<string>) {
  return !(session.transient || isAgyId(session.id) || seen.has(session.id));
}

/** 프로젝트 범위는 화면에 보이는 5개나 검색 결과가 아니라 그 프로젝트의 전체 세션이다. */
export function resolveBulkClearTargets(
  scope: BulkClearScope | null,
  sessionsByProject: Map<string, SessionInfo[]>,
  priorityGroups: readonly { sessions: SessionInfo[] }[],
): SessionInfo[] {
  if (!scope) return [];
  const source = scope.kind === "project"
    ? sessionsByProject.get(normalizeProjectKey(scope.project)) ?? []
    : priorityGroups.flatMap((group) => group.sessions);
  const seen = new Set<string>();
  return source.filter((session) => {
    if (!isClearable(session, seen)) return false;
    seen.add(session.id);
    return true;
  });
}

export function countClearableSessions(sessions: readonly SessionInfo[], runningSessionIds: ReadonlySet<string>) {
  const seen = new Set<string>();
  for (const session of sessions) {
    if (!isClearable(session, seen) || runningSessionIds.has(session.id)) continue;
    seen.add(session.id);
  }
  return seen.size;
}

export function useBulkClear({
  loadSessions,
  onSessionDeleted,
  runningPollAuthoritativeRef,
  setRunningSessionIds,
  setUnreadSessionIds,
  setPinnedSessionIds,
  setResultReview,
}: {
  loadSessions: (showLoading?: boolean, force?: boolean) => Promise<void>;
  onSessionDeleted?: (sessionId: string) => void;
  runningPollAuthoritativeRef: MutableRefObject<boolean>;
  setRunningSessionIds: Dispatch<SetStateAction<Set<string>>>;
  setUnreadSessionIds: Dispatch<SetStateAction<Set<string>>>;
  setPinnedSessionIds: Dispatch<SetStateAction<Set<string>>>;
  setResultReview: Dispatch<SetStateAction<ResultReviewState | null>>;
}) {
  const { t } = useI18n();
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
      setPinnedSessionIds(dropRemoved);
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
  }, [loadSessions, onSessionDeleted, runningPollAuthoritativeRef, setPinnedSessionIds, setResultReview, setRunningSessionIds, setUnreadSessionIds, t]);

  return { bulkClearScope, setBulkClearScope, bulkClearBusy, bulkClearError, setBulkClearError, closeBulkClear, runBulkClear };
}
