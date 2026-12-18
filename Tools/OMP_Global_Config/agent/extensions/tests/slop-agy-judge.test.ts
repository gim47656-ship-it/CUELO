import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zod from "@oh-my-pi/omptype/zod";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { Settings, withActiveSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { passFor, readSlopRecords, sha256 } from "../lib/slop-gate";
import { forgetAgyAccountMismatch } from "../lib/agy-headless";
import slopGate, { agyJudge, executeSlopCheck } from "../slop-gate";
import { LANGUAGE_SCHEMA, REVIEW_SCHEMA, reviewFiles, type Complete, type ReviewOutcome, type SlopDeps } from "../slop-gate/review";

// The agy executable is a stand-in; the review flow, the ledger and the runner are the real code.
const AGY = "agy/gemini-4-neon-high";
const AUTHOR = "openai-codex/fixture-author";
const KO_SLOP = "이 도구는 혁신적인 솔루션입니다. 결론적으로, 지속가능한 효과적인 경험을 제공합니다. 다양한 사용자에게 핵심적인 가치를 제공하는 셈이다.\n";
const KO_PLAIN = "저장 버튼을 누르면 파일이 내려받기 폴더에 들어간다.\n한 번 더 누르면 같은 이름 뒤에 번호가 붙는다. 실패하면 빨간 줄로 이유를 보여 준다.\n";
const FINDING = { quote: "혁신적인 솔루션", rule: "humanizer:14 AI 어휘", fix: "무엇을 하는지 구체적으로 쓴다" };
const signal = new AbortController().signal;
const ACCOUNT = "pinned@example.com";
const SAVED_ENV = ["CUELO_AGY_BIN", "FAKE_AGY_MODE", "FAKE_AGY_LOG", "FAKE_AGY_ACCOUNT"] as const;
const saved = new Map<string, string | undefined>();
let cwd = "";
let log = "";

const FAKE_AGY = `#!${process.execPath}
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(args[args.indexOf("--log-file") + 1], "I1205 1 server_oauth.go:226] OAuth: authenticated successfully as " + (process.env.FAKE_AGY_ACCOUNT ?? "${ACCOUNT}") + "\\n");
const prompt = JSON.parse(await Bun.stdin.text()).message.content;
const schema = args.includes("--json-schema") ? args[args.indexOf("--json-schema") + 1] : "";
const languages = schema.includes('"languages"');
appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ args, prompt, languages }) + "\\n");
const emit = (event) => console.log(JSON.stringify(event));
const result = (extra) => emit({ event: "result", result: { conversation_id: "c1", status: "SUCCESS", response: "", num_turns: 1, ...extra } });
const artifacts = [...prompt.matchAll(/<artifact id="([^"]+)"[^>]*>\\n([\\s\\S]*?)\\n<\\/artifact>/g)];
const mode = process.env.FAKE_AGY_MODE;
emit({ event: "init", conversation_id: "c1", init: { model: args[args.indexOf("--model") + 1], tools: [], permission_mode: "strict" } });
if (mode === "quota") { result({ status: "ERROR", error: "RESOURCE_EXHAUSTED: 429 quota exceeded" }); process.exitCode = 1; }
else if (languages && mode !== "bad-languages") result({ response: "ok", structured_output: { files: artifacts.map(([, id, body]) => ({ id, languages: [/[가-힣]/.test(body) ? "ko" : "en"] })) } });
else if (mode === "clean") result({ response: "PASS", structured_output: { files: artifacts.map(([, id]) => ({ id, findings: [] })) } });
else if (mode === "dirty") result({ response: "PASS", structured_output: { files: artifacts.map(([, id]) => ({ id, findings: [${JSON.stringify(FINDING)}] })) } });
else if (mode === "wrong-shape") result({ response: "PASS: every artifact is clean", structured_output: { verdict: "pass", findings: [] } });
else if (mode === "free-text") result({ response: 'PASS {"files":[{"id":"a1","findings":[]}]}' });
else if (mode === "missing-artifact") result({ response: "PASS", structured_output: { files: [] } });
else if (mode === "unknown-artifact") result({ response: "PASS", structured_output: { files: [...artifacts.map(([, id]) => ({ id, findings: [] })), { id: "a99", findings: [] }] } });
else if (mode === "bad-languages") result({ response: "ko", structured_output: { files: artifacts.map(([, id]) => ({ id, languages: "ko" })) } });
`;

beforeEach(() => {
  forgetAgyAccountMismatch();
  cwd = mkdtempSync(join(tmpdir(), "slop-agy-judge-test-"));
  writeFileSync(join(cwd, ".slop-gate.json"), JSON.stringify({ visible: ["*.md"] }));
  log = join(cwd, "agy-calls.jsonl");
  const bin = join(cwd, "fake-agy");
  writeFileSync(bin, FAKE_AGY);
  chmodSync(bin, 0o755);
  for (const name of SAVED_ENV) saved.set(name, process.env[name]);
  process.env.CUELO_AGY_BIN = bin;
  process.env.FAKE_AGY_LOG = log;
});
afterEach(() => {
  forgetAgyAccountMismatch();
  for (const [name, value] of saved) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  rmSync(cwd, { recursive: true, force: true });
});

interface AgyCall { args: string[]; prompt: string; languages: boolean }
const agyCalls = (): AgyCall[] => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as AgyCall) : [];
const ledger = () => readSlopRecords(join(cwd, "ledger.jsonl"));

