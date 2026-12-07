import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import * as zod from "@oh-my-pi/omptype/zod";
import { AuthStorage, ModelRegistry, type ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { findScopedSettings, Settings, withActiveSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createExtensionModelQuery } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/model-api";
import crossReview, { configuredReviewSeat } from "../cross-review";
import { forgetAgyAccountMismatch } from "../lib/agy-headless";
import { commandDirs, MAX_INPUT_BYTES, REVIEW_SYSTEM, ReviewerCallError, runResolve, runReview, spawnExec, type Lane, type ReviewDeps, type ReviewInput } from "../lib/cross-review";
import { agyReviewSeat, AGY_REVIEW_LIMITS, REVIEW_ANSWER_SCHEMA, withAgySeat } from "../lib/cross-review-agy";
import { createRoutingLedger, readCrossReviewRecords } from "../lib/routing-ledger";
import slopGate from "../slop-gate";

// The agy executable is a stand-in; the review flow, the ledger, the seat wrapper and the runner are the real code.
const AGY = "agy/gemini-4-neon-high";
const ASTRA = "openai-codex/fixture-astra";
const OPUS = "anthropic/fixture-opus";
const ACCOUNT = "pinned@example.com";
const signal = new AbortController().signal;
const clean = { findings: [], summary: "clean" };
const defect = { findings: [{ severity: "major", file: "a.ts", line: 1, claim: "Wrong value", why: "Expected 2", proof: "needs-run", probe: { steps: "Check the value", expectIfReal: "1" } }], summary: "one defect" };
const check = "test -s a.ts";
const SAVED_ENV = ["CUELO_AGY_BIN", "FAKE_AGY_SCRIPT", "FAKE_AGY_LOG", "OMP_SLOP_GATE_LEDGER", "OMP_CROSS_REVIEW_LEDGER", "OMP_CROSS_REVIEW_DIR"] as const;
const saved = new Map<string, string | undefined>();
let root = "";
let log = "";

/** FAKE_AGY_SCRIPT is a JSON array with one entry per start (the last one repeats): "quota", "none" (no structured_output) or the structured answer. */
const FAKE_AGY = `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(args[args.indexOf("--log-file") + 1], "I1205 1 server_oauth.go:226] OAuth: authenticated successfully as ${ACCOUNT}\\n");
const prompt = JSON.parse(await Bun.stdin.text()).message.content;
const started = existsSync(process.env.FAKE_AGY_LOG) ? readFileSync(process.env.FAKE_AGY_LOG, "utf8").trim().split("\\n").length : 0;
appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ args, prompt }) + "\\n");
const emit = (event) => console.log(JSON.stringify(event));
const result = (extra) => emit({ event: "result", result: { conversation_id: "c1", status: "SUCCESS", response: "", num_turns: 1, ...extra } });
const script = JSON.parse(process.env.FAKE_AGY_SCRIPT);
const step = script[Math.min(started, script.length - 1)];
emit({ event: "init", conversation_id: "c1", init: { model: args[args.indexOf("--model") + 1], tools: [], permission_mode: "strict" } });
if (step === "quota") { result({ status: "ERROR", error: "RESOURCE_EXHAUSTED: 429 quota exceeded" }); process.exitCode = 1; }
else if (step === "none") result({ response: '{"findings":[],"summary":"free text only"}' });
else result({ response: "done", structured_output: step });
`;

beforeEach(() => {
  forgetAgyAccountMismatch();
  root = mkdtempSync(join(tmpdir(), "cross-review-agy-test-"));
  log = join(root, "agy-calls.jsonl");
  const bin = join(root, "fake-agy");
  writeFileSync(bin, FAKE_AGY);
  chmodSync(bin, 0o755);
  for (const name of SAVED_ENV) saved.set(name, process.env[name]);
  process.env.CUELO_AGY_BIN = bin;
  process.env.FAKE_AGY_LOG = log;
});
afterEach(() => {
  forgetAgyAccountMismatch();
  for (const [name, value] of saved) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  rmSync(root, { recursive: true, force: true });
});

interface AgyCall { args: string[]; prompt: string }
const agyCalls = (): AgyCall[] => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as AgyCall) : [];
const script = (...steps: unknown[]) => { process.env.FAKE_AGY_SCRIPT = JSON.stringify(steps); };
const argOf = (call: AgyCall, name: string) => call.args[call.args.indexOf(name) + 1]!;

