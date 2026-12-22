import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import * as zod from "@oh-my-pi/omptype/zod";
import { AuthStorage, ModelRegistry, type ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { findScopedSettings, Settings, withActiveSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createExtensionModelQuery } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/model-api";
import type { ReviewOutcome } from "../slop-gate/review";
import slopGate, { executeSlopCheck, WARNING_TYPE } from "../slop-gate";
import { spawnExec } from "../lib/cross-review";
import { appendSlopRecord, candidatesOf, classify, loadSlopConfig, mergeGateBlobs, middleDotLines, passFor, readSlopRecords, runSlopGate, sha256, SlopGateRefusal, trackable } from "../lib/slop-gate";
import { htmlText, jsonStrings, literalStrings, pythonPath, extractVisible } from "../slop-gate/extract";
import { headExtracted } from "../slop-gate/delta";
import { buildReviewRequest, MAX_BATCH_CHARS, MAX_FILE_CHARS, MAX_PARALLEL_BATCHES, parseAnswer, resolveFiles, reviewFiles, resolveFindings, segmentText, SPLIT_CHARS, type Complete, type SlopDeps } from "../slop-gate/review";
import { ReviewerCallError } from "../lib/cross-review";

// 모델은 가짜다(결정론). 심사 흐름·원장·추적은 실제 코드가 실제 파일로 돈다.

// Scratch dirs that must count as "outside cwd, not scratch": the home dir, unless the sandbox puts it under /tmp, makes it read-only or runs from it (then /var/tmp).
const outsideBase = (): string => {
  for (const base of [homedir(), "/var/tmp"]) {
    try {
      const rel = relative(join(import.meta.dir, "..", "..", "..", "..", ".."), base);
      if (!rel.startsWith("..") || isAbsolute(rel)) continue; // inside the checkout would not be "outside"
      if (!trackable(join(base, "x.md"), "/nowhere")) continue; // home under /tmp is scratch to the gate
      accessSync(base, constants.W_OK);
      return base;
    } catch { /* next candidate */ }
  }
  throw new Error("no writable directory outside cwd that the slop gate treats as a deliverable location");
};
const roots: string[] = [];
// 마크다운은 선언이 없으면 대상이 아니다(2026-10-29). 이 파일의 흐름 검사는 md 본문을 심사 대상으로 쓰므로 scratch마다 md를 visible로 선언한다. 기본 제외는 slop-visible.test.ts가 본다.
const DECLARE_MD = JSON.stringify({ visible: ["*.md", "**/*.md"] });
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "slop-gate-test-"));
  writeFileSync(join(dir, ".slop-gate.json"), DECLARE_MD);
  roots.push(dir);
  return dir;
};
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); delete process.env.OMP_SLOP_GATE_LEDGER; });

const signal = new AbortController().signal;
const KO_SLOP = "이 도구는 혁신적인 솔루션입니다. 결론적으로, 지속가능한 효과적인 경험을 제공합니다. 다양한 사용자에게 핵심적인 가치를 제공하는 셈이다.\n";
const KO_PLAIN = "저장 버튼을 누르면 파일이 내려받기 폴더에 들어간다.\n한 번 더 누르면 같은 이름 뒤에 번호가 붙는다. 실패하면 빨간 줄로 이유를 보여 준다.\n";

/**
 * 호출을 세는 가짜 reviewer. answer는 프롬프트(<artifact id=…>)와 reviewer 자리(lane)를 보고 만든다. calls는 reviewer로 간
 * 프롬프트, all은 모든 호출이다. per는 자리별로 실패·다른 답을 강제할 때 쓴다.
 */
function fakeReviewer(answer: (ids: string[], prompt: string, family: string) => unknown, per: Record<string, "throw" | "junk"> = {}) {
  const calls: string[] = [];
  const all: { family: string; system: string; prompt: string }[] = [];
  const complete: Complete = async (family, system, prompt) => {
    all.push({ family, system, prompt });
    calls.push(prompt);
    if (per[family] === "throw") throw new Error(`${family} outage`);
    if (per[family] === "junk") return { model: `fixture/${family}`, text: "looks fine to me" };
    const ids = [...prompt.matchAll(/<artifact id="(a\d+)"/g)].map((match) => match[1]!);
    return { model: `fixture/${family}`, text: JSON.stringify(answer(ids, prompt, family)) };
  };
  return { calls, all, complete };
}
// A non-Anthropic author keeps the Opus (anthropic) lane as the required judge in the flow tests below.
const AUTHOR = "openai-codex/fixture-author";
const clean = (ids: string[]) => ({ files: ids.map((id) => ({ id, findings: [] })) });
const dirty = (ids: string[]) => ({ files: ids.map((id) => ({ id, findings: [{ quote: "혁신적인 솔루션", rule: "humanizer:14 AI 어휘", fix: "무엇을 하는지 구체적으로 쓴다" }] })) });

/**
 * 언어 판별 요청(답 모양에 "languages"가 있는 system)에만 답하는 가짜: 한글은 ko, 라틴 낱말은 en, 한자·가나는 zh로 본다. 심사 요청은 그대로 넘기므로
 * 이 파일의 가짜 reviewer·호출 수는 예전처럼 심사 호출만 센다. 판별 실패·미지원 언어는 slop-language.test.ts가 본다.
 */
const withLanguages = (complete: Complete): Complete => async (family, system, prompt, signal) => {
  if (!system.includes('"languages"')) return complete(family, system, prompt, signal);
  const files = [...prompt.matchAll(/<artifact id="([^"]+)"[^>]*>\n([\s\S]*?)\n<\/artifact>/g)].map(([, id, body]) => ({ id, languages: [/[가-힣]/.test(body!) && "ko", /[A-Za-z]{2,}/.test(body!) && "en", /[\u3040-\u30ff\u4e00-\u9fff]/.test(body!) && "zh"].filter(Boolean) }));
  return { model: `fixture/${family}`, text: JSON.stringify({ files }) };
};

/** slop_check를 부른 것과 같은 fixture. 대상 판정(classify)은 실제 코드가 한다: scratch의 .md는 공개 선언 없이도 보이는 산출물이다. */
function deps(cwd: string, complete: Complete, extra: Partial<SlopDeps> = {}): SlopDeps {
  return { cwd, ledgerPath: join(cwd, "ledger.jsonl"), complete: withLanguages(complete), mainModel: AUTHOR, head: async () => undefined, ...extra };
}

describe("one cross-family judge through registered slop_check", () => {
  const OPUS = "anthropic/claude-opus-5-5";
  const ASTRA = "openai-codex/gpt-6.3-astra";
  const SOL = "openai-codex/gpt-6.2-sol";
  type Scenario = "clean" | "opus-error" | "opus-finding";

  async function run(author: string, scenario: Scenario) {
    const cwd = scratch();
    const ledger = join(cwd, "ledger.jsonl");
    writeFileSync(join(cwd, "a.md"), KO_SLOP);
    process.env.OMP_SLOP_GATE_LEDGER = ledger;
    const hits: string[] = [];
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      const provider = new URL(request.url).pathname.split("/")[1];
      const body = await request.json() as { model: string; messages: { role: string; content: string | { text?: string }[] }[] };
      const name = `${provider}/${body.model}`;
      const identifying = JSON.stringify(body.messages[0]).includes("languages");
      hits.push(`${identifying ? "language" : "review"}:${name}`);
      const user = body.messages.find((message) => message.role === "user")?.content;
      const prompt = typeof user === "string" ? user : user?.map((part) => part.text ?? "").join("") ?? "";
      const ids = [...prompt.matchAll(/<artifact id="([^"]+)"/g)].map((match) => match[1]!);
      if (!identifying && name === OPUS && scenario === "opus-error") {
        return Response.json({ error: { message: "scripted outage", code: 400 } }, { status: 400 });
      }
      const answer = identifying ? { files: ids.map((id) => ({ id, languages: ["ko"] })) }
        : name === OPUS && scenario === "opus-finding" ? dirty(ids) : clean(ids);
      const content = JSON.stringify(answer);
      const base = { id: "scripted", object: "chat.completion.chunk", created: 0, model: body.model };
      return new Response([
        { ...base, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    } });
    try {
      const registry = new ModelRegistry(await AuthStorage.create(join(cwd, "agent.db")), join(cwd, "models.yml"));
      for (const selector of [OPUS, ASTRA]) {
        const [provider, id] = selector.split("/") as [string, string];
        registry.registerProvider(provider, { baseUrl: `http://127.0.0.1:${server.port}/${provider}/v1`, apiKey: "test", api: "openai-completions", models: [
          { id, name: id, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192 },
        ] });
      }
      const settings = Settings.isolated({ modelRoles: { crossReviewOpenAI: ASTRA, crossReviewAnthropic: OPUS } });
      return await withActiveSettings(settings, async () => {
        const model = registry.find("anthropic", "claude-opus-5-5");
        const ctx = { cwd, agent: { kind: "main" }, model, modelRegistry: registry,
          models: createExtensionModelQuery(registry, findScopedSettings(cwd), () => model),
          sessionManager: { getSessionId: () => "slop-smoke", getLeafId: () => null } } as never;
        let tool!: Parameters<ExtensionAPI["registerTool"]>[0];
        slopGate({ zod, registerTool: (value: typeof tool) => { tool = value; }, on: () => {} } as unknown as ExtensionAPI);
        const response = await tool.execute("slop-smoke", { files: ["a.md"], authors: [author] } as never, signal, undefined, ctx);
        const text = response.content[0];
        if (text?.type !== "text") throw new Error("slop_check did not return text");
        const result = JSON.parse(text.text) as ReviewOutcome;
        return { hits, result, records: readSlopRecords(ledger), toolError: response.isError ?? false };
      });
    } finally {
      server.stop(true);
    }
  }
  // Each case drives a local provider and an agent database end to end; under host load (load avg ~11, 2026-11-29)
  // the Bun default 5 s fired at 5.5 s although the case takes <1 s alone. 30 s is a failure cap, not a latency assertion.
  const SESSION_CAP_MS = 30_000;

  // 2026-11-19 user decision: Opus never judges text an Anthropic model wrote; the OpenAI slot does. Other authors keep Opus.
  test.each([[OPUS, ASTRA], [SOL, OPUS]])("author %s uses only %s for language and review", async (author, judge) => {
    const { hits, result, records, toolError } = await run(author, "clean");
    expect(hits).toEqual([`language:${judge}`, `review:${judge}`]);
    expect(toolError).toBe(false);
    expect(result.authors).toEqual([author]);
    expect(result.files[0]).toMatchObject({ status: "pass", findings: [] });
    expect(result.reviewers).toMatchObject([{ model: judge, status: "ok" }]);
    expect(records.find((record) => record.type === "slop-pass")?.model).toBe(judge);
    expect(records.find((record) => record.type === "slop-review")).toMatchObject({ model: judge, reviewers: [{ model: judge, status: "ok" }] });
  }, SESSION_CAP_MS);
  test.each(["opus-error", "opus-finding"] as const)("the required judge alone controls the pass: %s", async (scenario) => {
    const { hits, result, records, toolError } = await run(SOL, scenario);
    expect(hits).toEqual([`language:${OPUS}`, `review:${OPUS}`]);
    expect(toolError).toBe(scenario === "opus-error");
    expect(result.files[0]).toMatchObject({ status: scenario === "opus-error" ? "error" : "findings" });
    expect(records.some((record) => record.type === "slop-pass")).toBe(false);
  }, SESSION_CAP_MS);
});

