import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull, homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { commandDirs, coveredBlobs, runGate, runResolve, runReview, spawnExec, type ResolveInput, type ReviewInput, type RunDeclaredCheck, type SessionRun } from "../lib/cross-review";
import { collectSessionRuns, OWN_CHECK_ENTRY, runDeclaredCheck } from "../cross-review";
import { createRoutingLedger, readCrossReviewRecords } from "../lib/routing-ledger";

const roots: string[] = [];
const gitEnv = new Map<string, string>();
beforeEach(() => {
  for (const [key, value] of Object.entries(process.env)) if (/^GIT_/i.test(key) && value !== undefined) {
    gitEnv.set(key, value);
    delete process.env[key];
  }
  process.env.GIT_CONFIG_GLOBAL = devNull;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});
afterEach(() => {
  delete process.env.GIT_CONFIG_GLOBAL;
  delete process.env.GIT_CONFIG_NOSYSTEM;
  for (const [key, value] of gitEnv) process.env[key] = value;
  gitEnv.clear();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const signal = new AbortController().signal;
const check = "test -f a.ts";
const fixturePath = "tests/fixture.txt";
const fixtureCheck = `test -s ${fixturePath}`;
const finding = (file: string | undefined, severity: "minor" | "major" | "blocker", kind = "defect") => ({ file, severity, kind, line: 1, claim: `${severity} ${kind} finding`, why: "Review fixture" });

function fixture(prefix = "cross-review-411-") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(dir);
  const cwd = join(dir, "repo");
  mkdirSync(cwd);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd, env: process.env, stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  git("init", "-q", "--template=");
  const hooks = join(dir, "no-hooks");
  mkdirSync(hooks);
  git("config", "--local", "core.hooksPath", hooks);
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
  const put = (path: string, text: string | Buffer) => {
    Bun.sleepSync(3); // Put this edit strictly after the previous recorded process boundary.
    const abs = join(cwd, path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  };
  put("a.ts", "export const a = 1;\n");
  put("b.ts", "export const b = 1;\n");
  put("a.test.ts", "expect(1).toBe(1);\n");
  put("notes.md", "# Notes\n");
  put(fixturePath, "before\n");
  const ledger = join(dir, "ledger.jsonl");
  const deps = { exec: spawnExec(), readAll: () => readCrossReviewRecords(ledger), append: createRoutingLedger(ledger).append };
  const run = (command = check, executionDir = cwd, expectedCode = 0): SessionRun => {
    Bun.sleepSync(3);
    const startedAt = Date.now();
    const { BASH_ENV: _startupFile, CDPATH: _cdSearchPath, ...env } = process.env;
    const result = Bun.spawnSync(["bash", "-c", command], { cwd: executionDir, env });
    expect(result.exitCode).toBe(expectedCode);
    return { tool: "bash", command, exitCode: expectedCode, isError: expectedCode !== 0, output: "", startedAt, endedAt: Date.now(), dirs: commandDirs(command, executionDir) };
  };
  const review = (input: Partial<ReviewInput> = {}, findings: ReturnType<typeof finding>[] = [], reviewCwd = cwd, sessionId = "maker") => runReview({
    files: ["a.ts"], acceptance: "Exercise the fixture", authors: ["anthropic/claude-opus-5-5"], checks: [check], ...input,
  }, { ...deps, cwd: reviewCwd, sessionId, snapshotRoot: join(dir, "snapshots"), complete: async () => ({ model: "openai-codex/reviewer-fixture", text: JSON.stringify({ findings }) }) }, signal);
  const resolve = (reviewId: string, input: Partial<ResolveInput> = {}) => runResolve({ reviewId, resolutions: [], ...input }, deps);
  const gate = (...files: string[]) => runGate({ cwd, files, highRisk: files, ledgerPath: ledger });
  return { ...deps, cwd, put, git, run, review, resolve, gate, ledger };
}

test("1: only blocking findings prevent a test-only chain from passing", async () => {
  const r = fixture();
  const path = "a.test.ts";
  const review = await r.review({ files: [path] }, [finding(path, "minor")]);
  const ids = review.findings.map(({ id }) => id);
  expect(ids).toHaveLength(1);
  const result = await r.resolve(review.reviewId);
  expect({ pass: result.pass, open: result.open, advisoryOpen: result.advisoryOpen }).toEqual({ pass: true, open: [], advisoryOpen: ids });
});

test("1: major test style and evidence findings are advisory", async () => {
  const r = fixture();
  const path = "a.test.ts";
  const review = await r.review({ files: [path] }, [finding(path, "major", "style"), finding(path, "major", "evidence")]);
  const ids = review.findings.map(({ id }) => id);
  expect(ids).toHaveLength(2);
  expect(await r.resolve(review.reviewId)).toMatchObject({ pass: true, open: [], advisoryOpen: ids });
});

test.each(["blocker", "major"] as const)("1: a %s test defect still blocks and admits the delta", async (severity) => {
  const r = fixture();
  const path = "a.test.ts";
  const review = await r.review({ files: [path] }, [finding(path, severity)]);
  expect(await r.resolve(review.reviewId)).toMatchObject({ pass: false, open: [review.findings[0]!.id] });
  r.put(path, "expect(2).toBe(2);\n");
  expect(await r.review({ files: [], checks: [], previousReviewId: review.reviewId })).toMatchObject({ round: 2, passable: true });
});

test.each(["test", "document", "mixed"])("1: %s blocking boundaries (a new pathless minor is advisory where findings are classified)", async (kind) => {
  const r = fixture();
  const path = kind === "document" ? "notes.md" : "a.test.ts";
  const files = kind === "mixed" ? ["a.ts", path] : [path];
  const review = await r.review({ files }, [finding(kind === "test" ? undefined : path, "minor")]);
  const result = await r.resolve(review.reviewId, { sessionRuns: [r.run()] });
  // A document-only chain still blocks on every finding; a test-only chain no longer blocks on a minor that names no file (2026-12-07).
  expect(result.pass).toBe(kind !== "document");
  expect(result.open).toHaveLength(kind === "document" ? 1 : 0);
});

test.each([
  ["forward", "cd work && bash check.sh", "bash check.sh", ".", "work", true],
  ["reverse", "bash check.sh", "cd work && bash check.sh", "work", ".", true],
  ["wrong start cwd with exact prefix", "cd work && bash check.sh", "cd work && bash check.sh", ".", "other", false],
  ["wrong direct cwd", "cd work && bash check.sh", "bash check.sh", ".", "other", false],
  ["wrong declaration cwd", "bash check.sh", "cd work && bash check.sh", ".", ".", false],
  ["different argument", "cd work && bash check.sh", "bash check.sh extra", ".", "work", false],
  ["reverse different argument", "bash check.sh", "cd work && bash check.sh extra", "work", ".", false],
  ["nested declaration", "cd work && cd nested && bash check.sh", "bash check.sh", ".", "work/nested", false],
  ["nested execution", "bash check.sh", "cd work && cd nested && bash check.sh", "work/nested", ".", false],
  ["different whitespace", "cd work && bash check.sh", "bash  check.sh", ".", "work", false],
] as const)("2: exact cd/cwd check matching: %s", async (_mode, declared, executed, declarationDir, executionDir, pass) => {
  const r = fixture();
  for (const dir of ["work", "work/nested", "other", "other/work"]) r.put(`${dir}/check.sh`, "exit 0\n");
  const { reviewId } = await r.review({ files: [declarationDir === "." ? "a.ts" : `${"../".repeat(declarationDir.split("/").length)}a.ts`], checks: [declared] }, [], join(r.cwd, declarationDir));
  const receipt = r.run(executed, join(r.cwd, executionDir));
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await r.resolve(reviewId, { sessionRuns: [receipt] });
    expect({ pass: result.pass, command: result.acceptanceRun?.command }).toEqual({ pass, command: pass ? declared : undefined });
    if (!pass) expect(result.acceptanceMissing).toBeDefined();
  }
});

test.each([
  ["verbatim from root counts and recorded receipt remains valid", "cd link && bash check.sh", ".", true],
  ["bare command from symlinked cwd counts", "bash check.sh", "link", true],
  ["bare command from physical target cwd counts", "bash check.sh", "work", true],
  ["verbatim from wrong cwd is refused", "cd link && bash check.sh", "other", false],
] as const)("2: symlinked check directory: %s", async (_mode, command, executionDir, pass) => {
  const r = fixture();
  r.put("work/check.sh", "exit 0\n");
  r.put("other/link/check.sh", "exit 0\n");
  symlinkSync(join(r.cwd, "work"), join(r.cwd, "link"), "junction");
  const declared = "cd link && bash check.sh";
  const { reviewId } = await r.review({ checks: [declared], sessionRuns: [r.run(command, join(r.cwd, executionDir))] });
  // Resolve must reuse the outcome recorded by the review, without a fresh Bash run.
  const result = await r.resolve(reviewId);
  expect({ pass: result.pass, command: result.acceptanceRun?.command }).toEqual({ pass, command: pass ? declared : undefined });
  if (pass) await expect(r.gate("a.ts")).resolves.toMatchObject({ checked: true });
});

test("2: symlinked check directory outside the repo is refused, including after retargeting", async () => {
  const r = fixture();
  const outside = dirname(r.cwd);
  writeFileSync(join(outside, "check.sh"), "exit 0\n");
  r.put("work/check.sh", "exit 0\n");
  const declared = "cd link && bash check.sh";
  const link = join(r.cwd, "link");
  symlinkSync(outside, link, "junction");
  await expect(r.review({ checks: [declared] })).rejects.toThrow("runs outside the reviewed repository");
  rmSync(link);
  symlinkSync(join(r.cwd, "work"), link, "junction");
  const { reviewId } = await r.review({ checks: [declared] });
  const receipt = r.run(declared);
  expect(await r.resolve(reviewId, { sessionRuns: [receipt] })).toMatchObject({ pass: true, acceptanceRun: { command: declared } });
  rmSync(link);
  symlinkSync(outside, link, "junction");
  expect(await r.resolve(reviewId, { sessionRuns: [receipt] })).toMatchObject({ pass: false, acceptanceMissing: expect.any(String) });
  const outsideReceipt = r.run(declared);
  expect(outsideReceipt.dirs).toEqual([r.cwd, outside]);
  expect(await r.resolve(reviewId, { sessionRuns: [outsideReceipt] })).toMatchObject({ pass: false, acceptanceMissing: expect.any(String) });
});

test.each([
  ["absolute cd declared and run from outside", (cwd: string) => `cd ${cwd} && bash check.sh`, "outside"],
  ["home-relative cd declared and run from outside", (cwd: string) => `cd ~/${relative(homedir(), cwd)} && bash check.sh`, "outside"],
  ["relative cd declared, bare command run in the repository", () => "cd repo && bash check.sh", "root"],
  ["cd into a subdirectory", () => "cd repo/work && bash check.sh", "outside"],
  ["cd into a subdirectory, bare command run there", () => "cd repo/work && bash check.sh", "work"],
] as const)("2: a session outside the repository can declare and run a check: %s", async (_mode, declare, where) => {
  // A space above the repository must not matter to a relative cd.
  const r = fixture(/^(?:absolute|home)/.test(_mode) ? undefined : "cross review 411-");
  const outside = dirname(r.cwd);
  for (const path of ["check.sh", "work/check.sh"]) r.put(path, "exit 0\n");
  const declared = declare(r.cwd);
  const execute = (code: number) => where === "outside" ? r.run(declared, outside, code) : r.run("bash check.sh", where === "root" ? r.cwd : join(r.cwd, "work"), code);
  const { reviewId } = await r.review({ files: ["repo/a.ts"], checks: [declared] }, [], outside);
  expect(await r.resolve(reviewId)).toMatchObject({ pass: false, acceptanceMissing: expect.any(String) });
  expect(await r.resolve(reviewId, { sessionRuns: [execute(0)] })).toMatchObject({ pass: true, acceptanceRun: { command: declared } });
  await expect(r.gate("a.ts")).resolves.toMatchObject({ checked: true });
  // The same spelling must also report a later failure.
  for (const path of ["check.sh", "work/check.sh"]) r.put(path, "exit 1\n");
  expect(await r.resolve(reviewId, { sessionRuns: [execute(1)] })).toMatchObject({ pass: false });
});

test("2: a session outside the repository cannot declare a check that stays or leaves outside", async () => {
  const r = fixture();
  const outside = dirname(r.cwd);
  mkdirSync(join(outside, "elsewhere"));
  for (const check of ["bun test repo/a.test.ts", "cd elsewhere && test -d .", `cd ${r.cwd} && git -C .. status`, `cd ${r.cwd} && cd .. && test -d repo`])
    await expect(r.review({ files: ["repo/a.ts"], checks: [check] }, [], outside)).rejects.toThrow("runs outside the reviewed repository");
  // A link that leaves the repository after the run takes the proof with it.
  r.put("work/check.sh", "exit 0\n");
  symlinkSync(join(r.cwd, "work"), join(r.cwd, "link"), "junction");
  const linked = await r.review({ files: ["repo/b.ts"], checks: ["cd repo/link && bash check.sh"] }, [], outside);
  const receipts = [r.run("bash check.sh", join(r.cwd, "work")), r.run("cd repo/link && bash check.sh", outside)];
  for (const receipt of receipts) expect(await r.resolve(linked.reviewId, { sessionRuns: [receipt] })).toMatchObject({ pass: true });
  rmSync(join(r.cwd, "link"));
  symlinkSync(join(outside, "elsewhere"), join(r.cwd, "link"), "junction");
  for (const receipt of receipts) expect(await r.resolve(linked.reviewId, { sessionRuns: [receipt] })).toMatchObject({ pass: false, acceptanceMissing: expect.any(String) });
  // A run whose recorded cd target was another directory proves nothing here.
  const { reviewId } = await r.review({ files: ["repo/a.ts"], checks: ["cd repo && test -f a.ts"] }, [], outside);
  const run = r.run("cd repo && test -f a.ts", outside);
  expect(await r.resolve(reviewId, { sessionRuns: [{ ...run, dirs: [outside, join(outside, "elsewhere")] }] })).toMatchObject({ pass: false });
});

test.each([
  ["a bare root check is not proved by the same script name in another directory", "root", "bash check.sh", "outside", "cd repo/work && bash check.sh", false],
  ["a bare root check is proved by entering the root", "root", "bash check.sh", "outside", "cd repo && bash check.sh", true],
  ["a prefixed inside check is proved by entering its directory", "root", "cd work && bash check.sh", "outside", "cd repo/work && bash check.sh", true],
  ["an absolute outside check run verbatim from the root", "outside", "cd ROOT/work && bash check.sh", "root", "cd ROOT/work && bash check.sh", true],
  ["an outside check is not proved in another directory", "outside", "cd repo && bash check.sh", "work", "bash check.sh", false],
] as const)("2: checks across the repository boundary: %s", async (_mode, declaredFrom, declare, ranFrom, command, pass) => {
  const r = fixture();
  const places = { root: r.cwd, outside: dirname(r.cwd), work: join(r.cwd, "work") };
  for (const path of ["check.sh", "work/check.sh"]) r.put(path, "exit 0\n");
  const declared = declare.replace("ROOT", r.cwd);
  const { reviewId } = await r.review({ files: [declaredFrom === "root" ? "a.ts" : "repo/a.ts"], checks: [declared] }, [], places[declaredFrom]);
  const result = await r.resolve(reviewId, { sessionRuns: [r.run(command.replace("ROOT", r.cwd), places[ranFrom])] });
  expect({ pass: result.pass, command: result.acceptanceRun?.command }).toEqual({ pass, command: pass ? declared : undefined });
  if (pass) await expect(r.gate("a.ts")).resolves.toMatchObject({ checked: true });
});

test("verifyFixes names the declared command to an outside session", async () => {
  const r = fixture();
  const outside = dirname(r.cwd);
  const checks = ["cd repo && test -f a.ts"];
  const blocker = [{ ...finding("a.ts", "major"), basis: "safety", trigger: "value 1", impact: "wrong value" }] as never;
  let { reviewId } = await r.review({ files: ["repo/a.ts"], checks }, blocker, outside);
  r.put("a.ts", "export const a = 2;\n");
  ({ reviewId } = await r.review({ files: [], acceptance: "", checks: undefined, previousReviewId: reviewId }, blocker, outside));
  r.put("a.ts", "export const a = 3;\n");
  const open = r.readAll().flatMap((row) => row.type === "cross-review" ? row.findings : []);
  const verify = (sessionRuns: SessionRun[]) => r.review({ files: [], acceptance: "", checks: undefined, previousReviewId: reviewId, verifyFixes: true, sessionRuns,
    resolutions: open.map(({ id }) => ({ id, status: "fixed" as const, evidence: "a.ts now exports 3 and the declared check passed" })) }, [], outside);
  const command = checks[0]!;
  await expect(verify([r.run(`${command}; echo done`, outside)])).rejects.toThrow(`\`${command}\``);
  expect(await verify([r.run(command, outside)])).toMatchObject({ round: 3, passable: true });
});

test.each([true, false])("2: failure in the equivalent check spelling invalidates the pass (cd declared: %s)", async (prefixed) => {
  const r = fixture();
  r.put("work/check.sh", "exit 0\n");
  const direct = "bash check.sh";
  const prefix = `cd work && ${direct}`;
  const [declared, equivalent] = prefixed ? [prefix, direct] : [direct, prefix];
  const sub = join(r.cwd, "work");
  const initial = r.run(declared, prefixed ? r.cwd : sub);
  const { reviewId } = await r.review({ files: [prefixed ? "a.ts" : "../a.ts"], checks: [declared], sessionRuns: [initial] }, [], prefixed ? r.cwd : sub);
  expect((await r.resolve(reviewId)).pass).toBe(true);
  r.put("work/check.sh", "exit 1\n");
  const failure = r.run(equivalent, prefixed ? sub : r.cwd, 1);
  await expect(runGate({ cwd: r.cwd, files: ["a.ts"], highRisk: ["a.ts"], ledgerPath: join(dirname(r.cwd), "ledger.jsonl"), sessionRuns: [failure] }))
    .rejects.toThrow(`Rerun \`${declared}\``);
  expect(await r.resolve(reviewId, { sessionRuns: [failure] })).toMatchObject({ pass: false, acceptanceMissing: expect.any(String) });
});

test.each([[".", true], ["other", false]] as const)("2: legacy prefixed evidence from cwd %s", async (executionDir, pass) => {
  const r = fixture();
  r.put("work/check.sh", "exit 0\n");
  r.put("other/work/check.sh", "exit 0\n");
  const command = "cd work && bash check.sh";
  const { reviewId } = await r.review({ checks: [command] });
  const round = r.readAll().at(-1)!;
  if (round.type !== "cross-review") throw new Error("missing check declaration");
  const former = r.run(command, join(r.cwd, executionDir));
  const receipt = { command, dirs: former.dirs!, startedAt: new Date(former.startedAt!).toISOString(), endedAt: former.endedAt, passed: true, evidenceAfter: 0 };
  // Legacy writers stored this receipt on the review row itself, not in a second row with the same id.
  writeFileSync(r.ledger, `${JSON.stringify({ ...round, checkOutcomes: [receipt] })}\n`);
  const result = await r.resolve(reviewId);
  expect(result.pass).toBe(pass);
  if (pass) expect(result.acceptanceRun).toMatchObject({ command });
  else expect(result.acceptanceMissing).toBeDefined();
});

// Bound input review needs /proc/self/fd to verify the opened file's physical path.
test.skipIf(process.platform !== "linux")("3: review warns about tests and non-test inputs named in checks, but not unrelated contracts", async () => {
  const r = fixture();
  r.put("pkg/contract.txt", "used by check\n");
  r.put("contract.txt", "root contract not used by git\n");
  const { nextStep } = await r.review({ inputs: [fixturePath, "pkg/contract.txt", "contract.txt"], checks: ["git -C pkg diff --exit-code -- contract.txt"] });
  const warned = (text: string) => text.match(/WARNING: bound inputs \(([^)]+)\)/)?.[1]?.split(", ").map(path => path.replace(/^`|`$/g, "")).sort();
  expect(warned(nextStep)).toEqual(["pkg/contract.txt", fixturePath].sort());
  expect(nextStep).toContain("files instead");
  const separate = fixture();
  separate.put("contract.txt", "root contract\n");
  separate.put("pkg/contract.txt", "unrelated contract\n");
  const isolated = await separate.review({ inputs: ["contract.txt", "pkg/contract.txt"], checks: ["test -s contract.txt && git -C pkg status --short"] });
  expect(warned(isolated.nextStep)).toEqual(["contract.txt"]);
  expect(isolated.nextStep).toContain("files instead");
});

