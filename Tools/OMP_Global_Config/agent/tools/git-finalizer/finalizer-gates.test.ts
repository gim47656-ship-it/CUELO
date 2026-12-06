// git_finalize: HANDOFF and document-root notes of "git finalizer", the cross-family review gate and the AI-slop gate (split from finalizer.test.ts).
import { afterEach, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runResolve, runReview, spawnExec } from "../../extensions/lib/cross-review";
import { createRoutingLedger, readCrossReviewRecords } from "../../extensions/lib/routing-ledger";
import { appendSlopRecord, readSlopRecords, runSlopGate, sha256 } from "../../extensions/lib/slop-gate";
import { cleanTempRoots, createAdditionalRepository, createRepository, git, refusalText, startFinalizer, startTool, TEST_TIMEOUT_MS } from "./finalizer-fixture";

afterEach(cleanTempRoots);

describe("git finalizer", () => {
  test("notes a source commit with no HANDOFF.md up to the repository root and stays quiet once one exists", async () => {
    const { work, remote } = await createRepository();
    await mkdir(join(work, "proj", "src"), { recursive: true });
    await writeFile(join(work, "proj", "src", "Main.vb"), "first\n");

    const first = await startTool(work, ["proj/src/Main.vb"]);
    expect(first.error).toBeUndefined();
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(git(work, ["rev-parse", "HEAD"]));
    expect(JSON.stringify(first.output)).toContain("`proj/src`에서 저장소 루트까지 HANDOFF.md가 없다");

    await writeFile(join(work, "proj", "src", "Main.vb"), "second\n");
    await writeFile(join(work, "proj", "HANDOFF.md"), "# proj\n");
    const withProjectHandoff = await startTool(work, ["proj/src/Main.vb", "proj/HANDOFF.md"]);
    expect(withProjectHandoff.error).toBeUndefined();
    expect(JSON.stringify(withProjectHandoff.output)).not.toContain("HANDOFF 확인");

    await mkdir(join(work, "other"), { recursive: true });
    await writeFile(join(work, "other", "tool.ts"), "export {};\n");
    await writeFile(join(work, "HANDOFF.md"), "# root\n");
    const withRootHandoff = await startTool(work, ["other/tool.ts", "HANDOFF.md"]);
    expect(withRootHandoff.error).toBeUndefined();
    expect(JSON.stringify(withRootHandoff.output)).not.toContain("HANDOFF 확인");
  }, TEST_TIMEOUT_MS);

  test("judges doc/ and document or image files against the target repository root, not the cwd or request text", async () => {
    const { root, work } = await createRepository();
    await mkdir(join(work, "assets"), { recursive: true });
    await writeFile(join(work, "assets", "app.ico"), "icon\n");
    await writeFile(join(work, "README.rst"), "readme\n");
    const docsOnly = await startTool(work, ["assets/app.ico", "README.rst"]);
    expect(docsOnly.error).toBeUndefined();
    expect(JSON.stringify(docsOnly.output)).not.toContain("HANDOFF 확인");

    await mkdir(join(work, "doc"), { recursive: true });
    await writeFile(join(work, "doc", "example.ts"), "export const example = 1;\n");
    const insideDoc = await startTool(join(work, "doc"), ["example.ts"]);
    expect(insideDoc.error).toBeUndefined();
    expect(JSON.stringify(insideDoc.output)).not.toContain("HANDOFF 확인");

    await mkdir(join(root, "doc"));
    const sibling = await createAdditionalRepository(root, "doc/core");
    await mkdir(join(sibling.work, "src"));
    await writeFile(join(sibling.work, "src", "main.ts"), "export const core = 1;\n");
    const underDocAncestor = await startTool(work, ["../doc/core/src/main.ts"], { outsideCwdReason: "user named the doc/core repo" });
    expect(underDocAncestor.error).toBeUndefined();
    expect(git(sibling.work, ["--git-dir", sibling.remote, "rev-parse", "refs/heads/main"])).toBe(git(sibling.work, ["rev-parse", "HEAD"]));
    expect(JSON.stringify(underDocAncestor.output)).toContain("`../doc/core/src`에서 저장소 루트까지 HANDOFF.md가 없다");
  }, TEST_TIMEOUT_MS);
});