/** The existing required reviewer, as a counting fake. It answers the language request honestly and gives `findings` for the review. */
function existingReviewer(findings: unknown[] = []) {
  const calls: { family: string; languages: boolean }[] = [];
  const complete: Complete = async (family, system, prompt) => {
    const languages = system.includes('"languages"');
    calls.push({ family, languages });
    const ids = [...prompt.matchAll(/<artifact id="([^"]+)"/g)].map((match) => match[1]!);
    return { model: `fixture/${family}`, text: JSON.stringify({ files: ids.map((id) => languages ? { id, languages: ["ko"] } : { id, findings }) }) };
  };
  return { calls, complete };
}

function deps(complete: Complete): SlopDeps {
  return { cwd, ledgerPath: join(cwd, "ledger.jsonl"), complete, judge: agyJudge("gemini-4-neon-high", ACCOUNT), mainModel: AUTHOR, head: async () => undefined };
}

async function review(mode: string, text: string, reviewer = existingReviewer()): Promise<{ outcome: ReviewOutcome; reviewer: ReturnType<typeof existingReviewer> }> {
  process.env.FAKE_AGY_MODE = mode;
  writeFileSync(join(cwd, "guide.md"), text);
  return { outcome: await reviewFiles(["guide.md"], undefined, deps(reviewer.complete), signal), reviewer };
}

