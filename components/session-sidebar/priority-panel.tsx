"use client";

import type { Dispatch, SetStateAction } from "react";
import type { SessionInfo } from "@/lib/types";
import type { PrioritySessionGroup } from "@/lib/navigator-modes";
import { markSessionsOpened, type ResultReviewState } from "@/lib/result-review";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { bulkClearButtonStyle, type BulkClearScope } from "./bulk-clear";
import { PrioritySessionRow, type SessionListActions } from "./session-row";

// The 우선순위 place: sessions grouped by state, the result-review filter and its tools.

export interface PriorityStateGroup {
  key: string;
  kind: string;
  label: string;
  heading?: string;
  sessions: SessionInfo[];
}

/** Regroups the dated priority groups by state, most urgent first: 입력 필요, 실행 중,
 *  확인할 결과, 고정, then 끝남 split by day. */
export function groupPriorityByState(
  priorityGroups: readonly PrioritySessionGroup[],
  resultsToCheck: readonly SessionInfo[],
  runningSessionIds: ReadonlySet<string>,
  waitingSessionIds: ReadonlySet<string>,
  t: (key: string) => string,
): PriorityStateGroup[] {
  const reviewIds = new Set(resultsToCheck.map((session) => session.id));
  const input: SessionInfo[] = [];
  const running: SessionInfo[] = [];
  const review: SessionInfo[] = [];
  let pinned: PrioritySessionGroup | null = null;
  const days: PrioritySessionGroup[] = [];
  for (const group of priorityGroups) {
    if (group.key === "pinned") {
      // State outranks the pin: a pinned session that waits, runs or has a
      // result to check sits in that state group; only idle pins stay here.
      const idle = group.sessions.filter((session) => {
        if (waitingSessionIds.has(session.id)) input.push(session);
        else if (runningSessionIds.has(session.id)) running.push(session);
        else if (reviewIds.has(session.id)) review.push(session);
        else return true;
        return false;
      });
      if (idle.length > 0) pinned = { ...group, sessions: idle };
    } else if (group.running) {
      for (const session of group.sessions) (waitingSessionIds.has(session.id) ? input : running).push(session);
    } else {
      const rest = group.sessions.filter((session) => {
        if (!reviewIds.has(session.id)) return true;
        review.push(session);
        return false;
      });
      if (rest.length > 0) days.push({ ...group, sessions: rest });
    }
  }
  const groups: PriorityStateGroup[] = [];
  if (input.length > 0) groups.push({ key: "input", kind: "input", label: t("navigator.group.input"), sessions: input });
  if (running.length > 0) groups.push({ key: "running", kind: "running", label: t("navigator.group.running"), sessions: running });
  if (review.length > 0) groups.push({ key: "review", kind: "review", label: t("navigator.resultsToCheck"), sessions: review });
  if (pinned) groups.push({ key: "pinned", kind: "pinned", label: pinned.label, sessions: pinned.sessions });
  days.forEach((group, index) => groups.push({
    key: group.key,
    kind: "done",
    label: group.label,
    heading: index === 0 ? t("navigator.group.done") : undefined,
    sessions: group.sessions,
  }));
  return groups;
}

