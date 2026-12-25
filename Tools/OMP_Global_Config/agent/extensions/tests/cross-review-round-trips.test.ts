// 2026-12-09 user decision: fewer review round-trips under one hard total per work unit (pre-check, rewrite guard,
// accepted limits, one extension after the cap, Main acceptance). Every case goes through runReview/runResolve/runPrecheck
// or the registered tool entry, on an unseeded ledger.
import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantPath, isDirectMaker, scopeGrantDirectory } from "../lib/maker-grant";
import {
  CrossReviewRefusal,
  runGate,
  runPrecheck,
  runResolve,
  runReview,
  spawnExec,
  type Lane,
  type ReviewDeps,
  type RunDeclaredCheck,
  type SessionRun,
} from "../lib/cross-review";
import { createRoutingLedger, readCrossReviewRecords, type CrossReviewRecord } from "../lib/routing-ledger";
import { executeCrossReview, runDeclaredCheck } from "../cross-review";

const OPUS = "anthropic/claude-opus-5-5";
const ASTRA = "openai-codex/gpt-6-astra";
const signal = new AbortController().signal;
const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
}

interface Env {
  work: string; ledger: string; snapshots: string;
  /** Reviewer and pre-check model calls actually made. */
  calls: { family: Lane; prompt: string }[]; prechecks: string[];
  answer: (prompt: string) => string;
}

function repo(): Env {
  const dir = mkdtempSync(join(tmpdir(), "xr-round-trips-"));
  roots.push(dir);
  const work = join(dir, "work");
  mkdirSync(work);
  git(work, "init", "-q", "--initial-branch=main");
  git(work, "config", "user.name", "t");
  git(work, "config", "user.email", "t@example.invalid");
  writeFileSync(join(work, "base.txt"), "base\n");
  git(work, "add", "base.txt");
  git(work, "commit", "-q", "-m", "base");
  return { work: realpathSync(work), ledger: join(dir, "ledger.jsonl"), snapshots: join(dir, "snapshots"), calls: [], prechecks: [], answer: () => CLEAN };
}

let ids = 0;
function deps(env: Env, sessionId: string): ReviewDeps {
  const ledger = createRoutingLedger(env.ledger);
  return {
    cwd: env.work, sessionId, mainModel: OPUS, exec: spawnExec(), snapshotRoot: env.snapshots, reviewLedgerPath: env.ledger,
    readAll: () => readCrossReviewRecords(env.ledger), append: (record) => ledger.append(record),
    newId: () => `xr-rt-${++ids}`, now: () => new Date(Date.now() - 50),
    complete: async (family, prompt) => {
      env.calls.push({ family, prompt });
      return { model: family === "openai" ? ASTRA : OPUS, text: env.answer(prompt) };
    },
  };
}

function precheck(env: Env, files: string[], ok = true) {
  const ledger = createRoutingLedger(env.ledger);
  return runPrecheck(files, {
    cwd: env.work, sessionId: "main-session", exec: spawnExec(), snapshotRoot: env.snapshots, reviewLedgerPath: env.ledger,
    readAll: () => readCrossReviewRecords(env.ledger), append: (record) => ledger.append(record), newId: () => `pc-rt-${++ids}`,
  }, async (code) => {
    env.prechecks.push(code);
    return ok ? { ok: true, text: "구조 문제 없음", model: ASTRA } : { ok: false, why: "provider error" };
  });
}

const CLEAN = '{"findings":[],"summary":"s"}';
const BLOCKER = JSON.stringify({ findings: [{ severity: "blocker", basis: "safety", file: "a.ts", line: 2, claim: "wipe deletes any path",
  trigger: "a caller passes the home directory", why: "rmSync(p, { recursive: true }) has no guard", impact: "user files are deleted",
  proof: "cited-line", probe: { steps: "call wipe(home)", expectIfReal: "home is deleted" } }], summary: "s" });
const CONFIRMED = JSON.stringify({ findings: [], verdicts: [{ id: "R1-OAI-1", verdict: "confirmed", why: "still unguarded" }], summary: "s" });
/** 60 lines whose first two hit the deletion trigger marker. */
const body = (tag: string) => `import { rmSync } from "node:fs";\nexport const wipe = (p: string) => rmSync(p, { recursive: true });\n${Array.from({ length: 58 }, (_, i) => `export const v${i} = ${i}; // ${tag}`).join("\n")}\n`;
const PLAIN = `${Array.from({ length: 58 }, (_, i) => `export const p${i} = ${i};`).join("\n")}\n`;
const CHECK = "./acceptance-check";
let work = "";
const RUN = { tool: "bash" as const, command: CHECK, exitCode: 0, isError: false, output: "ok", startedAt: Date.UTC(2100, 0), endedAt: Date.UTC(2100, 0, 1, 0, 0, 1), get dirs() { return [work]; } };
const input = (over: Partial<Parameters<typeof runReview>[0]> = {}) => ({ files: ["a.ts"], acceptance: "Never delete user files.", authors: [OPUS], checks: [CHECK], sessionRuns: [RUN], highRisk: true, userMessages: USER, ...over });
/** A review that is not declared high-risk: it needs no structural pre-check. */
const low = (over: Partial<Parameters<typeof runReview>[0]> = {}) => input({ highRisk: false, ...over });
const reviews = (env: Env) => readCrossReviewRecords(env.ledger).filter((row): row is CrossReviewRecord => row.type === "cross-review");
const put = (env: Env, path: string, text: string) => { work = env.work; writeFileSync(join(env.work, path), text); };
const LONG = "Checked the guard and its test by hand; Main accepts this after the review budget.";
/** The user's approval of the one extension, said (by default) long after any cap of these fixtures. */
const GRANT_QUOTE = "one redesign review is approved";
const USER = [{ text: `ok, ${GRANT_QUOTE}, go ahead`, at: Date.UTC(2100, 0) }];

/** Pre-check, R1 (blocker) and R2 (owner confirms) in session s1, then a fresh R1 from s2: three code reviews. */
async function capped(env: Env) {
  put(env, "a.ts", body("v1"));
  put(env, "a.test.ts", "test(\"guard\", () => {});\n");
  await precheck(env, ["a.ts"]);
  const s1 = deps(env, "s1");
  env.answer = () => BLOCKER;
  const r1 = await runReview(input({ files: ["a.ts", "a.test.ts"] }), s1, signal);
  put(env, "a.ts", `${body("v1")}export const guarded = true;\n`);
  env.answer = () => CONFIRMED;
  const r2 = await runReview(input({ previousReviewId: r1.reviewId, files: [] }), s1, signal);
  env.answer = () => CLEAN;
  const r3 = await runReview(input(), deps(env, "s2"), signal);
  return { s1, r1, r2, r3 };
}