describe("classify: 보이는 산출물과 내부·코드", () => {
  test.each([
    "site/index.html", "deck.pptx", "보고서.docx", "sheet.xlsx", "manual.pdf", "공문.hwpx",
    "lib/i18n/messages/ko.json", "lib/i18n/messages/en.ts", "reports/월간.csv", "Tools/X/doc/manual.pdf", "app/doc/intro.html", "src/lang/ko.json", "web/l10n/en.yaml", "app/translations/fr.po", "src/locales/en.ts", "src/i18n/en.ts", "src/lang/ko.js", "src/i18n/en/index.ts", "lib/i18n/registry.ts", "/home/user/app/locale/ko.json", "i18n/ko.json", "/mnt/c/Users/user/Downloads/보고서.docx", "/mnt/d/Users/x/Desktop/a.csv",
  ])("보이는 산출물: %s", (path) => { expect(classify(path).visible).toBe(true); });

  test.each([
    "HANDOFF.md", "doc/README.md", "doc/history/2026/10/26-slop-gate/maker-SlopGate.md", "Tools/X/doc/history/2026/10/a/main.md",
    "Tools/OMP_Global_Config/agent/rules/subagent.md", "Tools/OMP_Global_Config/agent/skills/humanizer/README.md", "Tools/OMP_Global_Config/agent/sop/maker.md",
    "AGENTS.md", "Tools/OMP_Global_Config/agent/RULES.md", "Tools/OMP_Global_Config/agent/prompt-copies/RULES.en.md",
    "src/app.ts", "src/messages/en.ts", "lib/api-credits.d.ts", "lib/api-credits.test.mjs", "tests/fixtures/page.html", "node_modules/x/README.md", "dist/index.html",
    "data/prices.csv", "run.log", "/tmp/scratch.md", "/mnt/c/Users/user/AppData/Local/x/node_modules/a.md",
    "README.md", "CHANGELOG.md", "docs/guide/setup.md", "notes/guide.md", "doc/guide.md", "guide/설치.mdx", "/mnt/c/Users/user/Documents/안내.md",
  ])("내부·코드·생성물·데이터: %s", (path) => { expect(classify(path).visible).toBe(false); });

  test("프로젝트 설정은 보이는 산출물을 더하기만 하고, ignore 키는 읽지도 않는다", () => {
    const cwd = scratch();
    writeFileSync(join(cwd, ".slop-gate.json"), JSON.stringify({ visible: ["data/*.csv"], ignore: ["docs/**"] }));
    const config = loadSlopConfig(cwd);
    expect(config).toEqual({ visible: ["data/*.csv"] });
    expect(classify("data/prices.csv", config).visible).toBe(true);
    expect(classify("data/prices.csv").visible).toBe(false);
    expect(classify("docs/guide.md", config).visible).toBe(false);
    expect(classify("docs/guide.md", { visible: ["docs/*.md"] }).visible).toBe(true);
  });

  test("점검 대상 경로: cwd 안, 또는 cwd 밖이어도 시스템 영역이 아닌 절대 경로. 시스템·임시·내부·캐시·의존성은 아니다", () => {
    const cwd = "/home/user/work";
    const home = homedir();
    for (const path of [`${cwd}/a.md`, "/home/user/Documents/보고서.docx", "/mnt/c/Users/user/Desktop/a.pptx", "/mnt/d/보고/월간.xlsx", "/srv/deliverables/report.pdf", "/media/shared/report.pdf", "/data/customer/report.pdf", "/opt/customer/report.pdf", "/var/www/a.md", "/usr/share/nginx/html/index.html", "/var/tmp/customer-report.pdf"]) expect(trackable(path, cwd)).toBe(true);
    for (const path of ["/tmp/a.md", `${home}/.omp/agent/a.md`, `${home}/.cache/x/a.md`, `${home}/proj/node_modules/x/a.md`, `${home}/proj/.git/a.md`, "/etc/a.md", "/usr/lib/a.md", "/var/log/a.md", "/proc/1/a.md"]) expect(trackable(path, cwd)).toBe(false);
  });

  test("slop_check 대상 해석은 같은 규칙이다: 홈 아래 cwd 밖 파일은 받고 /tmp 밖 파일은 거절한다", () => {
    const dir = mkdtempSync(join(outsideBase(), ".slop-gate-test-"));
    roots.push(dir);
    writeFileSync(join(dir, "out.md"), KO_PLAIN);
    const cwd = scratch();
    expect(resolveFiles([join(dir, "out.md")], join(outsideBase(), "nowhere-cwd")).ok).toHaveLength(1);
    const outsideTmp = join(scratch(), "x.md");
    writeFileSync(outsideTmp, KO_PLAIN);
    const refused = resolveFiles([outsideTmp], join(outsideBase(), "nowhere-cwd"));
    expect(refused.ok).toHaveLength(0);
    expect(refused.errors[0]!.error).toContain("outside the session cwd");
    expect(cwd).toBeTruthy();
  });

  test("게이트 blob 합치기: cross-review가 본 코드 blob은 그대로 두고, 빈 곳만 채우며, 둘 다 본 파일의 blob이 다르면 거절한다", () => {
    const slop = { checked: true, artifacts: [{ path: "README.md", sha256: "h" }], gateBlobs: { "README.md": "b-readme", "src/a.ts": "b-slop-view", "src/other.ts": "b-other" } };
    const crossReview = { "src/a.ts": "b-reviewed", "src/other.ts": "b-other", "README.md": "b-readme" };
    expect(mergeGateBlobs(crossReview, slop)).toEqual({ "README.md": "b-readme", "src/a.ts": "b-reviewed", "src/other.ts": "b-other" });
    expect(mergeGateBlobs(undefined, slop)).toEqual(slop.gateBlobs);
    expect(mergeGateBlobs(crossReview, { checked: true, artifacts: [] })).toBe(crossReview);
    expect(() => mergeGateBlobs({ ...crossReview, "README.md": "b-older" }, slop)).toThrow(SlopGateRefusal);
  });
});

describe("심사와 통과 기록", () => {
  test("finding이 있으면 통과가 없고, 고친 새 내용이 깨끗하면 그 내용에 통과가 기록된다", async () => {
    const cwd = scratch();
    const file = join(cwd, "guide.md");
    writeFileSync(file, KO_SLOP);
    const reviewer = fakeReviewer((ids) => dirty(ids));
    const first = await reviewFiles(["guide.md"], undefined, deps(cwd, reviewer.complete), signal);
    expect(first.files[0]).toMatchObject({ file: "guide.md", status: "findings" });
    expect(first.files[0]!.findings![0]).toMatchObject({ id: "R-ANT-1", file: "guide.md", quote: "혁신적인 솔루션", rule: "humanizer:14 AI 어휘", quoteFound: true, reviewer: "anthropic" });
    expect(first.files[0]!.findings!.map((finding) => finding.id)).toEqual(["R-ANT-1"]);
    expect(passFor(readSlopRecords(join(cwd, "ledger.jsonl")), sha256(KO_SLOP))).toBeUndefined();
    // 규칙 본문이 그대로 실린다(의역 없음).
    expect(reviewer.all[0]!.system).toContain("humanizer: 한국어 AI 작문 패턴 감지 및 교정기");

    writeFileSync(file, KO_PLAIN);
    const second = await reviewFiles(["guide.md"], undefined, deps(cwd, fakeReviewer(clean).complete), signal);
    expect(second.files[0]).toMatchObject({ status: "pass", sha256: sha256(KO_PLAIN) });
    expect(passFor(readSlopRecords(join(cwd, "ledger.jsonl")), sha256(KO_PLAIN))).toMatchObject({ model: "fixture/anthropic", findings: [] });
  });

  test("통과한 내용은 모델을 다시 부르지 않고, 한 바이트만 바뀌어도 새로 심사한다", async () => {
    const cwd = scratch();
    const file = join(cwd, "guide.md");
    writeFileSync(file, KO_PLAIN);
    const reviewer = fakeReviewer(clean);
    await reviewFiles(["guide.md"], undefined, deps(cwd, reviewer.complete), signal);
    expect(reviewer.calls).toHaveLength(1);
    const again = await reviewFiles(["guide.md"], undefined, deps(cwd, reviewer.complete), signal);
    expect(again.files[0]!.status).toBe("already-passed");
    expect(reviewer.calls).toHaveLength(1);
    writeFileSync(file, `${KO_PLAIN} `);
    const changed = await reviewFiles(["guide.md"], undefined, deps(cwd, reviewer.complete), signal);
    expect(changed.files[0]!.status).toBe("pass");
    expect(reviewer.calls).toHaveLength(2);
  });

  test("여러 파일은 한 호출에 묶고, 고친 파일을 다시 심사할 때는 이전 finding을 함께 보낸다", async () => {
    const cwd = scratch();
    writeFileSync(join(cwd, "a.md"), KO_SLOP);
    writeFileSync(join(cwd, "b.md"), KO_PLAIN);
    const reviewer = fakeReviewer((ids, prompt) => ({
      files: ids.map((id) => ({ id, findings: id === "a1" && !prompt.includes("<previous-round") ? dirty([id]).files[0]!.findings : [] })),
    }));
    const first = await reviewFiles(["a.md", "b.md"], undefined, deps(cwd, reviewer.complete), signal);
    expect(reviewer.calls).toHaveLength(1);
    expect(first.files.map((file) => file.status).sort()).toEqual(["findings", "pass"]);
    writeFileSync(join(cwd, "a.md"), `${KO_SLOP}한 줄을 더 고쳤다.\n`);
    await reviewFiles(["a.md"], undefined, deps(cwd, reviewer.complete), signal);
    expect(reviewer.calls[1]).toContain("<previous-round");
    expect(reviewer.calls[1]).toContain("R-ANT-1 humanizer:14 AI 어휘");
  });

  test("추출·모델·해석 실패와 빠진 파일은 통과가 아니다", async () => {
    const cwd = scratch();
    writeFileSync(join(cwd, "a.md"), KO_PLAIN);
    writeFileSync(join(cwd, "empty.md"), "   \n");
    const failing = await reviewFiles(["a.md"], undefined, deps(cwd, async () => { throw new Error("outage"); }), signal);
    expect(failing.files[0]).toMatchObject({ status: "error" });
    expect(failing.files[0]!.error).toContain("outage");
    const junk = await reviewFiles(["a.md"], undefined, deps(cwd, async () => ({ model: "m", text: "looks fine to me" })), signal);
    expect(junk.files[0]!.status).toBe("error");
    const skipped = await reviewFiles(["a.md"], undefined, deps(cwd, async () => ({ model: "m", text: "{\"files\":[]}" })), signal);
    expect(skipped.files[0]!.error).toContain("skipped");
    const empty = await reviewFiles(["empty.md"], undefined, deps(cwd, fakeReviewer(clean).complete), signal);
    expect(empty.files[0]!.error).toContain("no extractable text");
    expect(readSlopRecords(join(cwd, "ledger.jsonl")).filter((record) => record.type === "slop-pass")).toEqual([]);
  });

  test("cwd 밖·없는 파일·비밀 경로는 모델에 보내지 않고 거절한다", async () => {
    const cwd = scratch();
    const outside = join(scratch(), "x.md");
    writeFileSync(outside, KO_PLAIN);
    writeFileSync(join(cwd, "secret-notes.md"), KO_PLAIN);
    const reviewer = fakeReviewer(clean);
    const result = await reviewFiles([outside, "missing.md", "secret-notes.md"], undefined, deps(cwd, reviewer.complete), signal);
    expect(result.files.map((file) => file.status)).toEqual(["error", "error", "error"]);
    expect(reviewer.calls).toHaveLength(0);
  });

  test("비밀 이름 검사는 파일 이름에만 건다: 기록 폴더 이름의 token·auth로 보고서를 거절하지 않는다", async () => {
    const cwd = scratch();
    mkdirSync(join(cwd, "29-token-saving"));
    writeFileSync(join(cwd, "29-token-saving", "report.md"), KO_PLAIN);
    writeFileSync(join(cwd, "29-token-saving", "api-key.md"), KO_PLAIN);
    const reviewer = fakeReviewer(clean);
    const result = await reviewFiles(["29-token-saving/report.md", "29-token-saving/api-key.md"], undefined, deps(cwd, reviewer.complete), signal);
    const status = Object.fromEntries(result.files.map((file) => [file.file, file]));
    expect(status["29-token-saving/report.md"]!.status).toBe("pass");
    expect(status["29-token-saving/api-key.md"]!.error).toBe("secret-looking path excluded");
  });
});

describe("required reviewer and historical findings", () => {
  const write = (cwd: string) => writeFileSync(join(cwd, "a.md"), KO_PLAIN);

  test("필수 reviewer의 실패·해석 불가는 통과가 아니다", async () => {
    const cwd = scratch();
    write(cwd);
    for (const mode of ["throw", "junk"] as const) {
      const out = await reviewFiles(["a.md"], undefined, deps(cwd, fakeReviewer(clean, { anthropic: mode }).complete), signal);
      expect(out.files[0]!.status).toBe("error");
      expect(out.files[0]!.error).toContain("required reviewer (anthropic)");
    }
    expect(readSlopRecords(join(cwd, "ledger.jsonl")).some((record) => record.type === "slop-pass")).toBe(false);
  });

  test("옛 원장의 google 자문 finding(R-GGL-n)도 바꾸지 않고 같은 resolve로 닫는다", async () => {
    const cwd = scratch();
    write(cwd);
    const out = await reviewFiles(["a.md"], undefined, deps(cwd, fakeReviewer(dirty).complete), signal);
    const ledger = join(cwd, "ledger.jsonl");
    writeFileSync(ledger, readFileSync(ledger, "utf8").replaceAll('"family":"anthropic"', '"family":"google"').replaceAll('"reviewer":"anthropic"', '"reviewer":"google"').replaceAll("R-ANT-1", "R-GGL-1"));
    expect(resolveFindings(out.reviewId!, [{ id: "R-ANT-1", status: "refuted", evidence: "공식 상품명 인용이라 바꿀 수 없다" }], deps(cwd, fakeReviewer(clean).complete))).toMatchObject({ passed: [], open: ["R-GGL-1"], rejected: [{ id: "R-ANT-1" }] });
    const closed = resolveFindings(out.reviewId!, [{ id: "R-GGL-1", status: "refuted", evidence: "공식 상품명 인용이라 바꿀 수 없다" }], deps(cwd, fakeReviewer(clean).complete));
    expect(closed.passed).toEqual([join(cwd, "a.md")]);
  });
});

