// git_finalize: leftover notice, repository discovery and push/upstream cases of "git finalizer", plus WSL executor selection (split from finalizer.test.ts).
import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasPosixGitdirWorktree, windowsDrivePaths } from "./index";
import { selectGitExecutor, windowsPathToPosix } from "./wsl-git";
import { cleanTempRoots, createAdditionalRepository, createRepository, git, refusalText, run, startFinalizer, startTool, tempRoots, TEST_TIMEOUT_MS } from "./finalizer-fixture";

afterEach(cleanTempRoots);

describe("first publication", () => {
  async function fresh(remote?: string) {
    const work = await mkdtemp(join(tmpdir(), "first-publication-"));
    tempRoots.push(work);
    git(work, ["init", "--initial-branch=main"]);
    git(work, ["config", "user.name", "Finalizer Test"]);
    git(work, ["config", "user.email", "test@example.invalid"]);
    if (!remote) git(work, ["init", "--bare", ".git/remote.git"]);
    git(work, ["remote", "add", "origin", remote ?? join(work, ".git/remote.git")]);
    await writeFile(join(work, "app.txt"), "first\n");
    await writeFile(join(work, "private.txt"), "excluded\n");
    return work;
  }

  test("publishes just the requested root and tracks the empty remote", async () => {
    const work = await fresh();
    const result = await startTool(work, ["app.txt"]);
    expect(result.error).toBeUndefined();
    const head = git(work, ["rev-parse", "HEAD"]);
    // Nothing was received, and a success has no reason to explain that.
    expect(result.output?.content[0].text).toStartWith(`Committed and pushed ${head} to origin refs/heads/main.`);
    expect(result.output?.content[0].text).not.toMatch(/원격|받을|받지/);
    expect(git(work, ["rev-list", "--parents", "HEAD"])).toBe(head);
    expect(git(work, ["rev-parse", "@{upstream}"])).toBe(head);
    expect(git(work, ["ls-remote", "origin", "refs/heads/main"])).toBe(`${head}\trefs/heads/main`);
    expect(git(work, ["ls-tree", "-r", "--name-only", head])).toBe("app.txt");
    expect(git(work, ["status", "--porcelain"])).toBe("?? private.txt");
  }, TEST_TIMEOUT_MS);

  test("runs configured checks on an isolated first tree before publishing", async () => {
    const work = await fresh();
    const config = ".finalize-checks.json";
    const files = [config, "app.txt"];
    await writeFile(join(work, config), JSON.stringify({ version: 1, checks: [
      { name: "initial", paths: ["app.txt"], command: [process.execPath, "-e",
        'if (await Bun.file("private.txt").exists() || await Bun.file("app.txt").text() !== "ready") process.exit(1)'] },
    ] }));
    const savedLedger = process.env.OMP_CROSS_REVIEW_LEDGER;
    process.env.OMP_CROSS_REVIEW_LEDGER = join(work, ".git", "ledger.jsonl");
    try {
      expect(refusalText(await startTool(work, files), "cross-review")).toContain(config);
      const review = { crossReviewWaiver: "Temporary fixture exercising the configured check after the review gate" };
      expect(refusalText(await startTool(work, files, review), "finalize-checks")).toContain("initial exited 1");
      expect(git(work, ["ls-files"])).toBe("");
      await writeFile(join(work, "app.txt"), "ready");
      expect((await startTool(work, files, review)).error).toBeUndefined();
      expect(git(work, ["show", "@{upstream}:app.txt"])).toBe("ready");
    } finally {
      if (savedLedger === undefined) delete process.env.OMP_CROSS_REVIEW_LEDGER;
      else process.env.OMP_CROSS_REVIEW_LEDGER = savedLedger;
    }
  }, TEST_TIMEOUT_MS);

  test("refuses an existing remote before staging, even on a different branch", async () => {
    const { remote } = await createRepository();
    const work = await fresh(remote);
    git(work, ["branch", "-m", "other"]);
    const before = git(work, ["ls-remote", "origin"]);
    expect(refusalText(await startTool(work, ["app.txt"]), "fetch")).toContain("empty remote");
    expect(git(work, ["ls-remote", "origin"])).toBe(before);
    expect(git(work, ["ls-files"])).toBe("");
    git(work, ["rev-parse", "-q", "--verify", "HEAD"], 1);
  }, TEST_TIMEOUT_MS);

  test("refuses a racing first commit instead of publishing it as a retry", async () => {
    const work = await fresh();
    let raced = "";
    const result = await startTool(work, ["app.txt"], {}, undefined, undefined, (_cmd, args) => {
      if (!args.includes("-Request") || args.includes("-PreflightOnly")) return;
      git(work, ["add", "--", "app.txt", "private.txt"]);
      git(work, ["commit", "-m", "another publisher"]);
      raced = git(work, ["rev-parse", "HEAD"]);
    });
    expect(refusalText(result, "repository")).toContain("Publication target changed");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(raced);
    expect(git(work, ["ls-remote", "origin"])).toBe("");
  }, TEST_TIMEOUT_MS);

  test("restores the unborn index after a gate refusal without removing the file", async () => {
    const work = await fresh();
    const { output } = await startFinalizer(work, work, "gate", ["app.txt"], "first", { gateBlobs: { "app.txt": "wrong" } });
    expect(output).toMatchObject({ ok: false, refusedBy: "cross-review" });
    expect(git(work, ["ls-files"])).toBe("");
    expect(await Bun.file(join(work, "app.txt")).text()).toBe("first\n");
    expect(git(work, ["ls-remote", "origin"])).toBe("");
  }, TEST_TIMEOUT_MS);

  test("commits without a remote, then pushes the same commits once one exists", async () => {
    const work = await fresh();
    git(work, ["remote", "remove", "origin"]);
    const first = await startTool(work, ["app.txt"]);
    expect(first.error).toBeUndefined();
    const root = git(work, ["rev-parse", "HEAD"]);
    expect(first.output?.content[0].text).toStartWith(`Committed ${root} on main. This repository has no remote, so nothing was pushed.`);
    expect(first.output?.content[0].text).not.toMatch(/원격|받을|받지/);
    expect(git(work, ["ls-tree", "-r", "--name-only", root])).toBe("app.txt");
    await writeFile(join(work, "app.txt"), "second\n");
    expect((await startTool(work, ["app.txt"])).output?.content[0].text).toContain("nothing was pushed");
    const head = git(work, ["rev-parse", "HEAD"]);
    expect(git(work, ["rev-parse", "HEAD^"])).toBe(root);
    expect((await startTool(work, ["app.txt"])).error?.message).toContain("Staged path set mismatch");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(head);
    git(work, ["remote", "add", "origin", join(work, ".git/remote.git")]);
    expect((await startTool(work, ["app.txt"])).output?.content[0].text).toStartWith(`Committed and pushed ${head} to origin refs/heads/main.`);
    expect(git(work, ["ls-remote", "origin", "refs/heads/main"])).toBe(`${head}\trefs/heads/main`);
  }, TEST_TIMEOUT_MS);

  test("runs the configured checks on a session branch without a remote, where no integration follows", async () => {
    const work = await fresh();
    git(work, ["remote", "remove", "origin"]);
    await writeFile(join(work, ".finalize-checks.json"), JSON.stringify({ version: 1, checks: [
      { name: "local", paths: ["app.txt"], command: [process.execPath, "-e", "process.exit(6)"] },
    ] }));
    git(work, ["add", ".finalize-checks.json", "app.txt"]);
    git(work, ["commit", "-m", "seed"]);
    git(work, ["switch", "-c", "wt/local"]);
    const head = git(work, ["rev-parse", "HEAD"]);
    await writeFile(join(work, "app.txt"), "second\n");
    expect(refusalText(await startTool(work, ["app.txt"]), "finalize-checks")).toContain("local exited 6");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(head);
  }, TEST_TIMEOUT_MS);
});