describe("slop_check judged by agy", () => {
  test("a clean structured verdict passes the file and the pass record names agy", async () => {
    const { outcome, reviewer } = await review("clean", KO_PLAIN);
    expect(outcome.files[0]).toMatchObject({ file: "guide.md", status: "pass", sha256: sha256(KO_PLAIN) });
    expect(outcome.reviewers).toMatchObject([{ model: AGY, status: "ok" }]);
    expect(outcome.judgeFallback).toBeUndefined();
    expect(outcome.failedAttempts).toBeUndefined();
    expect(reviewer.calls).toEqual([]);
    expect(passFor(ledger(), sha256(KO_PLAIN))).toMatchObject({ type: "slop-pass", model: AGY, findings: [], reviewId: outcome.reviewId });
    // One language request and one review request, each a text-only run with its schema enforced.
    const calls = agyCalls();
    expect(calls.map((call) => call.languages)).toEqual([true, false]);
    expect(JSON.parse(calls[0]!.args[calls[0]!.args.indexOf("--json-schema") + 1]!)).toEqual(LANGUAGE_SCHEMA);
    expect(JSON.parse(calls[1]!.args[calls[1]!.args.indexOf("--json-schema") + 1]!)).toEqual(REVIEW_SCHEMA);
    for (const call of calls) {
      expect(call.args).toContain("--disable-slash-commands");
      expect(JSON.parse(call.args[call.args.indexOf("--settings") + 1]!).permissions.deny).toEqual(["read_file(*)", "write_file(*)", "command(*)", "mcp(*)", "read_url(*)", "execute_url(*)", "download_url(*)"]);
    }
    // The rubric travels in the prompt, and the artifact text with it.
    expect(calls[1]!.prompt).toContain("humanizer: 한국어 AI 작문 패턴 감지 및 교정기");
    expect(calls[1]!.prompt).toContain("저장 버튼을 누르면");
  });

  test("findings from agy reach the author and leave no pass", async () => {
    const { outcome, reviewer } = await review("dirty", KO_SLOP);
    expect(outcome.files[0]).toMatchObject({ status: "findings" });
    expect(outcome.files[0]!.findings).toMatchObject([{ id: "R-ANT-1", file: "guide.md", ...FINDING, quoteFound: true }]);
    expect(outcome.reviewers).toMatchObject([{ model: AGY, status: "ok" }]);
    expect(reviewer.calls).toEqual([]);
    expect(passFor(ledger(), sha256(KO_SLOP))).toBeUndefined();
    expect(ledger().at(-1)).toMatchObject({ type: "slop-review", model: AGY, files: [{ findings: [{ id: "R-ANT-1" }] }] });
  });

  test("a quota error hands every request to the existing reviewer, agy is tried once, and the result says who judged", async () => {
    const { outcome, reviewer } = await review("quota", KO_PLAIN);
    expect(outcome.files[0]).toMatchObject({ status: "pass" });
    expect(outcome.reviewers).toMatchObject([{ family: "anthropic", model: "fixture/anthropic", status: "ok" }]);
    expect(outcome.judgeFallback).toContain(`${AGY}: agy unavailable (quota): RESOURCE_EXHAUSTED`);
    expect(outcome.judgeFallback).toContain("2 request(s) went to the existing required reviewer (anthropic slot) instead; it gave a verdict for 2.");
    expect(outcome.failedAttempts).toMatchObject([{ model: AGY, status: "error" }]);
    expect(reviewer.calls).toEqual([{ family: "anthropic", languages: true }, { family: "anthropic", languages: false }]);
    expect(agyCalls()).toHaveLength(1);
    expect(passFor(ledger(), sha256(KO_PLAIN))).toMatchObject({ model: "fixture/anthropic" });
  });

  test.each([
    ["wrong-shape", "valid JSON without a files[] array"],
    ["free-text", "agy unavailable (schema)"],
    ["missing-artifact", "does not cover exactly the requested artifacts (missing: a1"],
    ["unknown-artifact", "unknown: a99"],
  ] as const)("an agy answer that is %s is never a pass: the existing reviewer decides", async (mode, reason) => {
    // agy says PASS in free text every time; the existing reviewer finds a tell, and that is the verdict.
    const { outcome, reviewer } = await review(mode, KO_SLOP, existingReviewer([FINDING]));
    expect(outcome.files[0]).toMatchObject({ status: "findings" });
    expect(outcome.reviewers).toMatchObject([{ model: "fixture/anthropic" }]);
    expect(outcome.judgeFallback).toContain(reason);
    expect(outcome.failedAttempts![0]).toMatchObject({ model: AGY });
    expect(reviewer.calls.map((call) => call.languages)).toEqual([false]);
    expect(passFor(ledger(), sha256(KO_SLOP))).toBeUndefined();
  });

  test("a malformed language answer from agy stops agy for the rest of the call", async () => {
    const { outcome, reviewer } = await review("bad-languages", KO_PLAIN);
    expect(outcome.files[0]).toMatchObject({ status: "pass" });
    expect(reviewer.calls.map((call) => call.languages)).toEqual([true, false]);
    expect(agyCalls()).toHaveLength(1);
    expect(passFor(ledger(), sha256(KO_PLAIN))).toMatchObject({ model: "fixture/anthropic" });
  });

  test("passes judged by agy and by the fallback are both found by the finalize-side lookup, and a changed file has none", async () => {
    const first = await review("clean", KO_PLAIN);
    const agyPass = passFor(ledger(), sha256(KO_PLAIN));
    expect(Object.keys(agyPass!).sort()).toEqual(["findings", "model", "path", "reviewId", "reviewedAt", "sha256", "type"]);
    // Same bytes again: the recorded pass is reused and no judge is called.
    const again = await review("clean", KO_PLAIN, first.reviewer);
    expect(again.outcome.files[0]).toMatchObject({ status: "already-passed" });
    expect(agyCalls()).toHaveLength(2);
    // Changed bytes have no pass until they are reviewed; here the fallback judges them.
    const changed = `${KO_PLAIN}마지막 줄을 하나 더했다.\n`;
    expect(passFor(ledger(), sha256(changed))).toBeUndefined();
    const fallback = await review("quota", changed);
    expect(fallback.outcome.files[0]).toMatchObject({ status: "pass" });
    const fallbackPass = passFor(ledger(), sha256(changed));
    expect(fallbackPass).toMatchObject({ type: "slop-pass", model: "fixture/anthropic" });
    expect(Object.keys(fallbackPass!).sort()).toEqual(Object.keys(agyPass!).sort());
  });

  test("the slop_check result text reports the fallback", async () => {
    process.env.FAKE_AGY_MODE = "quota";
    writeFileSync(join(cwd, "guide.md"), KO_PLAIN);
    const result = await executeSlopCheck({ files: ["guide.md"], authors: [AUTHOR] }, { cwd } as never, deps(existingReviewer().complete), signal);
    expect(result.isError).toBe(false);
    const body = JSON.parse(result.text) as ReviewOutcome;
    expect(body.judgeFallback).toContain("agy unavailable (quota)");
    expect(body.reviewers).toMatchObject([{ model: "fixture/anthropic" }]);
  });

  test("without a judge the existing reviewer path is untouched", async () => {
    writeFileSync(join(cwd, "guide.md"), KO_PLAIN);
    const reviewer = existingReviewer();
    const { judge: _judge, ...plain } = deps(reviewer.complete);
    const outcome = await reviewFiles(["guide.md"], undefined, plain, signal);
    expect(outcome.files[0]).toMatchObject({ status: "pass" });
    expect(outcome.judgeFallback).toBeUndefined();
    expect(reviewer.calls).toHaveLength(2);
    expect(agyCalls()).toEqual([]);
  });

  test("when the fallback reviewer fails too, the result does not claim a verdict and nothing passes", async () => {
    process.env.FAKE_AGY_MODE = "quota";
    writeFileSync(join(cwd, "guide.md"), KO_PLAIN);
    const outcome = await reviewFiles(["guide.md"], undefined, deps(async () => { throw new Error("reviewer offline"); }), signal);
    expect(outcome.files[0]).toMatchObject({ status: "error" });
    expect(outcome.reviewers).toMatchObject([{ status: "error", error: "reviewer offline" }]);
    expect(outcome.judgeFallback).toContain("1 request(s) went to the existing required reviewer (anthropic slot) instead; it gave a verdict for 0.");
    expect(passFor(ledger(), sha256(KO_PLAIN))).toBeUndefined();
  });

  test("a fallback answer about some other artifact is not counted as a verdict", async () => {
    process.env.FAKE_AGY_MODE = "quota";
    writeFileSync(join(cwd, "guide.md"), KO_PLAIN);
    const elsewhere: Complete = async (family) => ({ model: `fixture/${family}`, text: JSON.stringify({ files: [{ id: "a99", languages: ["ko"] }] }) });
    const outcome = await reviewFiles(["guide.md"], undefined, deps(elsewhere), signal);
    expect(outcome.files[0]).toMatchObject({ status: "error" });
    expect(outcome.judgeFallback).toContain("1 request(s) went to the existing required reviewer (anthropic slot) instead; it gave a verdict for 0.");
    expect(passFor(ledger(), sha256(KO_PLAIN))).toBeUndefined();
  });

  test("a refused secret path and a file that is not a visible artifact reach neither agy nor the reviewer", async () => {
    process.env.FAKE_AGY_MODE = "clean";
    writeFileSync(join(cwd, "secret-notes.md"), KO_PLAIN);
    writeFileSync(join(cwd, "helper.ts"), "export const label = 1;\n");
    const reviewer = existingReviewer();
    const outcome = await reviewFiles(["secret-notes.md", "helper.ts"], undefined, deps(reviewer.complete), signal);
    expect(outcome.files.map((file) => `${file.file}:${file.status}`).sort()).toEqual(["helper.ts:internal", "secret-notes.md:error"]);
    expect(agyCalls()).toEqual([]);
    expect(reviewer.calls).toEqual([]);
    expect(ledger()).toEqual([]);
  });

  test("a different signed-in account never receives the artifacts and the existing reviewer decides", async () => {
    process.env.FAKE_AGY_MODE = "clean";
    process.env.FAKE_AGY_ACCOUNT = "someone-else@example.com";
    writeFileSync(join(cwd, "guide.md"), KO_SLOP);
    const reviewer = existingReviewer([FINDING]);
    const outcome = await reviewFiles(["guide.md"], undefined, deps(reviewer.complete), signal);
    expect(outcome.files[0]).toMatchObject({ status: "findings" });
    expect(outcome.judgeFallback).toContain("agy unavailable (account)");
    // agy named the other account at start-up and was stopped before it read the prompt.
    expect(agyCalls()).toHaveLength(0);
    expect(passFor(ledger(), sha256(KO_SLOP))).toBeUndefined();
  });
});