/** A repository with one changed file and the existing reviewers as counting fakes behind prepareReviewer, as in production. */
function fixture(seat = true) {
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))), GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => expect(Bun.spawnSync(["git", ...args], { cwd, env }).exitCode).toBe(0);
  git("init", "-q", "--template=");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
  const put = (path: string, text: string) => writeFileSync(join(cwd, path), text);
  put("a.ts", "export const a = 1;\n");
  const ledger = join(root, "ledger.jsonl");
  const calls: { lane: Lane; prompt: string }[] = [];
  const model: Record<Lane, string> = { anthropic: OPUS, openai: ASTRA };
  const data = { answer: (_lane: Lane, _prompt: string): unknown => clean };
  const existing: ReviewDeps = {
    cwd, sessionId: "maker", exec: spawnExec(), snapshotRoot: join(root, "snapshots"), reviewLedgerPath: ledger,
    readAll: () => readCrossReviewRecords(ledger), append: createRoutingLedger(ledger).append,
    complete: async () => { throw new Error("Unbound completion used"); },
    policyFingerprint: () => "v1",
    prepareReviewer: async (lane, effort) => ({
      model: model[lane], effort, fingerprint: JSON.stringify([model[lane], effort]),
      complete: async (prompt) => {
        calls.push({ lane, prompt });
        const answer = data.answer(lane, prompt);
        if (answer instanceof Error) throw new ReviewerCallError(answer.message, model[lane]);
        return { model: model[lane], text: typeof answer === "string" ? answer : JSON.stringify(answer) };
      },
    }),
  };
  // One seat per cross_review call, as reviewDeps makes it.
  const deps = () => seat ? withAgySeat(existing, agyReviewSeat("gemini-4-neon-high", ACCOUNT)) : existing;
  const review = (input: Partial<ReviewInput> = {}) => runReview({
    files: ["a.ts"], acceptance: "Review the value and its check", authors: ["anthropic/author"], checks: [check], ...input,
  }, deps(), signal);
  const resolve = (reviewId: string, resolutions: { id: string; status: string; evidence: string }[] = []) => {
    const startedAt = Date.now();
    expect(Bun.spawnSync(["bash", "-c", check], { cwd }).exitCode).toBe(0);
    return runResolve({ reviewId, resolutions, sessionRuns: [{ tool: "bash" as const, command: check, exitCode: 0, isError: false, output: "check passed", startedAt, endedAt: Date.now(), dirs: commandDirs(check, cwd) }] }, existing);
  };
  const records = () => readCrossReviewRecords(ledger).filter((row) => row.type === "cross-review") as unknown as { reviewId: string; reviewers: { family: Lane; model: string; status: string }[]; parts: Record<string, unknown>[] }[];
  return { cwd, put, calls, data, review, resolve, records };
}
const twoBatches = (f: ReturnType<typeof fixture>) => f.put("a.ts", "export const x = 1;\n".repeat(Math.ceil(MAX_INPUT_BYTES / 20)));

