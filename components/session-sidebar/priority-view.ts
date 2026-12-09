"use client";

import { useCallback, useMemo, useState } from "react";
import type { SessionInfo } from "@/lib/types";
import { buildPrioritySessionGroups } from "@/lib/navigator-modes";
import { isResultToCheck, type ResultReviewState } from "@/lib/result-review";
import { useI18n } from "@/hooks/useI18n";
import { groupPriorityByState } from "./priority-panel";

/** The 우선순위 place: the sessions to check, the review filter, and the state groups drawn from them. */
export function usePriorityView({
  sessionsForDisplay,
  runningSessionIds,
  waitingSessionIds,
  pinnedSessionIds,
  resultReview,
  handleSelectSessionFromList,
}: {
  sessionsForDisplay: SessionInfo[];
  runningSessionIds: Set<string>;
  waitingSessionIds: Set<string>;
  pinnedSessionIds: Set<string>;
  resultReview: ResultReviewState | null;
  handleSelectSessionFromList: (session: SessionInfo) => void;
}) {
  const { t, locale } = useI18n();
  const [reviewFilterOn, setReviewFilterOn] = useState(false);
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
      t("sidebar.pinned"),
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

  return {
    resultsToCheck,
    reviewFilterActive,
    setReviewFilterOn,
    setKeptReviewId,
    priorityGroups,
    priorityStateGroups,
    selectSessionFromReview,
  };
}
