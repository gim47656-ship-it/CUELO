// git_integrate: check obligation, publication, rebase and first conflict cases. Siblings: integrate-conflict, integrate-lock.
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { __saveDirsForTests, setAgentDir } from "@oh-my-pi/pi-utils";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnExec } from "../../extensions/lib/cross-review";
import factory, { finalizeTool } from "./index";
import { needsIntegrationCheck, reattachRetiredBranch, sessionChecks } from "./integrate";
import { commitIn, fixture, git, integrate, isAncestor, pushOther, rebasing, refusedText, remoteFile, remoteRef, schemaNode, stateFile, TIMEOUT, useIntegrateEnvironment } from "./integrate-fixture";

useIntegrateEnvironment();

test("integration check obligation uses changed paths and distinguishes approvals from checks", () => {
  expect(needsIntegrationCheck(["README.md", "notes.txt", "manual.pdf"], 0, [])).toBe(false);
  for (const file of ["src/a.ts", "tests/a.test.ts", "config.yml", "docs/tool.ts", "CMakeLists.txt", "requirements-test.txt"]) {
    expect(needsIntegrationCheck([file], 0, [])).toBe(true);
    expect(needsIntegrationCheck([file], 1, [])).toBe(false);
    expect(needsIntegrationCheck([file], 0, ["echo checked"])).toBe(true);
    expect(needsIntegrationCheck([file], 0, ["bun test --help"])).toBe(true);
    expect(needsIntegrationCheck([file], 0, ["bun test src/a.test.ts"])).toBe(false);
  }
});

test("the session's last checks of the worktree are reused, and no others", async () => {
  const root = (await fixture()).tree, folders = new Set(["", "apps", "apps/web", "apps/web/test"]);
  for (const dir of ["apps/web/test", "build", "clone/.git", ".clone/.git", ".clone/app", ".copy", "lint/.git"]) await mkdir(join(root, dir), { recursive: true });
  await symlink(join(root, ".clone/app"), join(root, "link"));
  await symlink(import.meta.path, join(root, "outside.test.ts"));
  const run = (command: string, exitCode = 0, dir = root) => ({ tool: "bash" as const, command, exitCode, isError: false, output: "", dirs: [dir] });
  expect(sessionChecks([
    run("bun run lint"),
    run("bun run typecheck 2>&1 | tail -3"),
    run("cd apps/web && bun test test/a.test.ts"),
    run("bun test apps/web/test/b.test.ts && git status"),
    run("bun run typecheck"),
  ], root, folders)).toEqual(["cd apps/web && bun test test/a.test.ts", "bun test apps/web/test/b.test.ts", "bun run typecheck"]);
  for (const command of ["go test ./...", "bun run build", "bun run lint", "bun run --cwd apps test", "javac -d build A.java", "javac -d build/classes A.java"]) {
    expect(sessionChecks([run(command)], root, folders)).toEqual([command]);
  }
  // An existing file in the root or a folder of the tree, and a value that follows an option, stay reusable.
  await writeFile(join(root, ".copy/a.test.ts"), "");
  await writeFile(join(root, "root.test.ts"), "");
  for (const command of ["bun test root.test.ts", "bun test apps/web/test", "bun test --coverage-dir .copy", "bun test --coverage-dir=.copy"]) {
    expect(sessionChecks([run(command)], root, folders)).toEqual([command]);
  }
  expect(sessionChecks([run("bun test"), run("bun test", 1)], root, folders)).toEqual([]);
  expect(sessionChecks([{ ...run("bun test"), exitCode: undefined }], root, folders)).toEqual([]);
  expect(sessionChecks([run("bun test", 0, join(root, ".."))], root, folders)).toEqual([]);
  for (const [why, ...commands] of [
    ["a clone inside the worktree", "cd .clone/app && bun test", "cd link && bun test", "bun run --cwd .clone/app test", "bun run --cwd=./.clone test", "bun run --cwd clone test",
      "pytest clone", "bun test .clone/a.test.ts", "bun test link/a.test.ts", "cargo test --manifest-path=.clone/app/Cargo.toml"],
    ["a copied or removed folder", "cd .copy && bun run build", "bun run --cwd .copy test", "bun run --cwd=.copy test", "cd gone && bun test",
      "bun test .copy", "bun test .copy/a.test.ts", "bun test -- .copy"],
    ["outside the worktree", "bun run --cwd ../other test", "bun run --cwd .. test", "bun test /tmp/a.test.ts", "bun test outside.test.ts"],
    ["a running server", "bun run smoke http://127.0.0.1:3000", "bun run smoke 127.0.0.1:3000", "bun run smoke localhost:3000/a"],
    ["words a shell would change", 'bun test -t "two words"', "bun test $file"],
  ]) for (const command of commands) expect(sessionChecks([run(command)], root, folders), `${why}: ${command}`).toEqual([]);
});

