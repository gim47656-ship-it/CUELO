import { expect, test } from "bun:test";
import type { UsageLimit, UsageReport } from "./hanse-resource-client";
import { evaluateNewSessionQuotaGuard, isQuotaGuardProvider } from "./new-session-quota-guard";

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
  expect(candidate(meter("7d", 110))).toBeNull();
  expect(candidate(meter("7d", 60), meter("5h", 110))).toBeNull();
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
  expect(choice(seat(0, meter("7d", 90), opusExhausted))).toBeUndefined();
  expect(choice(seat(0, meter("7d", 60), scoped("fable")), claude(50, 1))).toBe(0);
  expect(check(codex(10), seat(0, meter("7d", 60), scoped("opus")), claude(50, 1))).toMatchObject({
    left: 50, preset: { alias: "Claude 2", provider: "anthropic", modelId: "claude-opus-5-6", oauthPosition: 1 },
  });
});

test("a target seat must clear the weekly threshold for the model, and becomes eligible again after a reset", () => {
  const offer = (left: number) => check(codex(0), seat("anthropic", 0, meter("7d", 90), scopedTo({ tier: "opus" }, left)));
  for (const left of [0, 1, 29]) expect(offer(left)).toBeNull();
  expect(offer(30)).toMatchObject({ left: 30, preset: { alias: "Claude 1" } });
  expect(offer(100)).toMatchObject({ left: 90, preset: { alias: "Claude 1" } });
  const explicit = { ...scopedTo({ modelId: "claude-opus-5-6" }, 90), status: "exhausted" } as const;
  expect(check(codex(0), seat("anthropic", 0, meter("7d", 90), explicit))).toBeNull();
  expect(check(codex(0), seat("anthropic", 0, meter("7d", 90), explicit), claude(40, 1))?.preset.alias).toBe("Claude 2");
});

const seat = (provider: string, oauthPosition: number, ...limits: UsageLimit[]): UsageReport => ({ provider, oauthPosition, limits });
const scopedTo = (scope: UsageLimit["scope"], left: number): UsageLimit => ({ ...meter("7d", left), scope: { ...scope, windowId: "7d" } });
const checkOpus = (...reports: UsageReport[]) => evaluateNewSessionQuotaGuard(reports, now, "anthropic", "claude-opus-5-6");
const astra = (left = 60, oauthPosition = 0, reset?: number) => seat("openai-codex", oauthPosition, meter("7d", left, reset));

test("a model's five-hour cap blocks only its own seat until its meter recovers", () => {
  const limit = (left: number, tier = "opus"): UsageLimit => ({
    ...meter("5h", left), scope: { tier, windowId: "5H" },
  });
  const a = (short: UsageLimit) => seat("anthropic", 0, meter("7d", 90), meter("5h", 80), short);
  expect(check(codex(0), a(limit(0)))).toBeNull();
  expect(check(codex(0), a(limit(14)))).toBeNull();
  expect(check(codex(0), a(limit(15)))?.preset.alias).toBe("Claude 1");
  expect(check(codex(0), a(limit(0, "fable")))?.preset.alias).toBe("Claude 1");
  expect(check(codex(0), a({ id: "scoped", scope: { modelId: "claude-opus-5-6" },
    window: { durationMs: 18_000_000 }, status: "exhausted" }), claude(65, 1))?.preset.alias).toBe("Claude 2");
  expect(checkOpus(a(limit(0)), astra())?.count).toBe(1);
  expect(checkOpus(a(limit(80)), astra())).toBeNull();
});

