import type { CacheStatus } from "@/lib/hanse-resource-client";

export function formatReset(timestamp: number, now: number): string {
  const remainingMinutes = Math.floor((timestamp - now) / 60_000);
  if (remainingMinutes <= 0) return "리셋됨";
  const days = Math.floor(remainingMinutes / 1_440);
  const hours = Math.floor((remainingMinutes % 1_440) / 60);
  const minutes = remainingMinutes % 60;
  if (days > 0) return `${days}d ${hours}h 후 리셋`;
  if (hours > 0) return `${hours}h ${minutes}m 후 리셋`;
  return `${minutes}m 후 리셋`;
}

export function formatExpiry(expiresAt: string | null, now: number): string | null {
  if (!expiresAt) return null;
  const timestamp = Date.parse(expiresAt);
  if (!Number.isFinite(timestamp)) return null;
  const remainingMinutes = Math.floor((timestamp - now) / 60_000);
  if (remainingMinutes <= 0) return "만료됨";
  const days = Math.floor(remainingMinutes / 1_440);
  const hours = Math.floor((remainingMinutes % 1_440) / 60);
  const minutes = remainingMinutes % 60;
  if (days > 0) return `${days}d ${hours}h 후 만료`;
  if (hours > 0) return `${hours}h ${minutes}m 후 만료`;
  return `${minutes}m 후 만료`;
}

export function formatMoney(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  if (value === 0) return "$0";
  if (value >= 100) return `$${value.toFixed(0)}`;
  if (value >= 1) return `$${value.toFixed(2)}`;
  if (value >= 0.01) return `$${value.toFixed(3)}`;
  return `$${value.toFixed(4)}`;
}

// 비용이 하한일 때(가격표 없는 사용량이 섞임) ≥ 를 붙인다. 하한이 0 이면 아는 값이 없으므로 미상이다.
export function formatCost(value: number | null | undefined, complete: boolean | undefined): string {
  if (complete !== false) return formatMoney(value);
  if (typeof value !== "number" || !Number.isFinite(value) || value === 0) return "가격 미상";
  return `≥${formatMoney(value)}`;
}

// 캐시를 보고하지 못하는 wire 와 메타데이터가 없어 0 인지 알 수 없는 모델은 0% 로 쓰지 않는다.
export function formatCacheRate(rate: number | undefined, status: CacheStatus | undefined): string {
  if (status === "not-reported") return "미보고";
  if (status === "unknown") return "알 수 없음";
  return formatPercent(rate, 1);
}

export function formatNumber(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return Math.round(value).toLocaleString("en-US");
}

export function formatTokens(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  if (value >= 1e9) return `${(value / 1e9).toFixed(1)}B`;
  if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`;
  if (value >= 1e3) return `${Math.round(value / 1e3)}K`;
  return String(Math.round(value));
}

export function formatPercent(value: number | null | undefined, digits = 0): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(digits)}%`;
}

export function formatSeconds(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `${(value / 1_000).toFixed(1)}s`;
}

export function dayLabel(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getMonth() + 1}/${date.getDate()}`;
}