// Bound input review needs /proc/self/fd to verify the opened file's physical path.
test.skipIf(process.platform !== "linux")("3: acknowledge a changed test input only with a check on that exact blob", async () => {
  const r = fixture();
  const beforeEdit = r.run(fixtureCheck);
  const { reviewId } = await r.review({ inputs: [fixturePath], checks: [fixtureCheck], sessionRuns: [beforeEdit] });
  const oldBlob = r.git("hash-object", fixturePath);
  r.put(fixturePath, "after\n");
  const blob = r.git("hash-object", fixturePath);
  const evidence = `Passed ${fixtureCheck} on ${blob}`;
  const unreviewedAcknowledgements = [{ path: fixturePath, evidence }];
  expect(await r.resolve(reviewId, { unreviewedAcknowledgements, sessionRuns: [beforeEdit] })).toMatchObject({
    pass: false, acceptanceMissing: expect.any(String), inputs: [{ path: fixturePath, blob: oldBlob }],
  });
  expect(r.readAll().at(-1)).not.toHaveProperty("unreviewedAcknowledgements");
  const fresh = r.run(fixtureCheck);
  const unacknowledged = await r.resolve(reviewId, { sessionRuns: [fresh] });
  expect(unacknowledged).toMatchObject({ pass: false, acceptanceMissing: expect.stringContaining("A bound input changed"), inputs: [{ path: fixturePath, blob: oldBlob }] });
  expect(unacknowledged.acknowledgedUnreviewed).toBeUndefined();
  const result = await r.resolve(reviewId, { unreviewedAcknowledgements, sessionRuns: [fresh] });
  expect(result.acceptanceRun).toMatchObject({ command: fixtureCheck });
  expect(result).toMatchObject({ pass: true, inputs: [{ path: fixturePath, blob }], acknowledgedUnreviewed: [{ path: fixturePath, blob, evidence }] });
  expect(r.readAll().at(-1)).toMatchObject({ pass: true, inputs: result.inputs, unreviewedAcknowledgements: result.acknowledgedUnreviewed });
  expect(oldBlob).not.toBe(blob);
  await expect(r.gate("a.ts")).resolves.toMatchObject({ checked: true });
  expect(await r.resolve(reviewId)).toMatchObject({ pass: true, acknowledgedUnreviewed: result.acknowledgedUnreviewed });
  r.put(fixturePath, "before\n");
  await expect(r.gate("a.ts")).rejects.toThrow(`changed after the pass: ${fixturePath}`);
  expect(await r.resolve(reviewId)).toMatchObject({ pass: false, acceptanceMissing: expect.any(String) });
  expect((await r.resolve(reviewId, { sessionRuns: [r.run(fixtureCheck)] })).pass).toBe(true);
});

