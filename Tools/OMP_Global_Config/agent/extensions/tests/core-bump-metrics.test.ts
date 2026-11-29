import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "../../../patches/core-bump-metrics.ts");
const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const time = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString();
const header = (id: string) => ({ type: "session", id, timestamp: time(-5) });
const row = (minute: number, input: number) => ({
  type: "message", timestamp: time(minute),
  message: { role: "assistant", usage: { input, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 999, cost: { total: 0.125 } } },
});
const review = (sessionId: string, minute: number, reviewers: object[]) => ({ type: "cross-review", sessionId, ts: time(minute), reviewers });
const ledgerUsage = { input: 7, output: 8, cacheRead: 9, cacheWrite: 10, totalTokens: 35, cost: 0.25 };
const known = { usage: ledgerUsage, elapsedMs: 60_000 };
const unknown = { elapsedMs: 120_000 };

function jsonl(path: string, entries: object[]) {
  writeFileSync(path, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "core-bump-metrics-"));
  roots.push(dir);
  const session = join(dir, "main.jsonl");
  const agents = join(dir, "main");
  const ledger = join(dir, "ledger.jsonl");
  mkdirSync(agents);
  jsonl(session, [{ type: "title" }, header("main-id"), row(-1, 1000), row(0, 10), row(5, 20), row(10, 30), row(11, 1000),
    { type: "model_usage", timestamp: time(5), usage: { input: 2_000_000 } }]);
  jsonl(join(agents, "Maker.jsonl"), [header("maker-id"), row(-2, 100), row(3, 5), row(5, 6), row(12, 200)]);
  jsonl(join(agents, "Other.jsonl"), [header("other-id"), row(-1, 1000), row(11, 1000)]);
  jsonl(join(agents, "ReviewOnly.jsonl"), [header("review-only-id"), { type: "custom", timestamp: time(6) }]);
  jsonl(ledger, [review("main-id", 1, [unknown]), review("main-id", 5, [known, unknown]), review("maker-id", 7, [known]),
    review("other-id", 2, [known]), review("review-only-id", 6, [known]), review("main-id", 11, [known]),
    { ...review("main-id", 2, [known]), type: "cross-review-resolve" }]);
  return { dir, session, ledger };
}

function run(args: string[], home?: string) {
  const res = Bun.spawnSync([process.execPath, CLI, ...args], { env: home ? { ...process.env, HOME: home } : undefined });
  return { code: res.exitCode, stdout: res.stdout.toString(), stderr: res.stderr.toString() };
}

function measure(f: ReturnType<typeof fixture>, ...args: string[]) {
  const out = join(f.dir, "report.json");
  const result = run(["measure", "--session", f.session, "--from", time(0), "--to", time(10), "--ledger", f.ledger, "--json", out, ...args]);
  expect(result.code, result.stderr).toBe(0);
  return { ...result, report: JSON.parse(readFileSync(out, "utf8")) };
}

test("measure clips Main, explicitly selects agents, splits phases without double-counting boundaries and labels omitted usage", () => {
  const { report, stdout } = measure(fixture(), "--agents", "Maker", "--phase", `port=${time(0)}..${time(5)}`, "--phase", `review=${time(5)}..${time(10)}`);
  expect(report.main).toEqual({ input: 60, output: 6, cacheRead: 9, cacheWrite: 12, total: 87, cost: 0.375, messages: 3, first: time(0), last: time(10), wallMinutes: 10 });
  expect(report.agents).toMatchObject([{ name: "Maker", total: 347, cost: 0.5, messages: 4, first: time(-2), last: time(12), wallMinutes: 14 }]);
  expect(report.reviewers).toMatchObject({ total: 68, cost: 0.5, first: time(1), last: time(7), wallMinutes: 5, roundsWithUsage: 1, roundsWithoutUsage: 1, roundsWithPartialUsage: 1, unknown: true });
  expect(report.total).toMatchObject({ total: 502, cost: 1.375, messages: 7, wallMinutes: 10 });
  expect(report.phases).toMatchObject([
    { name: "port", nonReviewers: { total: 33, messages: 2 }, reviewers: { roundsWithoutUsage: 1, wallMinutes: 2 }, total: { total: 33, first: time(0), last: time(3), wallMinutes: 5 } },
    { name: "review", nonReviewers: { total: 83, messages: 3 }, reviewers: { roundsWithPartialUsage: 1, total: 68, wallMinutes: 3 }, total: { total: 151, first: time(5), last: time(10), wallMinutes: 5 } },
  ]);
  expect(stdout).toContain("missing usage unknown");
  expect(stdout).toContain("not provider-internal retries");
  expect(stdout).toContain("reviewers: port (known only)\tunknown");
});