describe("delta 심사: git이 추적하는 파일은 HEAD 대비 바뀐 글만", () => {
  const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  const OLD = "## 0.1.0\n\n이 도구는 혁신적인 솔루션입니다. 결론적으로 지속가능한 효과적인 경험을 제공합니다.\n\n## 0.0.9\n\n저장 버튼이 생겼다.\n";
  function repo(): string {
    const cwd = scratch();
    git(cwd, "init", "-q");
    writeFileSync(join(cwd, "CHANGELOG.md"), OLD);
    writeFileSync(join(cwd, ".publicignore"), "# 미러 저장소: 지우는 경로 없음\n");
    git(cwd, "add", ".");
    git(cwd, "commit", "-qm", "base");
    return cwd;
  }
  const real = (cwd: string, complete: Complete) => deps(cwd, complete, { head: undefined });
  const shownTo = (reviewer: ReturnType<typeof fakeReviewer>) => reviewer.calls[0]!.slice(reviewer.calls[0]!.indexOf("<artifact id="));

  test("HEAD부터 있던 슬롭 문장은 보내지 않고, 깨끗한 줄만 더하면 통과한다", async () => {
    const cwd = repo();
    writeFileSync(join(cwd, "CHANGELOG.md"), `## 0.2.0\n\n목록 정렬 기준을 이름순으로 바꿨다.\n\n${OLD}`);
    const reviewer = fakeReviewer(clean);
    const out = await reviewFiles(["CHANGELOG.md"], undefined, real(cwd, reviewer.complete), signal);
    const shown = shownTo(reviewer);
    expect(shown).toContain("+ 목록 정렬 기준을 이름순으로 바꿨다.");
    expect(shown).toContain('scope="delta(');
    expect(shown).not.toContain("혁신적인 솔루션");
    expect(out.files[0]).toMatchObject({ status: "pass", sha256: sha256(readFileSync(join(cwd, "CHANGELOG.md"))) });
    expect(out.files[0]!.scope).toStartWith("delta(");
  });

  test("추가한 줄의 슬롭은 심사하고, 그 finding은 전체 파일이 아닌 delta 줄을 가리킨다", async () => {
    const cwd = repo();
    writeFileSync(join(cwd, "CHANGELOG.md"), `## 0.2.0\n\n새 기능은 혁신적인 솔루션을 제공한다.\n\n${OLD}`);
    const reviewer = fakeReviewer((ids) => dirty(ids));
    const out = await reviewFiles(["CHANGELOG.md"], undefined, real(cwd, reviewer.complete), signal);
    expect(shownTo(reviewer)).toContain("+ 새 기능은 혁신적인 솔루션을 제공한다.");
    expect(out.files[0]!.status).toBe("findings");
  });

  test("삭제·이동뿐이면 모델을 부르지 않고 통과하며, 추적하지 않는 파일은 전체를 본다", async () => {
    const cwd = repo();
    writeFileSync(join(cwd, "CHANGELOG.md"), "## 0.0.9\n\n저장 버튼이 생겼다.\n");
    const reviewer = fakeReviewer(clean);
    const removed = await reviewFiles(["CHANGELOG.md"], undefined, real(cwd, reviewer.complete), signal);
    expect(removed.files[0]).toMatchObject({ status: "pass" });
    expect(reviewer.all).toHaveLength(0);
    writeFileSync(join(cwd, "NEW.md"), OLD);
    await reviewFiles(["NEW.md"], undefined, real(cwd, reviewer.complete), signal);
    expect(shownTo(reviewer)).toContain("혁신적인 솔루션");
    expect(shownTo(reviewer)).toContain('scope="whole"');
  });
});

describe("resolve: 반박으로만 닫고, 심사한 바이트에서만 통과", () => {
  async function reviewed(cwd: string) {
    writeFileSync(join(cwd, "a.md"), KO_SLOP);
    const out = await reviewFiles(["a.md"], undefined, deps(cwd, fakeReviewer(dirty).complete), signal);
    return { reviewId: out.reviewId!, id: out.files[0]!.findings![0]!.id };
  }

  test("모든 finding을 근거와 함께 반박하고 파일이 그대로면 통과가 기록된다", async () => {
    const cwd = scratch();
    const { reviewId, id } = await reviewed(cwd);
    const result = resolveFindings(reviewId, [{ id, status: "refuted", evidence: "공식 상품명을 그대로 인용한 문장이라 고칠 수 없다" }], deps(cwd, async () => { throw new Error("no model"); }));
    expect(result).toMatchObject({ passed: [join(cwd, "a.md")], open: [], stale: [], rejected: [] });
    expect(passFor(readSlopRecords(join(cwd, "ledger.jsonl")), sha256(KO_SLOP))?.findings).toMatchObject([{ id, status: "refuted" }]);
  });

  test("fixed·limit 선언, 근거 없는 반박, 모르는 id는 거절되고 통과가 없다", async () => {
    const cwd = scratch();
    const { reviewId, id } = await reviewed(cwd);
    const result = resolveFindings(reviewId, [
      { id, status: "fixed", evidence: "고쳤다고 주장하는 긴 문장입니다" },
      { id, status: "limit", evidence: "한계로 받아들이는 긴 문장입니다" },
      { id, status: "refuted", evidence: "짧다" },
      { id: "F999", status: "refuted", evidence: "그런 finding은 이 심사에 없다고 해도" },
    ], deps(cwd, async () => { throw new Error("no model"); }));
    expect(result.rejected.map((item) => item.id)).toEqual([id, id, id, "F999"]);
    expect(result.passed).toEqual([]);
    expect(result.open).toEqual([id]);
    expect(readSlopRecords(join(cwd, "ledger.jsonl")).some((record) => record.type === "slop-pass")).toBe(false);
  });

  test("반박한 뒤 파일이 바뀌었으면 통과가 아니고 새 심사를 요구한다", async () => {
    const cwd = scratch();
    const { reviewId, id } = await reviewed(cwd);
    writeFileSync(join(cwd, "a.md"), KO_PLAIN);
    const result = resolveFindings(reviewId, [{ id, status: "refuted", evidence: "공식 상품명을 그대로 인용한 문장이다" }], deps(cwd, async () => { throw new Error("no model"); }));
    expect(result.stale).toEqual([join(cwd, "a.md")]);
    expect(result.passed).toEqual([]);
  });

  test("slop_check resolve는 subagent 세션에서 거절된다", async () => {
    const cwd = scratch();
    const { reviewId, id } = await reviewed(cwd);
    const result = await executeSlopCheck({ action: "resolve", reviewId, resolutions: [{ id, status: "refuted", evidence: "근거를 적은 긴 문장입니다" }] }, { agent: { kind: "sub" }, cwd } as never, deps(cwd, fakeReviewer(clean).complete), signal);
    expect(result).toMatchObject({ isError: false, details: { refused: { by: "slop-gate" } } });
    expect(result.text).toStartWith("[refused by slop-gate] Not executed.\nslop_check resolve is Main-only");
    expect(readSlopRecords(join(cwd, "ledger.jsonl")).map((record) => record.type)).toEqual(["slop-review"]);
  });

  test("slop_check refuses a missing file without calling the reviewer or recording a pass", async () => {
    const cwd = scratch();
    const ai = fakeReviewer(clean);
    const result = await executeSlopCheck({ files: ["missing.md"] }, { cwd }, deps(cwd, ai.complete), signal);
    expect(result).toMatchObject({ isError: false, details: { refused: { by: "slop-gate" } } });
    expect(result.text).toStartWith("[refused by slop-gate] Not executed.\n");
    expect(result.text).toContain("file not found");
    expect(ai.calls).toEqual([]);
    expect(readSlopRecords(join(cwd, "ledger.jsonl"))).toEqual([]);
  });

  test("an entirely refused/cached slop batch does not rerun work or report a tool error", async () => {
    const cwd = scratch();
    const file = join(cwd, "page.html");
    writeFileSync(file, KO_PLAIN);
    const ai = fakeReviewer(clean);
    const options = deps(cwd, ai.complete);
    appendSlopRecord(options.ledgerPath, { type: "slop-pass", path: file, sha256: sha256(KO_PLAIN), reviewedAt: new Date().toISOString(), model: AUTHOR, reviewId: "fixture", findings: [] });
    const result = await executeSlopCheck({ files: ["missing.html", "page.html"] }, { cwd }, options, signal);
    expect(result).toMatchObject({ isError: false, details: { refused: { by: "slop-gate" } } });
    expect(result.text).toContain('"status": "already-passed"');
    expect(result.text).toContain("file not found");
    expect(ai.calls).toEqual([]);
    expect(readSlopRecords(options.ledgerPath)).toHaveLength(1);
  });

  test("a partially executed slop batch is an error without labelling the whole call unexecuted", async () => {
    const cwd = scratch();
    writeFileSync(join(cwd, "page.html"), `<p>${KO_PLAIN}</p>`);
    const ai = fakeReviewer(clean);
    const result = await executeSlopCheck({ files: ["missing.html", "page.html"] }, { cwd }, deps(cwd, ai.complete), signal);
    expect(result.isError).toBe(true);
    expect(result.details?.refused).toBeUndefined();
    expect(JSON.parse(result.text).files).toMatchObject([
      { file: "missing.html", refused: true, error: expect.stringContaining("file not found") },
      { file: "page.html", status: "pass" },
    ]);
    expect(ai.calls).toHaveLength(1);
  });

  test("a Git baseline read error cannot become a whole-file review or pass", async () => {
    const cwd = scratch();
    writeFileSync(join(cwd, "page.html"), `<p>${KO_PLAIN}</p>`);
    const ai = fakeReviewer(clean);
    const options = deps(cwd, ai.complete, { head: async () => { throw new Error("fixture: Git I/O failure"); } });
    const result = await executeSlopCheck({ files: ["page.html"] }, { cwd }, options, signal);
    expect(result.isError).toBe(true);
    expect(result.details?.refused).toBeUndefined();
    expect(result.text).toContain("fixture: Git I/O failure");
    expect(ai.calls).toHaveLength(0);
    expect(readSlopRecords(options.ledgerPath)).toEqual([]);
  });

  test("an untracked replacement of a staged deletion gets a whole-file review", async () => {
    const cwd = scratch();
    writeFileSync(join(cwd, "page.html"), `<p>${KO_PLAIN}</p>`);
    for (const args of [
      ["init", "-q"], ["add", "page.html"],
      ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base"],
      ["rm", "--cached", "--", "page.html"],
    ]) expect(spawnSync("git", args, { cwd }).status).toBe(0);
    const reviewer = fakeReviewer(clean);
    const result = await executeSlopCheck({ files: ["page.html"] }, { cwd }, deps(cwd, reviewer.complete, { head: undefined }), signal);
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.text).files).toMatchObject([{ file: "page.html", status: "pass", scope: "whole" }]);
    expect(reviewer.calls).toHaveLength(1);
  });

  test.skipIf(process.platform !== "linux" || !existsSync("/dev/shm"))("Git discovery at a mount boundary has no HEAD baseline", async () => {
    const cwd = mkdtempSync("/dev/shm/slop-mount-");
    roots.push(cwd);
    const path = join(cwd, "page.html");
    writeFileSync(path, "<p>Not in Git</p>");
    const probe = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, env: { ...process.env, LC_ALL: "C", GIT_DISCOVERY_ACROSS_FILESYSTEM: "0" }, encoding: "utf8" });
    expect(probe.stderr).toContain("not a git repository (or any parent up to mount point");
    expect(await headExtracted(path)).toBeUndefined();
  });
});

describe("추출", () => {
  test("테두리와 기본 팔레트 단서는 HTML에서만 수집한다", async () => {
    const cwd = scratch();
    for (const ext of ["html", "md", "mdx", "markdown"]) {
      const path = join(cwd, `sample.${ext}`);
      writeFileSync(path, "<style>\n.tab.active { border-bottom: 2px solid red; color: #3b82f6; }\n</style>");
      const { leads } = await extractVisible(path);
      for (const prefix of ["ln-", "df-"]) {
        expect(leads.some(lead => lead.id.startsWith(prefix))).toBe(ext === "html");
      }
    }
  });

  test("html은 태그·script·style을 걷고 alt·placeholder는 더하며, 언어 팩은 문자열 값만 읽는다", () => {
    const text = htmlText("<html><style>a{color:red}</style><body><h1>제목</h1><p>본문 &amp; 설명</p><img alt=\"로고 그림\"><script>var x='코드'</script></body></html>");
    expect(text).toContain("제목");
    expect(text).toContain("본문 & 설명");
    expect(text).toContain("[attr] 로고 그림");
    expect(text).not.toContain("color:red");
    expect(text).not.toContain("코드");
    expect(jsonStrings({ a: { b: "안녕하세요" }, n: 3, list: ["하나"] })).toEqual(["a.b: 안녕하세요", "list[0]: 하나"]);
    expect(literalStrings("import x from \"../types\";\nexport const m = { \"a.title\": \"Open repository\", n: 'x' };")).toEqual(["Open repository", "x"]);
    // 한 단어 값·여러 줄 백틱 템플릿·이어 붙인 리터럴도 문구로 읽고, 객체 키와 import 경로만 뺀다.
    expect(literalStrings("import a from './a';\nexport default {\n  save: 'Save',\n  welcome: `Welcome to\nour app ${name}`,\n  hint: 'Press ' + 'Enter to send',\n};")).toEqual(["Save", "Welcome to\nour app ${name}", "Press ", "Enter to send"]);
  });

  test("답 해석: 펜스·앞뒤 말은 걷고, quote·rule이 빠진 finding은 답 전체를 거절한다", () => {
    expect(parseAnswer("결과:\n```json\n{\"files\":[{\"id\":\"a1\",\"findings\":[]}]}\n```")).toEqual({ files: [{ id: "a1", findings: [] }] });
    expect(parseAnswer("{\"files\":[{\"id\":\"a1\",\"findings\":[{\"quote\":\"\",\"rule\":\"x\",\"fix\":\"y\"}]}]}")).toBeUndefined();
    expect(parseAnswer("no json")).toBeUndefined();
    // 같은 파일 id가 두 번이면 깨끗한 항목 뒤에 finding을 숨길 수 있어 답 전체를 거절한다.
    expect(parseAnswer("{\"files\":[{\"id\":\"a1\",\"findings\":[]},{\"id\":\"a1\",\"findings\":[{\"quote\":\"q\",\"rule\":\"r\",\"fix\":\"f\"}]}]}")).toBeUndefined();
  });

  test.skipIf(!existsSync(pythonPath()))("pptx에서 슬라이드·표·노트 글을 뽑는다(관리 Python 환경)", async () => {
    const dir = scratch();
    const deck = join(dir, "deck.pptx");
    const make = Bun.spawnSync([pythonPath(), "-c", [
      "from pptx import Presentation", "p = Presentation()", "s = p.slides.add_slide(p.slide_layouts[1])",
      "s.shapes.title.text = '분기 보고'", "s.placeholders[1].text = '매출이 올랐다'", "s.notes_slide.notes_text_frame.text = '발표 메모'", `p.save(${JSON.stringify(deck)})`,
    ].join("\n")]);
    expect(make.exitCode).toBe(0);
    const extracted = await extractVisible(deck);
    expect(extracted).toMatchObject({ kind: "office" });
    expect(extracted.text).toContain("분기 보고");
    expect(extracted.text).toContain("매출이 올랐다");
    expect(extracted.text).toContain("[notes] 발표 메모");
  });

  test.skipIf(!existsSync(pythonPath()))("PDF의 페이지별 본문을 JSON 추출 경로로 읽는다(관리 Python 환경)", async () => {
    const dir = scratch();
    const pdf = join(dir, "report.pdf");
    const make = Bun.spawnSync([pythonPath(), "-c", [
      "import pymupdf",
      "doc = pymupdf.open()",
      "doc.new_page().insert_text((72, 72), 'Report first page')",
      "doc.new_page().insert_text((72, 72), 'Report second page')",
      `doc.save(${JSON.stringify(pdf)})`,
      "doc.close()",
    ].join("\n")]);
    expect(make.exitCode).toBe(0);
    const extracted = await extractVisible(pdf);
    expect(extracted.kind).toBe("office");
    expect(extracted.text).toContain("[page 1]\nReport first page");
    expect(extracted.text).toContain("[page 2]\nReport second page");
  });
});