describe("the OpenAI review seat judged by agy first", () => {
  test("agy answers the round: the result and the ledger name agy, findings get the lane's ids, the existing reviewer is not called", async () => {
    script(defect);
    const f = fixture();
    const result = await f.review();
    expect(result).toMatchObject({ passable: true, reviewers: [{ family: "openai", model: AGY, status: "ok" }], parts: [{ family: "openai", batch: 1, model: AGY, status: "ok", reused: false }] });
    expect(result.parts[0]).not.toHaveProperty("fallback");
    expect(result.reviewers[0]).not.toHaveProperty("engines");
    expect(result.findings).toMatchObject([{ id: "R1-OAI-1", severity: "major", file: "a.ts", line: 1, claim: "Wrong value", proof: "needs-run", probe: { steps: "Check the value", expectIfReal: "1" } }]);
    expect(f.calls).toEqual([]);
    expect(f.records()).toMatchObject([{ reviewId: result.reviewId, reviewers: [{ family: "openai", model: AGY, status: "ok" }], parts: [{ model: AGY, status: "ok" }] }]);
    // One text-only run with the reviewer schema enforced; the prompt is the reviewer system line and the batch the reviewer would get.
    const calls = agyCalls();
    expect(calls).toHaveLength(1);
    expect(argOf(calls[0]!, "--model")).toBe("gemini-4-neon-high");
    expect(JSON.parse(argOf(calls[0]!, "--json-schema"))).toEqual(REVIEW_ANSWER_SCHEMA);
    expect(calls[0]!.args).toContain("--disable-slash-commands");
    expect(JSON.parse(argOf(calls[0]!, "--settings")).permissions.deny).toEqual(["read_file(*)", "write_file(*)", "command(*)", "mcp(*)", "read_url(*)", "execute_url(*)", "download_url(*)"]);
    expect(argOf(calls[0]!, "--print-timeout")).toBe(`${(AGY_REVIEW_LIMITS.callMs - 2 * AGY_REVIEW_LIMITS.handoffMs) / 1_000}s`);
    expect(calls[0]!.prompt.startsWith(`${REVIEW_SYSTEM}\n\n`)).toBe(true);
    expect(calls[0]!.prompt).toContain("export const a = 1;");
    expect(calls[0]!.prompt).toContain("Review the value and its check");
  });

  test("a clean agy answer makes a round the existing rules resolve to a pass", async () => {
    script(clean);
    const f = fixture();
    const result = await f.review();
    expect(result).toMatchObject({ passable: true, action: "RESOLVE", findings: [] });
    expect(await f.resolve(result.reviewId)).toMatchObject({ pass: true });
    expect(f.calls).toEqual([]);
  });

  test("agy's blocking-evidence fields reach the narrowing: a general defect is advisory, a regression with its failure chain blocks", async () => {
    const chain = { trigger: "a caller reads a", impact: "the caller gets 1 instead of 2", proof: "cited-line" };
    script({ findings: [
      { severity: "major", basis: "defect", file: "a.ts", line: 1, claim: "a is an odd name", why: "taste", ...chain },
      { severity: "major", basis: "regression", file: "a.ts", line: 1, claim: "a changed from 2 to 1", why: "`export const a = 1;`", ...chain },
    ], summary: "two" });
    const f = fixture();
    const result = await f.review();
    expect(result.parts).toMatchObject([{ model: AGY, status: "ok" }]);
    expect(result.findings).toMatchObject([{ id: "R1-OAI-1", basis: "defect", notBlocking: "general-defect" }, { id: "R1-OAI-2", basis: "regression", trigger: chain.trigger, impact: chain.impact }]);
    expect(result.findings[1]).not.toHaveProperty("notBlocking");
    expect(result.action).toBe("FIX");
    expect(await f.resolve(result.reviewId)).toMatchObject({ pass: false, open: ["R1-OAI-2"] });
    expect(f.calls).toEqual([]);
  });

  test("reviewing this module's own source and test, which quote the omp identity line, is answered by agy", async () => {
    const sentence = "You are omp's trusted coding assistant";
    const mask = ["⟦omp", "identity", "sentence⟧"].join("-");
    script({ findings: [{ severity: "minor", file: "agy-headless.ts", line: 36, claim: `Quotes ${mask}`, why: "Fixture", proof: "cited-line" }], summary: "one note" });
    const f = fixture();
    const files = ["agy-headless.ts", "agy-headless.test.ts"];
    for (const [file, path] of [[files[0]!, "../lib/agy-headless.ts"], [files[1]!, "./agy-headless.test.ts"]] as const) f.put(file, readFileSync(join(import.meta.dir, path), "utf8"));
    const result = await f.review({ files });
    expect(result).toMatchObject({ reviewers: [{ family: "openai", model: AGY, status: "ok" }], parts: [{ model: AGY, status: "ok" }] });
    expect(result.parts[0]).not.toHaveProperty("fallback");
    expect(result.findings).toMatchObject([{ claim: `Quotes ${sentence}` }]);
    expect(f.calls).toEqual([]);
    const [call] = agyCalls();
    expect(call!.prompt).not.toContain(sentence);
    expect(call!.prompt).not.toContain("You are Claude Code, Anthropic's official CLI for Claude");
    expect(call!.prompt).toContain(mask);
  });

  test("quota: the existing reviewer answers the same call and the result and ledger say so", async () => {
    script("quota");
    const f = fixture();
    f.data.answer = () => defect;
    const result = await f.review();
    const fallback = { model: AGY, kind: "quota", detail: expect.stringContaining("RESOURCE_EXHAUSTED") };
    expect(result).toMatchObject({ passable: true, reviewers: [{ family: "openai", model: ASTRA, status: "ok" }], parts: [{ batch: 1, model: ASTRA, status: "ok", fallback }], findings: [{ id: "R1-OAI-1" }] });
    expect(f.records()[0]!.parts).toMatchObject([{ model: ASTRA, fallback }]);
    expect(agyCalls()).toHaveLength(1);
    // The existing reviewer got the very prompt the tool built, without the system line agy's prompt carries.
    expect(f.calls).toHaveLength(1);
    expect(agyCalls()[0]!.prompt).toBe(`${REVIEW_SYSTEM}\n\n${f.calls[0]!.prompt}`);
  });

  test.each([
    ["a structured answer the reviewer parser rejects", { findings: [{ severity: "critical", file: "a.ts", claim: "x", why: "y" }], summary: "s" }, "invalid"],
    ["a structured answer without findings", { verdict: "pass" }, "invalid"],
    ["a verdict item the parser would silently drop", { findings: [], summary: "s", verdicts: [{ id: "R1-OAI-1", verdict: "maybe", why: "?" }] }, "invalid"],
    ["verdicts given as one object instead of an array", { findings: [], summary: "s", verdicts: { id: "R1-OAI-1", verdict: "confirmed", why: "reproduced" } }, "invalid"],
    ["a probe the parser would silently drop", { findings: [{ severity: "major", file: "a.ts", claim: "x", why: "y", probe: { steps: "run" } }], summary: "s" }, "invalid"],
    ["a basis the parser would silently drop", { findings: [{ severity: "major", basis: "style", file: "a.ts", line: 1, claim: "x", why: "y", trigger: "t", impact: "i" }], summary: "s" }, "invalid"],
    ["free text without structured_output", "none", "schema"],
  ] as const)("%s is not a review: the existing reviewer answers", async (_name, step, kind) => {
    script(step);
    const f = fixture();
    const result = await f.review();
    expect(result).toMatchObject({ passable: true, findings: [], reviewers: [{ model: ASTRA, status: "ok" }], parts: [{ model: ASTRA, fallback: { model: AGY, kind } }] });
    expect(agyCalls()).toHaveLength(1);
    expect(f.calls).toHaveLength(1);
  });

  test("agy unavailable and the existing reviewer failing too is a failed round that names both, never a pass", async () => {
    script("quota");
    const f = fixture();
    f.data.answer = () => new Error("upstream connect error");
    const result = await f.review();
    expect(result).toMatchObject({ passable: false, action: "RETRY", reviewers: [{ model: ASTRA, status: "error", error: "upstream connect error" }], parts: [{ model: ASTRA, status: "error", fallback: { model: AGY, kind: "quota" } }] });
    await expect(f.resolve(result.reviewId)).resolves.toMatchObject({ pass: false });
  });

  test("after one unavailable answer the remaining batches skip agy and every batch is still reviewed", async () => {
    script("quota");
    const f = fixture();
    twoBatches(f);
    const result = await f.review();
    expect(result).toMatchObject({ batches: 2, passable: true, reviewers: [{ model: ASTRA, status: "ok" }], parts: [
      { batch: 1, model: ASTRA, status: "ok", fallback: { model: AGY, kind: "quota" } },
      { batch: 2, model: ASTRA, status: "ok", fallback: { model: AGY, kind: "skipped", detail: expect.stringContaining("quota") } },
    ] });
    expect(result.reviewers[0]).not.toHaveProperty("engines");
    expect(agyCalls()).toHaveLength(1);
    expect(f.calls).toHaveLength(2);
  });

  test("a round answered by both engines lists them in the result; the ledger parts name each batch's engine", async () => {
    script(clean, { findings: "none" });
    const f = fixture();
    twoBatches(f);
    const result = await f.review();
    expect(result).toMatchObject({ batches: 2, passable: true, reviewers: [{ family: "openai", model: AGY, engines: [AGY, ASTRA], status: "ok" }], parts: [
      { batch: 1, model: AGY, status: "ok" }, { batch: 2, model: ASTRA, status: "ok", fallback: { model: AGY, kind: "invalid" } },
    ] });
    expect(f.records()[0]!.parts).toMatchObject([{ batch: 1, model: AGY }, { batch: 2, model: ASTRA, fallback: { kind: "invalid" } }]);
    expect(agyCalls()).toHaveLength(2);
    expect(f.calls).toHaveLength(1);
  });

  test("a retry reuses the batch agy answered and asks again only for the failed one", async () => {
    script(clean, "quota", clean);
    const f = fixture();
    twoBatches(f);
    f.data.answer = () => new Error("upstream connect error");
    const failed = await f.review();
    expect(failed).toMatchObject({ passable: false, parts: [{ batch: 1, model: AGY, status: "ok" }, { batch: 2, model: ASTRA, status: "error", fallback: { kind: "quota" } }] });
    // The failed batch was not answered by the existing reviewer, so the round does not list two answering engines.
    expect(failed.reviewers[0]).not.toHaveProperty("engines");
    const retried = await f.review({ files: [], authors: [], acceptance: "", checks: [], previousReviewId: failed.reviewId });
    expect(retried).toMatchObject({ passable: true, retryOf: failed.reviewId, parts: [{ batch: 1, model: AGY, status: "ok", reused: true }, { batch: 2, model: AGY, status: "ok", reused: false }] });
    expect(agyCalls()).toHaveLength(3);
    expect(f.calls).toHaveLength(1);
  });

  test("the Anthropic seat never starts agy", async () => {
    script(clean);
    const f = fixture();
    const result = await f.review({ authors: ["openai-codex/author"] });
    expect(result).toMatchObject({ passable: true, reviewers: [{ family: "anthropic", model: OPUS, status: "ok" }] });
    expect(result.parts[0]).not.toHaveProperty("fallback");
    expect(agyCalls()).toEqual([]);
    expect(f.calls.map((call) => call.lane)).toEqual(["anthropic"]);
  });

  test("without a seat the reviewer deps are untouched and agy is never started", async () => {
    script(clean);
    const f = fixture(false);
    const result = await f.review();
    expect(result).toMatchObject({ passable: true, reviewers: [{ family: "openai", model: ASTRA, status: "ok" }], parts: [{ model: ASTRA, status: "ok", reused: false }] });
    expect(result.parts[0]).not.toHaveProperty("fallback");
    expect(agyCalls()).toEqual([]);
    const deps = {} as ReviewDeps;
    expect(withAgySeat(deps, undefined)).toBe(deps);
  });
});

