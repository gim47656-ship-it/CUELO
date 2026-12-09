import type { UsageDaySlot, UsageLimit } from "@/lib/hanse-resource-client";
import { classNames } from "./styles";
import { formatReset } from "./format";
import { paceOf } from "./pace";
import { Metric } from "./Primitives";

/** 구간 경계 시각. 날짜와 분까지 보여야 "어디서 끊긴 구간인지"를 읽을 수 있다. */
export function slotStamp(timestamp: number): string {
  const date = new Date(timestamp);
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${date.getMonth() + 1}/${date.getDate()} ${hours}:${minutes}`;
}

export function formatGap(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes}분`;
  return `${Math.floor(minutes / 60)}시간 ${minutes % 60}분`;
}

/**
 * 구간 실측 한 줄. 품질은 색이 아니라 기호와 낱말이 나른다 — 추정값에 `≈`와 「추정」이
 * 붙고, 표본이 없으면 숫자를 지어내지 않고 「기록 부족」이라고 적는다.
 */
export function slotReadout(daySlot: UsageDaySlot | undefined): string | null {
  if (!daySlot) return null;
  if (daySlot.quality === "unknown" || daySlot.usedPct == null) return "구간 사용 — 기록 부족";
  if (daySlot.quality === "approx") return `구간 사용 ≈${daySlot.usedPct.toFixed(0)}% · 추정`;
  if (daySlot.quality === "estimate") return `구간 사용 ≥${daySlot.usedPct.toFixed(0)}% · 추정`;
  return `구간 사용 ${daySlot.usedPct.toFixed(1)}%`;
}

export function slotQuality(daySlot: UsageDaySlot): string {
  if (daySlot.quality === "unknown") return "기록 부족 · 구간 시작 전 표본이 없습니다";
  if (daySlot.quality === "estimate") {
    const since = daySlot.firstSeenAt == null ? "?" : slotStamp(daySlot.firstSeenAt);
    return `추정 · 구간 시작 표본이 없어 ${since}부터 센 최소량${daySlot.paceOver ? " · 주간 진도 초과" : ""}`;
  }
  const gap = daySlot.gapMs == null || daySlot.gapMs === 0 ? null : formatGap(daySlot.gapMs);
  if (daySlot.quality === "exact") return gap ? `실측 · 경계 ${gap} 전 표본` : "실측 · 구간 시작이 창의 시작";
  return `추정 · 경계 ${gap ?? "?"} 전 표본`;
}

export function UsageMeter({ limit, now, detailed }: { limit: UsageLimit; now: number; detailed: boolean }) {
  const fraction = typeof limit.amount?.usedFraction === "number" ? limit.amount.usedFraction : 0;
  const barPct = Math.max(0, Math.min(100, fraction * 100));
  const roundedPct = Math.round(fraction * 100);
  const pace = paceOf(limit, now);
  const daySlot = limit.daySlot;
  // 막대 위의 「이번 구간」 띠. 실측이 있을 때만 그린다.
  const bandStart = daySlot?.usedPct == null || daySlot.baselinePct == null
    ? null
    : Math.max(0, Math.min(daySlot.baselinePct, 100));
  const bandEnd = bandStart == null ? null : Math.max(bandStart, Math.min(fraction * 100, 100));
  const pacePosition = pace?.pacePct == null ? null : Math.min(pace.pacePct, 99.6);
  const reached = fraction >= 1;
  const critical = roundedPct >= 90;
  // 꼬리표는 예외에만 단다. 페이스보다 느린 것은 정상이고 그 사실은 막대의 페이스 눈금이
  // 이미 말한다 — 모든 행에 「여유」를 붙이면 그것이 다시 숫자의 벽이 된다.
  const overPacePct = pace?.deltaPct != null && pace.deltaPct >= 0.5 ? pace.deltaPct : null;
  const slot = slotReadout(daySlot);

  return (
    <div className="usage-limit py-2">
      <div className="flex items-baseline justify-between gap-2">
        <span className="min-w-0 flex-1 truncate text-[13px] text-text-muted">{limit.label || limit.id}</span>
        {reached ? <span className="usage-chip" data-tone="danger">{fraction > 1 ? "한도 초과" : "한도 도달"}</span> : null}
        {overPacePct != null ? (
          <span className="usage-chip" data-tone="warning">{`과속 +${overPacePct.toFixed(1)}%`}</span>
        ) : null}
        <span className={classNames(
          "shrink-0 font-mono text-sm font-semibold tabular-nums",
          critical ? "text-danger" : "text-text",
        )}>
          {roundedPct}%
        </span>
      </div>
      <div
        className="relative mt-1 h-3.5 bg-metric-track"
        role="progressbar"
        aria-label={`${limit.label || limit.id} 사용량`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={roundedPct}
      >
        <div
          className={classNames("absolute inset-y-0 left-0", critical ? "bg-danger" : "bg-metric")}
          style={{ width: `${barPct}%` }}
        />
        {bandStart != null && bandEnd != null && bandEnd > bandStart ? (
          <div
            className="absolute inset-y-0 bg-metric-recent"
            style={{
              left: `${bandStart}%`,
              width: `${bandEnd - bandStart}%`,
            }}
          />
        ) : null}
        {pacePosition != null ? (
          <div
            className="absolute -inset-y-1 w-0.5 bg-text"
            style={{ left: `${pacePosition}%` }}
            aria-hidden="true"
          />
        ) : null}
        {fraction > 1 ? <div className="absolute inset-y-0 right-0 w-1 bg-danger" aria-hidden="true" /> : null}
      </div>
      {slot || limit.window?.resetsAt ? (
        <div className="mt-1 flex items-baseline justify-between gap-3 font-mono text-[11px] tabular-nums text-text-muted">
          <span className="min-w-0 truncate">{slot ?? ""}</span>
          {limit.window?.resetsAt ? <span className="shrink-0">{formatReset(limit.window.resetsAt, now)}</span> : null}
        </div>
      ) : null}
      {detailed ? (
        <dl className="m-0 mt-1.5">
          {pace?.pacePct != null ? <Metric label="페이스" value={`${pace.pacePct.toFixed(1)}%`} /> : null}
          {pace ? (
            <Metric
              label={pace.partial ? "남은 한도" : `앞으로 ${pace.unit}`}
              value={`${pace.burn.toFixed(1)}%`}
            />
          ) : null}
          {pace?.nominal != null ? (
            <Metric
              label="균등 배분 기준"
              value={`${pace.nominal.toFixed(1)}%/${pace.unit === "하루" ? "일" : "시간"} · 계산값`}
            />
          ) : null}
          {daySlot ? (
            <Metric
              label="구간"
              value={`${slotStamp(daySlot.slotStart)} ~ ${slotStamp(daySlot.slotEnd)} · ${daySlot.slotIndex + 1}/${daySlot.slotCount}`}
            />
          ) : null}
          {daySlot ? <Metric label="기록 품질" value={slotQuality(daySlot)} /> : null}
        </dl>
      ) : null}
    </div>
  );
}
