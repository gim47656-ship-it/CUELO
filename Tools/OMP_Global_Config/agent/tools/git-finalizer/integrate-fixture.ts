// Shared fixtures for the integrate*.test.ts files (split so no single file dominates the parallel test run).
import { afterAll, afterEach, beforeAll, expect } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { __saveDirsForTests, setAgentDir } from "@oh-my-pi/pi-utils";
import { integrateTool } from "./integrate";

// 검증 범위: 실제 git(bare 원격 + main clone + linked worktree + 다른 세션 clone)과 실제 pwsh 잠금 보유자로 git_integrate의
// 게시·충돌·되돌림·검사·대상 이동·manifest 재생성·거절과 git_finalize와 같은 잠금을 본다. 가짜 경계: 도구 API(pi)와 교차검증 reviewer 응답.
export const lockScript = fileURLToPath(new URL("./integrate-lock.ps1", import.meta.url));
export const finalizerScript = fileURLToPath(new URL("./finalizer.ps1", import.meta.url));
export const powerShell = process.platform === "win32" ? "powershell.exe" : "pwsh";
export const TIMEOUT = 120_000;
export const tempRoots: string[] = [];
export let ledgers = "";

/**
 * Per-file environment: hides inherited GIT_* variables and points both gate ledgers and the agent dir at a temp dir; restores
 * them afterwards. The live agent dir names the folders running sessions use, and integration leaves a busy checkout alone.
 */
export function useIntegrateEnvironment(): void {
  const inheritedGitEnv = new Map<string, string>();
  const saved = { cross: process.env.OMP_CROSS_REVIEW_LEDGER, slop: process.env.OMP_SLOP_GATE_LEDGER };
  let own = "";
  let restoreDirs = () => {};
  beforeAll(async () => {
    for (const [key, value] of Object.entries(process.env)) if (/^GIT_/i.test(key) && value !== undefined) {
      inheritedGitEnv.set(key, value);
      delete process.env[key];
    }
    own = ledgers = await mkdtemp(join(tmpdir(), "omp-integrate-ledgers-"));
    process.env.OMP_CROSS_REVIEW_LEDGER = join(ledgers, "cross.jsonl");
    process.env.OMP_SLOP_GATE_LEDGER = join(ledgers, "slop.jsonl");
    restoreDirs = __saveDirsForTests();
    setAgentDir(join(ledgers, "agent"));
  });
  afterAll(async () => {
    restoreDirs();
    for (const [key, value] of inheritedGitEnv) process.env[key] = value;
    for (const [key, value] of [["OMP_CROSS_REVIEW_LEDGER", saved.cross], ["OMP_SLOP_GATE_LEDGER", saved.slop]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(own, { recursive: true, force: true });
  });
  afterEach(async () => {
    await Promise.all(tempRoots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });
}

export function git(cwd: string, args: string[], expectedCode = 0): string {
  const result = Bun.spawnSync({ cmd: ["git", ...args], cwd, env: process.env, stdout: "pipe", stderr: "pipe" });
  const stderr = result.stderr.toString().trim();
  expect(result.exitCode, stderr || result.stdout.toString()).toBe(expectedCode);
  return result.stdout.toString().trim();
}

export interface Fixture { root: string; remote: string; work: string; tree: string; other: string }

export async function commitIn(cwd: string, files: Record<string, string>, message: string): Promise<string> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(cwd, path)), { recursive: true });
    await writeFile(join(cwd, path), text);
  }
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-q", "-m", message]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