describe("a chain answered by both engines resolves under the existing lane rules", () => {
  const probe = [{ findingId: "R1-OAI-1", command: "bun test value.test.ts", exitCode: 0, output: "1 pass" }];

  test("agy raises a needs-run finding, the existing reviewer withdraws it on the probe result, and resolve closes it", async () => {
    script(defect, "quota");
    const f = fixture();
    const first = await f.review();
    expect(first).toMatchObject({ reviewers: [{ model: AGY }], findings: [{ id: "R1-OAI-1" }] });
    f.data.answer = () => ({ findings: [], verdicts: [{ id: "R1-OAI-1", verdict: "withdrawn", why: "the run passes" }], summary: "s" });
    const probed = await f.review({ previousReviewId: first.reviewId, probeResults: probe });
    expect(probed).toMatchObject({ passable: true, reviewers: [{ family: "openai", model: ASTRA }], parts: [{ model: ASTRA, fallback: { kind: "quota" } }], verdicts: [{ id: "R1-OAI-1", verdict: "withdrawn", reviewer: ASTRA }] });
    expect(await f.resolve(probed.reviewId, [{ id: "R1-OAI-1", status: "refuted", evidence: "bun test value.test.ts: 1 pass" }])).toMatchObject({ pass: true, open: [] });
  });

  test("the existing reviewer raises it, agy confirms it on the probe result, and a refutation no longer closes it", async () => {
    script("quota", { findings: [], verdicts: [{ id: "R1-OAI-1", verdict: "confirmed", why: "the run fails" }], summary: "s" });
    const f = fixture();
    f.data.answer = () => defect;
    const first = await f.review();
    expect(first).toMatchObject({ reviewers: [{ model: ASTRA }], findings: [{ id: "R1-OAI-1" }] });
    const probed = await f.review({ previousReviewId: first.reviewId, probeResults: [{ ...probe[0]!, exitCode: 1, output: "1 fail" }] });
    expect(probed).toMatchObject({ passable: true, reviewers: [{ family: "openai", model: AGY }], verdicts: [{ id: "R1-OAI-1", verdict: "confirmed", reviewer: AGY }] });
    expect(await f.resolve(probed.reviewId, [{ id: "R1-OAI-1", status: "refuted", evidence: "bun test value.test.ts: 1 pass" }])).toMatchObject({ pass: false, open: ["R1-OAI-1"] });
  });
});

