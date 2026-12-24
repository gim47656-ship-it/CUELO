"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { formatElapsed, type RunActivity } from "@/lib/run-status";

type Translate = ReturnType<typeof useI18n>["t"];

/** Triggers the SDK names on `auto_compaction_start`, plus the user's own `/compact`. */
const COMPACTION_REASONS = new Set(["manual", "threshold", "overflow", "idle", "incomplete"]);

function activityLabel(activity: RunActivity, t: Translate): string {
  switch (activity.kind) {
    case "tools": {
      const names = [...new Set(activity.names)];
      return names.length > 2
        ? t("chat.runStatus.toolsMore", { names: names.slice(0, 2).join(", "), count: names.length - 2 })
        : t("chat.runStatus.tools", { names: names.join(", ") });
    }
    case "preparing":
      return t("chat.runStatus.preparing", { name: activity.name });
    case "subagents":
      return t("chat.runStatus.subagents", { count: activity.count });
    case "compacting":
      return activity.reason && COMPACTION_REASONS.has(activity.reason)
        ? t("chat.runStatus.compactingReason", { reason: t(`chat.compactionReason.${activity.reason}`) })
        : t("chat.runStatus.compacting");
    default:
      return t(`chat.runStatus.${activity.kind}`);
  }
}

/** Keeps its own clock, so a second passing re-renders this text and not the chat around it. */
function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <time>{formatElapsed(now - since)}</time>;
}

/**
 * The one line right above the composer while a session works: what it is doing now, for how long, and how
 * much this request has done. Pressing it opens the work log; without `onOpen` (the idle split pane) it only reads.
 */
export function RunStatusBar({ activity, stage, startedAt, counts, onOpen }: {
  activity: RunActivity;
  /** The work-flow stage, e.g. 「검사 단계 · 2회차」. */
  stage: string | null;
  startedAt: number | null;
  /** The request's totals; null for a shell command or compaction started outside a request. */
  counts: { toolCalls: number; files: number } | null;
  onOpen?: () => void;
}) {
  const { t } = useI18n();
  const body = (
    <>
      <span className="workbench-lamp" data-kind={activity.kind === "question" ? "input" : undefined} aria-hidden="true" />
      <span className="run-status-activity">{activityLabel(activity, t)}</span>
      {stage && <span className="run-status-stage">{stage}</span>}
      <span className="run-status-numbers">
        {startedAt !== null && <Elapsed since={startedAt} />}
        {counts && `${startedAt === null ? "" : " · "}${t("chat.runStatus.toolCalls", { count: counts.toolCalls })} · ${t("chat.runStatus.files", { count: counts.files })}`}
      </span>
    </>
  );
  if (!onOpen) return <div className="run-status-bar">{body}</div>;
  return (
    <button type="button" className="run-status-bar" title={t("chat.runStatus.open")} onClick={onOpen}>
      {body}
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
    </button>
  );
}
