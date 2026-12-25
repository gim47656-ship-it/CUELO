import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { Settings, withActiveSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import register from "../auto-effort";
import { decideAutoEffort, parseAutoEffortConfig, type AutoEffortConfig, type AutoEffortInput } from "../lib/auto-effort-policy";

const input = (overrides: Partial<AutoEffortInput> = {}): AutoEffortInput => ({
  provider: "synthetic", modelId: "base", supportedEfforts: ["low", "medium", "high", "xhigh"],
  request: "A substantive request with enough evidence for classification", raiseOnly: false, ...overrides,
});
const defaults = parseAutoEffortConfig(undefined);
const mainLoad = { escalateTools: 80, escalateErrors: 4 };
const tiers: AutoEffortConfig = { ...defaults, tiers: [
  { floor: "medium", models: ["synthetic/base", "other/*"] },
  { floor: "high", models: ["*/*", "synthetic/base"] },
] };

const key = Symbol.for("cuelo.autoThinkingPolicy");
const originalPolicy = Reflect.get(globalThis, key);
const originalDir = process.env.PI_CODING_AGENT_DIR;
const scratch: string[] = [];
afterEach(() => {
  if (originalPolicy === undefined) Reflect.deleteProperty(globalThis, key);
  else Reflect.set(globalThis, key, originalPolicy);
  if (originalDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalDir;
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("model base floors", () => {
  test.each([
    ["synthetic", "base", "medium"], ["SYNTHETIC", "BASE", "medium"],
    ["other", "anything/else", "medium"], ["synthetic", "base-extra", "high"],
  ])("%s/%s selects %s in tier order", (provider, modelId, floor) => {
    expect(decideAutoEffort(input({ provider, modelId }), tiers)).toEqual({ floor, ...mainLoad });
  });
  test("whole selector and literal regex characters, with no-match fallback", () => {
    const config = { ...defaults, tiers: [{ floor: "high" as const, models: ["synthetic/model.+", "prefix/*end"] }] };
    expect(decideAutoEffort(input({ modelId: "model.+" }), config)).toEqual({ floor: "high", ...mainLoad });
    expect(decideAutoEffort(input({ modelId: "modelZZ" }), config)).toEqual(mainLoad);
    expect(decideAutoEffort(input({ provider: "prefix", modelId: "end" }), config)).toEqual({ floor: "high", ...mainLoad });
    expect(decideAutoEffort(input({ provider: "prefix", modelId: "ending" }), config)).toEqual(mainLoad);
  });
});

describe("evidence holds", () => {
  test.each([
    ["[자동 재개] continue with a long notice body", true],
    ["  [하네스 통지] long operational notice with whitespace", true],
    ["a".repeat(20), true], ["a".repeat(21), false],
    ["한".repeat(20), true], ["한".repeat(21), false],
    ["😀".repeat(20), true], ["😀".repeat(21), false],
    [" ", true], ["prefix [하네스 통지] substantive request", false],
  ])("request %s hold=%s", (request, hold) => {
    expect(decideAutoEffort(input({ request }), defaults).hold === true).toBe(hold);
  });
  test("new text outranks accumulated request and solution space", () => {
    expect(decideAutoEffort(input({ added: "yes", solutionSpace: "Open-ended substantive assignment" }), defaults)).toEqual({ hold: true, ...mainLoad });
    expect(decideAutoEffort(input({ added: "", solutionSpace: "Open-ended substantive assignment" }), defaults)).toEqual({ hold: true, ...mainLoad });
    expect(decideAutoEffort(input({ request: "yes", added: "A substantive newly added requirement with evidence" }), defaults)).toEqual(mainLoad);
  });
  test("short solution space classifies, but notice solution space holds", () => {
    expect(decideAutoEffort(input({ request: "yes", solutionSpace: "bounded" }), defaults)).toEqual(mainLoad);
    expect(decideAutoEffort(input({ solutionSpace: "  " }), defaults)).toEqual(mainLoad);
    expect(decideAutoEffort(input({ solutionSpace: "[하네스 통지] long body" }), defaults)).toEqual({ hold: true, ...mainLoad });
  });
  test.each([
    ["low", "high", "max"],
    ["minimal", "low", "medium", "high"],
  ])("one eligible effort in %j skips classification", (...supportedEfforts) => {
    const value = input({ modelId: "sparse", supportedEfforts, solutionSpace: "bounded" });
    expect(decideAutoEffort(value, tiers)).toEqual({ floor: "high", hold: true, ...mainLoad });
    expect(decideAutoEffort(value, defaults)).toEqual(mainLoad);
  });
});

describe("flat private config", () => {
  test.each([undefined, null, {}, 42, "", "autoEffort: []\n", "unrelated:\n  holdMaxChars: 100\n"])("missing/malformed %j uses defaults", raw => {
    expect(parseAutoEffortConfig(raw)).toEqual({ holdMaxChars: 20, noticePrefixes: ["[자동 재개]", "[하네스 통지]"], tiers: [] });
  });
  test("two lists have fixed medium-first order and respect block boundaries", () => {
    const config = parseAutoEffortConfig('\uFEFFautoEffort: # private\r\n  floorHigh: "synthetic/*, other/b"\r\n  holdMaxChars: 0\r\n  floorMedium: \'synthetic/a, */base\' # lower wins\r\n  noticePrefixes: "ignored"\r\nnext:\r\n  holdMaxChars: 99\r\n');
    expect(config).toEqual({ holdMaxChars: 0, noticePrefixes: defaults.noticePrefixes, tiers: [
      { floor: "medium", models: ["synthetic/a", "*/base"] }, { floor: "high", models: ["synthetic/*", "other/b"] },
    ] });
    expect(decideAutoEffort(input({ modelId: "a" }), config)).toEqual({ floor: "medium", ...mainLoad });
    expect(decideAutoEffort(input({ modelId: "other", request: "x" }), config)).toEqual({ floor: "high", ...mainLoad });
  });
  test.each(["-1", "1.5", "NaN", "9007199254740992", "[]", "true", "\"oops\""])("bad length %s is skipped independently", value => {
    expect(parseAutoEffortConfig(`autoEffort:\n  holdMaxChars: ${value}\n  floorHigh: "synthetic/*"\n`)).toEqual({
      ...defaults, tiers: [{ floor: "high", models: ["synthetic/*"] }],
    });
  });
  test("malformed list and nested settings do not poison valid fields", () => {
    expect(parseAutoEffortConfig('autoEffort:\n  floorMedium: [broken]\n  floorHigh: "synthetic/*"\n    holdMaxChars: 100\n')).toEqual({
      ...defaults, tiers: [{ floor: "high", models: ["synthetic/*"] }],
    });
  });
  test("digit-leading selector patterns are strings, not malformed numbers", () => {
    const config = parseAutoEffortConfig('autoEffort:\n  floorHigh: "302synthetic/*, -2synthetic/*, synthetic/*"\n');
    expect(config.tiers).toEqual([{ floor: "high", models: ["302synthetic/*", "-2synthetic/*", "synthetic/*"] }]);
    expect(decideAutoEffort(input({ provider: "302synthetic" }), config)).toEqual({ floor: "high", ...mainLoad });
  });
});

test("promotion patterns match independently and change sparse rule C", () => {
  const config = parseAutoEffortConfig('autoEffort:\n  floorHigh: "synthetic/*"\n  xhighAsMax: "*promoted"\n');
  const sparse = input({ modelId: "promoted", supportedEfforts: ["low", "high", "max"] });
  expect(decideAutoEffort(sparse, config)).toEqual({ floor: "high", xhighAsMax: true, ...mainLoad });
  expect(decideAutoEffort({ ...sparse, modelId: "ordinary" }, config)).toEqual({ floor: "high", hold: true, ...mainLoad });
  expect(decideAutoEffort({ ...sparse, provider: "OTHER", modelId: "PROMOTED" }, config)).toEqual({ xhighAsMax: true, ...mainLoad });
  expect(decideAutoEffort({ ...sparse, request: "ok" }, config)).toEqual({ floor: "high", hold: true, xhighAsMax: true, ...mainLoad });
  expect(decideAutoEffort({ ...sparse, supportedEfforts: ["low", "high", "xhigh", "max"] }, config)).toEqual({ floor: "high", xhighAsMax: true, ...mainLoad });
  expect(decideAutoEffort({ ...sparse, supportedEfforts: ["low", "high"] }, config)).toEqual({ floor: "high", hold: true, xhighAsMax: true, ...mainLoad });
});

test("promotion list survives the core YAML rewrite and ignores malformed fields", () => {
  const raw = 'autoEffort:\n  holdMaxChars: 20\n  floorMedium: "synthetic/medium, other/*"\n  floorHigh: "synthetic/*"\n  xhighAsMax: "*promoted, 302synthetic/*"\n';
  expect(parseAutoEffortConfig(Bun.YAML.stringify(Bun.YAML.parse(raw), null, 2))).toEqual(parseAutoEffortConfig(raw));
  expect(parseAutoEffortConfig(raw).xhighAsMax).toEqual(["*promoted", "302synthetic/*"]);
  expect(parseAutoEffortConfig("autoEffort:\n  xhighAsMax: [broken]\n")).toEqual(defaults);
});

describe("per-model Auto ceiling", () => {
  test("capHigh parses flat wildcard lists with the existing guards and YAML rewrite", () => {
    const raw = 'autoEffort:\n  capHigh: "*claude-opus-*, 302synthetic/*"\nnext:\n  capHigh: "ignored/*"\n';
    expect(parseAutoEffortConfig(raw).capHigh).toEqual(["*claude-opus-*", "302synthetic/*"]);
    expect(parseAutoEffortConfig(Bun.YAML.stringify(Bun.YAML.parse(raw), null, 2))).toEqual(parseAutoEffortConfig(raw));
    for (const value of ["[broken]", "true", "42", "null"]) {
      expect(parseAutoEffortConfig(`autoEffort:\n  capHigh: ${value}\n`)).toEqual(defaults);
    }
  });
  test("ceiling matches independently while an unmatched model keeps its floor and range", () => {
    const config = parseAutoEffortConfig('autoEffort:\n  floorMedium: "*claude-*"\n  capHigh: "*claude-opus-*"\n');
    expect(decideAutoEffort(input({ modelId: "CLAUDE-OPUS-FIXTURE" }), config)).toEqual({ floor: "medium", ceiling: "high", ...mainLoad });
    expect(decideAutoEffort(input({ modelId: "claude-other" }), config)).toEqual({ floor: "medium", ...mainLoad });
    expect(decideAutoEffort(input(), config)).toEqual(mainLoad);
  });
  test("single eligible level counts only the inclusive floor to ceiling range", () => {
    const config = parseAutoEffortConfig('autoEffort:\n  floorHigh: "synthetic/*"\n  capHigh: "synthetic/*"\n  xhighAsMax: "synthetic/*"\n');
    expect(decideAutoEffort(input(), config)).toEqual({ floor: "high", ceiling: "high", hold: true, xhighAsMax: true, ...mainLoad });
    expect(decideAutoEffort(input({ supportedEfforts: ["low", "high", "max"] }), config)).toEqual({ floor: "high", ceiling: "high", hold: true, xhighAsMax: true, ...mainLoad });
    expect(decideAutoEffort(input(), { ...config, tiers: [{ floor: "xhigh", models: ["*"] }] })).toEqual({ floor: "xhigh", ceiling: "high", hold: true, xhighAsMax: true, ...mainLoad });
  });
});

test("reviving a Maker restores only the effort range on its selected branch", async () => {
  const manager = SessionManager.inMemory(process.cwd());
  const root = manager.appendCustomEntry("test-root", true);
  const range = { start: "medium", max: "high" };
  const assignment = manager.appendCustomEntry("cuelo-maker-effort", range);
  let start!: (event: unknown, ctx: ExtensionContext) => Promise<void>;
  register({ on(name: string, hook: typeof start) { if (name === "session_start") start = hook; } } as unknown as ExtensionAPI);
  const revive = async (leaf: string) => {
    manager.branch(leaf);
    const settings = Settings.isolated({});
    await withActiveSettings(settings, () => start({}, {
      agent: { kind: "sub", name: "maker" }, cwd: process.cwd(), sessionManager: manager,
    } as unknown as ExtensionContext));
    return Reflect.get(settings, Symbol.for("cuelo.makerEffort"));
  };
  expect(await revive(root)).toBeUndefined();
  expect(await revive(assignment)).toEqual(range);
});

test("registered policy matches pure policy across reload, mtime change and missing file", () => {
  const dir = mkdtempSync(join(tmpdir(), "auto-effort-"));
  scratch.push(dir);
  process.env.PI_CODING_AGENT_DIR = dir;
  const path = join(dir, "config.yml");
  const raw = 'autoEffort:\n  holdMaxChars: 2\n  floorHigh: "synthetic/*"\n  capHigh: "synthetic/*"\n';
  writeFileSync(path, raw);
  register({ on() {} } as never);
  register({ on() {} } as never);
  const policy = Reflect.get(globalThis, key) as (value: AutoEffortInput) => unknown;
  expect(policy(input())).toEqual({ floor: "high", ceiling: "high", hold: true, ...mainLoad });
  for (const value of [input(), input({ request: "hi" }), input({ added: "new evidence longer than two" })]) {
    expect(policy(value)).toEqual(decideAutoEffort(value, parseAutoEffortConfig(raw)));
  }
  writeFileSync(path, raw.replace("floorHigh", "floorMedium"));
  const future = new Date(Date.now() + 2000);
  utimesSync(path, future, future);
  expect(policy(input())).toEqual({ floor: "medium", ceiling: "high", ...mainLoad });
  process.env.PI_CODING_AGENT_DIR = join(dir, "missing");
  expect(policy(input({ request: "hi" }))).toEqual({ hold: true, ...mainLoad });
});

test("R1-ANT-6 registered wrapper forwards role and origin inputs plus all routing decisions", () => {
  const dir = mkdtempSync(join(tmpdir(), "auto-effort-wrapper-")); scratch.push(dir);
  process.env.PI_CODING_AGENT_DIR = dir;
  writeFileSync(join(dir, "config.yml"), 'autoEffort:\n  raiseAt: 0.5\n  holdPrefixes: "[CI조율"\n  escalateMainTools: 40\n  escalateMainErrors: 4\n  escalateChildTools: 0\n  escalateChildErrors: 15\n');
  register({ on() {} } as never);
  const policy = Reflect.get(globalThis, key) as (value: AutoEffortInput) => unknown;
  expect(policy(input({ child: true }))).toEqual({ raiseAt: 0.5, escalateTools: 0, escalateErrors: 15 });
  expect(policy(input({ agentOrigin: true }))).toEqual({ raiseAt: 0.5, escalateTools: 40, escalateErrors: 4, hold: true, holdSource: "agent" });
  expect(policy(input({ request: "[CI조율] peer status without structural attribution" }))).toEqual({ raiseAt: 0.5, escalateTools: 40, escalateErrors: 4, hold: true, holdSource: "prefix" });
});

describe("probability and load routing settings", () => {
  test("configured numeric values and coordination prefixes survive YAML rewrite", () => {
    const raw = 'autoEffort:\n  raiseAt: 0.65\n  holdPrefixes: "[내부조율, [CI조율"\n  escalateMainTools: 0\n  escalateMainErrors: 6\n  escalateChildTools: 12\n  escalateChildErrors: 0\n';
    const config = parseAutoEffortConfig(raw);
    expect(parseAutoEffortConfig(Bun.YAML.stringify(Bun.YAML.parse(raw), null, 2))).toEqual(config);
    expect(decideAutoEffort(input(), config)).toEqual({ raiseAt: 0.65, escalateTools: 0, escalateErrors: 6 });
    expect(decideAutoEffort(input({ child: true }), config)).toEqual({ raiseAt: 0.65, escalateTools: 12, escalateErrors: 0 });
    expect(decideAutoEffort(input({ request: "[내부조율 worker] preserve the assignment" }), config).holdSource).toBe("prefix");
    expect(decideAutoEffort(input({ agentOrigin: true }), config).holdSource).toBe("agent");
    for (const request of ["[CUELO 루틴: test] scheduled ordinary prompt", "cloud change report session", "a human typed substantive request"]) {
      expect(decideAutoEffort(input({ request }), config).hold).toBeUndefined();
    }
    expect(decideAutoEffort(input({ child: true }), defaults)).toEqual({ escalateTools: 100, escalateErrors: 15 });
  });
  test.each(["0", "-0.1", "1.01", "NaN", "Infinity", "true", "[]"])("invalid probability threshold %s keeps the core default", value => {
    expect(parseAutoEffortConfig(`autoEffort:\n  raiseAt: ${value}\n`).raiseAt).toBeUndefined();
  });
  test.each(["-1", "1.5", "NaN", "9007199254740992"])("invalid load threshold %s keeps role defaults", value => {
    const config = parseAutoEffortConfig(`autoEffort:\n  escalateMainTools: ${value}\n  escalateChildErrors: ${value}\n`);
    expect(decideAutoEffort(input(), config).escalateTools).toBe(80);
    expect(decideAutoEffort(input({ child: true }), config).escalateErrors).toBe(15);
  });
});

test("a routed Maker uses its own bounds without changing Astra Main's high cap", () => {
  const config = parseAutoEffortConfig('autoEffort:\n  floorMedium: "*gpt-6.3-astra*"\n  capHigh: "*gpt-6.3-astra*"\n');
  const astra = input({ provider: "openai-codex", modelId: "gpt-6.3-astra", makerEffort: { start: "high", max: "xhigh" } });
  expect(decideAutoEffort(astra, config)).toEqual({ floor: "medium", ceiling: "high", ...mainLoad });
  expect(decideAutoEffort({ ...astra, child: true }, config)).toEqual({ floor: "high", ceiling: "xhigh", escalateTools: 100, escalateErrors: 15 });
});

test("Astra Main caps auto at high even when the web session permits max; Maker and Opus keep their ranges", () => {
  const key = Symbol.for("cuelo.webAutoMax");
  const previous = Reflect.get(globalThis, key);
  const config = { ...defaults, localJudge: true };
  const astra = input({ localRoute: true, provider: "openai-codex", modelId: "gpt-6.3-astra",
    supportedEfforts: ["low", "medium", "high", "xhigh", "max"] });
  try {
    Reflect.set(globalThis, key, () => true);
    expect(decideAutoEffort(astra, config)).toMatchObject({ floor: "low", ceiling: "high", localJudge: true });
    expect(decideAutoEffort({ ...astra, provider: "openai" }, config).ceiling).toBe("high");
    expect(decideAutoEffort({ ...astra, child: true }, config).ceiling).toBe("xhigh");
    expect(decideAutoEffort({ ...astra, provider: "anthropic", modelId: "claude-opus-5-5" }, config).ceiling).toBe("max");
  } finally {
    if (previous === undefined) Reflect.deleteProperty(globalThis, key);
    else Reflect.set(globalThis, key, previous);
  }
});

test("local v7 ignores Main and Maker floors; holds and the ceiling stay in effect", () => {
  const config = parseAutoEffortConfig('autoEffort:\n  localJudge: true\n  floorHigh: "*gpt-6.2-sol*"\n  capHigh: "*gpt-6.3-astra*"\n');
  const sol = input({ provider: "openai-codex", modelId: "gpt-6.2-sol", request: "yes" });
  expect(decideAutoEffort(sol, config)).toEqual({ floor: "high", hold: true, ...mainLoad });
  const eligible = { ...sol, localRoute: true };
  expect(decideAutoEffort(eligible, config)).toEqual({ localJudge: true, floor: "low", ceiling: "xhigh", ...mainLoad });
  expect(decideAutoEffort({ ...eligible, added: "[하네스 통지] status" }, config).holdSource).toBe("notice");
  expect(decideAutoEffort({ ...eligible, agentOrigin: true }, config).holdSource).toBe("agent");
  const maker = { ...eligible, child: true, makerEffort: { start: "high", max: "xhigh" } } as const;
  expect(decideAutoEffort(maker, config)).toEqual({ localJudge: true, floor: "low", ceiling: "xhigh", escalateTools: 100, escalateErrors: 15 });
  expect(decideAutoEffort({ ...maker, localRoute: false }, config).floor).toBe("high");
  const opus = { ...maker, makerEffort: { start: "medium", max: "high" } } as const;
  expect(decideAutoEffort(opus, config)).toMatchObject({ localJudge: true, floor: "low", ceiling: "high" });
  expect(decideAutoEffort({ ...opus, localRoute: false }, config)).toMatchObject({ floor: "medium", ceiling: "high" });
});