describe("턴 끝 게이트: 저장소 밖 산출물", () => {
  type Handler = (event: Record<string, unknown>, ctx: unknown) => void;
  function session(cwd: string, tools = ["slop_check"]) {
    const handlers: Record<string, Handler[]> = {};
    const sent: { customType: string; content: string; display: boolean }[] = [];
    const deliveries: unknown[] = [];
    slopGate({
      zod, registerTool: () => {}, getActiveTools: () => tools,
      on: (name: string, handler: Handler) => { (handlers[name] ??= []).push(handler); },
      sendMessage: (message: (typeof sent)[number], options: unknown) => { sent.push(message); deliveries.push(options); },
    } as unknown as ExtensionAPI);
    const ctx = { cwd, agent: { kind: "main" } };
    const emit = (name: string, event: Record<string, unknown>) => { for (const handler of handlers[name] ?? []) handler(event, ctx); };
    return {
      sent, deliveries,
      input: () => emit("input", { source: "interactive", text: "보고서 만들어줘" }),
      tool: (toolName: string, input: Record<string, unknown>) => emit("tool_result", { toolName, input, isError: false, content: [] }),
      end: (extra: Record<string, unknown> = {}) => emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }], ...extra }),
    };
  }
  /** 저장소 밖 scratch cwd. 공개 선언(.slop-gate.json)은 없다: 아래 판정은 보이는 형식·내부 기록·코드·mtime 규칙만 본다. */
  const setup = () => {
    const cwd = scratch();
    process.env.OMP_SLOP_GATE_LEDGER = join(cwd, "ledger.jsonl");
    return cwd;
  };

  test("bash가 만든 저장소 밖 .pptx에 통과가 없으면 이어 가지 않고 보이는 경고를 한 번만 남긴다", () => {
    const cwd = setup();
    const s = session(cwd);
    s.input();
    writeFileSync(join(cwd, "deck.pptx"), "PK-fake-deck");
    s.tool("bash", { command: "python build_deck.py --out deck.pptx" });
    s.end();
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toMatchObject({ customType: WARNING_TYPE, display: true });
    expect(s.sent[0]!.content).toContain(join(cwd, "deck.pptx"));
    expect(s.sent[0]!.content).toContain("slop_check");
    expect(s.deliveries[0]).toBeUndefined();
    s.end();
    expect(s.sent).toHaveLength(1);
  });

  test("현재 내용에 통과가 있으면 이어 가지 않고, 통과 뒤에 바이트가 바뀌면 다시 이어 간다", () => {
    const cwd = setup();
    const s = session(cwd);
    s.input();
    const deck = join(cwd, "deck.pptx");
    writeFileSync(deck, "PK-fake-deck");
    appendSlopRecord(join(cwd, "ledger.jsonl"), { type: "slop-pass", path: deck, sha256: sha256("PK-fake-deck"), reviewedAt: "2026-10-26T00:00:00Z", model: "fake", reviewId: "r", findings: [] });
    s.tool("write", { path: "deck.pptx" });
    s.end();
    expect(s.sent).toHaveLength(0);
    writeFileSync(deck, "PK-fake-deck-edited");
    s.end();
    expect(s.sent).toHaveLength(1);
  });

  test("이번 입력에서 쓰지 않은 파일·git 안 파일·내부 기록·코드는 이어 가지 않는다", () => {
    const cwd = setup();
    const old = join(cwd, "old.docx");
    writeFileSync(old, "old");
    const past = new Date(Date.now() - 3_600_000);
    utimesSync(old, past, past);
    const s = session(cwd);
    s.input();
    s.tool("bash", { command: "cat old.docx; node tool.mjs notes.ts" });
    mkdirSync(join(cwd, "doc", "history"), { recursive: true });
    writeFileSync(join(cwd, "doc", "history", "record.md"), "내부 기록");
    writeFileSync(join(cwd, "tool.ts"), "export {}");
    s.tool("write", { path: "doc/history/record.md" });
    s.tool("write", { path: "tool.ts" });
    s.end();
    expect(s.sent).toHaveLength(0);

    const repo = setup();
    mkdirSync(join(repo, ".git"));
    const inGit = session(repo);
    inGit.input();
    writeFileSync(join(repo, "README.md"), "# 소개\n");
    inGit.tool("write", { path: "README.md" });
    inGit.end();
    expect(inGit.sent).toHaveLength(0);
  });

  test("추가 실행이 예정된 종료·중단된 턴·slop_check가 없는 세션은 이어 가지 않고, 없는 세션은 경고만 남긴다", () => {
    const cwd = setup();
    const s = session(cwd);
    s.input();
    writeFileSync(join(cwd, "r.html"), "<p>x</p>");
    s.tool("write", { path: "r.html" });
    s.end({ willContinue: true });
    s.end({ messages: [{ role: "assistant", stopReason: "aborted" }] });
    expect(s.sent).toHaveLength(0);
    const noTool = session(cwd, []);
    noTool.input();
    noTool.tool("write", { path: "r.html" });
    noTool.end();
    expect(noTool.sent).toHaveLength(1);
    expect(noTool.sent[0]).toMatchObject({ customType: WARNING_TYPE, display: true });
  });

  test("명령에 적힌 Windows 경로·따옴표 경로를 후보로 읽고 홈·/mnt 드라이브 밖과 /tmp는 보지 않는다", () => {
    const found = candidatesOf("bash", { command: "soffice --convert-to pdf \"C:\\Users\\user\\Desktop\\월간 보고.docx\" && cp a.xlsx /home/user/other/a.xlsx" }, "/home/user/work");
    expect(found.files).toEqual(["/mnt/c/Users/user/Desktop/월간 보고.docx", "/home/user/work/a.xlsx", "/home/user/other/a.xlsx"]);
    expect(candidatesOf("bash", { command: "cp a.xlsx /tmp/a.xlsx && cp b.md /etc/b.md" }, "/home/user/work").files).toEqual(["/home/user/work/a.xlsx", "/home/user/work/b.md"]);
    expect(candidatesOf("bash", { command: "ls /mnt/c/Users/user/Downloads" }, "/home/user/work").dirs).toEqual(["/mnt/c/Users/user/Downloads"]);
    expect(candidatesOf("draft", { output: "out/report.docx" }, "/home/user/work").files).toEqual(["/home/user/work/out/report.docx"]);
    expect(candidatesOf("edit", { input: "[docs/guide.md#AB12]\nPUT 1.=1:\n+x" }, "/home/user/work").files).toEqual(["/home/user/work/docs/guide.md"]);
  });
});

describe("심사 정확성: 같은 바이트·중복 id·html 크기와 속성", () => {
  test("추출기가 원본 파일을 바꿔도 통과는 심사한 바이트에 묶이고, 바뀐 내용에는 통과가 없다", async () => {
    const cwd = scratch();
    const file = join(cwd, "guide.md");
    writeFileSync(file, KO_PLAIN);
    const reviewer = fakeReviewer(clean);
    const out = await reviewFiles(["guide.md"], undefined, deps(cwd, reviewer.complete, {
      extract: async (copy) => {
        writeFileSync(file, KO_SLOP);
        return { text: readFileSync(copy, "utf8"), kind: "prose", leads: [] };
      },
    }), signal);
    expect(out.files[0]).toMatchObject({ status: "pass", sha256: sha256(KO_PLAIN) });
    expect(reviewer.calls[0]).toContain("저장 버튼을 누르면");
    // The rubric block carries humanizer's reference examples; the extracted-away text must be absent from the artifact the reviewer reads.
    expect(reviewer.calls[0]!.slice(reviewer.calls[0]!.indexOf("<artifact "))).not.toContain("혁신적인 솔루션");
    const records = readSlopRecords(join(cwd, "ledger.jsonl"));
    expect(passFor(records, sha256(KO_PLAIN))).toBeDefined();
    expect(passFor(records, sha256(KO_SLOP))).toBeUndefined();
  });

  test("필수 reviewer 답에 같은 파일 id가 두 번 나오면 통과가 없다", async () => {
    const cwd = scratch();
    writeFileSync(join(cwd, "a.md"), KO_PLAIN);
    const twice = (ids: string[]) => ({ files: [...clean(ids).files, { id: ids[0]!, findings: [{ quote: "저장 버튼", rule: "humanizer:1 x", fix: "y" }] }] });
    const required = await reviewFiles(["a.md"], undefined, deps(cwd, fakeReviewer(twice).complete), signal);
    expect(required.files[0]).toMatchObject({ status: "error" });
    expect(required.files[0]!.error).toContain("required reviewer (anthropic) unparsable");
    expect(readSlopRecords(join(cwd, "ledger.jsonl")).some((record) => record.type === "slop-pass")).toBe(false);
  });

  test("언어 팩 형식인데 문구가 하나도 없으면 모델 없이 그 내용에 통과를 남긴다(코드만 든 파일이 막히지 않는다)", async () => {
    const cwd = scratch();
    mkdirSync(join(cwd, "i18n"));
    writeFileSync(join(cwd, "i18n", "format.ts"), "export const fmt = (n: number) => n.toFixed(2);\n");
    const reviewer = fakeReviewer(clean);
    const out = await reviewFiles(["i18n/format.ts"], undefined, deps(cwd, reviewer.complete), signal);
    expect(out.files[0]).toMatchObject({ status: "pass" });
    expect(reviewer.all).toHaveLength(0);
  });

  test("실제 추출기: 한 글자·슬래시가 든 짧은 문구('开', 'On/Off')도 빈 글이 아니라 reviewer에게 간다", async () => {
    const cwd = scratch();
    mkdirSync(join(cwd, "locales"));
    writeFileSync(join(cwd, "locales", "index.ts"), "import x from './x';\nexport default { toggle: 'On/Off', action: 'Save/Cancel', open: '开' };\n");
    expect(literalStrings(readFileSync(join(cwd, "locales", "index.ts"), "utf8"))).toEqual(["On/Off", "Save/Cancel", "开"]);
    expect(literalStrings("import a from './a';\nexport default { help: '/help', start: '/start', api: '/api/users', file: 'a/b.json', mod: '@/x' };")).toEqual(["/help", "/start"]);
    const reviewer = fakeReviewer(clean);
    const out = await reviewFiles(["locales/index.ts"], "en", deps(cwd, reviewer.complete, { extract: undefined }), signal);
    // 中文 문구 '开'는 기준이 없는 언어다(2026-11-11 language_scoped): 문구는 모두 디자인 심사로 가지만 그 파일에는 통과가 없다.
    expect(out.files[0]).toMatchObject({ status: "error", error: expect.stringContaining("unsupported language(s): zh") });
    expect(reviewer.calls).toHaveLength(1);
    for (const phrase of ["On/Off", "Save/Cancel", "开"]) expect(reviewer.calls[0]).toContain(phrase);
  });

  test("실제 추출기: 템플릿·이어 붙인 문구가 든 언어 팩은 빈 글로 통과하지 않고 reviewer에게 간다", async () => {
    const cwd = scratch();
    mkdirSync(join(cwd, "src", "i18n"), { recursive: true });
    writeFileSync(join(cwd, "src", "i18n", "en.ts"), "export default {\n  welcome: `Welcome to our\n  innovative application`,\n  hint: 'Press ' + 'Enter to send',\n  save: 'Save',\n};\n");
    const reviewer = fakeReviewer(clean);
    const out = await reviewFiles(["src/i18n/en.ts"], "en", deps(cwd, reviewer.complete, { extract: undefined }), signal);
    expect(out.files[0]).toMatchObject({ status: "pass" });
    expect(reviewer.calls).toHaveLength(1);
    for (const phrase of ["Welcome to our", "innovative application", "Enter to send", "Save"]) expect(reviewer.calls[0]).toContain(phrase);
  });

  test("html 속성은 큰따옴표·작은따옴표·따옴표 없는 값을 모두 읽는다", () => {
    const text = htmlText("<img alt='혁신적인 솔루션 로고'><input placeholder=검색어를입력하세요><a title=\"링크 설명\">x</a><meta content=\"\">");
    expect(text).toContain("[attr] 혁신적인 솔루션 로고");
    expect(text).toContain("[attr] 검색어를입력하세요");
    expect(text).toContain("[attr] 링크 설명");
  });

  test("한도를 넘는 파일은 잘라서 통과시키지 않고 통과 없음 오류를 내며 모델을 부르지 않는다", async () => {
    const cwd = scratch();
    writeFileSync(join(cwd, "huge.md"), KO_PLAIN);
    const reviewer = fakeReviewer(clean);
    const over = "가".repeat(MAX_FILE_CHARS + 1);
    const out = await reviewFiles(["huge.md"], undefined, deps(cwd, reviewer.complete, { extract: async () => ({ text: over, kind: "prose", leads: [] }) }), signal);
    expect(out.files[0]).toMatchObject({ status: "error" });
    expect(out.files[0]!.error).toContain("no pass");
    expect(reviewer.all).toHaveLength(0);
    // 한도 안이면 원문 끝까지 모델에 간다(40,000자 뒤의 CSS도 잘리지 않는다).
    const mid = "<p>입고 화면에서 품번을 입력하고 저장을 누르면 재고가 늘어납니다.</p>\n".repeat(500);
    writeFileSync(join(cwd, "mid.html"), `<html><body>${mid}</body><style>.tail{background:linear-gradient(135deg,#6366f1,#8b5cf6)}</style></html>`);
    const mine = fakeReviewer(clean);
    await reviewFiles(["mid.html"], undefined, deps(cwd, mine.complete, { extract: undefined }), signal);
    expect(mine.calls[0]).toContain("linear-gradient(135deg,#6366f1,#8b5cf6)");
  });
});