describe("git finalizer", () => {
  describe("leftover file notice", () => {
    async function seedDocs(work: string) {
      await mkdir(join(work, "docs"), { recursive: true });
      await writeFile(join(work, "docs", "a.txt"), "doc-a\n");
      await writeFile(join(work, "docs", "b.txt"), "doc-b\n");
      git(work, ["add", "--", "docs"]);
      git(work, ["commit", "-m", "docs"]);
      git(work, ["push"]);
    }

    test("lists untracked and modified files left under the committed folder but not the committed file or files elsewhere", async () => {
      const { root, work } = await createRepository();
      await seedDocs(work);
      await writeFile(join(work, "docs", "a.txt"), "changed-a\n");
      await writeFile(join(work, "docs", "b.txt"), "changed-b\n");
      await mkdir(join(work, "docs", "qa"));
      await writeFile(join(work, "docs", "qa", "1.txt"), "qa-1\n");
      await writeFile(join(work, "docs", "qa", "2.txt"), "qa-2\n");
      await writeFile(join(work, "elsewhere.txt"), "outside-scope\n");
      await writeFile(join(work, ".gitignore"), "docs/ignored.txt\n");
      await writeFile(join(work, "docs", "ignored.txt"), "ignored\n");

      const { result, output } = await startFinalizer(root, work, "leftover", ["docs/a.txt"], "docs a");
      expect(result.code, result.stderr || result.stdout).toBe(0);
      expect(output.leftoverScope).toBe("docs");
      expect(output.leftoverTotal).toBe(3);
      expect(output.leftoverFiles).toEqual(["modified: docs/b.txt", "untracked: docs/qa/1.txt", "untracked: docs/qa/2.txt"]);
      expect(git(work, ["diff", "--cached", "--name-only"])).toBe("");
    }, TEST_TIMEOUT_MS);

    test("lists a tracked file that is staged but not committed", async () => {
      const { root, work } = await createRepository();
      await seedDocs(work);
      await writeFile(join(work, "docs", "a.txt"), "changed-a\n");
      await writeFile(join(work, "docs", "b.txt"), "changed-b\n");
      // post-commit hook가 다른 파일을 stage해 두는 상황: 커밋 뒤 index에 남는 변경.
      const hook = join(work, ".git", "hooks", "post-commit");
      await writeFile(hook, "#!/bin/sh\ngit add -- docs/b.txt\n");
      await chmod(hook, 0o755);

      const { result, output } = await startFinalizer(root, work, "leftover-staged", ["docs/a.txt"], "docs a");
      expect(result.code, result.stderr || result.stdout).toBe(0);
      expect(git(work, ["diff", "--cached", "--name-only"])).toBe("docs/b.txt");
      expect(output.leftoverFiles).toEqual(["staged: docs/b.txt"]);
      expect(output.leftoverTotal).toBe(1);
    }, TEST_TIMEOUT_MS);

    test("falls back to the session cwd when the committed paths share only the repository root, and skips when the cwd is the root", async () => {
      const { root, work } = await createRepository();
      const project = join(work, "project");
      await mkdir(project);
      await writeFile(join(project, "new.txt"), "new\n");
      await writeFile(join(work, "top.txt"), "top\n");
      await writeFile(join(work, "a.txt"), "changed-a\n");

      const fromProject = await startFinalizer(root, project, "root-fallback", ["../a.txt"], "root a");
      expect(fromProject.result.code, fromProject.result.stderr || fromProject.result.stdout).toBe(0);
      expect(fromProject.output.leftoverScope).toBe("project");
      expect(fromProject.output.leftoverFiles).toEqual(["untracked: project/new.txt"]);

      await writeFile(join(work, "b.txt"), "changed-b\n");
      const fromRoot = await startFinalizer(root, work, "root-skip", ["b.txt"], "root b");
      expect(fromRoot.result.code, fromRoot.result.stderr || fromRoot.result.stdout).toBe(0);
      expect(fromRoot.output.leftoverScope).toBeUndefined();
      expect(fromRoot.output.leftoverFiles).toBeUndefined();
    }, TEST_TIMEOUT_MS);

    test("checks the whole tree when the cwd is the root of the session's own linked worktree", async () => {
      const { root, work } = await createRepository();
      const linked = join(root, "linked");
      git(work, ["worktree", "add", "-b", "linked-branch", linked]);
      await mkdir(join(linked, "site"));
      await mkdir(join(linked, "docs", "shots"), { recursive: true });
      await writeFile(join(linked, "site", "index.html"), "page\n");
      await writeFile(join(linked, "docs", "record.md"), "record\n");
      await writeFile(join(linked, "docs", "shots", "home.png"), "png\n");

      const { result, output } = await startFinalizer(root, linked, "linked-root", ["site/index.html", "docs/record.md"], "site and record");
      expect(result.code, result.stderr || result.stdout).toBe(0);
      expect(output.leftoverScope).toBe(".");
      expect(output.leftoverFiles).toEqual(["untracked: docs/shots/home.png"]);
    }, TEST_TIMEOUT_MS);

    test("finds the shared folder of several committed files and a root ancestor independent of file order", async () => {
      const { root, work } = await createRepository();
      await seedDocs(work);
      await writeFile(join(work, "docs", "a.txt"), "changed-a\n");
      await writeFile(join(work, "docs", "b.txt"), "changed-b\n");
      await writeFile(join(work, "docs", "orphan.txt"), "orphan\n");
      const same = await startFinalizer(root, work, "leftover-two", ["docs/a.txt", "docs/b.txt"], "docs both");
      expect(same.result.code, same.result.stderr || same.result.stdout).toBe(0);
      expect(same.output.leftoverScope).toBe("docs");
      expect(same.output.leftoverFiles).toEqual(["untracked: docs/orphan.txt"]);

      // 루트 파일이 앞에 와도 공통 상위는 저장소 루트라 cwd(루트)면 안내를 건너뛴다.
      await writeFile(join(work, "a.txt"), "changed-root-a\n");
      await writeFile(join(work, "docs", "a.txt"), "changed-a-again\n");
      const mixed = await startFinalizer(root, work, "leftover-mixed", ["a.txt", "docs/a.txt"], "mixed");
      expect(mixed.result.code, mixed.result.stderr || mixed.result.stdout).toBe(0);
      expect(mixed.output.leftoverScope).toBeUndefined();
    }, TEST_TIMEOUT_MS);

    test("caps the list at 20 entries with the total count", async () => {
      const { root, work } = await createRepository();
      await seedDocs(work);
      await writeFile(join(work, "docs", "a.txt"), "changed-a\n");
      for (let index = 0; index < 22; index += 1) await writeFile(join(work, "docs", `extra-${String(index).padStart(2, "0")}.txt`), "x\n");

      const { result, output } = await startFinalizer(root, work, "leftover-cap", ["docs/a.txt"], "docs a");
      expect(result.code, result.stderr || result.stdout).toBe(0);
      expect(output.leftoverTotal).toBe(22);
      expect(output.leftoverFiles).toHaveLength(20);
    }, TEST_TIMEOUT_MS);

    test("the tool output says the leftover files were not committed and shows the outside-cwd reason", async () => {
      const { root, work } = await createRepository();
      await seedDocs(work);
      process.env.OMP_CROSS_REVIEW_LEDGER = join(root, "ledger.jsonl");
      await writeFile(join(work, "docs", "a.txt"), "changed-a\n");
      await writeFile(join(work, "docs", "orphan.txt"), "orphan\n");

      const done = await startTool(work, ["docs/a.txt"]);
      expect(done.error).toBeUndefined();
      const text = JSON.stringify(done.output);
      expect(text).toContain("이번 커밋에 포함되지 않음");
      expect(text).toContain("untracked: docs/orphan.txt");

      await mkdir(join(work, "project"));
      await mkdir(join(work, "other"));
      await writeFile(join(work, "other", "o.txt"), "o\n");
      git(work, ["add", "--", "other/o.txt"]);
      git(work, ["commit", "-m", "other"]);
      git(work, ["push"]);
      await writeFile(join(work, "other", "o.txt"), "o2\n");
      const outside = await startTool(join(work, "project"), ["../other/o.txt"], { outsideCwdReason: "user said to commit other" });
      expect(outside.error).toBeUndefined();
      expect(JSON.stringify(outside.output)).toContain("user said to commit other");
    }, TEST_TIMEOUT_MS);
  });

  test("rejects a linked worktree as the same repository from a nested cwd", async () => {
    const { root, remote, work } = await createRepository();
    const project = join(work, "project");
    const linked = join(root, "linked-worktree");
    await mkdir(project);
    git(work, ["worktree", "add", "-b", "linked-branch", linked]);
    await writeFile(join(linked, "a.txt"), "changed-linked-a\n");
    const currentHead = git(work, ["rev-parse", "HEAD"]);
    const linkedHead = git(linked, ["rev-parse", "HEAD"]);
    const currentStatus = git(work, ["status", "--short"]);
    const linkedStatus = git(linked, ["status", "--short"]);

    const { result, output } = await startFinalizer(
      root,
      project,
      "linked-worktree",
      ["../../linked-worktree/a.txt"],
      "must fail",
    );
    expect(result.code).toBe(1);
    expect(output.ok).toBe(false);
    expect(output.stage).toBe("repository");
    expect(output.error).toContain("File path escapes the session cwd");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(currentHead);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(currentHead);
    expect(git(linked, ["rev-parse", "HEAD"])).toBe(linkedHead);
    expect(git(work, ["diff", "--cached", "--name-only"])).toBe("");
    expect(git(linked, ["diff", "--cached", "--name-only"])).toBe("");
    expect(git(work, ["status", "--short"])).toBe(currentStatus);
    expect(git(linked, ["status", "--short"])).toBe(linkedStatus);
  }, TEST_TIMEOUT_MS);

  test("finalizes a linked worktree inside the session cwd on its own branch", async () => {
    const { root, remote, work } = await createRepository();
    const linked = join(work, ".worktrees", "inner");
    git(work, ["worktree", "add", "-b", "inner-branch", linked]);
    await writeFile(join(linked, "a.txt"), "changed-inner-a\n");
    const mainHead = git(work, ["rev-parse", "HEAD"]);

    const { result, output } = await startFinalizer(root, work, "inner-worktree", [".worktrees/inner/a.txt"], "inner change");
    expect(result.code, result.stderr || result.stdout).toBe(0);
    expect(output.ok).toBe(true);
    expect(git(linked, ["rev-parse", "HEAD"])).toBe(output.commitSha!);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/inner-branch"])).toBe(output.commitSha!);
    expect(git(work, ["rev-parse", "HEAD"])).toBe(mainHead);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(mainHead);
  }, TEST_TIMEOUT_MS);

  test.skipIf(process.platform === "win32")("detects a worktree whose .git file points at a Linux path", async () => {
    const { work } = await createRepository();
    git(work, ["worktree", "add", "-b", "posix-branch", join(work, ".worktrees", "posix")]);
    expect(await hasPosixGitdirWorktree(work, [".worktrees/posix/a.txt", ".worktrees/posix/new/dir/file.txt"])).toBe(true);
    expect(await hasPosixGitdirWorktree(work, ["a.txt", "missing/dir/file.txt"])).toBe(false);
  }, TEST_TIMEOUT_MS);

  test("discovers one nested repository from a deleted target and preserves unrelated dirty state", async () => {
    const { root, remote, work } = await createRepository();
    await rm(join(work, "a.txt"));
    await writeFile(join(work, "b.txt"), "keep-local-b\n");

    const { result, output } = await startFinalizer(
      root,
      root,
      "nested-repository",
      ["work/a.txt"],
      "delete nested file",
    );
    expect(result.code, result.stderr || result.stdout).toBe(0);
    expect(output.ok).toBe(true);
    expect(output.stage).toBe("complete");
    expect(git(work, ["diff-tree", "--no-commit-id", "--name-only", "-r", output.commitSha!])).toBe("a.txt");
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(output.commitSha!);
    expect(git(work, ["status", "--short"])).toBe("M b.txt");
    expect(run("git", ["diff", "--cached", "--quiet", "--exit-code"], work).code).toBe(0);
  }, TEST_TIMEOUT_MS);

  test("rejects a parent escape while discovering a repository below the session cwd", async () => {
    const { root, remote, work } = await createRepository();
    const session = join(root, "session");
    await mkdir(session);
    await writeFile(join(work, "a.txt"), "changed-a\n");
    const beforeHead = git(work, ["rev-parse", "HEAD"]);
    const beforeIndex = git(work, ["diff", "--cached", "--name-only"]);
    const beforeStatus = git(work, ["status", "--short"]);

    const { result, output } = await startFinalizer(
      root,
      session,
      "parent-escape",
      ["../work/a.txt"],
      "must fail",
    );
    expect(result.code).toBe(1);
    expect(output.ok).toBe(false);
    expect(output.stage).toBe("repository");
    expect(output.error).toContain("File path escapes the session cwd");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(beforeHead);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(beforeHead);
    expect(git(work, ["diff", "--cached", "--name-only"])).toBe(beforeIndex);
    expect(git(work, ["status", "--short"])).toBe(beforeStatus);
  }, TEST_TIMEOUT_MS);

  test("rejects targets from different repositories below the session cwd without changing either repository", async () => {
    const { root, remote, work } = await createRepository();
    const remote2 = join(root, "remote2.git");
    const work2 = join(root, "work2");
    await mkdir(work2);
    expect(run("git", ["init", "--bare", remote2]).code).toBe(0);
    expect(run("git", ["init", "--initial-branch=main"], work2).code).toBe(0);
    git(work2, ["config", "user.name", "OMP Finalizer Test"]);
    git(work2, ["config", "user.email", "omp-finalizer@example.invalid"]);
    await writeFile(join(work2, "a.txt"), "base-2-a\n");
    git(work2, ["add", "--", "a.txt"]);
    git(work2, ["commit", "-m", "base"]);
    git(work2, ["remote", "add", "origin", remote2]);
    git(work2, ["push", "-u", "origin", "main"]);
    await writeFile(join(work, "a.txt"), "changed-1-a\n");
    await writeFile(join(work2, "a.txt"), "changed-2-a\n");
    const beforeHead = git(work, ["rev-parse", "HEAD"]);
    const beforeHead2 = git(work2, ["rev-parse", "HEAD"]);
    const beforeIndex = git(work, ["diff", "--cached", "--name-only"]);
    const beforeIndex2 = git(work2, ["diff", "--cached", "--name-only"]);
    const beforeStatus = git(work, ["status", "--short"]);
    const beforeStatus2 = git(work2, ["status", "--short"]);

    const { result, output } = await startFinalizer(
      root,
      root,
      "mixed-repositories",
      ["work/a.txt", "work2/a.txt"],
      "must fail",
    );
    expect(result.code).toBe(1);
    expect(output.ok).toBe(false);
    expect(output.stage).toBe("repository");
    expect(output.error).toContain("Files belong to different repositories");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(beforeHead);
    expect(git(work2, ["rev-parse", "HEAD"])).toBe(beforeHead2);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(beforeHead);
    expect(git(work2, ["--git-dir", remote2, "rev-parse", "refs/heads/main"])).toBe(beforeHead2);
    expect(git(work, ["diff", "--cached", "--name-only"])).toBe(beforeIndex);
    expect(git(work2, ["diff", "--cached", "--name-only"])).toBe(beforeIndex2);
    expect(git(work, ["status", "--short"])).toBe(beforeStatus);
    expect(git(work2, ["status", "--short"])).toBe(beforeStatus2);
  }, TEST_TIMEOUT_MS);

  test("rejects two distinct external repositories before changing either repository", async () => {
    const { root, remote, work } = await createRepository();
    const external1 = await createAdditionalRepository(root, "external-1");
    const external2 = await createAdditionalRepository(root, "external-2");
    const nested = join(work, "project");
    await mkdir(nested);
    await writeFile(join(work, "b.txt"), "keep-current-dirty\n");
    await writeFile(join(external1.work, "a.txt"), "changed-external-1-a\n");
    await writeFile(join(external2.work, "a.txt"), "changed-external-2-a\n");
    const currentHead = git(work, ["rev-parse", "HEAD"]);
    const externalHead1 = git(external1.work, ["rev-parse", "HEAD"]);
    const externalHead2 = git(external2.work, ["rev-parse", "HEAD"]);
    const currentStatus = git(work, ["status", "--short"]);
    const externalStatus1 = git(external1.work, ["status", "--short"]);
    const externalStatus2 = git(external2.work, ["status", "--short"]);

    const { result, output } = await startFinalizer(
      root,
      nested,
      "two-external-repositories",
      ["../../external-1/a.txt", "../../external-2/a.txt"],
      "must fail",
    );
    expect(result.code).toBe(1);
    expect(output.ok).toBe(false);
    expect(output.stage).toBe("repository");
    expect(output.error).toContain("Files belong to different repositories");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(currentHead);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(currentHead);
    expect(git(external1.work, ["rev-parse", "HEAD"])).toBe(externalHead1);
    expect(git(external1.work, ["--git-dir", external1.remote, "rev-parse", "refs/heads/main"])).toBe(externalHead1);
    expect(git(external2.work, ["rev-parse", "HEAD"])).toBe(externalHead2);
    expect(git(external2.work, ["--git-dir", external2.remote, "rev-parse", "refs/heads/main"])).toBe(externalHead2);
    expect(git(work, ["diff", "--cached", "--name-only"])).toBe("");
    expect(git(external1.work, ["diff", "--cached", "--name-only"])).toBe("");
    expect(git(external2.work, ["diff", "--cached", "--name-only"])).toBe("");
    expect(git(work, ["status", "--short"])).toBe(currentStatus);
    expect(git(external1.work, ["status", "--short"])).toBe(externalStatus1);
    expect(git(external2.work, ["status", "--short"])).toBe(externalStatus2);
  }, TEST_TIMEOUT_MS);

  test("rejects a current-and-external repository mix before changing either repository", async () => {
    const { root, remote, work } = await createRepository();
    const external = await createAdditionalRepository(root, "external");
    const nested = join(work, "project");
    await mkdir(nested);
    await writeFile(join(work, "a.txt"), "changed-current-a\n");
    await writeFile(join(external.work, "a.txt"), "changed-external-a\n");
    const currentHead = git(work, ["rev-parse", "HEAD"]);
    const externalHead = git(external.work, ["rev-parse", "HEAD"]);
    const currentStatus = git(work, ["status", "--short"]);
    const externalStatus = git(external.work, ["status", "--short"]);

    const { result, output } = await startFinalizer(
      root,
      nested,
      "current-external-mix",
      ["../a.txt", "../../external/a.txt"],
      "must fail",
    );
    expect(result.code).toBe(1);
    expect(output.ok).toBe(false);
    expect(output.stage).toBe("repository");
    expect(output.error).toContain("Files belong to different repositories");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(currentHead);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(currentHead);
    expect(git(external.work, ["rev-parse", "HEAD"])).toBe(externalHead);
    expect(git(external.work, ["--git-dir", external.remote, "rev-parse", "refs/heads/main"])).toBe(externalHead);
    expect(git(work, ["diff", "--cached", "--name-only"])).toBe("");
    expect(git(external.work, ["diff", "--cached", "--name-only"])).toBe("");
    expect(git(work, ["status", "--short"])).toBe(currentStatus);
    expect(git(external.work, ["status", "--short"])).toBe(externalStatus);
  }, TEST_TIMEOUT_MS);

  test("rejects an absolute external-repository target without changing either repository", async () => {
    const { root, remote, work } = await createRepository();
    const external = await createAdditionalRepository(root, "external");
    const nested = join(work, "project");
    await mkdir(nested);
    await writeFile(join(work, "b.txt"), "keep-current-dirty\n");
    await writeFile(join(external.work, "a.txt"), "changed-external-a\n");
    const currentHead = git(work, ["rev-parse", "HEAD"]);
    const externalHead = git(external.work, ["rev-parse", "HEAD"]);
    const currentStatus = git(work, ["status", "--short"]);
    const externalStatus = git(external.work, ["status", "--short"]);
    expect(refusalText(await startTool(nested, [join(external.work, "a.txt")]), "repository")).toContain("Absolute file path is not allowed");

    const { result, output } = await startFinalizer(
      root,
      nested,
      "absolute-external",
      [join(external.work, "a.txt")],
      "must fail",
    );
    expect(result.code).toBe(1);
    expect(output.ok).toBe(false);
    expect(output.stage).toBe("repository");
    expect(output.error).toContain("Absolute file path is not allowed");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(currentHead);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(currentHead);
    expect(git(external.work, ["rev-parse", "HEAD"])).toBe(externalHead);
    expect(git(external.work, ["--git-dir", external.remote, "rev-parse", "refs/heads/main"])).toBe(externalHead);
    expect(git(work, ["diff", "--cached", "--name-only"])).toBe("");
    expect(git(external.work, ["diff", "--cached", "--name-only"])).toBe("");
    expect(git(work, ["status", "--short"])).toBe(currentStatus);
    expect(git(external.work, ["status", "--short"])).toBe(externalStatus);
  }, TEST_TIMEOUT_MS);

  test("refuses an existing shared index without changing it", async () => {
    const { root, work } = await createRepository();
    const before = git(work, ["rev-parse", "HEAD"]);
    await writeFile(join(work, "a.txt"), "staged-a\n");
    git(work, ["add", "--", "a.txt"]);

    const { result, output } = await startFinalizer(root, work, "staged", ["a.txt"], "must fail");
    expect(result.code).toBe(1);
    expect(output.ok).toBe(false);
    expect(output.stage).toBe("index-preflight");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(before);
    expect(git(work, ["diff", "--cached", "--name-only"])).toBe("a.txt");
  }, TEST_TIMEOUT_MS);

  test("publishes an untracked branch and records its tracking configuration", async () => {
    const { root, remote, work } = await createRepository();
    const mainHead = git(work, ["rev-parse", "HEAD"]);
    git(work, ["checkout", "-b", "feature"]);
    expect(run("git", ["config", "--get", "branch.feature.remote"], work).code).toBe(1);
    await writeFile(join(work, "a.txt"), "feature-a\n");
    await writeFile(join(work, "b.txt"), "keep-local-b\n");

    const { result, output } = await startFinalizer(root, work, "first-publish", ["a.txt"], "publish feature");
    expect(result.code, result.stderr || result.stdout).toBe(0);
    expect(output.ok).toBe(true);
    expect(output.stage).toBe("complete");
    expect(git(work, ["diff-tree", "--no-commit-id", "--name-only", "-r", output.commitSha!])).toBe("a.txt");
    expect(git(work, ["rev-parse", `${output.commitSha}^`])).toBe(mainHead);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/feature"])).toBe(output.commitSha!);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(mainHead);
    expect(git(work, ["config", "--get", "branch.feature.remote"])).toBe("origin");
    expect(git(work, ["config", "--get", "branch.feature.merge"])).toBe("refs/heads/feature");
    expect(git(work, ["status", "--short"])).toBe("M b.txt");
    expect(run("git", ["diff", "--cached", "--quiet", "--exit-code"], work).code).toBe(0);
  }, TEST_TIMEOUT_MS);

  test("retries the first publication of a new branch whose push failed after the commit", async () => {
    const { root, remote, work } = await createRepository();
    const mainHead = git(work, ["rev-parse", "HEAD"]);
    git(work, ["checkout", "-b", "feature"]);
    const hook = join(remote, "hooks", "pre-receive");
    await writeFile(hook, "#!/bin/sh\necho 'Internal Server Error' >&2\nexit 1\n");
    await chmod(hook, 0o755);
    await writeFile(join(work, "a.txt"), "feature-a\n");
    const failed = await startFinalizer(root, work, "first-publish-fails", ["a.txt"], "publish feature");
    expect(failed.result.code).toBe(1);
    expect(failed.output.stage).toBe("push");
    expect(run("git", ["--git-dir", remote, "rev-parse", "--verify", "refs/heads/feature"], work).code).not.toBe(0);
    await rm(hook);

    const { result, output } = await startFinalizer(root, work, "first-publish-retry", ["a.txt"], "publish feature");
    expect(result.code, result.stderr || result.stdout).toBe(0);
    expect(output.resumedPush).toBe(true);
    expect(output.commitSha).toBe(failed.output.commitSha!);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/feature"])).toBe(failed.output.commitSha!);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(mainHead);
    expect(git(work, ["config", "--get", "branch.feature.merge"])).toBe("refs/heads/feature");

    // 원격 main에 이미 있는 파일만 넘기는 새 브랜치는 보낼 커밋이 없으므로 거절한다.
    git(work, ["checkout", "-b", "empty", "main"]);
    const empty = await startFinalizer(root, work, "nothing-to-publish", ["b.txt"], "must fail");
    expect(empty.result.code).toBe(1);
    expect(empty.output.stage).toBe("stage");
  }, TEST_TIMEOUT_MS);

  test("publishes a configured upstream ref that does not exist on the remote yet", async () => {
    const { root, remote, work } = await createRepository();
    const mainHead = git(work, ["rev-parse", "HEAD"]);
    git(work, ["checkout", "-b", "feature"]);
    git(work, ["config", "branch.feature.remote", "origin"]);
    git(work, ["config", "branch.feature.merge", "refs/heads/release/feature"]);
    await writeFile(join(work, "a.txt"), "release-a\n");

    const { result, output } = await startFinalizer(root, work, "absent-upstream-ref", ["a.txt"], "publish release ref");
    expect(result.code, result.stderr || result.stdout).toBe(0);
    expect(output.ok).toBe(true);
    expect(output.stage).toBe("complete");
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/release/feature"])).toBe(output.commitSha!);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(mainHead);
    expect(git(work, ["config", "--get", "branch.feature.merge"])).toBe("refs/heads/release/feature");
    expect(run("git", ["diff", "--cached", "--quiet", "--exit-code"], work).code).toBe(0);
  }, TEST_TIMEOUT_MS);

  test("finalizes on top of a local commit that is ahead of the upstream", async () => {
    const { root, remote, work } = await createRepository();
    await writeFile(join(work, "a.txt"), "outgoing-a\n");
    git(work, ["add", "--", "a.txt"]);
    git(work, ["commit", "-m", "local outgoing"]);
    const outgoing = git(work, ["rev-parse", "HEAD"]);
    await writeFile(join(work, "b.txt"), "pending-b\n");

    const { result, output } = await startFinalizer(root, work, "ahead", ["b.txt"], "change b");
    expect(result.code, result.stderr || result.stdout).toBe(0);
    expect(output.ok).toBe(true);
    expect(output.stage).toBe("complete");
    expect(git(work, ["rev-parse", `${output.commitSha}^`])).toBe(outgoing);
    expect(git(work, ["diff-tree", "--no-commit-id", "--name-only", "-r", output.commitSha!])).toBe("b.txt");
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(output.commitSha!);
    expect(git(work, ["status", "--short"])).toBe("");
    expect(run("git", ["diff", "--cached", "--quiet", "--exit-code"], work).code).toBe(0);
  }, TEST_TIMEOUT_MS);

  test("refuses a diverged branch and preserves both the local and remote state", async () => {
    const { root, remote, work } = await createRepository();
    const clone = join(root, "clone");
    expect(run("git", ["clone", "--branch", "main", remote, clone]).code).toBe(0);
    git(clone, ["config", "user.name", "OMP Finalizer Test"]);
    git(clone, ["config", "user.email", "omp-finalizer@example.invalid"]);
    await writeFile(join(clone, "a.txt"), "remote-side-a\n");
    git(clone, ["add", "--", "a.txt"]);
    git(clone, ["commit", "-m", "remote side"]);
    git(clone, ["push"]);
    const remoteHead = git(clone, ["rev-parse", "HEAD"]);
    await writeFile(join(work, "a.txt"), "local-side-a\n");
    git(work, ["add", "--", "a.txt"]);
    git(work, ["commit", "-m", "local side"]);
    const localHead = git(work, ["rev-parse", "HEAD"]);
    await writeFile(join(work, "b.txt"), "pending-b\n");

    expect(refusalText(await startTool(work, ["b.txt"]), "fetch")).toContain("behind or diverged");
    const { result, output } = await startFinalizer(root, work, "diverged", ["b.txt"], "must fail");
    expect(result.code).toBe(1);
    expect(output.ok).toBe(false);
    expect(output.stage).toBe("fetch");
    expect(output.error).toContain("behind or diverged");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(localHead);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(remoteHead);
    expect(git(work, ["status", "--short"])).toBe("M b.txt");
    expect(run("git", ["diff", "--cached", "--quiet", "--exit-code"], work).code).toBe(0);
  }, TEST_TIMEOUT_MS);

  test("reports an already staged index as a refusal without modifying it", async () => {
    const { work, remote } = await createRepository();
    const head = git(work, ["rev-parse", "HEAD"]);
    await writeFile(join(work, "a.txt"), "staged\n");
    await writeFile(join(work, "b.txt"), "requested\n");
    git(work, ["add", "a.txt"]);
    const index = git(work, ["ls-files", "--stage"]);
    expect(refusalText(await startTool(work, ["b.txt"]), "index-preflight")).toContain("The shared Git index already contains staged changes.");
    expect(git(work, ["ls-files", "--stage"])).toBe(index);
    expect(git(work, ["rev-parse", "HEAD"])).toBe(head);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(head);
  }, TEST_TIMEOUT_MS);

  test("reports an unreachable remote without touching the index or the worktree", async () => {
    const { root, work } = await createRepository();
    const before = git(work, ["rev-parse", "HEAD"]);
    git(work, ["remote", "set-url", "origin", join(root, "missing.git")]);
    await writeFile(join(work, "a.txt"), "pending-a\n");

    const { result, output } = await startFinalizer(root, work, "unreachable-remote", ["a.txt"], "must fail");
    expect(result.code).toBe(1);
    expect(output.ok).toBe(false);
    expect(output.stage).toBe("remote-probe");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(before);
    expect(git(work, ["status", "--short"])).toBe("M a.txt");
    expect(run("git", ["diff", "--cached", "--quiet", "--exit-code"], work).code).toBe(0);
  }, TEST_TIMEOUT_MS);

  test("a broken push transport is an error, not a publication refusal", async () => {
    const { root, work, remote } = await createRepository();
    const head = git(work, ["rev-parse", "HEAD"]);
    git(work, ["remote", "set-url", "--push", "origin", join(root, "missing-push.git")]);
    await writeFile(join(work, "a.txt"), "requested\n");
    const { error, output } = await startTool(work, ["a.txt"]);
    expect(output).toBeUndefined();
    expect(error?.message).toMatch(/git_finalize failed at push:.*missing-push\.git/);
    expect(git(work, ["rev-parse", "HEAD^"])).toBe(head);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(head);
    expect(git(work, ["diff", "--cached", "--name-only"])).toBe("");
  }, TEST_TIMEOUT_MS);

  test("preserves the exact name of a sole mixed-case remote on first publication", async () => {
    const { root, remote, work } = await createRepository();
    git(work, ["remote", "rename", "origin", "temporary"]);
    git(work, ["remote", "rename", "temporary", "Origin"]);
    git(work, ["checkout", "-b", "feature"]);
    await writeFile(join(work, "a.txt"), "mixed-case-remote\n");

    const { result, output } = await startFinalizer(root, work, "mixed-case", ["a.txt"], "publish feature");
    expect(result.code, result.stderr || result.stdout).toBe(0);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/feature"])).toBe(output.commitSha!);
    expect(git(work, ["config", "--get", "branch.feature.remote"])).toBe("Origin");
  }, TEST_TIMEOUT_MS);

  test("refuses an untracked branch when the remote choice is ambiguous", async () => {
    const { root, work } = await createRepository();
    const second = join(root, "second.git");
    expect(run("git", ["init", "--bare", second]).code).toBe(0);
    git(work, ["remote", "rename", "origin", "primary"]);
    git(work, ["remote", "add", "secondary", second]);
    git(work, ["checkout", "-b", "feature"]);
    const before = git(work, ["rev-parse", "HEAD"]);
    await writeFile(join(work, "a.txt"), "pending-a\n");

    const { result, output } = await startFinalizer(root, work, "ambiguous-remote", ["a.txt"], "must fail");
    expect(result.code).toBe(1);
    expect(output.ok).toBe(false);
    expect(output.stage).toBe("remote");
    expect(output.error).toContain("multiple remotes");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(before);
    expect(git(work, ["--git-dir", second, "for-each-ref", "--format=%(refname)"])).toBe("");
    expect(git(work, ["status", "--short"])).toBe("M a.txt");
    expect(run("git", ["diff", "--cached", "--quiet", "--exit-code"], work).code).toBe(0);
  }, TEST_TIMEOUT_MS);

  test("rolls back only its staging when the declared path set does not match", async () => {
    const { root, work } = await createRepository();
    const before = git(work, ["rev-parse", "HEAD"]);
    await writeFile(join(work, "a.txt"), "changed-a\n");

    const { result, output } = await startFinalizer(root, work, "scope", ["a.txt", "b.txt"], "must fail");
    expect(result.code).toBe(1);
    expect(output.ok).toBe(false);
    expect(output.stage).toBe("stage");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(before);
    expect(git(work, ["status", "--short"])).toBe("M a.txt");
    expect(run("git", ["diff", "--cached", "--quiet", "--exit-code"], work).code).toBe(0);
  }, TEST_TIMEOUT_MS);

  test("pushes the existing commit when a retry follows a commit whose push failed", async () => {
    const { root, remote, work } = await createRepository();
    const hook = join(remote, "hooks", "pre-receive");
    const commitButFailPush = async (file: string, name: string) => {
      await writeFile(hook, "#!/bin/sh\necho 'Internal Server Error' >&2\nexit 1\n");
      await chmod(hook, 0o755);
      const before = git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"]);
      await writeFile(join(work, file), `changed-${file}\n`);
      const failed = await startTool(work, [file], { message: `change ${file}` });
      expect(failed.output).toBeUndefined();
      expect(failed.error?.message).toContain("git_finalize failed at push");
      expect(failed.error?.message).toContain("Internal Server Error");
      expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(before);
      await rm(hook);
      return git(work, ["rev-parse", "HEAD"]);
    };

    // 같은 파일로 다시 부르면 새 커밋 없이 남은 커밋을 보낸다.
    const first = await commitButFailPush("a.txt", "push-fails");
    const resumed = await startFinalizer(root, work, "push-retry", ["a.txt"], "change a.txt");
    expect(resumed.result.code, resumed.result.stderr || resumed.result.stdout).toBe(0);
    expect(resumed.output.resumedPush).toBe(true);
    expect(resumed.output.commitSha).toBe(first);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(first);

    // 재시도에 새 변경이 붙으면 그것만 새로 커밋해 함께 보낸다.
    const second = await commitButFailPush("b.txt", "push-fails-again");
    await writeFile(join(work, "c.txt"), "new-c\n");
    const mixed = await startFinalizer(root, work, "mixed-retry", ["b.txt", "c.txt"], "add c");
    expect(mixed.result.code, mixed.result.stderr || mixed.result.stdout).toBe(0);
    expect(mixed.output.resumedPush).toBe(true);
    expect(git(work, ["rev-parse", `${mixed.output.commitSha}^`])).toBe(second);
    expect(git(work, ["diff-tree", "--no-commit-id", "--name-only", "-r", mixed.output.commitSha!])).toBe("c.txt");
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(mixed.output.commitSha!);

    // 이미 원격에 올라간 깨끗한 파일은 여전히 거절한다.
    const pushed = await startFinalizer(root, work, "nothing-pending", ["a.txt"], "must fail");
    expect(pushed.result.code).toBe(1);
    expect(pushed.output.stage).toBe("stage");
  }, TEST_TIMEOUT_MS);

  test("serializes two finalizers for one repository and upstream", async () => {
    const { root, remote, work } = await createRepository();
    await writeFile(join(work, "a.txt"), "parallel-a\n");
    await writeFile(join(work, "b.txt"), "parallel-b\n");

    const results = await Promise.all([
      startFinalizer(root, work, "parallel-a", ["a.txt"], "change a"),
      startFinalizer(root, process.platform === "win32" ? work.toUpperCase() : work, "parallel-b", ["b.txt"], "change b"),
    ]);
    for (const item of results) {
      expect(item.result.code, item.result.stderr || item.result.stdout).toBe(0);
      expect(item.output.ok).toBe(true);
    }

    const remoteHead = git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"]);
    expect(remoteHead).toBe(git(work, ["rev-parse", "HEAD"]));
    expect(git(work, ["rev-list", "--count", "HEAD"])).toBe("3");
    const commits = git(work, ["log", "-2", "--format=%H"]).split(/\r?\n/);
    const changed = commits.map((sha) => git(work, ["diff-tree", "--no-commit-id", "--name-only", "-r", sha])).sort();
    expect(changed).toEqual(["a.txt", "b.txt"]);
  }, TEST_TIMEOUT_MS);
});

