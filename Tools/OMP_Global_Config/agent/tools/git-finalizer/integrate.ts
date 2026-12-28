/**
 * git_integrate: 세션 하나가 linked worktree의 자기 브랜치(wt/<주제>)를 게시 대상(기본 main) 위로 rebase해
 * fast-forward로 게시한다. 같은 저장소에서 여러 세션이 비슷한 파일을 고쳐도 각자 worktree에서 일하고, 합칠 때만
 * 저장소 잠금(git_finalize와 같은 이름의 mutex) 아래에서 한 줄로 선다.
 *
 * - start: fetch → rebase(자기 worktree 안에서만) → checks → 잠금 안에서 다시 fetch·push. 대상이 그새 움직였으면 다시 rebase한다.
 * - 충돌: rebase를 멈춘 채 두고 충돌 파일·양쪽 커밋 의도를 돌려준다. 세션이 파일을 고쳐 continue하거나 abort한다.
 * - 잠금은 fetch와 게시 구간에만 잡는다. rebase와 checks 동안 다른 세션의 git_finalize, git_integrate를 막지 않는다.
 * - 같은 저장소(git common dir), 원격, 대상으로 가는 로컬 git_integrate는 별도 mutex인 차례(turn)를 첫 fetch부터 게시까지 쥐어
 *   한 줄로 선다. 뒤에 선 세션은 앞 세션이 게시한 tip 위에서 한 번만 검사한다. git_finalize는 차례를 기다리지 않는다.
 */