// Bound input review needs /proc/self/fd to verify the opened file's physical path.
test.skipIf(process.platform !== "linux")("3: editing a test and returning to its previous blob still needs a fresh check", async () => {
  const r = fixture();
  const { reviewId } = await r.review({ inputs: [fixturePath], checks: [fixtureCheck] });
  r.put(fixturePath, "after\n");
  const unreviewedAcknowledgements = [{ path: fixturePath, evidence: fixtureCheck }];
  expect((await r.resolve(reviewId, { unreviewedAcknowledgements, sessionRuns: [r.run(fixtureCheck)] })).pass).toBe(true);
  r.put(fixturePath, "different\n");
  r.put(fixturePath, "after\n");
  expect(await r.resolve(reviewId, { unreviewedAcknowledgements })).toMatchObject({ pass: false, acceptanceMissing: expect.any(String) });
  expect((await r.resolve(reviewId, { unreviewedAcknowledgements, sessionRuns: [r.run(fixtureCheck)] })).pass).toBe(true);
});

// Bound input review needs /proc/self/fd to verify the opened file's physical path.
test.skipIf(process.platform !== "linux")("3: a recorded failure on a rebound test input cannot become a stale pass on retry", async () => {
  const r = fixture();
  const command = `${fixtureCheck} && test ! -e poison`;
  const { reviewId } = await r.review({ inputs: [fixturePath], checks: [command] });
  r.put(fixturePath, "after\n");
  const unreviewedAcknowledgements = [{ path: fixturePath, evidence: command }];
  expect((await r.resolve(reviewId, { unreviewedAcknowledgements, sessionRuns: [r.run(command)] })).pass).toBe(true);
  r.put("poison", "make the declared check fail\n");
  expect(await r.resolve(reviewId, { sessionRuns: [r.run(command, r.cwd, 1)] })).toMatchObject({ pass: false, acceptanceMissing: expect.any(String) });
  expect(await r.resolve(reviewId)).toMatchObject({ pass: false, acceptanceMissing: expect.any(String) });
  rmSync(join(r.cwd, "poison"));
  expect((await r.resolve(reviewId, { sessionRuns: [r.run(command)] })).pass).toBe(true);
});

