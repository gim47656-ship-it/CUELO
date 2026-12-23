import { afterAll, describe, expect, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, completeSimple, Effort, createAssistantMessageEventStream } from "@oh-my-pi/pi-ai";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { type ExtensionAPI, type ExtensionContext, SessionManager } from "@oh-my-pi/pi-coding-agent";
import { Settings, withActiveSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as localJudge from "../../../effort-judge/session";
import { completeReviewer, executeCrossReview } from "../cross-review";
import { MAX_INPUT_BYTES } from "../lib/cross-review";
import { readCrossReviewRecords } from "../lib/routing-ledger";
import { consultModel } from "../consult";
import { interpret } from "../lib/interpreter";
import { createPreflightCheck } from "../lib/preflight-check";
import { suggestNext } from "../prompt-suggestion";
import { helperAttemptRecorder } from "../lib/helper-usage";
import { callModel, ROLE_PRIMARY, skimQuestion } from "../skim";
import { draftDocument } from "../draft";

// The 19.4.0 guard reports both attempts. Later supported guards add the cut attempt's spend to the continuation.
const { version: piAiVersion } = JSON.parse(readFileSync(new URL("../package.json", import.meta.resolve("@oh-my-pi/pi-ai")), "utf8"));
assert.ok(["19.4.0", "19.4.2", "19.4.3", "19.4.4", "19.4.6", "19.4.8", "19.4.9", "19.4.11", "19.5.1", "19.6.0", "19.7.0", "19.8.0", "19.8.4", "19.8.6", "19.8.8", "19.8.11"].includes(piAiVersion), `Set the expected helper usage contract for pi-ai ${piAiVersion}`);
const legacyAttempts = piAiVersion === "19.4.0";
const SOURCE = "helper-usage-test";
const API = "helper-usage-fake-api";
const directories: string[] = [];
const dispatchRejection = new Error("fixture stream rejected after dispatch");
let plan: Array<"stall" | "answer" | "no-usage" | "review" | "reject"> = [];
let routedModel: string | undefined;
let sentEffort: string | undefined;
let sentDisabled: boolean | undefined;

const usage = (input: number) => ({ input, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: input, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });

registerCustomApi(API, ((model: { provider: string; id: string }, _context: unknown, options: { reasoning?: string }) => {
  sentEffort = options.reasoning;
  sentDisabled = (options as { disableReasoning?: boolean }).disableReasoning;
  const stream = createAssistantMessageEventStream();
  const step = plan.shift() ?? "answer";
  if (step === "reject") {
    queueMicrotask(() => stream.fail(dispatchRejection));
    return stream;
  }
  const message: AssistantMessage = step === "stall"
    ? { role: "assistant", api: API, provider: model.provider, model: model.id, timestamp: Date.now(), usage: usage(100), content: [],
      stopReason: "error", errorMessage: "thinking loop", errorId: AIError.create(AIError.Flag.ThinkingLoop) }
    : { role: "assistant", api: API, provider: model.provider, model: routedModel ?? model.id, timestamp: Date.now(),
      duration: 48, ttft: 13,
      usage: step === "no-usage" ? usage(0) : { input: 200, output: 5, cacheRead: 17, cacheWrite: 3, totalTokens: 225, cost: { ...usage(0).cost, total: 0.125 } },
      content: [{ type: "text", text: step === "review" ? '{"findings":[]}' : "final answer" }], stopReason: "stop" };
  queueMicrotask(() => {
    if (step === "stall") stream.push({ type: "error", reason: "error", error: message });
    else stream.push({ type: "done", reason: "stop", message });
    stream.end();
  });
  return stream;
}) as never, SOURCE);

afterAll(() => {
  unregisterCustomApis(SOURCE);
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(provider: string, efforts?: readonly string[], reasoning = Boolean(efforts), requiresEffort = false) {
  const cwd = mkdtempSync(join(tmpdir(), "helper-usage-"));
  directories.push(cwd);
  const model = { id: "fake-m", name: "fake", api: API, provider, baseUrl: "http://127.0.0.1:1", reasoning, input: ["text"],
    identity: { class: "unknown" },
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 512,
    ...(efforts ? { thinking: { mode: "effort", efforts, defaultLevel: "medium", ...(requiresEffort ? { requiresEffort } : {}) } } : {}) };
  const sessionManager = SessionManager.inMemory(cwd);
  sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "request" }], timestamp: Date.now() });
  const ctx = {
    cwd, sessionManager, model,
    models: { current: () => ({ provider: "anthropic", id: "main" }), resolve: (selector: string) => selector.startsWith("@") || selector === `${provider}/fake-m` ? model : undefined },
    modelRegistry: { getApiKey: async () => "key", resolver: () => "key" },
    ui: { setWidget: () => {} },
  } as unknown as ExtensionContext;
  const ledger = () => sessionManager.getEntries().filter((entry) => entry.type === "model_usage");
  return { ctx, ledger, leaf: sessionManager.getLeafId() };
}

