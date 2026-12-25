import { comparePace, paceSlack, type PaceRank } from "./account-pace";
import { accountWindows, hasAccountFiveHour, usageWindow } from "./composer-usage";
import { limitExhausted, MAIN_PRESETS, mainPresetSelection, type UsageLimit, type UsageReport } from "./hanse-resource-client";

function appliesTo(scope: UsageLimit["scope"], model: string): boolean {
  if (typeof scope?.modelId === "string" && scope.modelId) return scope.modelId.toLowerCase() === model;
  return typeof scope?.tier === "string" && !!scope.tier && model.includes(scope.tier.toLowerCase());
}

/** Recommend and display the same capacity a request for this model can actually use. */
function seat(report: UsageReport, now: number, modelId?: string) {
  const { weekly, fiveHour } = accountWindows(report);
  const model = modelId?.toLowerCase();
  let hasShortLimit = !!fiveHour;
  let shortUnknown = false;
  let hasWeek = false;
  let unavailable = (report.autoBlockedUntilMs ?? 0) > now || !!(fiveHour && limitExhausted(fiveHour.limit));
  const rank: PaceRank = { fiveHour: fiveHour?.limit.amount?.usedFraction ?? 0, slack: Infinity, weekly: 0 };
  for (const meter of report.limits ?? []) {
    if (meter !== weekly?.limit && (!model || !appliesTo(meter.scope, model))) continue;
    const window = usageWindow(meter);
    if (!window) continue;
    const exhausted = limitExhausted(meter);
    const used = exhausted ? 1 : meter.amount?.usedFraction;
    if (window === "5h") {
      unavailable ||= exhausted;
      if (used === undefined || !Number.isFinite(used)) shortUnknown = true;
      else {
        hasShortLimit = true;
        rank.fiveHour = Math.max(rank.fiveHour, used);
      }
      continue;
    }
    if (used === undefined || !Number.isFinite(used)) continue;
    hasWeek = true;
    unavailable ||= exhausted;
    rank.weekly = Math.max(rank.weekly, used);
    rank.slack = Math.min(rank.slack, paceSlack(used, meter.window?.resetsAt, now, meter.window?.durationMs));
  }
  const left = hasWeek ? Math.max(0, 100 - Math.round(rank.weekly * 100)) : null;
  const shortLow = shortUnknown || (!fiveHour && hasAccountFiveHour(report)) || 100 - Math.round(rank.fiveHour * 100) < 15;
  return { unavailable, weekly, hasShortLimit, shortLow, left, rank };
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
  if (!primary.some(a => a.left !== null || a.hasShortLimit)) return null;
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
    const { unavailable, weekly, shortLow, left } = candidate;
    if (unavailable || !weekly || left === null || left < 30 || shortLow) return [];
    return [{ entry, rank: candidate.rank, left }];
  });
  candidates.sort((a, b) => comparePace(a.rank, b.rank) || a.entry.oauthPosition! - b.entry.oauthPosition!);
  const best = candidates[0];
  if (!best) return null;
  return { tight: true, total, count, max, left: best.left, preset: mainPresetSelection(best.entry), primaryProvider, targetProvider };
}
