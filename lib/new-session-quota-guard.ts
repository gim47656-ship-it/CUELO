import { comparePace, paceSlack, WEEK_MS, type PaceRank } from "./account-pace";
import { accountWindows, hasAccountFiveHour } from "./composer-usage";
import { characterRoster, limitExhausted, MAIN_PRESETS, mainPresetSelection, type UsageLimit, type UsageReport } from "./hanse-resource-client";

function account(report: UsageReport, now: number) {
  const { weekly, fiveHour } = accountWindows(report);
  const blocked = typeof report.autoBlockedUntilMs === "number" && report.autoBlockedUntilMs > now;
  const exhausted = !!(weekly && limitExhausted(weekly.limit)) || !!(fiveHour && limitExhausted(fiveHour.limit));
  return { weekly, fiveHour, unavailable: blocked || exhausted };
}

/** The shared weekly meter plus the model-scoped weekly meters that cap `modelId`. */
function paceRank(report: UsageReport, shared: UsageLimit, fiveHour: UsageLimit | undefined, modelId: string, now: number): PaceRank {
  const model = modelId.toLowerCase();
  const applies = (limit: UsageLimit) => {
    const { tier, modelId: scoped, windowId } = limit.scope ?? {};
    const weekly = limit.window?.durationMs !== undefined ? limit.window.durationMs === WEEK_MS : typeof windowId === "string" && windowId.toLowerCase() === "7d";
    const forModel = (typeof tier === "string" && model.includes(tier.toLowerCase())) || (typeof scoped === "string" && scoped.toLowerCase() === model);
    const used = limit.amount?.usedFraction;
    return weekly && forModel && ((typeof used === "number" && Number.isFinite(used)) || limitExhausted(limit));
  };
  const meters = [shared, ...(report.limits ?? []).filter(applies)];
  const used = (limit: UsageLimit) => limit.amount?.usedFraction ?? 1;
  return {
    fiveHour: fiveHour ? used(fiveHour) : 0,
    slack: Math.min(...meters.map(m => paceSlack(used(m), m.window?.resetsAt, now, m.window?.durationMs))),
    weekly: Math.max(...meters.map(used)),
  };
}

export function evaluateNewSessionQuotaGuard(reports: readonly UsageReport[], now: number) {
  const active = reports.filter(r => !r.disabled && r.accountRole !== "usage-only" && r.accountRole !== "auth-error");
  const codex = active.filter(r => r.provider === "openai-codex").map(r => account(r, now));
  if (!codex.some(a => a.weekly || a.fiveHour)) return null;
  const total = codex.length;
  const count = codex.filter(a => a.unavailable).length;
  const available = codex.filter(a => !a.unavailable && a.weekly && a.weekly.percent > 15).length;
  const weeks = codex.flatMap(a => a.weekly ? [a.weekly.percent] : []);
  const max = weeks.length === total ? Math.max(...weeks) : null;
  const lowAverage = weeks.length === total && weeks.reduce((sum, n) => sum + n, 0) <= total * 35;
  const scarce = total >= 2 && available <= 1 && (count > 0 || lowAverage);
  if (!scarce && count !== total && (max === null || max > 25)) return null;

  const candidates = active.flatMap(report => {
    if (report.provider !== "anthropic") return [];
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
  return { tight: true, total, count, max, left: best.left, displayAlias, preset: mainPresetSelection(best.entry) };
}
