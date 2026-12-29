import type { useI18n } from "@/hooks/useI18n";
import type { RunActivity } from "@/lib/run-status";
import type { StageView, WorkFlow } from "@/lib/answer-status/work-flow";
import type { AnswerStatusTranslate } from "./i18n";

/** The row, inspector and graph point at the same outstanding result. */
export function attentionStage(views: readonly StageView[]): StageView | undefined {
  return views.find(view => view.status === "failed")
    ?? views.find(view => view.status === "unverified" || view.status === "unobserved")
    ?? views.find(view => view.status === "stale");
}

/** Lead with the observed result on a narrow screen. An empty todo list never proves success. */
export function turnLead(flow: WorkFlow, live: boolean, st: AnswerStatusTranslate, issue = attentionStage(flow.stages)): string {
  if (live && issue?.status !== "failed") {
    return flow.current ? st("turn.runningStage", { stage: st(`flow.stage.${flow.current}`) }) : st("summary.live");
  }
  if (issue && issue.status !== "stale") return `${st(`flow.stage.${issue.stage}`)} ${st(`flow.state.${issue.status}`)}`;
  const results = flow.stages.filter(view => (view.stage === "ci" || view.stage === "deploy") && view.status === "passed");
  if (results.length) return results.map(view => st(view.stage === "ci" ? "turn.ciPassed" : "turn.deployed")).join(" · ");
  if (issue) return `${st(`flow.stage.${issue.stage}`)} ${st("flow.state.stale")}`;
  const last = flow.stages.findLast(view => view.status === "passed" || view.status === "done");
  return last ? `${st(`flow.stage.${last.stage}`)} ${st(`flow.state.${last.status}`)}` : "";
}

/** Triggers the SDK names on `auto_compaction_start`, plus the user's own `/compact`. */
const COMPACTION_REASONS = new Set(["manual", "threshold", "overflow", "idle", "incomplete"]);

export function activityLabel(activity: RunActivity, t: ReturnType<typeof useI18n>["t"], nameOf = (name: string) => name): string {
  switch (activity.kind) {
    case "tools": {
      const names = [...new Set(activity.names.map(nameOf))];
      return names.length > 2
        ? t("chat.runStatus.toolsMore", { names: names.slice(0, 2).join(", "), count: names.length - 2 })
        : t("chat.runStatus.tools", { names: names.join(", ") });
    }
    case "preparing":
      return t("chat.runStatus.preparing", { name: nameOf(activity.name) });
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