// These split several hundred thousand characters: 1.7-3.4 s on public CI runners, over the 5 s default on a slow one (2026-12-22).
const HEAVY_TEST_MS = 30_000;

describe("큰 산출물: 겹치는 조각으로 나눠 빠짐없이 심사한다", () => {
  /**
   * 조각 id(a1p2)까지 읽는 가짜 reviewer. 동시에 진행 중인 호출 수의 최대값을 잰다. answer가 id·프롬프트로 finding을 정하고,
   * fail이 true를 돌려주면 그 호출은 실패한다.
   */
  function partReviewer(answer: (id: string, prompt: string) => { quote: string; rule: string; fix: string }[] = () => [], fail: (prompt: string) => boolean = () => false) {
    const calls: { system: string; prompt: string }[] = [];
    let inFlight = 0;
    let peak = 0;
    const complete: Complete = async (family, system, prompt) => {
      calls.push({ system, prompt });
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      if (fail(prompt)) throw new Error(`${family} outage`);
      const ids = [...prompt.matchAll(/<artifact id="(a\d+(?:p\d+)?)"/g)].map((match) => match[1]!);
      return { model: `fixture/${family}`, text: JSON.stringify({ files: ids.map((id) => ({ id, findings: answer(id, prompt) })) }) };
    };
    return { calls, complete, peak: () => peak };
  }
  const line = (i: number) => `<p>입고 화면 ${i}번 줄에서 품번을 입력하고 저장을 누르면 재고가 늘어납니다.</p>\n`;
  const bigHtml = (count: number, head = "", tail = "") => `<html><head><style>.hero{background:linear-gradient(90deg,#111,#222)}</style></head><body>${head}${Array.from({ length: count }, (_, i) => line(i)).join("")}${tail}<p>마지막 안내 TAILMARK 문장입니다.</p></body><style>.tail{background:linear-gradient(135deg,#6366f1,#8b5cf6)}</style></html>`;
  const ledgerPasses = (cwd: string) => readSlopRecords(join(cwd, "ledger.jsonl")).filter((record) => record.type === "slop-pass");

  test("split reviews keep repeated and unlocated leads but omit other parts' leads", async () => {
    const cwd = scratch();
    const text = `첫 단서\n공통 단서\n${"저장한 내용을 확인합니다.\n".repeat(15000)}공통 단서\n끝 단서`;
    writeFileSync(join(cwd, "guide.md"), text);
    const leads = ["첫 단서", "공통 단서", "끝 단서", "위치 불명"].map((text, i) => ({ id: `lead${i}`, name: "pattern", fix: "", line: i + 1, text }));
    const reviewer = partReviewer();
    const out = await reviewFiles(["guide.md"], undefined, deps(cwd, reviewer.complete, { extract: async () => ({ text, kind: "prose", leads }) }), signal);
    expect(out.files[0]!.status).toBe("pass");
    expect(reviewer.calls.length).toBeGreaterThan(2);
    for (const { prompt } of reviewer.calls) {
      const [body, hints] = prompt.split("<scanner-leads");
      expect(hints).toContain("[lead3]");
      for (const lead of leads.slice(0, 3)) expect(hints!.includes(`[${lead.id}]`)).toBe(body!.includes(lead.text));
    }
    expect(reviewer.calls.filter(({ prompt }) => prompt.includes("[lead1]"))).toHaveLength(2);
  });

  test("200만 자를 넘는 HTML도 보이는 글과 원문 끝까지 심사한 뒤 파일에 통과를 남긴다", async () => {
    const cwd = scratch();
    const html = bigHtml(24_000);
    expect(htmlText(html).length + html.length).toBeGreaterThan(2_000_000);
    writeFileSync(join(cwd, "list.html"), html);
    const reviewer = partReviewer();
    const out = await reviewFiles(["list.html"], undefined, deps(cwd, reviewer.complete, { extract: undefined }), signal);
    expect(out.files).toHaveLength(1);
    expect(out.files[0]).toMatchObject({ status: "pass", sha256: sha256(html), scope: expect.stringMatching(/whole, \d+ parts/) });
    expect(reviewer.calls.length).toBeGreaterThan(4);
    for (const call of reviewer.calls) {
      expect(call.prompt.length).toBeLessThanOrEqual(MAX_BATCH_CHARS + 2_000);
      expect(call.system).toContain("one part of a larger file");
    }
    expect(reviewer.peak()).toBeGreaterThan(1);
    expect(reviewer.peak()).toBeLessThanOrEqual(MAX_PARALLEL_BATCHES);
    const shown = reviewer.calls.map((call) => call.prompt).join("\n");
    const visibleLines = new Set(shown.match(/(?<!<p>)입고 화면 \d+번 줄에서/g));
    const sourceLines = new Set(shown.match(/<p>입고 화면 \d+번 줄에서/g));
    for (let i = 0; i < 24_000; i++) {
      expect(visibleLines.has(`입고 화면 ${i}번 줄에서`)).toBe(true);
      expect(sourceLines.has(`<p>입고 화면 ${i}번 줄에서`)).toBe(true);
    }
    for (const needle of ["TAILMARK", "linear-gradient(135deg,#6366f1,#8b5cf6)", "linear-gradient(90deg,#111,#222)"]) expect(shown).toContain(needle);
    expect(ledgerPasses(cwd).map((record) => record.sha256)).toEqual([sha256(html)]);
    const reviewed = reviewer.calls.length;
    const again = await reviewFiles(["list.html"], undefined, deps(cwd, reviewer.complete, { extract: undefined }), signal);
    expect(again.files[0]!.status).toBe("already-passed");
    expect(reviewer.calls).toHaveLength(reviewed);
  });

  test("줄바꿈 없는 긴 원문(압축 html)도 줄 안에서 잘라 모든 표식을 통째로 보인다", async () => {
    const cwd = scratch();
    const spans = Array.from({ length: 9000 }, (_, i) => `<span class="c${i}">표시${i}끝</span>`).join("");
    writeFileSync(join(cwd, "min.html"), `<html><body><p>저장 버튼을 누르면 파일이 내려받기 폴더에 들어갑니다. 한 번 더 누르면 이름 뒤에 번호가 붙습니다.</p>${spans}</body></html>`);
    const reviewer = partReviewer();
    const out = await reviewFiles(["min.html"], undefined, deps(cwd, reviewer.complete, { extract: undefined }), signal);
    expect(out.files[0]!.status).toBe("pass");
    const shown = reviewer.calls.map((call) => call.prompt).join("\n");
    for (let i = 0; i < 9000; i += 1) expect(shown).toContain(`<span class="c${i}">표시${i}끝</span>`);
    for (const call of reviewer.calls) expect(call.prompt.length).toBeLessThanOrEqual(MAX_BATCH_CHARS + 2_000);
  }, HEAVY_TEST_MS);

  test("조각 경계: 조각의 [core,end)가 글 전체를 겹침 없이 덮고, 각 조각은 budget 이하이며, 경계에 걸친 짧은 표현은 한 조각 안에 통째로 있다", () => {
    const text = Array.from({ length: 3000 }, (_, i) => (i % 97 === 0 ? `긴줄${"x".repeat(5000)}` : `줄 ${i} 경계를 넘는 표현 ${i}`)).join("\n");
    const budget = 20_000;
    const parts = segmentText(text, budget);
    expect(parts.length).toBeGreaterThan(1);
    let covered = 0;
    for (const part of parts) {
      expect(part.core).toBe(covered);
      expect(part.end - part.start).toBeLessThanOrEqual(budget);
      expect(part.start).toBeLessThanOrEqual(part.core);
      covered = part.end;
    }
    expect(covered).toBe(text.length);
    for (const part of parts.slice(1)) {
      const spanning = text.slice(part.core - 40, part.core + 40);
      expect(parts.some((other) => text.slice(other.start, other.end).includes(spanning))).toBe(true);
    }
  });

  test("한 조각의 호출이 실패하거나 한 조각을 건너뛴 답이면 파일 전체가 통과 없음이다", async () => {
    const cwd = scratch();
    writeFileSync(join(cwd, "list.html"), bigHtml(4500));
    const failing = await reviewFiles(["list.html"], undefined, deps(cwd, partReviewer(() => [], (prompt) => prompt.includes('part="3/')).complete, { extract: undefined }), signal);
    expect(failing.files[0]!.status).toBe("error");
    expect(failing.files[0]!.error).toContain("part 3/");
    expect(failing.files[0]!.error).toContain("required reviewer (anthropic)");
    const skipping: Complete = async (family, _system, prompt) => {
      const ids = [...prompt.matchAll(/<artifact id="(a\d+(?:p\d+)?)"/g)].map((match) => match[1]!).filter((id) => id !== "a1p2");
      return { model: `fixture/${family}`, text: JSON.stringify({ files: ids.map((id) => ({ id, findings: [] })) }) };
    };
    const skipped = await reviewFiles(["list.html"], undefined, deps(cwd, skipping, { extract: undefined }), signal);
    expect(skipped.files[0]!.status).toBe("error");
    expect(skipped.files[0]!.error).toContain("part 2/");
    expect(skipped.files[0]!.error).toContain("skipped");
    expect(ledgerPasses(cwd)).toEqual([]);
  }, HEAVY_TEST_MS);

  test("여러 조각의 finding은 한 파일의 finding으로 합쳐지고, 겹친 줄의 같은 지적은 한 번이며, resolve와 sha256 신선도는 파일 단위로 그대로다", async () => {
    const cwd = scratch();
    const html = bigHtml(4500, "<p>이 도구는 혁신적인 솔루션입니다.</p>\n", "<p>결론적으로 지속가능한 경험을 제공합니다.</p>\n");
    writeFileSync(join(cwd, "list.html"), html);
    const reviewer = partReviewer((_id, prompt) => [
      ...(prompt.includes("혁신적인 솔루션") ? [{ quote: "혁신적인 솔루션", rule: "humanizer:14 AI 어휘", fix: "무엇을 하는지 쓴다" }] : []),
      ...(prompt.includes("결론적으로 지속가능한") ? [{ quote: "결론적으로 지속가능한 경험", rule: "humanizer:7 상투 결론", fix: "결론 표지를 뺀다" }] : []),
      ...(prompt.includes("입고 화면 0번 줄") ? [{ quote: "입고 화면 0번 줄에서", rule: "humanizer:1 반복", fix: "줄인다" }] : []),
    ]);
    const out = await reviewFiles(["list.html"], undefined, deps(cwd, reviewer.complete, { extract: undefined }), signal);
    const file = out.files[0]!;
    expect(file.status).toBe("findings");
    const quotes = file.findings!.map((finding) => finding.quote).sort();
    expect(quotes).toEqual(["결론적으로 지속가능한 경험", "입고 화면 0번 줄에서", "혁신적인 솔루션"]);
    expect(file.findings!.map((finding) => finding.id).sort()).toEqual(["R-ANT-1", "R-ANT-2", "R-ANT-3"]);
    expect(file.findings!.every((finding) => finding.quoteFound)).toBe(true);
    expect(ledgerPasses(cwd)).toEqual([]);
    const resolved = resolveFindings(out.reviewId!, file.findings!.map((finding) => ({ id: finding.id, status: "refuted", evidence: "고객이 지정한 원문 문구라 바꿀 수 없다" })), deps(cwd, reviewer.complete));
    expect(resolved).toMatchObject({ passed: [realpathSync(join(cwd, "list.html"))], open: [], stale: [] });
    expect(ledgerPasses(cwd).map((record) => record.sha256)).toEqual([sha256(html)]);
    writeFileSync(join(cwd, "list.html"), `${html}\n`);
    const before = reviewer.calls.length;
    const changed = await reviewFiles(["list.html"], undefined, deps(cwd, reviewer.complete, { extract: undefined }), signal);
    expect(changed.files[0]!.status).not.toBe("already-passed");
    expect(reviewer.calls.length).toBeGreaterThan(before);
  }, HEAVY_TEST_MS);

  test("office·일반 글 형식도 같은 길로 400k자 넘게 끝까지 심사한다", async () => {
    const cwd = scratch();
    const body = (tag: string) => Array.from({ length: 10_000 }, (_, i) => `${tag} ${i}번 항목: 저장 버튼을 누르면 파일이 내려받기 폴더에 들어간다.`).join("\n");
    expect(body("문서").length).toBeGreaterThan(400_000);
    writeFileSync(join(cwd, "report.docx"), "docx bytes");
    const docx = partReviewer();
    const office = await reviewFiles(["report.docx"], undefined, deps(cwd, docx.complete, { extract: async () => ({ text: `${body("문서")}\n문서 끝 OFFICETAIL`, kind: "office", leads: [] }) }), signal);
    expect(office.files[0]).toMatchObject({ status: "pass", scope: expect.stringContaining("parts") });
    const md = body("안내");
    writeFileSync(join(cwd, "guide.md"), `${md}\n안내 끝 PLAINTAIL\n`);
    const plain = partReviewer();
    const prose = await reviewFiles(["guide.md"], undefined, deps(cwd, plain.complete, { extract: undefined }), signal);
    expect(prose.files[0]).toMatchObject({ status: "pass", scope: expect.stringContaining("parts") });
    for (const [reviewer, tag, tail] of [[docx, "문서", "OFFICETAIL"], [plain, "안내", "PLAINTAIL"]] as const) {
      const shown = reviewer.calls.map((call) => call.prompt).join("\n");
      for (let i = 0; i < 10_000; i += 1) expect(shown).toContain(`${tag} ${i}번 항목:`);
      expect(shown).toContain(tail);
      for (const call of reviewer.calls) expect(call.prompt.length).toBeLessThanOrEqual(MAX_BATCH_CHARS + 2_000);
    }
  }, HEAVY_TEST_MS);

  test("앞 라운드 지적과 반박 근거가 많아도 조각 요청은 한도 안이고, 조각에 실린 지적은 인용이 그 조각 글에 있는 것이다", async () => {
    const cwd = scratch();
    const html = bigHtml(4500);
    writeFileSync(join(cwd, "list.html"), html);
    const abs = realpathSync(join(cwd, "list.html"));
    const findings = Array.from({ length: 80 }, (_, k) => ({ id: `R-OAI-${k + 1}`, quote: `입고 화면 ${k * 55}번 줄에서`, rule: "humanizer:1 반복", fix: "줄인다" }));
    appendSlopRecord(join(cwd, "ledger.jsonl"), { type: "slop-review", reviewId: "slop-old", ts: "t", model: "m", files: [{ path: abs, sha256: "older", scope: "whole", findings }] });
    appendSlopRecord(join(cwd, "ledger.jsonl"), { type: "slop-resolve", reviewId: "slop-old", ts: "t", resolutions: findings.map((finding) => ({ id: finding.id, status: "refuted", evidence: `고객 원문 ${"근거".repeat(1000)}` })) });
    const reviewer = partReviewer();
    const out = await reviewFiles(["list.html"], undefined, deps(cwd, reviewer.complete, { extract: undefined }), signal);
    expect(out.files[0]!.status).toBe("pass");
    for (const call of reviewer.calls) expect(call.prompt.length).toBeLessThanOrEqual(MAX_BATCH_CHARS + 2_000);
    let shownPrior = 0;
    for (const call of reviewer.calls) {
      const [body, prior = ""] = call.prompt.split("<previous-round");
      for (const match of prior.matchAll(/R-OAI-\d+ humanizer:1 반복: "([^"]+)"/g)) {
        shownPrior += 1;
        expect(body).toContain(match[1]!);
      }
    }
    expect(shownPrior).toBeGreaterThan(0);
  });

  test("예전 한도 이하(나누는 기준 SPLIT_CHARS 이하)의 파일은 예전처럼 한 호출이고 조각 표시가 없다", async () => {
    const cwd = scratch();
    const text = `${"저장 버튼을 누르면 파일이 내려받기 폴더에 들어간다.\n".repeat(Math.floor((SPLIT_CHARS - 500) / 30))}`;
    expect(text.length).toBeGreaterThan(MAX_BATCH_CHARS);
    expect(text.length).toBeLessThanOrEqual(SPLIT_CHARS);
    writeFileSync(join(cwd, "near.md"), text);
    const reviewer = partReviewer();
    const out = await reviewFiles(["near.md"], undefined, deps(cwd, reviewer.complete, { extract: async () => ({ text, kind: "prose", leads: [] }) }), signal);
    expect(out.files[0]).toMatchObject({ status: "pass", scope: "whole" });
    expect(reviewer.calls).toHaveLength(1);
    expect(reviewer.calls[0]!.prompt).not.toContain("part=");
    expect(reviewer.calls[0]!.system).not.toContain("one part of a larger file");
  });
});

