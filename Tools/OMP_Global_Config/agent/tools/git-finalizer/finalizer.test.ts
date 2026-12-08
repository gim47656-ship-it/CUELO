// git_finalize: waiver, check runner and staging cases, then the publication-check part of "git finalizer". Siblings: finalizer-boundary, finalizer-repository, finalizer-gates.
import { afterEach, describe, expect, test } from "bun:test";
import { watch, writeFileSync } from "node:fs";
import { access, chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { acceptWaiver } from "./waiver-origin";
import { cleanTempRoots, createRepository, git, nonTmpBase, refusalText, run, startFinalizer, startTool, TEST_TIMEOUT_MS } from "./finalizer-fixture";

afterEach(cleanTempRoots);

test("a waiver with a stated reason and named files passes without a dialog; a blank reason or no files refuses", async () => {
  const scope = { gate: "cross-review" as const, root: "/fixture", reason: "review chain reached its cap", files: [{ path: "source.ts", fingerprint: "fixture-content" }] };
  expect(await acceptWaiver()(scope)).toBe(true);
  expect(await acceptWaiver()({ ...scope, reason: "  " })).toBe(false);
  expect(await acceptWaiver()({ ...scope, files: [] })).toBe(false);
});

const runnerScenarios = process.platform === "win32"
  ? ["caller cancels running check", "runner cannot start"]
  : ["caller cancels running check", "runner cannot start", "runner crashes"];

test.each(runnerScenarios)("%s does not publish", async (scenario) => {
  const { root, work, remote } = await createRepository();
  const marker = join(root, "started");
  const command = scenario === "caller cancels running check" ? [process.execPath, "-e",
    "const fs = require('node:fs'); fs.writeFileSync(process.argv[1], 'started'); fs.watch('.');", marker]
    : scenario === "runner crashes" ? [process.execPath, "-e", "process.kill(process.pid, 'SIGKILL')"]
      : [join(root, "missing-check-runner")];
  await writeFile(join(work, ".finalize-checks.json"), JSON.stringify({ version: 1, checks: [{ name: "fixture", paths: ["a.txt"], command }] }));
  git(work, ["add", ".finalize-checks.json"]);
  git(work, ["commit", "-m", "configure checks"]);
  git(work, ["push"]);
  const head = git(work, ["rev-parse", "HEAD"]);
  const index = git(work, ["ls-files", "--stage"]);
  await writeFile(join(work, "a.txt"), "requested\n");
  const controller = new AbortController();
  const watcher = watch(root, (_event, file) => { if (file === "started") controller.abort(); });
  try {
    const outcome = await startTool(work, ["a.txt"], {}, join(root, "artifacts"), controller.signal);
    expect(outcome.output).toBeUndefined();
    expect(outcome.error?.message).toMatch(scenario === "caller cancels running check"
      ? /git_finalize failed at finalize-checks: fixture was cancelled/
      : scenario === "runner crashes" ? /git_finalize failed at finalize-checks: fixture was terminated by SIGKILL/
        : /git_finalize failed at finalize-checks: fixture could not start: .*ENOENT/);
    expect(git(work, ["ls-files", "--stage"])).toBe(index);
    expect(git(work, ["rev-parse", "HEAD"])).toBe(head);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(head);
  } finally { watcher.close(); }
}, TEST_TIMEOUT_MS);

test.each([[0, false], [7, false], [0, true]] as const)("candidate check rewriting tracked bytes (exit %s, isolated %s)", async (exit, isolated) => {
  const { root, work, remote } = await createRepository();
  await writeFile(join(work, ".finalize-checks.json"), JSON.stringify({ version: 1, checks: [{
    name: "rewrite", paths: ["a.txt"], command: [process.execPath, "-e",
      `require('node:fs').writeFileSync('a.txt', 'rewritten');process.exit(${exit});`],
  }] }));
  git(work, ["add", ".finalize-checks.json"]);
  git(work, ["commit", "-m", "configure mutating check"]);
  git(work, ["push"]);
  const head = git(work, ["rev-parse", "HEAD"]);
  const index = git(work, ["ls-files", "--stage"]);
  const worktrees = git(work, ["worktree", "list", "--porcelain"]);
  if (isolated) await writeFile(join(work, "b.txt"), "unrelated work\n");
  await writeFile(join(work, "a.txt"), "candidate");
  const outcome = await startTool(work, ["a.txt"], {}, join(root, "artifacts"));
  if (isolated) {
    expect(refusalText(outcome, "finalize-checks")).toContain("publication candidate inputs changed during the check");
    expect(await readFile(join(work, "b.txt"), "utf8")).toBe("unrelated work\n");
  } else {
    expect(outcome.output).toBeUndefined();
    expect(outcome.error?.message).toContain("publication candidate inputs changed during the check");
  }
  expect(await readFile(join(work, "a.txt"), "utf8")).toBe(isolated ? "candidate" : "rewritten");
  expect(git(work, ["worktree", "list", "--porcelain"])).toBe(worktrees);
  expect(git(work, ["ls-files", "--stage"])).toBe(index);
  expect(git(work, ["rev-parse", "HEAD"])).toBe(head);
  expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(head);
}, TEST_TIMEOUT_MS);

test("public-notes check from .finalize-checks.json refuses a banned model name in CHANGELOG.md before publishing", async () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../../../..");
  const config = JSON.parse(await readFile(join(repoRoot, ".finalize-checks.json"), "utf8"));
  const entry = config.checks.find((check: { name: string }) => check.name === "public-notes");
  expect(entry).toBeDefined();
  const { root, work, remote } = await createRepository();
  await mkdir(join(work, ".github", "scripts"), { recursive: true });
  await mkdir(join(work, "bin"), { recursive: true });
  await writeFile(join(work, "bin", "ci-local.mjs"), await readFile(join(repoRoot, "bin", "ci-local.mjs"), "utf8"));
  await writeFile(join(work, ".github", "scripts", "public-notes-scan.py"), await readFile(join(repoRoot, ".github", "scripts", "public-notes-scan.py"), "utf8"));
  await writeFile(join(work, ".finalize-checks.json"), JSON.stringify({ version: 1, checks: [entry] }));
  await writeFile(join(work, "CHANGELOG.md"), "# Changelog\n\n새 기능을 추가했다.\n");
  git(work, ["add", ".finalize-checks.json", ".github/scripts/public-notes-scan.py", "bin/ci-local.mjs", "CHANGELOG.md"]);
  git(work, ["commit", "-m", "configure public-notes"]);
  git(work, ["push"]);
  const head = git(work, ["rev-parse", "HEAD"]);
  await writeFile(join(work, "CHANGELOG.md"), "# Changelog\n\nGemini 연동을 추가했다.\n");
  const outcome = await startTool(work, ["CHANGELOG.md"], {}, join(root, "artifacts"));
  const text = outcome.error?.message ?? outcome.output?.content[0]?.text ?? "";
  expect(text).toContain("public-notes");
  expect(text).toContain("CHANGELOG.md:3: model name");
  expect(git(work, ["rev-parse", "HEAD"])).toBe(head);
  expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(head);
}, TEST_TIMEOUT_MS);