describe("M0 hard total", () => {
  test("(z) worst case on one work unit: 1 pre-check call and 4 review rounds, every later attempt refused without a model call", async () => {
    const env = repo();
    const { s1, r2, r3 } = await capped(env);
    put(env, "a.ts", `${body("v1")}export const guarded = true;\nexport const redesign = 1;\n`);
    const extension = await runReview(input({ supersedes: [{ reviewId: r2.reviewId, reason: "structural redesign of the guard" }],
      capExtension: { reason: "The user approved one redesign review of the guard.", userQuote: GRANT_QUOTE } }), s1, signal);
    expect(extension.passable).toBe(true);
    expect(env.calls).toHaveLength(4);
    expect(env.prechecks).toHaveLength(1);
    put(env, "a.ts", `${body("v1")}export const guarded = true;\nexport const redesign = 2;\n`);
    const s3 = deps(env, "s3"), s2 = deps(env, "s2");
    const cap = { reason: "The user approved one more redesign review.", userQuote: GRANT_QUOTE };
    const attempts: (() => Promise<unknown>)[] = [
      () => runReview(input({ previousReviewId: extension.reviewId, files: [] }), s1, signal),
      () => runReview(input({ previousReviewId: extension.reviewId, files: [], verifyFixes: true, resolutions: [{ id: "R0-OAI-1", status: "fixed", evidence: "guarded" }] }), s1, signal),
      () => runReview(input(), s3, signal),
      () => runReview(input({ supersedes: [{ reviewId: extension.reviewId, reason: "start over on the guard" }] }), s1, signal),
      () => runReview(input({ supersedes: [{ reviewId: extension.reviewId, reason: "start over on the guard" }], capExtension: cap }), s1, signal),
      () => precheck(env, ["a.ts"]),
      () => runReview(input(), s2, signal),
      () => runReview(input({ supersedes: [{ reviewId: r3.reviewId, reason: "start over on the guard" }], capExtension: cap }), s2, signal),
      () => runReview(input({ previousReviewId: r3.reviewId, files: [] }), s2, signal),
    ];
    for (const attempt of attempts) await expect(attempt()).rejects.toBeInstanceOf(CrossReviewRefusal);
    expect(env.calls).toHaveLength(4);
    expect(env.prechecks).toHaveLength(1);
    expect(reviews(env)).toHaveLength(4);
    // One pre-check: its started row and its result row.
    expect(readCrossReviewRecords(env.ledger).filter((row) => row.type === "cross-review-precheck").map((row) => row.status)).toEqual(["started", "ok"]);
  });
});

describe("M1 structural pre-check", () => {
  test("a large tracked file shows its middle edit and records partial input", async () => {
    const env = repo();
    const padding = "// unchanged 한글\n".repeat(14000);
    put(env, "a.ts", padding + "const middle = 1;\n" + padding);
    git(env.work, "add", "a.ts");
    git(env.work, "commit", "-qm", "large");
    put(env, "a.ts", padding + "const middle = 2;\n" + padding);
    const { record } = await precheck(env, ["a.ts"]);
    expect(env.prechecks[0]).toContain("+const middle = 2;");
    expect(Buffer.byteLength(env.prechecks[0]!)).toBeLessThan(160 * 1024);
    expect(record.omitted).toEqual(["a.ts (changed hunks with context)"]);
    const review = await runReview(input(), deps(env, "s1"), signal);
    expect(review.precheck?.omitted).toEqual(record.omitted);
  });

  test("locks exclude intersecting requests only and unwind a failed multi-file acquisition", async () => {
    const env = repo();
    for (const path of ["a.ts", "b.ts", "c.ts"]) put(env, path, PLAIN);
    const d = deps(env, "other");
    const result = await runPrecheck(["b.ts"], d, async () => {
      await expect(precheck(env, ["b.ts", "a.ts"])).rejects.toThrow("still running");
      await precheck(env, ["a.ts"]);
      const review = await runReview(input(), d, signal);
      expect(review.precheck?.failed).toBe(false);
      await expect(runReview(input({ files: ["b.ts"] }), d, signal)).rejects.toThrow("still running");
      return { ok: true, text: "ok", model: ASTRA };
    });
    expect(result.answer.ok).toBe(true);
    expect(env.calls).toHaveLength(1);
  });

  test("a delta cannot invent a request; bound requirements, regression and safety remain blocking", async () => {
    const env = repo();
    put(env, "a.ts", body("base"));
    const d = deps(env, "s1");
    env.answer = () => BLOCKER;
    const first = await runReview(low(), d, signal);
    put(env, "a.ts", body("base").replace("rmSync(p,", "rmSync(p.trim(),"));
    const finding = { severity: "major", file: "a.ts", line: 2, trigger: "empty path", impact: "wrong path", why: "trim()", claim: "unsafe target" };
    env.answer = () => JSON.stringify({ findings: [
      { ...finding, basis: "request", criterion: "Add an unrelated mode" },
      { ...finding, basis: "request", criterion: "Never delete user files." },
      { ...finding, basis: "regression" }, { ...finding, basis: "safety" },
    ], verdicts: [{ id: "R1-OAI-1", verdict: "withdrawn", why: "fixed" }] });
    const next = await runReview(low({ previousReviewId: first.reviewId, files: [] }), d, signal);
    expect(next.findings.map(f => f.notBlocking)).toEqual(["unbound-request", undefined, undefined, undefined]);
    expect(next.action).toBe("FIX");
  });

  test("(a) without a pre-check a high-risk review still calls the reviewer and blocks on a finding", async () => {
    const env = repo();
    env.answer = () => BLOCKER;
    put(env, "a.ts", body("v1"));
    const result = await runReview(input(), deps(env, "s1"), signal);
    expect(result).toMatchObject({ action: "FIX", highRisk: true });
    expect(result).not.toHaveProperty("precheck");
    expect(env.calls.map(call => call.family)).toEqual(["openai"]);
    expect(env.prechecks).toEqual([]);
    expect(reviews(env)[0]?.highRisk).toBe(true);
  });

  test("trigger markers alone need no pre-check", async () => {
    const env = repo();
    put(env, "a.ts", body("v1"));
    const marked = await runReview(low(), deps(env, "s2"), signal);
    expect(marked).toMatchObject({ passable: true, highRisk: false, triggers: ["deletion"] });
    expect(marked).not.toHaveProperty("precheck");
  });

  test("(b) with the pre-check the review runs and records it, also when the file changed since or the pre-check failed", async () => {
    const env = repo();
    put(env, "a.ts", body("v1"));
    const { record } = await precheck(env, ["a.ts"]);
    expect(env.prechecks[0]).toContain("구조 사전 점검");
    expect(env.prechecks[0]).toContain('<file path="a.ts">');
    const result = await runReview(input(), deps(env, "s1"), signal);
    expect(result.precheck).toEqual({ ids: [record.precheckId], contentChanged: false, failed: false });
    expect(reviews(env)[0]?.precheck).toEqual(result.precheck);

    const other = repo();
    put(other, "a.ts", body("v1"));
    const failed = await precheck(other, ["a.ts"], false);
    expect(failed.record).toMatchObject({ status: "failed", error: "provider error" });
    put(other, "a.ts", `${body("v1")}export const fixed = true;\n`);
    const after = await runReview(input(), deps(other, "s1"), signal);
    expect(after.precheck).toEqual({ ids: [failed.record.precheckId], contentChanged: true, failed: true });
    expect(after.nextStep).toContain("no structural opinion was given");
  });

  test("(c) a pre-check of other files does not count", async () => {
    const env = repo();
    put(env, "a.ts", body("v1"));
    put(env, "b.ts", PLAIN);
    await precheck(env, ["b.ts"]);
    const result = await runReview(input(), deps(env, "s1"), signal);
    expect(result).toMatchObject({ highRisk: true, passable: true });
    expect(result).not.toHaveProperty("precheck");
    expect(env.calls).toHaveLength(1);
  });

  test("(d) a review that is not high-risk needs no pre-check", async () => {
    const env = repo();
    put(env, "a.ts", PLAIN);
    const result = await runReview(low(), deps(env, "s1"), signal);
    expect(result.passable).toBe(true);
    expect(result).not.toHaveProperty("precheck");
  });
});