describe("git_integrate", () => {
  test("refuses integration before touching a checkout with an outstanding finalize job", async () => {
    const f = await fixture();
    const head = git(f.tree, ["rev-parse", "HEAD"]);
    await writeFile(join(f.tree, "a.txt"), "pending");
    const release = Promise.withResolvers<void>();
    let done: Promise<unknown> | undefined;
    const pi = {
      cwd: f.tree, exec: spawnExec(), zod: schemaNode,
      startBackgroundJob(_label: string, run: (signal: AbortSignal, protect: () => Promise<void>) => Promise<unknown>) {
        done = release.promise.then(() => run(new AbortController().signal, async () => {}));
        return "publication-job";
      },
    };
    const tools = await factory(pi as never);
    if (!Array.isArray(tools)) throw new Error("Expected finalize and integrate");
    const [finalize, integrate] = tools;
    try {
      const receipt = await finalize!.execute("publish", { files: ["a.txt"], message: "publish" }, undefined, {} as never);
      expect(receipt.details.jobId).toBe("publication-job");
      const refused = await integrate!.execute("integrate", { checks: [] }, undefined, {} as never);
      expect(refused).toMatchObject({ isError: false, details: { ok: false, refused: { by: "lock" } } });
      expect(refused.content[0].text).toMatch(/^\[refused by lock\] Not executed\.\ngit_integrate failed at lock:.*publication-job.*Wait for its result/);
      expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(head);
      expect(git(f.tree, ["diff", "--cached", "--name-only"])).toBe("");
      expect(remoteRef(f)).toBe(head);
    } finally { release.resolve(); await done; }
  }, TIMEOUT);

  test("a failed rebased publication check makes no remote change and restores the worktree for a fix and retry", async () => {
    const f = await fixture({
      ".finalize-checks.json": JSON.stringify({ version: 1, checks: [{
        name: "rebased suite", paths: ["b.txt"], command: [process.execPath, "-e",
          `const fs = require('node:fs'); const a = fs.readFileSync('a.txt', 'utf8').trim(), b = fs.readFileSync('b.txt', 'utf8').trim(); console.log(a + '/' + b); if (a === 'target-a' && b !== 'fixed-b') process.exit(6);`],
      }] }),
    }, "omp-integrate-configured-", homedir());
    const session = await commitIn(f.tree, { "b.txt": "session-b\n" }, "feat: session b");
    git(f.tree, ["push", "-q", "-u", "origin", "wt/x"]);
    const target = await pushOther(f, { "a.txt": "target-a\n" }, "fix: target a");
    const artifacts = join(f.root, "artifacts");
    const failed = await integrate(f.tree, { checks: [] }, artifacts);
    expect(failed.error).toBeUndefined();
    expect(failed.output).toMatchObject({ isError: false, details: { ok: false, refused: { by: "finalize-checks" } } });
    const text = failed.output!.content[0]!.text;
    expect(text.split("\n")[0]).toBe("[refused by finalize-checks] Not executed.");
    expect(text).toContain("git_integrate failed at finalize-checks: rebased suite exited 6");
    expect(text).toContain("target-a/session-b");
    expect(text).toContain("Nothing was pushed.");
    expect(remoteRef(f)).toBe(target);
    expect(remoteRef(f, "refs/heads/wt/x")).toBe(session);

    expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(session);
    expect(git(f.tree, ["diff", "--cached", "--name-only"])).toBe("");
    const ref = text.match(/saved at (refs\/cuelo\/integrate-failed\/\S+)\./)?.[1];
    expect(ref).toBeDefined();
    const rebased = git(f.tree, ["rev-parse", ref!]);
    expect(rebased).not.toBe(session);
    expect(git(f.tree, ["show", `${rebased}:a.txt`])).toBe("target-a");
    expect(git(f.tree, ["show", `${rebased}:b.txt`])).toBe("session-b");

    await writeFile(join(f.tree, "b.txt"), "fixed-b\n");
    const ctx = { sessionManager: { getArtifactManager: () => ({ dir: artifacts }) } };
    const pi = {
      cwd: f.tree, zod: { object: () => ({}), array: () => schemaNode, string: () => schemaNode },
      exec: spawnExec(),
    };
    const fixed = await finalizeTool(pi as never).execute("fix", { files: ["b.txt"], message: "fix: suite" }, undefined, ctx as never);
    expect(fixed.details).toMatchObject({ stage: "complete" });
    expect(isAncestor(f, session, remoteRef(f, "refs/heads/wt/x"))).toBe(true);
    const retried = await integrate(f.tree, { checks: [] }, artifacts);
    expect(retried.error).toBeUndefined();
    expect(retried.output?.details.finalizeChecks.checks[0]).toMatchObject({ name: "rebased suite", reused: false });
    expect(remoteFile(f, "b.txt")).toBe("fixed-b");
  }, TIMEOUT);

  test("refuses rollback if a failing configured check left a tracked change", async () => {
    const f = await fixture({
      ".finalize-checks.json": JSON.stringify({ version: 1, checks: [{
        name: "dirty", paths: ["b.txt"], command: [process.execPath, "-e",
          `require('node:fs').writeFileSync('a.txt', 'do not overwrite'); process.exit(8);`],
      }] }),
    }, "omp-integrate-dirty-", homedir());
    const session = await commitIn(f.tree, { "b.txt": "session-b\n" }, "feat: session b");
    const target = await pushOther(f, { "a.txt": "target-a\n" }, "fix: target a");
    const failed = await integrate(f.tree, { checks: [] }, join(f.root, "artifacts"));
    expect(failed.output).toBeUndefined();
    const text = failed.error?.message ?? "";
    expect(text).toContain("dirty exited 8");
    expect(text).toContain("tracked changes are present");
    const ref = text.match(/saved at (refs\/cuelo\/integrate-failed\/\S+)\./)?.[1];
    expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(git(f.tree, ["rev-parse", ref!]));
    expect(git(f.tree, ["rev-parse", "HEAD"])).not.toBe(session);
    expect(await readFile(join(f.tree, "a.txt"), "utf8")).toBe("do not overwrite");
    expect(remoteRef(f)).toBe(target);
    git(f.root, ["--git-dir", f.remote, "show-ref", "--verify", "--quiet", "refs/heads/wt/x"], 1);
  }, TIMEOUT);

  test("names the Windows copy command only inside WSL", async () => {
    const saved = process.env.WSL_DISTRO_NAME;
    try {
      for (const distro of [undefined, "Ubuntu-Test"]) {
        if (distro) process.env.WSL_DISTRO_NAME = distro; else delete process.env.WSL_DISTRO_NAME;
        const f = await fixture();
        await commitIn(f.tree, { "b.txt": "session-b\n" }, "feat: session b");
        const { output, error } = await integrate(f.tree, { checks: ["test -f b.txt"] });
        expect(error).toBeUndefined();
        const command = `--revision ${remoteRef(f)} --branch main`;
        if (distro) expect(output?.content[0].text).toContain(command);
        else expect(output?.content[0].text).not.toContain("sync-checkout");
      }
    } finally {
      if (saved === undefined) delete process.env.WSL_DISTRO_NAME; else process.env.WSL_DISTRO_NAME = saved;
    }
  }, TIMEOUT);

  test("tells what to wait for in a mirrored repository, counting every commit that reached the target", async () => {
    const f = await fixture({ ".publicignore": "doc/\n", ".github/workflows/publish-public.yml": "on: push\n" });
    await commitIn(f.tree, { "b.txt": "session-b\n" }, "feat: session b");
    await commitIn(f.tree, { "doc/record.md": "# record\n" }, "docs: record");
    const { output, error } = await integrate(f.tree, { checks: ["test -f b.txt"] });
    expect(error).toBeUndefined();
    expect(output?.content[0].text).toContain("공개 미러: 공개 파일 1개");
  }, TIMEOUT);

  test("rebases a clean session branch onto the moved target and fast-forwards it without force", async () => {
    const f = await fixture();
    await commitIn(f.tree, { "b.txt": "session-b\n" }, "feat: session b");
    git(f.tree, ["push", "-q", "-u", "origin", "wt/x"]);
    const targetSha = await pushOther(f, { "a.txt": "target-a\n" }, "fix: target a");
    await writeFile(join(f.tree, "notes.txt"), "untracked session notes\n");
    await writeFile(join(f.work, "local.md"), "private notes");

    const { output, error } = await integrate(f.tree, { checks: ["test \"$(cat a.txt)\" = target-a", "test \"$(cat b.txt)\" = session-b"] });
    expect(error).toBeUndefined();
    const pushed = remoteRef(f);
    expect(output?.details).toMatchObject({ ok: true, stage: "complete", commitSha: pushed, upstreamRef: "refs/heads/main", branch: "wt/x", previousTarget: targetSha, moves: 0 });
    expect(output?.content[0].text).toContain(`Integrated wt/x and pushed ${pushed} to origin refs/heads/main.`);
    expect(isAncestor(f, targetSha, pushed)).toBe(true);
    expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(pushed);
    expect(git(f.tree, ["log", "-1", "--format=%s"])).toBe("feat: session b");
    // 대상에 들어간 세션 브랜치의 원격 사본은 지운다(병합된 원격 wt/*가 남지 않게).
    expect(output?.details.branchSync).toBe("deleted origin refs/heads/wt/x (its work is in main)");
    git(f.root, ["--git-dir", f.remote, "show-ref", "--verify", "--quiet", "refs/heads/wt/x"], 1);
    // 로컬 브랜치도 지워 GitHub Desktop 목록에 남지 않는다. worktree는 게시한 커밋에 분리된 HEAD로 남고 작업 파일은 그대로다.
    expect(output?.details.localBranch).toContain("removed the local branch wt/x");
    git(f.work, ["show-ref", "--verify", "--quiet", "refs/heads/wt/x"], 1);
    git(f.tree, ["symbolic-ref", "-q", "HEAD"], 1);
    expect(existsSync(f.tree)).toBe(true);
    expect(await readFile(join(f.tree, "b.txt"), "utf8")).toBe("session-b\n");
    expect(await readFile(join(f.tree, "notes.txt"), "utf8")).toBe("untracked session notes\n");
    expect(git(f.tree, ["status", "--porcelain"])).toBe("?? notes.txt");
    expect(existsSync(stateFile(f))).toBe(false);
    // 같은 대상 브랜치에 있는 메인 체크아웃은 게시한 커밋으로 따라온다(2026-11-14 사용자 목표).
    expect(git(f.work, ["rev-parse", "HEAD"])).toBe(pushed);
    expect(await readFile(join(f.work, "local.md"), "utf8")).toBe("private notes");
    expect(output?.details.mainCheckout).toContain(`fast-forwarded ${f.work} by 2 commit(s)`);
    // 다시 부르면 올릴 것이 없고, 브랜치를 다시 만들지도 않는다.
    const again = await integrate(f.tree, { checks: [] });
    expect(again.output?.details).toMatchObject({ ok: true, stage: "up-to-date", branch: "wt/x", detached: true });
    git(f.work, ["show-ref", "--verify", "--quiet", "refs/heads/wt/x"], 1);
    expect(remoteRef(f)).toBe(pushed);
  }, TIMEOUT);

  test("continuing in a retired worktree re-creates the same branch, keeps edits, publishes and retires it again", async () => {
    const f = await fixture();
    await commitIn(f.tree, { "b.txt": "session-b\n" }, "feat: session b");
    // 늘 실패하는 post-checkout hook이 있어도 HEAD를 떼고 붙이는 일은 hook에 기대지 않는다.
    await writeFile(join(git(f.work, ["rev-parse", "--path-format=absolute", "--git-common-dir"]), "hooks", "post-checkout"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    expect((await integrate(f.tree, { checks: [] })).output?.details.localBranch).toContain("removed the local branch wt/x");
    const headLock = join(git(f.tree, ["rev-parse", "--absolute-git-dir"]), "HEAD.lock");
    // git_finalize 경로: 커밋하기 전에 같은 이름의 브랜치를 HEAD에 다시 붙이고 커밋 안 한 수정은 그대로 둔다.
    await writeFile(join(f.tree, "a.txt"), "follow-up-a\n");
    const attached = await reattachRetiredBranch(f.tree);
    expect(attached).toMatchObject({ status: "attached", branch: "wt/x" });
    expect(git(f.tree, ["symbolic-ref", "--short", "HEAD"])).toBe("wt/x");
    expect(git(f.tree, ["status", "--porcelain"])).toBe("M a.txt");
    expect(await reattachRetiredBranch(f.tree)).toEqual({ status: "none" });
    git(f.tree, ["commit", "-q", "-am", "fix: follow-up a"]);
    const again = await integrate(f.tree, { checks: [] });
    expect(again.output?.details).toMatchObject({ ok: true, stage: "complete", branch: "wt/x" });
    expect(remoteFile(f, "a.txt")).toBe("follow-up-a");
    expect(again.output?.details.localBranch).toContain("removed the local branch wt/x");
    // git_integrate 경로: 분리된 HEAD에 새 커밋이 있으면 start가 브랜치를 다시 붙여 게시한다.
    await commitIn(f.tree, { "c.txt": "detached-c\n" }, "feat: detached c");
    // A detached commit actually needs reattachment; HEAD.lock forces that Git write to fail.
    const head = git(f.tree, ["rev-parse", "HEAD"]);
    const tip = remoteRef(f);
    await writeFile(headLock, "");
    try {
      const failed = await integrate(f.tree, { checks: [] });
      expect(failed.output).toBeUndefined();
      expect(failed.error?.message).toMatch(/could not attach HEAD to wt\/x.*HEAD\.lock/);
      expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(head);
      expect(remoteRef(f)).toBe(tip);
      git(f.work, ["show-ref", "--verify", "--quiet", "refs/heads/wt/x"], 1);
    } finally { await rm(headLock); }
    const third = await integrate(f.tree, { checks: [] });
    expect(third.output?.details).toMatchObject({ ok: true, stage: "complete", branch: "wt/x" });
    expect(remoteFile(f, "c.txt")).toBe("detached-c");
    git(f.work, ["show-ref", "--verify", "--quiet", "refs/heads/wt/x"], 1);
  }, TIMEOUT);

  test("keeps the local branch when it gained a commit the target did not receive", async () => {
    const f = await fixture();
    await commitIn(f.tree, { "b.txt": "session-b\n" }, "feat: session b");
    git(f.tree, ["push", "-q", "-u", "origin", "wt/x"]);
    // 게시 push 도중 세션이 커밋을 하나 더 만든 경우를 pre-push hook으로 만든다(한 번만).
    const marker = join(f.root, "late.done");
    const hook = join(git(f.work, ["rev-parse", "--path-format=absolute", "--git-common-dir"]), "hooks", "pre-push");
    await writeFile(hook, [
      "#!/bin/sh",
      `[ -f ${JSON.stringify(marker)} ] && exit 0`,
      `touch ${JSON.stringify(marker)}`,
      "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE",
      `cd ${JSON.stringify(f.tree)} && echo late > late.txt && git add late.txt && git commit -q -m 'feat: late'`,
    ].join("\n"), { mode: 0o755 });
    const { output, error } = await integrate(f.tree, { checks: [] });
    expect(error).toBeUndefined();
    expect(output?.details).toMatchObject({ ok: true, stage: "complete" });
    expect(output?.details.localBranch).toContain("has commits that are not in main");
    expect(git(f.tree, ["symbolic-ref", "--short", "HEAD"])).toBe("wt/x");
    expect(git(f.tree, ["log", "-1", "--format=%s", "wt/x"])).toBe("feat: late");
    git(f.root, ["--git-dir", f.remote, "cat-file", "-e", `${remoteRef(f)}:late.txt`], 128);
  }, TIMEOUT);

  for (const reason of ["busy", "unknown-idle", "dirty", "git-lock", "collision", "diverged", "ahead", "current"]) {
    test(`main checkout: ${reason} preserves local state and remote publication`, async () => {
      const f = await fixture();
      const restore = __saveDirsForTests();
      try {
        setAgentDir(f.root);
        const pushed = await commitIn(f.tree, { "b.txt": "published\n", "new.txt": "new" }, "session");
        if (reason === "busy" || reason === "unknown-idle") {
          const dir = join(f.root, "cuelo-busy-cwds");
          await mkdir(dir);
          await writeFile(join(dir, `30141-${process.pid}.json`), JSON.stringify({
            writtenAt: Date.now(), pid: process.pid, port: 30141, appDir: f.root,
            cwds: [reason === "busy" ? join(f.work, "sub") : f.tree], unresolved: Number(reason === "unknown-idle"),
          }), { mode: 0o600 });
        }
        if (reason === "dirty") {
          await writeFile(join(f.work, "a.txt"), "staged");
          git(f.work, ["add", "a.txt"]);
        }
        if (reason === "git-lock") await writeFile(join(f.work, ".git", "index.lock"), "held");
        if (reason === "collision") await writeFile(join(f.work, "new.txt"), "mine");
        if (reason === "current" || reason === "ahead") git(f.work, ["merge", "--ff-only", pushed]);
        if (reason === "ahead" || reason === "diverged") await commitIn(f.work, { "a.txt": "local" }, "local");
        const before = git(f.work, ["rev-parse", "HEAD"]);
        const { output, error } = await integrate(f.tree, { checks: [] });
        expect(error).toBeUndefined();
        expect(remoteRef(f)).toBe(pushed);
        expect(git(f.work, ["rev-parse", "HEAD"])).toBe(before);
        expect(output?.details).toMatchObject({ ok: true, mainCheckoutSynced: reason === "current" });
        if (reason !== "current") expect(output?.content[0].text).toStartWith("WARNING: Main checkout not synchronized.");
        if (reason === "collision") expect(await readFile(join(f.work, "new.txt"), "utf8")).toBe("mine");
        else expect(output?.details.mainCheckout).toContain(reason === "current" ? "already up to date" : reason);
        if (reason === "dirty") expect(git(f.work, ["show", ":a.txt"])).toBe("staged");
      } finally { restore(); }
    }, TIMEOUT);
  }

  test("leaves the main checkout alone when its uncommitted edit conflicts with the published commit", async () => {
    const f = await fixture();
    const before = git(f.work, ["rev-parse", "HEAD"]);
    await commitIn(f.tree, { "b.txt": "session-b\n" }, "feat: session b");
    await writeFile(join(f.work, "b.txt"), "local-b\n");
    const { output, error } = await integrate(f.tree, { checks: [] });
    expect(error).toBeUndefined();
    expect(output?.details.ok).toBe(true);
    expect(git(f.work, ["rev-parse", "HEAD"])).toBe(before);
    expect(await readFile(join(f.work, "b.txt"), "utf8")).toBe("local-b\n");
    expect(output?.details.mainCheckout).not.toContain("fast-forwarded");
    expect(output?.details.mainCheckout).toContain("dirty");
    expect(output?.details.mainCheckoutSynced).toBe(false);
    expect(output?.content[0].text).toStartWith("WARNING: Main checkout not synchronized.");
    expect(remoteRef(f)).toBe(output?.details.commitSha);
  }, TIMEOUT);

  test("follows a main checkout whose path contains a tab (read with -z, never git's quoted form)", async () => {
    const f = await fixture({}, "omp-integrate\ttab-");
    await commitIn(f.tree, { "b.txt": "session-b\n" }, "feat: session b");
    const { output, error } = await integrate(f.tree, { checks: [] });
    expect(error).toBeUndefined();
    const pushed = remoteRef(f);
    expect(git(f.work, ["rev-parse", "HEAD"])).toBe(pushed);
    expect(output?.details.mainCheckout).toBe(`fast-forwarded ${f.work} by 1 commit(s)`);
    expect(output?.details.mainCheckoutSynced).toBe(true);
  }, TIMEOUT);

  test("stops on a conflict with both intents, refuses leftover markers, then publishes the resolution", async () => {
    const f = await fixture();
    const origHead = await commitIn(f.tree, { "a.txt": "session-a\n" }, "feat: session change\n\nwhy the session needs it");
    const targetSha = await pushOther(f, { "a.txt": "target-a\n" }, "fix: target change");

    const stopped = await integrate(f.tree, { checks: ["grep -q session-a a.txt"] });
    expect(stopped.error).toBeUndefined();
    expect(stopped.output?.details).toMatchObject({
      ok: false, stage: "conflict", conflicts: [{ path: "a.txt", kind: "both-modified" }],
      replaying: { sha: origHead, subject: "feat: session change", body: "why the session needs it" },
      targetCommits: [{ sha: targetSha, subject: "fix: target change" }],
    });
    expect(stopped.output?.details.commitSha).toBeUndefined();
    expect(rebasing(f)).toBe(true);
    expect(remoteRef(f)).toBe(targetSha);

    const marked = await integrate(f.tree, { action: "continue" });
    expect(refusedText(marked, "conflict")).toContain("conflict markers remain in: a.txt");
    expect(rebasing(f)).toBe(true);

    await writeFile(join(f.tree, "a.txt"), "target-a\nsession-a\n");
    // 충돌 밖 파일도 함께 고치면 같은 단계의 해결로 들어간다.
    await writeFile(join(f.tree, "b.txt"), "base-b\ncaller-update\n");
    const done = await integrate(f.tree, { action: "continue" });
    expect(done.error).toBeUndefined();
    expect(done.output?.details).toMatchObject({ ok: true, stage: "complete", commitSha: remoteRef(f) });
    expect(remoteFile(f, "b.txt")).toBe("base-b\ncaller-update");
    expect(git(f.tree, ["status", "--porcelain"])).toBe("");
    expect(remoteFile(f, "a.txt")).toBe("target-a\nsession-a");
    expect(git(f.tree, ["log", "-1", "--format=%s%n%b"])).toBe("feat: session change\nwhy the session needs it");
    expect(isAncestor(f, targetSha, remoteRef(f))).toBe(true);
    expect(rebasing(f)).toBe(false);
  }, TIMEOUT);

  test("abort restores the session branch and pushes nothing", async () => {
    const f = await fixture();
    const origHead = await commitIn(f.tree, { "a.txt": "session-a\n" }, "feat: session");
    const targetSha = await pushOther(f, { "a.txt": "target-a\n" }, "fix: target");
    expect((await integrate(f.tree, { checks: [] })).output?.details.stage).toBe("conflict");

    const aborted = await integrate(f.tree, { action: "abort" });
    expect(aborted.output?.details).toMatchObject({ ok: true, stage: "aborted", branch: "refs/heads/wt/x", head: origHead });
    expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(origHead);
    expect(git(f.tree, ["symbolic-ref", "--short", "HEAD"])).toBe("wt/x");
    expect(git(f.tree, ["status", "--porcelain"])).toBe("");
    expect(rebasing(f)).toBe(false);
    expect(existsSync(stateFile(f))).toBe(false);
    expect(remoteRef(f)).toBe(targetSha);
    expect(refusedText(await integrate(f.tree, { action: "continue" }), "repository")).toContain("no git_integrate run is paused");
  }, TIMEOUT);

  test("a conflict resolved by deleting the file with git rm continues and publishes the deletion", async () => {
    const f = await fixture();
    await commitIn(f.tree, { "a.txt": "session-a\n", "b.txt": "session-b\n" }, "feat: session");
    await pushOther(f, { "a.txt": "target-a\n" }, "fix: target");
    expect((await integrate(f.tree, { checks: [] })).output?.details.stage).toBe("conflict");
    git(f.tree, ["rm", "-q", "--", "a.txt"]);
    const done = await integrate(f.tree, { action: "continue" });
    expect(done.error).toBeUndefined();
    expect(done.output?.details.stage).toBe("complete");
    expect(git(f.root, ["--git-dir", f.remote, "ls-tree", "--name-only", "refs/heads/main"]).split("\n")).toEqual(["b.txt"]);
  }, TIMEOUT);

  test("failing checks or checks that change tracked files stop before the push", async () => {
    const f = await fixture();
    await commitIn(f.tree, { "b.txt": "session-b\n" }, "feat: session b");
    const targetSha = await pushOther(f, { "a.txt": "target-a\n" }, "fix: target a");

    const failed = await integrate(f.tree, { checks: ["echo checking; exit 3"] });
    expect(failed.error?.message).toContain("git_integrate failed at checks");
    expect(failed.error?.message).toContain("exited 3");
    expect(failed.error?.message).toContain("checking");
    expect(remoteRef(f)).toBe(targetSha);
    // 브랜치는 대상 위로 rebase된 채 남고 진행 상태는 없다.
    expect(git(f.tree, ["rev-parse", "HEAD~1"])).toBe(targetSha);
    expect(existsSync(stateFile(f))).toBe(false);

    const dirtied = await integrate(f.tree, { checks: ["echo extra >> b.txt"] });
    expect(dirtied.output).toBeUndefined();
    expect(dirtied.error?.message).toContain("git_integrate failed at checks: tracked changes are present");
    expect(git(f.tree, ["rev-parse", "HEAD~1"])).toBe(targetSha);
    expect(await readFile(join(f.tree, "b.txt"), "utf8")).toBe("session-b\nextra\n");
    expect(remoteRef(f)).toBe(targetSha);
  }, TIMEOUT);

  test("a target that moves between the checks and the push is fetched again, rebased and checked again", async () => {
    const f = await fixture();
    await commitIn(f.tree, { "b.txt": "session-b\n" }, "feat: session b");
    const first = await pushOther(f, { "a.txt": "target-a\n" }, "fix: target a");
    const script = join(f.root, "move-target.sh");
    const runs = join(f.root, "runs.log");
    // 첫 검사 도중 다른 세션이 main에 커밋을 올린다.
    await writeFile(script, [
      "set -e",
      `echo run >> ${JSON.stringify(runs)}`,
      `if [ ! -f ${JSON.stringify(`${runs}.moved`)} ]; then`,
      `  touch ${JSON.stringify(`${runs}.moved`)}`,
      `  cd ${JSON.stringify(f.other)} && git pull -q --ff-only && echo c > c.txt && git add c.txt && git commit -q -m 'fix: concurrent' && git push -q origin main`,
      "fi",
    ].join("\n"));

    const { output, error } = await integrate(f.tree, { checks: [`bash ${script}`] });
    expect(error).toBeUndefined();
    const concurrent = git(f.other, ["rev-parse", "HEAD"]);
    expect(concurrent).not.toBe(first);
    expect(output?.details).toMatchObject({ ok: true, stage: "complete", moves: 1, commitSha: remoteRef(f) });
    expect(git(f.tree, ["rev-parse", "HEAD~1"])).toBe(concurrent);
    expect(isAncestor(f, concurrent, remoteRef(f))).toBe(true);
    expect((await readFile(runs, "utf8")).trim().split("\n")).toHaveLength(2);
  }, TIMEOUT);
});