test("auto-selects only sibling transcripts with window activity and clips their usage on request", () => {
  const { report } = measure(fixture(), "--clip-agents");
  expect(report.agents.map((agent: { name: string; total: number }) => [agent.name, agent.total])).toEqual([["Maker", 29], ["ReviewOnly", 0]]);
  expect(report.agents[0]).toMatchObject({ messages: 2, first: time(3), last: time(5), wallMinutes: 2 });
  expect(report.reviewers).toMatchObject({ roundsWithUsage: 2, roundsWithoutUsage: 1, roundsWithPartialUsage: 1 });
  expect(report.nonReviewers).toMatchObject({ total: 116, messages: 5, wallMinutes: 10 });
});

test("a missing default ledger is unknown rather than zero review usage", () => {
  const f = fixture();
  const result = run(["measure", "--session", f.session, "--from", time(0), "--to", time(10)], f.dir);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain("Reviewers (known only)\tunknown");
  expect(result.stdout).toContain("missing usage unknown (ledger not found)");
});

test("a torn ledger row preserves readable totals but makes reviewer coverage unknown", () => {
  const f = fixture();
  jsonl(f.ledger, [review("main-id", 2, [known])]);
  appendFileSync(f.ledger, '{"type":"cross-review",');
  const { report, stdout } = measure(f, "--agents", "Maker");
  expect(report.reviewers).toMatchObject({ total: 34, roundsWithUsage: 1, roundsWithoutUsage: 0, malformedLedgerLines: 1, unknown: true });
  expect(report.total.total).toBe(468);
  expect(stdout).toContain("Skipped 1 malformed ledger line(s); reviewer coverage is incomplete.");
});

test("compare uses measurements end-to-end and excludes all reviewer usage when either side is unknown", () => {
  const f = fixture();
  measure(f, "--agents", "Maker", "--clip-agents");
  const control = join(f.dir, "report.json");
  const experiment = join(f.dir, "experiment.json");
  jsonl(f.ledger, [review("main-id", 1, [{ ...known, usage: { ...ledgerUsage, input: 1000 } }])]);
  const measured = run(["measure", "--session", f.session, "--from", time(0), "--to", time(7), "--agents", "Maker", "--clip-agents", "--ledger", f.ledger, "--json", experiment]);
  expect(measured.code, measured.stderr).toBe(0);
  const result = run(["compare", control, experiment]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain("reviewer usage is unknown in control");
  expect(result.stdout).toContain("Tokens (excludes reviewers): 0.664x — target met");
  expect(result.stdout).toContain("Wall minutes: 0.700x — stretch met");
});

test("compare includes complete reviewer usage, accepts exact floors and fails when either metric misses", () => {
  const { dir } = fixture();
  const control = join(dir, "control.json");
  const experiment = join(dir, "experiment.json");
  const save = (path: string, tokens: number, minutes: number, cost: number) => writeFileSync(path, JSON.stringify({
    version: 1, nonReviewers: { total: 100, cost: 1 }, total: { total: tokens, cost, wallMinutes: minutes }, reviewers: { unknown: false },
  }));
  save(control, 1000, 100, 10);
  for (const [tokens, minutes, code] of [[900, 90, 0], [901, 90, 1], [900, 91, 1]] as const) {
    save(experiment, tokens, minutes, 12);
    const result = run(["compare", control, experiment]);
    expect(result.code, result.stderr).toBe(code);
    expect(result.stdout).toContain("Token and cost basis: Main + agents + reviewers.");
    expect(result.stdout).toContain(`Tokens: ${(tokens / 1000).toFixed(3)}x — floor ${tokens === 900 ? "met" : "missed"}`);
    expect(result.stdout).toContain(`Wall minutes: ${(minutes / 100).toFixed(3)}x — floor ${minutes === 90 ? "met" : "missed"}`);
    expect(result.stdout).toContain("Cost: 1.200x — floor missed");
  }
});