test.skipIf(process.platform === "win32")("failed staging rollback cannot return a normal refusal", async () => {
  const { root, work, remote } = await createRepository();
  const head = git(work, ["rev-parse", "HEAD"]);
  const blob = git(work, ["rev-parse", "HEAD:a.txt"]);
  await writeFile(join(work, "a.txt"), "changed");
  await writeFile(join(root, "git"), `#!/bin/sh\ncase " $* " in *" restore --staged "*) echo 'fixture: restore failed' >&2; exit 1;; esac\nexec "${Bun.which("git")}" "$@"\n`, { mode: 0o755 });
  const { result, output } = await startFinalizer(root, work, "failed-restore", ["a.txt"], "must fail",
    { gateBlobs: { "a.txt": blob } }, { ...process.env, PATH: `${root}:${process.env.PATH}` });
  expect(result.code).toBe(1);
  expect(output.refusedBy).toBeUndefined();
  expect(output.error).toContain("a.txt changed after the review check");
  expect(output.error).toContain("fixture: restore failed");
  expect(git(work, ["diff", "--cached", "--name-only"])).toBe("a.txt");
  expect(git(work, ["rev-parse", "HEAD"])).toBe(head);
  expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(head);
}, TEST_TIMEOUT_MS);

test("refused staging preserves an existing intent-to-add entry", async () => {
  const { root, work, remote } = await createRepository();
  const head = git(work, ["rev-parse", "HEAD"]);
  await writeFile(join(work, "new.txt"), "candidate\n");
  git(work, ["add", "-N", "--", "new.txt"]);
  const index = git(work, ["ls-files", "--stage"]);
  const result = await startFinalizer(root, work, "intent-to-add", ["new.txt"], "must fail", { gateBlobs: { "new.txt": "wrong" } });
  expect(result.output).toMatchObject({ ok: false, refusedBy: "cross-review" });
  expect(git(work, ["ls-files", "--stage"])).toBe(index);
  expect(git(work, ["diff", "--cached", "--ita-visible-in-index", "--name-only"])).toBe("new.txt");
  expect(await readFile(join(work, "new.txt"), "utf8")).toBe("candidate\n");
  expect(git(work, ["rev-parse", "HEAD"])).toBe(head);
  expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(head);
}, TEST_TIMEOUT_MS);