describe("M2 rewrite guard", () => {
  test("(e) a later round that changed more than half of a reviewed file is refused naming file and ratio and spends nothing; (f) a small fix passes", async () => {
    const env = repo();
    put(env, "a.ts", body("v1"));
    await precheck(env, ["a.ts"]);
    const d = deps(env, "s1");
    env.answer = () => BLOCKER;
    const first = await runReview(input(), d, signal);
    put(env, "a.ts", body("rewritten"));
    await expect(runReview(input({ previousReviewId: first.reviewId, files: [] }), d, signal))
      .rejects.toThrow(/Rewrite guard: a\.ts: 97% \(58 of the 60 lines reviewed in round 1\) changed or removed[\s\S]*minimal fix[\s\S]*mainAcceptance[\s\S]*capExtension[\s\S]*No round and no reviewer call was spent/);
    expect(env.calls).toHaveLength(1);
    expect(reviews(env)).toHaveLength(1);
    put(env, "a.ts", `${body("v1")}export const guarded = true;\n`);
    env.answer = () => CONFIRMED;
    expect(await runReview(input({ previousReviewId: first.reviewId, files: [] }), d, signal)).toMatchObject({ round: 2, passable: true });
  });

  test("(g) files under 40 lines and files new since the previous round are exempt", async () => {
    const env = repo();
    const short = (tag: string) => `import { rmSync } from "node:fs";\nexport const wipe = (p: string) => rmSync(p, { recursive: true }); // ${tag}\n`;
    put(env, "a.ts", short("v1"));
    await precheck(env, ["a.ts"]);
    const d = deps(env, "s1");
    env.answer = () => BLOCKER;
    const first = await runReview(input(), d, signal);
    put(env, "a.ts", short("v2"));
    put(env, "b.ts", PLAIN);
    env.answer = () => CONFIRMED;
    expect(await runReview(input({ previousReviewId: first.reviewId, files: ["b.ts"] }), d, signal)).toMatchObject({ round: 2, passable: true });
  });
});

describe("M3 accepted limits", () => {
  test("(h) limits reach the reviewer in their own section, the result and the ledger, and a later change is shown as changed", async () => {
    const env = repo();
    put(env, "a.ts", PLAIN);
    const d = deps(env, "s1");
    const limits = ["No compatibility with the unreleased v0 format.", "Windows paths are out of scope here."];
    env.answer = () => BLOCKER;
    const first = await runReview(low({ acceptedLimits: limits }), d, signal);
    expect(env.calls[0]!.prompt).toContain("ACCEPTED LIMITS: the author declared these limits of the change accepted. Do not raise them as findings.");
    expect(env.calls[0]!.prompt).toContain(`- ${limits[0]}`);
    expect(env.calls[0]!.prompt).toContain("Unreleased code has no backward-compatibility duty");
    expect(first.acceptedLimits).toEqual(limits);
    expect(reviews(env)[0]?.acceptedLimits).toEqual(limits);
    put(env, "a.ts", `${PLAIN}export const fixed = true;\n`);
    env.answer = () => CONFIRMED;
    const second = await runReview(low({ previousReviewId: first.reviewId, files: [], acceptedLimits: [limits[0]!] }), d, signal);
    expect(env.calls[1]!.prompt).toContain("ACCEPTED LIMITS (CHANGED since the previous round of this chain)");
    expect(second).toMatchObject({ acceptedLimits: [limits[0]], acceptedLimitsChanged: true });
  });

  test("(i) invalid limit lists are refused before any call", async () => {
    const env = repo();
    put(env, "a.ts", PLAIN);
    for (const acceptedLimits of [["too short"], Array.from({ length: 13 }, (_, i) => `limit number ${i} is accepted`), ["x".repeat(301)]]) {
      await expect(runReview(low({ acceptedLimits }), deps(env, "s1"), signal)).rejects.toThrow("acceptedLimits must be a list of at most 12 strings of 10-300 characters");
    }
    await expect(runReview(low({ acceptedLimits: ["x".repeat(301), "a limit that fits", "short"] }), deps(env, "s1"), signal)).rejects.toThrow("Out of range: entry 1 has 301, entry 3 has 5.");
    await expect(runReview(low({ acceptedLimits: ["short", "x".repeat(301), ...Array(11).fill("a limit that fits")] }), deps(env, "s1"), signal)).rejects.toThrow("Got 13. Out of range: entry 1 has 5, entry 2 has 301.");
    expect(env.calls).toHaveLength(0);
  });
});

