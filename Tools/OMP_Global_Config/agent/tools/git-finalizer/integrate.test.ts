import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runResolve, runReview, spawnExec } from "../../extensions/lib/cross-review";
import { createRoutingLedger, readCrossReviewRecords } from "../../extensions/lib/routing-ledger";
import factory, { finalizeTool } from "./index";
import { integrateTool, needsIntegrationCheck, reattachRetiredBranch } from "./integrate";

// 검증 범위: 실제 git(bare 원격 + main clone + linked worktree + 다른 세션 clone)과 실제 pwsh 잠금 보유자로 git_integrate의
// 게시·충돌·되돌림·검사·대상 이동·manifest 재생성·거절과 git_finalize와 같은 잠금을 본다. 가짜 경계: 도구 API(pi)와 교차검증 reviewer 응답.
const lockScript = fileURLToPath(new URL("./integrate-lock.ps1", import.meta.url));
const finalizerScript = fileURLToPath(new URL("./finalizer.ps1", import.meta.url));
const powerShell = process.platform === "win32" ? "powershell.exe" : "pwsh";
const TIMEOUT = 120_000;
const tempRoots: string[] = [];
const saved = { cross: process.env.OMP_CROSS_REVIEW_LEDGER, slop: process.env.OMP_SLOP_GATE_LEDGER };
let ledgers = "";

const inheritedGitEnv = new Map<string, string>();
beforeAll(async () => {
  for (const [key, value] of Object.entries(process.env)) if (/^GIT_/i.test(key) && value !== undefined) {
    inheritedGitEnv.set(key, value);
    delete process.env[key];
  }
  ledgers = await mkdtemp(join(tmpdir(), "omp-integrate-ledgers-"));
  process.env.OMP_CROSS_REVIEW_LEDGER = join(ledgers, "cross.jsonl");
  process.env.OMP_SLOP_GATE_LEDGER = join(ledgers, "slop.jsonl");
});
afterAll(async () => {
  for (const [key, value] of inheritedGitEnv) process.env[key] = value;
  for (const [key, value] of [["OMP_CROSS_REVIEW_LEDGER", saved.cross], ["OMP_SLOP_GATE_LEDGER", saved.slop]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await rm(ledgers, { recursive: true, force: true });
});
afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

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

function git(cwd: string, args: string[], expectedCode = 0): string {
  const result = Bun.spawnSync({ cmd: ["git", ...args], cwd, env: process.env, stdout: "pipe", stderr: "pipe" });
  const stderr = result.stderr.toString().trim();
  expect(result.exitCode, stderr || result.stdout.toString()).toBe(expectedCode);
  return result.stdout.toString().trim();
}

interface Fixture { root: string; remote: string; work: string; tree: string; other: string }

async function commitIn(cwd: string, files: Record<string, string>, message: string): Promise<string> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(cwd, path)), { recursive: true });
    await writeFile(join(cwd, path), text);
  }
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-q", "-m", message]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

/** bare 원격, 원격 main을 쓰는 main clone(work), 그 linked worktree(wt/x), main에 먼저 올리는 다른 세션 clone(other). */
async function fixture(base: Record<string, string> = {}, prefix = "omp-integrate-test-", parent = tmpdir()): Promise<Fixture> {
  const root = await mkdtemp(join(parent, prefix));
  tempRoots.push(root);
  const remote = join(root, "remote.git");
  const work = join(root, "work");
  const tree = join(root, "work-worktrees", "wt-x");
  const other = join(root, "other");
  git(root, ["init", "-q", "--bare", "--initial-branch=main", remote]);
  await mkdir(work);
  git(work, ["init", "-q", "--initial-branch=main"]);
  git(work, ["config", "user.name", "Integrate Test"]);
  git(work, ["config", "user.email", "integrate@example.invalid"]);
  await commitIn(work, { "a.txt": "base-a\n", "b.txt": "base-b\n", ...base }, "base");
  git(work, ["remote", "add", "origin", remote]);
  git(work, ["push", "-q", "-u", "origin", "main"]);
  git(work, ["worktree", "add", "-q", "-b", "wt/x", tree]);
  git(root, ["clone", "-q", remote, other]);
  git(other, ["config", "user.name", "Other Session"]);
  git(other, ["config", "user.email", "other@example.invalid"]);
  return { root, remote, work, tree, other };
}

async function pushOther(f: Fixture, files: Record<string, string>, message: string): Promise<string> {
  git(f.other, ["pull", "-q", "--ff-only"]);
  const sha = await commitIn(f.other, files, message);
  git(f.other, ["push", "-q", "origin", "main"]);
  return sha;
}

const remoteRef = (f: Fixture, ref = "refs/heads/main") => git(f.root, ["--git-dir", f.remote, "rev-parse", ref]);
const remoteFile = (f: Fixture, path: string) => git(f.root, ["--git-dir", f.remote, "show", `refs/heads/main:${path}`]);
const isAncestor = (f: Fixture, older: string, newer: string) => Bun.spawnSync({ cmd: ["git", "--git-dir", f.remote, "merge-base", "--is-ancestor", older, newer] }).exitCode === 0;
const rebasing = (f: Fixture) => existsSync(join(git(f.tree, ["rev-parse", "--absolute-git-dir"]), "rebase-merge"));
const stateFile = (f: Fixture) => resolve(f.tree, git(f.tree, ["rev-parse", "--git-path", "git-integrate.json"]));

const schemaNode: object = new Proxy(function node() {}, { get: () => schemaNode, apply: () => schemaNode });
interface Outcome { error?: Error; output?: { content: { text: string }[]; details: Record<string, any> } }

async function integrate(cwd: string, params: Record<string, unknown> = {}, artifactsDir?: string, confirm?: (title: string, body: string) => Promise<boolean>, branch?: readonly unknown[]): Promise<Outcome> {
  const pi = { cwd, zod: { object: () => ({}), array: () => schemaNode, string: () => schemaNode, enum: () => schemaNode },
    ...(confirm ? { hasUI: true, ui: { confirm } } : {}) };
  const tool = integrateTool(pi as never);
  try {
    const sessionManager = { ...(artifactsDir ? { getArtifactManager: () => ({ dir: artifactsDir }) } : {}), ...(confirm ? { getSessionId: () => "session-1" } : {}), ...(branch ? { getBranch: () => branch } : {}) };
    const ctx = artifactsDir || confirm || branch ? { sessionManager } : {};
    return { output: await tool.execute("fixture", params, undefined, ctx as never, new AbortController().signal) };
  } catch (error) {
    return { error: error as Error };
  }
}