describe("원장 형식", () => {
  test("원장은 0600이고 한 줄씩 덧붙으며 깨진 줄은 건너뛴다", () => {
    const dir = scratch();
    const path = join(dir, "ledger.jsonl");
    appendSlopRecord(path, { type: "slop-pass", path: "/x/a.md", sha256: "aa", reviewedAt: "t", model: "m", reviewId: "r", findings: [] });
    writeFileSync(path, `${readFileSync(path, "utf8")}{"type":"slop-pass","broken\n`, "utf8");
    appendSlopRecord(path, { type: "slop-pass", path: "/x/b.md", sha256: "bb", reviewedAt: "t", model: "m", reviewId: "r", findings: [] });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readSlopRecords(path).map((record) => record.type === "slop-pass" && record.sha256)).toEqual(["aa", "bb"]);
  });
});

describe("reviewer 기준: 채점에 필요한 세부 기준이 프롬프트에 실린다", () => {
  test("humanizer 프롬프트에 SKILL.md가 가리키는 references 여섯 파일이 그대로 들어간다", () => {
    const skills = join(import.meta.dir, "..", "..", "skills", "humanizer");
    const prompt = buildReviewRequest([], ["humanizer"]).system;
    for (const file of ["punctuation", "spacing", "pos", "vocabulary", "structure", "translation-ese"]) {
      expect(prompt).toContain(readFileSync(join(skills, "references", `${file}-patterns.md`), "utf8"));
    }
  });
});