test("an Opus default uses the same thresholds and recommends a Codex seat", () => {
  expect(checkOpus(claude(0), claude(10, 1), astra())).toEqual({
    tight: true, total: 2, count: 1, max: 10, left: 60,
    preset: { alias: "Codex 1", provider: "openai-codex", modelId: "gpt-6.3-astra", oauthPosition: 0 },
    primaryProvider: "anthropic", targetProvider: "openai-codex",
  });
  expect(check(codex(0), claude())).toMatchObject({ primaryProvider: "openai-codex", targetProvider: "anthropic" });
  expect(checkOpus(claude(15), claude(55, 1), astra())?.tight).toBe(true);
  expect(checkOpus(claude(15), claude(56, 1), astra())).toBeNull();
  expect(checkOpus(claude(25), astra())?.tight).toBe(true);
  expect(checkOpus(claude(26), astra())).toBeNull();
  expect(checkOpus(astra())).toBeNull();
  // seats without a preset position still count as primary capacity
  expect(checkOpus(claude(0), claude(0, 1), claude(90, 2), claude(90, 3), astra())).toBeNull();
  for (const flag of [{ disabled: true }, { accountRole: "usage-only" }, { accountRole: "auth-error" }] as const) {
    expect(checkOpus({ ...claude(0), ...flag }, claude(90, 1), astra())).toBeNull();
    expect(checkOpus(claude(0), { ...astra(), ...flag })).toBeNull();
  }
});

test("an Opus default counts the tighter of the shared and model-scoped weekly meters", () => {
  const primary = (...limits: UsageLimit[]) => checkOpus(seat("anthropic", 0, meter("7d", 90), ...limits), astra());
  expect(primary(scopedTo({ tier: "opus" }, 20))).toMatchObject({ count: 0, max: 20 });
  expect(primary(scopedTo({ modelId: "claude-opus-5-6" }, 20))?.max).toBe(20);
  expect(primary({ id: "opus", scope: { tier: "opus", windowId: "7d" }, status: "exhausted" })).toMatchObject({ count: 1, max: 0 });
  expect(primary({ ...scopedTo({ tier: "opus" }, 80), status: "exhausted" })?.count).toBe(1);
  expect(primary(scopedTo({ tier: "opus" }, 80))).toBeNull();
  expect(primary(scopedTo({ tier: "fable" }, 0), scopedTo({ modelId: "claude-opus-4" }, 0))).toBeNull();
  expect(checkOpus(seat("anthropic", 0, meter("7d", 10), scopedTo({ tier: "opus" }, 90)), astra())?.max).toBe(10);
  // one exhausted Opus meter is not scarcity while the other seat is healthy
  expect(checkOpus(seat("anthropic", 0, meter("7d", 90), scopedTo({ tier: "opus" }, 0)), claude(90, 1), claude(90, 2), astra())).toBeNull();
});

test("Codex targets need a mapped seat with headroom and rank by pace, then seat", () => {
  const pick = (...options: UsageReport[]) => checkOpus(claude(0), ...options)?.preset.alias;
  expect(pick(astra(90, 2))).toBeUndefined();
  expect(pick(codex(90))).toBeUndefined();
  expect(pick(astra(29))).toBeUndefined();
  expect(pick(seat("openai-codex", 0, meter("7d", 30), meter("5h", 15)))).toBe("Codex 1");
  expect(pick(seat("openai-codex", 0, meter("7d", 90), meter("5h", 14)))).toBeUndefined();
  expect(pick(seat("openai-codex", 0, meter("7d", 90), { id: "5h", scope: { windowId: "5h" } }))).toBeUndefined();
  expect(pick({ ...astra(), autoBlockedUntilMs: now + 1 })).toBeUndefined();
  expect(pick(astra(80, 0, now + 6 * day), astra(50, 1, now + 3.5 * day))).toBe("Codex 2");
  expect(pick(astra(60, 1), astra(60, 0))).toBe("Codex 1");
});

test("a missing or unsupported default provider gets no recommendation", () => {
  expect(isQuotaGuardProvider(undefined)).toBe(false);
  for (const provider of [null, "", "deepseek", "constructor"]) {
    expect(isQuotaGuardProvider(provider)).toBe(false);
    expect(evaluateNewSessionQuotaGuard([codex(0), claude(0), claude(90, 1), astra(90)], now, provider)).toBeNull();
  }
});