describe("M4 one extension after the cap", () => {
  test("only the dispatching Main can extend a named direct Maker chain after approval", async () => {
    const env = repo();
    const { r2 } = await capped(env);
    const profile = join(env.work, "profile");
    const parentFile = join(profile, "parent.jsonl");
    const file = join(profile, "parent", "worker.jsonl");
    mkdirSync(join(profile, "parent"), { recursive: true });
    mkdirSync(scopeGrantDirectory(profile));
    const parent = deps(env, "parent");
    parent.isDirectMaker = child => isDirectMaker(profile, parentFile, parent.sessionId, child, env.work);
    const supersedes = [{ reviewId: r2.reviewId, reason: "review the final shared input" }];
    const request = input({ supersedes, capExtension: { reason: "The user approved one redesign review.", userQuote: GRANT_QUOTE } });
    const refused = () => expect(runReview(request, parent, signal)).rejects.toThrow("not an open chain");
    await refused();
    const grant = { parentSessionId: parent.sessionId, sessionId: "s1", cwd: env.work, file, id: "worker", owned: ["a.ts"] };
    const header = { type: "session", id: "s1", cwd: env.work, parentSession: parentFile, forkTrigger: "task" };
    writeFileSync(file, JSON.stringify(header) + "\n");
    for (const bad of [{ parentSessionId: "other" }, { sessionId: "s2" }, { cwd: profile }, { file: parentFile }]) {
      writeFileSync(grantPath(profile, "s1"), JSON.stringify({ ...grant, ...bad }));
      await refused();
    }
    writeFileSync(grantPath(profile, "s1"), JSON.stringify({
      ...grant, owned: [...grant.owned, ...Array.from({ length: 5000 }, (_, i) => `src/file-${i}.ts`)],
    }));
    writeFileSync(file, JSON.stringify(header).padEnd(65536, " ") + "junk\n");
    await refused();
    writeFileSync(file, JSON.stringify({ ...header, parentSession: "other" }) + "\n");
    await refused();
    writeFileSync(file, '{"type":"title"}\n' + JSON.stringify(header) + "\n");
    await expect(runReview(input({ supersedes }), parent, signal)).rejects.toThrow("not an open chain");
    await expect(runReview({ ...request, userMessages: [] }, parent, signal)).rejects.toThrow("no user-authored message");
    expect(env.calls).toHaveLength(3);
    const result = await runReview(request, parent, signal);
    expect(result.passable).toBe(true);
    expect(result.findings.map(row => row.id)).toContain("R0-OAI-1");
    expect(reviews(env).at(-1)).toMatchObject({ sessionId: "parent", supersedes: [{ reviewId: r2.reviewId }] });
    expect(env.calls).toHaveLength(4);
  });

  test("(j)-(o) capped unit: refusals before calls spend nothing, one extension runs and inherits, then the unit is capped for good", async () => {
    const env = repo();
    const { s1, r1, r2 } = await capped(env);
    put(env, "a.ts", `${body("v1")}export const guarded = true;\nexport const redesign = 1;\n`);
    const supersedes = [{ reviewId: r2.reviewId, reason: "structural redesign of the guard" }];
    // (j) superseding without capExtension is still the cap.
    await expect(runReview(input({ supersedes }), s1, signal)).rejects.toThrow(/HOLD: This work unit .* used all 3 code reviews\.[\s\S]*capExtension:\{reason, userQuote\}[\s\S]*mainAcceptance:true/);
    // (n) and (o): refusals that name why, before any call.
    await expect(runReview(input({ supersedes, capExtension: { reason: "too short", userQuote: GRANT_QUOTE } }), s1, signal)).rejects.toThrow("at least 20 characters");
    await expect(runReview(input({ capExtension: { reason: "The user approved one redesign review.", userQuote: GRANT_QUOTE } }), s1, signal)).rejects.toThrow("name the capped chain(s) in supersedes");
    await expect(runReview(input({ previousReviewId: r2.reviewId, files: [], capExtension: { reason: "The user approved one redesign review.", userQuote: GRANT_QUOTE } }), s1, signal))
      .rejects.toThrow("applies to a new review that supersedes");
    expect(env.calls).toHaveLength(3);
    // (k) the extension runs a full review, inherits the open finding, and the ledger shows the grant.
    env.answer = () => CLEAN;
    const extension = await runReview(input({ supersedes, capExtension: { reason: "  The user approved one redesign review.  ", userQuote: GRANT_QUOTE } }), s1, signal);
    expect(extension).toMatchObject({ passable: true, capExtension: { reason: "The user approved one redesign review.", userQuote: GRANT_QUOTE } });
    expect(extension.findings.map(({ id }) => id)).toContain("R0-OAI-1");
    expect(env.calls.at(-1)!.prompt).toContain('<new-file path="a.ts">');
    expect(reviews(env).at(-1)).toMatchObject({ capExtension: { reason: "The user approved one redesign review.", userQuote: GRANT_QUOTE }, supersedes: [{ reviewId: r2.reviewId }] });
    expect(env.calls).toHaveLength(4);
    // (l) a second extension and (m) any later round of the extension chain are refused.
    put(env, "a.ts", `${body("v1")}export const guarded = true;\nexport const redesign = 2;\n`);
    await expect(runReview(input({ supersedes: [{ reviewId: extension.reviewId, reason: "another redesign of it" }], capExtension: { reason: "The user approved another redesign.", userQuote: GRANT_QUOTE } }), s1, signal))
      .rejects.toThrow("already used its one extension review");
    await expect(runReview(input({ previousReviewId: extension.reviewId, files: [] }), s1, signal)).rejects.toThrow("used all 3 code reviews and its one extension review");
    await expect(runReview(input({ previousReviewId: extension.reviewId, files: [], verifyFixes: true, resolutions: [{ id: "R0-OAI-1", status: "fixed", evidence: "guarded" }] }), s1, signal))
      .rejects.toThrow("its one extension review");
    expect(env.calls).toHaveLength(4);
    expect(r1.round).toBe(1);
  });

  test("(n) capExtension on an uncapped unit, or when the call budget is the reason, is refused naming why", async () => {
    const env = repo();
    put(env, "a.ts", PLAIN);
    const d = deps(env, "s1");
    env.answer = () => BLOCKER;
    const first = await runReview(low(), d, signal);
    put(env, "a.ts", `${PLAIN}export const fixed = true;\n`);
    const supersedes = [{ reviewId: first.reviewId, reason: "structural redesign of it" }];
    const capExtension = { reason: "The user approved one redesign review.", userQuote: GRANT_QUOTE };
    await expect(runReview(low({ supersedes, capExtension }), d, signal)).rejects.toThrow("used 1 of 3 code reviews and is not capped");
    // Two more code reviews of the unit from other sessions, then a failed attempt that spent the call budget.
    env.answer = () => CLEAN;
    await runReview(low(), deps(env, "s2"), signal);
    await runReview(low(), deps(env, "s3"), signal);
    const row = reviews(env)[0]!;
    appendFileSync(env.ledger, `${JSON.stringify({ ...row, reviewId: "xr-budget", sessionId: "s9", ts: new Date().toISOString(), passable: false, findings: [],
      previousReviewId: undefined, attempt: { cwd: env.work, files: ["a.ts"], inputs: [], references: [] },
      parts: Array.from({ length: 48 }, (_, i) => ({ family: "openai", batch: i + 1, model: ASTRA, status: "error", reused: false })) })}\n`);
    await expect(runReview(low({ supersedes, capExtension }), d, signal)).rejects.toThrow(/capExtension refused: .*reviewer calls[\s\S]*budgets stay hard/);
    expect(env.calls).toHaveLength(3);
  });
});

