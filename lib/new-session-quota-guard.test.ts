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

test("earliest upcoming reset within 24h, then weekly headroom and seat order", () => {
  const choice = (...options: UsageReport[]) => check(codex(10), ...options)?.preset.oauthPosition;
  expect(choice(claude(90), claude(30, 1, now + day))).toBe(1);
  expect(choice(claude(90, 0, now + day), claude(30, 1, now + 1))).toBe(1);
  expect(choice(claude(90), claude(30, 1, now + day + 1))).toBe(0);
  expect(choice(claude(30, 0, now), claude(60, 1))).toBe(1);
  expect(choice(claude(60, 1), claude())).toBe(0);
});

test("office alias changes the label but not the preset identity", () => {
  const original = getOfficeCharacters();
  try {
    applyOfficeCharacters({ mode: "office", rosterAvailable: true, seats: [{
      seat: "RIN(린)", alias: "Office", id: "test", names: ["Office"], faceUrl: "", manifest: {},
      voice: { temperament: "", expression: "" },
    }] });
    expect(check(codex(0), claude())).toMatchObject({ displayAlias: "Office", preset: {
      alias: "RIN(린)", provider: "anthropic", modelId: "claude-opus-5-5", oauthPosition: 0,
    } });
  } finally { applyOfficeCharacters(original); }
});
