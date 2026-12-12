// SPDX-License-Identifier: Apache-2.0
// Port of Mixdog v1.5.0 effort_judge/ladder.rs with CUELO floor/cap.
export const efforts = ['low', 'medium', 'high', 'xhigh'] as const;
export type Effort = typeof efforts[number];
export type Bounds = { floor: Effort; cap: Effort | 'max'; base?: Effort; supported?: readonly Effort[] };
export type Verdict = { probabilities: number[]; level: number; raw: Effort; effort: Effort | 'max' };
export function decide(probabilities: number[], bounds: Bounds): Verdict | null {
  if (probabilities.length !== 4 || probabilities.some(p => !Number.isFinite(p) || p < 0 || p > 1) || Math.abs(probabilities.reduce((a,b) => a+b, 0) - 1) > 1e-6) return null;
  let best = Infinity, level = 1;
  for (const pick of [1, 0, 2, 3]) {
    const cost = probabilities.reduce((s, p, actual) => s + p * (Math.abs(pick - actual) + (pick === 0 && actual >= 2 ? 3 : actual === 0 && pick >= 2 ? 1 : 0)), 0);
    if (cost < best - 1e-12) { best = cost; level = pick; }
  }
  const lo = efforts.indexOf(bounds.floor), hi = efforts.indexOf(bounds.cap === 'max' ? 'xhigh' : bounds.cap), base = efforts.indexOf(bounds.base ?? 'medium');
  const ladder = efforts.filter(e => !bounds.supported || bounds.supported.includes(e));
  const allowed = ladder.filter(e => efforts.indexOf(e) >= lo && efforts.indexOf(e) <= hi);
  if (lo < 0 || hi < 0 || base < 0 || !allowed.length) return null;
  const at = ladder.reduce((a, e, i) => Math.abs(efforts.indexOf(e) - base) < Math.abs(efforts.indexOf(ladder[a]) - base) ? i : a, 0);
  const raw = ladder[Math.max(0, Math.min(ladder.length - 1, at + level - 1))];
  const effort = efforts.indexOf(raw) < lo ? allowed[0] : efforts.indexOf(raw) > hi ? allowed[allowed.length - 1] : raw;
  // Mixdog has four classes. Promote only its strongest verdict, not a lower
  // class rounded up to xhigh on a sparse model ladder.
  return { probabilities, level, raw, effort: bounds.cap === 'max' && level === 3 && effort === 'xhigh' ? 'max' : effort };
}