function refusedText(outcome: Outcome, by: string) {
  expect(outcome.error).toBeUndefined();
  expect(outcome.output).toMatchObject({ isError: false, details: { ok: false, refused: { by } } });
  const text = outcome.output!.content[0]!.text;
  expect(text.split("\n")[0]).toBe(`[refused by ${by}] Not executed.`);
  return text;
}

async function readLockReply(stdout: ReadableStream<Uint8Array>) {
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  try {
    let line = "";
    for (;;) {
      const { value, done } = await reader.read();
      line += decoder.decode(value, { stream: !done });
      const newline = line.indexOf("\n");
      if (newline >= 0 || done) return JSON.parse(newline < 0 ? line : line.slice(0, newline));
    }
  } finally {
    reader.releaseLock();
  }
}

/** integrate-lock.ps1을 직접 띄워 잠금을 쥔다. 첫 줄(잡았는지)과 놓기 함수를 돌려준다. */
async function holdLock(repository: string, options: { wait?: number; maxHold?: number } = {}) {
  const child = Bun.spawn({
    cmd: [powerShell, "-NoProfile", "-File", lockScript, "-Repository", repository, "-Remote", "origin", "-UpstreamRef", "refs/heads/main",
      "-WaitSeconds", String(options.wait ?? 30), "-MaxHoldSeconds", String(options.maxHold ?? 100)],
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  return { reply: await readLockReply(child.stdout), child, release: async () => { child.stdin.end(); return child.exited; } };
}

// 다른 프로세스가 OS named mutex에 막혀 "아직 끝나지 않았다"는 것은 기다릴 사건이 없어 실제 시간으로만 보인다(가짜 타이머로 대신할 수 없다).
const settledWithin = async (promise: Promise<unknown>, ms: number) => Promise.race([promise.then(() => true), Bun.sleep(ms).then(() => false)]);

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

  test("rebases a clean session branch onto the moved target and fast-forwards it without force", async () => {
    const f = await fixture();
    await commitIn(f.tree, { "b.txt": "session-b\n" }, "feat: session b");
    git(f.tree, ["push", "-q", "-u", "origin", "wt/x"]);
    const targetSha = await pushOther(f, { "a.txt": "target-a\n" }, "fix: target a");
    await writeFile(join(f.tree, "notes.txt"), "untracked session notes\n");

    const { output, error } = await integrate(f.tree, { checks: ["test \"$(cat a.txt)\" = target-a", "test \"$(cat b.txt)\" = session-b"] });
    expect(error).toBeUndefined();
    const pushed = remoteRef(f);
    expect(output?.details).toMatchObject({ ok: true, stage: "complete", commitSha: pushed, upstreamRef: "refs/heads/main", branch: "wt/x", previousTarget: targetSha, moves: 0 });
    expect(output?.content[0].text).toContain(`Integrated wt/x and pushed ${pushed} to origin refs/heads/main.`);
    expect(output?.content[0].text).toContain("--branch main");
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
  }, TIMEOUT);

  test("follows a main checkout whose path contains a tab (read with -z, never git's quoted form)", async () => {
    const f = await fixture({}, "omp-integrate\ttab-");
    await commitIn(f.tree, { "b.txt": "session-b\n" }, "feat: session b");
    const { output, error } = await integrate(f.tree, { checks: [] });
    expect(error).toBeUndefined();
    const pushed = remoteRef(f);
    expect(git(f.work, ["rev-parse", "HEAD"])).toBe(pushed);
    expect(output?.details.mainCheckout).toBe(`fast-forwarded ${f.work} by 1 commit(s)`);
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

  test("a source manifest conflict is regenerated from the merged tracked content", async () => {
    const helper = [
      "const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');",
      "const [command, dir, runtime, flag, output] = process.argv.slice(2);",
      "if (command !== 'create-manifest' || flag !== '--output') process.exit(2);",
      "const files = {};",
      "const walk = (abs, rel) => { for (const entry of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {",
      "  const name = rel ? rel + '/' + entry.name : entry.name;",
      "  if (entry.name === '.git' || name === 'Tools/CUELO_Setup/files/source-integrity.json') continue;",
      "  const full = path.join(abs, entry.name);",
      "  if (entry.isDirectory()) walk(full, name); else files[name] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');",
      "} };",
      "walk(path.resolve(dir), '');",
      "fs.writeFileSync(output, JSON.stringify({ runtime: JSON.parse(fs.readFileSync(runtime, 'utf8')).version, files }) + '\\n');",
    ].join("\n");
    const manifest = "Tools/CUELO_Setup/files/source-integrity.json";
    const f = await fixture({
      "manifest.test.js": `const assert = require("node:assert/strict"); const manifest = require("./${manifest}"); assert.ok(manifest.files["x.txt"] && manifest.files["y.txt"]);`,
      "Tools/CUELO_Setup/files/source-build-helper.js": `${helper}\n`,
      "Tools/CUELO_Setup/files/runtime-integrity.json": "{\"version\":\"1.0.0\"}\n",
      [manifest]: "{\"by\":\"base\"}\n",
    });
    await commitIn(f.tree, { "x.txt": "session-x\n", [manifest]: "{\"by\":\"session\"}\n" }, "feat: session x");
    await pushOther(f, { "y.txt": "target-y\n", [manifest]: "{\"by\":\"target\"}\n" }, "fix: target y");
    await writeFile(join(f.tree, "scratch.txt"), "untracked\n");

    const { output, error } = await integrate(f.tree, { checks: ["node --test manifest.test.js"] });
    expect(error).toBeUndefined();
    expect(output?.details).toMatchObject({ ok: true, stage: "complete" });
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    const published = JSON.parse(remoteFile(f, manifest));
    expect(published.runtime).toBe("1.0.0");
    expect(published.files).toMatchObject({ "x.txt": sha("session-x\n"), "y.txt": sha("target-y\n"), "a.txt": sha("base-a\n") });
    expect(published.files["scratch.txt"]).toBeUndefined();
    expect(published.files[manifest]).toBeUndefined();
    expect(git(f.tree, ["status", "--porcelain"])).toBe("?? scratch.txt");
  }, TIMEOUT);

  test("committed range rejects a later declared check failure before publishing", async () => {
    const f = await fixture();
    const wipe = "import { rmSync } from 'node:fs';\nexport const wipe = (path: string) => rmSync(path, { recursive: true });\n";
    await writeFile(join(f.tree, "wipe.ts"), wipe);
    const ledger = process.env.OMP_CROSS_REVIEW_LEDGER!;
    const deps = {
      cwd: f.tree, exec: spawnExec(), sessionId: "committed-range-test", snapshotRoot: join(ledgers, "snapshots"),
      readAll: () => readCrossReviewRecords(ledger), append: createRoutingLedger(ledger).append,
      complete: async () => ({ model: "openai-codex/gpt-6-astra", text: '{"findings":[]}' }),
    };
    const command = "bun build --target=node wipe.ts";
    const startedAt = Date.now() + 60_000;
    const success = { tool: "bash" as const, command, exitCode: 0, isError: false, output: "", startedAt, endedAt: startedAt + 1, dirs: [realpathSync(f.tree)] };
    const review = await runReview({ files: ["wipe.ts"], acceptance: "keep the reviewed source", authors: ["anthropic/claude-opus-5-5"], checks: [command], sessionRuns: [success] }, deps, new AbortController().signal);
    expect(await runResolve({ reviewId: review.reviewId, resolutions: [] }, deps)).toMatchObject({ pass: true });
    await commitIn(f.tree, { "wipe.ts": wipe }, "feat: reviewed wipe");
    const target = await pushOther(f, { "a.txt": "changed upstream\n" }, "advance target");
    const failedAt = startedAt + 10;
    const branch = [
      { type: "message", timestamp: new Date(failedAt).toISOString(), message: { role: "assistant", content: [{ type: "toolCall", id: "failed", name: "bash", arguments: { command } }] } },
      { type: "custom", customType: "cross-review-run-dirs", data: { toolCallId: "failed", dirs: success.dirs } },
      { type: "message", message: { role: "toolResult", toolCallId: "failed", timestamp: failedAt + 1, details: { exitCode: 1 }, isError: true } },
    ];
    const refused = await integrate(f.tree, { checks: [command] }, undefined, undefined, branch);
    expect(refused.output?.details).toMatchObject({ ok: false, stage: "cross-review" });
    expect(refused.output?.content[0]?.text).toContain(`Rerun \`${command}\``);
    expect(remoteRef(f)).toBe(target);
    const rerun = { ...success, startedAt: failedAt + 2, endedAt: failedAt + 3 };
    expect(await runResolve({ reviewId: review.reviewId, resolutions: [], sessionRuns: [rerun] }, deps)).toMatchObject({ pass: true });
    const published = await integrate(f.tree, { checks: [command] }, undefined, undefined, branch);
    expect(published.output?.details).toMatchObject({ ok: true, stage: "complete" });
    expect(remoteFile(f, "wipe.ts")).toBe(wipe.trim());
  }, TIMEOUT);

  test("committed range rejects a later failed resolve of the same blob with no failed check", async () => {
    const f = await fixture();
    const source = (retries: number) => `import { rmSync } from 'node:fs';\nexport const wipe = (path: string) => rmSync(path, { recursive: true, maxRetries: ${retries} });\n`;
    const file = "wipe.ts";
    await writeFile(join(f.tree, file), source(1));
    const second = join(f.tree, "b.ts");
    const before = "export const b = 1;\n";
    await writeFile(second, before);
    const ledger = process.env.OMP_CROSS_REVIEW_LEDGER!;
    const deps = {
      cwd: f.tree, exec: spawnExec(), sessionId: "committed-range-resolve-411", snapshotRoot: join(ledgers, "snapshots"),
      readAll: () => readCrossReviewRecords(ledger), append: createRoutingLedger(ledger).append,
      complete: async () => ({ model: "openai-codex/gpt-6-astra", text: '{"findings":[]}' }),
    };
    const command = `test -s ${file}`;
    const { reviewId } = await runReview({ files: [file, "b.ts"], acceptance: "Keep the reviewed source", authors: ["anthropic/claude-opus-5-5"], checks: [command] }, deps, new AbortController().signal);
    await commitIn(f.tree, { [file]: source(2) }, "feat: current wipe");
    const check = Bun.spawnSync(["bash", "-c", command], { cwd: f.tree, env: process.env });
    expect(check.exitCode).toBe(0);
    const startedAt = Date.now() + 1_000;
    const pass = await runResolve({
      reviewId, resolutions: [], unreviewedAcknowledgements: [{ path: file, evidence: command }],
      sessionRuns: [{ tool: "bash", command, exitCode: 0, isError: false, output: "", startedAt, endedAt: startedAt + 1, dirs: [realpathSync(f.tree)] }],
    }, deps);
    expect(pass.pass).toBe(true);
    expect((await runResolve({ reviewId, resolutions: [] }, deps)).pass).toBe(true);
    await writeFile(second, "export const b = 2;\n");
    const fail = await runResolve({ reviewId, resolutions: [] }, deps);
    expect(fail).toMatchObject({ pass: false, unreviewedBlocking: ["b.ts"] });
    expect(fail.files.find(row => row.path === file)).toEqual(pass.files.find(row => row.path === file));
    await writeFile(second, before);
    const target = remoteRef(f);
    const refused = await integrate(f.tree, { checks: [command] });
    expect(refused.output?.details).toMatchObject({ ok: false, stage: "cross-review" });
    expect(refused.output?.content[0]?.text).toContain("Committed review required");
    expect(remoteRef(f)).toBe(target);
  }, TIMEOUT);

  test("a resolved code conflict must pass the git_finalize review gate before the rebase continues", async () => {
    // 푼 내용이 주석만 다르면 게이트가 검토를 요구하지 않으므로 세 판의 코드 자체를 다르게 둔다.
    const wipe = (retries: number) => `import { rmSync } from "node:fs";\nexport const wipe = (path: string) => rmSync(path, { recursive: true, maxRetries: ${retries} });\n`;
    const f = await fixture({ "wipe.ts": "export const wipe = (_path: string) => undefined;\n" });
    await commitIn(f.tree, { "wipe.ts": wipe(1) }, "feat: session wipe");
    const targetSha = await pushOther(f, { "wipe.ts": wipe(2) }, "fix: target wipe");
    expect((await integrate(f.tree, { checks: ["bun build --target=node wipe.ts"] })).output?.details.stage).toBe("conflict");
    await writeFile(join(f.tree, "wipe.ts"), wipe(3));
    // 세션(편집기)이 먼저 stage해 충돌 목록과 작업 트리 변경에서 사라져도 게이트를 지나지 못한다.
    git(f.tree, ["add", "wipe.ts"]);
    const index = git(f.tree, ["ls-files", "--stage"]);
    const head = git(f.tree, ["rev-parse", "HEAD"]);

    const refused = await integrate(f.tree, { action: "continue" });
    expect(refusedText(refused, "cross-review")).toContain("git_integrate failed at cross-review");
    expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(head);
    expect(git(f.tree, ["ls-files", "--stage"])).toBe(index);
    expect(rebasing(f)).toBe(true);
    expect(remoteRef(f)).toBe(targetSha);

    const ledger = process.env.OMP_CROSS_REVIEW_LEDGER!;
    const store = createRoutingLedger(ledger);
    const deps = {
      cwd: f.tree, sessionId: "integrate-test", mainModel: "anthropic/claude-opus-5-5", exec: spawnExec(),
      readAll: () => readCrossReviewRecords(ledger), append: (record: Parameters<typeof store.append>[0]) => store.append(record),
      snapshotRoot: join(ledgers, "snapshots"),
      complete: async () => ({ model: "openai-codex/gpt-6-astra", text: "{\"findings\":[]}" }),
    };
    const startedAt = Date.UTC(2100, 0);
    const review = await runReview({ files: ["wipe.ts"], acceptance: "keeps both wipes", authors: ["main"], checks: ["./check"], sessionRuns: [{ tool: "bash", command: "./check", exitCode: 0, isError: false, output: "", startedAt, endedAt: startedAt + 1, dirs: [realpathSync(f.tree)] }] }, deps, new AbortController().signal);
    expect((await runResolve({ reviewId: review.reviewId, resolutions: [] }, deps)).pass).toBe(true);

    if (process.platform !== "win32") {
      const path = process.env.PATH;
      await writeFile(join(f.root, "git"), `#!/bin/sh\nif [ "$*" = 'rev-parse -q --verify :wipe.ts' ]; then echo 'fixture: index read failed' >&2; exit 128; fi\nexec "${Bun.which("git")}" "$@"\n`, { mode: 0o755 });
      process.env.PATH = `${f.root}:${path}`;
      try {
        const unreadable = await integrate(f.tree, { action: "continue" });
        expect(unreadable.output).toBeUndefined();
        expect(unreadable.error?.message).toContain("fixture: index read failed");
        expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(head);
        expect(git(f.tree, ["ls-files", "--stage"])).toBe(index);
        expect(rebasing(f)).toBe(true);
        expect(remoteRef(f)).toBe(targetSha);
      } finally { process.env.PATH = path; }
    }

    const passed = await integrate(f.tree, { action: "continue" });
    expect(passed.error).toBeUndefined();
    expect(passed.output?.details.stage).toBe("complete");
    expect(remoteFile(f, "wipe.ts")).toBe(wipe(3).trim());
  }, TIMEOUT);

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an unreadable paused rebase identity is an I/O error", async () => {
    const f = await fixture();
    await commitIn(f.tree, { "a.txt": "session\n" }, "session change");
    const tip = await pushOther(f, { "a.txt": "target\n" }, "target change");
    expect((await integrate(f.tree, { checks: [] })).output?.details.stage).toBe("conflict");
    const headName = join(git(f.tree, ["rev-parse", "--absolute-git-dir"]), "rebase-merge", "head-name");
    await chmod(headName, 0);
    try {
      const failed = await integrate(f.tree, { action: "continue" });
      expect(failed.output).toBeUndefined();
      expect(failed.error?.message).toMatch(/EACCES.*head-name/);
      expect(rebasing(f)).toBe(true);
      expect(remoteRef(f)).toBe(tip);
    } finally { await chmod(headName, 0o644); }
  }, TIMEOUT);

  test("explicit abort recovers a paused rebase even if its state file is truncated", async () => {
    const f = await fixture();
    const head = await commitIn(f.tree, { "a.txt": "session\n" }, "session change");
    const tip = await pushOther(f, { "a.txt": "target\n" }, "target change");
    expect((await integrate(f.tree, { checks: [] })).output?.details.stage).toBe("conflict");
    await writeFile(stateFile(f), "{");
    const result = await integrate(f.tree, { action: "abort" });
    expect(result.error).toBeUndefined();
    expect(result.output?.details).toMatchObject({ ok: true, stage: "aborted", head });
    expect(result.output?.content[0].text).toContain(`Current HEAD: ${head}; original HEAD unknown`);
    expect(result.output?.content[0].text).toContain("verification was skipped");
    expect(rebasing(f)).toBe(false);
    expect(existsSync(stateFile(f))).toBe(false);
    expect(remoteRef(f)).toBe(tip);
  }, TIMEOUT);

  test("abort rejects a well-formed unsupported state without touching the paused rebase", async () => {
    const f = await fixture();
    await commitIn(f.tree, { "a.txt": "session\n" }, "session change");
    const tip = await pushOther(f, { "a.txt": "target\n" }, "target change");
    expect((await integrate(f.tree, { checks: [] })).output?.details.stage).toBe("conflict");
    const index = git(f.tree, ["ls-files", "--stage"]);
    const path = stateFile(f);
    const unsupported = JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), version: 2 });
    await writeFile(path, unsupported);
    const result = await integrate(f.tree, { action: "abort" });
    expect(result.output).toBeUndefined();
    expect(result.error?.message).toContain("unsupported paused state");
    expect(rebasing(f)).toBe(true);
    expect(await readFile(path, "utf8")).toBe(unsupported);
    expect(git(f.tree, ["ls-files", "--stage"])).toBe(index);
    expect(remoteRef(f)).toBe(tip);
  }, TIMEOUT);

  test("a resolved visible artifact with an added middle dot remains blocked", async () => {
    const f = await fixture({ "report.html": "<p>base</p>\n" });
    await commitIn(f.tree, { "report.html": "<p>session</p>\n" }, "session artifact");
    const tip = await pushOther(f, { "report.html": "<p>target</p>\n" }, "target artifact");
    expect((await integrate(f.tree, { checks: [] })).output?.details.stage).toBe("conflict");
    await writeFile(join(f.tree, "report.html"), "<p>저장·보관</p>\n");
    git(f.tree, ["add", "report.html"]);
    const index = git(f.tree, ["ls-files", "--stage"]);
    const head = git(f.tree, ["rev-parse", "HEAD"]);
    const result = await integrate(f.tree, { action: "continue" });
    expect(refusedText(result, "slop-gate")).toContain("report.html");
    expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(head);
    expect(git(f.tree, ["ls-files", "--stage"])).toBe(index);
    expect(remoteRef(f)).toBe(tip);
    expect(rebasing(f)).toBe(true);
  }, TIMEOUT);

  test("continue refuses staged markers of the repository's marker size, also with the apply rebase backend configured", async () => {
    const f = await fixture({ ".gitattributes": "a.txt conflict-marker-size=10\n" });
    git(f.work, ["config", "rebase.backend", "apply"]);
    await commitIn(f.tree, { "a.txt": "session-a\n" }, "feat: session");
    await pushOther(f, { "a.txt": "target-a\n" }, "fix: target");
    expect((await integrate(f.tree, { checks: [] })).output?.details.stage).toBe("conflict");
    expect(await readFile(join(f.tree, "a.txt"), "utf8")).toContain("<<<<<<<<<< ");
    git(f.tree, ["add", "a.txt"]);
    expect(refusedText(await integrate(f.tree, { action: "continue" }), "conflict")).toContain("conflict markers remain in: a.txt");
    await writeFile(join(f.tree, "a.txt"), "target-a\nsession-a\n");
    const done = await integrate(f.tree, { action: "continue" });
    expect(done.error).toBeUndefined();
    expect(done.output?.details.stage).toBe("complete");
    expect(remoteFile(f, "a.txt")).toBe("target-a\nsession-a");
  }, TIMEOUT);

  test("the session branch's remote copy follows only its own upstream and only when HEAD is the rebased tip", async () => {
    const f = await fixture();
    const base = git(f.tree, ["rev-parse", "HEAD"]);
    await commitIn(f.tree, { "b.txt": "session-b\n" }, "feat: session b");
    git(f.tree, ["push", "-q", "-u", "origin", "wt/x"]);
    const published = remoteRef(f, "refs/heads/wt/x");
    await pushOther(f, { "a.txt": "target-a\n" }, "fix: target a");
    // 실패한 검사가 HEAD를 옮겼으면 원격 사본을 그 HEAD로 바꾸지 않는다.
    const script = join(f.root, "detach.sh");
    await writeFile(script, `git checkout -q --detach ${base}\nexit 1\n`);
    const failed = await integrate(f.tree, { checks: [`bash ${script}`] });
    expect(failed.error?.message).toContain("git_integrate failed at checks");
    expect(failed.error?.message).toContain("the remote copy was left unchanged");
    expect(remoteRef(f, "refs/heads/wt/x")).toBe(published);
    git(f.tree, ["checkout", "-q", "wt/x"]);
    // 다른(공용) 브랜치를 따라가는 세션 브랜치는 그 브랜치를 움직이지 않는다.
    git(f.other, ["push", "-q", "origin", `${base}:refs/heads/develop`]);
    git(f.tree, ["config", "branch.wt/x.merge", "refs/heads/develop"]);
    const done = await integrate(f.tree, { checks: [] });
    expect(done.output?.details).toMatchObject({ ok: true, stage: "complete" });
    expect(done.output?.details.branchSync).toContain("not its own refs/heads/wt/x");
    expect(remoteRef(f, "refs/heads/develop")).toBe(base);
  }, TIMEOUT);

  test("keeps wt/nightly-* (updated only) and a session copy that holds commits from elsewhere", async () => {
    const f = await fixture();
    // 야간 브랜치는 아침 보고가 읽으므로 지우지 않고 rebase된 tip으로 맞춘다. 날짜 뒤에 접미사가 붙어도 같다.
    git(f.tree, ["checkout", "-q", "-b", "wt/nightly-20261106-extra"]);
    await commitIn(f.tree, { "b.txt": "nightly-b\n" }, "feat: nightly b");
    git(f.tree, ["push", "-q", "-u", "origin", "wt/nightly-20261106-extra"]);
    await pushOther(f, { "a.txt": "target-a\n" }, "fix: target a");
    const nightly = await integrate(f.tree, { checks: [] });
    expect(nightly.output?.details).toMatchObject({ ok: true, stage: "complete" });
    expect(remoteRef(f, "refs/heads/wt/nightly-20261106-extra")).toBe(remoteRef(f));
    // 야간 브랜치는 로컬도 그대로다.
    expect(nightly.output?.details.localBranch).toContain("wt/nightly-* stays");
    expect(git(f.tree, ["symbolic-ref", "--short", "HEAD"])).toBe("wt/nightly-20261106-extra");
    // 다른 곳에서 세션 원격 사본에 커밋을 올렸으면 그 사본을 지우지 않는다.
    git(f.tree, ["checkout", "-q", "wt/x"]);
    git(f.tree, ["reset", "-q", "--hard", remoteRef(f)]);
    await commitIn(f.tree, { "c.txt": "session-c\n" }, "feat: session c");
    git(f.tree, ["push", "-q", "-u", "origin", "wt/x"]);
    git(f.other, ["fetch", "-q", "origin", "wt/x"]);
    git(f.other, ["checkout", "-q", "-b", "foreign", "FETCH_HEAD"]);
    const foreign = await commitIn(f.other, { "d.txt": "foreign-d\n" }, "feat: foreign d");
    git(f.other, ["push", "-q", "origin", "foreign:wt/x"]);
    git(f.other, ["checkout", "-q", "main"]);
    const kept = await integrate(f.tree, { checks: [] });
    expect(kept.output?.details).toMatchObject({ ok: true, stage: "complete" });
    expect(kept.output?.details.branchSync).toContain("has commits this worktree did not start from");
    expect(remoteRef(f, "refs/heads/wt/x")).toBe(foreign);
    // 원격 사본을 남긴 경우 로컬 브랜치도 남긴다.
    expect(kept.output?.details.localBranch).toBe("the local branch was kept because its remote copy was kept");
    expect(git(f.tree, ["symbolic-ref", "--short", "HEAD"])).toBe("wt/x");
  }, TIMEOUT);

  test("keeps the local branch attached when the re-attach record cannot be written", async () => {
    const f = await fixture();
    await commitIn(f.tree, { "b.txt": "session-b\n" }, "feat: session b");
    await mkdir(git(f.tree, ["rev-parse", "--path-format=absolute", "--git-path", "git-integrate-retired.json"]), { recursive: true });
    const { output, error } = await integrate(f.tree, { checks: [] });
    expect(error).toBeUndefined();
    expect(output?.details.localBranch).toContain("the local branch was kept: could not write");
    expect(git(f.tree, ["symbolic-ref", "--short", "HEAD"])).toBe("wt/x");
    expect(git(f.tree, ["rev-parse", "wt/x"])).toBe(remoteRef(f));
  }, TIMEOUT);

  test("abort after a conflict in a re-rebase returns to the head from before start", async () => {
    const f = await fixture();
    const origHead = await commitIn(f.tree, { "a.txt": "session-a\n" }, "feat: session a");
    await pushOther(f, { "b.txt": "target-b\n" }, "fix: target b");
    const script = join(f.root, "conflicting-move.sh");
    const marker = JSON.stringify(`${script}.done`);
    // 첫 rebase는 깨끗하고, 첫 검사 도중 다른 세션이 같은 줄을 고쳐 두 번째 rebase가 충돌한다.
    await writeFile(script, [
      `if [ ! -f ${marker} ]; then`,
      `  touch ${marker}`,
      `  cd ${JSON.stringify(f.other)} && git pull -q --ff-only && echo target-a > a.txt && git commit -q -am 'fix: target a' && git push -q origin main`,
      "fi",
    ].join("\n"));
    const stopped = await integrate(f.tree, { checks: [`bash ${script}`] });
    expect(stopped.output?.details).toMatchObject({ ok: false, stage: "conflict" });
    expect(git(f.tree, ["rev-parse", "ORIG_HEAD"])).not.toBe(origHead);
    const aborted = await integrate(f.tree, { action: "abort" });
    expect(aborted.error).toBeUndefined();
    expect(aborted.output?.details).toMatchObject({ stage: "aborted", head: origHead });
    expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(origHead);
    expect(git(f.tree, ["status", "--porcelain"])).toBe("");
    expect(existsSync(stateFile(f))).toBe(false);
  }, TIMEOUT);

  test("refuses the main checkout, detached HEAD, the target branch, tracked changes, missing checks and guarded check commands", async () => {
    const f = await fixture();
    expect(refusedText(await integrate(f.work, { checks: [] }), "repository")).toContain("main checkout");
    expect(refusedText(await integrate(f.tree, {}), "finalize-checks")).toContain("checks is required");
    expect(refusedText(await integrate(f.tree, { checks: ["git push origin main"] }), "command-guard")).toContain("refused by the command guard");
    await writeFile(join(f.tree, "a.txt"), "dirty\n");
    expect(refusedText(await integrate(f.tree, { checks: [] }), "index-preflight")).toContain("tracked changes are present");
    git(f.tree, ["checkout", "-q", "--", "a.txt"]);
    expect(refusedText(await integrate(f.tree, { checks: [], target: "wt/x" }), "repository")).toContain("is on the target branch wt/x");
    git(f.tree, ["checkout", "-q", "--detach"]);
    expect(refusedText(await integrate(f.tree, { checks: [] }), "repository")).toContain("HEAD is detached");
    expect(remoteRef(f)).toBe(git(f.work, ["rev-parse", "HEAD"]));
  }, TIMEOUT);

  describe("Linux-unbuildable code with vm_build evidence", () => {
    const savedLedger = process.env.CUELO_VM_BUILD_LEDGER;
    afterAll(() => {
      if (savedLedger === undefined) delete process.env.CUELO_VM_BUILD_LEDGER; else process.env.CUELO_VM_BUILD_LEDGER = savedLedger;
    });
    async function vbFixture() {
      const f = await fixture({ "App/Main.vb": "Module Main\nEnd Module\n" });
      const session = await commitIn(f.tree, { "App/Main.vb": "Module Main\n  Sub Run()\n  End Sub\nEnd Module\n" }, "feat: vb change");
      process.env.CUELO_VM_BUILD_LEDGER = join(f.root, "builds.jsonl");
      return { f, session };
    }
    async function record(f: Fixture, commit: string, commonDir = realpathSync(join(f.work, ".git"))) {
      const row = { version: 1, at: "2026-11-30T00:00:00.000Z", commonDir, repo: f.tree, host: "vm", vmPath: "D:\\r",
        commit, tree: git(f.tree, ["rev-parse", `${commit}^{tree}`]), project: "App/App.vbproj", action: "build", engine: "msbuild", exitCode: 0 };
      await writeFile(process.env.CUELO_VM_BUILD_LEDGER!, `${JSON.stringify(row)}\n`, { flag: "a" });
    }

    test("without a check or a matching record it refuses and names the vm_build to run", async () => {
      const { f, session } = await vbFixture();
      const text = refusedText(await integrate(f.tree, { checks: [] }), "finalize-checks");
      expect(text).toContain(`a passing vm_build of the integrated tree ${git(f.tree, ["rev-parse", `${session}^{tree}`])}`);
      expect(text).toContain(`vm_build with revision ${session} and project`);
      expect(text).toContain("(the current commit of wt/x; the rebase onto main changed nothing)");
      expect(remoteRef(f)).toBe(git(f.work, ["rev-parse", "HEAD"]));
    }, TIMEOUT);

    test("with only a source-check script, a same-tree record from another repository and a declined waiver both refuse; this repository's record publishes", async () => {
      const { f, session } = await vbFixture();
      const script = join(f.root, "source-check.py");
      await writeFile(script, "print('source ok')\n");
      const checks = [`python3 ${script}`];
      const other = join(f.root, "other-repo");
      await mkdir(other);
      git(other, ["init", "-q"]);
      await record(f, session, realpathSync(join(other, ".git")));
      const text = refusedText(await integrate(f.tree, { checks }), "finalize-checks");
      expect(text).toContain(`vm_build with revision ${session}`);
      const declined = await integrate(f.tree, { checks, finalizeChecksWaiver: "VM build verified by hand" }, undefined, async () => false);
      expect(refusedText(declined, "finalize-checks")).toContain("integration-check waiver was not confirmed");
      expect(remoteRef(f)).toBe(git(f.work, ["rev-parse", "HEAD"]));
      await record(f, session);
      const { output, error } = await integrate(f.tree, { checks });
      expect(error).toBeUndefined();
      expect(output?.details).toMatchObject({ ok: true, stage: "complete", commitSha: session, vmBuild: { commit: session }, checks: [{ command: checks[0] }] });
      expect(remoteRef(f)).toBe(session);
    }, TIMEOUT);

    test("a passing vm_build of the identical tree discharges the integration check and publishes", async () => {
      const { f, session } = await vbFixture();
      await record(f, session);
      const { output, error } = await integrate(f.tree, { checks: [] });
      expect(error).toBeUndefined();
      expect(output?.details).toMatchObject({ ok: true, stage: "complete", commitSha: session, vmBuild: { commit: session, project: "App/App.vbproj" } });
      expect(output?.content[0].text).toContain("Integration check: vm_build passed for the identical tree");
      expect(remoteRef(f)).toBe(session);
    }, TIMEOUT);

    test("when the rebase changes the tree it refuses with the rebased revision to build, and that build is accepted on retry", async () => {
      const { f, session } = await vbFixture();
      await record(f, session);
      await pushOther(f, { "a.txt": "target-a\n" }, "fix: target a");
      const text = refusedText(await integrate(f.tree, { checks: [] }), "finalize-checks");
      expect(text).toContain(`The recorded vm_build passed for wt/x at ${session}, but rebasing onto main`);
      const rebased = /vm_build with revision ([0-9a-f]{40})/.exec(text)?.[1];
      expect(rebased).toBeDefined();
      expect(git(f.tree, ["rev-parse", `refs/cuelo/integrate-failed/wt/x/${rebased}`])).toBe(rebased!);
      expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(session);
      await record(f, rebased!);
      const { output, error } = await integrate(f.tree, { checks: [] });
      expect(error).toBeUndefined();
      expect(output?.details).toMatchObject({ ok: true, stage: "complete", vmBuild: { commit: rebased } });
      expect(git(f.root, ["--git-dir", f.remote, "rev-parse", `${remoteRef(f)}^{tree}`])).toBe(git(f.tree, ["rev-parse", `${rebased}^{tree}`]));
    }, TIMEOUT);

    test("finalizeChecksWaiver asks the user; no UI or a declined prompt refuses, a confirmed one publishes", async () => {
      const { f } = await vbFixture();
      // A changed path that starts with a space must reach the prompt intact, with its blob rather than "deleted".
      const session = await commitIn(f.tree, { " lead.vb": "Module Lead\nEnd Module\n" }, "feat: leading-space file");
      const leadBlob = git(f.tree, ["rev-parse", `${session}: lead.vb`]);
      expect(refusedText(await integrate(f.tree, { checks: [], finalizeChecksWaiver: "VM build verified by hand" }), "finalize-checks"))
        .toContain("integration-check waiver was not confirmed");
      const prompts: string[] = [];
      const declined = await integrate(f.tree, { checks: [], finalizeChecksWaiver: "VM build verified by hand" }, undefined, async (_title, body) => { prompts.push(body); return false; });
      expect(refusedText(declined, "finalize-checks")).toContain("integration-check waiver was not confirmed");
      expect(prompts[0]).toContain('"gate": "finalize-checks"');
      expect(prompts[0]).toContain('"path": "App/Main.vb"');
      expect(prompts[0]).toContain(`"path": " lead.vb",\n      "fingerprint": "100644 blob ${leadBlob}"`);
      expect(remoteRef(f)).toBe(git(f.work, ["rev-parse", "HEAD"]));
      const confirmed = await integrate(f.tree, { checks: [], finalizeChecksWaiver: "VM build verified by hand" }, undefined, async () => true);
      expect(confirmed.error).toBeUndefined();
      expect(confirmed.output?.details).toMatchObject({ ok: true, stage: "complete", commitSha: session, integrationWaiver: "VM build verified by hand" });
    }, TIMEOUT);
  });
});

