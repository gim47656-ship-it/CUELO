import type { AgentAggregate, DailyModelCost, ModelAggregate, ModelStatsSnapshot } from "@/lib/hanse-resource-client";
import type { PanelState } from "./types";
import { groupClass, groupHeadingClass, classNames } from "./styles";
import { formatCost, formatCacheRate, formatNumber, formatTokens, formatPercent, formatSeconds, dayLabel } from "./format";
import { Metric, StateNotice } from "./Primitives";

export function ModelRow({ model }: { model: ModelAggregate }) {
  const width = Math.max(1, Math.min(100, model.costShare * 100));
  // pricing 이 없는 옛 서버 응답은 지금처럼 완전한 비용으로 읽는다.
  const costComplete = model.pricing !== "unpriced" && model.pricing !== "partial";
  const costLabel = model.pricing === "unpriced"
    ? model.tokens === 0 ? "토큰 미보고" : model.model === "gpt-image-2-codex" ? "이미지 단가 구분 불가" : formatCost(0, false)
    : `${model.referenceCost ? "≈" : ""}${formatCost(model.cost, costComplete)} · ${formatPercent(model.costShare)}`;
  return (
    <section className={groupClass}>
      <div className="flex items-baseline gap-2">
        <h3 className="m-0 min-w-0 flex-1 truncate text-sm font-semibold text-text" title={model.model}>{model.model}</h3>
        <span className="text-xs text-text-muted">{model.provider}</span>
        <span className="font-mono text-xs tabular-nums text-text">{costLabel}</span>
      </div>
      <div className="my-2 h-1 overflow-hidden bg-metric-track" aria-hidden="true">
        <div className="h-full bg-metric" style={{ width: `${width}%` }} />
      </div>
      <dl className="m-0 grid grid-cols-2 gap-x-4">
        <Metric label="요청" value={formatNumber(model.requests)} />
        <Metric label="요청당" value={model.pricing === "unpriced" ? "—" : formatCost(model.costPerRequest, costComplete)} />
        <Metric label="토큰/요청" value={formatTokens(model.tokensPerRequest)} />
        <Metric label="출력/요청" value={formatTokens(model.outputPerRequest)} />
        <Metric label="캐시율" value={formatCacheRate(model.cacheRate, model.cacheStatus)} />
        <Metric label="TTFT" value={formatSeconds(model.avgTtft)} />
      </dl>
    </section>
  );
}

export function AgentRow({ agent }: { agent: AgentAggregate }) {
  const label = ({ main: "메인", subagent: "SubAgent", advisor: "advisor" } as Record<string, string>)[agent.agentType]
    ?? agent.agentType;
  const width = Math.max(1, Math.min(100, agent.costShare * 100));
  return (
    <section className={groupClass}>
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="m-0 text-sm font-semibold text-text">{label}</h3>
        <span className="font-mono text-xs tabular-nums text-text">{formatCost(agent.cost, agent.costComplete)} · {formatPercent(agent.costShare)}</span>
      </div>
      <div className="my-2 h-1 overflow-hidden bg-metric-track" aria-hidden="true">
        <div className="h-full bg-metric" style={{ width: `${width}%` }} />
      </div>
      <dl className="m-0 grid grid-cols-2 gap-x-4">
        <Metric label="요청" value={formatNumber(agent.requests)} />
        <Metric label="요청당" value={formatCost(agent.costPerRequest, agent.costComplete)} />
        <Metric label="토큰/요청" value={formatTokens(agent.tokensPerRequest)} />
      </dl>
    </section>
  );
}

