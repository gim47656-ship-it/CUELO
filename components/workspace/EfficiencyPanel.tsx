"use client";

import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActionButton, Badge, ToggleButton } from "@seed-design/react";
import { useI18n } from "@/hooks/useI18n";
import { useRunXray } from "@/hooks/useRunXray";
import { formatDurationMs, formatNumber, formatTokens } from "@/components/workspace/efficiency-format";
import { RunTurnView } from "@/components/workspace/RunTurnView";
import { EfficiencyClientError, type HanseEfficiencyClient } from "@/lib/hanse-efficiency-client";
import type {
  ExperimentConfig,
  ExperimentConfigRole,
  ExperimentHarnessCount,
  ExperimentResponse,
  RunBottleneck,
  RunDetail,
  RunOutcome,
  RunRoleSegment,
  RunSummary,
} from "@/lib/run-xray-types";
import { HARNESS_UNKNOWN_FILTER, RUN_LIST_DEFAULT_LIMIT } from "@/lib/run-xray-types";
import type { WorkspaceEfficiencyTab } from "@/lib/workspace-layout";

export interface EfficiencyPanelProps {
  open: boolean;
  sessionId: string | null;
  activeTab: WorkspaceEfficiencyTab;
  onTabChange: (tab: WorkspaceEfficiencyTab) => void;
  client?: HanseEfficiencyClient;
  className?: string;
}

type EfficiencyBadgeTone = "neutral" | "informative" | "positive" | "warning" | "critical";

const OUTCOME_TONES: Record<RunOutcome, EfficiencyBadgeTone> = {
  completed: "positive",
  error: "critical",
  aborted: "warning",
  interrupted: "warning",
  running: "informative",
};

const ROLE_TONES: Record<string, EfficiencyBadgeTone> = {
  main: "informative",
  maker: "neutral",
  checker: "neutral",
  advisor: "neutral",
  unattributed: "warning",
};