const wipe = "import { rmSync } from \"node:fs\";\nexport const wipe = (path: string) => rmSync(path, { recursive: true });\n";

async function reviewAndResolve(work: string, ledger: string, files: string[]) {
  const store = createRoutingLedger(ledger);
  const deps = {
    cwd: work, sessionId: "gate-test", mainModel: "anthropic/claude-opus-5-5", exec: spawnExec(),
    readAll: () => readCrossReviewRecords(ledger), append: (record: Parameters<typeof store.append>[0]) => store.append(record),
    snapshotRoot: join(dirname(ledger), "snapshots"),
    complete: async () => ({ model: "openai-codex/gpt-6-astra", text: "{\"findings\":[]}" }),
  };
  const startedAt = Date.UTC(2100, 0);
  const review = await runReview({ files, acceptance: "must not delete", authors: ["main"], checks: ["./check"], sessionRuns: [{ tool: "bash", command: "./check", exitCode: 0, isError: false, output: "", startedAt, endedAt: startedAt + 1, dirs: [realpathSync(work)] }] }, deps, new AbortController().signal);
  return runResolve({ reviewId: review.reviewId, resolutions: [] }, deps);
}

describe("cross-family review gate", () => {
  const savedLedger = process.env.OMP_CROSS_REVIEW_LEDGER;
  afterEach(() => {
    if (savedLedger === undefined) delete process.env.OMP_CROSS_REVIEW_LEDGER;
    else process.env.OMP_CROSS_REVIEW_LEDGER = savedLedger;
  });

  test("commits and pushes a size-only change with exactly one advisory line", async () => {
    const { root, work, remote } = await createRepository();
    const ledger = join(root, "ledger.jsonl");
    process.env.OMP_CROSS_REVIEW_LEDGER = ledger;
    const files = ["alpha.ts", "beta.ts", "gamma.ts"];
    for (const file of files) await writeFile(join(work, file), "void 0;\n".repeat(20));
    const { error, output } = await startTool(work, files);
    expect(error).toBeUndefined();
    expect(output?.content[0]?.text.split("\n").filter((line) => line.startsWith("Review size ")))
      .toEqual(["Review size (advisory): 3 gated code file(s), 60 changed line(s)."]);
    expect(readCrossReviewRecords(ledger)).toEqual([]);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(git(work, ["rev-parse", "HEAD"]));
  }, TEST_TIMEOUT_MS);

  test("refuses a marker-hitting code change, passes after review+resolve, and never gates docs", async () => {
    const { root, work, remote } = await createRepository();
    const ledger = join(root, "ledger.jsonl");
    process.env.OMP_CROSS_REVIEW_LEDGER = ledger;
    const before = git(work, ["rev-parse", "HEAD"]);

    await writeFile(join(work, "wipe.ts"), wipe);
    const refused = await startTool(work, ["wipe.ts"]);
    const text = refusalText(refused, "cross-review");
    expect(text).toContain("git_finalize failed at cross-review");
    expect(text).toContain("marker deletion at L2");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(before);
    expect(git(work, ["diff", "--cached", "--name-only"])).toBe("");
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(before);

    const resolved = await reviewAndResolve(work, ledger, ["wipe.ts"]);
    expect(resolved.pass).toBe(true);
    const afterPass = Date.UTC(2100, 0) + 1_000;
    const branch = [
      { type: "message", timestamp: new Date(afterPass).toISOString(), message: { role: "assistant", content: [{ type: "toolCall", id: "failed", name: "bash", arguments: { command: "./check" } }] } },
      { type: "custom", customType: "cross-review-run-dirs", data: { toolCallId: "failed", dirs: [realpathSync(work)] } },
      { type: "message", message: { role: "toolResult", toolCallId: "failed", timestamp: afterPass + 1, details: { exitCode: 1 }, isError: true } },
    ];
    const failure = await startTool(work, ["wipe.ts"], {}, undefined, undefined, undefined, branch);
    expect(refusalText(failure, "cross-review")).toContain("Rerun `./check`");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(before);
    const store = createRoutingLedger(ledger);
    const rerun = { tool: "bash" as const, command: "./check", exitCode: 0, isError: false, output: "",
      startedAt: afterPass + 2, endedAt: afterPass + 3, dirs: [realpathSync(work)] };
    expect(await runResolve({ reviewId: resolved.reviewId, resolutions: [], sessionRuns: [rerun] }, {
      exec: spawnExec(), readAll: () => readCrossReviewRecords(ledger), append: store.append,
    })).toMatchObject({ pass: true });
    const passed = await startTool(work, ["wipe.ts"], {}, undefined, undefined, undefined, branch);
    expect(passed.error).toBeUndefined();
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(git(work, ["rev-parse", "HEAD"]));

    await writeFile(join(work, "a.txt"), "docs-only change with rm -rf and password\n");
    const docs = await startTool(work, ["a.txt"]);
    expect(docs.error).toBeUndefined();
  }, TEST_TIMEOUT_MS);

  test("a reviewed code file and the generated memory transport are committed together under the locked blob check", async () => {
    const { root, work, remote } = await createRepository();
    const ledger = join(root, "ledger.jsonl");
    process.env.OMP_CROSS_REVIEW_LEDGER = ledger;
    const syncDir = join(work, "Tools", "OMP_Global_Config", "memory-sync");
    await mkdir(syncDir, { recursive: true });
    await writeFile(join(syncDir, "sync.ts"),
      "const [mode, root] = process.argv.slice(2);\n"
      + "if (mode !== 'export') process.exit(2);\n"
      + "await Bun.write(root + '/Tools/OMP_Global_Config/memory-sync/memories.jsonl', 'lesson-from-this-pc\\n');\n");
    await writeFile(join(work, "wipe.ts"), wipe);
    expect((await reviewAndResolve(work, ledger, ["wipe.ts"])).pass).toBe(true);

    const { error, output } = await startTool(work, ["wipe.ts"]);
    expect(error).toBeUndefined();
    const sha = git(work, ["rev-parse", "HEAD"]);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(sha);
    expect(git(work, ["diff-tree", "--no-commit-id", "--name-only", "-r", sha]).split(/\r?\n/).sort())
      .toEqual(["Tools/OMP_Global_Config/memory-sync/memories.jsonl", "wipe.ts"]);
    expect(JSON.stringify(output)).toContain("memories.jsonl");
  }, TEST_TIMEOUT_MS);

  test("declared high-risk code is refused without review, and a stated waiver reason passes it and is recorded", async () => {
    const { root, work } = await createRepository();
    process.env.OMP_CROSS_REVIEW_LEDGER = join(root, "ledger.jsonl");
    await writeFile(join(work, "plain.ts"), "export const one = 1;\n");
    const declared = await startTool(work, ["plain.ts"], { crossReviewHighRisk: ["plain.ts"] });
    expect(refusalText(declared, "cross-review")).toContain("declared high-risk");
    await startTool(work, ["plain.ts"], { crossReviewHighRisk: ["plain.ts"], crossReviewWaiver: "user approved skipping review" });
    expect(readCrossReviewRecords(join(root, "ledger.jsonl"))).toEqual([expect.objectContaining({ type: "cross-review-waiver", reason: "user approved skipping review" })]);
  }, TEST_TIMEOUT_MS);
});

