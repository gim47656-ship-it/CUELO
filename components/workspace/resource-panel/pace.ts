import type { UsageLimit } from "@/lib/hanse-resource-client";
import type { Pace } from "./types";

export const DAY_MS = 86_400_000;

export function paceOf(limit: UsageLimit, now: number): Pace | null {
  const window = limit.window;
  const usedFraction = limit.amount?.usedFraction;
  if (!window?.resetsAt || typeof usedFraction !== "number") return null;

  const remainingMs = Math.max(0, window.resetsAt - now);
  const usedPct = usedFraction * 100;
  const leftPct = Math.max(0, 100 - usedPct);
  if (!window.durationMs) {
    const remainingDays = remainingMs / DAY_MS;
    return {
      burnOnly: true,
      unit: "하루",
      partial: remainingDays < 1,
      burn: remainingDays >= 1 ? leftPct / remainingDays : leftPct,
    };
  }

  const elapsedMs = Math.min(window.durationMs, Math.max(0, window.durationMs - remainingMs));
  const perDay = window.durationMs > 12 * 3_600_000;
  const unitMs = perDay ? DAY_MS : 3_600_000;
  const slots = window.durationMs / unitMs;
  const remainingSlots = remainingMs / unitMs;
  const pacePct = (elapsedMs / window.durationMs) * 100;
  return {
    burnOnly: false,
    unit: perDay ? "하루" : "시간",
    partial: remainingSlots < 1,
    burn: remainingSlots >= 1 ? leftPct / remainingSlots : leftPct,
    pacePct,
    deltaPct: usedPct - pacePct,
    nominal: 100 / slots,
  };
}
