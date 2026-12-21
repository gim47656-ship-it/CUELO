/**
 * Weekly pace shared by the Claude recommendation and the nightly first-account check.
 * Slack = elapsed share of the window minus used share: an account behind its own clock is drained first.
 * A window without a reset time has not started, so its elapsed share is 0 (an idle 0% window sits at 0).
 */
export const WEEK_MS = 7 * 86_400_000;
const FIVE_HOUR_AVOID = 0.85;
/** Slack differences below this are float residue (one week is ~6e8 ms, so 1 ms is ~1.7e-9), not a pace difference. */
const SLACK_EPSILON = 1e-12;

export function paceSlack(used: number, resetsAt: number | null | undefined, now: number, durationMs = WEEK_MS): number {
  const elapsed = typeof resetsAt === "number" && Number.isFinite(resetsAt)
    ? Math.min(1, Math.max(0, 1 - (resetsAt - now) / durationMs))
    : 0;
  return elapsed - used;
}

export interface PaceRank {
  /** 5h used fraction; >= FIVE_HOUR_AVOID goes last. */
  fiveHour: number;
  /** Smallest slack among the shared weekly meter and the weekly meters that apply to the model. */
  slack: number;
  /** Largest used fraction among those weekly meters. */
  weekly: number;
}

/** Negative when `a` should be used before `b`, 0 on a full tie. */
export function comparePace(a: PaceRank, b: PaceRank): number {
  return Number(a.fiveHour >= FIVE_HOUR_AVOID) - Number(b.fiveHour >= FIVE_HOUR_AVOID)
    || (Math.abs(b.slack - a.slack) > SLACK_EPSILON ? Math.sign(b.slack - a.slack) : 0)
    || Math.sign(a.weekly - b.weekly)
    || Math.sign(a.fiveHour - b.fiveHour);
}
