// git_finalize: cwd-boundary and repository-selection cases of "git finalizer" (split from finalizer.test.ts).
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { cleanTempRoots, createAdditionalRepository, createRepository, getUnusedDriveLetter, git, refusalText, run, startFinalizer, startTool, TEST_TIMEOUT_MS } from "./finalizer-fixture";

afterEach(cleanTempRoots);

describe("git finalizer", () => {
  test("accepts a direct repository-root file from a nested cwd and preserves unrelated dirty state", async () => {
    const { root, remote, work } = await createRepository();
    const nested = join(work, "project");
    await mkdir(nested);
    await writeFile(join(work, "a.txt"), "changed-root-a\n");
    await writeFile(join(work, "b.txt"), "keep-local-b\n");

    const { result, output } = await startFinalizer(root, nested, "root-file", ["../a.txt"], "change root file");
    expect(result.code, result.stderr || result.stdout).toBe(0);
    expect(output.ok).toBe(true);
    expect(output.stage).toBe("complete");
    expect(git(work, ["diff-tree", "--no-commit-id", "--name-only", "-r", output.commitSha!])).toBe("a.txt");
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(output.commitSha!);
    expect(git(work, ["status", "--short"])).toBe("M b.txt");
    expect(run("git", ["diff", "--cached", "--quiet", "--exit-code"], work).code).toBe(0);
  }, TEST_TIMEOUT_MS);

  test.skipIf(process.platform !== "win32")("accepts a direct file when the repository root is a mapped drive root", async () => {
    const { root, remote, work } = await createRepository();
    const drive = await getUnusedDriveLetter();
    const mappedRoot = `${drive}\\`;
    const nested = `${mappedRoot}project`;
    expect(run("subst.exe", [drive, work]).code).toBe(0);
    try {
      await mkdir(join(work, "project"));
      await writeFile(join(work, "a.txt"), "changed-drive-root-a\n");

      const { result, output } = await startFinalizer(root, nested, "drive-root-file", ["../a.txt"], "change drive root file");
      expect(result.code, result.stderr || result.stdout).toBe(0);
      expect(output.ok).toBe(true);
      expect(output.stage).toBe("complete");
      expect(git(work, ["diff-tree", "--no-commit-id", "--name-only", "-r", output.commitSha!])).toBe("a.txt");
      expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(output.commitSha!);
      expect(run("git", ["diff", "--cached", "--quiet", "--exit-code"], work).code).toBe(0);
    } finally {
      run("subst.exe", [drive, "/d"]);
    }
  }, TEST_TIMEOUT_MS);

  test("finalizes an exact file in a distinct sibling repository from a nested cwd", async () => {
    const { root, remote, work } = await createRepository();
    const external = await createAdditionalRepository(root, "external");
    const nested = join(work, "project");
    await mkdir(nested);
    await writeFile(join(work, "b.txt"), "keep-current-dirty\n");
    await writeFile(join(external.work, "a.txt"), "changed-external-a\n");
    await writeFile(join(external.work, "b.txt"), "keep-external-dirty\n");
    const currentHead = git(work, ["rev-parse", "HEAD"]);
    const currentStatus = git(work, ["status", "--short"]);

    const { result, output } = await startFinalizer(
      root,
      nested,
      "external-sibling",
      ["../../external/a.txt"],
      "change external file",
      { outsideCwdReason: "user asked to commit the external repo file" },
    );
    expect(result.code, result.stderr || result.stdout).toBe(0);
    expect(output.ok).toBe(true);
    expect(output.stage).toBe("complete");
    expect(git(external.work, ["diff-tree", "--no-commit-id", "--name-only", "-r", output.commitSha!])).toBe("a.txt");
    expect(git(external.work, ["--git-dir", external.remote, "rev-parse", "refs/heads/main"])).toBe(output.commitSha!);
    expect(git(external.work, ["status", "--short"])).toBe("M b.txt");
    expect(run("git", ["diff", "--cached", "--quiet", "--exit-code"], external.work).code).toBe(0);
    expect(git(work, ["rev-parse", "HEAD"])).toBe(currentHead);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(currentHead);
    expect(git(work, ["status", "--short"])).toBe(currentStatus);
    expect(run("git", ["diff", "--cached", "--quiet", "--exit-code"], work).code).toBe(0);
  }, TEST_TIMEOUT_MS);

  test("finalizes a deleted file in a distinct sibling repository from a nested cwd", async () => {
    const { root, work } = await createRepository();
    const external = await createAdditionalRepository(root, "external");
    const nested = join(work, "project");
    await mkdir(nested);
    await rm(join(external.work, "a.txt"));
    await writeFile(join(external.work, "b.txt"), "keep-external-dirty\n");

    const { result, output } = await startFinalizer(
      root,
      nested,
      "external-deleted",
      ["../../external/a.txt"],
      "delete external file",
      { outsideCwdReason: "user asked to delete the external repo file" },
    );
    expect(result.code, result.stderr || result.stdout).toBe(0);
    expect(output.ok).toBe(true);
    expect(output.stage).toBe("complete");
    expect(git(external.work, ["diff-tree", "--no-commit-id", "--name-only", "-r", output.commitSha!])).toBe("a.txt");
    expect(git(external.work, ["--git-dir", external.remote, "rev-parse", "refs/heads/main"])).toBe(output.commitSha!);
    expect(git(external.work, ["status", "--short"])).toBe("M b.txt");
    expect(run("git", ["diff", "--cached", "--quiet", "--exit-code"], external.work).code).toBe(0);
  }, TEST_TIMEOUT_MS);

  test("rejects a sibling-project file from a nested cwd without changing repository state", async () => {
    const { root, remote, work } = await createRepository();
    const project = join(work, "project");
    const sibling = join(work, "sibling");
    await mkdir(project);
    await mkdir(sibling);
    await writeFile(join(sibling, "file.txt"), "base-sibling\n");
    git(work, ["add", "--", "sibling/file.txt"]);
    git(work, ["commit", "-m", "add sibling file"]);
    git(work, ["push"]);
    await writeFile(join(sibling, "file.txt"), "changed-sibling\n");
    const beforeHead = git(work, ["rev-parse", "HEAD"]);
    const beforeIndex = git(work, ["diff", "--cached", "--name-only"]);
    const beforeStatus = git(work, ["status", "--short"]);

    const { result, output } = await startFinalizer(
      root,
      project,
      "sibling-file",
      ["../sibling/file.txt"],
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

  test("rejects a same-repository file outside the session cwd without outsideCwdReason, then allows it with the reason", async () => {
    const { root, remote, work } = await createRepository();
    const project = join(work, "project");
    await mkdir(project);
    await mkdir(join(work, "sibling"));
    await writeFile(join(work, "sibling", "file.txt"), "base-sibling\n");
    git(work, ["add", "--", "sibling/file.txt"]);
    git(work, ["commit", "-m", "add sibling file"]);
    git(work, ["push"]);
    await writeFile(join(work, "sibling", "file.txt"), "changed-sibling\n");
    const beforeHead = git(work, ["rev-parse", "HEAD"]);
    expect(refusalText(await startTool(project, ["../sibling/file.txt"]), "repository")).toContain("File path escapes the session cwd");
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(beforeHead);

    for (const [name, extra] of [["no-reason", {}], ["blank-reason", { outsideCwdReason: "   " }]] as const) {
      const rejected = await startFinalizer(root, project, name, ["../sibling/file.txt"], "must fail", extra);
      expect(rejected.result.code).toBe(1);
      expect(rejected.output.stage).toBe("repository");
      expect(rejected.output.error).toContain("File path escapes the session cwd");
      expect(rejected.output.error).toContain("outsideCwdReason");
      expect(rejected.output.error).toContain("explicit instruction");
      expect(git(work, ["rev-parse", "HEAD"])).toBe(beforeHead);
      expect(git(work, ["diff", "--cached", "--name-only"])).toBe("");
    }

    const allowed = await startFinalizer(root, project, "with-reason", ["../sibling/file.txt"], "sibling change", {
      outsideCwdReason: "  user asked to commit the sibling folder  ",
    });
    expect(allowed.result.code, allowed.result.stderr || allowed.result.stdout).toBe(0);
    expect(allowed.output.outsideCwdReason).toBe("user asked to commit the sibling folder");
    expect(git(work, ["diff-tree", "--no-commit-id", "--name-only", "-r", allowed.output.commitSha!])).toBe("sibling/file.txt");
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(allowed.output.commitSha!);
  }, TEST_TIMEOUT_MS);

  test("a session inside its own linked worktree may commit any folder of that worktree, but not another worktree, without a reason", async () => {
    const { root, work } = await createRepository();
    const linked = join(root, "linked");
    const other = join(root, "other-linked");
    git(work, ["worktree", "add", "-b", "linked-branch", linked]);
    git(work, ["worktree", "add", "-b", "other-branch", other]);
    await mkdir(join(linked, "project"));
    await mkdir(join(linked, "sibling"));
    await writeFile(join(linked, "sibling", "file.txt"), "base-sibling\n");
    git(linked, ["add", "--", "sibling/file.txt"]);
    git(linked, ["commit", "-m", "sibling file"]);
    await writeFile(join(linked, "sibling", "file.txt"), "changed-sibling\n");
    await writeFile(join(other, "a.txt"), "changed-other-a\n");
    const otherHead = git(other, ["rev-parse", "HEAD"]);

    const rejected = await startFinalizer(root, join(linked, "project"), "other-worktree", ["../../other-linked/a.txt"], "must fail");
    expect(rejected.result.code).toBe(1);
    expect(rejected.output.error).toContain("outsideCwdReason");
    expect(git(other, ["rev-parse", "HEAD"])).toBe(otherHead);

    const allowed = await startFinalizer(root, join(linked, "project"), "own-worktree", ["../sibling/file.txt"], "sibling change");
    expect(allowed.result.code, allowed.result.stderr || allowed.result.stdout).toBe(0);
    expect(allowed.output.outsideCwdReason).toBeUndefined();
    expect(git(linked, ["diff-tree", "--no-commit-id", "--name-only", "-r", allowed.output.commitSha!])).toBe("sibling/file.txt");
  }, TEST_TIMEOUT_MS);

  test("a different repository outside the session cwd needs outsideCwdReason, one inside the cwd does not", async () => {
    const { root, work } = await createRepository();
    const external = await createAdditionalRepository(root, "external");
    const project = join(work, "project");
    await mkdir(project);
    await writeFile(join(external.work, "a.txt"), "changed-external-a\n");
    const externalHead = git(external.work, ["rev-parse", "HEAD"]);

    const rejected = await startFinalizer(root, project, "external-no-reason", ["../../external/a.txt"], "must fail");
    expect(rejected.result.code).toBe(1);
    expect(rejected.output.stage).toBe("repository");
    expect(rejected.output.error).toContain("outsideCwdReason");
    expect(git(external.work, ["rev-parse", "HEAD"])).toBe(externalHead);

    const allowed = await startFinalizer(root, project, "external-reason", ["../../external/a.txt"], "external change", {
      outsideCwdReason: "user named the external repo",
    });
    expect(allowed.result.code, allowed.result.stderr || allowed.result.stdout).toBe(0);
    expect(allowed.output.outsideCwdReason).toBe("user named the external repo");

    // 같은 저장소가 아니어도 cwd 안의 중첩 저장소는 지시 없이 통과한다.
    const inner = await createAdditionalRepository(work, "inner-repo");
    await writeFile(join(inner.work, "a.txt"), "changed-inner-a\n");
    const nested = await startFinalizer(root, work, "inner-no-reason", ["inner-repo/a.txt"], "inner change");
    expect(nested.result.code, nested.result.stderr || nested.result.stdout).toBe(0);
    expect(nested.output.outsideCwdReason).toBeUndefined();
  }, TEST_TIMEOUT_MS);

  test("a direct repository-root child stays allowed from a nested cwd without a reason", async () => {
    const { root, work } = await createRepository();
    const project = join(work, "project");
    await mkdir(project);
    await writeFile(join(work, "a.txt"), "changed-root-a\n");

    const { result, output } = await startFinalizer(root, project, "root-child", ["../a.txt"], "root child");
    expect(result.code, result.stderr || result.stdout).toBe(0);
    expect(output.outsideCwdReason).toBeUndefined();
  }, TEST_TIMEOUT_MS);

  test("outsideCwdReason lets a cwd outside any repository commit one repository file but never an escape from the repository", async () => {
    const { root, work } = await createRepository();
    const session = join(root, "session");
    await mkdir(session);
    await writeFile(join(work, "a.txt"), "changed-a\n");
    await writeFile(join(root, "stray.txt"), "not-in-a-repo\n");

    const escape = await startFinalizer(root, session, "no-repo-escape", ["../stray.txt"], "must fail", { outsideCwdReason: "user said so" });
    expect(escape.result.code).toBe(1);
    expect(escape.output.error).not.toContain("outsideCwdReason");

    const rejected = await startFinalizer(root, session, "no-repo-no-reason", ["../work/a.txt"], "must fail");
    expect(rejected.result.code).toBe(1);
    expect(rejected.output.error).toContain("outsideCwdReason");

    const allowed = await startFinalizer(root, session, "no-repo-reason", ["../work/a.txt"], "outside change", { outsideCwdReason: "user named the work repo" });
    expect(allowed.result.code, allowed.result.stderr || allowed.result.stdout).toBe(0);
    expect(allowed.output.outsideCwdReason).toBe("user named the work repo");
  }, TEST_TIMEOUT_MS);
});