describe("M5 Main acceptance", () => {
  test("(p) HOLD without mainAcceptance; (q) Main acceptance closes the confirmed finding without a model call; (s) a later edit needs review again", async () => {
    const env = repo();
    const { r2 } = await capped(env);
    put(env, "a.ts", `${body("v1")}export const guarded = true;\nexport const reallyGuarded = true;\n`);
    put(env, "a.test.ts", "test(\"guard\", () => { /* stronger */ });\n");
    const resolveDeps = { exec: spawnExec(), readAll: () => readCrossReviewRecords(env.ledger), append: createRoutingLedger(env.ledger).append };
    const acks = [{ path: "a.ts", evidence: "ran ./acceptance-check on this content" }, { path: "a.test.ts", evidence: "ran ./acceptance-check on this content" }];
    const resolutions = [{ id: "R1-OAI-1", status: "fixed", evidence: LONG }];
    const held = await runResolve({ reviewId: r2.reviewId, resolutions, unreviewedAcknowledgements: acks, sessionRuns: [RUN] }, resolveDeps);
    expect(held).toMatchObject({ action: "HOLD", pass: false });
    expect(held.rejected[0]?.reason).toContain("Otherwise Main takes over: cross_review resolve with mainAcceptance:true");
    const calls = env.calls.length;
    const accepted = await runResolve({ reviewId: r2.reviewId, resolutions, unreviewedAcknowledgements: acks, sessionRuns: [RUN], mainAcceptance: true }, resolveDeps);
    expect(accepted).toMatchObject({ action: "PASS", pass: true, open: [], mainAcceptance: { closed: [{ id: "R1-OAI-1", status: "fixed" }] } });
    expect(accepted.mainAcceptance!.note).toContain("list every finding closed this way");
    expect(accepted.acknowledgedUnreviewed?.map(({ path }) => path).sort()).toEqual(["a.test.ts", "a.ts"]);
    expect(env.calls).toHaveLength(calls);
    expect(readCrossReviewRecords(env.ledger).at(-1)).toMatchObject({ type: "cross-review-resolve", pass: true, acceptedBy: "main", mainClosed: ["R1-OAI-1"] });
    expect((await runGate({ cwd: env.work, files: ["a.ts"], ledgerPath: env.ledger })).decision?.uncovered).toEqual([]);
    put(env, "a.ts", `${body("v1")}export const guarded = true;\nexport const reallyGuarded = false;\n`);
    await expect(runGate({ cwd: env.work, files: ["a.ts"], ledgerPath: env.ledger })).rejects.toThrow("a passed review exists for an older version of this file");
  });

  test("(r) refused while a round remains, without or with a short resolution, without the check after the last edit, and from a non-Main agent", async () => {
    const early = repo();
    put(early, "a.ts", PLAIN);
    early.answer = () => BLOCKER;
    const open = await runReview(low(), deps(early, "s1"), signal);
    const earlyDeps = { exec: spawnExec(), readAll: () => readCrossReviewRecords(early.ledger), append: createRoutingLedger(early.ledger).append };
    await expect(runResolve({ reviewId: open.reviewId, resolutions: [{ id: "R1-OAI-1", status: "fixed", evidence: LONG }], sessionRuns: [RUN], mainAcceptance: true }, earlyDeps))
      .rejects.toThrow("A review round is still available");

    const env = repo();
    const { r2 } = await capped(env);
    put(env, "a.ts", `${body("v1")}export const guarded = true;\nexport const reallyGuarded = true;\n`);
    const resolveDeps = { exec: spawnExec(), readAll: () => readCrossReviewRecords(env.ledger), append: createRoutingLedger(env.ledger).append };
    const acks = [{ path: "a.ts", evidence: "ran ./acceptance-check on this content" }];
    const rows = readCrossReviewRecords(env.ledger).length;
    await expect(runResolve({ reviewId: r2.reviewId, resolutions: [], unreviewedAcknowledgements: acks, sessionRuns: [RUN], mainAcceptance: true }, resolveDeps))
      .rejects.toThrow("Open blocking finding(s) without a resolution: R1-OAI-1");
    await expect(runResolve({ reviewId: r2.reviewId, resolutions: [{ id: "R1-OAI-1", status: "fixed", evidence: "fixed it" }], unreviewedAcknowledgements: acks, sessionRuns: [RUN], mainAcceptance: true }, resolveDeps))
      .rejects.toThrow("shorter than 40 characters");
    await expect(runResolve({ reviewId: r2.reviewId, resolutions: [{ id: "R1-OAI-1", status: "fixed", evidence: LONG }], unreviewedAcknowledgements: acks, sessionRuns: [], mainAcceptance: true }, resolveDeps))
      .rejects.toThrow("No passing run of a declared check");
    expect(readCrossReviewRecords(env.ledger)).toHaveLength(rows);
    const sub = { cwd: env.work, agent: { kind: "sub" } } as never;
    await expect(executeCrossReview({ action: "resolve", reviewId: r2.reviewId, resolutions: [{ id: "R1-OAI-1", status: "fixed", evidence: LONG }], mainAcceptance: true }, sub, signal))
      .rejects.toThrow("cross_review resolve is Main-only");
  });
});

