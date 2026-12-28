import { execFile } from "child_process";
import { existsSync, mkdirSync, realpathSync } from "fs";
import { open } from "fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "path";
import { promisify } from "util";
import { allowFileRoot } from "./allowed-roots";
import { nightlyBranchRetained } from "./upkeep/criteria";
import { selectGitExecutor, type GitExecutor } from "./wsl-git";

const execFileAsync = promisify(execFile);

// ============================================================================
// Project resolution: cwd → { projectRoot, branch }
//
// A worktree's `git rev-parse --git-common-dir` points at the *main* repo's
// .git directory, so its parent is the project root shared by all worktrees.
// Non-git directories resolve to themselves. Results are cached on globalThis
// (hot-reload safe) with a short TTL; add/remove worktree invalidates eagerly.
// ============================================================================

export interface ProjectInfo {
  projectRoot: string;
  /** Current branch of the cwd, null for non-git dirs or detached HEAD */
  branch: string | null;
  /** True when cwd is a linked worktree (not the main checkout) */
  isWorktree: boolean;
  /** True when cwd is the top-level directory of a checkout (main or linked).
   *  False for repo subdirectories and non-git dirs — the worktree switcher
   *  is only meaningful at the top level. */
  isTopLevel: boolean;
}

export interface WorktreeInfo {
  path: string;
  branch: string | null;
  isMain: boolean;
  locked?: boolean;
}

/** What session grouping reads from a project. */
export type SessionProjectGrouping = Pick<ProjectInfo, "projectRoot" | "branch" | "isWorktree">;

type ProjectCacheEntry =
  | { info: ProjectInfo; expiresAt: number }
  // A directory proven plain by file metadata alone: enough to group sessions, never to answer
  // `branch` or `isTopLevel`, so `resolveProject` ignores it and replaces it with the full result.
  | { grouping: SessionProjectGrouping; expiresAt: number };

declare global {
  var __ompProjectCache: Map<string, ProjectCacheEntry> | undefined;
}

const PROJECT_CACHE_TTL_MS = 60_000;

function getProjectCache(): Map<string, ProjectCacheEntry> {
  if (!globalThis.__ompProjectCache) globalThis.__ompProjectCache = new Map();
  return globalThis.__ompProjectCache;
}

function freshEntry(cwd: string): ProjectCacheEntry | undefined {
  const cached = getProjectCache().get(cwd);
  return cached && cached.expiresAt > Date.now() ? cached : undefined;
}

export function invalidateProjectCache(): void {
  globalThis.__ompProjectCache?.clear();
}

/** Session grouping for `cwd` from the fresh cache entry (full or plain-proof), or undefined. Never resolves. */
export function peekSessionProject(cwd: string): SessionProjectGrouping | undefined {
  const entry = freshEntry(cwd);
  if (!entry) return undefined;
  return "info" in entry ? entry.info : entry.grouping;
}

/**
 * Record that `cwd` was proven a plain directory by metadata: grouping `{ projectRoot: cwd, isWorktree: false }`.
 * Same cache, key and expiry as a full result. A fresh entry that already exists wins and is returned instead.
 */
export function rememberPlainSessionProject(cwd: string): SessionProjectGrouping {
  const existing = peekSessionProject(cwd);
  if (existing) return existing;
  const grouping: SessionProjectGrouping = { projectRoot: cwd, branch: null, isWorktree: false };
  getProjectCache().set(cwd, { grouping, expiresAt: Date.now() + PROJECT_CACHE_TTL_MS });
  return grouping;
}

/**
 * executor를 주면 그 git으로, 안 주면 Linux git으로 실행한다. 읽기(project·worktree 조회)만 executor를 고른다.
 * worktree add/remove는 항상 Linux git이다. Windows git이 만든 `.git` 파일(`gitdir: D:/...`)은 Linux git이 못 따라가고,
 * Linux git이 만든 `gitdir: /mnt/...` worktree는 Windows git이 못 따라간다. 이 앱이 만드는 worktree는 Linux 형식이다.
 */