// Bound input review needs /proc/self/fd to verify the opened file's physical path.
test.skipIf(process.platform !== "linux")("3: an older alternate receipt cannot rescue the gate when the only fresh check fails", async () => {
  const r = fixture();
  const command = `${fixtureCheck} && test ! -e poison`;
  const { reviewId } = await r.review({ inputs: [fixturePath], checks: [command, check] });
  r.put(fixturePath, "after\n");
  const unreviewedAcknowledgements = [{ path: fixturePath, evidence: command }];
  expect((await r.resolve(reviewId, { unreviewedAcknowledgements, sessionRuns: [r.run(command), r.run(check)] })).pass).toBe(true);
  r.put(fixturePath, "different\n");
  r.put(fixturePath, "after\n");
  expect((await r.resolve(reviewId, { sessionRuns: [r.run(command)] })).pass).toBe(true);
  expect(r.readAll().at(-1)).toMatchObject({ acceptedOutcomes: [expect.objectContaining({ command })] });
  r.put("poison", "fail the only fresh check\n");
  await expect(runGate({ cwd: r.cwd, files: ["a.ts"], highRisk: ["a.ts"], ledgerPath: join(dirname(r.cwd), "ledger.jsonl"), sessionRuns: [r.run(command, r.cwd, 1)] }))
    .rejects.toThrow(`Rerun \`${command}\``);
});