describe("round 1 findings of xr-20261209124348-63d257", () => {
  const redesign = (env: Env) => put(env, "a.ts", `${body("v1")}export const guarded = true;\nexport const redesign = 1;\n`);
  const grant = { reason: "The user approved one redesign review.", userQuote: GRANT_QUOTE };
  const resolveDeps = (env: Env) => ({ exec: spawnExec(), readAll: () => readCrossReviewRecords(env.ledger), append: createRoutingLedger(env.ledger).append });

  test("R1-ANT-1/R1-OAI-1: a sub agent cannot pass capExtension, nothing recorded", async () => {
    const env = repo();
    const { r2 } = await capped(env);
    redesign(env);
    const rows = readCrossReviewRecords(env.ledger).length;
    const sub = { cwd: env.work, agent: { kind: "sub" } } as never;
    await expect(executeCrossReview({ action: "review", files: ["a.ts"], acceptance: "Never delete user files.", authors: [OPUS], checks: [CHECK], highRisk: true,
      supersedes: [{ reviewId: r2.reviewId, reason: "structural redesign of the guard" }], capExtension: grant } as never, sub, signal)).rejects.toThrow("only Main may pass it");
    expect(readCrossReviewRecords(env.ledger)).toHaveLength(rows);
    expect(env.calls).toHaveLength(3);
  });

  test("R1-OAI-2: a failed extension that called a reviewer is spent, its retry is refused, and Main acceptance is available", async () => {
    const env = repo();
    const { s1, r2 } = await capped(env);
    redesign(env);
    env.answer = () => "not json at all";
    const failed = await runReview(input({ supersedes: [{ reviewId: r2.reviewId, reason: "structural redesign of the guard" }], capExtension: grant }), s1, signal);
    expect(failed.passable).toBe(false);
    const calls = env.calls.length;
    expect(calls).toBeGreaterThan(3);
    env.answer = () => CLEAN;
    await expect(runReview(input({ previousReviewId: failed.reviewId, files: [] }), s1, signal)).rejects.toThrow("already used its one extension review");
    expect(env.calls).toHaveLength(calls);
    const accepted = await runResolve({ reviewId: r2.reviewId, resolutions: [{ id: "R1-OAI-1", status: "fixed", evidence: LONG }],
      unreviewedAcknowledgements: [{ path: "a.ts", evidence: "ran ./acceptance-check on this content" }], sessionRuns: [RUN], mainAcceptance: true }, resolveDeps(env));
    expect(accepted).toMatchObject({ action: "PASS", pass: true });
  });

  test("R1-OAI-3: Main acceptance needs an acknowledgement for a changed reviewed test file too", async () => {
    const env = repo();
    const { r2 } = await capped(env);
    put(env, "a.test.ts", "test(\"guard\", () => { /* stronger */ });\n");
    redesign(env);
    const resolutions = [{ id: "R1-OAI-1", status: "fixed", evidence: LONG }];
    const code = { path: "a.ts", evidence: "ran ./acceptance-check on this content" };
    const rows = readCrossReviewRecords(env.ledger).length;
    await expect(runResolve({ reviewId: r2.reviewId, resolutions, unreviewedAcknowledgements: [code], sessionRuns: [RUN], mainAcceptance: true }, resolveDeps(env)))
      .rejects.toThrow("Changed test file(s) without an accepted unreviewedAcknowledgement: a.test.ts");
    expect(readCrossReviewRecords(env.ledger)).toHaveLength(rows);
    const both = [code, { path: "a.test.ts", evidence: "ran ./acceptance-check on this content" }];
    expect(await runResolve({ reviewId: r2.reviewId, resolutions, unreviewedAcknowledgements: both, sessionRuns: [RUN], mainAcceptance: true }, resolveDeps(env)))
      .toMatchObject({ action: "PASS", pass: true });
  });

  test("R1-OAI-4/R2-OAI-1: a review relies on one pre-check row covering all its code files; two rows or a partial one are refused", async () => {
    const env = repo();
    put(env, "a.ts", body("v1"));
    put(env, "b.ts", PLAIN);
    const a = await precheck(env, ["a.ts"]);
    const b = await precheck(env, ["b.ts"]);
    await expect(runReview(input({ files: ["a.ts", "b.ts"] }), deps(env, "s1"), signal))
      .rejects.toThrow(new RegExp(`Round 0 covers one review: .*${a.record.precheckId} \\(a.ts\\); ${b.record.precheckId} \\(b.ts\\)[\\s\\S]*separate reviews[\\s\\S]*Nothing was spent`));
    expect(env.calls).toHaveLength(0);

    const one = repo();
    put(one, "a.ts", body("v1"));
    put(one, "b.ts", PLAIN);
    const only = await precheck(one, ["a.ts"]);
    await expect(runReview(input({ files: ["a.ts", "b.ts"] }), deps(one, "s1"), signal))
      .rejects.toThrow(new RegExp(`Round 0 covers one review: structural pre-check ${only.record.precheckId} did not cover b.ts\\. Review exactly the pre-checked files \\(a.ts\\); pre-check and review the other files as a separate review\\. Nothing was spent`));
    expect(one.calls).toHaveLength(0);
    expect(reviews(one)).toEqual([]);
    const result = await runReview(input(), deps(one, "s1"), signal);
    expect(result.precheck).toEqual({ ids: [only.record.precheckId], contentChanged: false, failed: false });
  });

  test("R1-OAI-5: the pre-check is recorded as started before the call; a lost result still spends it, a failed first append calls nothing", async () => {
    const env = repo();
    put(env, "a.ts", body("v1"));
    const ledger = createRoutingLedger(env.ledger);
    let appends = 0;
    let asked = 0;
    const pdeps = (append: (record: never) => boolean) => ({ cwd: env.work, sessionId: "main-session", exec: spawnExec(), snapshotRoot: env.snapshots,
      reviewLedgerPath: env.ledger, readAll: () => readCrossReviewRecords(env.ledger), append, newId: () => `pc-rt-${++ids}` });
    let concurrent: unknown;
    const ask = async () => {
      asked++;
      concurrent = await runReview(input(), deps(env, "s1"), signal).catch(error => error);
      return { ok: true as const, text: "구조 문제 없음", model: ASTRA };
    };
    await expect(runPrecheck(["a.ts"], pdeps((record) => ++appends === 1 && ledger.append(record)), ask)).rejects.toThrow("could not be recorded");
    expect(concurrent).toBeInstanceOf(Error);
    expect(String(concurrent)).toContain("pre-check of a.ts is still running");
    expect(env.calls).toEqual([]);
    expect(asked).toBe(1);
    expect(readCrossReviewRecords(env.ledger)).toMatchObject([{ type: "cross-review-precheck", status: "started" }]);
    await expect(runPrecheck(["a.ts"], pdeps((record) => ledger.append(record)), ask)).rejects.toThrow("Round 0 was already used");
    expect(asked).toBe(1);
    const result = await runReview(input(), deps(env, "s1"), signal);
    expect(result.precheck).toMatchObject({ failed: true });

    const fresh = repo();
    put(fresh, "a.ts", body("v1"));
    const freshDeps = { ...pdeps(() => false), cwd: fresh.work, readAll: () => readCrossReviewRecords(fresh.ledger) };
    await expect(runPrecheck(["a.ts"], freshDeps, ask)).rejects.toThrow("so it was not run");
    expect(asked).toBe(1);
  });

  test.each(["rewrite", "symlink"])("a concurrent %s before the pinned read does not spend round zero", async mode => {
    const env = repo();
    put(env, "a.ts", PLAIN);
    const d = deps(env, "main");
    const exec = d.exec;
    let changed = false;
    d.exec = async (command, args, opts) => {
      const result = await exec(command, args, opts);
      if (!changed && args.includes("hash-object")) {
        changed = true;
        if (mode === "symlink") {
          rmSync(join(env.work, "a.ts"));
          symlinkSync("other.ts", join(env.work, "a.ts"));
        } else put(env, "a.ts", body("replacement"));
      }
      return result;
    };
    await expect(runPrecheck(["a.ts"], d, async () => ({ ok: true, text: "ok", model: ASTRA }))).rejects.toThrow("Nothing was spent");
    expect(d.readAll()).toEqual([]);
    if (mode === "symlink") {
      rmSync(join(env.work, "a.ts"));
      put(env, "a.ts", PLAIN);
    }
    expect((await precheck(env, ["a.ts"])).record.status).toBe("ok");
  });

  test("R1-OAI-6: a symlink to a file outside the repository is not read; it is reported omitted", async () => {
    const env = repo();
    const outside = join(env.work, "..", "outside.ts");
    writeFileSync(outside, "export const leaked = \"OUTSIDE-MARKER-7f3a\";\n");
    work = env.work;
    symlinkSync(outside, join(env.work, "a.ts"));
    const { omitted, record } = await precheck(env, ["a.ts"]);
    expect(record.status).toBe("failed");
    expect(env.prechecks).toEqual([]);
    expect(omitted).toEqual([expect.stringMatching(/^a\.ts \(/)]);
  });

  test("R1-OAI-7: a probe round shows the accepted limits too", async () => {
    const env = repo();
    put(env, "a.ts", PLAIN);
    const d = deps(env, "s1");
    const limits = ["No compatibility with the unreleased v0 format."];
    env.answer = () => BLOCKER;
    const first = await runReview(low({ acceptedLimits: limits }), d, signal);
    env.answer = () => JSON.stringify({ findings: [], verdicts: [{ id: "R1-OAI-1", verdict: "confirmed", why: "the probe shows it" }], summary: "s" });
    await runReview(low({ previousReviewId: first.reviewId, files: [], probeResults: [{ findingId: "R1-OAI-1", command: "node probe.js", exitCode: 0, output: "home deleted" }] }), d, signal);
    expect(env.calls.at(-1)!.prompt).toContain("Judge the author's experiments");
    expect(env.calls.at(-1)!.prompt).toContain(`- ${limits[0]}`);
  });
});

describe("round 2 finding R1-OAI-1: the extension grant quotes the user after the cap", () => {
  const supersedes = (id: string) => [{ reviewId: id, reason: "structural redesign of the guard" }];
  const grant = (userQuote = GRANT_QUOTE) => ({ reason: "The user approved one redesign review.", userQuote });

  test("a quote from a user message said after the cap runs and is recorded without the whole message", async () => {
    const env = repo();
    const { s1, r2 } = await capped(env);
    put(env, "a.ts", `${body("v1")}export const guarded = true;\nexport const redesign = 1;\n`);
    const at = Date.now() + 1000;
    const result = await runReview(input({ supersedes: supersedes(r2.reviewId), capExtension: grant(), userMessages: [{ text: `private detail; ${GRANT_QUOTE}`, at }] }), s1, signal);
    expect(result).toMatchObject({ passable: true, capExtension: { userQuote: GRANT_QUOTE, userQuoteAt: new Date(at).toISOString() } });
    expect(reviews(env).at(-1)!.capExtension).toEqual({ reason: "The user approved one redesign review.", userQuote: GRANT_QUOTE, userQuoteAt: new Date(at).toISOString() });
    expect(JSON.stringify(reviews(env).at(-1))).not.toContain("private detail");
  });

  test("absent quote, quote only in assistant/tool/agent text, user quote older than the cap and a short quote are each refused, nothing spent", async () => {
    const env = repo();
    const { s1, r2 } = await capped(env);
    put(env, "a.ts", `${body("v1")}export const guarded = true;\nexport const redesign = 1;\n`);
    const rows = readCrossReviewRecords(env.ledger).length;
    const now = Date.now() + 1000;
    const base = { supersedes: supersedes(r2.reviewId), capExtension: grant() };
    await expect(runReview(input({ ...base, userMessages: [{ text: "please continue with the fix", at: now }] }), s1, signal))
      .rejects.toThrow("the quote was not found verbatim in any user-authored message");
    await expect(runReview(input({ ...base, userMessages: [] }), s1, signal)).rejects.toThrow("no user-authored message of this session is available");
    await expect(runReview(input({ ...base, userMessages: [{ text: GRANT_QUOTE, at: Date.now() - 3_600_000 }] }), s1, signal))
      .rejects.toThrow("is older than the cap");
    await expect(runReview(input({ ...base, capExtension: grant("ok yes"), userMessages: [{ text: "ok yes", at: now }] }), s1, signal))
      .rejects.toThrow("userQuote must quote at least 8 characters");
    // Through the tool: assistant, tool result and agent-attributed user text carry the quote; only the real user message does not.
    const message = (message: Record<string, unknown>) => ({ type: "message", message: { timestamp: now, ...message } });
    const branch = [
      message({ role: "user", content: "please continue with the fix" }),
      message({ role: "assistant", content: [{ type: "text", text: `The user said: ${GRANT_QUOTE}` }] }),
      message({ role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: GRANT_QUOTE }] }),
      message({ role: "user", attribution: "agent", content: GRANT_QUOTE }),
      message({ role: "user", synthetic: true, content: GRANT_QUOTE }),
    ];
    const ctx = { cwd: env.work, sessionManager: { getBranch: () => branch } } as never;
    await expect(executeCrossReview({ action: "review", files: ["a.ts"], acceptance: "Never delete user files.", authors: [OPUS], checks: [CHECK], highRisk: true,
      supersedes: supersedes(r2.reviewId), capExtension: grant() }, ctx, signal, () => s1)).rejects.toThrow("the quote was not found verbatim in any user-authored message");
    expect(readCrossReviewRecords(env.ledger)).toHaveLength(rows);
    expect(env.calls).toHaveLength(3);
  });
});

