import { comparePace, paceSlack, WEEK_MS, type PaceRank } from "./account-pace";
import { accountWindows, hasAccountFiveHour } from "./composer-usage";
import { limitExhausted, MAIN_PRESETS, mainPresetSelection, type UsageLimit, type UsageReport } from "./hanse-resource-client";

/** Readable weekly meters scoped to `modelId` by tier or exact id; another family's meters never apply. */
function scopedWeekly(report: UsageReport, modelId: string): UsageLimit[] {
  const model = modelId.toLowerCase();
  return (report.limits ?? []).filter(limit => {
    const { tier, modelId: scoped, windowId } = limit.scope ?? {};
    const weekly = limit.window?.durationMs !== undefined ? limit.window.durationMs === WEEK_MS : typeof windowId === "string" && windowId.toLowerCase() === "7d";
    const forModel = (typeof tier === "string" && model.includes(tier.toLowerCase())) || (typeof scoped === "string" && scoped.toLowerCase() === model);
    const used = limit.amount?.usedFraction;
    return weekly && forModel && ((typeof used === "number" && Number.isFinite(used)) || limitExhausted(limit));
  });
}

/** Recommend and display the same capacity a request for this model can actually use. */
function seat(report: UsageReport, now: number, modelId?: string) {
  const { weekly, fiveHour } = accountWindows(report);
  const meters = modelId ? scopedWeekly(report, modelId) : [];
  if (weekly) meters.push(weekly.limit);
  let unavailable = (report.autoBlockedUntilMs ?? 0) > now || !!(fiveHour && limitExhausted(fiveHour.limit));
  const rank: PaceRank = { fiveHour: fiveHour?.limit.amount?.usedFraction ?? 0, slack: Infinity, weekly: 0 };
  for (const meter of meters) {
    // Both meter readers accept only a finite fraction or a positive exhaustion signal.
    const exhausted = limitExhausted(meter);
    const used = exhausted ? 1 : meter.amount?.usedFraction;
    if (used === undefined) continue;
    unavailable ||= exhausted;
    rank.weekly = Math.max(rank.weekly, used);
    rank.slack = Math.min(rank.slack, paceSlack(used, meter.window?.resetsAt, now, meter.window?.durationMs));
  }
  const left = meters.length ? Math.max(0, 100 - Math.round(rank.weekly * 100)) : null;
  return { unavailable, weekly, fiveHour, left, rank };
}

export type QuotaGuardProvider = "anthropic" | "openai-codex";

/** Whether the guard covers this default provider; a missing default is not covered. */
export function isQuotaGuardProvider(provider?: string | null): provider is QuotaGuardProvider {
  return provider === "anthropic" || provider === "openai-codex";
}

/**
 * Recommends a seat of the other provider when the default model's provider is short on quota.
 * Pass `null` when no default model is set: omitting the argument means Codex.
 */
export function evaluateNewSessionQuotaGuard(
  reports: readonly UsageReport[],
  now: number,
  primaryProvider: string | null = "openai-codex",
  primaryModelId?: string,
) {
  if (!isQuotaGuardProvider(primaryProvider)) return null;
  const targetProvider: QuotaGuardProvider = primaryProvider === "anthropic" ? "openai-codex" : "anthropic";
  const active = reports.filter(r => !r.disabled && r.accountRole !== "usage-only" && r.accountRole !== "auth-error");
  const primary = active.filter(r => r.provider === primaryProvider).map(r => seat(r, now, primaryModelId));
  if (!primary.some(a => a.left !== null || a.fiveHour)) return null;
  const total = primary.length;
  const count = primary.filter(a => a.unavailable).length;
  const available = primary.filter(a => !a.unavailable && a.left !== null && a.left > 15).length;
  const weeks = primary.flatMap(a => a.left !== null ? [a.left] : []);
  const max = weeks.length === total ? Math.max(...weeks) : null;
  const lowAverage = weeks.length === total && weeks.reduce((sum, n) => sum + n, 0) <= total * 35;
  const scarce = total >= 2 && available <= 1 && (count > 0 || lowAverage);
  if (!scarce && count !== total && (max === null || max > 25)) return null;

  const candidates = active.flatMap(report => {
    if (report.provider !== targetProvider) return [];
    const entry = MAIN_PRESETS.find(p => p.provider === report.provider && p.oauthPosition === report.oauthPosition);
    if (!entry) return [];
    const candidate = seat(report, now, entry.model);
    const { unavailable, weekly, fiveHour, left } = candidate;
    if (unavailable || !weekly || left === null || left < 30 || (fiveHour && fiveHour.percent < 15)) return [];
    // Ambiguous or unreadable meters are not the same as an absent 5h window.
    if (!fiveHour && hasAccountFiveHour(report)) return [];
    return [{ entry, rank: candidate.rank, left }];
  });
  candidates.sort((a, b) => comparePace(a.rank, b.rank) || a.entry.oauthPosition! - b.entry.oauthPosition!);
  const best = candidates[0];
  if (!best) return null;
  return { tight: true, total, count, max, left: best.left, preset: mainPresetSelection(best.entry), primaryProvider, targetProvider };
}