// Bound input review needs /proc/self/fd to verify the opened file's physical path.
test.skipIf(process.platform !== "linux").each(["round still available", "non-test changed", "input deleted", "input became binary", "NUL-free binary"])("3: reject a test-input acknowledgement when %s", async (mode) => {
  const r = fixture();
  const path = mode === "non-test changed" ? "contract.txt" : fixturePath;
  r.put(path, "before\n");
  const findings = mode === "round still available" ? [finding("a.ts", "major")] : [];
  const { reviewId } = await r.review({ inputs: [path] }, findings);
  if (mode === "input deleted") rmSync(join(r.cwd, path));
  else r.put(path, mode === "input became binary" ? Buffer.from([0]) : mode === "NUL-free binary" ? Buffer.from([0x08, 0x96, 0x01]) : "after\n");
  const result = await r.resolve(reviewId, { unreviewedAcknowledgements: [{ path, evidence: "Checked current fixture" }], sessionRuns: [r.run()] });
  expect(result.pass).toBe(false);
  expect(result.acceptanceMissing).toContain("A bound input changed");
  expect(result.acknowledgedUnreviewed).toBeUndefined();
  const rejections = result.rejectedAcknowledgements ?? [];
  expect(rejections.map(({ path }) => path)).toEqual([path]);
  expect(rejections[0]?.reason).toContain(mode === "round still available" ? "round(s) are left in this chain" : "not a changed code file");
});