describe("integrate lock", () => {
  test("reads split UTF-8 JSON through the first newline", async () => {
    const bytes = new TextEncoder().encode('{"locked":false,"error":"잠금"}\r\n');
    const split = new ReadableStream<Uint8Array>({
      start(controller) { for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); controller.close(); },
    });
    expect(await readLockReply(split)).toEqual({ locked: false, error: "잠금" });
  });

  test("an expired lock wait reports busy without touching the checkout or remote", async () => {
    const f = await fixture();
    const head = git(f.tree, ["rev-parse", "HEAD"]);
    const index = git(f.tree, ["ls-files", "--stage"]);
    const held = await holdLock(f.tree);
    try {
      expect(held.reply.locked).toBe(true);
      const blocked = await holdLock(f.work, { wait: 1 });
      expect(blocked.reply).toMatchObject({ locked: false, busy: true });
      expect(blocked.reply.error).toContain("waiting for the repository finalizer lock");
      expect(await blocked.release()).toBe(2);
      expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(head);
      expect(git(f.tree, ["ls-files", "--stage"])).toBe(index);
      expect(remoteRef(f)).toBe(head);
    } finally { await held.release(); }
  }, TIMEOUT);

  test.skipIf(process.platform === "win32")("finalizer and integrate lock wait expiry is a tool error", async () => {
    const f = await fixture();
    const head = git(f.tree, ["rev-parse", "HEAD"]);
    const index = git(f.tree, ["ls-files", "--stage"]);
    const held = await holdLock(f.tree);
    const path = process.env.PATH;
    try {
      expect(held.reply.locked).toBe(true);
      // Same lock/expiry paths as production, with only the fixture deadlines shortened.
      const script = join(f.root, "finalizer.ps1");
      await writeFile(script, (await readFile(finalizerScript, "utf8")).replace("FromSeconds(120)", "FromSeconds(1)"));
      await writeFile(join(f.work, "a.txt"), "candidate\n");
      const request = join(f.root, "request.json");
      await writeFile(request, JSON.stringify({ cwd: f.work, files: ["a.txt"], message: "must not publish" }));
      const child = Bun.spawn([powerShell, "-NoProfile", "-File", script, "-Request", request], { cwd: f.work, stdout: "pipe" });
      const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      const finalizer = JSON.parse(text.trim().split("\n").at(-1)!);

      await writeFile(join(f.root, powerShell), `#!/usr/bin/env bash\nargs=("$@")\nfor (( i=0; i<\${#args[@]}; i++ )); do\n  if [[ "\${args[i]}" == -WaitSeconds ]]; then args[i+1]=1; fi\ndone\nexec "${Bun.which(powerShell)}" "\${args[@]}"\n`, { mode: 0o755 });
      process.env.PATH = `${f.root}:${path}`;
      const integrated = await integrate(f.tree, { checks: [] });
      expect(code).toBe(1);
      expect(finalizer).toMatchObject({ ok: false, stage: "lock", error: expect.stringContaining("Timed out waiting") });
      expect(finalizer.refusedBy).toBeUndefined();
      expect(integrated.output).toBeUndefined();
      expect(integrated.error?.message).toMatch(/git_integrate failed at lock:.*Timed out/);
      expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(head);
      expect(git(f.tree, ["ls-files", "--stage"])).toBe(index);
      expect(remoteRef(f)).toBe(head);
    } finally { process.env.PATH = path; await held.release(); }
  }, TIMEOUT);

  test("is the git_finalize mutex: a held lock makes finalizer.ps1 and git_integrate wait until it is released", async () => {
    const f = await fixture();
    await commitIn(f.tree, { "b.txt": "session-b\n" }, "feat: session b");
    // worktree에서 잡은 잠금과 main checkout의 finalizer.ps1이 같은 이름을 쓴다(공용 git dir + remote + ref).
    const held = await holdLock(f.tree);
    expect(held.reply.locked).toBe(true);
    await writeFile(join(f.work, "f.txt"), "finalized\n");
    const request = join(f.root, "request.json");
    await writeFile(request, JSON.stringify({ cwd: f.work, files: ["f.txt"], message: "docs: finalized" }));
    const finalizer = Bun.spawn({ cmd: [powerShell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", finalizerScript, "-Request", request], cwd: f.work, stdout: "pipe", stderr: "pipe" });
    expect(await settledWithin(finalizer.exited, 4000)).toBe(false);
    expect(await held.release()).toBe(0);
    expect(await finalizer.exited).toBe(0);
    const finalized = remoteRef(f);

    const again = await holdLock(f.work);
    expect(again.reply.locked).toBe(true);
    const integrating = integrate(f.tree, { checks: [] });
    expect(await settledWithin(integrating, 4000)).toBe(false);
    await again.release();
    const { output, error } = await integrating;
    expect(error).toBeUndefined();
    expect(output?.details).toMatchObject({ ok: true, stage: "complete" });
    expect(isAncestor(f, finalized, remoteRef(f))).toBe(true);
  }, TIMEOUT);

  test("releases when its parent dies or the hold limit passes", async () => {
    const f = await fixture();
    // 부모(도구 프로세스 역할)가 SIGKILL로 죽으면 보유자의 표준 입력이 닫혀 잠금이 풀린다.
    const parent = join(f.root, "parent.mjs");
    await writeFile(parent, [
      "import { spawn } from 'node:child_process';",
      `spawn(${JSON.stringify(powerShell)}, ['-NoProfile', '-File', ${JSON.stringify(lockScript)}, '-Repository', ${JSON.stringify(f.tree)}, '-Remote', 'origin', '-UpstreamRef', 'refs/heads/main', '-MaxHoldSeconds', '100'], { stdio: ['pipe', 'inherit', 'inherit'] });`,
      "setInterval(() => {}, 1000);",
    ].join("\n"));
    const host = Bun.spawn({ cmd: ["bun", parent], stdout: "pipe", stderr: "pipe" });
    expect((await readLockReply(host.stdout)).locked).toBe(true);
    host.kill("SIGKILL");
    await host.exited;
    const started = performance.now();
    const next = await holdLock(f.tree, { wait: 20 });
    expect(next.reply.locked).toBe(true);
    expect(performance.now() - started).toBeLessThan(15_000);
    await next.release();

    // 입력이 닫히지 않아도 상한이 지나면 놓고 종료 코드 3으로 끝난다.
    const stuck = await holdLock(f.tree, { maxHold: 2 });
    expect(stuck.reply.locked).toBe(true);
    expect(await stuck.child.exited).toBe(3);
    const after = await holdLock(f.tree, { wait: 5 });
    expect(after.reply.locked).toBe(true);
    await after.release();
  }, TIMEOUT);
});