describe("reviewer 요청 구성: 규칙·지시는 system에 고정, 파일 글은 prompt에만(프리픽스 캐시가 맞도록)", () => {
  const item = (id: string, text: string) => ({ id, abs: `/x/${id}.html`, rel: `${id}.html`, hash: id, extracted: { text, kind: "markup", leads: [] }, shown: { text, scope: "whole", leads: [] }, names: [] }) as never;
  const names = ["humanizer", "kill-ai-slop"];

  test("system은 감지한 규칙 묶음만 담고 파일 글이 없으며, 같은 묶음이면 파일이 달라도 바이트가 같다", () => {
    const first = buildReviewRequest([item("a1", "첫 번째 글")], names);
    const second = buildReviewRequest([item("a1", "전혀 다른 글"), item("a2", "둘째")], names);
    expect(first.system).toBe(second.system);
    expect(first.system).toContain('<rubric name="humanizer">');
    expect(first.system).toContain('<rubric name="kill-ai-slop">');
    expect(first.system).not.toContain('<rubric name="stop-slop">');
    expect(first.system).not.toContain('<artifact id="');
    expect(first.system).not.toContain("첫 번째 글");
    expect(first.prompt).toBe('<artifact id="a1" path="a1.html" kind="markup" scope="whole">\n첫 번째 글\n</artifact>');
    expect(buildReviewRequest([item("a1", "x")], ["stop-slop"]).system).not.toContain('<rubric name="humanizer">');
  });
});
describe("보이는 산출물은 공개 선언 없이 대상이다: .publicignore가 지운 파일도, 내부 기록만 읽기 전에 빠진다(2026-10-27)", () => {
  const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  const put = (cwd: string, path: string, text: string) => { mkdirSync(join(cwd, path, ".."), { recursive: true }); writeFileSync(join(cwd, path), text); };
  /** publish-public.yml과 같은 규칙의 작은 미러 저장소. 커밋 뒤 공개·비공개 파일을 고치고 새 파일을 더한다. */
  function mirror(): string {
    const cwd = scratch();
    git(cwd, "init", "-q");
    put(cwd, ".publicignore", "/PC-SETUP.md\n/doc/\n/private/*\n!/private/public.md\n");
    put(cwd, ".gitignore", "ledger.jsonl\n.omp/\n");
    for (const path of ["README.md", "PC-SETUP.md", "doc/README.md", "private/public.md", "private/guide.docx"]) put(cwd, path, "# 처음\n");
    git(cwd, "add", ".");
    git(cwd, "commit", "-qm", "base");
    for (const path of ["README.md", "PC-SETUP.md", "doc/README.md", "private/public.md", "private/guide.docx", "private/new.md", "guide/new.md"]) put(cwd, path, KO_PLAIN);
    return cwd;
  }
  const spy = () => {
    const extracted: string[] = [];
    const heads: string[] = [];
    return { extracted, heads, extract: async (path: string) => { extracted.push(path); return extractVisible(path); }, head: async (abs: string) => { heads.push(abs); return undefined; } };
  };
  const passes = (cwd: string) => readSlopRecords(join(cwd, "ledger.jsonl")).filter((record) => record.type === "slop-pass");

  test("내부 기록(doc/README.md)은 바이트·추출·HEAD·reviewer 전에 internal로 빠지고, .publicignore가 지운 보이는 문서(PC-SETUP·새 비공개 문서)는 심사한다", async () => {
    const cwd = mirror();
    const reviewer = fakeReviewer(clean);
    const s = spy();
    const out = await reviewFiles(["PC-SETUP.md", "doc/README.md", "private/new.md"], undefined, deps(cwd, reviewer.complete, { extract: s.extract, head: s.head }), signal);
    expect(out.files.map((file) => [file.file, file.status])).toEqual([["doc/README.md", "internal"], ["PC-SETUP.md", "pass"], ["private/new.md", "pass"]]);
    const internalFile = out.files.find((file) => file.file === "doc/README.md")!;
    expect(internalFile).toMatchObject({ reason: "internal record" });
    expect(internalFile.sha256).toBeUndefined();
    expect(s.extracted.map((path) => path.endsWith("README.md"))).not.toContain(true);
    expect(s.heads.some((path) => path.endsWith("doc/README.md"))).toBe(false);
    expect(reviewer.calls).toHaveLength(1);
    expect(reviewer.calls[0]).not.toContain("doc/README.md");
  });

  test("섞인 요청은 보이는 산출물만 reviewer에 보내고, 내부 기록은 internal로 알리며 다 통과했다고 말하지 않는다", async () => {
    const cwd = mirror();
    put(cwd, "HANDOFF.md", KO_PLAIN);
    const reviewer = fakeReviewer(clean);
    const result = await executeSlopCheck({ files: ["README.md", "private/public.md", "guide/new.md", "PC-SETUP.md", "HANDOFF.md"] }, { agent: { kind: "main" }, cwd } as never, deps(cwd, reviewer.complete), signal);
    const outcome = JSON.parse(result.text) as { files: { file: string; status: string }[]; next: string };
    expect(reviewer.calls).toHaveLength(1);
    expect([...reviewer.calls[0]!.matchAll(/<artifact id="a\d+"[^>]*>/g)]).toHaveLength(4);
    expect(reviewer.calls[0]).not.toContain("HANDOFF");
    expect(Object.fromEntries(outcome.files.map((file) => [file.file, file.status]))).toEqual({ "README.md": "pass", "private/public.md": "pass", "guide/new.md": "pass", "PC-SETUP.md": "pass", "HANDOFF.md": "internal" });
    expect(outcome.next).toContain("not visible artifacts");
    expect(result.isError).toBe(false);
  });

  test("필수 reviewer가 실패하면 공개 파일은 여전히 통과가 없다", async () => {
    const cwd = mirror();
    const out = await reviewFiles(["README.md"], undefined, deps(cwd, fakeReviewer(clean, { anthropic: "throw" }).complete), signal);
    expect(out.files[0]!.status).toBe("error");
    expect(passes(cwd)).toHaveLength(0);
  });

  test("커밋 게이트는 .publicignore와 상관없이 가운뎃점이 든 보이는 산출물만 막고, 내부 기록은 보지 않으며 모델 통과는 요구하지 않는다", async () => {
    const cwd = mirror();
    const files = ["README.md", "private/public.md", "PC-SETUP.md", "doc/README.md", "private/guide.docx", "private/new.md"];
    const ledgerPath = join(cwd, "ledger.jsonl");
    put(cwd, "README.md", `${KO_PLAIN}설치·사용 방법은 아래에 있다.\n`);
    put(cwd, "private/new.md", `${KO_PLAIN}저장·보관 방법은 아래에 있다.\n`);
    put(cwd, "doc/README.md", `${KO_PLAIN}내부·기록\n`);
    const refused = await runSlopGate({ cwd, files, ledgerPath }).then(() => "", (error: Error) => { expect(error).toBeInstanceOf(SlopGateRefusal); return error.message; });
    expect(refused).toContain("2 visible artifact(s)");
    for (const path of ["README.md", "private/new.md"]) expect(refused).toContain(`- ${path}`);
    expect(refused).not.toContain("- doc/README.md");
    put(cwd, "README.md", KO_PLAIN);
    put(cwd, "private/new.md", KO_PLAIN);
    const passed = await runSlopGate({ cwd, files, ledgerPath });
    expect(passed.artifacts.map((artifact) => artifact.path).sort()).toEqual(["PC-SETUP.md", "README.md", "private/guide.docx", "private/new.md", "private/public.md"]);
  });

  test("the middle-dot rule reads the bytes the gate approves, not a live file replaced during extraction", async () => {
    const cwd = scratch();
    git(cwd, "init", "-q");
    put(cwd, "page.html", `${KO_PLAIN}<p>저장·보관</p>\n`);
    // Replace the live file with clean text before extracting: a live-path read would see no middle dot.
    const extract = async (path: string) => { put(cwd, "page.html", KO_PLAIN); return extractVisible(path); };
    await expect(runSlopGate({ cwd, files: ["page.html"], ledgerPath: join(cwd, "ledger.jsonl"), extract })).rejects.toBeInstanceOf(SlopGateRefusal);
  });

  test.skipIf(process.platform === "win32")("the publication gate checks captured bytes after a symlink swap", async () => {
    const cwd = scratch();
    const outside = join(scratch(), "referent.html");
    git(cwd, "init", "-q");
    put(cwd, "page.html", "<p>저장·보관</p>\n");
    writeFileSync(outside, "<p>Clean referent</p>\n");
    const page = join(cwd, "page.html");
    const real = spawnExec();
    await expect(runSlopGate({ cwd, files: ["page.html"], ledgerPath: join(cwd, "ledger.jsonl"), exec: async (cmd, args, options) => {
      if (args.includes("check-attr")) {
        rmSync(page);
        symlinkSync(outside, page);
      }
      return real(cmd, args, options);
    } })).rejects.toThrow(/breaks the deterministic rule[\s\S]*- page\.html/);
  });

  test("clean visible paths seal HEAD; an unchecked ignored path has no staged-blob receipt", async () => {
    const cwd = scratch();
    git(cwd, "init", "-q");
    for (const path of ["a.html", "b.html", "README.md"]) put(cwd, path, "<p>clean</p>\n");
    put(cwd, ".gitignore", "ignored.html\n");
    git(cwd, "add", ".");
    git(cwd, "commit", "-qm", "base");
    const head = (path: string) => git(cwd, "rev-parse", `HEAD:${path}`).stdout.trim();
    const live = (path: string) => git(cwd, "hash-object", path).stdout.trim();
    const real = spawnExec();
    // Two files: a clean sibling is edited while the changed one is extracted.
    put(cwd, "a.html", "<p>acceptable edit</p>\n");
    const two = await runSlopGate({ cwd, files: ["a.html", "b.html"], ledgerPath: join(cwd, "ledger.jsonl"),
      extract: async (path: string) => { put(cwd, "b.html", "<p>저장·보관</p>\n"); return extractVisible(path); } });
    expect(two.artifacts.map(({ path }) => path)).toEqual(["a.html"]);
    expect(two.gateBlobs?.["b.html"]).toBe(head("b.html"));
    expect(two.gateBlobs?.["b.html"]).not.toBe(live("b.html"));
    // One clean file rewritten right after status.
    let swapped = false;
    const one = await runSlopGate({ cwd, files: ["README.md"], ledgerPath: join(cwd, "ledger.jsonl"), exec: async (cmd, args, options) => {
      const result = await real(cmd, args, options);
      if (args.includes("status") && !swapped) { swapped = true; put(cwd, "README.md", "a·b\n"); }
      return result;
    } });
    expect(one.gateBlobs?.["README.md"]).toBe(head("README.md"));
    // An unchecked ignored path cannot become eligible for publication merely because ignore rules change.
    put(cwd, "ignored.html", "<p>ignored</p>\n");
    put(cwd, "new.html", "<p>new</p>\n");
    // Off Linux an existing ignored path is refused instead (see the off-Linux test below).
    const linux = process.platform === "linux";
    const ignoredRefusal = (path: string) => linux ? `${path} is not a readable regular file` : `${path} is an ignored file HEAD does not hold`;
    if (linux) {
      const outside = await runSlopGate({ cwd, files: ["ignored.html", "new.html"], ledgerPath: join(cwd, "ledger.jsonl") });
      expect(outside.gateBlobs).toEqual({ "ignored.html": "deleted", "new.html": live("new.html") });
      expect(outside.artifacts.map(({ path }) => path)).toEqual(["new.html"]);
    } else {
      await expect(runSlopGate({ cwd, files: ["ignored.html", "new.html"], ledgerPath: join(cwd, "ledger.jsonl") })).rejects.toThrow(ignoredRefusal("ignored.html"));
    }
    // A nonignored path absent at status cannot seal a file created after status.
    let created = false;
    const late = await runSlopGate({ cwd, files: ["late.html"], ledgerPath: join(cwd, "ledger.jsonl"), exec: async (cmd, args, options) => {
      const result = await real(cmd, args, options);
      if (args.includes("status") && !created) { created = true; put(cwd, "late.html", "<p>a·b</p>\n"); }
      return result;
    } });
    expect(late.gateBlobs).toEqual({ "late.html": "deleted" });
    // An ignored path swapped for a link after check-ignore is not hashed through the link.
    const referent = join(scratch(), "referent.html");
    writeFileSync(referent, "<p>referent</p>\n");
    await expect(runSlopGate({ cwd, files: ["ignored.html", "new.html"], ledgerPath: join(cwd, "ledger.jsonl"), exec: async (cmd, args, options) => {
      const result = await real(cmd, args, options);
      if (args.includes("check-ignore")) { rmSync(join(cwd, "ignored.html")); symlinkSync(referent, join(cwd, "ignored.html")); }
      return result;
    } })).rejects.toThrow(ignoredRefusal("ignored.html"));
    // A parent directory swapped for a link after check-ignore is not followed either.
    mkdirSync(join(cwd, "assets"));
    put(cwd, "assets/ignored.html", "<p>inside</p>\n");
    const outsideDir = scratch();
    writeFileSync(join(outsideDir, "ignored.html"), "<p>outside</p>\n");
    await expect(runSlopGate({ cwd, files: ["assets/ignored.html"], ledgerPath: join(cwd, "ledger.jsonl"), exec: async (cmd, args, options) => {
      const result = await real(cmd, args, options);
      if (args.includes("check-ignore")) { renameSync(join(cwd, "assets"), join(cwd, "assets-moved")); symlinkSync(outsideDir, join(cwd, "assets")); }
      return result;
    } })).rejects.toThrow(ignoredRefusal("assets/ignored.html"));
  });

  test("off Linux an existing ignored path is refused, never read", async () => {
    const cwd = scratch();
    git(cwd, "init", "-q");
    put(cwd, ".gitignore", "ignored.html\n");
    put(cwd, "page.html", "<p>clean</p>\n");
    git(cwd, "add", ".");
    git(cwd, "commit", "-qm", "base");
    put(cwd, "ignored.html", "<p>ignored</p>\n");
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    // Where O_NOFOLLOW does not exist, opening would follow a final-component link. Record every opened path.
    const open = fs.openSync;
    const opened: unknown[] = [];
    const noFollowless = spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
      opened.push(path);
      return open(path, typeof flags === "number" ? flags & ~fs.constants.O_NOFOLLOW : flags, mode);
    });
    try {
      Object.defineProperty(process, "platform", { value: "darwin" });
      await expect(runSlopGate({ cwd, files: ["ignored.html"], ledgerPath: join(cwd, "ledger.jsonl") }))
        .rejects.toThrow("ignored.html is an ignored file HEAD does not hold; on darwin");
      // An existing dangling link is refused too, not mistaken for an absent path.
      rmSync(join(cwd, "ignored.html"));
      symlinkSync(join(cwd, "missing.html"), join(cwd, "ignored.html"));
      await expect(runSlopGate({ cwd, files: ["ignored.html"], ledgerPath: join(cwd, "ledger.jsonl") }))
        .rejects.toThrow("ignored.html is an ignored file HEAD does not hold; on darwin");
      // An absent ignored path is not read, so it stays "deleted".
      rmSync(join(cwd, "ignored.html"));
      expect((await runSlopGate({ cwd, files: ["ignored.html"], ledgerPath: join(cwd, "ledger.jsonl") })).gateBlobs).toEqual({ "ignored.html": "deleted" });
      // The ignored path was never opened, so its bytes were never read.
      expect(opened.filter((path) => String(path).endsWith("ignored.html"))).toEqual([]);
    } finally {
      Object.defineProperty(process, "platform", platform);
      noFollowless.mockRestore();
    }
  });

  test.skipIf(process.platform === "win32")("a visible symlink is never read through and passes only by an explicit waiver of its link bytes", async () => {
    const cwd = scratch();
    git(cwd, "init", "-q");
    put(cwd, "docs/real.html", "<p>clean</p>\n");
    git(cwd, "add", ".");
    git(cwd, "commit", "-qm", "base");
    const outside = join(scratch(), "outside.html");
    writeFileSync(outside, "<p>a·b</p>\n");
    symlinkSync(outside, join(cwd, "page.html"));
    const ledgerPath = join(scratch(), "ledger.jsonl");
    await expect(runSlopGate({ cwd, files: ["page.html"], ledgerPath }))
      .rejects.toThrow("page.html is a symlink; the gate does not read through links");
    const scopeSeen: unknown[] = [];
    const waived = await runSlopGate({ cwd, files: ["page.html"], ledgerPath, waiver: "user asked for the link",
      authorizeWaiver: async (scope: unknown) => { scopeSeen.push(scope); return true; } });
    const linkBlob = spawnSync("git", ["hash-object", "--stdin"], { cwd, input: outside, encoding: "utf8" }).stdout.trim();
    expect(scopeSeen).toEqual([{ gate: "slop-gate", root: realpathSync(cwd), reason: "user asked for the link",
      files: [{ path: "page.html", fingerprint: sha256(Buffer.from(outside)) }] }]);
    expect(waived).toMatchObject({ waived: true, artifacts: [{ path: "page.html", sha256: sha256(Buffer.from(outside)) }], gateBlobs: { "page.html": linkBlob } });
  });

  test("slop waiver requires a fresh decision on the artifact bytes before recording", async () => {
    const cwd = scratch();
    git(cwd, "init", "-q");
    const body = `${KO_PLAIN}<p>저장·보관</p>\n`;
    put(cwd, "guide.html", body);
    const scopeSeen: unknown[] = [];
    const options = {
      cwd, files: ["guide.html"], waiver: "review exception requested",
      // The parent is a regular file: even the unfixed implementation cannot append a receipt here.
      ledgerPath: join(cwd, "guide.html", "unwritable"),
      authorizeWaiver: async (scope: unknown) => { scopeSeen.push(scope); return false; },
    };
    await expect(runSlopGate(options)).rejects.toBeInstanceOf(SlopGateRefusal);
    expect(scopeSeen).toEqual([{ gate: "slop-gate", root: realpathSync(cwd), reason: options.waiver,
      files: [{ path: "guide.html", fingerprint: sha256(body) }] }]);
    await expect(runSlopGate({ ...options, authorizeWaiver: undefined })).rejects.toBeInstanceOf(SlopGateRefusal);
    await expect(runSlopGate({ ...options, authorizeWaiver: async () => { throw new Error("confirmation unavailable"); } })).rejects.toBeInstanceOf(SlopGateRefusal);
  });

  test("HEAD에 있던 가운뎃점은 줄이 바뀌어도 세지 않고, 새로 잇거나 복사한 것만 센다", () => {
    const head = ["|  | 모델 1~30 · 값이 바뀌면 자동 변경 | PLC |  |", "설치 · 사용 방법", "그대로 · 둔다"];
    // A neighbouring cell or another word of the same line changed.
    expect(middleDotLines(["|  | 모델 1~30 · 값이 바뀌면 자동 변경 | PLC | 압입 판정 |", "설치 · 사용 절차", "그대로 · 둔다"], head)).toEqual([]);
    expect(middleDotLines([head[0]!, "설치 · 사용 · 보관 방법", head[2]!], head)).toEqual(["설치 · 사용 · 보관 방법"]);
    expect(middleDotLines([...head, "둘째 줄도 그대로 · 둔다"], head)).toEqual(["둘째 줄도 그대로 · 둔다"]);
    expect(middleDotLines(["저장·보관"], [])).toEqual(["저장·보관"]);
  });

  test("통과 기록이 없어도 규칙을 어기지 않은 문서는 막지 않고, 가운뎃점이 든 추가 줄은 막는다", async () => {
    const cwd = scratch();
    git(cwd, "init", "-q");
    put(cwd, ".gitignore", "ledger.jsonl\n");
    put(cwd, ".slop-gate.json", JSON.stringify({ visible: ["README.md"] }));
    put(cwd, "README.md", KO_PLAIN);
    const ledgerPath = join(cwd, "ledger.jsonl");
    expect((await runSlopGate({ cwd, files: ["README.md"], ledgerPath })).artifacts.map((artifact) => artifact.path)).toEqual(["README.md"]);
    put(cwd, "README.md", `${KO_PLAIN}설치·사용 방법은 아래에 있다.\n`);
    const refused = await runSlopGate({ cwd, files: ["README.md"], ledgerPath }).then(() => "", (error: Error) => error.message);
    expect(refused).toContain("gate: middle-dot (U+00B7)");
    expect(refused).toContain("- README.md");
    expect(refused).toContain("설치·사용");
  });

  test("저장소 밖: 선언 없는 문서도 slop_check가 심사한다", async () => {
    const dir = mkdtempSync(join(outsideBase(), ".slop-gate-test-"));
    roots.push(dir);
    const out = join(dir, "보고서.md");
    writeFileSync(out, KO_PLAIN);
    const reviewer = fakeReviewer(clean);
    const reviewed = await reviewFiles([out], undefined, deps(scratch(), reviewer.complete), signal);
    expect(reviewed.files[0]).toMatchObject({ status: "pass" });
    expect(reviewer.calls).toHaveLength(1);
  });
});