// Bound input review needs /proc/self/fd to verify the opened file's physical path.
test.skipIf(process.platform !== "linux")("3: a fresh check cannot acknowledge a live text replacement whose identity cannot be verified", async () => {
  const r = fixture();
  const { reviewId, inputs } = await r.review({ inputs: [fixturePath], checks: [fixtureCheck] });
  expect(inputs?.map(({ path }) => path)).toEqual([fixturePath]);
  r.put("tests/replacement.txt", "changed text\n");
  rmSync(join(r.cwd, fixturePath));
  symlinkSync("replacement.txt", join(r.cwd, fixturePath));
  const result = await r.resolve(reviewId, { sessionRuns: [r.run(fixtureCheck)], unreviewedAcknowledgements: [{ path: fixturePath, evidence: fixtureCheck }] });
  expect(result).toMatchObject({ pass: false, acceptanceMissing: expect.stringContaining("A bound input changed"),
    inputs: [{ path: fixturePath, blob: inputs![0]!.blob }], rejectedAcknowledgements: [{ path: fixturePath, reason: expect.stringContaining("changed regular bound test input") }] });
  expect(result.acknowledgedUnreviewed).toBeUndefined();
});

// Bound input review needs /proc/self/fd to verify the opened file's physical path.
test.skipIf(process.platform !== "linux")("3: acknowledging a test input does not clear a different changed contract", async () => {
  const r = fixture();
  const contract = "contract.txt";
  r.put(contract, "original\n");
  const { reviewId, inputs } = await r.review({ inputs: [fixturePath, contract], checks: [fixtureCheck] });
  expect(inputs?.map(({ path }) => path)).toEqual([fixturePath, contract]);
  r.put(fixturePath, "new test fixture\n");
  r.put(contract, "changed contract\n");
  const unreviewedAcknowledgements = [{ path: fixturePath, evidence: fixtureCheck }];
  const result = await r.resolve(reviewId, { sessionRuns: [r.run(fixtureCheck)], unreviewedAcknowledgements });
  expect(result).toMatchObject({ pass: false, acceptanceMissing: expect.stringContaining("A bound input changed"), rejectedAcknowledgements: [] });
  expect(result.inputs).toEqual(inputs?.map(({ path, blob }) => ({ path, blob })));
  r.put(contract, "original\n");
  expect(await r.resolve(reviewId, { sessionRuns: [r.run(fixtureCheck)], unreviewedAcknowledgements })).toMatchObject({ pass: true });
});

test("4: a failing resolve revokes only identical path/blob pairs in its chain; a passing retry restores coverage", async () => {
  const r = fixture();
  const { reviewId } = await r.review({ files: ["a.ts", "b.ts"] });
  r.put("a.ts", "export const a = 2;\n");
  const unreviewedAcknowledgements = [{ path: "a.ts", evidence: "Checked current a.ts" }];
  const sessionRuns = [r.run()];
  const first = await r.resolve(reviewId, { sessionRuns, unreviewedAcknowledgements });
  expect(first.pass).toBe(true);
  expect(await r.resolve(reviewId)).toMatchObject({ pass: true, acknowledgedUnreviewed: first.acknowledgedUnreviewed });
  const beforeFailure = r.readAll();
  await expect(r.gate("a.ts")).resolves.toMatchObject({ checked: true });
  r.put("b.ts", "export const b = 2;\n");
  const failed = await r.resolve(reviewId, { sessionRuns: [r.run()] });
  expect(failed).toMatchObject({ pass: false, unreviewedBlocking: ["b.ts"] });
  const oldA = first.files.find(({ path }) => path === "a.ts")!.blob;
  const oldB = first.files.find(({ path }) => path === "b.ts")!.blob;
  expect(failed.files.find(({ path }) => path === "a.ts")?.blob).toBe(oldA);
  const newB = r.git("hash-object", "b.ts");
  expect(newB).not.toBe(oldB);
  expect(failed.files.find(({ path }) => path === "b.ts")?.blob).toBe(newB);
  const coverage = coveredBlobs(r.readAll(), r.cwd);
  expect(coveredBlobs(beforeFailure, r.cwd).get("a.ts")?.has(oldA)).toBe(true);
  expect(coverage.get("a.ts")?.has(oldA) ?? false).toBe(false);
  expect(coverage.get("b.ts")?.has(oldB)).toBe(true);
  await expect(r.gate("a.ts")).rejects.toThrow("cross-family review required");
  expect(await r.resolve(reviewId, { sessionRuns: [r.run()], unreviewedAcknowledgements: [{ path: "b.ts", evidence: "Checked current b.ts" }] })).toMatchObject({ pass: true });
  await expect(r.gate("a.ts")).resolves.toMatchObject({ checked: true });
});