describe("agy's share of the round window", () => {
  const existing = async () => ({ model: ASTRA, text: JSON.stringify(clean) });

  test("an attempt is capped so the existing reviewer keeps its reserve", async () => {
    script(clean);
    const answer = await agyReviewSeat("gemini-4-neon-high", ACCOUNT).complete("review this", signal, Date.now() + AGY_REVIEW_LIMITS.reserveMs + 99_500, existing);
    expect(answer).toMatchObject({ model: AGY });
    expect(argOf(agyCalls()[0]!, "--print-timeout")).toBe("90s");
  });

  test("the call is handed over before the budget ends even when the runner never returns, with the reserve really left", async () => {
    const limits = { callMs: 400, roundMs: 1_000, reserveMs: 500, minMs: 100, handoffMs: 50 };
    const given: { timeoutMs: number; aborted?: boolean }[] = [];
    const stuck = agyReviewSeat("gemini-4-neon-high", ACCOUNT, (options) => {
      const call: (typeof given)[number] = { timeoutMs: options.timeoutMs };
      given.push(call);
      options.signal.addEventListener("abort", () => { call.aborted = true; });
      return new Promise(() => {});
    }, limits);
    const deadline = Date.now() + 800;
    let left = 0;
    const answer = await stuck.complete("review this", signal, deadline, async () => { left = deadline - Date.now(); return existing(); });
    expect(answer).toMatchObject({ model: ASTRA, fallback: { model: AGY, kind: "timeout" } });
    expect(left).toBeGreaterThanOrEqual(limits.reserveMs);
    // Budget at most 300 ms (800 - reserve): handed over 50 ms before it ends, the runner told another 50 ms less and cancelled at the handover.
    expect(given).toHaveLength(1);
    expect(given[0]!.timeoutMs).toBeGreaterThan(0);
    expect(given[0]!.timeoutMs).toBeLessThanOrEqual(200);
    expect(given[0]!.aborted).toBe(true);
    expect(await stuck.complete("review this", signal, Date.now() + 5_000, existing)).toMatchObject({ model: ASTRA, fallback: { kind: "skipped" } });
    expect(given).toHaveLength(1);
  });

  test("agy is not started when an attempt would leave the existing reviewer under its reserve, and later batches skip it too", async () => {
    script(clean);
    const seat = agyReviewSeat("gemini-4-neon-high", ACCOUNT);
    expect(await seat.complete("review this", signal, Date.now() + AGY_REVIEW_LIMITS.reserveMs + 10_000, existing)).toMatchObject({ model: ASTRA, fallback: { model: AGY, kind: "skipped" } });
    expect(await seat.complete("review this", signal, Date.now() + 600_000, existing)).toMatchObject({ model: ASTRA, fallback: { model: AGY, kind: "skipped" } });
    expect(agyCalls()).toEqual([]);
  });

  test("the existing reviewer's own failure keeps its error and carries the agy failure kind", async () => {
    script("quota");
    const failure = new ReviewerCallError("No credentials", ASTRA);
    await expect(agyReviewSeat("gemini-4-neon-high", ACCOUNT).complete("review this", signal, undefined, async () => { throw failure; })).rejects.toBe(failure);
    expect(failure.fallback).toMatchObject({ model: AGY, kind: "quota" });
  });

  test("without a pinned account agy is never started", async () => {
    script(clean);
    expect(await agyReviewSeat("gemini-4-neon-high", undefined).complete("review this", signal, undefined, existing)).toMatchObject({ model: ASTRA, fallback: { kind: "account" } });
    expect(agyCalls()).toEqual([]);
  });

  test("a judge-form seat runs the round's judged effort, and wrapping deps widens the round window by the seat's call cap", async () => {
    const asked: { model: string; effort?: string; effortFrom?: string }[] = [];
    const seat = agyReviewSeat("gemini-4-neon:auto", ACCOUNT, async (options) => {
      asked.push({ model: options.model, effort: options.effort, effortFrom: options.effortFrom });
      return { ok: true, model: "agy/gemini-4-neon-high", text: JSON.stringify(clean), json: clean, durationMs: 1 };
    });
    expect(await seat.complete("review this", signal, undefined, existing, "high")).toMatchObject({ model: "agy/gemini-4-neon-high" });
    expect(await seat.complete("review this", signal, undefined, existing)).toMatchObject({ model: "agy/gemini-4-neon-high" });
    // The round's judged effort is used as given; without one the seat runs medium instead of judging the review prompt again.
    expect(asked).toEqual([{ model: "gemini-4-neon:auto", effort: "high", effortFrom: undefined }, { model: "gemini-4-neon:auto", effort: "medium", effortFrom: undefined }]);
    expect(seat.engine("high")).toBe("agy/gemini-4-neon-high");
    expect(seat.engine(undefined)).toBe("agy/gemini-4-neon-medium");
    expect(agyReviewSeat("gemini-4-neon-high", ACCOUNT).engine("low")).toBe(AGY);
    expect(seat.callMs).toBe(AGY_REVIEW_LIMITS.callMs);
    const base = {
      complete: existing,
      prepareReviewer: async () => ({ model: ASTRA, fingerprint: "f", complete: existing }),
    } as unknown as ReviewDeps;
    const wrapped = withAgySeat(base, seat);
    expect(wrapped.extraCallWindowMs).toBe(AGY_REVIEW_LIMITS.callMs);
    expect(await wrapped.prepareReviewer!("openai", "xhigh" as never)).toMatchObject({ model: ASTRA, first: "agy/gemini-4-neon-xhigh" });
    expect(withAgySeat(base, undefined).extraCallWindowMs).toBeUndefined();
  });
});

