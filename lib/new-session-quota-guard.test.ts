import { expect, test } from "bun:test";
import { applyOfficeCharacters, getOfficeCharacters, type UsageLimit, type UsageReport } from "./hanse-resource-client";
import { evaluateNewSessionQuotaGuard } from "./new-session-quota-guard";

const now = 1_800_000_000_000;
const day = 86_400_000;
const meter = (id: string, left: number, resetsAt?: number) => ({
  id, scope: { windowId: id }, amount: { usedFraction: 1 - left / 100 }, window: { resetsAt },
});
const codex = (left: number): UsageReport => ({ provider: "openai-codex", limits: [meter("7d", left)] });
const claude = (left = 60, oauthPosition = 0, reset?: number): UsageReport => ({
  provider: "anthropic", oauthPosition, limits: [meter("7d", left, reset)],
});
const check = (...reports: UsageReport[]) => evaluateNewSessionQuotaGuard(reports, now);

test("scarcity, weekly max and average boundaries", () => {
  expect(check(codex(0), codex(0), codex(93), claude())).toMatchObject({ total: 3, count: 2, max: 93 });
  expect(check(codex(0), codex(93), codex(26), claude())).toBeNull();
  expect(check(codex(15), codex(55), claude())?.tight).toBe(true);
  expect(check(codex(15), codex(56), claude())).toBeNull();
  expect(check(codex(16), codex(54), claude())).toBeNull();
  expect(check(codex(25), codex(25), claude())?.tight).toBe(true);
  expect(check(codex(25), claude())?.tight).toBe(true);
  expect(check(codex(26), claude())).toBeNull();
  expect(check({ provider: "openai-codex" }, claude())).toBeNull();
  expect(check(codex(0), codex(93), { provider: "openai-codex", limits: [meter("5h", 70)] }, claude())?.tight).toBe(true);
  expect(check({ provider: "openai-codex", limits: [meter("5h", 70)] }, claude())).toBeNull();
  const shared = { ...meter("7d", 90), scope: { windowId: "7d", shared: true } };
  expect(check({ provider: "openai-codex", limits: [shared, meter("7d", 0)] }, claude())).toBeNull();
  expect(check(claude())).toBeNull();
});

test("disabled and non-control reports never count, active blocks expire", () => {
  for (const flag of [{ disabled: true }, { accountRole: "usage-only" }, { accountRole: "auth-error" }] as const) {
    expect(check({ ...codex(0), ...flag }, codex(90), claude())).toBeNull();
    expect(check(codex(0), { ...claude(), ...flag })).toBeNull();
  }
  const blocked = { ...codex(90), autoBlockedUntilMs: now + 1 };
  expect(check(blocked, blocked, claude())?.count).toBe(2);
  expect(check({ ...blocked, autoBlockedUntilMs: now }, claude())).toBeNull();
  expect(check(codex(0), { ...claude(), autoBlockedUntilMs: now + 1 })).toBeNull();
  expect(check({ provider: "openai-codex", limits: [meter("5h", 0)] }, claude())?.count).toBe(1);
});

test("Claude needs a mapped seat and shared headroom, not a model bucket", () => {
  const fable = { ...meter("7d", 90), scope: { tier: "fable", windowId: "7d" } };
  const candidate = (...limits: UsageLimit[]) => check(codex(0), { ...claude(), limits });
  expect(check(codex(0), claude(90, 2))).toBeNull();
  expect(candidate(fable)).toBeNull();
  expect(candidate(fable, meter("7d", 29))).toBeNull();
  expect(candidate(fable, meter("7d", 60))?.left).toBe(60);
  expect(candidate(meter("7d", 30), meter("5h", 15))?.left).toBe(30);
  expect(candidate(meter("7d", 90), meter("5h", 14))).toBeNull();
  expect(candidate(meter("7d", 90), { ...meter("5h", 50), status: "exhausted" })).toBeNull();
  const exhausted: UsageLimit = { id: "5h", scope: { windowId: "5h", shared: true }, status: "exhausted" };
  expect(candidate(meter("7d", 60), exhausted)).toBeNull();
  expect(candidate(meter("7d", 60), exhausted, { ...exhausted, id: "duplicate", amount: { usedFraction: 1 } })).toBeNull();
  expect(check({ provider: "openai-codex", limits: [exhausted] }, claude())?.count).toBe(1);
});