async function git(cwd: string, args: string[], executor?: GitExecutor, timeout = 10_000): Promise<string> {
  const { stdout } = await execFileAsync(executor?.command ?? "git", args, {
    cwd,
    timeout,
    maxBuffer: 1024 * 1024,
    // Pin the message locale so error-text matching (e.g. the dirty-worktree
    // detection in the DELETE route) works regardless of system language.
    env: { ...process.env, LC_ALL: "C" },
  });
  return stdout.trim();
}

/**
 * worktree add/remove는 파일 전체를 풀거나 지운다. 11-03 클라우드(4 vCPU)에서 파일 1만 개 checkout이 19초 걸려
 * 10초 제한에 끊겼다(반쯤 만든 폴더와 가지가 남았다). 이 둘만 길게 둔다.
 */
const WORKTREE_WRITE_TIMEOUT_MS = 5 * 60_000;

/**
 * addWorktree() places worktrees in `<repoRoot>-worktrees/<dir>`. When a cwd
 * at or under such a directory no longer exists (worktree removed), group its
 * sessions with the matching main-repo path instead of letting them dangle as
 * a phantom project. The dir name is the sanitized branch name — close enough
 * for display.
 */
function inferRemovedWorktree(cwd: string): ProjectInfo | null {
  for (let tree = cwd; dirname(tree) !== tree; tree = dirname(tree)) {
    const parent = dirname(tree);
    if (!parent.endsWith("-worktrees")) continue;
    const repoRoot = parent.slice(0, -"-worktrees".length);
    if (!repoRoot || !existsSync(join(repoRoot, ".git"))) continue;
    const sub = relative(tree, cwd);
    return { projectRoot: sub ? join(repoRoot, sub) : repoRoot, branch: basename(tree), isWorktree: true, isTopLevel: !sub };
  }
  return null;
}

export async function resolveProject(cwd: string): Promise<ProjectInfo> {
  const cached = freshEntry(cwd);
  if (cached && "info" in cached) return cached.info;
  const cache = getProjectCache();

  let info: ProjectInfo;
  try {
    if (!existsSync(cwd)) {
      info = inferRemovedWorktree(cwd) ?? { projectRoot: cwd, branch: null, isWorktree: false, isTopLevel: false };
      cache.set(cwd, { info, expiresAt: Date.now() + PROJECT_CACHE_TTL_MS });
      return info;
    }
    const executor = await selectGitExecutor(cwd);
    const out = await git(cwd, [
      "rev-parse", "--path-format=absolute",
      "--git-common-dir", "--git-dir", "--show-toplevel",
      "--abbrev-ref", "HEAD",
    ], executor);
    const [commonDirRaw, gitDirRaw, toplevelRaw, ref] = out.split("\n").map((l) => l.trim());
    // Windows git prints `D:/repo/.git`; callers compare POSIX paths.
    const commonDir = executor.toPosix(commonDirRaw);
    const gitDir = executor.toPosix(gitDirRaw);
    const toplevel = executor.toPosix(toplevelRaw);
    let realCwd = cwd;
    try { realCwd = realpathSync(cwd); } catch { /* keep as-is */ }
    // For a linked worktree, --git-dir differs from --git-common-dir.
    // Collapse a worktree toplevel into the main repo, and a worktree
    // subdirectory into the same subdirectory of the main repo. A session
    // whose cwd is a subdirectory of a repo keeps that subdirectory as its
    // project identity — grouping subdirs under the repo root would change
    // where new sessions are created for existing users.
    const isTopLevel = toplevel === realCwd;
    const isLinked = gitDir !== commonDir;
    const sub = relative(toplevel, realCwd);
    const insideTop = sub !== "" && sub !== ".." && !sub.startsWith(`..${sep}`) && !isAbsolute(sub);
    const isWorktree = isLinked && (isTopLevel || insideTop);
    info = {
      projectRoot: isWorktree ? join(dirname(commonDir), isTopLevel ? "" : sub) : cwd,
      branch: ref && ref !== "HEAD" ? ref : null,
      isWorktree,
      isTopLevel,
    };
  } catch {
    info = { projectRoot: cwd, branch: null, isWorktree: false, isTopLevel: false };
  }

  cache.set(cwd, { info, expiresAt: Date.now() + PROJECT_CACHE_TTL_MS });
  return info;
}