describe("Bash and review started by the same Maker message", () => {
  test.each(["passed", "failed", "edited", "branched"])("Main sees only a completed, matching check: %s", async (state) => {
    const env = repo();
    put(env, "a.ts", PLAIN);
    const now = Date.UTC(2090, 0);
    const branch = [
      { id: "dirs", type: "custom", customType: "cross-review-run-dirs", data: { toolCallId: "t", dirs: [env.work] } },
      { id: "calls", type: "message", timestamp: new Date(now).toISOString(), message: { role: "assistant", content: [
        { type: "toolCall", name: "bash", id: "t", arguments: { command: CHECK } },
        { type: "toolCall", name: "cross_review", id: "r", arguments: {} },
      ] } },
    ];
    const entries: { id: string }[] = [...branch];
    const ctx = { cwd: env.work, agent: { kind: "sub" }, model: { provider: "anthropic", id: "claude-opus-5-5" },
      sessionManager: { getSessionId: () => "worker", getBranch: () => entries.slice(), getLeafId: () => entries.at(-1)?.id } } as never;
    env.answer = () => {
      if (state === "edited") put(env, "a.ts", PLAIN + "export const later = true;\\n");
      if (state === "branched") entries[1] = { id: "other" };
      const result = { id: "done", type: "message", message: { role: "toolResult", toolCallId: "t", toolName: "bash",
        timestamp: now + 1, content: [], isError: state === "failed", details: { exitCode: state === "failed" ? 1 : 0 } } };
      entries.push(result);
      return CLEAN;
    };
    const result = await executeCrossReview({ action: "review", files: ["a.ts"], authors: [OPUS], checks: [CHECK],
      acceptance: "Preserve the existing exports." }, ctx, signal, () => deps(env, "worker"));
    const parent = await runResolve({ reviewId: result.reviewId, resolutions: [] }, deps(env, "parent"));
    expect(parent.pass).toBe(state === "passed");
    expect(env.calls).toHaveLength(1);
  });
});