describe("modelRoles.crossReviewOpenAIAgy selects the seat", () => {
  const seatFor = (modelRoles: Record<string, string>) => withActiveSettings(Settings.isolated({ modelRoles }), () => configuredReviewSeat(root));

  test("only an agy/<model> selector makes a seat", async () => {
    expect(await seatFor({ crossReviewOpenAI: "openai-codex/gpt-6.2-astra" })).toBeUndefined();
    expect(await seatFor({ crossReviewOpenAIAgy: "openai-codex/gpt-6.2-astra" })).toBeUndefined();
    expect(await seatFor({ slopJudge: AGY, agyAccount: ACCOUNT })).toBeUndefined();
    expect(await seatFor({ crossReviewOpenAIAgy: "agy/fixture-alternate", agyAccount: ACCOUNT })).toMatchObject({ model: "agy/fixture-alternate" });
    expect(await seatFor({ crossReviewOpenAIAgy: "agy/gemini-4-neon:auto", agyAccount: ACCOUNT })).toMatchObject({ model: "agy/gemini-4-neon:auto" });
    for (const malformed of ["agy/", "agy/a/b", "agy/ spaced", "agy/-leading"]) expect(await seatFor({ crossReviewOpenAIAgy: malformed, agyAccount: ACCOUNT }), malformed).toBeUndefined();
  });

  test("the schema allows every value the reviewer instructions ask for and requires the finding's basis", () => {
    const findings = (REVIEW_ANSWER_SCHEMA as { properties: { findings: { items: { properties: Record<string, { enum?: string[]; type?: string }>; required: string[] } } } }).properties.findings.items;
    const item = findings.properties;
    expect(item.origin!.enum).toEqual(["change", "pre-existing"]);
    expect(item.severity!.enum).toEqual(["blocker", "major", "minor"]);
    expect(item.proof!.enum).toEqual(["cited-line", "reasoned", "needs-run"]);
    expect(item.kind!.enum).toEqual(["defect", "evidence", "style"]);
    expect(item.basis!.enum).toEqual(["request", "regression", "safety", "defect"]);
    for (const field of ["trigger", "impact", "criterion", "symbol"]) expect(item[field], field).toEqual({ type: "string" });
    expect(findings.required).toContain("basis");
  });

  test("slop_check is not routed through the review seat: with only the review role set it never starts agy", async () => {
    script(clean);
    process.env.OMP_SLOP_GATE_LEDGER = join(root, "slop-ledger.jsonl");
    writeFileSync(join(root, ".slop-gate.json"), JSON.stringify({ visible: ["*.md"] }));
    writeFileSync(join(root, "guide.md"), "저장 버튼을 누르면 파일이 내려받기 폴더에 들어간다.\n한 번 더 누르면 같은 이름 뒤에 번호가 붙는다. 실패하면 빨간 줄로 이유를 보여 준다.\n");
    let tool!: Parameters<ExtensionAPI["registerTool"]>[0];
    slopGate({ zod, registerTool: (value: typeof tool) => { tool = value; }, on: () => {} } as unknown as ExtensionAPI);
    const ctx = { cwd: root, agent: { kind: "main" }, models: { current: () => undefined } } as never;
    const outcome = await withActiveSettings(Settings.isolated({ modelRoles: { crossReviewOpenAIAgy: AGY, agyAccount: ACCOUNT } }), async () => {
      const response = await tool.execute("slop-seat", { files: ["guide.md"], authors: ["anthropic/fixture-author"] } as never, signal, undefined, ctx);
      const text = response.content[0];
      if (text?.type !== "text") throw new Error("slop_check did not return text");
      return JSON.parse(text.text) as { files: { status: string }[]; reviewers: { family: string; status: string }[] };
    });
    // The reviewer slots are not configured in this fixture, so the OpenAI lane reports its own error.
    expect(outcome.reviewers).toMatchObject([{ family: "openai", status: "error" }]);
    expect(outcome.files[0]).toMatchObject({ status: "error" });
    expect(agyCalls()).toEqual([]);
  });
});