// ============================================================================
// Worktree operations
//
// These take any directory inside the repo (a worktree, the main checkout, or
// a subdirectory) and resolve the main repo root themselves via the git
// common dir, so callers can pass session cwds directly.
// ============================================================================

/** Main checkout verified by git (also handles separate git dirs and submodules). */
async function getRepoRoot(cwd: string): Promise<string> {
  const main = (await listWorktrees(cwd))[0];
  if (!main) throw new Error("Cannot find the repository main checkout");
  return main.path;
}

export async function listWorktrees(cwd: string, options: { includeMissing?: boolean } = {}): Promise<WorktreeInfo[]> {
  const executor = await selectGitExecutor(cwd);
  const out = await git(cwd, ["worktree", "list", "--porcelain"], executor);
  const worktrees: WorktreeInfo[] = [];
  let current: (Partial<WorktreeInfo> & { prunable?: boolean; linuxRegistered?: boolean }) | null = null;

  const flush = () => {
    if (current?.path) {
      // Display callers omit missing/broken checkouts. Lifecycle callers also
      // need missing registrations so they can repair one without a global prune.
      const present = existsSync(current.path);
      if ((!current.prunable && present) || (options.includeMissing && !present)) {
        worktrees.push({
          path: current.path,
          branch: current.branch ?? null,
          isMain: worktrees.length === 0,
          ...(options.includeMissing && current.locked ? { locked: true } : {}),
        });
      }
    }
    current = null;
  };

  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      flush();
      const raw = line.slice("worktree ".length).trim();
      // Windows git cannot follow a worktree that Linux git registered (`/mnt/...`) and flags it prunable.
      // Only the existsSync check below applies to those.
      current = { path: executor.toPosix(raw), linuxRegistered: executor.windows && raw.startsWith("/") };
    } else if (line.startsWith("branch ") && current) {
      current.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
    } else if (line.startsWith("prunable") && current) {
      if (!current.linuxRegistered) current.prunable = true;
    } else if ((line === "locked" || line.startsWith("locked ")) && current) {
      current.locked = true;
    } else if (line.trim() === "") {
      flush();
    }
  }
  flush();
  // Git can list a submodule's common gitdir as its primary worktree path.
  // Resolve that entry using its own core.worktree before using it as a checkout.
  const main = worktrees[0];
  if (main) {
    try { main.path = executor.toPosix(await git(main.path, ["rev-parse", "--show-toplevel"], executor)); }
    catch { /* Bare or inaccessible primary checkout: retain git's registered path. */ }
  }
  return worktrees;
}

