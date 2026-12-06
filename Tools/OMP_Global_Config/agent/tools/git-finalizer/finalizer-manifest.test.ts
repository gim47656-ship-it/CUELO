// git_finalize: source manifest and cwd-boundary cases of "git finalizer" (split from finalizer.test.ts).
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { cleanTempRoots, createAdditionalRepository, createManifestRepository, createRepository, getUnusedDriveLetter, git, refusalText, run, startFinalizer, startTool, TEST_TIMEOUT_MS } from "./finalizer-fixture";

afterEach(cleanTempRoots);

describe("git finalizer", () => {
  test("rejects a changed source without the manifest before invoking finalizer", async () => {
    const { work, remote } = await createManifestRepository();
    const before = git(work, ["rev-parse", "HEAD"]);
    await writeFile(join(work, "a.txt"), "changed-a\r\n");

    const text = refusalText(await startTool(work, ["a.txt"]), "manifest");
    expect(text).toContain("source-integrity.json");
    expect(text).toContain("node files/source-build-helper.js create-manifest ../.. files/runtime-integrity.json --output files/source-integrity.json");
    expect(text).toContain("node files/source-build-helper.js verify-source ../.. files/source-integrity.json files/runtime-integrity.json");
    expect(text).toContain("Tools/CUELO_Setup");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(before);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(before);
    expect(git(work, ["diff", "--cached", "--name-only"])).toBe("");
  }, TEST_TIMEOUT_MS);

  // 매니페스트를 실제로 다시 쓰는 작은 헬퍼: create-manifest는 고정 목록의 LF 해시를 쓰고, verify-source는 exit 코드만 정한다.
  async function installRegeneratingHelper(work: string, failure?: string) {
    const helper = join(work, "Tools", "CUELO_Setup", "files", "source-build-helper.js");
    await writeFile(helper, failure ?? [
      'const fs = require("fs"); const crypto = require("crypto");',
      'const [command, root, , , out] = process.argv.slice(2);',
      'if (command === "verify-source") process.exit(0);',
      'const listAt = process.argv.indexOf("--publication-files");',
      'if (listAt > 0) fs.writeFileSync(root + "/.git/publication-list", fs.readFileSync(process.argv[listAt + 1]));',
      'const files = {};',
      'for (const name of ["a.txt", "b.txt", "package.json", "Tools/runtime/entry.js"]) {',
      '  files[name] = crypto.createHash("sha256").update(fs.readFileSync(root + "/" + name, "utf8").replace(/\\r\\n/g, "\\n")).digest("hex");',
      '}',
      'fs.writeFileSync(out, JSON.stringify({ files }));',
      '',
    ].join("\n"));
    git(work, ["add", "--", "Tools/CUELO_Setup/files/source-build-helper.js"]);
    git(work, ["commit", "-m", "helper"]);
    git(work, ["push"]);
  }

  test("regenerates a stale source manifest and commits it with the requested file, including from a nested cwd", async () => {
    const { root, work, remote } = await createManifestRepository();
    await installRegeneratingHelper(work);
    const manifest = "Tools/CUELO_Setup/files/source-integrity.json";
    await writeFile(join(work, "a.txt"), "changed-a\n");

    const first = await startTool(work, ["a.txt"]);
    expect(first.error).toBeUndefined();
    expect(JSON.stringify(first.output)).toContain("다시 만들어 이번 커밋에 포함했다");
    // The helper receives the commit's own files as repository-relative paths.
    expect(await readFile(join(work, ".git", "publication-list"), "utf8")).toBe("a.txt");
    const sha = git(work, ["rev-parse", "HEAD"]);
    expect(git(work, ["diff-tree", "--no-commit-id", "--name-only", "-r", sha]).split(/\r?\n/).sort()).toEqual(["Tools/CUELO_Setup/files/source-integrity.json", "a.txt"]);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(sha);
    const committed = JSON.parse(git(work, ["show", `HEAD:${manifest}`])) as { files: Record<string, string> };
    expect(committed.files["a.txt"]).toBe(createHash("sha256").update("changed-a\n").digest("hex"));
    expect(git(work, ["status", "--short"])).toBe("");

    // 매니페스트가 cwd 밖(Tools/runtime 아래 세션)이어도 직접 만든 매니페스트는 사용자 지시 없이 들어간다.
    await writeFile(join(work, ".finalize-checks.json"), JSON.stringify({ version: 1, checks: [{
      name: "regenerated manifest", paths: [manifest], command: [process.execPath, "-e",
        'if (require("node:fs").readFileSync("Tools/runtime/entry.js", "utf8").trim() === "runtime-broken") process.exit(7)'],
    }] }));
    git(work, ["add", "--", ".finalize-checks.json"]);
    git(work, ["commit", "-m", "configure manifest check"]);
    git(work, ["push"]);
    const configHead = git(work, ["rev-parse", "HEAD"]);
    await writeFile(join(work, "Tools", "runtime", "entry.js"), "runtime-broken\n");
    const refused = await startTool(join(work, "Tools", "runtime"), ["entry.js"], {}, join(root, "artifacts"));
    expect(refusalText(refused, "finalize-checks")).toContain("git_finalize failed at finalize-checks: regenerated manifest exited 7");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(configHead);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(configHead);
    await writeFile(join(work, "Tools", "runtime", "entry.js"), "runtime-changed\n");
    expect(await readFile(join(work, manifest), "utf8")).toBe(git(work, ["show", `HEAD:${manifest}`]));
    const nested = await startTool(join(work, "Tools", "runtime"), ["entry.js"]);
    expect(nested.error).toBeUndefined();
    const nestedSha = git(work, ["rev-parse", "HEAD"]);
    expect(await readFile(join(work, ".git", "publication-list"), "utf8")).toBe("Tools/runtime/entry.js");
    expect(git(work, ["diff-tree", "--no-commit-id", "--name-only", "-r", nestedSha]).split(/\r?\n/).sort()).toEqual([manifest, "Tools/runtime/entry.js"]);
    expect(root).toBeTruthy();
  }, TEST_TIMEOUT_MS);

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("failed generated manifest rollback cannot return a normal refusal", async () => {
    const { root, work, remote, manifestPath } = await createManifestRepository();
    await installRegeneratingHelper(work);
    await writeFile(join(work, ".finalize-checks.json"), JSON.stringify({ version: 1, checks: [{
      name: "block", paths: ["a.txt"], command: [process.execPath, "-e",
        `require('node:fs').chmodSync(${JSON.stringify(manifestPath)}, 0o444);process.exit(7);`],
    }] }));
    git(work, ["add", ".finalize-checks.json"]);
    git(work, ["commit", "-m", "configure rollback fault"]);
    git(work, ["push"]);
    const head = git(work, ["rev-parse", "HEAD"]);
    const oldManifest = await readFile(manifestPath, "utf8");
    await writeFile(join(work, "a.txt"), "candidate\n");
    await writeFile(join(work, "b.txt"), "force isolated candidate\n");
    try {
      const result = await startTool(work, ["a.txt"], {}, join(root, "artifacts"));
      expect(result.output).toBeUndefined();
      expect(result.error?.message).toContain("Could not restore");
      expect(await readFile(manifestPath, "utf8")).not.toBe(oldManifest);
      expect(git(work, ["rev-parse", "HEAD"])).toBe(head);
      expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(head);
      expect(git(work, ["diff", "--cached", "--name-only"])).toBe("");
    } finally { await chmod(manifestPath, 0o644); }
  }, TEST_TIMEOUT_MS);

  test("keeps the stale-manifest error with the command output when regeneration fails", async () => {
    const { work, remote } = await createManifestRepository();
    await installRegeneratingHelper(work, 'console.error("boom from helper"); process.exit(3);\n');
    const before = git(work, ["rev-parse", "HEAD"]);
    await writeFile(join(work, "a.txt"), "changed-a\n");

    const { error } = await startTool(work, ["a.txt"]);
    expect(error?.message).toContain("source manifest is stale for a.txt");
    expect(error?.message).toContain("node files/source-build-helper.js create-manifest ../.. files/runtime-integrity.json --output files/source-integrity.json");
    expect(error?.message).toContain("Automatic regeneration failed");
    expect(error?.message).toContain("boom from helper");
    expect(error?.message).toContain("previous manifest was restored");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(before);
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(before);
  }, TEST_TIMEOUT_MS);

  test("restores the previous manifest and reports the helper output when the regenerated manifest still misses the requested file", async () => {
    const { work } = await createManifestRepository();
    await installRegeneratingHelper(work, [
      'const fs = require("fs"); const [, , , , out] = process.argv.slice(2);',
      'console.log("bad entry"); console.error("verification failed");',
      'fs.writeFileSync(out, JSON.stringify({ files: {} }));',
      '',
    ].join("\n"));
    const manifestFile = join(work, "Tools", "CUELO_Setup", "files", "source-integrity.json");
    const original = await readFile(manifestFile, "utf8");
    await writeFile(manifestFile, original.replace(/}$/, ',"localEdit":true}'));
    const edited = await readFile(manifestFile, "utf8");
    await writeFile(join(work, "a.txt"), "changed-a\n");

    const { error, output } = await startTool(work, ["a.txt"]);
    const text = error?.message ?? JSON.stringify(output);
    expect(text).toContain("source manifest is stale for a.txt");
    expect(text).toContain("still does not match");
    expect(text).toContain("verification failed");
    expect(text).toContain("bad entry");
    expect(await readFile(manifestFile, "utf8")).toBe(edited);
  }, TEST_TIMEOUT_MS);

  test("reports both a stale manifest and an unauthorized file without regenerating", async () => {
    const { work } = await createManifestRepository();
    await installRegeneratingHelper(work);
    const session = join(work, "session");
    await mkdir(session);
    const manifestFile = join(work, "Tools", "CUELO_Setup", "files", "source-integrity.json");
    const before = await readFile(manifestFile, "utf8");
    await writeFile(join(work, "Tools", "runtime", "entry.js"), "runtime-changed\n");
    const head = git(work, ["rev-parse", "HEAD"]);

    const text = refusalText(await startTool(session, ["../Tools/runtime/entry.js"]), "manifest");
    expect(text).toContain("source manifest is stale for Tools/runtime/entry.js");
    expect(text).toContain("File path escapes the session cwd: ../Tools/runtime/entry.js");
    expect(text).toContain("pass it as outsideCwdReason");
    expect(text).toContain("cross_review");
    expect(text).toContain(".finalize-checks.json");
    expect(await readFile(manifestFile, "utf8")).toBe(before);
    expect(git(work, ["rev-parse", "HEAD"])).toBe(head);
    expect(git(work, ["diff", "--cached", "--name-only"])).toBe("");
  }, TEST_TIMEOUT_MS);

  test("allows a source and its matching manifest in the same commit", async () => {
    const { work, manifestPath } = await createManifestRepository();
    await writeFile(join(work, "a.txt"), "changed-a\n");
    const manifest = JSON.parse(await Bun.file(manifestPath).text()) as { files: Record<string, string> };
    manifest.files["a.txt"] = createHash("sha256").update("changed-a\n").digest("hex");
    await writeFile(manifestPath, JSON.stringify(manifest));

    const { error, output } = await startTool(work, ["a.txt", "Tools/CUELO_Setup/files/source-integrity.json"]);
    expect(error).toBeUndefined();
    expect(output).toBeDefined();
    expect(git(work, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]).split(/\r?\n/).sort()).toEqual([
      "Tools/CUELO_Setup/files/source-integrity.json", "a.txt",
    ]);
  }, TEST_TIMEOUT_MS);

  test("rejects a committed manifest that misses a new source or holds a stale hash", async () => {
    const { work, remote, manifestPath } = await createManifestRepository();
    const before = git(work, ["rev-parse", "HEAD"]);
    const manifestFile = "Tools/CUELO_Setup/files/source-integrity.json";
    const manifest = JSON.parse(await Bun.file(manifestPath).text()) as { files: Record<string, string> };
    manifest.files["a.txt"] = createHash("sha256").update("changed-a\n").digest("hex");
    await writeFile(manifestPath, JSON.stringify(manifest));
    await writeFile(join(work, "a.txt"), "changed-a\n");
    await writeFile(join(work, "new.txt"), "new source\n");

    const missing = await startTool(work, ["a.txt", "new.txt", manifestFile]);
    const text = refusalText(missing, "manifest");
    expect(text).toContain("source manifest is missing new.txt");
    expect(text).toContain("git add -N new.txt");

    await writeFile(join(work, "a.txt"), "edited-after-manifest\n");
    const stale = await startTool(work, ["a.txt", manifestFile]);
    expect(refusalText(stale, "manifest")).toContain("source manifest is stale for a.txt");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(before);
    expect(git(work, ["diff", "--cached", "--name-only"])).toBe("");
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(before);
  }, TEST_TIMEOUT_MS);

  test("requires a deleted source to leave the committed manifest", async () => {
    const { work, manifestPath } = await createManifestRepository();
    const before = git(work, ["rev-parse", "HEAD"]);
    const manifestFile = "Tools/CUELO_Setup/files/source-integrity.json";
    await rm(join(work, "b.txt"));

    const listed = await startTool(work, ["b.txt", manifestFile]);
    expect(refusalText(listed, "manifest")).toContain("source manifest still lists deleted b.txt");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(before);

    const manifest = JSON.parse(await Bun.file(manifestPath).text()) as { files: Record<string, string> };
    delete manifest.files["b.txt"];
    await writeFile(manifestPath, JSON.stringify(manifest));
    const removed = await startTool(work, ["b.txt", manifestFile]);
    expect(removed.error).toBeUndefined();
    expect(git(work, ["ls-files", "--", "b.txt"])).toBe("");
  }, TEST_TIMEOUT_MS);

  test("compares source hashes after CRLF normalization", async () => {
    const { work, manifestPath } = await createManifestRepository();
    const manifest = JSON.parse(await Bun.file(manifestPath).text()) as { files: Record<string, string> };
    manifest.files["a.txt"] = createHash("sha256").update("updated-a\n").digest("hex");
    await writeFile(manifestPath, JSON.stringify(manifest));
    git(work, ["add", "--", "Tools/CUELO_Setup/files/source-integrity.json"]);
    git(work, ["commit", "-m", "prepare normalized source hash"]);
    git(work, ["push"]);
    await writeFile(join(work, "a.txt"), "updated-a\r\n");

    const { error, output } = await startTool(work, ["a.txt"]);
    expect(error).toBeUndefined();
    expect(output).toBeDefined();
  }, TEST_TIMEOUT_MS);

  test("ignores mismatched source files outside the requested list", async () => {
    const { work } = await createManifestRepository();
    await writeFile(join(work, "a.txt"), "another-writer\n");
    await writeFile(join(work, "Tools", "CUELO_Setup", "notes.txt"), "repository-only\n");

    const { error, output } = await startTool(work, ["Tools/CUELO_Setup/notes.txt"]);
    expect(error).toBeUndefined();
    expect(output).toBeDefined();
    expect(git(work, ["status", "--short"])).toContain("M a.txt");
  }, TEST_TIMEOUT_MS);

  test("detects a packaged Tools source path but permits repository-only Tools", async () => {
    const { work, remote } = await createManifestRepository();
    const before = git(work, ["rev-parse", "HEAD"]);
    await writeFile(join(work, "Tools", "runtime", "entry.js"), "changed-runtime\n");
    const blocked = await startTool(work, ["Tools/runtime/entry.js"]);
    expect(refusalText(blocked, "manifest")).toContain("source-integrity.json");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(before);

    await writeFile(join(work, "Tools", "CUELO_Setup", "notes.txt"), "repository-only\n");
    const allowed = await startTool(work, ["Tools/CUELO_Setup/notes.txt"]);
    expect(allowed.error).toBeUndefined();
    expect(git(work, ["--git-dir", remote, "rev-parse", "refs/heads/main"])).toBe(git(work, ["rev-parse", "HEAD"]));
  }, TEST_TIMEOUT_MS);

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

  test("the finalizer exempts only the source manifest from the cwd boundary even when a request names other generated files", async () => {
    const { root, work } = await createRepository();
    const project = join(work, "project");
    await mkdir(project);
    await mkdir(join(work, "sibling"));
    await writeFile(join(work, "sibling", "file.txt"), "base-sibling\n");
    git(work, ["add", "--", "sibling/file.txt"]);
    git(work, ["commit", "-m", "add sibling file"]);
    git(work, ["push"]);
    await writeFile(join(work, "sibling", "file.txt"), "changed-sibling\n");
    const beforeHead = git(work, ["rev-parse", "HEAD"]);

    const { result, output } = await startFinalizer(root, project, "generated-spoof", ["../sibling/file.txt"], "must fail", { generatedFiles: ["sibling/file.txt"] });
    expect(result.code).toBe(1);
    expect(output.error).toContain("outsideCwdReason");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(beforeHead);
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