describe("the registered cross_review tool with the seat configured", () => {
  const OPENAI = "openai-codex/gpt-6-astra";
  const passwordKey = ["pass", "word"].join("");

  test.each([["quota", "quota"], ["a clean answer", clean]] as const)("agy gives %s: both engines only ever see the filtered prompt", async (_name, step) => {
    script(step);
    const f = fixture();
    f.put("b.ts", `const ${passwordKey} = "hunter2-not-real";\nexport const kept = 1;\n`);
    f.put(".env.local", "X=env-sentinel\n");
    process.env.OMP_CROSS_REVIEW_LEDGER = join(root, "tool-ledger.jsonl");
    process.env.OMP_CROSS_REVIEW_DIR = join(root, "tool-snapshots");
    const prompts: string[] = [];
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      const body = await request.json() as { model: string; messages: { role: string; content: string }[] };
      prompts.push(body.messages.find((message) => message.role === "user")?.content ?? "");
      const base = { id: "fake", object: "chat.completion.chunk", created: 0, model: body.model };
      const chunks = [
        { ...base, choices: [{ index: 0, delta: { role: "assistant", content: '{"findings":[],"summary":"clean"}' }, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      ];
      return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    } });
    try {
      const registry = new ModelRegistry(await AuthStorage.create(join(root, "agent.db")), join(root, "models.yml"));
      const catalog = (id: string) => ({ id, name: id, reasoning: false, input: ["text"] as ("text" | "image")[], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192 });
      for (const [name, id] of [["anthropic", "claude-opus-5-5"], ["openai-codex", "gpt-6-astra"]] as const)
        registry.registerProvider(name, { baseUrl: `http://127.0.0.1:${server.port}/${name}/v1`, apiKey: "local", api: "openai-completions", models: [catalog(id)] });
      let tool!: Parameters<ExtensionAPI["registerTool"]>[0];
      crossReview({ zod, registerTool: (value: typeof tool) => { tool = value; }, on: () => {}, appendEntry: () => {} } as unknown as ExtensionAPI);
      const result = await withActiveSettings(Settings.isolated({ modelRoles: { crossReviewOpenAI: OPENAI, crossReviewAnthropic: "anthropic/claude-opus-5-5", crossReviewOpenAIAgy: AGY, agyAccount: ACCOUNT } }), async () => {
        const model = registry.find("anthropic", "claude-opus-5-5");
        const ctx = {
          cwd: f.cwd, agent: { kind: "main" }, model, modelRegistry: registry,
          models: createExtensionModelQuery(registry, findScopedSettings(f.cwd), () => model),
          sessionManager: { getSessionId: () => "seat-tool", getLeafId: () => null, getBranch: () => [] },
        } as never;
        const response = await tool.execute("seat-tool", { action: "review", files: ["a.ts", "b.ts", ".env.local"], acceptance: "Review the value", authors: ["anthropic/claude-opus-5-5"] } as never, signal, undefined, ctx);
        const text = response.content[0];
        if (text?.type !== "text") throw new Error("cross_review did not return text");
        return JSON.parse(text.text) as { passable: boolean; parts: Record<string, unknown>[]; skipped: { path: string }[]; redacted: { path: string }[] };
      });
      expect(result.skipped.map((item) => item.path)).toEqual([".env.local"]);
      expect(result.redacted.map((item) => item.path)).toEqual(["b.ts"]);
      expect(result).toMatchObject({ passable: true, parts: [step === "quota" ? { family: "openai", model: OPENAI, status: "ok", fallback: { model: AGY, kind: "quota" } } : { family: "openai", model: AGY, status: "ok" }] });
      expect(agyCalls()).toHaveLength(1);
      expect(prompts).toHaveLength(step === "quota" ? 1 : 0);
      for (const prompt of [agyCalls()[0]!.prompt, ...prompts]) {
        expect(prompt).not.toMatch(/hunter2|env-sentinel/);
        expect(prompt).toContain("[REDACTED]");
        expect(prompt).toContain("export const kept = 1;");
        expect(prompt).toContain("export const a = 1;");
      }
    } finally {
      server.stop(true);
    }
  });
});