describe("AI-slop gate", () => {
  const savedLedger = process.env.OMP_SLOP_GATE_LEDGER;
  afterEach(() => {
    if (savedLedger === undefined) delete process.env.OMP_SLOP_GATE_LEDGER;
    else process.env.OMP_SLOP_GATE_LEDGER = savedLedger;
  });
  const readme = "# 소개\n\n저장 버튼을 누르면 파일이 내려받기 폴더에 들어간다.\n";

  function passFor(ledger: string, abs: string, content: string): void {
    appendSlopRecord(ledger, { type: "slop-pass", path: abs, sha256: sha256(content), reviewedAt: "2026-10-26T00:00:00Z", model: "fake/reviewer", reviewId: "slop-test", findings: [] });
  }

  /** The slop gate covers public artifacts only: the work tree gets a root .publicignore (as CUELO-private has), so its README/docs are public. */
  async function publicRepository() {
    const repository = await createRepository();
    await writeFile(join(repository.work, ".publicignore"), "/private/\n");
    return repository;
  }

  test("commits a visible artifact without a slop pass, and refuses only added middle-dot lines", async () => {
    const { root, work, remote } = await publicRepository();
    const ledger = join(root, "slop.jsonl");
    process.env.OMP_SLOP_GATE_LEDGER = ledger;

    await writeFile(join(work, "page.html"), readme);
    const passed = await startTool(work, ["page.html"]);
    expect(passed.error).toBeUndefined();
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(git(work, ["rev-parse", "HEAD"]));
    expect(readSlopRecords(ledger)).toEqual([]);

    const before = git(work, ["rev-parse", "HEAD"]);
    await writeFile(join(work, "page.html"), `${readme}저장·보관 방법을 더했다.\n`);
    const refused = await startTool(work, ["page.html"]);
    const text = refusalText(refused, "slop-gate");
    expect(text).toContain("git_finalize failed at slop-gate");
    expect(text).toContain("gate: middle-dot (U+00B7)");
    expect(text).toContain("- page.html");
    expect(text).toContain("저장·보관");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(before);
    expect(git(work, ["diff", "--cached", "--name-only"])).toBe("");
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(before);
  }, TEST_TIMEOUT_MS);

  test("the cross-review refusal does not demand slop passes for visible artifacts", async () => {
    const { root, work, remote } = await publicRepository();
    const ledger = join(root, "slop.jsonl");
    process.env.OMP_SLOP_GATE_LEDGER = ledger;
    const before = git(work, ["rev-parse", "HEAD"]);
    await writeFile(join(work, "wipe.ts"), wipe);
    await writeFile(join(work, "page.html"), readme);
    const refused = await startTool(work, ["wipe.ts", "page.html"]);
    const text = refusalText(refused, "cross-review");
    expect(text).toContain("failed at cross-review");
    expect(text).not.toContain("slop_check {files:");
    expect(readSlopRecords(ledger)).toEqual([]);
    expect(git(work, ["rev-parse", "HEAD"])).toBe(before);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(before);
    expect(git(work, ["diff", "--cached", "--name-only"])).toBe("");
  }, TEST_TIMEOUT_MS);

  test("the cross-review refusal does not demand a slop_check pass for a binary Office artifact", async () => {
    const { root, work } = await publicRepository();
    process.env.OMP_SLOP_GATE_LEDGER = join(root, "slop.jsonl");
    await writeFile(join(work, "wipe.ts"), wipe);
    await writeFile(join(work, "report.docx"), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0]));
    const refused = await startTool(work, ["wipe.ts", "report.docx"]);
    const text = refusalText(refused, "cross-review");
    expect(text).toContain("failed at cross-review");
    expect(text).not.toContain("slop_check {files:");
    expect(git(work, ["diff", "--cached", "--name-only"])).toBe("");
  }, TEST_TIMEOUT_MS);

  test("never gates code, tests, internal records or data files, and the gate hands finalizer the blob of the checked bytes", async () => {
    const { root, work } = await publicRepository();
    process.env.OMP_SLOP_GATE_LEDGER = join(root, "slop.jsonl");
    await mkdir(join(work, "doc", "history"), { recursive: true });
    await writeFile(join(work, "doc", "history", "record.md"), "내부 기록\n");
    await writeFile(join(work, "HANDOFF.md"), "# handoff\n");
    await writeFile(join(work, "README.md"), readme);
    await writeFile(join(work, "a.txt"), "data change\n");
    const internal = await startTool(work, ["doc/history/record.md", "HANDOFF.md", "README.md", "a.txt"]);
    expect(internal.error).toBeUndefined();

    await writeFile(join(work, "b.txt"), "plain data\n");
    await writeFile(join(work, "guide.html"), readme);
    passFor(join(root, "slop.jsonl"), join(work, "guide.html"), readme);
    const outcome = await runSlopGate({ cwd: work, files: ["guide.html", "b.txt"], ledgerPath: join(root, "slop.jsonl") });
    expect(outcome.artifacts).toEqual([{ path: "guide.html", sha256: sha256(readme) }]);
    expect(outcome.gateBlobs).toEqual({ "guide.html": git(work, ["hash-object", "guide.html"]), "b.txt": git(work, ["hash-object", "b.txt"]) });
  }, TEST_TIMEOUT_MS);

  test("a mixed commit keeps the cross-review gate in force: reviewed code and a passed document are committed together, and an unreviewed code file is still refused at cross-review", async () => {
    const { root, work, remote } = await publicRepository();
    const slopLedger = join(root, "slop.jsonl");
    const crossLedger = join(root, "cross.jsonl");
    process.env.OMP_SLOP_GATE_LEDGER = slopLedger;
    const savedCross = process.env.OMP_CROSS_REVIEW_LEDGER;
    process.env.OMP_CROSS_REVIEW_LEDGER = crossLedger;
    try {
      await writeFile(join(work, "wipe.ts"), wipe);
      await writeFile(join(work, "page.html"), readme);
      passFor(slopLedger, join(work, "page.html"), readme);
      const refused = await startTool(work, ["wipe.ts", "page.html"]);
      expect(refusalText(refused, "cross-review")).toContain("failed at cross-review");

      expect((await reviewAndResolve(work, crossLedger, ["wipe.ts"])).pass).toBe(true);
      const passed = await startTool(work, ["wipe.ts", "page.html"]);
      expect(passed.error).toBeUndefined();
      const sha = git(work, ["rev-parse", "HEAD"]);
      expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(sha);
      expect(git(work, ["diff-tree", "--no-commit-id", "--name-only", "-r", sha]).split(/\r?\n/).sort()).toEqual(["page.html", "wipe.ts"]);
    } finally {
      if (savedCross === undefined) delete process.env.OMP_CROSS_REVIEW_LEDGER;
      else process.env.OMP_CROSS_REVIEW_LEDGER = savedCross;
    }
  }, TEST_TIMEOUT_MS);

  test("a waiver reason waives a middle-dot refusal without a dialog and records the reason", async () => {
    const { root, work } = await publicRepository();
    const ledger = join(root, "slop.jsonl");
    process.env.OMP_SLOP_GATE_LEDGER = ledger;
    await writeFile(join(work, "page.html"), `${readme}저장·보관\n`);
    await startTool(work, ["page.html"], { slopGateWaiver: "user approved skipping the slop check" });
    expect(readSlopRecords(ledger)).toEqual([expect.objectContaining({ type: "slop-waiver", reason: "user approved skipping the slop check" })]);
  }, TEST_TIMEOUT_MS);

  test("a pass for the content does not cover a file whose bytes differ at the lock: the blob check still refuses", async () => {
    const { root, remote, work } = await publicRepository();
    const ledger = join(root, "slop.jsonl");
    process.env.OMP_SLOP_GATE_LEDGER = ledger;
    const before = git(work, ["rev-parse", "HEAD"]);
    await writeFile(join(work, "page.html"), readme);
    passFor(ledger, join(work, "page.html"), readme);
    const outcome = await runSlopGate({ cwd: work, files: ["page.html"], ledgerPath: ledger });
    await writeFile(join(work, "page.html"), `${readme}게이트 뒤에 바뀐 줄\n`);
    const { result, output } = await startFinalizer(root, work, "slop-late-change", ["page.html"], "late change", { gateBlobs: outcome.gateBlobs });
    expect(result.code).toBe(1);
    expect(output.stage).toBe("cross-review-verify");
    expect(output.error).toContain("page.html changed after the review check");
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(before);
  }, TEST_TIMEOUT_MS);
});