describe("WSL drive git executor selection", () => {
  test("windowsPathToPosix converts only drive-letter paths", () => {
    expect(windowsPathToPosix("D:/repo/.git")).toBe("/mnt/d/repo/.git");
    expect(windowsPathToPosix("E:\\a\\b\\")).toBe("/mnt/e/a/b");
    expect(windowsPathToPosix("C:/")).toBe("/mnt/c");
    expect(windowsPathToPosix("D:/한글/파일.txt")).toBe("/mnt/d/한글/파일.txt");
    expect(windowsPathToPosix("/mnt/d/repo/.git")).toBe("/mnt/d/repo/.git");
    expect(windowsPathToPosix("relative/path")).toBe("relative/path");
  });

  describe.skipIf(process.platform !== "linux")("on Linux", () => {
    const saved = { wsl: process.env.WSL_DISTRO_NAME, path: process.env.PATH };
    afterEach(() => {
      if (saved.wsl === undefined) delete process.env.WSL_DISTRO_NAME;
      else process.env.WSL_DISTRO_NAME = saved.wsl;
      process.env.PATH = saved.path;
    });

    async function pathWithGitExe(): Promise<string> {
      const directory = await mkdtemp(join(tmpdir(), "omp-fake-gitexe-"));
      tempRoots.push(directory);
      await writeFile(join(directory, "git.exe"), "");
      return `${directory}:${saved.path}`;
    }

    test("uses Windows git only for WSL drive paths and maps its output back to POSIX", async () => {
      process.env.WSL_DISTRO_NAME = "Ubuntu-Test";
      process.env.PATH = await pathWithGitExe();

      const drive = await selectGitExecutor("/mnt/d/none/repo");
      expect(drive.command).toBe("git.exe");
      expect(drive.toPosix("D:/none/repo/.git")).toBe("/mnt/d/none/repo/.git");
      expect((await selectGitExecutor("/mnt/d")).command).toBe("git.exe");

      for (const directory of ["/mnt/dd/repo", "/mnt/wsl/repo", "/tmp/repo", "/home/user/repo"]) {
        const executor = await selectGitExecutor(directory);
        expect(executor.command, directory).toBe("git");
        expect(executor.toPosix("D:/none/repo/.git")).toBe("D:/none/repo/.git");
      }
    });

    test("keeps Linux git outside WSL and when git.exe is not on PATH", async () => {
      process.env.PATH = await pathWithGitExe();
      delete process.env.WSL_DISTRO_NAME;
      expect((await selectGitExecutor("/mnt/d/none/repo")).command).toBe("git");

      process.env.WSL_DISTRO_NAME = "Ubuntu-Test";
      process.env.PATH = "/usr/bin:/bin";
      expect((await selectGitExecutor("/mnt/d/none/repo")).command).toBe("git");
    });

    test("runs the finalizer on the Windows side only when the target files are on a drive, not just the cwd", async () => {
      process.env.WSL_DISTRO_NAME = "Ubuntu-Test";
      const converted: string[] = [];
      const exec = async (_command: string, args: string[]) => {
        converted.push(args[1]);
        return { code: 0, stdout: `F:\\converted\\${converted.length}`, stderr: "" };
      };

      // cwd는 Windows 사본, 대상은 WSL ext4 원본: Windows git이 열 수 없으니 Linux 쪽으로 남는다.
      const ext4 = await windowsDrivePaths("/mnt/f/none/CUELO", ["../../../../home/user/src/repo/a.txt"], ["/mnt/f/none/CUELO"], exec);
      expect(ext4).toBeUndefined();
      expect(converted).toEqual([]);

      const drive = await windowsDrivePaths("/mnt/f/none/CUELO", ["a.txt"], ["/mnt/f/none/CUELO"], exec);
      expect(drive).toEqual(["F:\\converted\\1"]);
    });
  });
});