const signal = new AbortController().signal;
const roles = (modelRoles: Record<string, string>) => <T>(fn: () => Promise<T>) => withActiveSettings(Settings.isolated({ modelRoles }), fn);

interface LedgerEntry { purpose?: string; role?: string; model: string; stopReason?: string; parentId: string | null; usage: { input: number } }

function expectGuardedUsage(entries: LedgerEntry[], purpose: string, leaf: string | null) {
  expect(plan).toEqual([]);
  expect(entries.map((entry) => entry.usage.input)).toEqual(legacyAttempts ? [100, 200] : [300]);
  expect(entries.reduce((sum, entry) => sum + entry.usage.input, 0)).toBe(300);
  expect(entries.map((entry) => entry.purpose)).toEqual(legacyAttempts ? [purpose, purpose] : [purpose]);
  expect(entries.map((entry) => entry.stopReason)).toEqual(legacyAttempts ? ["error", "stop"] : ["stop"]);
  expect(entries.every((entry) => entry.parentId === leaf)).toBe(true);
}

describe("helper per-attempt usage ledger", () => {
  test("journal links the helper to its batch slot and retains the SDK timing, not the batch time", async () => {
    const { ctx, ledger } = fixture("fakeprov");
    Object.assign(ctx, { toolContext: { toolCall: { index: 1, toolCalls: [{ id: "other" }, { id: "this" }] } } });
    await consultModel({ model: "fakeprov/fake-m", question: "q" }, ctx, signal);
    expect(ledger()).toMatchObject([{ toolCallId: "this", duration: 48, ttft: 13 }]);
  });

  test("a dispatched stream rejection keeps its error and leaves the usage ledger empty", async () => {
    plan = ["reject"];
    const { ctx, ledger } = fixture("fakeprov");
    const model = ctx.model!;
    const recorder = helperAttemptRecorder(ctx, { purpose: "fixture", model });
    await assert.rejects(recorder.complete(model, { messages: [{ role: "user", content: "q", timestamp: 0 }] },
      { signal, apiKey: "test" }), error => error === dispatchRejection);
    expect(plan).toEqual([]);
    expect(ledger()).toEqual([]);
  });

  test("an always-stalled helper does not add requests beyond the core guard", async () => {
    const { ctx, ledger } = fixture("fakeprov");
    const model = ctx.model!;
    const context = { messages: [{ role: "user" as const, content: "q", timestamp: 0 }] };
    const options = { signal, apiKey: "test" };
    const stalls = () => Array.from({ length: 9 }, () => "stall" as const);
    plan = stalls();
    const bare = await completeSimple(model, context, options);
    const baselineRequests = 9 - plan.length;
    expect(bare.stopReason).toBe("error");
    expect(baselineRequests).toBe(legacyAttempts ? 3 : 2);
    plan = stalls();
    const recorder = helperAttemptRecorder(ctx, { purpose: "fixture", model });
    const { complete } = recorder;
    const wrapped = await complete(model, context, options);
    recorder.assertSaved();
    expect(wrapped.stopReason).toBe("error");
    expect(9 - plan.length).toBe(baselineRequests);
    expect(ledger().map(entry => entry.usage.input)).toEqual(legacyAttempts ? [100, 100, 100] : [200]);
    console.log(`guard exhaustion: pristine completeSimple=${baselineRequests}, helper=${9 - plan.length}`);
  });
  test("consult records all guarded usage once", async () => {
    plan = ["stall", "answer"];
    const { ctx, ledger, leaf } = fixture("fakeprov");
    const out = await consultModel({ model: "fakeprov/fake-m", question: "q" }, ctx, signal);
    expect(out.isError).toBe(false);
    expectGuardedUsage(ledger(), "consult", leaf);
  });

  test("skim records all guarded usage once", async () => {
    plan = ["stall", "answer"];
    const { ctx, ledger, leaf } = fixture("fakeprov");
    const answer = await roles({ skim: "fakeprov/fake-m" })(() => callModel("prompt", ctx, signal, ROLE_PRIMARY));
    expect(answer.text).toBe("final answer");
    const entries = ledger();
    expectGuardedUsage(entries, "skim", leaf);
    expect(entries.map((entry) => entry.role)).toEqual(legacyAttempts ? ["skim", "skim"] : ["skim"]);
  });

  test("prompt suggestions resolve the exact model and transmit the selected depth", async () => {
    const { ctx, ledger } = fixture("openai-codex", ["low", "medium"]);
    for (const depth of ["low", "medium", ""]) {
      const promptSuggest = "openai-codex/fake-m" + (depth ? ":" + depth : "");
      expect(await roles({ promptSuggest })(() => suggestNext("next", ctx, signal))).toBe("final answer");
      expect(sentEffort).toBe(depth || undefined);
    }
    for (const promptSuggest of ["openai-codex/other:low", "openai-codex/fake-m:unknown", "openai-codex/fake-m:low:medium"]) {
      expect(await roles({ promptSuggest })(() => suggestNext("next", ctx, signal))).toBeUndefined();
    }
    expect(ledger().map(row => row.role)).toEqual(["promptSuggest", "promptSuggest", "promptSuggest"]);
  });

  test("skim sends the judged effort only for an :auto slot whose model supports it", async () => {
    const supported = fixture("fakeprov", ["low", "medium", "high", "xhigh"]).ctx;
    const ask = (slot: string, ctx = supported) => roles({ skim: slot })(() => callModel("prompt", ctx, signal, ROLE_PRIMARY, "compare these two files"));
    const policyKey = Symbol.for("cuelo.autoThinkingPolicy");
    const oldPolicy = Reflect.get(globalThis, policyKey);
    const warmup = spyOn(localJudge, "warmup").mockResolvedValue(false);
    const judge = spyOn(localJudge, "judge").mockResolvedValue({ raw: "high", effort: Effort.High, probabilities: [0, 0, 1, 0], level: 2 } as never);
    try {
      Reflect.deleteProperty(globalThis, policyKey);
      await ask("fakeprov/fake-m:auto");
      expect(sentEffort).toBe("medium");
      Reflect.set(globalThis, policyKey, () => ({ localJudge: true }));
      await ask("fakeprov/fake-m:auto");
      expect(sentEffort).toBe("high");
      await ask("fakeprov/fake-m:medium");
      expect(sentEffort).toBe("medium");
      await ask("fakeprov/fake-m");
      expect(sentEffort).toBeUndefined();
      await ask("fakeprov/fake-m:auto", fixture("fakeprov").ctx);
      expect(sentEffort).toBeUndefined();
    } finally {
      if (oldPolicy === undefined) Reflect.deleteProperty(globalThis, policyKey); else Reflect.set(globalThis, policyKey, oldPolicy);
      judge.mockRestore(); warmup.mockRestore();
    }
  });

  test("deep skim and deep draft send the slow role's suffix effort instead of disabling reasoning", async () => {
    const { ctx } = fixture("fakeprov", ["low", "medium", "high", "xhigh"], true, true);
    writeFileSync(join(ctx.cwd, "notes.txt"), "fact");
    const slow = "fakeprov/fake-m:high";
    sentEffort = undefined;
    const skimmed = await roles({ skim: "other/model", slow })(() => skimQuestion({ paths: ["notes.txt"], question: "q", deep: true }, ctx, signal));
    expect(skimmed.isError).toBe(false);
    expect(skimmed.text).toStartWith("model: fakeprov/fake-m");
    expect(sentEffort).toBe("high");
    expect(sentDisabled).not.toBe(true);
    sentEffort = undefined;
    const drafted = await roles({ draft: "other/model", slow })(() => draftDocument({ instruction: "write", output: "out.md", deep: true }, ctx, signal));
    expect(drafted.isError).toBe(false);
    expect(sentEffort).toBe("high");
  });

  test("a mandatory-reasoning model without a fixed effort gets its lowest practical depth, never disabled reasoning", async () => {
    const { ctx } = fixture("fakeprov", ["low", "medium", "high"], true, true);
    sentEffort = undefined;
    await roles({ skim: "fakeprov/fake-m" })(() => callModel("prompt", ctx, signal, ROLE_PRIMARY));
    expect(sentEffort).toBe("low");
    expect(sentDisabled).not.toBe(true);
    await roles({ skim: "fakeprov/fake-m" })(() => callModel("prompt", ctx, signal, { route: "fakeprov/fake-m:medium" }));
    expect(sentEffort).toBe("medium");
    // No advertised depth: refuse before dispatch instead of sending disableReasoning.
    const empty = fixture("fakeprov", [], true, true).ctx;
    sentDisabled = undefined;
    sentEffort = "untouched";
    await expect(roles({ skim: "fakeprov/fake-m" })(() => callModel("prompt", empty, signal, ROLE_PRIMARY))).rejects.toThrow("지원 강도");
    expect(sentEffort).toBe("untouched");
    expect(sentDisabled).toBeUndefined();
  });

  test("cross_review reviewer records all guarded usage once", async () => {
    plan = ["stall", "answer"];
    const { ctx, ledger, leaf } = fixture("anthropic");
    const reviewed = await roles({ crossReviewAnthropic: "anthropic/fake-m" })(() => completeReviewer("anthropic", "diff", ctx, signal));
    expect(reviewed.text).toBe("final answer");
    expect(reviewed.usage).toEqual({ input: legacyAttempts ? 200 : 300, output: 5, cacheRead: 17, cacheWrite: 3, totalTokens: legacyAttempts ? 225 : 325, cost: 0.125 });
    expect(reviewed.attemptId).toBe(ledger().at(-1)!.id);
    expectGuardedUsage(ledger(), "cross-review", leaf);
  });

  test("cross_review does not report the SDK's empty usage counters", async () => {
    plan = ["no-usage"];
    const { ctx, ledger } = fixture("anthropic");
    const reviewed = await roles({ crossReviewAnthropic: "anthropic/fake-m" })(() => completeReviewer("anthropic", "diff", ctx, signal));
    expect(reviewed).toEqual({ model: "anthropic/fake-m", text: "final answer" });
    expect(ledger().map(entry => ({ stopReason: entry.stopReason, usage: entry.usage })))
      .toEqual([{ stopReason: "stop", usage: usage(0) }]);
  });

  test("Astra sends high for the strongest automatic review verdict", async () => {
    const { ctx } = fixture("openai-codex", ["low", "medium", "high", "xhigh", "max"]);
    Object.assign(ctx.model!, { id: "gpt-6.3-astra" });
    await roles({ crossReviewOpenAI: "openai-codex/gpt-6.3-astra" })(
      () => completeReviewer("openai", "diff", ctx, signal, { effort: Effort.XHigh }));
    expect(sentEffort).toBe("high");
  });

  test("reviewer projects a round verdict to its supported ladder; slop_check retains high", async () => {
    const { ctx } = fixture("anthropic", ["medium", "high", "max"]);
    const call = (options?: Parameters<typeof completeReviewer>[4], reviewCtx = ctx) => roles({ crossReviewAnthropic: "anthropic/fake-m" })(
      () => completeReviewer("anthropic", "full review prompt", reviewCtx, signal, options));
    expect((await call({ effort: Effort.Low })).effort).toBe(Effort.Medium);
    expect(sentEffort).toBe("medium");
    for (const effort of [Effort.XHigh, Effort.Max]) {
      expect((await call({ effort })).effort).toBe(Effort.High);
      expect(sentEffort).toBe("high");
    }
    await call({ system: "slop fixture", purpose: "slop-gate", effort: Effort.Medium });
    expect(sentEffort).toBe("high");
    expect((await call(undefined, fixture("anthropic", undefined, true).ctx)).effort).toBe(Effort.High);
    expect(sentEffort).toBe("high");
  });

  test("one local effort for a split round and both real reviewer lanes; ledger records the sent value", async () => {
    const { ctx } = fixture("anthropic", ["low", "medium", "high", "xhigh", "max"]);
    const openai = { ...ctx.model!, provider: "openai" };
    const anthropic = ctx.model!;
    const reviewCtx = { ...ctx, models: { ...ctx.models, resolve: (slot: string) => slot === "@crossReviewOpenAI" ? openai : anthropic } } as ExtensionContext;
    const runGit = (...args: string[]) => {
      const run = Bun.spawnSync(["git", ...args], { cwd: ctx.cwd, stderr: "pipe", stdout: "pipe" });
      expect(run.exitCode).toBe(0);
    };
    runGit("init", "-q", "--initial-branch=main");
    runGit("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "base");
    writeFileSync(join(ctx.cwd, "round.ts"), "export const x = 1;\n".repeat(Math.ceil(MAX_INPUT_BYTES / 20)));
    const ledgerPath = join(ctx.cwd, "review-ledger.jsonl");
    const snapshotPath = join(ctx.cwd, "snapshots");
    const oldLedger = process.env.OMP_CROSS_REVIEW_LEDGER, oldDir = process.env.OMP_CROSS_REVIEW_DIR;
    process.env.OMP_CROSS_REVIEW_LEDGER = ledgerPath;
    process.env.OMP_CROSS_REVIEW_DIR = snapshotPath;
    const policyKey = Symbol.for("cuelo.autoThinkingPolicy");
    const oldPolicy = Reflect.get(globalThis, policyKey);
    Reflect.set(globalThis, policyKey, () => ({ localJudge: true }));
    const warmup = spyOn(localJudge, "warmup").mockResolvedValue(false);
    const judge = spyOn(localJudge, "judge");
    const ask = roles({ crossReviewAnthropic: "anthropic/fake-m", crossReviewOpenAI: "openai/fake-m" });
    try {
      let batches = 2;
      for (const [effort, mode] of [[Effort.High, "local"], [Effort.Medium, "local"], [Effort.Low, "local"], [Effort.High, "off"], [Effort.High, "absent"]] as const) {
        if (mode === "off") Reflect.set(globalThis, policyKey, () => ({}));
        else if (mode === "absent") Reflect.deleteProperty(globalThis, policyKey);
        plan = Array.from({ length: 2 * batches }, () => "review");
        // Each pass is an independent first round in one session; an earlier pass's chain would be an open chain over round.ts.
        rmSync(ledgerPath, { force: true });
        const before = judge.mock.calls.length;
        judge.mockResolvedValue(effort === "medium" ? null : { raw: effort, effort, probabilities: [1, 0, 0, 0], level: 0 });
        const result = await ask(() => executeCrossReview({
          action: "review", files: ["round.ts"], acceptance: "Exercise the real split reviewer round.", authors: ["openai/main", "anthropic/main"],
        }, reviewCtx, signal));
        expect(result).toMatchObject(batches === 2 ? { batches: 2, passable: true } : { passable: true });
        const saved = readCrossReviewRecords(ledgerPath).findLast(row => row.type === "cross-review");
        expect(saved?.reviewers.map(row => row.effort)).toEqual(batches === 2 ? [[effort, effort], [effort, effort]] : [effort, effort]);
        expect(sentEffort).toBe(effort);
        expect(judge.mock.calls.length - before).toBe(mode === "local" ? 1 : 0);
        if (mode === "local") expect(judge).toHaveBeenLastCalledWith(
          { request: "Exercise the real split reviewer round." }, { floor: "low", cap: "xhigh" });
        if (batches === 2) {
          batches = 1;
          writeFileSync(join(ctx.cwd, "round.ts"), "export const x = 1;\n");
        }
      }
    } finally {
      if (oldLedger === undefined) delete process.env.OMP_CROSS_REVIEW_LEDGER; else process.env.OMP_CROSS_REVIEW_LEDGER = oldLedger;
      if (oldDir === undefined) delete process.env.OMP_CROSS_REVIEW_DIR; else process.env.OMP_CROSS_REVIEW_DIR = oldDir;
      if (oldPolicy === undefined) Reflect.deleteProperty(globalThis, policyKey); else Reflect.set(globalThis, policyKey, oldPolicy);
      judge.mockRestore(); warmup.mockRestore();
    }
  });

  test("interpreter sends each supported primary depth", async () => {
    const depths = ["minimal", "low", "medium", "high", "xhigh"];
    const { ctx } = fixture("fakeprov", depths);
    for (const depth of depths) {
      await roles({ interpreter: `fakeprov/fake-m:${depth}` })(() => interpret("translate", "korean-reply-translation", ctx, signal));
      expect(sentEffort).toBe(depth);
    }
  });

  test("interpreter honors a medium suffix and never disables a mandatory-reasoning model", async () => {
    const { ctx } = fixture("fakeprov", ["low", "medium"], true, true);
    await roles({ interpreter: "fakeprov/fake-m:medium" })(() => interpret("translate", "korean-reply-translation", ctx, signal));
    expect(sentEffort).toBe("medium");
    sentEffort = undefined;
    await roles({ interpreter: "fakeprov/fake-m" })(() => interpret("translate", "korean-reply-translation", ctx, signal));
    expect(sentEffort).toBe("low");
    expect(sentDisabled).not.toBe(true);
  });

  test("interpreterFallback takes over once on an operational primary failure but not on a provider denial", async () => {
    const { ctx } = fixture("openai-codex");
    const primary = ctx.model!;
    const backup = { ...primary, provider: "anthropic", id: "fake-backup" };
    const models = ctx.models as unknown as { resolve: (selector: string) => unknown };
    models.resolve = (selector: string) => selector === "@interpreter" ? primary : selector === "anthropic/fake-backup" ? backup : undefined;
    const registry = ctx.modelRegistry as unknown as { getApiKey: (model: { id: string }) => Promise<string | undefined> };
    const run = () => roles({ interpreter: "openai-codex/fake-m", interpreterFallback: "anthropic/fake-backup" })(
      () => interpret("translate", "korean-reply-translation", ctx, signal));
    // Missing credential on the primary.
    registry.getApiKey = async (model) => model.id === "fake-m" ? undefined : "key";
    expect((await run()).text).toBe("final answer");
    registry.getApiKey = async () => "key";
    // An errored primary answer (the core guard retries once), then the fallback answers.
    plan = ["stall", "stall", "answer"];
    expect((await run()).text).toBe("final answer");
    expect(plan).toEqual([]);
    const deep = fixture("openai-codex", ["low", "medium", "high", "xhigh"], true, true);
    const deepBackup = { ...deep.ctx.model!, provider: "anthropic", id: "fake-backup" };
    (deep.ctx.models as unknown as { resolve: (selector: string) => unknown }).resolve = (selector: string) =>
      selector === "@interpreter" ? deep.ctx.model : selector === "anthropic/fake-backup" ? deepBackup : undefined;
    (deep.ctx.modelRegistry as unknown as { getApiKey: (model: { provider: string }) => Promise<string | undefined> }).getApiKey =
      async (model) => model.provider === "openai-codex" ? undefined : "key";
    for (const depth of ["medium", "high", "xhigh"]) {
      const interpreterFallback = `anthropic/fake-backup:${depth}`;
      const answer = await roles({ interpreter: "openai-codex/fake-m:low", interpreterFallback })(
        () => interpret("translate", "korean-reply-translation", deep.ctx, signal));
      expect(answer.text).toBe("final answer");
      expect(sentEffort).toBe(depth);
    }
    // A provider denial is not an outage: no fallback call.
    registry.getApiKey = async (model) => { if (model.id === "fake-m") throw new Error("safety policy refusal"); return "key"; };
    await expect(run()).rejects.toThrow("safety policy refusal");
  });

  test("interpreter records all guarded usage once", async () => {
    plan = ["stall", "answer"];
    const { ctx, ledger, leaf } = fixture("fakeprov");
    const result = await roles({ interpreter: "fakeprov/fake-m" })(() => interpret("translate", "korean-reply-translation", ctx, signal));
    expect(result.text).toBe("final answer");
    expectGuardedUsage(ledger(), "korean-reply-translation", leaf);
  });

  test("preflight records all guarded usage once", async () => {
    plan = ["stall", "answer"];
    const { ctx, ledger, leaf } = fixture("openai");
    const check = createPreflightCheck({ on: () => {} } as unknown as ExtensionAPI);
    const advice = await roles({ preflightOpenAI: "openai/fake-m" })(() => check.ask(ctx, "plan", "", 30_000));
    expect(advice.ok).toBe(true);
    expectGuardedUsage(ledger(), "preflight", leaf);
  });

  test("the entry names the provider and model that actually answered that attempt", async () => {
    plan = ["stall", "answer"];
    routedModel = "fake-m-routed";
    try {
      const { ctx, ledger } = fixture("fakeprov");
      await consultModel({ model: "fakeprov/fake-m", question: "q" }, ctx, signal);
      expect(ledger().map((entry) => entry.model)).toEqual(legacyAttempts ? ["fake-m", "fake-m-routed"] : ["fake-m-routed"]);
    } finally {
      routedModel = undefined;
    }
  });

  test("a failed ledger write does not stop later attempts from being recorded, and the failure is still reported", async () => {
    plan = ["stall", "answer"];
    const { ctx, ledger } = fixture("fakeprov");
    const manager = ctx.sessionManager as unknown as { appendModelUsage: (...args: unknown[]) => unknown };
    const append = manager.appendModelUsage.bind(ctx.sessionManager);
    let writes = 0;
    manager.appendModelUsage = (...args: unknown[]) => {
      if (writes++ === 0) throw new Error("ledger write failed");
      return append(...args);
    };
    const out = await consultModel({ model: "fakeprov/fake-m", question: "q" }, ctx, signal);
    expect(out.isError).toBe(true);
    expect(out.text).toContain("ledger write failed");
    expect(plan).toEqual([]);
    expect(writes).toBe(legacyAttempts ? 2 : 1);
    expect(ledger().map((entry) => entry.usage.input)).toEqual(legacyAttempts ? [200] : []);
  });
});