describe("a fix that only waits for its check", () => {
  const TEST = "bash check.sh";
  /** The session's own Bash call: the check really runs, but its exit code is hidden behind a pipe, so it never counts. */
  const piped = async (env: Env): Promise<SessionRun> => (await runDeclaredCheck({ command: `${TEST} | tail -5`, cwd: env.work }, signal))!;
  /** R1 raises a blocker, the author fixes it, R2 reads the fix without a new finding. Nothing but a counted run is missing. */
  async function fixed(env: Env, script: string, extra: object[] = []) {
    put(env, "check.sh", script);
    put(env, "a.ts", body("v1"));
    const calls: string[] = [];
    const runCheck: RunDeclaredCheck = (declared) => { calls.push(declared.command); return runDeclaredCheck(declared, signal); };
    const s1 = { ...deps(env, "s1"), runCheck };
    env.answer = () => JSON.stringify({ findings: [...JSON.parse(BLOCKER).findings, ...extra], summary: "s" });
    const r1 = await runReview(low({ checks: [TEST], sessionRuns: [] }), s1, signal);
    put(env, "a.ts", `${body("v1")}export const guarded = true;\n`);
    env.answer = () => CLEAN;
    const r2 = await runReview(low({ previousReviewId: r1.reviewId, files: [], checks: undefined, sessionRuns: [] }), s1, signal);
    const resolutions = [{ id: r1.findings[0]!.id, status: "fixed", evidence: "wipe is guarded in a.ts" }];
    return { s1, r2, calls, resolutions, resolve: async (...runs: SessionRun[]) => runResolve({ reviewId: r2.reviewId, resolutions, sessionRuns: runs }, s1) };
  }

  test("one resolve runs the check and closes the fix with the record a second call would have left", async () => {
    const env = repo();
    const { s1, r2, calls, resolutions, resolve } = await fixed(env, "test -f a.ts\n");
    const run = await piped(env);
    // Without a runner the same call is refused only for the check, as the author would have to run it and call again.
    const refused = await runResolve({ reviewId: r2.reviewId, resolutions, sessionRuns: [run] }, { ...s1, runCheck: undefined, append: () => true });
    expect(refused).toMatchObject({ action: "RESOLVE", pass: false, open: [resolutions[0]!.id], rejected: [{ reason: expect.stringContaining("no declared check passed") }] });
    expect(await resolve(run)).toMatchObject({ pass: true, open: [], rejected: [], acceptanceRun: { command: TEST } });
    expect(calls).toEqual([TEST]);
    expect(readCrossReviewRecords(env.ledger).findLast((row) => row.type === "cross-review-resolve")).toMatchObject({ pass: true, resolutions, checkOutcomes: [{ command: TEST, passed: true }] });
  });

  test("a failing check keeps the finding open, shows its output, and passes only after a new edit", async () => {
    const env = repo();
    const { calls, resolutions, resolve } = await fixed(env, "test -f ready || { echo not ready; exit 3; }\n");
    const run = await piped(env);
    expect(await resolve(run)).toMatchObject({ pass: false, open: [resolutions[0]!.id], acceptanceMissing: expect.stringMatching(/run here now and exited 3[\s\S]*not ready/) });
    put(env, "ready", "");
    expect(await resolve(run)).toMatchObject({ pass: true, open: [] });
    expect(calls).toEqual([TEST, TEST]);
  });

  test("a check that changes the reviewed file proves nothing", async () => {
    const env = repo();
    const { calls, resolutions, s1, r2 } = await fixed(env, "test -f armed && echo '// late' >> a.ts; true\n");
    const run = await piped(env);
    put(env, "armed", "");
    let receipt: SessionRun | undefined;
    const result = await runResolve({ reviewId: r2.reviewId, resolutions, sessionRuns: [run] }, {
      ...s1,
      runCheck: async (check) => {
        const actual = (await s1.runCheck!(check))!;
        // Model a filesystem where a write by the check precedes the recorded start tick.
        receipt = { ...actual, startedAt: RUN.startedAt, endedAt: RUN.endedAt };
        return receipt;
      },
    });
    expect(result).toMatchObject({ pass: false, open: [resolutions[0]!.id], unreviewedBlocking: ["a.ts"] });
    const replay = await runResolve({ reviewId: r2.reviewId, resolutions, sessionRuns: [receipt!] }, { ...s1, runCheck: undefined });
    expect(replay.acceptanceRun).toBeUndefined();
    expect(replay.open).toEqual([resolutions[0]!.id]);
    expect(calls).toEqual([TEST]);
  });

  test("the check is not spent while another finding needs a decision or the session never ran it", async () => {
    const env = repo();
    const second = { ...JSON.parse(BLOCKER).findings[0], line: 3, claim: "v0 is wrong", trigger: "v0 is read" };
    const { calls, resolve } = await fixed(env, "test -f a.ts\n", [second]);
    expect(await resolve(await piped(env))).toMatchObject({ pass: false, open: ["R1-OAI-1", "R1-OAI-2"] });
    const other = repo();
    const unran = await fixed(other, "test -f a.ts\n");
    expect(await unran.resolve()).toMatchObject({ pass: false, open: ["R1-OAI-1"] });
    expect([...calls, ...unran.calls]).toEqual([]);
  });

  test("a fixes-only answer without evidence gets its later run in the same call, and a failing one stays open", async () => {
    for (const passes of [true, false]) {
      const env = repo();
      put(env, "check.sh", passes ? "true\n" : "test ! -f broken\n");
      put(env, "a.ts", body("v1"));
      const calls: string[] = [];
      const s1: ReviewDeps = { ...deps(env, "s1"), now: () => new Date(), runCheck: (declared) => { calls.push(declared.command); return runDeclaredCheck(declared, signal); } };
      env.answer = () => BLOCKER;
      const r1 = await runReview(low({ checks: [TEST], sessionRuns: [] }), s1, signal);
      put(env, "a.ts", `${body("v1")}export const guarded = 1;\n`);
      env.answer = () => JSON.stringify({ findings: [], verdicts: [{ id: "R1-OAI-1", verdict: "unresolved", why: "not shown" }], summary: "s" });
      const r2 = await runReview(low({ previousReviewId: r1.reviewId, files: [], checks: undefined, sessionRuns: [] }), s1, signal);
      put(env, "a.ts", `${body("v1")}export const guarded = 2;\n`);
      // This scenario needs an already counted run, not an ambiguous run in the edit's millisecond.
      await Bun.sleep(5);
      const earlier = (await runDeclaredCheck({ command: TEST, cwd: env.work }, signal))!;
      const resolutions = [{ id: "R1-OAI-1", status: "fixed", evidence: "wipe is guarded in a.ts" }];
      const r3 = await runReview(low({ previousReviewId: r2.reviewId, files: [], checks: undefined, sessionRuns: [earlier], verifyFixes: true, resolutions }), s1, signal);
      expect(calls).toEqual([]);
      if (!passes) put(env, "broken", "");
      const result = await runResolve({ reviewId: r3.reviewId, resolutions, sessionRuns: [earlier] }, s1);
      expect(calls).toEqual([TEST]);
      expect(result).toMatchObject(passes ? { pass: true, open: [] }
        : { pass: false, open: ["R1-OAI-1"], rejected: [{ reason: expect.stringMatching(/unresolved \(insufficient evidence\)[\s\S]*exited 1/) }] });
    }
  });
});