import type { CustomTool, CustomToolContext } from "@oh-my-pi/pi-coding-agent";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { spawn } from "node:child_process";
import { constants, existsSync, realpathSync, statSync } from "node:fs";
import { open, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { vmAfterPublishJob, type StartVmJob } from "../vm-build/hint";
import { readVmBuildRecords, vmBuildLedgerPath, type VmBuildRecord } from "../vm-build/ledger";
import { fileURLToPath } from "node:url";
import { collectSessionRuns } from "../../extensions/cross-review";
import { AFTER_ALL } from "../../extensions/lib/call-order";
import { invokedChecks, isCheckCommand } from "../../extensions/command-guard/check-output-hint";
import { matchBlockedCommand } from "../../extensions/command-guard/matcher";
import { CrossReviewRefusal, DELETED_BLOB, ledgerPath, runGate, spawnExec, type SessionRun } from "../../extensions/lib/cross-review";
import { FinalizeChecksRefusal, finalizeChecksNote, runFinalizeChecks, type FinalizeChecksResult } from "../../extensions/lib/finalize-checks";
import { SlopGateRefusal, mergeGateBlobs, runSlopGate, slopLedgerPath } from "../../extensions/lib/slop-gate";
import type { ToolApi } from "./index";
import { leftoverNote } from "./leftover-note";
import { publicationNote } from "./publication-note";
import { PublicationRefusal, publicationRefusalResult } from "./refusal";
import { isWindowsDrivePath } from "./wsl-git";
import { acceptWaiver, type AuthorizeWaiver } from "./waiver-origin";

const lockScriptPath = fileURLToPath(new URL("./integrate-lock.ps1", import.meta.url));
const syncCheckoutPath = fileURLToPath(new URL("./sync-checkout.ts", import.meta.url));
const powerShell = process.platform === "win32" ? "powershell.exe" : "pwsh";
const STATE_FILE = "git-integrate.json";
/** 게시 뒤 로컬 세션 브랜치를 지운 worktree의 기록(그 git dir 안). 같은 세션이 다시 작업하면 이 이름으로 브랜치를 다시 붙인다. */
const RETIRED_FILE = "git-integrate-retired.json";
/** finalizer.ps1은 잠금을 120초 기다린다. 멈춘 호출이 그보다 오래 잡지 않도록 보유자가 100초 뒤 스스로 놓는다. */
const LOCK_MAX_HOLD_SECONDS = 100;
/** 잠금 안의 fetch·push는 보유자가 놓기 10초 전에 끊는다. 잠금이 풀린 뒤에 게시가 이어지지 않게 한다. */
const LOCKED_WORK_MS = (LOCK_MAX_HOLD_SECONDS - 10) * 1000;
const LOCK_WAIT_SECONDS = 300;
/** 차례는 앞 세션의 rebase, 검사, 게시가 끝날 때까지 기다린다. 넘으면 기다림을 실패로 알린다(차례 없이 진행하지 않는다). */
const TURN_WAIT_SECONDS = 60 * 60;
/** 멈춘 호출이 차례를 영영 쥐지 않게 하는 상한. 검사 하나가 30분까지 돌 수 있어 짧은 잠금보다 훨씬 길다. */
const TURN_MAX_HOLD_SECONDS = 4 * 60 * 60;
type LockKind = { purpose: "finalize" | "turn"; waitSeconds: number; maxHoldSeconds: number };
const FINALIZE_LOCK: LockKind = { purpose: "finalize", waitSeconds: LOCK_WAIT_SECONDS, maxHoldSeconds: LOCK_MAX_HOLD_SECONDS };
const INTEGRATE_TURN: LockKind = { purpose: "turn", waitSeconds: TURN_WAIT_SECONDS, maxHoldSeconds: TURN_MAX_HOLD_SECONDS };
/** 게시 직전 대상이 움직여 다시 rebase하는 횟수 상한. 넘으면 rebase된 브랜치를 두고 멈춘다. */
const MAX_TARGET_MOVES = 3;
const GIT_TIMEOUT_MS = 10 * 60_000;
const CHECK_TIMEOUT_MS = 30 * 60_000;
const shellArg = (value: string) => /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

interface Run { code: number; stdout: string; stderr: string }

class IntegrateFailure extends Error {
  constructor(stage: string, detail: string) {
    super(`git_integrate failed at ${stage}: ${detail}`);
  }
}

class IntegrateRefusal extends PublicationRefusal {
  constructor(stage: string, detail: string, by = stage) {
    super(by, `git_integrate failed at ${stage}: ${detail}`, stage);
  }
}

const gitEnv = (): NodeJS.ProcessEnv => ({
  ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true", LC_ALL: "C",
});

function run(command: string, args: string[], cwd: string, options: { signal?: AbortSignal; timeoutMs?: number; env?: NodeJS.ProcessEnv; group?: boolean } = {}): Promise<Run> {
  options.signal?.throwIfAborted();
  const { promise, resolve: done, reject } = Promise.withResolvers<Run>();
  const group = options.group === true && process.platform !== "win32";
  const child = spawn(command, args, { cwd, env: options.env ?? gitEnv(), stdio: ["ignore", "pipe", "pipe"], detached: group });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
  // 검사 명령은 하위 프로세스를 띄우므로 프로세스 그룹째 끝낸다.
  const kill = () => {
    try {
      if (group && child.pid) process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL");
    } catch {} // 이미 끝난 프로세스(그룹)다(ESRCH).
  };
  let timedOut = false;
  const timer = options.timeoutMs ? setTimeout(() => { timedOut = true; kill(); }, options.timeoutMs) : undefined;
  options.signal?.addEventListener("abort", kill, { once: true });
  // 이미 끊긴 신호에는 abort 이벤트가 다시 오지 않는다.
  if (options.signal?.aborted) kill();
  child.on("error", (error) => {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", kill);
    reject(error);
  });
  child.on("close", (code, signal) => {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", kill);
    if (options.signal?.aborted) reject(options.signal.reason);
    else if (timedOut) reject(new Error(`${command} ${args.join(" ")} timed out after ${options.timeoutMs}ms`));
    else done({ code: code ?? (signal ? 128 : 1), stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
  });
  return promise;
}

interface Repo {
  root: string;
  gitDir: string;
  commonDir: string;
  statePath: string;
  signal?: AbortSignal;
}

async function git(repo: Repo, args: string[]): Promise<Run> {
  // fetch·push는 전송 하위 프로세스(upload-pack·ssh)를 띄운다. 끊을 때 그룹째 끝내야 그 출력 파이프가 닫혀 호출이 바로 돌아온다.
  return run("git", args, repo.root, { signal: repo.signal, timeoutMs: GIT_TIMEOUT_MS, group: true });
}

async function gitOk(repo: Repo, stage: string, args: string[]): Promise<string> {
  const out = await git(repo, args);
  if (out.code !== 0) throw new IntegrateFailure(stage, `git ${args.join(" ")} exited ${out.code}: ${(out.stderr || out.stdout).trim()}`);
  return out.stdout.trim();
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  });
}

/** git이 돌려준 두 디렉터리가 같은가(끝 구분자 무시, Windows는 대소문자 무시). */
function samePath(a: string, b: string): boolean {
  const [left, right] = [a, b].map((path) => path.replace(/[\\/]+$/, ""));
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

async function openRepo(cwd: string, signal?: AbortSignal): Promise<Repo> {
  const probe = (args: string[]) => run("git", args, cwd, { signal, timeoutMs: GIT_TIMEOUT_MS });
  const top = await probe(["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) {
    const detail = `${cwd} is not inside a git work tree: ${top.stderr.trim()}`;
    if (top.stderr.includes("not a git repository")) throw new IntegrateRefusal("preflight", detail, "repository");
    throw new IntegrateFailure("preflight", detail);
  }
  const root = top.stdout.trim();
  const repo: Repo = { root, gitDir: "", commonDir: "", statePath: "", signal };
  repo.gitDir = await gitOk(repo, "preflight", ["rev-parse", "--absolute-git-dir"]);
  repo.commonDir = await gitOk(repo, "preflight", ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  // WSL의 /mnt 저장소는 git_finalize가 Windows PowerShell(Global\ mutex)로 잠근다. Linux pwsh 잠금과 겹치지 않으므로 받지 않는다.
  if (isWindowsDrivePath(root) || isWindowsDrivePath(repo.commonDir)) {
    throw new IntegrateRefusal("preflight", "repositories on a Windows drive (/mnt/<drive>) are not supported; git_finalize locks them through Windows PowerShell, which this tool cannot share.", "repository");
  }
  if (samePath(repo.gitDir, repo.commonDir)) {
    throw new IntegrateRefusal("preflight", `${root} is the repository's main checkout. git_integrate runs only in a linked worktree on the session's own branch (create one from the CUELO sidebar); the main checkout publishes with git_finalize.`, "repository");
  }
  repo.statePath = resolve(root, await gitOk(repo, "preflight", ["rev-parse", "--git-path", STATE_FILE]));
  return repo;
}

async function rebaseInProgress(repo: Repo): Promise<boolean> {
  return (await exists(join(repo.gitDir, "rebase-merge"))) || (await exists(join(repo.gitDir, "rebase-apply")));
}

async function readRebaseHead(repo: Repo): Promise<string> {
  let name: string;
  try {
    name = await readFile(join(repo.gitDir, "rebase-merge", "head-name"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !(await exists(join(repo.gitDir, "rebase-apply")))) throw error;
    name = await readFile(join(repo.gitDir, "rebase-apply", "head-name"), "utf8");
  }
  if (!name.trim()) throw new IntegrateFailure("preflight", "the paused rebase has an empty head-name");
  return name.trim();
}

async function resolveRemote(repo: Repo, branch: string): Promise<string> {
  const configured = (await git(repo, ["config", "--get", `branch.${branch}.remote`])).stdout.trim();
  if (configured === ".") throw new IntegrateRefusal("preflight", `branch ${branch} tracks the local repository and has no pushable remote.`, "repository");
  if (configured) return configured;
  const remotes = (await gitOk(repo, "preflight", ["remote"])).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (remotes.includes("origin")) return "origin";
  if (remotes.length === 1) return remotes[0];
  throw new IntegrateRefusal("preflight", remotes.length === 0 ? "the repository has no remote." : `branch ${branch} has no tracked remote and the repository has several: ${remotes.join(", ")}.`, "repository");
}

interface State {
  version: 1;
  branch: string;
  origHead: string;
  remote: string;
  target: string;
  oldBase: string;
  onto: string;
  previousTarget: string;
  checks: string[];
  moves: number;
  /** 지금 멈춘 rebase 단계에서 충돌했거나 세션이 푼 경로. continue가 충돌 표시를 보고 게이트에 넘긴다. */
  pending: string[];
  /** 이 단계가 멈췄을 때 index가 HEAD와 다르던 경로와 그 blob. continue는 그 뒤 stage가 바뀐 경로도 푼 것으로 본다. */
  stagedAtStop: Record<string, string>;
}

/** index가 HEAD와 다른 경로와 그 index blob. 충돌 중인 경로는 "unmerged"다. */
async function stagedBlobs(repo: Repo): Promise<Record<string, string>> {
  const parts = (await gitOk(repo, "conflict", ["diff", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", "HEAD"])).split("\0");
  const blobs: Record<string, string> = {};
  for (let index = 0; index + 1 < parts.length; index += 2) {
    const meta = parts[index].split(" ");
    if (meta.length < 5) continue;
    blobs[parts[index + 1]] = meta[4].startsWith("U") ? "unmerged" : meta[3];
  }
  return blobs;
}

/** 남은 충돌 표시가 있는 경로. 표시 길이는 경로마다 `conflict-marker-size` 속성을 따른다(기본 7). */
async function pathsWithMarkers(repo: Repo, paths: string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  const attrs = (await gitOk(repo, "conflict", ["check-attr", "-z", "conflict-marker-size", "--", ...paths])).split("\0");
  const size = new Map<string, number>();
  for (let index = 0; index + 2 < attrs.length; index += 3) {
    const value = Number.parseInt(attrs[index + 2], 10);
    size.set(attrs[index], Number.isInteger(value) && value > 0 ? value : 7);
  }
  const marked: string[] = [];
  for (const path of paths) {
    const text = await readFile(join(repo.root, ...path.split("/")), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR" && error.code !== "EISDIR") throw error;
      return undefined;
    });
    const n = size.get(path) ?? 7;
    if (text !== undefined && new RegExp(`^(?:<{${n}}|>{${n}}|\\|{${n}})(?: |$)`, "m").test(text)) marked.push(path);
  }
  return marked;
}

async function readState(repo: Repo, allowCorrupt = false): Promise<State | undefined> {
  const raw = await readFile(repo.statePath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (raw === undefined) return undefined;
  try {
    const state = JSON.parse(raw) as State;
    if (state?.version === 1) return state;
    throw new IntegrateFailure("preflight", `unsupported paused state at ${repo.statePath}`);
  } catch (error) {
    if (allowCorrupt && error instanceof SyntaxError) return undefined;
    throw error;
  }
}

const saveState = (repo: Repo, state: State) => writeFile(repo.statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
const clearState = (repo: Repo) => rm(repo.statePath, { force: true });

/**
 * integrate-lock.ps1을 띄워 kind의 mutex(finalize: finalizer와 같은 짧은 잠금, turn: git_integrate 차례)를 잡는다. `release`가 놓는다.
 * 부모가 죽으면 입력이 닫혀 보유자가 놓는다. `lost`는 놓기 전에 보유자가 끝났을 때(상한 초과, 외부 종료) 끊긴다.
 */
async function acquireLock(repo: Repo, remote: string, upstreamRef: string, kind: LockKind): Promise<{ release: () => Promise<void>; lost: AbortSignal; waitedSeconds: number }> {
  repo.signal?.throwIfAborted();
  const child = spawn(powerShell, [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", lockScriptPath, "-Repository", repo.root, "-Remote", remote,
    "-UpstreamRef", upstreamRef, "-WaitSeconds", String(kind.waitSeconds), "-MaxHoldSeconds", String(kind.maxHoldSeconds), "-Purpose", kind.purpose,
  ], { cwd: repo.root, env: gitEnv(), stdio: ["pipe", "pipe", "pipe"] });
  const kill = () => child.kill("SIGKILL");
  repo.signal?.addEventListener("abort", kill, { once: true });
  if (repo.signal?.aborted) kill();
  const { promise: closed, resolve: markClosed } = Promise.withResolvers<void>();
  const lost = new AbortController();
  let releasing = false;
  child.on("close", () => {
    if (!releasing) lost.abort();
    markClosed();
  });
  // 보유자가 먼저 끝났으면 입력을 닫을 때 EPIPE가 난다. 보유자가 없어진 것이므로 잠금을 잃은 것으로 본다.
  child.stdin.on("error", () => lost.abort());
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  const { promise: firstLine, resolve: gotLine } = Promise.withResolvers<string>();
  let buffer = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    const end = buffer.indexOf("\n");
    if (end >= 0) gotLine(buffer.slice(0, end));
  });
  child.on("close", () => gotLine(buffer));
  child.on("error", (error) => gotLine(JSON.stringify({ locked: false, error: error.message })));
  const first = await firstLine;
  let reply: { locked?: boolean; error?: string; waitedMs?: number } | undefined;
  try { reply = JSON.parse(first.trim()); } catch {}
  if (reply?.locked !== true || repo.signal?.aborted) {
    kill();
    repo.signal?.removeEventListener("abort", kill);
    await closed;
    repo.signal?.throwIfAborted();
    throw new IntegrateFailure("lock", reply?.error || stderr.trim() || first.trim() || "the lock holder exited without a reply");
  }
  const release = async () => {
    releasing = true;
    repo.signal?.removeEventListener("abort", kill);
    child.stdin.end();
    const timer = setTimeout(kill, 10_000);
    await closed;
    clearTimeout(timer);
  };
  return { release, lost: lost.signal, waitedSeconds: Math.round((reply.waitedMs ?? 0) / 100) / 10 };
}

/**
 * 잠금 안에서 body를 돌린다. body가 받는 Repo의 git 호출은 보유자가 놓기 전(LOCKED_WORK_MS)이나 보유자가 먼저 끝나면 끊긴다.
 * 그래서 잠금이 풀린 뒤에 fetch·push가 이어지지 않는다. 끝까지 마친 body의 결과는 그대로 쓴다(push는 force가 아니어서
 * 잠금 없이도 다른 세션의 커밋을 덮지 못한다).
 */
async function withLock<T>(repo: Repo, remote: string, upstreamRef: string, body: (locked: Repo) => Promise<T>): Promise<T> {
  const lock = await acquireLock(repo, remote, upstreamRef, FINALIZE_LOCK);
  const deadline = AbortSignal.timeout(LOCKED_WORK_MS);
  const signal = AbortSignal.any([deadline, lock.lost, ...(repo.signal ? [repo.signal] : [])]);
  try {
    return await body({ ...repo, signal });
  } catch (error) {
    if (!repo.signal?.aborted && (deadline.aborted || lock.lost.aborted)) {
      const why = deadline.aborted ? `the work under the repository lock ran past ${LOCKED_WORK_MS / 1000}s` : "the lock holder exited early";
      throw new IntegrateFailure("lock", `${why} and was stopped; a push already in flight may or may not have reached ${remote} ${upstreamRef}. Call git_integrate again (it starts from the remote state). ${error instanceof Error ? error.message : String(error)}`);
    }
    throw error;
  } finally {
    await lock.release();
  }
}

/**
 * 같은 대상으로 가는 로컬 git_integrate의 차례 안에서 body를 돌린다. 짧은 게시 잠금과 다른 mutex라 차례를 쥔 동안에도
 * git_finalize는 막히지 않고, 차례 보유자만 짧은 잠금을 잡으므로 서로 기다리는 일이 없다. body가 돌아오거나(완료, 충돌 멈춤)
 * 던지면 놓고, 취소하면 보유자를 끝내 놓는다. 기다림 상한을 넘거나 보유자가 먼저 끝나면(body가 그대로 돌아와도) 실패로 알린다.
 */
async function withTurn<T extends { content: { text: string }[] }>(repo: Repo, remote: string, upstreamRef: string, body: (turned: Repo, waitedSeconds: number) => Promise<T>): Promise<T> {
  const turn = await acquireLock(repo, remote, upstreamRef, INTEGRATE_TURN);
  const signal = AbortSignal.any([turn.lost, ...(repo.signal ? [repo.signal] : [])]);
  const lost = () => !repo.signal?.aborted && turn.lost.aborted;
  const lostFailure = (detail: string) => new IntegrateFailure("lock", `the local git_integrate turn holder exited early (held past ${TURN_MAX_HOLD_SECONDS}s or killed), so another local git_integrate may have run alongside; a push already in flight may or may not have reached ${remote} ${upstreamRef}. Call git_integrate again (it starts from the remote state). ${detail}`);
  let result: T;
  try {
    result = await body({ ...repo, signal }, turn.waitedSeconds);
  } catch (error) {
    if (lost()) throw lostFailure(error instanceof Error ? error.message : String(error));
    throw error;
  } finally {
    await turn.release();
  }
  if (lost()) throw lostFailure(`What the run reported: ${result.content.map((part) => part.text).join("\n")}`);
  return result;
}

async function fetchTarget(repo: Repo, state: Pick<State, "remote" | "target">): Promise<string> {
  await gitOk(repo, "fetch", ["fetch", "--no-tags", state.remote, `refs/heads/${state.target}`]);
  return gitOk(repo, "fetch", ["rev-parse", "FETCH_HEAD"]);
}

const isAncestor = async (repo: Repo, older: string, newer: string) => (await git(repo, ["merge-base", "--is-ancestor", older, newer])).code === 0;

/** 충돌한 경로와 그 종류. rebase 중 stage 2는 대상(onto) 쪽, stage 3은 다시 얹는 세션 커밋 쪽이다. */
async function unmergedPaths(repo: Repo): Promise<Map<string, string>> {
  const out = await gitOk(repo, "conflict", ["ls-files", "-u", "-z"]);
  const stages = new Map<string, Set<string>>();
  for (const entry of out.split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const path = entry.slice(tab + 1);
    const stage = entry.slice(0, tab).split(" ")[2];
    if (!stages.has(path)) stages.set(path, new Set());
    stages.get(path)!.add(stage);
  }
  const kinds = new Map<string, string>();
  for (const [path, set] of stages) {
    const has = (stage: string) => set.has(stage);
    kinds.set(path, has("2") && has("3") ? (has("1") ? "both-modified" : "both-added")
      : has("2") ? (has("1") ? "deleted-by-session" : "added-by-target")
      : has("1") ? "deleted-by-target" : "added-by-session");
  }
  return kinds;
}

interface StepResult { done: true } 
interface ConflictStop { done: false; conflicts: Map<string, string> }

/**
 * 멈춘 rebase를 끝까지 잇는다. 세션이 풀어야 할 충돌이 나오면 멈춘다.
 * 이미 푼 단계는 호출자가 stage·게이트를 마친 뒤 `rebase --continue` 한 번을 맡긴다.
 */
async function driveRebase(repo: Repo, state: State, first: "continue" | "inspect"): Promise<StepResult | ConflictStop> {
  let step: "continue" | "inspect" = first;
  for (;;) {
    if (step === "continue") {
      // 푼 결과가 새 기준과 같으면(대상에 이미 들어간 변경) 그 커밋은 비었다. git은 continue를 거절하므로 건너뛴다.
      const empty = (await git(repo, ["diff", "--cached", "--quiet", "HEAD"])).code === 0;
      const rebaseHead = ["rev-parse", "-q", "--verify", "REBASE_HEAD"];
      const before = (await git(repo, rebaseHead)).stdout.trim();
      const next = await git(repo, ["-c", "core.editor=true", "rebase", empty ? "--skip" : "--continue"]);
      if (!(await rebaseInProgress(repo))) {
        if (next.code !== 0) throw new IntegrateFailure("rebase", `git rebase ended with ${next.code}: ${(next.stderr || next.stdout).trim()}`);
        return { done: true };
      }
      if ((await git(repo, rebaseHead)).stdout.trim() === before && (await unmergedPaths(repo)).size === 0) {
        throw new IntegrateFailure("rebase", `git rebase could not continue (exit ${next.code}); the resolved step is still staged: ${(next.stderr || next.stdout).trim()}`);
      }
      state.pending = [];
    }
    const conflicts = await unmergedPaths(repo);
    if (conflicts.size === 0) {
      await saveState(repo, state);
      throw new IntegrateFailure("rebase", "git rebase stopped without conflicts; inspect the worktree, then call git_integrate with action abort.");
    }
    // 멈춘 자리의 충돌 경로와 index를 남긴다. 세션이 continue 전에 직접 stage해도 continue가 그 경로를 놓치지 않는다.
    state.pending = [...conflicts.keys()];
    state.stagedAtStop = await stagedBlobs(repo);
    await saveState(repo, state);
    return { done: false, conflicts };
  }
}

/** 대상 위로 rebase를 시작한다. 시작조차 못 하면(덮어쓸 추적 안 된 파일 등) 되돌리고 상태를 지운 뒤 실패로 알린다. */
async function startRebase(repo: Repo, state: State, onto: string): Promise<StepResult | ConflictStop> {
  state.oldBase = await gitOk(repo, "rebase", ["merge-base", "HEAD", onto]);
  state.onto = onto;
  state.pending = [];
  await saveState(repo, state);
  // 백엔드를 merge로 정한다(설정 rebase.backend=apply면 멈춘 상태가 rebase-apply에 남아 이 도구가 읽는 자리와 다르다).
  const rebased = await git(repo, ["-c", "core.editor=true", "rebase", "--merge", "--no-autosquash", "--no-autostash", "--no-update-refs", onto]);
  if (rebased.code === 0 && !(await rebaseInProgress(repo))) return { done: true };
  if ((await rebaseInProgress(repo)) && (await unmergedPaths(repo)).size > 0) return driveRebase(repo, state, "inspect");
  if (await rebaseInProgress(repo)) await git(repo, ["rebase", "--abort"]);
  const head = await gitOk(repo, "rebase", ["rev-parse", "HEAD"]);
  await clearState(repo);
  throw new IntegrateFailure("rebase", `git rebase onto ${onto} failed (exit ${rebased.code}) and was rolled back${head === state.origHead ? "" : ` (HEAD is ${head}, expected ${state.origHead})`}: ${(rebased.stderr || rebased.stdout).trim()}`);
}

async function conflictResult(repo: Repo, state: State, conflicts: Map<string, string>) {
  const paths = [...conflicts.keys()];
  const shown = await gitOk(repo, "conflict", ["show", "-s", "--format=%H%x00%s%x00%b", "REBASE_HEAD"]);
  const [sha, subject, body] = shown.split("\0");
  const log = await gitOk(repo, "conflict", ["log", "-n", "20", "--format=%H%x00%s", `${state.oldBase}..${state.onto}`, "--", ...paths]);
  const targetCommits = log.split("\n").filter(Boolean).map((line) => {
    const [targetSha, targetSubject] = line.split("\0");
    return { sha: targetSha, subject: targetSubject };
  });
  const read = async (name: string) => Number((await readFile(join(repo.gitDir, "rebase-merge", name), "utf8").catch(() => "")).trim()) || undefined;
  const step = { current: await read("msgnum"), total: await read("end") };
  const lines = [
    `git_integrate stopped on a conflict while replaying ${state.branch} onto ${state.remote} refs/heads/${state.target} (commit ${step.current ?? "?"} of ${step.total ?? "?"}). Nothing was pushed; the rebase is paused in this worktree.`,
    "Conflicted paths:",
    ...paths.map((path) => `- ${path} (${conflicts.get(path)})`),
    `Session commit being replayed: ${sha.slice(0, 12)} ${subject}${body?.trim() ? `\n  ${body.trim().replace(/\n/g, "\n  ")}` : ""}`,
    targetCommits.length > 0 ? `Target commits since the old base that touch these paths:\n${targetCommits.map((commit) => `- ${commit.sha.slice(0, 12)} ${commit.subject}`).join("\n")}` : "No target commit since the old base touches these paths by name.",
    "Next: edit each conflicted file so it keeps both intents and has no conflict markers. Rewrite shared notes (HANDOFF.md, doc/README.md, CHANGELOG.md) for the combined state rather than keeping both texts. Run the cross_review/slop_check the resolved files need, then call git_integrate with action continue. To give up, call git_integrate with action abort. Do not run git rebase, merge, add or commit yourself.",
  ];
  return {
    content: [{ type: "text" as const, text: lines.join("\n") }],
    details: {
      ok: false, stage: "conflict", branch: state.branch, remote: state.remote, upstreamRef: `refs/heads/${state.target}`,
      conflicts: paths.map((path) => ({ path, kind: conflicts.get(path) })), replaying: { sha, subject, body: body?.trim() ?? "" },
      targetCommits, step,
    },
  };
}

function screenChecks(checks: string[], root: string): void {
  for (const command of checks) {
    if (!command.trim()) throw new IntegrateRefusal("preflight", "checks must not contain an empty command.", "finalize-checks");
    const reason = matchBlockedCommand(command, { cwd: root, isSessionRepository: () => true });
    if (reason) throw new IntegrateRefusal("preflight", `check command refused by the command guard: ${command} (${reason})`, "command-guard");
  }
}

async function runChecks(repo: Repo, checks: string[]): Promise<{ command: string; seconds: number }[]> {
  const ran: { command: string; seconds: number }[] = [];
  for (const command of checks) {
    const started = performance.now();
    const [shell, args] = process.platform === "win32" ? [powerShell, ["-NoProfile", "-Command", command]] : ["bash", ["-c", command]];
    const out = await run(shell, args, repo.root, { signal: repo.signal, timeoutMs: CHECK_TIMEOUT_MS, env: process.env, group: true });
    const seconds = Math.round((performance.now() - started) / 100) / 10;
    if (out.code !== 0) {
      const tail = `${out.stdout}${out.stderr ? `\n${out.stderr}` : ""}`.trim().split(/\r?\n/).slice(-30).join("\n").slice(-4000);
      throw new IntegrateFailure("checks", `\`${command}\` exited ${out.code} after ${seconds}s on the rebased branch; nothing was pushed. Fix it with a new commit on this branch (git_finalize), then call git_integrate again.\n${tail}`);
    }
    ran.push({ command, seconds });
  }
  return ran;
}

/**
 * rebase로 바뀐 세션 브랜치를 그 원격 브랜치(git_finalize가 게시한 upstream)에도 맞춘다. 다음 git_finalize의 ancestry 확인이
 * 옛 원격 tip 때문에 막히지 않게 하려는 것이다. 원격 tip이 시작 때 HEAD의 조상일 때만(=세션이 올린 것뿐일 때만) lease로 바꾼다.
 */
async function syncSessionBranch(repo: Repo, state: State, tip: string): Promise<string> {
  // 세션 브랜치 자신의 원격 사본(같은 이름, git_finalize가 처음 push하며 거는 upstream)만 맞춘다. 다른 브랜치를 따라가면 손대지 않는다.
  const own = `refs/heads/${state.branch}`;
  const merge = (await git(repo, ["config", "--get", `branch.${state.branch}.merge`])).stdout.trim();
  if (merge !== own) return merge ? `the session branch tracks ${merge}, not its own ${own}; left unchanged` : "the session branch has no upstream";
  const head = await gitOk(repo, "branch-sync", ["rev-parse", "HEAD"]);
  if (head !== tip) return `HEAD is ${head}, not the rebased ${tip}; the remote copy was left unchanged`;
  const branchRemote = (await git(repo, ["config", "--get", `branch.${state.branch}.remote`])).stdout.trim() || state.remote;
  const line = await git(repo, ["ls-remote", "--refs", branchRemote, merge]);
  const remoteSha = line.stdout.trim().split(/\s+/)[0] ?? "";
  if (line.code !== 0 || !remoteSha) return `${branchRemote} ${merge} was not found`;
  if (remoteSha === head) return `${branchRemote} ${merge} already matches`;
  if (!(await isAncestor(repo, remoteSha, state.origHead))) return `${branchRemote} ${merge} has commits this worktree did not start from; left unchanged`;
  const pushed = await git(repo, ["push", `--force-with-lease=${merge}:${remoteSha}`, branchRemote, `${head}:${merge}`]);
  return pushed.code === 0 ? `updated ${branchRemote} ${merge} to ${head}` : `could not update ${branchRemote} ${merge}: ${(pushed.stderr || pushed.stdout).trim()}`;
}

/** 게시 뒤 지우는 세션 브랜치: `wt/<topic>`이되 아침 보고가 읽는 야간 브랜치(`wt/nightly-*`, 보통 `wt/nightly-YYYYMMDD`)는 뺀다. */
const nightlyBranch = (branch: string) => branch.startsWith("wt/nightly-");
const retirableBranch = (branch: string) => branch.startsWith("wt/") && !nightlyBranch(branch);

/**
 * 원격 사본이 이 worktree의 옛 커밋이고 그 작업이 게시한 커밋에 모두 들어 있는가. 앞선 git_integrate가 rebase만 마치고 멈추면
 * 다음 실행의 origHead는 이미 rebase된 커밋이라 옛 원격 tip이 조상으로 잡히지 않는다. 그때는 이 로컬 브랜치의 tip이었고(reflog),
 * 커밋마다 같은 변경이 게시됐고(git cherry), 합쳐도 게시한 트리가 그대로일 때만(merge-tree) 세션의 것으로 본다. git cherry만으로는
 * 공백만 다른 변경을 같다고 보므로 부족하다. git cherry가 건너뛰는 merge가 섞였거나 확인하지 못하면 아니다.
 */
async function isPublishedOldTip(repo: Repo, state: State, remoteSha: string, pushed: string): Promise<boolean> {
  const tips = await git(repo, ["log", "-g", "--format=%H", `refs/heads/${state.branch}`, "--"]);
  if (tips.code !== 0 || !tips.stdout.split("\n").includes(remoteSha)) return false;
  const merges = await git(repo, ["rev-list", "--merges", "--max-count=1", `${pushed}..${remoteSha}`]);
  if (merges.code !== 0 || merges.stdout.trim()) return false;
  const missing = await git(repo, ["cherry", pushed, remoteSha]);
  if (missing.code !== 0 || /^\+/m.test(missing.stdout)) return false;
  const tree = await git(repo, ["rev-parse", "--verify", `${pushed}^{tree}`]);
  const merged = await git(repo, ["merge-tree", "--write-tree", pushed, remoteSha]);
  return tree.code === 0 && merged.code === 0 && merged.stdout.trim() === tree.stdout.trim();
}

/**
 * 대상에 게시를 마친 `wt/<topic>` 세션 브랜치의 원격 사본을 지운다(2026-11-06 사용자 결정: 병합된 원격 `wt/*`가 게시마다 하나씩
 * 남았다). `wt/nightly-YYYYMMDD`는 각 PC의 아침 보고가 읽으므로 야간 정리의 보존 기간에 맡기고 지금처럼 맞추기만 한다. 원격 tip이
 * 이 worktree가 시작한 HEAD나 게시한 커밋의 조상이거나 이미 게시된 옛 tip일 때만(=다른 곳에서 올린 커밋이 없을 때만) lease를 걸고 지운다.
 * `gone`은 원격 사본이 이제 없는가(지웠거나 처음부터 없었다)다. 로컬 브랜치는 그때만 정리한다. `deleted`는 이번에 지웠는가다.
 */
async function retireSessionBranch(repo: Repo, state: State, pushed: string): Promise<{ note: string; gone: boolean; deleted?: boolean }> {
  if (!retirableBranch(state.branch)) return { note: await syncSessionBranch(repo, state, pushed), gone: false };
  const own = `refs/heads/${state.branch}`;
  const merge = (await git(repo, ["config", "--get", `branch.${state.branch}.merge`])).stdout.trim();
  if (merge && merge !== own) return { note: `the session branch tracks ${merge}, not its own ${own}; left unchanged`, gone: false };
  if (!merge) {
    // upstream 없이 같은 이름으로 올려 둔 사본은 이 worktree의 것인지 모르므로 지우지 않는다(로컬도 남긴다).
    const probe = await git(repo, ["ls-remote", "--refs", state.remote, own]);
    const absent = probe.code === 0 && !probe.stdout.trim();
    return { note: absent ? "the session branch has no upstream and no remote copy" : `the session branch has no upstream; ${state.remote} ${own} was left unchanged`, gone: absent };
  }
  const branchRemote = (await git(repo, ["config", "--get", `branch.${state.branch}.remote`])).stdout.trim() || state.remote;
  const line = await git(repo, ["ls-remote", "--refs", branchRemote, merge]);
  const remoteSha = line.stdout.trim().split(/\s+/)[0] ?? "";
  if (line.code !== 0) return { note: `could not read ${branchRemote} ${merge}: ${(line.stderr || line.stdout).trim()}`, gone: false };
  if (!remoteSha) return { note: `${branchRemote} ${merge} was not found`, gone: true };
  if (!(await isAncestor(repo, remoteSha, pushed)) && !(await isAncestor(repo, remoteSha, state.origHead)) && !(await isPublishedOldTip(repo, state, remoteSha, pushed))) {
    return { note: `${branchRemote} ${merge} has commits this worktree did not start from; left unchanged`, gone: false };
  }
  const deleted = await git(repo, ["push", `--force-with-lease=${merge}:${remoteSha}`, branchRemote, `:${merge}`]);
  return deleted.code === 0
    ? { note: `deleted ${branchRemote} ${merge} (its work is in ${state.target})`, gone: true, deleted: true }
    : { note: `could not delete ${branchRemote} ${merge}: ${(deleted.stderr || deleted.stdout).trim()}`, gone: false };
}

interface Retired { branch: string; tip: string }

const retiredPath = async (cwd: string, signal?: AbortSignal) => {
  const out = await run("git", ["rev-parse", "--path-format=absolute", "--git-path", RETIRED_FILE], cwd, { signal, timeoutMs: GIT_TIMEOUT_MS });
  return out.code === 0 ? out.stdout.trim() : undefined;
};

/**
 * 원격 사본이 없어진 세션 브랜치의 로컬 브랜치도 지운다(2026-11-14 사용자 요구 「메인에합치고 원격정리하면 로컬브랜치도같이안보이게」:
 * GitHub Desktop이 로컬 브랜치를 모두 보여 줘 끝난 wt 브랜치가 남았다). 세션은 이 worktree에서 계속 돌 수 있으므로 폴더는 두고
 * HEAD만 떼어 낸다. `git branch -d`는 쓰지 않는다: upstream이 지워진 뒤에는 HEAD를 기준으로 병합 여부를 보는데 떼어 낸 HEAD가 곧
 * 그 tip이라 늘 통과하고, `branch.<이름>.*` 설정(CUELO 자동 worktree의 정리 소유 기록 포함)까지 지운다. 그래서 tip이 게시한 커밋의
 * 조상인지 직접 보고, 그 tip일 때만 ref를 지운다(`update-ref -d <ref> <tip>`). 설정은 남아 다시 붙일 때와 CUELO 정리가 쓴다.
 */
async function retireLocalBranch(repo: Repo, state: State, pushed: string): Promise<string> {
  const ref = `refs/heads/${state.branch}`;
  if ((await git(repo, ["symbolic-ref", "-q", "HEAD"])).stdout.trim() !== ref) return `the local branch was kept: HEAD is not on ${state.branch}`;
  const tip = await gitOk(repo, "branch-retire", ["rev-parse", ref]);
  if (!(await isAncestor(repo, tip, pushed))) return `the local branch was kept: ${state.branch} (${tip}) has commits that are not in ${state.target}`;
  const marker = await retiredPath(repo.root, repo.signal);
  if (!marker) return "the local branch was kept: the worktree's git path could not be resolved";
  // 다시 붙일 단서를 먼저 남긴다. 그 뒤 단계가 실패하면 브랜치로 되돌리고 기록을 지운다.
  try {
    await writeFile(marker, `${JSON.stringify({ branch: state.branch, tip } satisfies Retired)}\n`, "utf8");
  } catch (error) {
    return `the local branch was kept: could not write ${marker}: ${error instanceof Error ? error.message : String(error)}`;
  }
  // 같은 커밋에서 HEAD만 떼고 붙이므로 작업 트리·index는 그대로다. checkout 대신 hook을 돌리지 않는 plumbing을 써서, hook 실패가
  // "HEAD가 바뀌었는데 실패로 보이는" 상태를 만들지 않게 한다(종료 코드가 곧 HEAD·ref의 상태다).
  const detached = await git(repo, ["update-ref", "--no-deref", "-m", "git_integrate: detach after publishing", "HEAD", tip]);
  if (detached.code !== 0) {
    await rm(marker, { force: true });
    return `the local branch was kept: git update-ref --no-deref HEAD exited ${detached.code}: ${(detached.stderr || detached.stdout).trim()}`;
  }
  const deleted = await git(repo, ["update-ref", "-d", ref, tip]);
  if (deleted.code !== 0) {
    const back = await git(repo, ["symbolic-ref", "-m", "git_integrate: keep the session branch", "HEAD", ref]);
    if (back.code === 0) await rm(marker, { force: true });
    return `the local branch was kept: git update-ref -d exited ${deleted.code}: ${(deleted.stderr || deleted.stdout).trim()}`
      + (back.code === 0 ? "" : `; HEAD stays detached at ${tip} and git_finalize or git_integrate re-attaches ${state.branch}`);
  }
  return `removed the local branch ${state.branch}; this worktree stays at ${tip} with a detached HEAD (git_finalize and git_integrate re-create the branch here when you continue)`;
}

/**
 * git_integrate가 로컬 세션 브랜치를 지운 worktree에서 다시 작업하면 같은 이름의 브랜치를 HEAD에 다시 만든다(작업 파일은 그대로).
 * HEAD가 떼어 낸 tip에서 이어진 경우만이다. 브랜치에 있거나 기록이 없으면 아무것도 하지 않는다(`none`). `unchanged`는 HEAD가 그
 * tip 그대로여서(=게시할 새 커밋이 없다) `keepWhenUnchanged`로 다시 만들지 않은 경우다.
 */
export async function reattachRetiredBranch(cwd: string, options: { signal?: AbortSignal; keepWhenUnchanged?: boolean } = {}): Promise<{ status: "none" | "attached" | "unchanged" | "blocked"; note?: string; branch?: string }> {
  const probe = (args: string[]) => run("git", args, cwd, { signal: options.signal, timeoutMs: GIT_TIMEOUT_MS });
  const branchStatus = await probe(["symbolic-ref", "-q", "HEAD"]);
  if (branchStatus.code === 0) return { status: "none" };
  if (branchStatus.code !== 1) throw new IntegrateFailure("branch-reattach", branchStatus.stderr.trim() || `git symbolic-ref exited ${branchStatus.code}`);
  const marker = await retiredPath(cwd, options.signal);
  if (!marker) throw new IntegrateFailure("branch-reattach", "could not resolve the retired branch record path");
  const raw = await readFile(marker, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (raw === undefined) return { status: "none" };
  const recorded = JSON.parse(raw) as Retired;
  if (typeof recorded?.branch !== "string" || typeof recorded.tip !== "string") {
    throw new IntegrateFailure("branch-reattach", `invalid retired branch record at ${marker}`);
  }
  const { branch, tip } = recorded;
  if (!branch.startsWith("wt/") || (await probe(["check-ref-format", "--branch", branch])).code !== 0) return { status: "blocked", note: `the retired branch record names ${JSON.stringify(branch)}; HEAD was left detached` };
  const current = await probe(["rev-parse", "--verify", "HEAD"]);
  if (current.code !== 0) throw new IntegrateFailure("branch-reattach", current.stderr.trim() || `git rev-parse exited ${current.code}`);
  const head = current.stdout.trim();
  if (head === tip && options.keepWhenUnchanged) return { status: "unchanged", branch, note: `HEAD is still the retired ${branch} tip ${tip}, which is already published` };
  const ancestry = await probe(["merge-base", "--is-ancestor", tip, head]);
  if (ancestry.code === 1) return { status: "blocked", branch, note: `HEAD ${head} does not continue the retired ${branch} tip ${tip}; check out a branch first` };
  if (ancestry.code !== 0) throw new IntegrateFailure("branch-reattach", ancestry.stderr.trim() || `git merge-base exited ${ancestry.code}`);
  // 작업 파일과 index는 그대로 두고 ref만 만든다. 빈 옛 값은 "아직 없을 때만 만든다"이고, HEAD 붙이기도 hook을 돌리지 않는다.
  options.signal?.throwIfAborted();
  const update = (args: string[]) => run("git", args, cwd, { timeoutMs: GIT_TIMEOUT_MS });
  const created = await update(["update-ref", "-m", "git_integrate: re-create the retired session branch", `refs/heads/${branch}`, head, ""]);
  if (created.code !== 0) throw new IntegrateFailure("branch-reattach", `could not re-create ${branch}: ${(created.stderr || created.stdout).trim()}`);
  const attached = await update(["symbolic-ref", "-m", "git_integrate: re-attach the session branch", "HEAD", `refs/heads/${branch}`]);
  if (attached.code !== 0) {
    const undone = await update(["update-ref", "-d", `refs/heads/${branch}`, head]);
    throw new IntegrateFailure("branch-reattach", `could not attach HEAD to ${branch}: ${(attached.stderr || attached.stdout).trim()}`
      + (undone.code === 0 ? "; the new branch was rolled back" : `; could not roll back ${branch} at ${head}: ${(undone.stderr || undone.stdout).trim()}`));
  }
  await rm(marker, { force: true });
  options.signal?.throwIfAborted();
  return { status: "attached", branch, note: `re-created ${branch} at ${head} (git_integrate had removed it after publishing)` };
}

async function hasGitLock(dir: string): Promise<boolean> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.endsWith(".lock") || (entry.isDirectory() && await hasGitLock(join(dir, entry.name)))) return true;
  }
  return false;
}

// Standalone profiles cannot import the app. Match lib/repo-sync/busy-files.ts on disk.
async function checkoutActivity(root: string) {
  const dir = join(getAgentDir(), "cuelo-busy-cwds");
  let names: string[];
  try { names = await readdir(dir); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    return "unknown-idle";
  }
  let unresolved = false;
  for (const name of names) {
    if (!/^\d+(?:-\d+)?\.json$/.test(name)) continue;
    let file;
    try {
      file = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = await file.stat();
      if (!info.isFile() || (info.mode & 0o777) !== 0o600 || (process.getuid && info.uid !== process.getuid())) continue;
      const s = JSON.parse(await file.readFile("utf8"));
      const age = Date.now() - s.writtenAt;
      const absolute = (p: unknown) => typeof p === "string" && p.startsWith("/");
      if (!Number.isInteger(s.pid) || s.pid <= 0 || !(s.port === null || (Number.isInteger(s.port) && s.port > 0 && s.port <= 65535)) ||
        name !== (s.port === null ? `${s.pid}.json` : `${s.port}-${s.pid}.json`) ||
        !Number.isFinite(s.writtenAt) || age < 0 || age >= 120_000 ||
        !Array.isArray(s.cwds) || !s.cwds.every(absolute) || !absolute(s.appDir) ||
        !Number.isInteger(s.unresolved) || s.unresolved < 0) continue;
      try { process.kill(s.pid, 0); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EPERM") continue;
      }
      if (s.cwds.some((cwd: string) => {
        const rel = relative(root, cwd);
        return rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep);
      })) return "busy";
      unresolved ||= s.unresolved > 0;
    } catch (error) {
      if (!(error instanceof SyntaxError) && !["ENOENT", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return "unknown-idle";
    } finally { await file?.close(); }
  }
  return unresolved ? "unknown-idle" : undefined;
}

// Only advance a clean, idle checkout to the exact commit verified on the remote.
async function followMainCheckout(repo: Repo, state: State, pushed: string) {
  const blocked = (note: string) => ({ synced: false, note });
  // -z: 탭·줄바꿈 같은 문자가 든 경로를 git이 따옴표로 감싸 바꾸지 않게 NUL 구분 출력으로 읽는다. 첫 빈 필드까지가 첫 항목(메인 체크아웃)이다.
  const listed = await git(repo, ["worktree", "list", "--porcelain", "-z"]);
  if (listed.code !== 0) return blocked(`could not list worktrees: ${(listed.stderr || listed.stdout).trim()}`);
  const fields = listed.stdout.split("\0");
  const main = fields.slice(0, Math.max(0, fields.indexOf("")));
  const path = main.find((field) => field.startsWith("worktree "))?.slice("worktree ".length);
  if (!path || main.includes("bare")) return blocked("the repository has no main checkout");
  const branch = main.find((field) => field.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length);
  if (branch !== state.target) return blocked(`${path} is on ${branch ?? "a detached HEAD"}, not ${state.target}; left unchanged`);
  const root = await realpath(path);
  const runMain = (...args: string[]) => gitOk(repo, "main-checkout", ["-C", path, "-c", "core.hooksPath=/dev/null", ...args]);
  const onTarget = async () => await runMain("symbolic-ref", "-q", "HEAD") === `refs/heads/${state.target}`;
  const safety = async () => {
    if (await hasGitLock(repo.commonDir)) return "git-lock";
    const activity = await checkoutActivity(root);
    if (activity) return activity;
    if (await runMain("--no-optional-locks", "status", "--porcelain", "--untracked-files=no")) return "dirty";
    if (!await onTarget()) return "other-branch";
  };
  const first = await safety();
  if (first) return blocked(`${path}: ${first}`);
  const head = await runMain("rev-parse", "HEAD");
  if (head === pushed) return { synced: true, note: `${path}: already up to date` };
  if (!await isAncestor(repo, head, pushed)) {
    return blocked(`${path}: ${await isAncestor(repo, pushed, head) ? "ahead" : "diverged"}`);
  }
  const count = await runMain("rev-list", "--count", `${head}..${pushed}`);
  const again = await safety();
  if (again) return blocked(`${path}: ${again}`);
  if (await runMain("rev-parse", "HEAD") !== head) return blocked(`${path}: HEAD changed`);
  await runMain("-c", "merge.autoStash=false", "merge", "--ff-only", "--no-overwrite-ignore", "--no-edit", pushed);
  if (!await onTarget() || !await isAncestor(repo, pushed, await runMain("rev-parse", "HEAD"))) {
    return blocked(`${path}: could not verify ${pushed} on ${state.target}`);
  }
  return { synced: true, note: `fast-forwarded ${path} by ${count} commit(s)` };
}

async function ensureCleanTracked(repo: Repo, stage: string): Promise<void> {
  const dirty = await gitOk(repo, stage, ["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=no"]);
  if (!dirty) return;
  const detail = `tracked changes are present:\n${dirty}`;
  if (stage === "preflight") throw new IntegrateRefusal(stage, detail, "index-preflight");
  throw new IntegrateFailure(stage, detail);
}

/**
 * 차례를 기다리는 동안 이 worktree가 바뀌었으면(브랜치 전환, 새 커밋이나 reset, 추적 파일 수정, 새로 시작된 rebase) 기다리기 전에
 * 읽은 시작점으로 rebase하거나 게시하지 않는다. 차례를 잡은 직후, 첫 fetch와 rebase보다 먼저 부른다.
 */
async function ensureUnchangedSinceWait(repo: Repo, branch: string, head: string): Promise<void> {
  const changed = (found: string) => new IntegrateRefusal("preflight", `the worktree changed while waiting for the local git_integrate turn (expected refs/heads/${branch} at ${head}; found ${found}); nothing was rebased or pushed. Call git_integrate again.`, "repository");
  if (await rebaseInProgress(repo)) throw changed("a rebase in progress");
  const ref = (await git(repo, ["symbolic-ref", "-q", "HEAD"])).stdout.trim();
  const now = await gitOk(repo, "preflight", ["rev-parse", "HEAD"]);
  if (ref !== `refs/heads/${branch}` || now !== head) throw changed(`${ref || "a detached HEAD"} at ${now}`);
  await ensureCleanTracked(repo, "preflight");
}

type ConfiguredChecksOptions = { sessionManager?: CustomToolContext["sessionManager"]; sessionRuns: readonly SessionRun[]; waiver?: string; reviewWaiver?: string;
  forTarget: (state: State, head: string) => AuthorizeWaiver; startJob?: StartVmJob };

export function needsIntegrationCheck(paths: readonly string[], configuredCount: number, commands: readonly string[]): boolean {
  if (configuredCount > 0 || !paths.some(path => !/\.(?:md|markdown|rst|adoc|txt|pdf|docx?|odt|rtf)$/i.test(path) ||
    /(?:^|\/)(?:CMakeLists|requirements(?:-[^/]+)?|constraints(?:-[^/]+)?)\.txt$/i.test(path))) return false;
  // Only a directly invoked check can discharge the requirement; arbitrary shell scripts belong in the repository's configured checks.
  return !commands.some(command => /^[\w./:@=+ -]+$/.test(command) && isCheckCommand(command));
}

/** 셸이 풀 것도, 바깥 경로나 서버 주소도 없는 낱말. 그런 것을 적은 검사는 통합본을 검사한다고 볼 수 없다. */
const OWN_WORD = /^(?![/~])(?!.*(?:(?:^|[/=])\.\.(?:\/|$)|:\/\/|:\d{2,5}(?:\/|$)))[\w./:@=+-]+$/;

/**
 * `path`의 실제 위치가 worktree 안이고, 그 안에 받아 둔 다른 저장소가 아니다. 아직 없는 파일은 그 폴더로 본다.
 * `folders`를 주면 이미 있는 `path`는 그 폴더이거나 그 폴더 바로 아래의 파일이어야 한다.
 */
function inOwnTree(root: string, path: string, folders?: ReadonlySet<string>): boolean {
  let stats: ReturnType<typeof statSync> | undefined;
  try {
    stats = statSync(path, { throwIfNoEntry: false });
  } catch {
    // ENOTDIR·ENAMETOOLONG·ELOOP 등은 existsSync처럼 없는 경로로 본다. 아래의 폴더 검사는 그대로 한다.
  }
  const found = stats ? path : existsSync(dirname(path)) ? dirname(path) : undefined;
  const real = found ? realpathSync(found) : path;
  // 파일 아래에는 `.git`이 없으므로 그 폴더부터 본다.
  const from = stats && !stats.isDirectory() ? dirname(real) : real;
  if (folders && stats && !folders.has(relative(root, from))) return false;
  for (let at = from; at !== root; at = dirname(at)) {
    if (at === dirname(at) || existsSync(join(at, ".git"))) return false;
  }
  return true;
}

/** 값이 검사가 도는 폴더인 옵션. */
const RUN_FOLDER = /^(?:-C|--cwd|--dir|--directory|--prefix)$/;

/**
 * 이 세션이 worktree에서 마지막으로 돌린 서로 다른 검사 세 개까지. 실패로 끝난 것은 뺀다. 게시의 근거는 이 기록이 아니라 통합본에서 다시 돌린 결과다.
 * 검사가 도는 폴더는 `folders`(통합본의 폴더)에 있어야 한다. worktree 안에 복사해 둔 다른 프로젝트에서 돌린 검사일 수 있다.
 * 인자로 적은 파일·폴더도 그렇다. `=` 없는 옵션 바로 뒤의 낱말은 옵션 값(산출물 폴더 등)과 구분할 수 없어 보지 않는다.
 */
export function sessionChecks(runs: readonly SessionRun[], root: string, folders: ReadonlySet<string>): string[] {
  const latest = new Map<string, boolean>();
  // 검사들은 대개 같은 폴더에서 돌아, 이 호출 안에서는 폴더마다 한 번만 확인한다.
  const checked = new Map<string, boolean>();
  const runsIn = (path: string) => {
    let ok = checked.get(path);
    if (ok === undefined) checked.set(path, ok = folders.has(relative(root, path)) && inOwnTree(root, path));
    return ok;
  };
  for (const run of runs) {
    if (run.tool !== "bash" || !run.dirs || run.exitCode === undefined) continue;
    for (const { words, task, dir } of invokedChecks(run.command, run.dirs[0])) {
      if (dir === undefined || !runsIn(dir) || !words.every((word) => OWN_WORD.test(word))) continue;
      const own = words.slice(1).every((word, index) => {
        const cut = word.indexOf("=");
        const path = resolve(dir, word.slice(cut + 1));
        const before = words[index]!;
        if (RUN_FOLDER.test(cut < 0 ? before : word.slice(0, cut))) return runsIn(path);
        if (word === task) return true;
        const argument = !word.startsWith("-") && (before === "--" || !/^-[^=]*$/.test(before));
        return inOwnTree(root, path, argument ? folders : undefined);
      });
      if (!own) continue;
      const at = relative(root, dir);
      const command = `${at && `cd ${shellArg(at)} && `}${words.join(" ")}`;
      latest.delete(command);
      latest.set(command, run.exitCode === 0);
    }
  }
  return [...latest].flatMap(([command, ended]) =>
    ended && !matchBlockedCommand(command, { cwd: root, isSessionRepository: () => true }) ? [command] : []).slice(-3);
}

/**
 * Linux에서 빌드할 수 없는 프로젝트는 vm_build가 남긴 통과 기록으로 통합 검사를 대신한다. 같은 저장소(git common dir)에서
 * 검사할 커밋과 git 트리가 똑같은 내용을 빌드한 기록만 받는다. 없으면 무엇을 다시 빌드할지 담은 거절 문구를 만든다.
 */
async function vmBuildEvidence(repo: Repo, state: State, tested: string): Promise<{ record: VmBuildRecord } | { refusal: string }> {
  const tree = await gitOk(repo, "finalize-checks", ["rev-parse", "--verify", `${tested}^{tree}`]);
  const records = await readVmBuildRecords(vmBuildLedgerPath(), repo.commonDir);
  const record = records.findLast((item) => item.tree === tree);
  if (record) return { record };
  const startTree = await gitOk(repo, "finalize-checks", ["rev-parse", "--verify", `${state.origHead}^{tree}`]);
  const builtStart = records.some((item) => item.tree === startTree);
  const project = records.at(-1)?.project ?? "<repo-relative .sln/.vbproj>";
  const where = `vm_build with revision ${tested} and project ${JSON.stringify(project)} from this worktree`
    + (tested === state.origHead
      ? ` (the current commit of ${state.branch}; the rebase onto ${state.target} changed nothing)`
      : ` (the rebased commit of ${state.branch}; it stays saved at refs/cuelo/integrate-failed/${state.branch}/${tested})`);
  return {
    refusal: "The integrated range includes code or configuration. Supply a direct test, lint, build or typecheck command, an applicable repository-configured check, "
      + `or a passing vm_build of the integrated tree ${tree}.`
      + (builtStart ? ` The recorded vm_build passed for ${state.branch} at ${state.origHead}, but rebasing onto ${state.target} (${state.onto}) changed the tree.` : "")
      + ` Run ${where}, then call git_integrate again.`,
  };
}

/** 통합 검사 의무를 건너뛰는 요청은 finalize-checks 설정 검사 waiver와 같이 사유가 있으면 통과한다(2026-12-05 사용자 결정, 확인 창 없음). 사유가 없으면 거절한다. */
async function confirmIntegrationWaiver(repo: Repo, authorize: AuthorizeWaiver, reason: string, paths: readonly string[], tested: string): Promise<void> {
  const entries = await gitOk(repo, "finalize-checks", ["--literal-pathspecs", "ls-tree", "--full-tree", "-z", tested, "--", ...paths]);
  const fingerprints = new Map<string, string>();
  for (const entry of entries.split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab >= 0) fingerprints.set(entry.slice(tab + 1), entry.slice(0, tab));
  }
  repo.signal?.throwIfAborted();
  let confirmed: boolean;
  try {
    confirmed = await authorize({ gate: "finalize-checks", root: repo.root, reason,
      files: paths.map((path) => ({ path, fingerprint: fingerprints.get(path) ?? "deleted" })),
      checks: ["integration check: no direct check, configured check or vm_build record for this tree"] });
  } catch (cause) {
    throw new FinalizeChecksRefusal("Could not confirm the integration-check waiver.", { cause });
  }
  repo.signal?.throwIfAborted();
  if (confirmed !== true) throw new FinalizeChecksRefusal("The integration-check waiver needs a stated reason.");
  if ((await gitOk(repo, "finalize-checks", ["rev-parse", "HEAD"])) !== tested) throw new FinalizeChecksRefusal("The candidate changed during waiver confirmation.");
}

async function restoreAfterConfiguredFailure(repo: Repo, state: State, tested: string, untrackedBefore?: string): Promise<{ restored: boolean; note: string }> {
  // Finish rollback even when cancellation stopped the checks.
  const rollback = { ...repo, signal: undefined };
  const ref = `refs/cuelo/integrate-failed/${state.branch}/${tested}`;
  const stage = "finalize-checks rollback";
  let saved = `Tested commit: ${tested}.`;
  try {
    if (tested !== state.origHead) {
      await gitOk(rollback, stage, ["update-ref", ref, tested]);
      saved = `Rebased commit ${tested} is saved at ${ref}.`;
    }
    const branch = await gitOk(rollback, stage, ["symbolic-ref", "-q", "HEAD"]);
    const head = await gitOk(rollback, stage, ["rev-parse", "HEAD"]);
    if (branch !== `refs/heads/${state.branch}` || head !== tested || await rebaseInProgress(rollback)) {
      return { restored: false, note: `${saved} Branch or HEAD changed during the checks; left the worktree unchanged.` };
    }
    await ensureCleanTracked(rollback, stage);
    const indexFlags = await gitOk(rollback, stage, ["ls-files", "-v", "-z"]);
    if (/(?:^|\0)[Sa-z] /.test(indexFlags)) {
      return { restored: false, note: `${saved} The index hides tracked paths; left the worktree unchanged because rollback could not be verified.` };
    }
    if (untrackedBefore !== undefined && untrackedBefore !== await gitOk(rollback, stage, ["ls-files", "--others", "--exclude-standard", "-z"])) {
      return { restored: false, note: `${saved} The untracked file list changed during the checks; left the worktree unchanged.` };
    }
    if (tested === state.origHead) return { restored: true, note: `No rebase rollback was needed; the starting commit was ${tested}.` };
    await gitOk(rollback, stage, ["reset", "--keep", state.origHead]);
    if ((await gitOk(rollback, stage, ["rev-parse", "HEAD"])) !== state.origHead ||
        (await gitOk(rollback, stage, ["symbolic-ref", "-q", "HEAD"])) !== `refs/heads/${state.branch}`) {
      throw new Error(`HEAD did not return to ${state.origHead}`);
    }
    await ensureCleanTracked(rollback, stage);
    return { restored: true, note: `${saved} Restored ${state.branch} to ${state.origHead}; fix the check and start git_integrate again.` };
  } catch (error) {
    return { restored: false, note: `${saved} Could not restore ${state.branch} to ${state.origHead}; no remote refs changed. ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * 움직인 대상(tip) 위로 다시 rebase한다. 다시 rebase한 실행은 이동으로 센다(abort가 시작 전 HEAD까지 되돌리는 근거).
 * 이동이 MAX_TARGET_MOVES를 넘으면 rebase된 브랜치(head)를 두고 실패로 멈춘다.
 */
async function replayOntoMoved(repo: Repo, state: State, head: string, tip: string): Promise<StepResult | ConflictStop> {
  state.moves += 1;
  if (state.moves > MAX_TARGET_MOVES) {
    const note = await syncSessionBranch(repo, state, head).catch((syncError) => `branch sync failed: ${String(syncError)}`);
    await clearState(repo);
    throw new IntegrateFailure("target-moved", `${state.remote} refs/heads/${state.target} moved ${state.moves} times while publishing (now ${tip}); the branch is left rebased on ${state.onto} and nothing was pushed. Call git_integrate again. Session branch: ${note}.`);
  }
  return startRebase(repo, state, tip);
}

/**
 * rebase가 끝난 브랜치를 검사하고 잠금 안에서 게시한다. 대상이 그새 움직였으면 다시 rebase한다. 차례 안에서만 부른다.
 * `refresh`면 검사 전에 대상을 다시 받아 움직였으면 먼저 rebase한다(멈춘 충돌을 푸는 동안 낡은 기준을 검사하지 않게).
 */
async function checkAndPublish(repo: Repo, state: State, configured: ConfiguredChecksOptions, canRefuse: boolean, turn: { waitedSeconds: number; refresh: boolean }) {
  if (turn.refresh) {
    const tip = await withLock(repo, state.remote, `refs/heads/${state.target}`, (locked) => fetchTarget(locked, state));
    if (tip !== state.onto) {
      const replay = await replayOntoMoved(repo, state, await gitOk(repo, "rebase", ["rev-parse", "HEAD"]), tip);
      if (!replay.done) return conflictResult(repo, state, replay.conflicts);
    }
  }
  let reused = false;
  for (;;) {
    const tested = await gitOk(repo, "checks", ["rev-parse", "HEAD"]);
    const authorizeWaiver = configured.forTarget(state, tested);
    let finalizeChecks: FinalizeChecksResult | undefined;
    let vmBuild: VmBuildRecord | undefined;
    let integrationWaiver: string | undefined;
    let untrackedBefore: string | undefined;
    let stage = "cross-review";
    try {
      // gitOk는 출력을 trim하므로 공백으로 시작하는 첫 경로가 깎인다. NUL 구분 목록은 그대로 읽는다.
      const listed = await git(repo, ["diff", "--name-only", "-z", "--no-renames", state.onto, tested]);
      if (listed.code !== 0) throw new IntegrateFailure("checks", `git diff --name-only exited ${listed.code}: ${(listed.stderr || listed.stdout).trim()}`);
      const changed = listed.stdout.split("\0").filter(Boolean);
      await runGate({ cwd: repo.root, files: [], committedRange: { baseSha: state.onto, headSha: tested },
        ledgerPath: ledgerPath(), exec: spawnExec(repo.signal), waiver: configured.reviewWaiver, authorizeWaiver,
        sessionRuns: configured.sessionRuns });
      stage = "finalize-checks";
      finalizeChecks = await runFinalizeChecks({
        root: repo.root, signal: repo.signal, sessionManager: configured.sessionManager, waiver: configured.waiver, authorizeWaiver,
        configBase: state.onto, configHead: tested, files: changed,
        // The fetched target tip is the trusted policy source; the rebased commit itself is the remote candidate.
        remoteTarget: { remote: state.remote, branch: state.target, trustedBase: state.onto },
        authorize: async () => {
          await ensureCleanTracked(repo, "finalize-checks");
          untrackedBefore = await gitOk(repo, "finalize-checks", ["ls-files", "--others", "--exclude-standard", "-z"]);
        },
      });
      if (!finalizeChecks?.waiver && needsIntegrationCheck(changed, finalizeChecks?.checks.length ?? 0, state.checks)) {
        const evidence = await vmBuildEvidence(repo, state, tested);
        if ("record" in evidence) vmBuild = evidence.record;
        else if (configured.waiver?.trim()) {
          integrationWaiver = configured.waiver.trim();
          await confirmIntegrationWaiver(repo, authorizeWaiver, integrationWaiver, changed, tested);
        } else {
          const folders = await gitOk(repo, "finalize-checks", ["ls-tree", "-r", "-d", "--name-only", "-z", "--full-tree", tested]);
          const passed = sessionChecks(configured.sessionRuns, repo.root, new Set(["", ...folders.split("\0")]));
          if (passed.length === 0) throw new FinalizeChecksRefusal(evidence.refusal);
          reused = true;
          state.checks = [...new Set([...state.checks, ...passed])];
        }
      }
      if (finalizeChecks && !finalizeChecks.waiver) {
        if ((await gitOk(repo, "finalize-checks", ["rev-parse", "HEAD"])) !== tested) throw new Error(`the checks moved HEAD from ${tested}`);
        await ensureCleanTracked(repo, "finalize-checks");
      }
    } catch (error) {
      const recovery = await restoreAfterConfiguredFailure(repo, state, tested, untrackedBefore);
      await clearState(repo);
      const detail = `${error instanceof Error ? error.message : String(error)}\nNothing was pushed. ${recovery.note}`;
      if (canRefuse && recovery.restored && !repo.signal?.aborted && (error instanceof FinalizeChecksRefusal || error instanceof CrossReviewRefusal)) throw new IntegrateRefusal(stage, detail);
      throw new IntegrateFailure(stage, detail);
    }
    let ran: { command: string; seconds: number }[];
    try {
      ran = await runChecks(repo, state.checks);
    } catch (error) {
      const note = await syncSessionBranch(repo, state, tested).catch((syncError) => `branch sync failed: ${String(syncError)}`);
      await clearState(repo);
      throw error instanceof Error ? new Error(`${error.message}\nSession branch: ${note}.`
        + (reused ? "\nThis check was reused from the session; pass `checks` to git_integrate to run others." : "")) : error;
    }
    if ((await gitOk(repo, "checks", ["rev-parse", "HEAD"])) !== tested) {
      await clearState(repo);
      throw new IntegrateFailure("checks", `the checks moved HEAD from ${tested}; nothing was pushed.`);
    }
    await ensureCleanTracked(repo, "checks").catch(async (error) => { await clearState(repo); throw error; });
    const upstreamRef = `refs/heads/${state.target}`;
    const outcome = await withLock<{ moved: string } | { pushed: string }>(repo, state.remote, upstreamRef, async (locked) => {
      const tip = await fetchTarget(locked, state);
      if (tip !== state.onto) return { moved: tip };
      const pushed = await git(locked, ["push", "--porcelain", state.remote, `${tested}:${upstreamRef}`]);
      if (pushed.code !== 0) {
        const again = await fetchTarget(locked, state);
        if (again !== state.onto) return { moved: again };
        throw new IntegrateFailure("push", `git push exited ${pushed.code}: ${(pushed.stderr || pushed.stdout).trim()}`);
      }
      const remoteLine = await gitOk(locked, "remote-verify", ["ls-remote", "--refs", state.remote, upstreamRef]);
      const remoteSha = remoteLine.split(/\s+/)[0];
      if (remoteSha !== tested) throw new IntegrateFailure("remote-verify", `expected=${tested} actual=${remoteSha}`);
      return { pushed: tested };
    }).catch(async (error) => { await clearState(repo); throw error; });
    if ("moved" in outcome) {
      const replay = await replayOntoMoved(repo, state, tested, outcome.moved);
      if (!replay.done) return conflictResult(repo, state, replay.conflicts);
      continue;
    }
    const retired = await retireSessionBranch(repo, state, outcome.pushed).catch((syncError) => ({ note: `branch cleanup failed: ${String(syncError)}`, gone: false }));
    const branchNote = retired.note;
    const localNote = !retirableBranch(state.branch)
      ? "the local branch was kept (only wt/<topic> session branches are removed; wt/nightly-* stays)"
      : retired.gone
        ? await retireLocalBranch(repo, state, outcome.pushed).catch((retireError) => `local branch cleanup failed: ${String(retireError)}`)
        : "the local branch was kept because its remote copy was kept";
    const { synced, note: mainNote } = nightlyBranch(state.branch)
      ? { synced: null, note: "skipped by wt/nightly-* policy; main checkout left unchanged" }
      : await followMainCheckout(repo, state, outcome.pushed)
        .catch((error) => ({ synced: false, note: `main checkout follow failed: ${String(error)}` }));
    const files = (await gitOk(repo, "complete", ["diff", "--name-only", "-z", "--no-renames", state.previousTarget, outcome.pushed])).split("\0").filter(Boolean);
    await clearState(repo);
    const syncHint = !process.env.WSL_DISTRO_NAME ? "" : `\nWindows 대응 사본이 있으면: bun ${shellArg(syncCheckoutPath)} --source ${shellArg(repo.root)}`
      + ` --target ${shellArg("<대응 Windows 사본의 /mnt 경로>")} --revision ${outcome.pushed} --branch ${shellArg(state.target)}`;
    const [vmHint, leftovers, publication] = await Promise.all([
      vmAfterPublishJob(repo.commonDir.endsWith(".git") ? [repo.root, dirname(repo.commonDir)] : [repo.root], outcome.pushed, { branch: state.target },
        configured.startJob, { signal: repo.signal }),
      leftoverNote(repo.root, outcome.pushed, files, { signal: repo.signal }),
      publicationNote(repo.root, { commit: outcome.pushed, remote: state.remote, ref: upstreamRef, previous: state.previousTarget }, spawnExec(repo.signal)).catch(() => undefined),
    ]);
    return {
      content: [{
        type: "text" as const,
        text: (synced === false ? `WARNING: Main checkout not synchronized. ${mainNote}. Report this separately; the push succeeded. Do not push again.\n` : "")
          + `Integrated ${state.branch} and pushed ${outcome.pushed} to ${state.remote} ${upstreamRef}.`
          + (turn.waitedSeconds >= 1 ? ` Waited ${turn.waitedSeconds}s for another local git_integrate to ${state.target} to finish first.` : "")
          + (state.moves > 0 ? ` The target moved ${state.moves} time(s) before the push; the branch was rebased onto it and checked on the commit that was pushed.` : "")
          + ` Session branch: ${branchNote}. Local branch: ${localNote}.` + (synced === false ? "" : ` Main checkout: ${mainNote}.`)
          + (finalizeChecks ? `\n${finalizeChecksNote(finalizeChecks)}` : "")
          + (vmBuild ? `\nIntegration check: vm_build passed for the identical tree ${vmBuild.tree} (${vmBuild.action} ${vmBuild.project}, commit ${vmBuild.commit}, ${vmBuild.at}).` : "")
          + (integrationWaiver ? `\nIntegration check waived after user confirmation: ${integrationWaiver}` : "")
          + (reused ? `\nIntegration check: reran this session's last checks on the integrated tree: ${ran.map(({ command, seconds }) => `\`${command}\` (${seconds}s)`).join(", ")}.` : "")
          + (publication ? `\n${publication}` : "") + syncHint + (vmHint ? `\n${vmHint}` : "") + (leftovers ? `\n${leftovers}` : ""),
      }],
      details: {
        ok: true, stage: "complete", commitSha: outcome.pushed, remote: state.remote, upstreamRef, branch: state.branch,
        previousTarget: state.previousTarget, moves: state.moves, turnWaitSeconds: turn.waitedSeconds, checks: ran, branchSync: branchNote, localBranch: localNote, mainCheckout: mainNote,
        mainCheckoutSynced: synced,
        ...(finalizeChecks ? { finalizeChecks } : {}),
        ...(vmBuild ? { vmBuild } : {}),
        ...(integrationWaiver ? { integrationWaiver } : {}),
        ...(files.length <= 1000 ? { files } : { filesTruncated: true }),
      },
    };
  }
}

type SessionPush = { root: string; branch: string; remote: string; head: string };

async function start(repo: Repo, params: { target?: string; checks?: string[] }, configured: ConfiguredChecksOptions, session?: SessionPush) {
  if (await rebaseInProgress(repo)) throw new IntegrateRefusal("preflight", "a rebase is already in progress in this worktree; call git_integrate with action continue or abort.", "repository");
  const branchStatus = await git(repo, ["symbolic-ref", "--short", "-q", "HEAD"]);
  if (branchStatus.code !== 0 && branchStatus.code !== 1) throw new IntegrateFailure("preflight", branchStatus.stderr.trim() || `git symbolic-ref exited ${branchStatus.code}`);
  let branch = branchStatus.stdout.trim();
  if (session && (!samePath(repo.root, session.root) || branch !== session.branch)) {
    throw new IntegrateRefusal("preflight", "Worktree or branch changed after session push.", "repository");
  }
  let attached = false;
  if (!branch) {
    // 앞선 git_integrate가 로컬 세션 브랜치를 지운 worktree다. 새 커밋이 있으면 같은 이름으로 다시 붙이고, 없으면 올릴 것이 없다.
    const reattached = await reattachRetiredBranch(repo.root, { signal: repo.signal, keepWhenUnchanged: true });
    if (reattached.status === "unchanged") {
      return {
        content: [{ type: "text" as const, text: `${reattached.note}; nothing was pushed and the branch was not re-created.` }],
        details: { ok: true, stage: "up-to-date", branch: reattached.branch, detached: true },
      };
    }
    if (reattached.status !== "attached" || !reattached.branch) throw new IntegrateRefusal("preflight", `HEAD is detached; ${reattached.note ?? "check out the session branch first"}.`, "repository");
    branch = reattached.branch;
    attached = true;
  }
  try {
    const target = (params.target ?? "main").trim();
    if ((await git(repo, ["check-ref-format", "--branch", target])).code !== 0 || target.startsWith("-")) throw new IntegrateRefusal("preflight", `invalid target branch ${JSON.stringify(target)}.`, "repository");
    if (branch === target) throw new IntegrateRefusal("preflight", `the worktree is on the target branch ${target}; git_integrate publishes a separate session branch. Use git_finalize on ${target}.`, "repository");
    // Omitted checks mean none beyond the repository's own: configured checks still run, and code without any check is refused below.
    const checks = (params.checks ?? []).map((command) => command.trim());
    screenChecks(checks, repo.root);
    await ensureCleanTracked(repo, "preflight");
    const remote = await resolveRemote(repo, branch);
    const origHead = await gitOk(repo, "preflight", ["rev-parse", "HEAD"]);
    const upstreamRef = `refs/heads/${target}`;
    if (session && (remote !== session.remote || origHead !== session.head)) {
      throw new IntegrateRefusal("preflight", "Session remote or HEAD changed after push.", "repository");
    }
    // 첫 fetch부터 게시까지 차례를 쥔다. 앞선 로컬 git_integrate가 게시한 뒤에 받아 그 tip 위에서 한 번만 검사한다.
    return await withTurn(repo, remote, upstreamRef, async (turned, waitedSeconds) => {
      await ensureUnchangedSinceWait(turned, branch, origHead);
      const tip = await withLock(turned, remote, upstreamRef, (locked) => fetchTarget(locked, { remote, target }));
      if (session && (await gitOk(turned, "preflight", ["symbolic-ref", "HEAD"]) !== `refs/heads/${session.branch}` ||
        await gitOk(turned, "preflight", ["rev-parse", "HEAD"]) !== session.head)) {
        throw new IntegrateRefusal("preflight", "Session branch or HEAD changed during fetch.", "repository");
      }
      const state: State = {
        version: 1, branch, origHead, remote, target, oldBase: tip, onto: tip, previousTarget: tip, checks, moves: 0, pending: [], stagedAtStop: {},
      };
      if (await isAncestor(turned, origHead, tip)) {
        // 앞선 게시가 남긴 원격 사본은 올릴 커밋이 없을 때도 치운다. 남으면 다음 git_finalize가 갈라진 upstream으로 막힌다.
        const retired: Awaited<ReturnType<typeof retireSessionBranch>> = retirableBranch(branch)
          ? await retireSessionBranch(turned, state, tip).catch((error) => ({ note: `branch cleanup failed: ${String(error)}`, gone: false }))
          : { note: "", gone: true };
        const localNote = retired.deleted
          ? await retireLocalBranch(turned, state, tip).catch((error) => `local branch cleanup failed: ${String(error)}`)
          : "";
        return {
          content: [{
            type: "text" as const,
            text: `${branch} has no commit that ${remote} ${upstreamRef} (${tip}) lacks; nothing was pushed to ${target}.`
              + (retired.deleted || !retired.gone ? ` Session branch: ${retired.note}.` : "") + (localNote ? ` Local branch: ${localNote}.` : ""),
          }],
          details: {
            ok: true, stage: "up-to-date", remote, upstreamRef, branch, target: tip,
            ...(retired.deleted || !retired.gone ? { branchSync: retired.note } : {}), ...(localNote ? { localBranch: localNote } : {}),
          },
        };
      }
      if (!(await isAncestor(turned, tip, origHead))) {
        const replay = await startRebase(turned, state, tip);
        if (!replay.done) return conflictResult(turned, state, replay.conflicts);
      } else {
        await saveState(turned, state);
      }
      return await checkAndPublish(turned, state, configured, !attached, { waitedSeconds, refresh: false });
    });
  } catch (error) {
    if (attached && error instanceof IntegrateRefusal) throw new Error(`${error.message}\nThe retired branch ${branch} was reattached before the block.`, { cause: error });
    throw error;
  }
}

async function resume(repo: Repo, params: { crossReviewHighRisk?: string[]; crossReviewWaiver?: string; slopGateWaiver?: string }, configured: ConfiguredChecksOptions) {
  const state = await readState(repo);
  if (!state) throw new IntegrateRefusal("preflight", "no git_integrate run is paused in this worktree; call git_integrate with action start.", "repository");
  if (!(await rebaseInProgress(repo))) {
    await clearState(repo);
    throw new IntegrateRefusal("preflight", "the paused rebase is gone (finished or aborted outside git_integrate); call git_integrate with action start again.", "repository");
  }
  const headName = await readRebaseHead(repo);
  if (headName !== `refs/heads/${state.branch}`) throw new IntegrateRefusal("preflight", `the paused rebase belongs to ${headName}, not ${state.branch}; call git_integrate with action abort.`, "repository");
  const conflicts = await unmergedPaths(repo);
  // 세션에 알리지 않은 충돌이 남아 있으면 stage하지 않고 먼저 보고한다. 옛 도구는 source manifest 충돌을 세션 몫에서 빼고 멈췄다.
  const unreported = new Map([...conflicts].filter(([path]) => !state.pending.includes(path)));
  if (unreported.size > 0) {
    state.pending = [...state.pending, ...unreported.keys()];
    await saveState(repo, state);
    return conflictResult(repo, state, unreported);
  }
  // 충돌 밖에서 함께 고친 추적 파일(호출부 맞춤 등)도 이 단계의 해결이다. stage하지 않고 두면 git이 continue를 거절한다.
  const touched = (await gitOk(repo, "conflict", ["diff", "--name-only", "--no-renames", "-z"])).split("\0").filter(Boolean);
  // 멈춘 뒤 세션(또는 편집기)이 직접 stage한 경로도 푼 것이다. 멈춘 때의 index와 blob이 달라진 경로를 모은다.
  const staged = await stagedBlobs(repo);
  const atStop = state.stagedAtStop ?? {};
  const restaged = Object.keys({ ...staged, ...atStop }).filter((path) => staged[path] !== atStop[path]);
  const resolved = [...new Set([...state.pending, ...conflicts.keys(), ...touched, ...restaged])];
  const marked = await pathsWithMarkers(repo, resolved);
  if (marked.length > 0) throw new IntegrateRefusal("conflict", `conflict markers remain in: ${marked.join(", ")}. Resolve them, then call continue again.`);
  // 지운 것으로 푼 경로(`git rm` 등)는 작업 트리에 없다. `git add`는 그런 경로를 pathspec 오류로 거절하므로 index에서 빼는 것으로 기록한다.
  const present: string[] = [];
  const absent: string[] = [];
  for (const path of resolved) ((await exists(join(repo.root, ...path.split("/")))) ? present : absent).push(path);
  if (present.length > 0) await gitOk(repo, "conflict", ["add", "-A", "--", ...present]);
  if (absent.length > 0) await gitOk(repo, "conflict", ["rm", "-q", "--cached", "--ignore-unmatch", "--", ...absent]);
  state.pending = resolved;
  await saveState(repo, state);
  // 푼 내용은 사람이 새로 쓴 코드다. git_finalize와 같은 게이트를 푼 경로에 건다(HEAD = 새 기준 + 앞서 얹은 커밋과의 차이).
  if (resolved.length > 0) {
    const authorizeWaiver = configured.forTarget(state, await gitOk(repo, "cross-review", ["rev-parse", "HEAD"]));
    let gateBlobs: Record<string, string> | undefined;
    try {
      gateBlobs = (await runGate({
        cwd: repo.root, files: resolved, highRisk: params.crossReviewHighRisk, waiver: params.crossReviewWaiver, authorizeWaiver,
        ledgerPath: ledgerPath(), exec: spawnExec(repo.signal),
        sessionRuns: configured.sessionRuns,
      })).gateBlobs;
    } catch (error) {
      if (error instanceof CrossReviewRefusal) throw new IntegrateRefusal("cross-review", error.message);
      throw new IntegrateFailure("cross-review", error instanceof Error ? error.message : String(error));
    }
    try {
      gateBlobs = mergeGateBlobs(gateBlobs, await runSlopGate({ cwd: repo.root, files: resolved, waiver: params.slopGateWaiver, authorizeWaiver, ledgerPath: slopLedgerPath(), exec: spawnExec(repo.signal) }));
    } catch (error) {
      if (error instanceof SlopGateRefusal) throw new IntegrateRefusal("slop-gate", error.message);
      throw new IntegrateFailure("slop-gate", error instanceof Error ? error.message : String(error));
    }
    // 게이트가 본 바이트가 stage된 바이트와 같아야 한다. 그 사이에 파일이 바뀌었으면 잇지 않는다.
    for (const [path, blob] of Object.entries(gateBlobs ?? {})) {
      const index = await git(repo, ["rev-parse", "-q", "--verify", `:${path}`]);
      const staged = index.code === 0 ? index.stdout.trim() : index.code === 1 && !index.stderr.trim() ? DELETED_BLOB : undefined;
      if (!staged) throw new IntegrateFailure("cross-review", `could not read index blob for ${path}: ${(index.stderr || index.stdout).trim() || `exit ${index.code}`}`);
      if (staged !== blob) throw new IntegrateRefusal("cross-review", `${path} changed after it was staged; call continue again.`);
    }
  }
  const replay = await driveRebase(repo, state, "continue");
  if (!replay.done) return conflictResult(repo, state, replay.conflicts);
  const rebased = await gitOk(repo, "rebase", ["rev-parse", "HEAD"]);
  // 차례 기다림, 기다림 취소, 검사 전 fetch가 실패해도 rebase는 이미 끝났다. 다음 호출이 start로 처음부터 시작하게 상태를 지운다.
  // 검사 전 다시 시작한 rebase가 중간에 끊겨 남아 있으면 continue와 abort가 쓸 기록(origHead, moves)을 남긴다.
  return withTurn(repo, state.remote, `refs/heads/${state.target}`, async (turned, waitedSeconds) => {
    await ensureUnchangedSinceWait(turned, state.branch, rebased);
    return checkAndPublish(turned, state, configured, false, { waitedSeconds, refresh: true });
  }).catch(async (error) => { if (!(await rebaseInProgress(repo))) await clearState(repo); throw error; });
}

async function abort(repo: Repo) {
  const state = await readState(repo, true);
  if (await rebaseInProgress(repo)) {
    const headName = await readRebaseHead(repo);
    await gitOk(repo, "abort", ["rebase", "--abort"]);
    const branch = (await git(repo, ["symbolic-ref", "-q", "HEAD"])).stdout.trim();
    let head = await gitOk(repo, "abort", ["rev-parse", "HEAD"]);
    // 대상이 움직여 다시 rebase하다 멈췄으면 --abort는 앞선 rebase 결과로만 돌아간다. 그 결과는 이 실행이 만든 것이므로 시작 전 HEAD로 마저 되돌린다.
    if (state && state.moves > 0 && branch === `refs/heads/${state.branch}` && head !== state.origHead) {
      await gitOk(repo, "abort", ["reset", "--keep", state.origHead]);
      head = await gitOk(repo, "abort", ["rev-parse", "HEAD"]);
    }
    if (state && (branch !== `refs/heads/${state.branch}` || head !== state.origHead)) {
      throw new IntegrateFailure("abort", `the rebase was aborted but ${branch || "HEAD"} is at ${head}, expected refs/heads/${state.branch} at ${state.origHead}.`);
    }
    await clearState(repo);
    return {
      content: [{ type: "text" as const, text: state
        ? `Aborted the paused rebase; ${branch || headName} is back at ${head}. Nothing was pushed.`
        : `Aborted the paused rebase. Current HEAD: ${head}; original HEAD unknown because the paused integrate state was unavailable, so restoration verification was skipped. Nothing was pushed.` }],
      details: { ok: true, stage: "aborted", branch: branch || headName, head },
    };
  }
  await clearState(repo);
  return {
    content: [{ type: "text" as const, text: "No rebase was in progress in this worktree; nothing changed." }],
    details: { ok: true, stage: "aborted", head: await gitOk(repo, "abort", ["rev-parse", "HEAD"]) },
  };
}

/** 통합할 worktree의 폴더. 적지 않으면 세션 폴더다. */
export const worktreeFolder = (cwd: string, worktree?: string): string => resolve(cwd, worktree?.trim().replace(/^~(?=\/|$)/, homedir()) || ".");

export const integrateTool = (pi: ToolApi, session?: SessionPush): CustomTool<any, any> => ({
  name: "git_integrate",
  label: "Git Integrate",
  ...AFTER_ALL,
  description:
    "Publish this session's linked-worktree branch (wt/<topic>) to a target branch (default main) by rebasing it onto the fetched target inside this worktree only and fast-forward pushing it. Commit the work on the branch with git_finalize first. action start (default): refuses the main checkout, the target branch, a detached HEAD it cannot re-attach and tracked uncommitted changes; fetches the target under the repository finalizer lock (shared with git_finalize), rebases, runs `checks`, then re-fetches under the lock and pushes without force; if the target moved it rebases and checks again. After a successful push it deletes the session branch's own remote copy (wt/<topic>; wt/nightly-* is only updated) when that copy holds nothing beyond this worktree's work; once that copy is gone and the local branch tip is in the pushed commit, it also removes the local branch so finished wt branches leave branch lists (GitHub Desktop), detaching HEAD at the pushed commit and keeping the worktree folder and files (wt/nightly-* and non-wt branches stay). Continuing in that worktree needs no git command: git_finalize and git_integrate re-create the same branch at HEAD first (start returns up-to-date without re-creating it when HEAD has no new commit). On a conflict the rebase stays paused and the result lists the conflicted paths, the session commit being replayed and the target commits that touched them: edit the files to keep both intents (rewrite HANDOFF.md, doc/README.md and CHANGELOG.md for the combined state), then call action continue, which refuses leftover conflict markers and applies the git_finalize review gates (crossReviewHighRisk, crossReviewWaiver, slopGateWaiver) to the resolved files. Other tracked files you edit or stage while the rebase is paused become part of that step and are gated too. action abort restores the branch. Failing checks stop before the push. Never run git rebase, merge or pull yourself."
    + " Publishing wt/nightly-* never touches the main checkout. Other branches only fast-forward a clean, idle main checkout on the target branch; a warning does not undo the push."
    + " worktree names another linked worktree to integrate instead of the session's own; one outside the session cwd also needs outsideCwdReason with the user's instruction."
    + " Code or configuration changes need a direct test, lint, build or typecheck command, a matching .finalize-checks.json check, or a passing vm_build record (~/.omp/vm-build/builds.jsonl) whose git tree equals the rebased commit's tree; with none of these, up to three such commands this session last ran inside the worktree, not in a repository cloned below it, without a failing exit run again, and only a session without one is refused; the refusal names the exact `vm_build` revision to build when the rebase changed the tree. finalizeChecksWaiver also covers this requirement after the user confirms it. Documentation-only ranges can use []. All waiver requests require interactive confirmation; unsigned provider errors cannot authorize one.",
  parameters: pi.zod.object({
    action: pi.zod.enum(["start", "continue", "abort"]).optional(),
    target: pi.zod.string().optional(),
    checks: pi.zod.array(pi.zod.string()).optional(),
    crossReviewHighRisk: pi.zod.array(pi.zod.string()).optional(),
    crossReviewWaiver: pi.zod.string().optional(),
    slopGateWaiver: pi.zod.string().optional(),
    finalizeChecksWaiver: pi.zod.string().optional(),
    worktree: pi.zod.string().optional(),
    outsideCwdReason: pi.zod.string().optional(),
  }),

  async execute(_toolCallId, params, onUpdate, ctx, signal) {
    let again = "";
    try {
      signal?.throwIfAborted();
      const action = params.action ?? "start";
      const repo = await openRepo(session?.root ?? worktreeFolder(pi.cwd, params.worktree), signal);
      // 실제 경로끼리 비교한다. 세션 폴더 안의 링크로 바깥 worktree를 안쪽처럼 가리킬 수 있다.
      const [root, cwd] = await Promise.all([realpath(repo.root), realpath(pi.cwd)]);
      if ([relative(root, cwd), relative(cwd, root)].every((path) => path.split(sep)[0] === "..")) {
        again = `\nThis worktree is outside the session cwd: pass worktree ${JSON.stringify(root)} and outsideCwdReason in the next git_integrate call.`;
        if (!session && !params.outsideCwdReason?.trim()) {
          throw new IntegrateRefusal("preflight", "integrating a worktree outside the session cwd requires the user's explicit instruction.", "repository");
        }
      }
      onUpdate?.({ content: [{ type: "text", text: `git_integrate ${action}: ${repo.root}` }], details: { phase: action } });
      if (action === "abort") return await abort(repo);
      const configured: ConfiguredChecksOptions = { sessionManager: ctx?.sessionManager, waiver: params.finalizeChecksWaiver, reviewWaiver: params.crossReviewWaiver,
        sessionRuns: collectSessionRuns(ctx?.sessionManager?.getBranch?.() ?? []),
        forTarget: () => acceptWaiver(signal), startJob: (pi as ToolApi & { startBackgroundJob?: StartVmJob }).startBackgroundJob };
      const result = await (action === "continue" ? resume(repo, params, configured) : start(repo, params, configured, session));
      if (!result.details.ok) result.content[0]!.text += again;
      return result;
    } catch (error) {
      if (again && !signal?.aborted && error instanceof Error && !(error instanceof DOMException)) error.message += again;
      if (signal?.aborted && error instanceof PublicationRefusal) signal.throwIfAborted();
      return publicationRefusalResult(error);
    }
  },
});