describe("턴 끝 게이트: 저장소 밖 보이는 산출물(공개 선언 불필요)", () => {
  type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;
  function session(cwd: string) {
    const handlers: Record<string, Handler[]> = {};
    const sent: { customType: string; content: string }[] = [];
    slopGate({
      zod, registerTool: () => {}, getActiveTools: () => ["slop_check"],
      on: (name: string, handler: Handler) => { (handlers[name] ??= []).push(handler); },
      sendMessage: (message: (typeof sent)[number]) => { sent.push(message); },
    } as unknown as ExtensionAPI);
    const emit = (name: string, event: Record<string, unknown>) => Promise.all((handlers[name] ?? []).map((handler) => handler(event, { cwd, agent: { kind: "main" } })));
    return {
      sent,
      input: () => emit("input", { source: "interactive", text: "보고서 만들어줘" }),
      tool: (toolName: string, input: Record<string, unknown>, details?: unknown) => emit("tool_result", { toolName, input, details, isError: false, content: [] }),
      end: () => emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }),
    };
  }
  const home = () => { const dir = mkdtempSync(join(outsideBase(), ".slop-gate-test-")); roots.push(dir); return dir; };

  test("a refused write does not add its existing target to the turn-end gate", async () => {
    const cwd = scratch();
    const artifact = join(home(), "page.html");
    process.env.OMP_SLOP_GATE_LEDGER = join(cwd, "ledger.jsonl");
    writeFileSync(artifact, "<p>Existing draft</p>");
    const s = session(cwd);
    await s.input();
    await s.tool("write", { path: artifact }, { refused: { by: "fixture" } });
    await s.end();
    expect(s.sent).toEqual([]);
  });

  test.each([{}, { by: 7 }])("malformed refusal metadata %j does not suppress a real write", async (refused) => {
    const cwd = scratch();
    const artifact = join(home(), "page.html");
    process.env.OMP_SLOP_GATE_LEDGER = join(cwd, "ledger.jsonl");
    const s = session(cwd);
    await s.input();
    writeFileSync(artifact, "<p>New draft</p>");
    await s.tool("write", { path: artifact }, { refused });
    await s.end();
    expect(s.sent).toEqual([expect.objectContaining({ customType: WARNING_TYPE, content: expect.stringContaining(artifact) })]);
  });

  test("an eval script error does not add the artifact named in unreachable code", async () => {
    const cwd = scratch();
    const artifact = join(home(), "page.html");
    process.env.OMP_SLOP_GATE_LEDGER = join(cwd, "ledger.jsonl");
    writeFileSync(artifact, "<p>Existing draft</p>");
    const s = session(cwd);
    await s.input();
    await s.tool("eval", { code: `throw new Error("fixture"); await Bun.write(${JSON.stringify(artifact)}, "unreachable");` }, { scriptError: true });
    await s.end();
    expect(s.sent).toEqual([]);
  });

  test("a Git artifact without a pass is named after the write without extending the turn", async () => {
    const cwd = scratch();
    expect(spawnSync("git", ["init", "-q"], { cwd }).status).toBe(0);
    expect(spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base"], { cwd }).status).toBe(0);
    process.env.OMP_SLOP_GATE_LEDGER = join(cwd, "ledger.jsonl");
    const s = session(cwd);
    await s.input();
    const path = join(cwd, "page.html");
    writeFileSync(path, `<p>${KO_PLAIN}</p>`);
    await s.tool("write", { path: "page.html" });
    await s.tool("write", { path: "page.html" });
    await s.end();
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toMatchObject({ customType: "slop-gate-notice", content: expect.stringContaining('slop_check {files:["page.html"]') });
    expect(readSlopRecords(process.env.OMP_SLOP_GATE_LEDGER)).toEqual([]);
  });

  test("선언 없는 저장소 밖 문서는 깨우고, 내부 기록 이름(HANDOFF.md)은 깨우지 않는다", () => {
    const cwd = scratch();
    process.env.OMP_SLOP_GATE_LEDGER = join(cwd, "ledger.jsonl");
    const plain = home();
    const s = session(cwd);
    s.input();
    writeFileSync(join(plain, "PC-SETUP.docx"), "PK-plain");
    writeFileSync(join(plain, "HANDOFF.md"), KO_PLAIN);
    s.tool("bash", { command: `cp a.docx ${join(plain, "PC-SETUP.docx")} && cp h.md ${join(plain, "HANDOFF.md")}` });
    s.end();
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]!.content).toContain(join(plain, "PC-SETUP.docx"));
    expect(s.sent[0]!.content).not.toContain("HANDOFF");
  });

  test(".slop-gate.json이 선언한 기본 비대상 형식(data/*.csv)도 저장소 밖에서 깨운다", () => {
    const cwd = scratch();
    process.env.OMP_SLOP_GATE_LEDGER = join(cwd, "ledger.jsonl");
    writeFileSync(join(cwd, ".slop-gate.json"), JSON.stringify({ visible: ["data/*.csv"] }));
    mkdirSync(join(cwd, "data"));
    const s = session(cwd);
    s.input();
    writeFileSync(join(cwd, "data", "prices.csv"), "품목,가격\n");
    s.tool("write", { path: "data/prices.csv" });
    s.end();
    expect(s.sent).toHaveLength(1);
  });

  test("[R1-5] git 밖 별칭(symlink)이 저장소 안 파일을 가리키면 턴 끝은 해시·깨움이 없다(커밋 게이트가 맡는다)", () => {
    const cwd = scratch();
    process.env.OMP_SLOP_GATE_LEDGER = join(cwd, "ledger.jsonl");
    const repo = scratch();
    spawnSync("git", ["init", "-q"], { cwd: repo });
    const dir = mkdtempSync(join(outsideBase(), ".slop-gate-test-"));
    roots.push(dir);
    const alias = join(dir, "alias.md");
    symlinkSync(join(repo, "private.md"), alias);
    const s = session(cwd);
    s.input();
    writeFileSync(join(repo, "private.md"), KO_PLAIN);
    s.tool("bash", { command: `cat > ${alias}` });
    s.end();
    expect(s.sent).toHaveLength(0);
  });

  test("[R2-1] git 밖 별칭 이름이 산출물처럼 보여도 실제 대상(테스트 fixture)으로 분류해 해시·깨움이 없다", () => {
    const cwd = scratch();
    process.env.OMP_SLOP_GATE_LEDGER = join(cwd, "ledger.jsonl");
    const dir = mkdtempSync(join(outsideBase(), ".slop-gate-test-"));
    roots.push(dir);
    mkdirSync(join(dir, "tests/fixtures"), { recursive: true });
    const alias = join(dir, "guide.md");
    symlinkSync(join(dir, "tests/fixtures/page.html"), alias);
    const s = session(cwd);
    s.input();
    writeFileSync(join(dir, "tests/fixtures/page.html"), `<p>${KO_PLAIN}</p>`);
    s.tool("bash", { command: `cat > ${alias}` });
    s.end();
    expect(s.sent).toHaveLength(0);
  });
});

describe("visible glob의 경계", () => {
  test("visible glob도 내부 기록·규칙 파일은 바꾸지 못한다", () => {
    for (const path of ["HANDOFF.md", "doc/history/2026/10/a.md", "Tools/x/rules/r.md"]) expect(classify(path, { visible: ["**"] }).visible).toBe(false);
    expect(classify("data/prices.csv", { visible: ["**"] }).visible).toBe(true);
  });
});

describe("reviewer 실패 진단: 실제 원인과 원문을 남기고, 실패는 통과가 될 수 없다", () => {
  const BROKEN = '{"files":[{"id":"a1","findings":[{"quote":"혁신적인 솔루션","rule":"humanizer:14","fix":"구체적으로"}]}';
  const answering = (answerFor: (call: number, ids: string[]) => string | Error) => {
    let call = 0;
    const complete: Complete = async (family, _system, prompt) => {
      const ids = [...prompt.matchAll(/<artifact id="(a\d+)"/g)].map((match) => match[1]!);
      const answer = answerFor(call++, ids);
      if (answer instanceof Error) throw answer;
      return { model: `fixture/${family}`, text: answer };
    };
    return complete;
  };
  const passes = (cwd: string) => readSlopRecords(join(cwd, "ledger.jsonl")).filter((record) => record.type === "slop-pass");

  test("바르게 escape한 ASCII 따옴표는 그대로 읽는다", () => {
    expect(parseAnswer('{"files":[{"id":"a1","findings":[{"quote":"그는 \\"혁신\\"이라 했다","rule":"humanizer:1","fix":"x"}]}]}')?.files[0]!.findings[0]!.quote).toBe('그는 "혁신"이라 했다');
  });

  test("닫는 괄호가 빠진 필수 답은 파서 오류와 원문을 남기고 통과가 없다", async () => {
    const cwd = scratch();
    writeFileSync(join(cwd, "a.md"), KO_PLAIN);
    const out = await reviewFiles(["a.md"], undefined, deps(cwd, answering(() => BROKEN)), signal);
    const required = out.reviewers!.find((status) => status.family === "anthropic")!;
    expect(required).toMatchObject({ status: "unparsable", raw: BROKEN });
    expect(required.error).toMatch(/invalid JSON: .*Expected/);
    expect(out.files[0]).toMatchObject({ status: "error" });
    expect(out.files[0]!.findings).toBeUndefined();
    const record = readSlopRecords(join(cwd, "ledger.jsonl")).find((item) => item.type === "slop-review");
    expect(record).toMatchObject({ reviewId: out.reviewId, files: [], failed: [{ reviewer: { status: "unparsable", raw: BROKEN } }] });
    expect(passes(cwd)).toHaveLength(0);
  });

  test("JSON은 맞는데 모양이 틀린 답과 끊긴 호출의 부분 답도 그 원인과 원문을 남긴다", async () => {
    for (const [answer, cause] of [['{"result":"ok"}', "valid JSON without a files[] array"], ['{"files":[{"id":"a1"}]}', "no findings[] array"]] as const) {
      const cwd = scratch();
      writeFileSync(join(cwd, "a.md"), KO_PLAIN);
      const out = await reviewFiles(["a.md"], undefined, deps(cwd, answering(() => answer)), signal);
      expect(out.reviewers!.find((status) => status.family === "anthropic")!.error).toContain(cause);
      expect(passes(cwd)).toHaveLength(0);
    }
    const cwd = scratch();
    writeFileSync(join(cwd, "a.md"), KO_PLAIN);
    const out = await reviewFiles(["a.md"], undefined, deps(cwd, answering(() => new ReviewerCallError("Model stopped: length", "fixture/anthropic", '{"files":['))), signal);
    expect(out.reviewers!.find((status) => status.family === "anthropic")).toMatchObject({ status: "error", model: "fixture/anthropic", raw: '{"files":[' });
  });

  test("묶음이 둘일 때 앞 묶음의 실패는 뒤 묶음의 성공이 덮지 않고, 실패한 파일은 resolve로도 통과가 없다", async () => {
    const cwd = scratch();
    writeFileSync(join(cwd, "a.md"), KO_PLAIN);
    writeFileSync(join(cwd, "b.md"), "Press Save to store the file in the Downloads folder. Press it again and the app adds a number to the name.\n".repeat(4));
    // 첫 묶음(a.md, a1)은 한 번 다시 물은 답까지 해석할 수 없다. 뒤 묶음은 깨끗하다. 묶음은 동시에 갈 수 있으므로 호출 순서가 아니라 묶음 내용으로 고른다.
    const out = await reviewFiles(["a.md", "b.md"], undefined, deps(cwd, answering((_call, ids) => (ids.includes("a1") ? "not json" : JSON.stringify(dirty(ids))))), signal);
    expect(out.reviewers!.find((status) => status.family === "anthropic")!.status).toBe("unparsable");
    expect(out.files.find((file) => file.file === "a.md")!.status).toBe("error");
    const b = out.files.find((file) => file.file === "b.md")!;
    expect(b.status).toBe("findings");
    const resolved = resolveFindings(out.reviewId!, [{ id: b.findings![0]!.id, status: "refuted", evidence: "공식 안내 문구를 그대로 옮긴 문장이다" }], deps(cwd, answering(() => "")));
    expect(resolved.passed).toEqual([join(cwd, "b.md")]);
    expect(passes(cwd).some((record) => record.path === join(cwd, "a.md"))).toBe(false);
  });
});

describe("[R1] 분류 거부권", () => {
  const repoWith = (files: Record<string, string>) => {
    const cwd = scratch();
    spawnSync("git", ["init", "-q"], { cwd });
    for (const [path, text] of Object.entries(files)) { mkdirSync(join(cwd, path, ".."), { recursive: true }); writeFileSync(join(cwd, path), text); }
    return cwd;
  };
  const internal = { "HANDOFF.md": KO_PLAIN, "tests/fixtures/page.html": `<p>${KO_PLAIN}</p>`, "rules/guide.md": KO_PLAIN };

  test("[R1-1] 빈 .publicignore나 visible:** 저장소에서도 내부·테스트·규칙 파일은 바이트·추출·reviewer 전에 빠진다", async () => {
    for (const extra of [{ ".publicignore": "" }, { ".slop-gate.json": JSON.stringify({ visible: ["**"] }) }]) {
      const cwd = repoWith({ ...internal, ...extra });
      const reviewer = fakeReviewer(clean);
      const extracted: string[] = [];
      const out = await reviewFiles(Object.keys(internal), undefined, deps(cwd, reviewer.complete, { extract: async (path) => { extracted.push(path); return extractVisible(path); } }), signal);
      expect(out.files.map((file) => file.status)).toEqual(["internal", "internal", "internal"]);
      expect(extracted).toHaveLength(0);
      expect(reviewer.all).toHaveLength(0);
    }
  });

  test("[R1-2] 저장소 밖 절대 경로도 내부·테스트 폴더는 대상이 아니다", async () => {
    const dir = mkdtempSync(join(outsideBase(), ".slop-gate-test-"));
    roots.push(dir);
    for (const [path, text] of Object.entries(internal)) { mkdirSync(join(dir, path, ".."), { recursive: true }); writeFileSync(join(dir, path), text); }
    expect(classify(join(dir, "tests/fixtures/page.html")).visible).toBe(false);
    expect(classify(join(dir, "rules/guide.md")).visible).toBe(false);
    const reviewer = fakeReviewer(clean);
    const out = await reviewFiles(Object.keys(internal).map((path) => join(dir, path)), undefined, deps(scratch(), reviewer.complete), signal);
    expect(out.files.map((file) => file.status)).toEqual(["internal", "internal", "internal"]);
    expect(reviewer.all).toHaveLength(0);
  });

  test("[R1-3] git이 무시한 새 파일도 보이는 산출물이면 심사한다(.publicignore는 대상을 정하지 않는다)", async () => {
    const cwd = repoWith({ ".publicignore": "", ".gitignore": "notes/\n", "notes/a.md": KO_PLAIN });
    const reviewer = fakeReviewer(clean);
    const out = await reviewFiles(["notes/a.md"], undefined, deps(cwd, reviewer.complete), signal);
    expect(out.files[0]).toMatchObject({ status: "pass" });
    expect(reviewer.calls).toHaveLength(1);
  });
});