/** bare 원격, 원격 main을 쓰는 main clone(work), 그 linked worktree(wt/x), main에 먼저 올리는 다른 세션 clone(other). */
export async function fixture(base: Record<string, string> = {}, prefix = "omp-integrate-test-", parent = tmpdir()): Promise<Fixture> {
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

export async function pushOther(f: Fixture, files: Record<string, string>, message: string): Promise<string> {
  git(f.other, ["pull", "-q", "--ff-only"]);
  const sha = await commitIn(f.other, files, message);
  git(f.other, ["push", "-q", "origin", "main"]);
  return sha;
}

export const remoteRef = (f: Fixture, ref = "refs/heads/main") => git(f.root, ["--git-dir", f.remote, "rev-parse", ref]);
export const remoteFile = (f: Fixture, path: string) => git(f.root, ["--git-dir", f.remote, "show", `refs/heads/main:${path}`]);
export const isAncestor = (f: Fixture, older: string, newer: string) => Bun.spawnSync({ cmd: ["git", "--git-dir", f.remote, "merge-base", "--is-ancestor", older, newer] }).exitCode === 0;
export const rebasing = (f: Fixture) => existsSync(join(git(f.tree, ["rev-parse", "--absolute-git-dir"]), "rebase-merge"));
export const stateFile = (f: Fixture) => resolve(f.tree, git(f.tree, ["rev-parse", "--git-path", "git-integrate.json"]));

export const schemaNode: object = new Proxy(function node() {}, { get: () => schemaNode, apply: () => schemaNode });
export interface Outcome { error?: Error; output?: { content: { text: string }[]; details: Record<string, any> } }

export async function integrate(cwd: string, params: Record<string, unknown> = {}, artifactsDir?: string, confirm?: (title: string, body: string) => Promise<boolean>, branch?: readonly unknown[], signal = new AbortController().signal): Promise<Outcome> {
  const pi = { cwd, zod: { object: () => ({}), array: () => schemaNode, string: () => schemaNode, enum: () => schemaNode } };
  const tool = integrateTool(pi as never);
  try {
    const sessionManager = { ...(artifactsDir ? { getArtifactManager: () => ({ dir: artifactsDir }) } : {}), ...(confirm ? { getSessionId: () => "session-1" } : {}), ...(branch ? { getBranch: () => branch } : {}) };
    const ctx = artifactsDir || confirm || branch ? { sessionManager, ...(confirm ? { hasUI: true, ui: { confirm } } : {}) } : {};
    return { output: await tool.execute("fixture", params, undefined, ctx as never, signal) };
  } catch (error) {
    return { error: error as Error };
  }
}

export function refusedText(outcome: Outcome, by: string) {
  expect(outcome.error).toBeUndefined();
  expect(outcome.output).toMatchObject({ isError: false, details: { ok: false, refused: { by } } });
  const text = outcome.output!.content[0]!.text;
  expect(text.split("\n")[0]).toBe(`[refused by ${by}] Not executed.`);
  return text;
}

export async function readLockReply(stdout: ReadableStream<Uint8Array>) {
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

/** integrate-lock.ps1을 직접 띄워 잠금을 쥔다. 첫 줄(잡았는지)과 놓기 함수를 돌려준다. purpose turn은 git_integrate의 로컬 차례다. */
export async function holdLock(repository: string, options: { wait?: number; maxHold?: number; purpose?: "finalize" | "turn" } = {}) {
  const child = Bun.spawn({
    cmd: [powerShell, "-NoProfile", "-File", lockScript, "-Repository", repository, "-Remote", "origin", "-UpstreamRef", "refs/heads/main",
      "-WaitSeconds", String(options.wait ?? 30), "-MaxHoldSeconds", String(options.maxHold ?? 100), "-Purpose", options.purpose ?? "finalize"],
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  return { reply: await readLockReply(child.stdout), child, release: async () => { child.stdin.end(); return child.exited; } };
}

// 다른 프로세스가 OS named mutex에 막혀 "아직 끝나지 않았다"는 것은 기다릴 사건이 없어 실제 시간으로만 보인다(가짜 타이머로 대신할 수 없다).
export const settledWithin = async (promise: Promise<unknown>, ms: number) => Promise.race([promise.then(() => true), Bun.sleep(ms).then(() => false)]);
