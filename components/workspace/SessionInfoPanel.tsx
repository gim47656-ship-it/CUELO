"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { copyText } from "@/lib/clipboard";
import { accountWindows, cacheHitPercent, sessionUsageReport } from "@/lib/composer-usage";
import { getContextIndicator } from "@/lib/context-usage";
import { getFileName } from "@/lib/file-paths";
import { providerDisplayName } from "@/lib/hanse-resource-client";
import type { SessionStatsInfo } from "@/lib/omp-types";
import type { SubagentSnapshot } from "@/lib/types";
import type { ComposerUsageInput } from "../ComposerUsageBand";
import { PanelHeader } from "./PanelHeader";
import styles from "./SessionInfoPanel.module.css";

/** What the conversation's composer knows about its model and numbers, reported up for the 정보 view. */
export interface ChatSessionReadout {
  model: { provider: string; modelId: string; name: string } | null;
  /** The account face the runtime answered with (preset alias), when known. */
  account: string | null;
  /** The chosen reasoning level as the composer chip names it (auto, auto ≤ X, or a level). */
  thinking: string | null;
  /** The level Auto actually picked, when the choice is auto and the runtime reported it. */
  effectiveThinking: string | null;
  mainPreset: string | null;
  fast: { enabled: boolean; active: boolean } | null;
  /** The composer's usage numbers; the output rate is the last finished answer's, never the live one. */
  usage: ComposerUsageInput | null;
}

export interface SessionInfoPanelProps {
  title: string;
  /** The conversation's working folder and its repository root (equal outside a worktree). */
  project: { cwd: string; projectRoot?: string } | null;
  readout: ChatSessionReadout | null;
  liveSubagents: readonly SubagentSnapshot[];
  subagentCap: number | null;
  stats: SessionStatsInfo | null;
  /** ISO time the session was created, when it is a saved session. */
  startedAt: string | null;
}

interface Row {
  key: string;
  name: string;
  value: ReactNode;
}

/**
 * 정보: the conversation's project, model, delegation, usage and session facts as name and value
 * rows. Read-only; an unknown value has no row, and a group without rows is left out.
 */