export function DailyRow({ day }: { day: DailyModelCost }) {
  const names = day.models.slice(0, 3).map((model) => model.model).join(", ");
  return (
    <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-baseline gap-3 px-3 py-1.5">
      <span className="font-mono text-xs tabular-nums text-text-muted">{dayLabel(day.timestamp)}</span>
      <span className="truncate text-xs text-text-muted" title={names}>{names}</span>
      <span className="font-mono text-xs tabular-nums text-text">{formatCost(day.cost, day.costComplete)}</span>
    </div>
  );
}
export function ModelsView({ state, loading }: { state: PanelState<ModelStatsSnapshot>; loading: boolean }) {
  const data = state.data;
  const unpricedModels = data?.overall.unpricedModels ?? 0;
  const cacheExcludedModels = data?.overall.cacheExcludedModels ?? 0;
  const hasReferenceCosts = data?.models.some(model => model.referenceCost);
  return (
    <>
      <StateNotice state={state} loading={loading} subject="모델 집계" />
      {data ? (
        <>
          {hasReferenceCosts && (
            <p className="m-0 px-4 py-2 text-xs leading-5 text-text-dim">≈는 기록에 없는 비용을 공개 단가로 추정한 금액입니다. 실제 청구액이 아닙니다.</p>
          )}
          <section aria-labelledby="resource-overall-heading">
            <h2 id="resource-overall-heading" className={groupHeadingClass}>전체</h2>
            <dl className={classNames("m-0 grid grid-cols-2 gap-x-4", groupClass)}>
              <Metric label="요청" value={formatNumber(data.overall.requests)} />
              <Metric label="추정 비용" value={formatCost(data.overall.cost, data.overall.costComplete)} />
              <Metric label="토큰" value={formatTokens(data.overall.tokens)} />
              <Metric label={cacheExcludedModels > 0 ? "캐시율(일부)" : "캐시율"} value={formatPercent(data.overall.cacheRate, 1)} />
              <Metric label={unpricedModels > 0 || hasReferenceCosts ? "캐시 절감(일부)" : "캐시 절감"} value={formatPercent(data.overall.cacheSavings, 1)} />
              <Metric label="평균 TTFT" value={formatSeconds(data.overall.avgTtft)} />
            </dl>
          </section>
          <section aria-labelledby="resource-models-heading">
            <h2 id="resource-models-heading" className={groupHeadingClass}>모델별</h2>
            {data.models.length ? data.models.map((model) => <ModelRow key={`${model.provider}:${model.model}`} model={model} />) : (
              <div className="p-4 text-sm text-text-muted">모델 기록이 없습니다.</div>
            )}
          </section>
          <section aria-labelledby="resource-agents-heading">
            <h2 id="resource-agents-heading" className={groupHeadingClass}>에이전트 종류별</h2>
            {data.agents.length ? data.agents.map((agent) => <AgentRow key={agent.agentType} agent={agent} />) : (
              <div className="p-4 text-sm text-text-muted">기록이 없습니다.</div>
            )}
          </section>
          {data.daily.length ? (
            <section aria-labelledby="resource-daily-heading">
              <h2 id="resource-daily-heading" className={groupHeadingClass}>일별 추정 비용</h2>
              <div className="mx-3 mb-2 rounded-[var(--radius-surface)] bg-bg py-1.5">
                {data.daily.map((day) => <DailyRow key={day.timestamp} day={day} />)}
              </div>
            </section>
          ) : null}
          <p className="m-0 px-4 py-3 text-xs leading-5 text-text-dim">
            `omp stats` 기준 누적값입니다. 금액은 토큰 단가로 계산한 추정치이며 실제 청구액이나 구독 사용량이 아닙니다. 구독 한도 %는 계정 한도 탭에서 확인하세요.
            {unpricedModels > 0
              ? ` 가격을 다 매기지 못한 모델이 ${unpricedModels}개 있어 추정 비용·비중·캐시 절감은 단가를 아는 사용량만 셉니다. ≥가 붙은 금액은 추정 비용의 최솟값입니다. 에이전트 종류별 집계는 모델을 나누지 않아 모든 행에 ≥를 붙입니다.`
              : null}
            {cacheExcludedModels > 0
              ? ` 캐시 사용량을 보고하지 않거나 보고 여부를 알 수 없는 모델 ${cacheExcludedModels}개는 캐시율 계산에서 뺐습니다.`
              : null}
          </p>
        </>
      ) : null}
    </>
  );
}