test("5h avoidance, then weekly pace slack, weekly used, 5h used and seat order", () => {
  const week = 7 * day;
  const choice = (...options: UsageReport[]) => check(codex(10), ...options)?.preset.oauthPosition;
  const seat = (oauthPosition: number, ...limits: UsageLimit[]): UsageReport => ({ provider: "anthropic", oauthPosition, limits });
  // under-pace (half used, half the week gone) beats the account with more headroom but little elapsed
  expect(choice(claude(80, 0, now + 6 * day), claude(50, 1, now + week / 2))).toBe(1);
  // an unstarted 0% window (no reset) counts as 0 elapsed: behind an under-pace account, ahead of an over-pace one
  expect(choice(claude(100), claude(70, 1, now + day))).toBe(1);
  expect(choice(claude(60, 0, now + 6 * day), claude(100, 1))).toBe(1);
  // 5h used >= 85% goes last whatever the slack; 84% does not
  const five = (usedFraction: number): UsageLimit => ({ id: "5h", scope: { windowId: "5h" }, amount: { usedFraction } });
  expect(choice(seat(0, meter("7d", 50, now + day), five(0.85)), seat(1, meter("7d", 80, now + 6 * day), five(0.5)))).toBe(1);
  expect(choice(seat(0, meter("7d", 50, now + day), five(0.84)), seat(1, meter("7d", 80, now + 6 * day), five(0.5)))).toBe(0);
  // equal slack: lower weekly used first, then lower 5h used, then seat order
  expect(choice(claude(50, 0, now + week / 2), claude(75, 1, now + 3 * week / 4))).toBe(1);
  expect(choice(claude(50, 0, now + week / 2 - 200), claude(75, 1, now + 3 * week / 4))).toBe(0);
  const same = (oauthPosition: number, fiveLeft: number) => seat(oauthPosition, meter("7d", 60, now + day), meter("5h", fiveLeft));
  expect(choice(same(0, 40), same(1, 60))).toBe(1);
  expect(choice(same(1, 60), same(0, 60))).toBe(0);
  // a weekly meter scoped to the seat's model (opus) narrows its slack; another family's (fable) does not
  const scoped = (tier: string) => ({ ...meter("7d", 10), scope: { tier, windowId: "7d" } });
  expect(choice(seat(0, meter("7d", 60), scoped("opus")), claude(50, 1))).toBe(1);
  const opusExhausted: UsageLimit = { id: "opus", scope: { tier: "opus", windowId: "7d" }, status: "exhausted" };
  expect(choice(seat(0, meter("7d", 90), opusExhausted), claude(50, 1))).toBe(1);
  expect(choice(seat(0, meter("7d", 90), opusExhausted))).toBe(0);
  expect(choice(seat(0, meter("7d", 60), scoped("fable")), claude(50, 1))).toBe(0);
  expect(check(codex(10), seat(0, meter("7d", 60), scoped("opus")), claude(50, 1))).toMatchObject({
    left: 50, preset: { alias: "MIO(미오)", provider: "anthropic", modelId: "claude-opus-5-6", oauthPosition: 1 },
  });
});

test("office alias changes the label but not the preset identity", () => {
  const original = getOfficeCharacters();
  try {
    applyOfficeCharacters({ mode: "office", rosterAvailable: true, seats: [{
      seat: "RIN(린)", alias: "Office", id: "test", names: ["Office"], faceUrl: "", manifest: {},
      voice: { temperament: "", expression: "" },
    }] });
    expect(check(codex(0), claude())).toMatchObject({ displayAlias: "Office", preset: {
      alias: "RIN(린)", provider: "anthropic", modelId: "claude-opus-5-6", oauthPosition: 0,
    } });
  } finally { applyOfficeCharacters(original); }
});