describe("git finalizer", () => {
  test("rejects an unrequested dependency before commit and publishes its self-contained control", async () => {
    const { root, remote, work } = await createRepository(nonTmpBase());
    const artifacts = join(root, "artifacts");
    await writeFile(join(work, "app.mjs"), "export {};\n");
    await writeFile(join(work, ".finalize-checks.json"), JSON.stringify({
      version: 1, checks: [{ name: "candidate smoke", paths: ["app.mjs"], command: [process.execPath, "app.mjs"] }],
    }));
    git(work, ["add", "--", "app.mjs", ".finalize-checks.json"]);
    git(work, ["commit", "-m", "configure candidate smoke"]);
    git(work, ["push"]);
    const head = git(work, ["rev-parse", "HEAD"]);
    const beforeWorktrees = git(work, ["worktree", "list", "--porcelain"]);

    await writeFile(join(work, "app.mjs"), 'import "./dep.mjs";\n');
    await writeFile(join(work, "dep.mjs"), "export {};\n");
    const refused = await startTool(work, ["app.mjs"], {}, artifacts);
    const text = refusalText(refused, "finalize-checks");
    expect(text).toMatch(/git_finalize failed at finalize-checks: candidate smoke exited 1/);
    expect(text).toContain("dep.mjs");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(head);
    expect(git(work, ["diff", "--cached", "--name-only"])).toBe("");
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(head);
    expect(git(work, ["worktree", "list", "--porcelain"])).toBe(beforeWorktrees);

    const passed = await startTool(work, ["app.mjs", "dep.mjs"], {}, artifacts);
    expect(passed.error).toBeUndefined();
    expect(passed.output).toMatchObject({ details: { stage: "complete" } });
    const commit = git(work, ["rev-parse", "HEAD"]);
    expect(commit).not.toBe(head);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(commit);
    expect(git(work, ["show", "--format=", "--name-only", "HEAD"]).split("\n")).toEqual(["app.mjs", "dep.mjs"]);
  }, TEST_TIMEOUT_MS);

  test("configured publication check refuses false before commit and pushes after true", async () => {
    const { root, remote, work } = await createRepository(nonTmpBase());
    const artifactsDir = join(root, "artifacts");
    const command = 'const fs = require("node:fs"); if (fs.readFileSync("a.txt", "utf8").trim() !== "to publish" || fs.readFileSync("b.txt", "utf8").trim() !== "base-b") process.exit(1)';
    await writeFile(join(work, ".finalize-checks.json"), JSON.stringify({
      version: 1, checks: [{ name: "fixture", paths: ["a.txt"], command: [process.execPath, "-e", command] }],
    }));
    git(work, ["add", "--", ".finalize-checks.json"]);
    git(work, ["commit", "-m", "configure checks"]);
    git(work, ["push"]);
    const head = git(work, ["rev-parse", "HEAD"]);
    await writeFile(join(work, "a.txt"), "broken\n");
    await writeFile(join(work, "b.txt"), "other session WIP\n");
    const failed = await startTool(work, ["a.txt"], {}, artifactsDir);
    const text = refusalText(failed, "finalize-checks");
    expect(text).toContain("git_finalize failed at finalize-checks: fixture exited 1");
    expect(text).toContain("b.txt");
    expect(text).toContain("isolated publication candidate");
    const log = text.match(/^Full log: (.+)$/m)?.[1];
    expect(log).toBeDefined();
    expect(await readFile(log!, "utf8")).toBe("");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(head);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(head);
    expect(git(work, ["diff", "--cached", "--name-only"])).toBe("");

    await writeFile(join(work, "a.txt"), "to publish\n");
    const passed = await startTool(work, ["a.txt"], {}, artifactsDir);
    expect(passed.error).toBeUndefined();
    expect(passed.output).toMatchObject({
      details: { stage: "complete" },
      content: [{ text: expect.stringMatching(/fixture ran \(\d+(?:\.\d+)?s\)/) }],
    });
    const commit = git(work, ["rev-parse", "HEAD"]);
    expect(commit).not.toBe(head);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(commit);
    expect(git(work, ["show", "--format=", "--name-only", "HEAD"])).toBe("a.txt");
    expect(await readFile(join(work, "b.txt"), "utf8")).toBe("other session WIP\n");
  }, TEST_TIMEOUT_MS);

  test("a wt/ session branch pushed to its own name defers checks to git_integrate; pushed to main it is checked", async () => {
    const { root, remote, work } = await createRepository(nonTmpBase());
    const artifactsDir = join(root, "artifacts");
    await writeFile(join(work, ".finalize-checks.json"), JSON.stringify({
      version: 1, checks: [{ name: "always fails", paths: ["a.txt"], command: [process.execPath, "-e", "process.exit(1)"] }],
    }));
    git(work, ["add", "--", ".finalize-checks.json"]);
    git(work, ["commit", "-m", "configure checks"]);
    git(work, ["push"]);
    const main = git(work, ["rev-parse", "HEAD"]);
    git(work, ["switch", "-c", "wt/topic"]);
    git(work, ["push", "-u", "origin", "wt/topic"]);
    await writeFile(join(work, "a.txt"), "session work\n");
    const deferred = await startTool(work, ["a.txt"], {}, artifactsDir);
    expect(deferred.error).toBeUndefined();
    expect(deferred.output).toMatchObject({
      details: { stage: "complete" },
      content: [{ text: expect.stringContaining("Finalize checks deferred") }],
    });
    const sessionHead = git(work, ["rev-parse", "HEAD"]);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/wt/topic"])).toBe(sessionHead);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(main);

    // Retargeted at the published branch, the deferred a.txt commit rides along with an unrelated file: its check runs.
    git(work, ["branch", "--set-upstream-to=origin/main"]);
    await writeFile(join(work, "b.txt"), "unrelated\n");
    const refused = await startTool(work, ["b.txt"], {}, artifactsDir);
    expect(refusalText(refused, "finalize-checks")).toContain("always fails exited 1");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(sessionHead);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(main);
  }, TEST_TIMEOUT_MS);

  test("a deferred session commit is bound to its pinned target and gated bytes under the lock", async () => {
    const { root, remote, work } = await createRepository(nonTmpBase());
    const artifactsDir = join(root, "artifacts");
    await writeFile(join(work, ".finalize-checks.json"), JSON.stringify({
      version: 1, checks: [{ name: "always fails", paths: ["a.txt"], command: [process.execPath, "-e", "process.exit(1)"] }],
    }));
    git(work, ["add", "--", ".finalize-checks.json"]);
    git(work, ["commit", "-m", "configure checks"]);
    git(work, ["push"]);
    const main = git(work, ["rev-parse", "HEAD"]);
    git(work, ["switch", "-c", "wt/topic"]);
    git(work, ["push", "-u", "origin", "wt/topic"]);
    const commitRun = (args: string[]) => args.some((arg) => arg.endsWith("finalizer.ps1")) && !args.includes("-PreflightOnly");

    // Retargeted after the deferral decision: the finalizer refuses instead of pushing unchecked bytes to main.
    await writeFile(join(work, "a.txt"), "raced\n");
    const raced = await startTool(work, ["a.txt"], {}, artifactsDir, undefined, (_command, args) => {
      if (commitRun(args)) git(work, ["branch", "--set-upstream-to=origin/main"]);
    });
    expect(raced.error?.message ?? JSON.stringify(raced.output)).toMatch(/Publication target changed/);
    expect(git(work, ["rev-parse", "HEAD"])).toBe(main);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(main);

    // Bytes rewritten after authorization are refused, not committed under the deferral.
    git(work, ["branch", "--set-upstream-to=origin/wt/topic"]);
    const rewritten = await startTool(work, ["a.txt"], {}, artifactsDir, undefined, (_command, args) => {
      if (commitRun(args)) writeFileSync(join(work, "a.txt"), "swapped\n");
    });
    expect(rewritten.error?.message ?? JSON.stringify(rewritten.output)).toMatch(/changed/);
    expect(git(work, ["rev-parse", "HEAD"])).toBe(main);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/wt/topic"])).toBe(main);
  }, TEST_TIMEOUT_MS);

  test("commits only declared files and preserves unrelated dirty files", async () => {
    const { root, remote, work } = await createRepository();
    await writeFile(join(work, "a.txt"), "changed-a\n");
    await writeFile(join(work, "unrelated.txt"), "keep-local\n");

    const { result, output } = await startFinalizer(root, work, "single", ["a.txt"], "change a");
    expect(result.code, result.stderr || result.stdout).toBe(0);
    expect(output.ok).toBe(true);
    expect(output.stage).toBe("complete");
    expect(git(work, ["diff-tree", "--no-commit-id", "--name-only", "-r", output.commitSha!])).toBe("a.txt");
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(output.commitSha!);
    expect(git(work, ["status", "--short"])).toBe("?? unrelated.txt");
    expect(run("git", ["diff", "--cached", "--quiet", "--exit-code"], work).code).toBe(0);
  }, TEST_TIMEOUT_MS);

  test("refuses to commit a file whose staged blob differs from the one the cross-review gate checked", async () => {
    const { root, remote, work } = await createRepository();
    const before = git(work, ["rev-parse", "HEAD"]);
    await writeFile(join(work, "a.txt"), "reviewed-a\n");
    const checked = git(work, ["hash-object", "a.txt"]);
    await writeFile(join(work, "a.txt"), "edited-after-the-gate\n");

    const stale = await startFinalizer(root, work, "gate-stale", ["a.txt"], "must fail", { gateBlobs: { "a.txt": checked } });
    expect(stale.result.code).toBe(1);
    expect(stale.output.stage).toBe("cross-review-verify");
    expect(stale.output.error).toContain("a.txt changed after the review check");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(before);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(before);
    expect(git(work, ["diff", "--cached", "--name-only"])).toBe("");
    expect(await Bun.file(join(work, "a.txt")).text()).toBe("edited-after-the-gate\n");

    const current = git(work, ["hash-object", "a.txt"]);
    const fresh = await startFinalizer(root, work, "gate-fresh", ["a.txt"], "matches", { gateBlobs: { "a.txt": current } });
    expect(fresh.result.code, fresh.result.stderr || fresh.result.stdout).toBe(0);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(fresh.output.commitSha!);
  }, TEST_TIMEOUT_MS);

  test("refuses a path the cross-review gate never checked and a file that was clean at the gate but changed before staging", async () => {
    const { root, remote, work } = await createRepository();
    const before = git(work, ["rev-parse", "HEAD"]);
    const cleanBlob = git(work, ["hash-object", "a.txt"]);
    await writeFile(join(work, "a.txt"), "changed-after-clean-gate\n");
    await writeFile(join(work, "b.txt"), "also-changed\n");

    const clean = await startFinalizer(root, work, "gate-clean-then-changed", ["a.txt"], "must fail", { gateBlobs: { "a.txt": cleanBlob } });
    expect(clean.result.code).toBe(1);
    expect(clean.output.stage).toBe("cross-review-verify");
    expect(clean.output.error).toContain("a.txt changed after the review check");

    const unchecked = await startFinalizer(root, work, "gate-unchecked", ["a.txt", "b.txt"], "must fail", {
      gateBlobs: { "a.txt": git(work, ["hash-object", "a.txt"]) },
    });
    expect(unchecked.result.code).toBe(1);
    expect(unchecked.output.stage).toBe("cross-review-verify");
    expect(unchecked.output.error).toContain("b.txt was not part of the change set the gate checked");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(before);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(before);
    expect(git(work, ["diff", "--cached", "--name-only"])).toBe("");
  }, TEST_TIMEOUT_MS);

  test("stops before push when a commit hook rewrites a gated file, keeping the local commit", async () => {
    const { root, remote, work } = await createRepository();
    const before = git(work, ["rev-parse", "HEAD"]);
    await writeFile(join(work, "a.txt"), "reviewed-a\n");
    const checked = git(work, ["hash-object", "a.txt"]);
    const hook = join(work, ".git", "hooks", "pre-commit");
    await writeFile(hook, "#!/bin/sh\necho rewritten-by-hook >> a.txt\ngit add a.txt\n");
    await chmod(hook, 0o755);

    const { result, output } = await startFinalizer(root, work, "gate-hook", ["a.txt"], "hook rewrites", { gateBlobs: { "a.txt": checked } });
    expect(result.code).toBe(1);
    expect(output.stage).toBe("cross-review-verify");
    expect(output.error).toContain("holds a different blob for a.txt");
    expect(output.error).toContain("NOT pushed");
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(before);
    expect(git(work, ["rev-parse", "HEAD"])).toBe(output.commitSha!);
    expect(output.commitSha).not.toBe(before);
  }, TEST_TIMEOUT_MS);

  test.skipIf(process.platform === "win32")("preserves distinct case-sensitive file names", async () => {
    const { root, work } = await createRepository();
    await writeFile(join(work, "a.txt"), "lowercase\n");
    await writeFile(join(work, "A.txt"), "uppercase\n");
    const { result, output } = await startFinalizer(root, work, "case-sensitive", ["a.txt", "A.txt"], "two different files");
    expect(result.code, result.stderr || result.stdout).toBe(0);
    expect(git(work, ["diff-tree", "--no-commit-id", "--name-only", "-r", output.commitSha!]).split("\n").sort()).toEqual(["A.txt", "a.txt"]);
  }, TEST_TIMEOUT_MS);

  test("keeps ordinary repositories without a source helper unchanged", async () => {
    const { work, remote } = await createRepository();
    await writeFile(join(work, "a.txt"), "changed-without-helper\n");

    const { error, output } = await startTool(work, ["a.txt"]);
    expect(error).toBeUndefined();
    expect(output).toBeDefined();
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(git(work, ["rev-parse", "HEAD"]));
  }, TEST_TIMEOUT_MS);

  test("exports memories before the commit and carries the changed transport in it", async () => {
    const { work, remote } = await createRepository();
    const syncDir = join(work, "Tools", "OMP_Global_Config", "memory-sync");
    await mkdir(syncDir, { recursive: true });
    await writeFile(join(syncDir, "sync.ts"),
      "const [mode, root] = process.argv.slice(2);\n"
      + "if (mode !== 'export') process.exit(2);\n"
      + "await Bun.write(root + '/Tools/OMP_Global_Config/memory-sync/memories.jsonl', 'lesson-from-this-pc\\n');\n");
    await writeFile(join(work, "a.txt"), "changed-with-memory\n");

    const { error, output } = await startTool(work, ["a.txt"]);
    expect(error).toBeUndefined();
    const sha = git(work, ["rev-parse", "HEAD"]);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(sha);
    expect(git(work, ["diff-tree", "--no-commit-id", "--name-only", "-r", sha]).split(/\r?\n/).sort())
      .toEqual(["Tools/OMP_Global_Config/memory-sync/memories.jsonl", "a.txt"]);
    expect(JSON.stringify(output)).toContain("memories.jsonl");
  }, TEST_TIMEOUT_MS);

  test("still commits the requested files when the memory export fails", async () => {
    const { work } = await createRepository();
    const syncDir = join(work, "Tools", "OMP_Global_Config", "memory-sync");
    await mkdir(syncDir, { recursive: true });
    await writeFile(join(syncDir, "sync.ts"), "console.error('bank locked'); process.exit(1);\n");
    await writeFile(join(work, "a.txt"), "changed-memory-fails\n");

    const { error, output } = await startTool(work, ["a.txt"]);
    expect(error).toBeUndefined();
    expect(git(work, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"])).toBe("a.txt");
    expect(JSON.stringify(output)).toContain("bank locked");
  }, TEST_TIMEOUT_MS);

  test("names the error line of a crashed memory export instead of the runtime banner", async () => {
    const { work } = await createRepository();
    const syncDir = join(work, "Tools", "OMP_Global_Config", "memory-sync");
    await mkdir(syncDir, { recursive: true });
    await writeFile(join(syncDir, "sync.ts"), "throw new Error('bank schema mismatch');\n");
    await writeFile(join(work, "a.txt"), "changed-memory-crashes\n");

    const { error, output } = await startTool(work, ["a.txt"]);
    expect(error).toBeUndefined();
    const text = JSON.stringify(output);
    expect(text).toContain("기억 export 실패(커밋은 진행): error: bank schema mismatch");
    expect(text).not.toContain("Bun v");
  }, TEST_TIMEOUT_MS);

  test("exports memories from a linked worktree without node_modules through the main checkout's sync script", async () => {
    const { root, work } = await createRepository();
    const syncDir = join(work, "Tools", "OMP_Global_Config", "memory-sync");
    await mkdir(syncDir, { recursive: true });
    // Like the real sync.ts, the script reaches its dependency through the checkout's node_modules, which a new worktree lacks.
    await writeFile(join(syncDir, "sync.ts"),
      "import { line } from '../../../node_modules/memory-dep/index.ts';\n"
      + "const [mode, root] = process.argv.slice(2);\n"
      + "if (mode !== 'export') process.exit(2);\n"
      + "await Bun.write(root + '/Tools/OMP_Global_Config/memory-sync/memories.jsonl', line);\n");
    git(work, ["add", "--", "Tools/OMP_Global_Config/memory-sync/sync.ts"]);
    git(work, ["commit", "-m", "sync script"]);
    await mkdir(join(work, "node_modules", "memory-dep"), { recursive: true });
    await writeFile(join(work, "node_modules", "memory-dep", "index.ts"), "export const line = 'lesson-from-a-worktree\\n';\n");
    const linked = join(root, "work-worktrees", "wt-a");
    git(work, ["worktree", "add", "-b", "wt/a", linked]);
    await writeFile(join(linked, "a.txt"), "changed-in-worktree\n");

    const { error, output } = await startTool(linked, ["a.txt"]);
    expect(error).toBeUndefined();
    expect(JSON.stringify(output)).not.toContain("기억 export 실패");
    expect(git(linked, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]).split(/\r?\n/).sort())
      .toEqual(["Tools/OMP_Global_Config/memory-sync/memories.jsonl", "a.txt"]);
    expect(await readFile(join(linked, "Tools", "OMP_Global_Config", "memory-sync", "memories.jsonl"), "utf8")).toBe("lesson-from-a-worktree\n");
    await expect(access(join(syncDir, "memories.jsonl"))).rejects.toThrow();
  }, TEST_TIMEOUT_MS);
});
