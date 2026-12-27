"use client";
import { surface, dom } from "@/components/workbench";
import type { NoticeItem } from "@/hooks/useAgentSession";
import { formatTokenCount } from "@/lib/format-tokens";
import type { GoalStatusInfo } from "@/lib/omp-types";

/**
 * Goal mode runs a continuation loop between turns, so the operator needs to
 * see that it is on and how much budget is left without asking for it.
 */
export function GoalBar({ goal, t }: { goal: GoalStatusInfo | null; t: (key: string, params?: Record<string, string | number>) => string }) {
  if (!goal) return null;
  const paused = !goal.enabled;
  const budget = goal.tokenBudget !== undefined
    ? t("chat.goalBudgetLeft", { left: formatTokenCount(Math.max(0, goal.tokenBudget - goal.tokensUsed)) })
    : t("chat.goalTokensUsed", { used: formatTokenCount(goal.tokensUsed) });
  return (
    surface("goal", [paused], {
      goal: () => dom<"div">({
        style: {
          display: "flex",
          alignItems: "center",
          gap: 8,
          marginBottom: 8,
          padding: "5px 10px",
          border: 0,
          borderRadius: "var(--radius-control)",
          background: "var(--bg-panel)",
          color: "var(--text-muted)",
          fontSize: 11,
          fontFamily: "var(--font-mono)",
          opacity: paused ? 0.7 : 1,
        },
      }),
      label: () => dom<"span">({
        style: { color: paused ? "var(--text-dim)" : "var(--accent)", fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", flexShrink: 0 },
      }),
      title: () => dom<"span">({
        style: { minWidth: 0, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text)" },
      }),
      goalObjective: () => goal.objective,
      status: () => dom<"span">({ style: { flexShrink: 0, color: "var(--text-dim)" } }),
      goalStatus: () => goal.status,
      budget: () => budget,
    }, t)
  );
}

export function ExtensionWidgets({ widgets }: { widgets: Array<{ key: string; lines: string[] }> }) {
  if (widgets.length === 0) return null;
  return (
    surface("widgets", [], {
      div: () => dom<"div">({ style: { display: "flex", flexDirection: "column", gap: 8, marginBottom: 10 } }),
      widgetsRows: () => widgets.map((widget) => (
        <div
          key={widget.key}
          style={{
            border: 0,
            borderRadius: "var(--radius-surface)",
            background: "var(--bg-panel)",
            overflow: "hidden",
          }}
        >
          <div style={{ padding: "5px 9px", background: "var(--bg-hover)", color: "var(--text-muted)", fontSize: 11, fontFamily: "var(--font-mono)" }}>
            {widget.key}
          </div>
          <pre style={{ margin: 0, padding: "8px 9px", color: "var(--text-muted)", fontSize: 12, lineHeight: 1.5, whiteSpace: "pre-wrap", wordBreak: "break-word", fontFamily: "var(--font-mono)" }}>
            {widget.lines.join("\n")}
          </pre>
        </div>
      )),
    })
  );
}

export function NoticeShelf({ notices, floating = false, align = "left" }: { notices: NoticeItem[]; floating?: boolean; align?: "left" | "right" }) {
  if (notices.length === 0) return null;
  return (
    surface("notices", [], {
      div: () => dom<"div">({
        style: {
          display: "flex",
          flexDirection: "column",
          alignItems: align === "right" ? "flex-end" : "stretch",
          marginBottom: floating ? 0 : 10,
        },
      }),
      noticesRows: () => notices.map((notice, index) => {
        const color = notice.type === "error"
          ? "var(--danger)"
          : notice.type === "warning"
            ? "var(--warning)"
            : notice.type === "success"
              ? "var(--success)"
              : "var(--accent)";
        return (
          <div
            key={notice.id}
            className="notice-shelf-item"
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              minHeight: 60,
              height: 60,
              maxHeight: 60,
              marginBottom: index === notices.length - 1 ? 0 : 6,
              overflow: "hidden",
              borderRadius: "var(--seed-radius-r3)",
              border: 0,
              background: "var(--bg-subtle)",
              color: "var(--text-muted)",
              width: "fit-content",
              maxWidth: "min(100%, 620px)",
              boxShadow: floating ? "var(--seed-shadow-s3)" : "var(--seed-shadow-s2)",
              fontSize: 18,
              lineHeight: 1.45,
              transformOrigin: "top center",
              animation: notice.exiting
                ? "notice-shelf-out 0.18s ease-in forwards"
                : "notice-shelf-in 0.18s ease-out both",
              padding: "0 12px",
            }}
          >
            <span
              style={{
                width: 7,
                height: 7,
                borderRadius: "50%",
                background: color,
                flexShrink: 0,
              }}
            />
            <span style={{ padding: "14px 0", minWidth: 0, maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {notice.message}
            </span>
          </div>
        );
      }),
    })
  );
}