function classNames(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

function formatMoney(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  if (value === 0) return "$0";
  if (value >= 100) return `$${value.toFixed(0)}`;
  if (value >= 1) return `$${value.toFixed(2)}`;
  if (value >= 0.01) return `$${value.toFixed(3)}`;
  return `$${value.toFixed(4)}`;
}

function formatPercent(value: number | null | undefined, digits = 0): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(digits)}%`;
}

/** 하네스 revision의 짧은 표기(7자). 기록으로 정하지 못한 run은 `unknown`을 그대로 보인다. */
function harnessLabel(revision: string | null, t: (key: string) => string): string {
  return revision === null ? t("efficiency.harnessUnknown") : revision.slice(0, 7);
}

/** 묶음이 담은 하네스를 `짧은 revision ×run 수`로 최대 4개까지 잇고 나머지는 개수만 붙인다. */
function harnessSummary(harnesses: ExperimentHarnessCount[], t: (key: string) => string): { text: string; full: string } {
  if (harnesses.length === 1) {
    return { text: harnessLabel(harnesses[0].revision, t), full: harnesses[0].revision ?? t("efficiency.harnessUnknown") };
  }
  const parts = harnesses.map((entry) => `${harnessLabel(entry.revision, t)} ×${entry.runCount}`);
  const shown = parts.slice(0, 4).join(" · ");
  return {
    text: parts.length > 4 ? `${shown} · +${parts.length - 4}` : shown,
    full: harnesses.map((entry) => `${entry.revision ?? t("efficiency.harnessUnknown")} ×${entry.runCount}`).join("\n"),
  };
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-3 py-1.5">
      <dt className="min-w-0 flex-1 text-xs text-text-muted [overflow-wrap:anywhere]">{label}</dt>
      <dd className="m-0 flex-none text-right font-mono text-xs tabular-nums text-text">{value}</dd>
    </div>
  );
}

/** 숫자를 동반한 가로 비율 막대. 색만으로 의미를 전달하지 않는다. */
function RatioBar({ share, label }: { share: number; label: string }) {
  const width = Number.isFinite(share) ? Math.max(1, Math.min(100, share * 100)) : 1;
  return (
    <div className="efficiency-bar" aria-hidden="true">
      <div className="efficiency-bar-fill" style={{ width: `${width}%` }} />
      <span className="efficiency-bar-value">{label}</span>
    </div>
  );
}

function CostLine({ costUsd, unpriced, t }: { costUsd: number; unpriced: number; t: (key: string) => string }) {
  return (
    <span className="font-mono tabular-nums">
      {t("efficiency.estimatedCostValue").replace("{value}", formatMoney(costUsd))}
      {unpriced > 0 ? ` · ${t("efficiency.unpricedLowerBound")}` : ""}
    </span>
  );
}

function OutcomeBadge({ outcome, t }: { outcome: RunOutcome; t: (key: string) => string }) {
  const keys: Record<RunOutcome, string> = {
    completed: "efficiency.outcomeCompleted",
    error: "efficiency.outcomeError",
    aborted: "efficiency.outcomeAborted",
    interrupted: "efficiency.outcomeInterrupted",
    running: "efficiency.outcomeRunning",
  };
  return (
    <Badge tone={OUTCOME_TONES[outcome]} variant="weak" size="medium">
      {t(keys[outcome])}
    </Badge>
  );
}

function PurposeBadge({ purpose, t }: { purpose: string | null; t: (key: string) => string }) {
  if (purpose === null) return <span className="efficiency-dim">{t("efficiency.unmeasuredShort")}</span>;
  const keys: Record<string, string> = {
    primary: "efficiency.purposePrimary",
    rework: "efficiency.purposeRework",
    review: "efficiency.purposeReview",
  };
  return (
    <Badge tone={purpose === "rework" ? "warning" : "neutral"} variant="weak" size="medium">
      {t(keys[purpose] ?? "efficiency.unmeasuredShort")}
    </Badge>
  );
}

function ReadError({ label, error }: { label: string; error: Error }) {
  const { t } = useI18n();
  const kind = error instanceof EfficiencyClientError ? error.kind : null;
  const message = kind === "unreachable" ? t("efficiency.unreachable")
    : kind === "invalid-response" ? t("efficiency.invalidResponse") : error.message;
  return (
    <div className="p-4 text-sm text-text [overflow-wrap:anywhere]" role="alert">
      <div className="font-medium">{label}</div>
      <div className="mt-1 text-xs text-text-muted">{message}</div>
    </div>
  );
}

function RunListItem({
  run,
  detail,
  onSelect,
  t,
}: {
  run: RunSummary;
  detail: ReturnType<typeof useRunXray>["detail"] | null;
  onSelect: () => void;
  t: (key: string, params?: Record<string, string | number>) => string;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const detailId = useId();
  const selected = detail !== null;
  useLayoutEffect(() => {
    if (selected) button.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [selected]);
  const title = run.title && run.title.trim().length > 0 ? run.title : t("efficiency.noTitle");
  return (
    <li>
      <button
        ref={button}
        type="button"
        onClick={onSelect}
        aria-expanded={selected}
        aria-controls={selected ? detailId : undefined}
        className={classNames("efficiency-run-item", selected && "is-selected")}
      >
        <span className="efficiency-run-top">
          <span className="efficiency-run-index">#{run.index}</span>
          <span className="efficiency-run-title" title={title}>{title}</span>
          <OutcomeBadge outcome={run.outcome} t={t} />
        </span>
        <span className="efficiency-run-meta">
          <span className="font-mono tabular-nums">{t("efficiency.elapsedValue").replace("{value}", formatDurationMs(run.wallClockMs))}</span>
          <CostLine costUsd={run.estimatedCostUsd} unpriced={run.unpricedRequests} t={t} />
          <span className="font-mono tabular-nums" title={run.harnessRevision ?? t("efficiency.harnessUnknown")}>
            {t("efficiency.harnessValue").replace("{value}", harnessLabel(run.harnessRevision, t))}
          </span>
        </span>
      </button>
      {detail && (
        <div className="efficiency-detail-pane" id={detailId} aria-busy={detail.loading}>
          {detail.error && <ReadError label={t("efficiency.detailError")} error={detail.error} />}
          {detail.data ? <GovernorDetail detail={detail.data} t={t} /> : detail.loading ? (
            <div className="p-4 text-sm text-text-muted" role="status">{t("efficiency.loadingDetail")}</div>
          ) : null}
        </div>
      )}
    </li>
  );
}

function RoleRow({ role, t }: {
  role: RunRoleSegment;
  t: (key: string, params?: Record<string, string | number>) => string;
}) {
  const models = role.models.length > 0 ? role.models.join(", ") : t("efficiency.unmeasuredShort");
  const efforts = role.efforts.length > 0 ? role.efforts.join(", ") : t("efficiency.unmeasuredShort");
  // 역할 `outputTokens`는 보조 호출을 포함한 합계다. 답 길이·왕복 판단용 칸에는 대화 요청 몫만 보인다.
  const conversationOutputTokens = role.outputTokens - role.helpers.reduce((sum, helper) => sum + helper.outputTokens, 0);
  const roleLabel = t(`efficiency.role${role.kind === "main" ? "Main" : role.kind === "maker" ? "Maker" : role.kind === "checker" ? "Checker" : role.kind === "advisor" ? "Advisor" : "Unattributed"}`);
  // 접힌 줄은 역할 정체와 주요 수치 세 개만 보이고, 나머지 기록은 펼쳐야 보인다. 같은 수를 두 번 적지 않는다.
  return (
    <details className="efficiency-role">
      <summary className="efficiency-role-summary">
        <span className="efficiency-role-head">
          <span className="efficiency-role-id">{role.id}</span>
          <Badge tone={ROLE_TONES[role.kind] ?? "neutral"} variant="weak" size="medium">{roleLabel}</Badge>
          <PurposeBadge purpose={role.purpose} t={t} />
        </span>
        <span className="efficiency-model-line" title={models}>{models}</span>
        <span className="efficiency-role-stats">
          <span>{t("efficiency.busyTime")} <span className="efficiency-role-stat-value">{formatDurationMs(role.busyMs)}</span></span>
          <span>{t("efficiency.estimatedCost")} <span className="efficiency-role-stat-value">{formatMoney(role.estimatedCostUsd)}</span></span>
          <span>{t("efficiency.tokens")} <span className="efficiency-role-stat-value">{formatTokens(role.totalTokens)}</span></span>
        </span>
      </summary>
      <div className="efficiency-role-body">
        <p className="efficiency-dim">
          {t("efficiency.effortLabel").replace("{value}", efforts)}
          {` · ${t("efficiency.requestsValue").replace("{value}", String(role.requestCount))}`}
          {` · ${t("efficiency.toolCallsValue").replace("{value}", String(role.toolCalls))}`}
        </p>
        <dl className="efficiency-metrics">
          <Metric label={t("efficiency.unpricedRequests")} value={formatNumber(role.unpricedRequests)} />
          {/* 요청 시작→첫 토큰 평균. 각 요청 생성시간의 일부라 경과와 더하지 않고, 미기록은 0이 아니라 미측정이다. */}
          <Metric
            label={t("efficiency.firstTokenAvg")}
            value={role.ttftMs !== null && role.ttftRequests > 0
              ? formatDurationMs(role.ttftMs / role.ttftRequests)
              : t("efficiency.unmeasuredShort")}
          />
          <Metric label={t("efficiency.outputTokens")} value={formatTokens(conversationOutputTokens)} />
        </dl>
        {role.ttftRequests > 0 && role.ttftRequests < role.requestCount ? (
          <p className="efficiency-role-note">
            {t("efficiency.firstTokenPartial", { recorded: role.ttftRequests, total: role.requestCount })}
          </p>
        ) : null}
        {role.untimedRequests > 0 ? (
          <p className="efficiency-role-note">
            {t("efficiency.untimedLowerBound").replace("{value}", formatNumber(role.untimedRequests))}
          </p>
        ) : null}
        {role.unpricedRequests > 0 ? (
          <p className="efficiency-role-note">{t("efficiency.unpricedLowerBound")}</p>
        ) : null}
        {role.helpers.length > 0 ? (
          <section className="efficiency-helpers" aria-label={t("efficiency.helpersTitle")}>
            <h4 className="efficiency-helpers-title">{t("efficiency.helpersTitle")}</h4>
            <ul className="efficiency-helper-list">
              {role.helpers.map((helper) => (
                <li key={`${helper.purpose}:${helper.role ?? ""}:${helper.model}`} className="efficiency-helper">
                  <span className="efficiency-helper-name">{`${helper.purpose} · ${helper.model}`}</span>
                  <span className="efficiency-helper-value">
                    {t("efficiency.helperCallsValue", {
                      count: helper.requestCount,
                      output: formatTokens(helper.outputTokens),
                      tokens: formatTokens(helper.totalTokens),
                      cost: formatMoney(helper.estimatedCostUsd),
                    })}
                  </span>
                </li>
              ))}
            </ul>
            <p className="efficiency-role-note">{t("efficiency.helpersIncludedNote")}</p>
          </section>
        ) : null}
      </div>
    </details>
  );
}

function BottleneckRow({ item, t }: {
  item: RunBottleneck;
  t: (key: string, params?: Record<string, string | number>) => string;
}) {
  const label = item.kind === "unmeasured-gap"
    ? t("efficiency.unmeasuredGap")
    : item.id;
  return (
    <li className="efficiency-bottleneck" data-kind={item.kind}>
      <span className="efficiency-bottleneck-label">{label}</span>
      {/* 1위 대비 길이일 뿐이라 백분율을 쓰지 않는다. 생성시간을 경과로 나누면 병렬 역할에서 합이 100%를 넘는다. */}
      <span className="efficiency-meter" aria-hidden="true">
        <span
          className="efficiency-meter-fill"
          style={{ inlineSize: `${Number.isFinite(item.relative) ? Math.max(1, Math.min(100, item.relative * 100)) : 1}%` }}
        />
      </span>
      <span className="efficiency-bottleneck-value">{formatDurationMs(item.ms)}</span>
    </li>
  );
}

function GovernorDetail({ detail, t }: {
  detail: RunDetail;
  t: (key: string, params?: Record<string, string | number>) => string;
}) {
  return (
    <div className="efficiency-detail">
      <section aria-label={t("efficiency.summarySection")}>
        <h3 className="efficiency-section-title">{t("efficiency.summarySection")}</h3>
        <div className="efficiency-dual">
          <div className="efficiency-dual-cell">
            <span className="efficiency-dual-label">{t("efficiency.elapsed")}</span>
            <span className="efficiency-dual-value">{formatDurationMs(detail.wallClockMs)}</span>
          </div>
          <div className="efficiency-dual-cell">
            <span className="efficiency-dual-label">{t("efficiency.busyTotal")}</span>
            <span className="efficiency-dual-value">{formatDurationMs(detail.busyMs)}</span>
          </div>
        </div>
        <p className="efficiency-note">{t("efficiency.noSumNote")}</p>
        <dl className="efficiency-metrics">
          <Metric label={t("efficiency.estimatedCost")} value={formatMoney(detail.estimatedCostUsd)} />
          <Metric label={t("efficiency.tokens")} value={formatTokens(detail.totalTokens)} />
          <Metric label={t("efficiency.harness")} value={harnessLabel(detail.harnessRevision, t)} />
        </dl>
        {detail.unpricedRequests > 0 ? (
          <p className="efficiency-note">{t("efficiency.unpricedLowerBound")}</p>
        ) : null}
      </section>
      <section aria-label={t("efficiency.bottlenecksSection")}>
        <h3 className="efficiency-section-title">{t("efficiency.bottlenecksSection")}</h3>
        <p className="efficiency-note">{t("efficiency.bottleneckOrderNote")}</p>
        {detail.bottlenecks.length > 0 ? (
          <ol className="efficiency-bottlenecks">
            {detail.bottlenecks.map((item) => (
              <BottleneckRow key={`${item.kind}:${item.id}`} item={item} t={t} />
            ))}
          </ol>
        ) : (
          <p className="efficiency-empty">{t("efficiency.bottlenecksEmpty")}</p>
        )}
        {detail.unmeasuredMs > 0 ? (
          <p className="efficiency-note">
            {t("efficiency.unmeasuredGapValue").replace("{value}", formatDurationMs(detail.unmeasuredMs))}
          </p>
        ) : null}
      </section>
      <section aria-label={t("efficiency.rolesSection")}>
        <h3 className="efficiency-section-title">{t("efficiency.rolesSection")}</h3>
        {detail.roles.length > 0 ? (
          // run이 바뀌면 펼침 상태를 이어받지 않고 모두 접힌 채로 다시 시작한다.
          <div key={detail.runId} className="efficiency-roles">
            {detail.roles.map((role) => <RoleRow key={role.id} role={role} t={t} />)}
          </div>
        ) : (
          <p className="efficiency-empty">{t("efficiency.rolesEmpty")}</p>
        )}
      </section>
      {detail.toolTotals.length > 0 ? (
        <section aria-label={t("efficiency.toolsSection")}>
          <h3 className="efficiency-section-title">{t("efficiency.toolsSection")}</h3>
          <dl className="efficiency-metrics">
            {detail.toolTotals.map((tool) => (
              <Metric
                key={tool.toolName}
                label={[
                  tool.toolName,
                  t("efficiency.toolFailedValue").replace("{value}", String(tool.failed)),
                  ...(tool.noMatch > 0 ? [t("efficiency.toolNoMatchValue").replace("{value}", String(tool.noMatch))] : []),
                  ...(tool.cancelled > 0 ? [t("efficiency.toolCancelledValue").replace("{value}", String(tool.cancelled))] : []),
                  ...(tool.refused > 0 ? [`${t("toolRun.refused")} ${tool.refused}`] : []),
                  ...(tool.scriptError > 0 ? [`${t("toolRun.scriptError")} ${tool.scriptError}`] : []),
                ].join(" · ")}
                value={formatNumber(tool.calls)}
              />
            ))}
          </dl>
        </section>
      ) : null}
      {/* 기록을 요청 단위로 다시 맞춘 근사 보기. 열 때만 읽고, run이 바뀌면 닫힌 상태로 돌아간다. */}
      <RunTurnView key={detail.runId} runId={detail.runId} t={t} />
    </div>
  );
}

function configRoleSummary(roles: ExperimentConfigRole[]): string {
  return roles.map((role) => {
    const effort = role.effort ?? "–";
    const count = role.count > 1 ? ` x${role.count}` : "";
    return `${role.kind} ${role.model}:${effort}${count}`;
  }).join(" · ");
}

/** 어떤 기록을 세었는지 숫자로 못 박는다. 범위는 색이 아니라 문자로 말한다. */
function ScopeSummary({
  response,
  t,
}: {
  response: ExperimentResponse;
  t: (key: string, params?: Record<string, string | number>) => string;
}) {
  return (
    <section className="efficiency-card">
      <dl className="m-0 grid grid-cols-2 gap-x-4">
        <Metric label={t("efficiency.scopeSessions")} value={formatNumber(response.sessionCount)} />
        <Metric label={t("efficiency.scopeRuns")} value={formatNumber(response.runCount)} />
        <Metric label={t("efficiency.scopeExcludedRuns")} value={formatNumber(response.excludedRunCount)} />
      </dl>
    </section>
  );
}

function ExperimentCard({
  config,
  baselineRuns,
  t,
}: {
  config: ExperimentConfig;
  baselineRuns: number;
  t: (key: string, params?: Record<string, string | number>) => string;
}) {
  const share = baselineRuns > 0 ? config.runCount / baselineRuns : 0;
  const reworkRate = config.runCount > 0 ? config.reworkRuns / config.runCount : 0;
  const errorRate = config.runCount > 0 ? config.errorRuns / config.runCount : 0;
  const harness = harnessSummary(config.harnesses, t);
  return (
    <section className="efficiency-card">
      <p className="efficiency-model-line" title={configRoleSummary(config.roles)}>
        {configRoleSummary(config.roles)}
      </p>
      <p className="efficiency-dim font-mono tabular-nums" title={harness.full}>
        {t("efficiency.harnessValue").replace("{value}", harness.text)}
      </p>
      {config.roles.some((role) => role.pairing === "unknown") ? (
        <p className="efficiency-note">{t("efficiency.mixedPairingNote")}</p>
      ) : null}
      <div className="efficiency-bottleneck-top">
        <span className="efficiency-dim">
          {t("efficiency.runsValue").replace("{value}", String(config.runCount))}
        </span>
        <span className="font-mono text-xs tabular-nums text-text">{formatPercent(share)}</span>
      </div>
      <RatioBar share={share} label={formatPercent(share)} />
      <dl className="m-0 grid grid-cols-2 gap-x-4">
        <Metric label={t("efficiency.medianElapsed")} value={formatDurationMs(config.medianWallClockMs)} />
        <Metric label={t("efficiency.medianBusy")} value={formatDurationMs(config.medianBusyMs)} />
        <Metric label={t("efficiency.medianTokens")} value={formatTokens(config.medianTotalTokens)} />
        <Metric label={t("efficiency.medianEstimatedCost")} value={formatMoney(config.medianEstimatedCostUsd)} />
        <Metric label={t("efficiency.totalEstimatedCost")} value={formatMoney(config.totalEstimatedCostUsd)} />
        <Metric label={t("efficiency.reworkRate")} value={formatPercent(reworkRate, 1)} />
        <Metric label={t("efficiency.errorRate")} value={formatPercent(errorRate, 1)} />
        <Metric label={t("efficiency.unpricedRuns")} value={formatNumber(config.unpricedRuns)} />
        <Metric label={t("efficiency.untimedRuns")} value={formatNumber(config.untimedRuns)} />
      </dl>
      {config.untimedRuns > 0 ? (
        <p className="efficiency-note">
          {t("efficiency.untimedMedianLowerBound").replace("{value}", formatNumber(config.untimedRuns))}
        </p>
      ) : null}
      {config.unpricedRuns > 0 ? (
        <p className="efficiency-note">{t("efficiency.unpricedLowerBound")}</p>
      ) : null}
    </section>
  );
}

/**
 * 효율 패널. Governor(실행 통제)와 Experiment Lab(구성 비교) 두 보기를
 * 제공한다. ResourcePanel과 같은 섹션·빈 상태·스크롤 구조를 쓰며, 이미
 * 쌓인 기록만 읽는다.
 */
export function EfficiencyPanel({
  open,
  sessionId,
  activeTab,
  onTabChange,
  client,
  className,
}: EfficiencyPanelProps) {
  const headingId = useId();
  const tabPanelId = useId();
  const { t } = useI18n();
  const visible = open;
  const xray = useRunXray({ sessionId, visible, activeTab, client });
  const [manualFolder, setManualFolder] = useState<string>("");
  const response = xray.experiments.data;
  const folders = xray.experiments.previous?.folders ?? [];
  const baselineRuns = useMemo(
    () => response?.configs.reduce((max, config) => Math.max(max, config.runCount), 0) ?? 0,
    [response],
  );
  const { folder: effectiveFolder, scope, harness, groupBy } = xray.filters;
  const harnessOptions = response?.harnesses ?? [];

  if (!open) return null;

  const busy = activeTab === "governor" ? xray.list.loading || xray.detail.loading || xray.older.loading : xray.experiments.loading;
  const refreshLabel = busy ? t("efficiency.refreshing") : t("efficiency.refresh");
  const timestampLabel = activeTab === "governor"
    ? (xray.runs.length > 0 ? t("efficiency.runsValue", { value: xray.runs.length }) : "")
    : (response ? t("efficiency.runsValue", { value: response.runCount }) : "");

  const renderGovernor = () => {
    if (!sessionId) return <p className="efficiency-empty">{t("efficiency.noSession")}</p>;
    if (xray.list.loading && !xray.runs.length) {
      return <div className="p-4 text-sm text-text-muted" role="status">{t("efficiency.loadingRuns")}</div>;
    }
    if (xray.list.error === null && xray.list.data && !xray.runs.length) {
      return <p className="efficiency-empty">{t("efficiency.runsEmpty")}</p>;
    }
    return (
      <div className="efficiency-governor">
        {xray.list.error && <ReadError label={t("efficiency.runsError")} error={xray.list.error} />}
        <ul className="efficiency-run-list">
          {xray.runs.map((run) => (
            <RunListItem
              key={run.runId}
              run={run}
              detail={xray.selectedRunId === run.runId ? xray.detail : null}
              onSelect={() => xray.selectRun(xray.selectedRunId === run.runId ? null : run.runId)}
              t={t}
            />
          ))}
        </ul>
        {xray.older.remaining > 0 && (
          <div className="px-4 py-2">
            <ActionButton variant="neutralWeak" size="xsmall" onClick={xray.older.load} disabled={busy}>
              {xray.older.loading ? t("efficiency.loadingRuns") : t("efficiency.older", { value: Math.min(xray.older.remaining, RUN_LIST_DEFAULT_LIMIT) })}
            </ActionButton>
            {xray.older.error && <ReadError label={t("efficiency.runsError")} error={xray.older.error} />}
          </div>
        )}
        {!xray.selectedRunId && xray.runs.length > 0 && (
          <p className="efficiency-empty">{t("efficiency.selectRun")}</p>
        )}
      </div>
    );
  };

  const renderLab = () => {
    if (xray.experiments.loading) {
      return <div className="p-4 text-sm text-text-muted" role="status">{t("efficiency.loadingExperiments")}</div>;
    }
    if (xray.experiments.error) {
      return <ReadError label={t("efficiency.experimentsError")} error={xray.experiments.error} />;
    }
    if (!response?.configs.length) {
      return (
        <>
          <p className="efficiency-empty">{t("efficiency.experimentsEmpty")}</p>
          {/* 범위를 좁혀 0건이 된 경우에도 몇 건을 뺐는지는 남긴다. */}
          {response ? (
            <div className="efficiency-stack">
              <ScopeSummary response={response} t={t} />
            </div>
          ) : null}
          <p className="efficiency-note">{t("efficiency.difficultyNote")}</p>
          <p className="efficiency-note">{t("efficiency.harnessNote")}</p>
        </>
      );
    }
    return (
      <>
        <p className="efficiency-note">{t("efficiency.difficultyNote")}</p>
        <p className="efficiency-note">{t("efficiency.harnessNote")}</p>
        <div className="efficiency-stack">
          <ScopeSummary response={response} t={t} />
          {response.configs.map((config) => (
            <ExperimentCard
              // 표시 서명은 모델 ID에 따라 겹칠 수 있다(리터럴 `{a,b}` 모델 대 a·b 두 모델). 서버 묶음처럼
              // 역할·모델 집합·effort 집합·수로 key를 만들고, 하네스 보기에서만 revision을 더한다.
              key={JSON.stringify([
                config.roles.map((role) => [role.kind, role.models, role.efforts, role.count]),
                response.groupBy === "harness" ? config.harnesses[0]?.revision ?? null : null,
              ])}
              config={config}
              baselineRuns={baselineRuns}
              t={t}
            />
          ))}
        </div>
      </>
    );
  };

  return (
    <section
      className={classNames(
        "efficiency-panel flex min-h-0 w-full flex-col overflow-hidden bg-bg-panel text-text",
        className,
      )}
      aria-labelledby={headingId}
      aria-busy={busy}
    >
      <header className="flex min-h-12 items-center gap-3 px-3">
        <h1 id={headingId} className="m-0 text-sm font-semibold text-text">{t("efficiency.title")}</h1>
        <span className="min-w-0 flex-1 truncate text-right font-mono text-[11px] tabular-nums text-text-dim">{timestampLabel}</span>
        <ActionButton variant="neutralWeak" size="xsmall" onClick={xray.refresh} disabled={busy}>
          {refreshLabel}
        </ActionButton>
      </header>
      <div className="mx-3 mb-2 grid grid-cols-2 gap-0.5 rounded-[var(--radius-control)] bg-[var(--bg-rail)] p-0.5" role="tablist" aria-label={t("efficiency.title")}>
        {(["governor", "lab"] as const).map((tab) => (
          <button
            key={tab}
            type="button"
            role="tab"
            aria-selected={activeTab === tab}
            id={`${tabPanelId}-${tab}-tab`}
            aria-controls={tabPanelId}
            className={classNames(
              "min-h-10 rounded-[var(--radius-control)] px-4 text-sm text-text-muted hover:bg-bg-hover",
              activeTab === tab && "bg-bg-raised font-semibold text-text hover:bg-bg-raised",
            )}
            onClick={() => onTabChange(tab)}
          >
            {tab === "governor" ? t("efficiency.governor") : t("efficiency.lab")}
          </button>
        ))}
      </div>
      {activeTab === "lab" ? (
        <div className="efficiency-folderbar">
          <label className="efficiency-folder-label" htmlFor={`${tabPanelId}-folder`}>
            {t("efficiency.folder")}
          </label>
          <select
            id={`${tabPanelId}-folder`}
            className="efficiency-folder-select"
            value={effectiveFolder ?? ""}
            onChange={(event) => {
              const next = event.target.value === "" ? null : event.target.value;
              setManualFolder(next ?? "");
              xray.changeFilters({ folder: next });
            }}
          >
            <option value="">{t("efficiency.folderAll")}</option>
            {folders.map((folder) => (
              <option key={folder} value={folder}>{folder}</option>
            ))}
            {effectiveFolder && !folders.includes(effectiveFolder) ? (
              <option value={effectiveFolder}>{effectiveFolder}</option>
            ) : null}
          </select>
          <input
            className="efficiency-folder-input"
            value={manualFolder}
            placeholder={t("efficiency.folderPlaceholder")}
            aria-label={t("efficiency.folder")}
            onChange={(event) => setManualFolder(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                const next = manualFolder.trim() || null;
                xray.changeFilters({ folder: next });
              }
            }}
          />
          <label className="efficiency-folder-label" htmlFor={`${tabPanelId}-harness`}>
            {t("efficiency.harness")}
          </label>
          <select
            id={`${tabPanelId}-harness`}
            className="efficiency-folder-select font-mono"
            value={harness ?? ""}
            onChange={(event) => xray.changeFilters({ harness: event.target.value || null })}
          >
            <option value="">{t("efficiency.harnessAll")}</option>
            {harnessOptions.map((entry) => (
              <option key={entry.revision ?? HARNESS_UNKNOWN_FILTER} value={entry.revision ?? HARNESS_UNKNOWN_FILTER}>
                {`${harnessLabel(entry.revision, t)} (${entry.runCount})`}
              </option>
            ))}
            {harness && !harnessOptions.some((entry) => (entry.revision ?? HARNESS_UNKNOWN_FILTER) === harness) ? (
              <option value={harness}>
                {harness === HARNESS_UNKNOWN_FILTER ? t("efficiency.harnessUnknown") : harness.slice(0, 7)}
              </option>
            ) : null}
          </select>
          <div className="col-span-full flex flex-col items-start gap-2">
            <ToggleButton
              variant="neutralWeak"
              size="xsmall"
              pressed={scope === "attributed"}
              onPressedChange={(pressed) => xray.changeFilters({ scope: pressed ? "attributed" : "all" })}
            >
              {t("efficiency.scopeAttributed")}
            </ToggleButton>
            {/* 배지는 SEED 레시피가 120px에서 자르므로 범위명만 짧게 쓴다. */}
            <Badge tone={scope === "attributed" ? "informative" : "neutral"} variant="weak" size="medium">
              {t(scope === "attributed" ? "efficiency.scopeAttributed" : "efficiency.scopeAll")}
            </Badge>
            <ToggleButton
              variant="neutralWeak"
              size="xsmall"
              pressed={groupBy === "harness"}
              onPressedChange={(pressed) => xray.changeFilters({ groupBy: pressed ? "harness" : "config" })}
            >
              {t("efficiency.groupByHarness")}
            </ToggleButton>
          </div>
        </div>
      ) : null}
      <div
        id={tabPanelId}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
        role="tabpanel"
        aria-labelledby={`${tabPanelId}-${activeTab}-tab`}
      >
        {activeTab === "governor" ? renderGovernor() : renderLab()}
      </div>
    </section>
  );
}