test("4: revocation of a blob at one path preserves the same blob at a different path", async () => {
  const r = fixture();
  const shared = "export const shared = 1;\n";
  r.put("a.ts", shared);
  r.put("b.ts", shared);
  const { reviewId } = await r.review({ files: ["a.ts", "b.ts"] });
  const first = await r.resolve(reviewId, { sessionRuns: [r.run()] });
  expect(first.pass).toBe(true);
  const sharedBlob = first.files[0]!.blob;
  expect(first.files).toEqual([{ path: "a.ts", blob: sharedBlob }, { path: "b.ts", blob: sharedBlob }]);
  r.put("b.ts", "export const shared = 2;\n");
  const failed = await r.resolve(reviewId, { sessionRuns: [r.run()] });
  expect(failed).toMatchObject({ pass: false, unreviewedBlocking: ["b.ts"] });
  expect(failed.files[0]).toEqual(first.files[0]);
  const newBlob = r.git("hash-object", "b.ts");
  expect(newBlob).not.toBe(sharedBlob);
  expect(failed.files.find(({ path }) => path === "b.ts")?.blob).toBe(newBlob);
  const coverage = coveredBlobs(r.readAll(), r.cwd);
  expect(coverage.get("a.ts")?.has(sharedBlob) ?? false).toBe(false);
  expect(coverage.get("b.ts")?.has(sharedBlob)).toBe(true);
});

test("4: a failed resolve cannot revoke the same path/blob in another chain", async () => {
  const r = fixture();
  const a = await r.review();
  const first = await r.resolve(a.reviewId, { sessionRuns: [r.run()] });
  expect(first.pass).toBe(true);
  const b = await r.review({ files: ["a.ts", "b.ts"] });
  expect(b.reviewId).not.toBe(a.reviewId);
  const second = await r.resolve(b.reviewId, { sessionRuns: [r.run()] });
  expect(second.pass).toBe(true);
  const pair = first.files.find(({ path }) => path === "a.ts")!;
  expect(second.files).toContainEqual(pair);
  const coveringIds = () => coveredBlobs(r.readAll(), r.cwd).get(pair.path)?.get(pair.blob)?.map(({ reviewId }) => reviewId);
  expect(coveringIds()).toEqual([a.reviewId, b.reviewId]);
  r.put("b.ts", "export const b = 2;\n");
  const failed = await r.resolve(b.reviewId, { sessionRuns: [r.run()] });
  expect(failed).toMatchObject({ pass: false, unreviewedBlocking: ["b.ts"] });
  expect(failed.files).toContainEqual(pair);
  expect(coveringIds()).toEqual([a.reviewId]);
  await expect(r.gate("a.ts")).resolves.toMatchObject({ checked: true });
});

test("4: a later resolve can omit an already accepted finding resolution", async () => {
  const r = fixture();
  const path = "a.ts";
  const review = await r.review({}, [finding(path, "major")]);
  r.put(path, "export const a = 2;\n");
  const delta = await r.review({ files: [], checks: [], previousReviewId: review.reviewId });
  const first = await r.resolve(delta.reviewId, {
    resolutions: [{ id: review.findings[0]!.id, status: "fixed", evidence: "Changed a.ts and ran the declared check" }], sessionRuns: [r.run()],
  });
  expect(first).toMatchObject({ pass: true, open: [] });
  expect(await r.resolve(delta.reviewId)).toMatchObject({ pass: true, open: [] });
  await expect(r.gate(path)).resolves.toMatchObject({ checked: true });
});

const running = (calls: string[]): RunDeclaredCheck => (declared) => { calls.push(declared.command); return runDeclaredCheck(declared, signal); };

test("resolve runs the declared check itself when the session only ran it piped", async () => {
  const r = fixture();
  const { reviewId } = await r.review();
  const calls: string[] = [];
  const deps = { ...r, runCheck: running(calls) };
  const resolve = (...sessionRuns: SessionRun[]) => runResolve({ reviewId, resolutions: [], sessionRuns }, deps);
  // Never run in this session: still asked for.
  expect(await resolve()).toMatchObject({ pass: false, acceptanceMissing: expect.stringContaining(check) });
  for (const text of [`echo '${check}'`, `echo ${check} | cat`, `echo 'example; ${check}'`, `echo "a; ${check}" | cat`, `echo "it's"; echo 'b; ${check}'`, `echo \\'a; ${check}`, `echo "$(printf '%s' "example; ${check} | cat")"`, `echo "\`printf "a; ${check} | cat"\`"`, `echo "$x" "a; ${check} | cat"`, `true # ; ${check}`, `cat <<E\n${check}\nE`])
    expect(await resolve(r.run(text)), text).toMatchObject({ pass: false });
  r.put("a.ts.bak", "x\n");
  expect(await resolve(r.run(`${check}.bak`))).toMatchObject({ pass: false });
  expect(calls).toEqual([]);
  expect(await resolve(r.run(`echo 'starting' "it's"; ${check} | tail -5`))).toMatchObject({ pass: true, acceptanceRun: { command: check } });
  expect(calls).toEqual([check]);
  expect(await r.gate("a.ts")).toMatchObject({ decision: { uncovered: [] } });
});