export function SessionInfoPanel({ title, project, readout, liveSubagents, subagentCap, stats, startedAt }: SessionInfoPanelProps) {
  const { t, locale } = useI18n();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const projectRows: Row[] = [];
  if (project) {
    const root = project.projectRoot ?? project.cwd;
    const name = getFileName(root) || root;
    projectRows.push({ key: "name", name: t("sessionInfo.projectName"), value: name });
    projectRows.push({
      key: "folder",
      name: t("sessionInfo.folder"),
      value: (
        <span className={styles.withAction}>
          <span className={styles.path} title={project.cwd}>{project.cwd}</span>
          <button
            type="button"
            className={styles.copy}
            aria-label={t("sessionInfo.copyFolder")}
            title={t("sessionInfo.copyFolder")}
            onClick={() => void copyText(project.cwd).then(() => setCopied(true), () => setCopied(false))}
          >
            {copied ? t("sessionInfo.copied") : t("sessionInfo.copy")}
          </button>
        </span>
      ),
    });
    if (project.projectRoot && project.projectRoot !== project.cwd) {
      projectRows.push({ key: "worktree", name: t("sessionInfo.worktree"), value: getFileName(project.cwd) || project.cwd });
    }
  }

  const modelRows: Row[] = [];
  if (readout?.model) {
    modelRows.push({ key: "model", name: t("sessionInfo.modelName"), value: readout.model.name });
    const provider = providerDisplayName(readout.model.provider);
    modelRows.push({
      key: "provider",
      name: t("sessionInfo.provider"),
      value: readout.account ? t("sessionInfo.providerAccount", { provider, account: readout.account }) : provider,
    });
  }
  if (readout?.thinking) {
    modelRows.push({
      key: "reasoning",
      name: t("sessionInfo.reasoning"),
      value: readout.effectiveThinking
        ? t("sessionInfo.reasoningEffective", { choice: readout.thinking, level: readout.effectiveThinking })
        : readout.thinking,
    });
  }
  if (readout?.mainPreset) modelRows.push({ key: "preset", name: t("sessionInfo.preset"), value: readout.mainPreset });
  if (readout?.fast) {
    const fast = readout.fast.active ? "sessionInfo.fastActive" : readout.fast.enabled ? "sessionInfo.fastRequested" : "sessionInfo.fastOff";
    modelRows.push({ key: "fast", name: t("sessionInfo.fast"), value: t(fast) });
  }

  const delegationRows: Row[] = [];
  const running = liveSubagents.filter((snapshot) => snapshot.status === "pending" || snapshot.status === "running").length;
  if (subagentCap !== null) {
    delegationRows.push({ key: "subagents", name: t("sessionInfo.subagents"), value: t("sessionInfo.subagentsOfCap", { running, cap: subagentCap }) });
  } else if (running > 0) {
    delegationRows.push({ key: "subagents", name: t("sessionInfo.subagents"), value: t("sessionInfo.subagentsRunning", { running }) });
  }

  const usageRows: Row[] = [];
  const usage = readout?.usage ?? null;
  const context = getContextIndicator(usage?.contextUsage);
  if (context.percent !== null) {
    const tokensKnown = context.usedLabel !== "?" && context.limitLabel !== "?";
    usageRows.push({
      key: "context",
      name: t("sessionInfo.context"),
      value: tokensKnown
        ? t("sessionInfo.contextValue", { percent: context.percentLabel, used: context.usedLabel, limit: context.limitLabel })
        : context.percentLabel,
    });
  }
  const cache = cacheHitPercent(usage?.sessionTokens);
  if (cache !== null) usageRows.push({ key: "cache", name: t("sessionInfo.cache"), value: `${cache.toFixed(1)}%` });
  const rate = usage?.outputTokensPerSecond;
  if (typeof rate === "number" && Number.isFinite(rate)) {
    usageRows.push({ key: "speed", name: t("sessionInfo.speed"), value: t("sessionInfo.speedValue", { rate: rate >= 10 ? Math.round(rate) : rate.toFixed(1) }) });
  }
  const windows = accountWindows(sessionUsageReport(usage?.usageReports, usage?.provider, usage?.credentialId));
  if (windows.fiveHour) usageRows.push({ key: "five-hour", name: t("sessionInfo.fiveHour"), value: t("sessionInfo.remaining", { percent: `${windows.fiveHour.percent}%` }) });
  if (windows.weekly) usageRows.push({ key: "weekly", name: t("sessionInfo.weekly"), value: t("sessionInfo.remaining", { percent: `${windows.weekly.percent}%` }) });

  const sessionRows: Row[] = [];
  if (stats) sessionRows.push({ key: "turns", name: t("sessionInfo.turns"), value: stats.userMessages.toLocaleString(locale) });
  const started = startedAt ? new Date(startedAt) : null;
  if (started && !Number.isNaN(started.getTime())) {
    sessionRows.push({
      key: "started",
      name: t("sessionInfo.started"),
      value: started.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" }),
    });
  }

  const groups = [
    { key: "project", title: t("sessionInfo.project"), rows: projectRows },
    { key: "model", title: t("sessionInfo.model"), rows: modelRows },
    { key: "delegation", title: t("sessionInfo.delegation"), rows: delegationRows },
    { key: "usage", title: t("sessionInfo.usage"), rows: usageRows },
    { key: "session", title: t("sessionInfo.session"), rows: sessionRows },
  ].filter((group) => group.rows.length > 0);

  return (
    <div className={styles.view}>
      <PanelHeader title={title} />
      <div className={styles.body}>
        {groups.length === 0 ? (
          <p className={styles.empty}>{t("sessionInfo.empty")}</p>
        ) : groups.map((group) => (
          <section key={group.key} className={styles.group} data-info-group={group.key} aria-labelledby={`session-info-${group.key}`}>
            <h3 id={`session-info-${group.key}`} className={styles.groupTitle}>{group.title}</h3>
            <dl className={styles.rows}>
              {group.rows.map((row) => (
                <div key={row.key} className={styles.row} data-info-row={row.key}>
                  <dt className={styles.name}>{row.name}</dt>
                  <dd className={styles.value}>{row.value}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </div>
  );
}