export function PriorityPanel({
  loading,
  error,
  priorityGroups,
  priorityStateGroups,
  countClearableSessions,
  scratchSessionBusy,
  scratchSessionError,
  handleNewScratchSession,
  bulkClearBusy,
  setBulkClearError,
  setBulkClearScope,
  resultReview,
  setResultReview,
  resultsToCheck,
  reviewFilterActive,
  setReviewFilterOn,
  setKeptReviewId,
  selectedSessionId,
  runningSessionIds,
  waitingSessionIds,
  unreadSessionIds,
  pinnedSessionIds,
  selectSessionFromReview,
  handleSelectSessionFromList,
  togglePinnedSession,
  sessionListActions,
}: {
  loading: boolean;
  error: string | null;
  priorityGroups: readonly PrioritySessionGroup[];
  priorityStateGroups: readonly PriorityStateGroup[];
  countClearableSessions: (sessions: readonly SessionInfo[]) => number;
  scratchSessionBusy: boolean;
  scratchSessionError: string | null;
  handleNewScratchSession: () => Promise<void>;
  bulkClearBusy: boolean;
  setBulkClearError: Dispatch<SetStateAction<string | null>>;
  setBulkClearScope: Dispatch<SetStateAction<BulkClearScope | null>>;
  resultReview: ResultReviewState | null;
  setResultReview: Dispatch<SetStateAction<ResultReviewState | null>>;
  resultsToCheck: SessionInfo[];
  reviewFilterActive: boolean;
  setReviewFilterOn: Dispatch<SetStateAction<boolean>>;
  setKeptReviewId: Dispatch<SetStateAction<string | null>>;
  selectedSessionId: string | null;
  runningSessionIds: ReadonlySet<string>;
  waitingSessionIds: ReadonlySet<string>;
  unreadSessionIds: ReadonlySet<string>;
  pinnedSessionIds: ReadonlySet<string>;
  selectSessionFromReview: (session: SessionInfo) => void;
  handleSelectSessionFromList: (session: SessionInfo) => void;
  togglePinnedSession: (sessionId: string) => void;
  sessionListActions: SessionListActions;
}) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  return (
    <div
      id="navigator-priority-panel"
      style={{ flex: "1 1 auto", minHeight: 80, overflowY: "auto", padding: "0 6px 10px" }}
    >
      {loading && (
        <div style={{ padding: "12px 8px", color: "var(--text-muted)", fontSize: 12 }}>
          {t("sidebar.loading")}
        </div>
      )}
      {error && (
        <div role="alert" style={{ padding: "10px 8px", color: "var(--danger)", fontSize: 12 }}>
          {error}
        </div>
      )}
      {!loading && !error && (() => {
        const clearable = countClearableSessions(priorityGroups.flatMap((group) => group.sessions));
        return (
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, padding: "8px 2px 2px" }}>
            <button
              type="button"
              disabled={scratchSessionBusy}
              onClick={() => void handleNewScratchSession()}
              title={t("sidebar.newScratchSessionTitle")}
              style={bulkClearButtonStyle(scratchSessionBusy, isMobile)}
            >
              {t("sidebar.newScratchSession")}
            </button>
            {priorityGroups.length > 0 && !reviewFilterActive && (
              <button
                type="button"
                disabled={clearable === 0 || bulkClearBusy}
                onClick={() => {
                  setBulkClearError(null);
                  setBulkClearScope({ kind: "priority" });
                }}
                style={bulkClearButtonStyle(clearable === 0 || bulkClearBusy, isMobile)}
              >
                {t("sidebar.clearPriorityList")}
              </button>
            )}
          </div>
        );
      })()}
      {!loading && !error && resultReview && (
        <div style={{ display: "flex", justifyContent: "space-between", gap: 8, padding: "6px 2px 4px" }}>
          <button
            type="button"
            aria-pressed={reviewFilterActive}
            aria-label={t("navigator.resultsToCheckCount", { count: resultsToCheck.length })}
            title={t("navigator.resultsToCheckHint")}
            onClick={() => {
              setKeptReviewId(null);
              setReviewFilterOn((on) => !on);
            }}
            style={{
              ...bulkClearButtonStyle(false, isMobile),
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              background: reviewFilterActive ? "var(--bg-selected)" : "var(--bg-hover)",
              color: reviewFilterActive || resultsToCheck.length > 0 ? "var(--text)" : "var(--text-muted)",
              fontWeight: reviewFilterActive ? 600 : 500,
              whiteSpace: "nowrap",
            }}
          >
            {t("navigator.resultsToCheck")}
            <span
              aria-hidden="true"
              style={{
                minWidth: 18,
                padding: "0 5px",
                borderRadius: "var(--radius-surface)",
                background: resultsToCheck.length > 0 ? "var(--seed-color-bg-neutral-inverted)" : "var(--bg-subtle)",
                color: resultsToCheck.length > 0 ? "var(--seed-color-fg-neutral-inverted)" : "var(--text-muted)",
                fontSize: 11,
                fontVariantNumeric: "tabular-nums",
                lineHeight: "18px",
                textAlign: "center",
              }}
            >
              {resultsToCheck.length}
            </span>
          </button>
          {resultsToCheck.some((session) => !waitingSessionIds.has(session.id)) && (
            <button
              type="button"
              title={t("navigator.acknowledgeResultsHint")}
              onClick={() => {
                setKeptReviewId(null);
                setResultReview((prev) => prev && markSessionsOpened(prev, resultsToCheck, Date.now()));
              }}
              style={bulkClearButtonStyle(false, isMobile)}
            >
              {t("navigator.acknowledgeResults")}
            </button>
          )}
        </div>
      )}
      {scratchSessionError && (
        <div role="alert" style={{ padding: "6px 8px", color: "var(--danger)", fontSize: 12 }}>
          {scratchSessionError}
        </div>
      )}
      {!loading && !error && priorityGroups.length === 0 && (
        <div style={{ padding: "12px 8px", color: "var(--text-muted)", fontSize: 12 }}>
          {reviewFilterActive ? t("navigator.resultsToCheckEmpty") : t("sidebar.noSessions")}
        </div>
      )}
      {!loading && !error && priorityStateGroups.map((group, index) => (
        <section key={group.key} aria-labelledby={`priority-group-${group.key}`} className="priority-group" data-group={group.kind}>
          {group.heading && (
            <h2 className="priority-group-heading" data-first={index === 0 ? "" : undefined}>{group.heading}</h2>
          )}
          <h3
            id={`priority-group-${group.key}`}
            className={group.heading ? "priority-group-day" : "priority-group-heading"}
            data-first={index === 0 && !group.heading ? "" : undefined}
          >
            {group.kind === "input" && <span className="workbench-lamp" data-kind="input" aria-hidden="true" />}
            {group.kind === "running" && <span className="workbench-lamp" aria-hidden="true" />}
            {group.label}
            <span className="priority-group-count">{group.sessions.length}</span>
          </h3>
          {group.sessions.map((session) => (
            <PrioritySessionRow
              key={session.id}
              session={session}
              selected={session.id === selectedSessionId}
              running={runningSessionIds.has(session.id)}
              waiting={waitingSessionIds.has(session.id)}
              unread={unreadSessionIds.has(session.id)}
              pinned={pinnedSessionIds.has(session.id)}
              onSelect={reviewFilterActive ? selectSessionFromReview : handleSelectSessionFromList}
              onTogglePin={togglePinnedSession}
              actions={sessionListActions}
            />
          ))}
        </section>
      ))}
    </div>
  );
}