test("a check that already failed on this content is not retried here", async () => {
  const r = fixture();
  const { reviewId } = await r.review();
  const calls: string[] = [];
  const failed = { ...r.run(), exitCode: 1, isError: true };
  expect(await runResolve({ reviewId, resolutions: [], sessionRuns: [failed, r.run(`${check} | tail -5`)] }, { ...r, runCheck: running(calls) })).toMatchObject({ pass: false });
  expect(calls).toEqual([]);
});

test("a declared check that fails when run here stays unresolved and shows its output", async () => {
  const r = fixture();
  const failing = "ls missing-file && test -f a.ts";
  const { reviewId } = await r.review({ checks: [failing] });
  const calls: string[] = [];
  const result = await runResolve({ reviewId, resolutions: [], sessionRuns: [r.run(`${failing}; echo done`)] }, { ...r, runCheck: running(calls) });
  expect(result).toMatchObject({ pass: false, acceptanceMissing: expect.stringMatching(/run here now and exited 2[\s\S]*missing-file/) });
  expect(calls).toEqual([failing]);
});

test("verifyFixes runs the declared check itself before spending the round", async () => {
  const r = fixture();
  const blocker = [{ ...finding("a.ts", "major"), basis: "safety", trigger: "value 1", impact: "wrong value" }] as never;
  let { reviewId } = await r.review({}, blocker);
  r.put("a.ts", "export const a = 2;\n");
  ({ reviewId } = await r.review({ files: [], acceptance: "", checks: undefined, previousReviewId: reviewId }, blocker));
  r.put("a.ts", "export const a = 3;\n");
  const open = r.readAll().flatMap((row) => row.type === "cross-review" ? row.findings : []);
  const calls: string[] = [];
  const result = await runReview({ files: [], acceptance: "", authors: ["anthropic/claude-opus-5-5"], previousReviewId: reviewId, verifyFixes: true,
    sessionRuns: [r.run(`cd . && timeout 60 ${check} 2>&1; echo done`)], resolutions: open.map(({ id }) => ({ id, status: "fixed" as const, evidence: "a.ts now exports 3 and the declared check passed" })) },
  { ...r, sessionId: "maker", snapshotRoot: join(dirname(r.cwd), "snapshots"), runCheck: running(calls), complete: async () => ({ model: "openai-codex/reviewer-fixture", text: '{"findings":[]}' }) }, signal);
  expect(result).toMatchObject({ round: 3, passable: true });
  expect(calls).toEqual([check]);
});

test("a failed own run is kept in the session, so the same content is not tried again", async () => {
  const r = fixture();
  const failing = "ls missing-file && test -f a.ts";
  const { reviewId } = await r.review({ checks: [failing] });
  const entries: unknown[] = [];
  let runs = 0;
  const piped = r.run(`${failing}; echo done`);
  const runCheck: RunDeclaredCheck = async (declared) => {
    runs++;
    const run = await runDeclaredCheck(declared, signal);
    entries.push({ type: "custom", customType: OWN_CHECK_ENTRY, data: run });
    return run;
  };
  for (let attempt = 0; attempt < 2; attempt++)
    expect(await runResolve({ reviewId, resolutions: [], sessionRuns: [piped, ...collectSessionRuns(entries)] }, { ...r, runCheck })).toMatchObject({ pass: false });
  expect(runs).toBe(1);
});

test("runDeclaredCheck refuses a guarded command and stops a check that outlives its limit", async () => {
  const { cwd } = fixture();
  for (const command of ["git push origin main", "systemctl --user stop cuelo-30141", "bun run build"])
    expect(await runDeclaredCheck({ command, cwd }, signal), command).toBeUndefined();
  // The shell exits 0 at once, but the child it leaves behind keeps the output open past the limit.
  expect(await runDeclaredCheck({ command: "bash -c 'sleep 5 & exit 0'", cwd }, signal, 200)).toMatchObject({ exitCode: 124, isError: true });
  expect(await runDeclaredCheck({ command: "sleep 30", cwd }, signal, 50)).toMatchObject({ isError: true, output: expect.stringContaining("Timed out") });
  await expect(runDeclaredCheck({ command: "sleep 30", cwd }, AbortSignal.timeout(50))).rejects.toThrow();
});

test("the errexit reset put in front of a call does not hide a declared check", () => {
  const run = (command: string) => collectSessionRuns([
    { type: "message", timestamp: "2026-12-22T00:00:00.000Z", message: { role: "assistant", content: [{ type: "toolCall", id: "c", name: "bash", arguments: { command } }] } },
    { type: "message", timestamp: "2026-12-22T00:00:01.000Z", message: { role: "toolResult", toolCallId: "c", timestamp: 1, details: { exitCode: 0 } } },
  ])[0]!.command;
  expect(run(`set +e; ${check}`)).toBe(check);
  expect(run(`cd sub && set +e && ${check}`)).toBe(`cd sub && ${check}`);
  expect(run(`set +e; ${check} | tail`)).toBe(`${check} | tail`);
  expect(run(`set -e; ${check}`)).toBe(`set -e; ${check}`);
});