describe("the registered slop_check tool takes its judge from modelRoles.slopJudge", () => {
  async function runTool(modelRoles: Record<string, string>): Promise<ReviewOutcome> {
    saved.set("OMP_SLOP_GATE_LEDGER", process.env.OMP_SLOP_GATE_LEDGER);
    process.env.OMP_SLOP_GATE_LEDGER = join(cwd, "ledger.jsonl");
    writeFileSync(join(cwd, "guide.md"), KO_PLAIN);
    let tool!: Parameters<ExtensionAPI["registerTool"]>[0];
    slopGate({ zod, registerTool: (value: typeof tool) => { tool = value; }, on: () => {} } as unknown as ExtensionAPI);
    const ctx = { cwd, agent: { kind: "main" }, models: { current: () => undefined } } as never;
    return withActiveSettings(Settings.isolated({ modelRoles }), async () => {
      const response = await tool.execute("slop-agy", { files: ["guide.md"], authors: [AUTHOR] } as never, signal, undefined, ctx);
      const text = response.content[0];
      if (text?.type !== "text") throw new Error("slop_check did not return text");
      return JSON.parse(text.text) as ReviewOutcome;
    });
  }

  test("an agy/<model> selector sends every request to exactly that model", async () => {
    process.env.FAKE_AGY_MODE = "clean";
    const result = await runTool({ slopJudge: "agy/fixture-alternate", agyAccount: ACCOUNT });
    expect(agyCalls().map((call) => call.args[call.args.indexOf("--model") + 1])).toEqual(["fixture-alternate", "fixture-alternate"]);
    expect(result.files[0]).toMatchObject({ status: "pass" });
    expect(passFor(ledger(), sha256(KO_PLAIN))).toMatchObject({ model: "agy/fixture-alternate" });
  });

  test("without modelRoles.agyAccount the agy judge is never started and the existing lane is asked", async () => {
    process.env.FAKE_AGY_MODE = "clean";
    const result = await runTool({ slopJudge: "agy/fixture-alternate" });
    expect(agyCalls()).toEqual([]);
    expect(result.judgeFallback).toContain("agy unavailable (account)");
    expect(passFor(ledger(), sha256(KO_PLAIN))).toBeUndefined();
  });

  test.each([
    ["no slopJudge role", {}],
    ["an empty slopJudge (the mirror default)", { slopJudge: "" }],
    ["a provider selector in slopJudge", { slopJudge: "openai-codex/gpt-6.3-astra" }],
  ] as const)("%s never starts agy: only the existing reviewer lane is asked", async (_name, modelRoles) => {
    process.env.FAKE_AGY_MODE = "clean";
    const result = await runTool({ ...modelRoles });
    expect(agyCalls()).toEqual([]);
    // The reviewer slots are not configured in this fixture, so the existing lane reports its own error and nothing passes.
    expect(result.files[0]).toMatchObject({ status: "error" });
    expect(result.reviewers).toMatchObject([{ family: "anthropic", status: "error" }]);
    expect(result.judgeFallback).toBeUndefined();
    expect(passFor(ledger(), sha256(KO_PLAIN))).toBeUndefined();
  });
});
