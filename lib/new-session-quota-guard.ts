import { comparePace, paceSlack, WEEK_MS, type PaceRank } from "./account-pace";
import { accountWindows, hasAccountFiveHour } from "./composer-usage";
import { characterRoster, limitExhausted, MAIN_PRESETS, mainPresetSelection, type UsageLimit, type UsageReport } from "./hanse-resource-client";

function account(report: UsageReport, now: number) {
  const { weekly, fiveHour } = accountWindows(report);
  const blocked = typeof report.autoBlockedUntilMs === "number" && report.autoBlockedUntilMs > now;
  const exhausted = !!(weekly && limitExhausted(weekly.limit)) || !!(fiveHour && limitExhausted(fiveHour.limit));
  return { weekly, fiveHour, unavailable: blocked || exhausted };
}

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

/** What one seat of the default provider has left: the tightest weekly percent that caps the default model. */
function primarySeat(report: UsageReport, now: number, modelId: string | undefined) {
  const { weekly, fiveHour, unavailable } = account(report, now);
  const scoped = report.provider === "anthropic" && modelId ? scopedWeekly(report, modelId) : [];
  const percents = [
    ...(weekly ? [weekly.percent] : []),
    ...scoped.map(limit => Math.min(100, Math.max(0, 100 - Math.round((limit.amount?.usedFraction ?? 1) * 100)))),
  ];
  return {
    weekly: percents.length ? Math.min(...percents) : null,
    readable: percents.length > 0 || !!fiveHour,
    unavailable: unavailable || scoped.some(limitExhausted),
  };
}

/** The shared weekly meter plus the model-scoped weekly meters that cap `modelId`. */
function paceRank(report: UsageReport, shared: UsageLimit, fiveHour: UsageLimit | undefined, modelId: string, now: number): PaceRank {
  const meters = [shared, ...scopedWeekly(report, modelId)];
  const used = (limit: UsageLimit) => limit.amount?.usedFraction ?? 1;
  return {
    fiveHour: fiveHour ? used(fiveHour) : 0,
    slack: Math.min(...meters.map(m => paceSlack(used(m), m.window?.resetsAt, now, m.window?.durationMs))),
    weekly: Math.max(...meters.map(used)),
  };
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
  const primary = active.filter(r => r.provider === primaryProvider).map(r => primarySeat(r, now, primaryModelId));
  if (!primary.some(a => a.readable)) return null;
  const total = primary.length;
  const count = primary.filter(a => a.unavailable).length;
  const available = primary.filter(a => !a.unavailable && a.weekly !== null && a.weekly > 15).length;
  const weeks = primary.flatMap(a => a.weekly !== null ? [a.weekly] : []);
  const max = weeks.length === total ? Math.max(...weeks) : null;
  const lowAverage = weeks.length === total && weeks.reduce((sum, n) => sum + n, 0) <= total * 35;
  const scarce = total >= 2 && available <= 1 && (count > 0 || lowAverage);
  if (!scarce && count !== total && (max === null || max > 25)) return null;

  const candidates = active.flatMap(report => {
    if (report.provider !== targetProvider) return [];
    const entry = MAIN_PRESETS.find(p => p.provider === report.provider && p.oauthPosition === report.oauthPosition);
    if (!entry) return [];
    const { weekly, fiveHour, unavailable } = account(report, now);
    if (unavailable || !weekly || weekly.percent < 30 || (fiveHour && fiveHour.percent < 15)) return [];
    // Ambiguous or unreadable meters are not the same as an absent 5h window.
    if (!fiveHour && hasAccountFiveHour(report)) return [];
    return [{ entry, rank: paceRank(report, weekly.limit, fiveHour?.limit, entry.model, now), left: weekly.percent }];
  });
  candidates.sort((a, b) => comparePace(a.rank, b.rank) || a.entry.oauthPosition! - b.entry.oauthPosition!);
  const best = candidates[0];
  if (!best) return null;
  const displayAlias = characterRoster().find(p => p.seed === best.entry.seed)?.alias ?? best.entry.alias;
  return { tight: true, total, count, max, left: best.left, displayAlias, preset: mainPresetSelection(best.entry), primaryProvider, targetProvider };
}