function sanitizeBranchForDir(branch: string): string {
  return branch.replace(/[\/\\:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "");
}

/**
 * `sparse`를 주면 그 하위 폴더(저장소 기준 `/` 경로)와 루트 파일만 풀어 둔다(cone 모드). 파일 22만 개·18 GB인 저장소에서
 * 하위 폴더 세션 하나를 열 때마다 전체를 풀던 일(2026-12-07 클라우드에서 3분 넘게 걸림)을 막는다.
 */
export async function addWorktree(cwd: string, branch: string, sparse?: string): Promise<{ path: string; branch: string }> {
  const trimmed = branch.trim();
  if (!trimmed) throw new Error("Branch name is required");

  const dirName = sanitizeBranchForDir(trimmed);
  if (!dirName) throw new Error(`Invalid branch name: ${branch}`);

  const repoRoot = await getRepoRoot(cwd);
  const baseDir = `${resolve(repoRoot)}-worktrees`;
  const worktreePath = join(baseDir, dirName);
  if (existsSync(worktreePath)) {
    throw new Error(`Directory already exists: ${worktreePath}`);
  }
  mkdirSync(baseDir, { recursive: true });

  // Reuse the branch if it already exists, otherwise create it at HEAD.
  let branchExists = false;
  try {
    await git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${trimmed}`]);
    branchExists = true;
  } catch {
    branchExists = false;
  }
  // A recreated checkout must not inherit stale automatic-cleanup ownership.
  for (const key of ["base", "base-ref", "path", "target", "agent-dir"]) {
    try { await git(repoRoot, ["config", "--unset-all", `branch.${trimmed}.cuelo-${key}`]); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === 5)) throw error; // 5 means this key was absent.
    }
  }

  const checkout = sparse ? ["--no-checkout"] : [];
  try {
    if (branchExists) {
      await git(repoRoot, ["worktree", "add", ...checkout, "--", worktreePath, trimmed], undefined, WORKTREE_WRITE_TIMEOUT_MS);
    } else {
      await git(repoRoot, ["worktree", "add", ...checkout, "-b", trimmed, "--", worktreePath], undefined, WORKTREE_WRITE_TIMEOUT_MS);
    }
  } catch (error) {
    throw new Error(extractGitError(error));
  }
  if (sparse) {
    try {
      // Git keeps the patterns per worktree (extensions.worktreeConfig), so the main checkout stays full.
      await git(worktreePath, ["sparse-checkout", "set", "--cone", sparse]);
      await git(worktreePath, ["checkout"], undefined, WORKTREE_WRITE_TIMEOUT_MS);
    } catch (error) {
      await git(repoRoot, ["worktree", "remove", "--force", worktreePath], undefined, WORKTREE_WRITE_TIMEOUT_MS).catch(() => {});
      throw new Error(extractGitError(error));
    }
  }

  allowFileRoot(worktreePath);
  invalidateProjectCache();
  return { path: worktreePath, branch: trimmed };
}

export async function removeWorktree(cwd: string, worktreePath: string, force = false): Promise<void> {
  const worktrees = await listWorktrees(cwd);
  const target = worktrees.find((w) => w.path === worktreePath);
  if (!target) throw new Error(`Not a worktree of this repository: ${worktreePath}`);
  if (target.isMain) throw new Error("Cannot remove the main worktree");
  const repoRoot = worktrees[0].path;

  try {
    await git(cwd, ["worktree", "remove", ...(force ? ["--force"] : []), worktreePath], undefined, WORKTREE_WRITE_TIMEOUT_MS);
  } catch (error) {
    throw new Error(extractGitError(error));
  }
  if (target.branch) {
    for (const key of ["base", "base-ref", "path", "target", "agent-dir"]) {
      await git(repoRoot, ["config", "--unset-all", `branch.${target.branch}.cuelo-${key}`]).catch(() => {});
    }
  }
  invalidateProjectCache();
}

const REMOTE_TIMEOUT_MS = 60_000;

/** Why a remote branch stays: 400 for a name this never deletes, 409 for a branch that must be kept. */
export class RemoteBranchRefusal extends Error {
  constructor(readonly status: 400 | 409, message: string) {
    super(message);
  }
}

/**
 * Deletes `origin/wt/*` once its exact commit is in origin/main, by the same contract as the nightly
 * cleanup (`pruneMergedNightlyBranches`): nightly branches keep their retention period, anything not
 * confirmed stays, and the lease stops the delete if the branch moved after it was read.
 * `sessionsOn` names the live sessions working on a branch; any of them keeps it.
 */
export async function removeMergedRemoteBranch(
  cwd: string,
  branch: string,
  sessionsOn: (branch: string) => Promise<string[]>,
  now = Date.now(),
): Promise<{ branch: string; sha: string }> {
  if (!/^wt\/[A-Za-z0-9._/-]+$/.test(branch) || branch.includes("..")) {
    throw new RemoteBranchRefusal(400, `Only wt/* remote branches can be deleted: ${branch}`);
  }
  if (nightlyBranchRetained(`origin/${branch}`, now)) {
    throw new RemoteBranchRefusal(409, `${branch} is still inside the nightly retention period`);
  }
  const ref = `refs/heads/${branch}`;
  let sha: string | undefined;
  try {
    // What is verified below must be what push deletes from.
    const [from, to] = await Promise.all([git(cwd, ["remote", "get-url", "--all", "origin"]), git(cwd, ["remote", "get-url", "--push", "--all", "origin"])]);
    if (from !== to) throw new Error("its push URL differs from its fetch URL");
    await git(cwd, ["fetch", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main"], undefined, REMOTE_TIMEOUT_MS);
    const listed = await git(cwd, ["ls-remote", "--heads", "origin", ref], undefined, REMOTE_TIMEOUT_MS);
    sha = listed.split("\n").map((line) => line.split(/\s+/)).find(([, name]) => name === ref)?.[0];
  } catch (error) {
    throw new RemoteBranchRefusal(409, `Could not read origin: ${extractGitError(error)}`);
  }
  if (!sha) throw new RemoteBranchRefusal(409, `origin has no branch ${branch}`);
  try {
    await git(cwd, ["merge-base", "--is-ancestor", sha, "refs/remotes/origin/main"]);
  } catch {
    throw new RemoteBranchRefusal(409, `${branch} (${sha}) is not confirmed as merged into origin/main`);
  }
  // Checked last, so that work that began while origin was read still keeps the branch.
  const busy = await sessionsOn(branch);
  if (busy.length) throw new RemoteBranchRefusal(409, `Sessions still use ${branch}: ${busy.join(", ")}`);
  const worktree = (await listWorktrees(cwd)).find((w) => w.branch === branch);
  if (worktree) throw new RemoteBranchRefusal(409, `${branch} is checked out in ${worktree.path}`);
  try {
    await git(cwd, ["push", "--quiet", `--force-with-lease=${ref}:${sha}`, "origin", `:${ref}`], undefined, REMOTE_TIMEOUT_MS);
  } catch (error) {
    throw new RemoteBranchRefusal(409, extractGitError(error));
  }
  // Push drops the tracking ref only when the remote has a fetch refspec for it.
  await git(cwd, ["update-ref", "-d", `refs/remotes/origin/${branch}`]);
  return { branch, sha };
}

function extractGitError(error: unknown): string {
  // 시간 제한으로 끊긴 git은 stderr에 「Preparing worktree」 같은 첫 줄만 남겨 실패 이유가 안 보인다.
  // 출력 한도 초과(ERR_CHILD_PROCESS_STDIO_MAXBUFFER)도 killed를 세우므로 시간 제한과 구분한다.
  const timedOut =
    error instanceof Error && "killed" in error && error.killed === true &&
    !("code" in error && error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
  const killed = timedOut ? " (git was stopped: time limit reached)" : "";
  const stderr = (error as { stderr?: string }).stderr;
  if (typeof stderr === "string" && stderr.trim()) return stderr.trim() + killed;
  return (error instanceof Error ? error.message : String(error)) + killed;
}

/**
 * Time (ms) of the last entry in a reflog file, or null when it is missing or empty.
 * Not the file mtime: `git gc` rewrites reflogs while expiring entries (2026-11-24: a worktree idle
 * since 11-18 read as active at the gc time). Reads only the file tail.
 */
export async function lastReflogAt(path: string): Promise<number | null> {
  let tail: string;
  try {
    const file = await open(path, "r");
    try {
      const { size } = await file.stat();
      const length = Math.min(size, 64 * 1024);
      const buffer = Buffer.alloc(length);
      await file.read(buffer, 0, length, size - length);
      tail = buffer.toString("utf8");
    } finally { await file.close(); }
  } catch { return null; }
  // `<old> <new> <name> <<email>> <unix> <tz>\t<message>`; the name may itself contain a tab.
  const match = tail.trimEnd().split("\n").at(-1)?.match(/> (\d+) [+-]\d{4}(?:\t|$)/);
  return match ? Number(match[1]) * 1000 : null;
}
