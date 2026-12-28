import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { processAlive } from "./lib/turn-jobs";

/**
 * 새 main 세션이 시작될 때 cwd가 속한 git 저장소의 GitNexus 색인이 HEAD보다 뒤처졌으면
 * `analyze --index-only`를 detached 워커로 한 번 돌린다. 세션 시작은 기다리지 않는다.
 *
 * - 색인(`.gitnexus/meta.json`)이 없는 저장소는 건드리지 않는다. 새 색인은 만들지 않는다.
 * - `--index-only`라 AGENTS.md·CLAUDE.md·`.claude/skills`를 쓰지 않는다. 추적 파일을 더럽히지 않는다.
 * - 이미 설치된 GitNexus만 쓴다: PATH의 `gitnexus`(집·사무실·클라우드 공통 `~/.npm-global` 설치를 `~/.local/bin`에
 *   링크), 없으면 `bun x --no-install gitnexus`. `.gitnexus/run.cjs`는 쓰지 않는다. bun 경로에서 run.cjs는
 *   `bunx gitnexus@latest`를 골라 공용 캐시에 강제 재설치를 시도하기 때문이다. GitNexus MCP는 2026-11-13부터 쓰지 않는다.
 * - 색인 DB 버퍼(`GITNEXUS_LBUG_BUFFER_POOL_SIZE`)를 사용자가 정하지 않았으면 4 GiB로 준다. 기본값(약 1.3~1.4 GiB)은
 *   2026-11-13 집 CUELO-private(파일 약 1만 7천 개) 전체 재색인과 커밋 52개 증분에서 bulk COPY로 소진돼 실패했다.
 * - 서브에이전트 세션은 같은 저장소의 main 세션 아래에서 뜨므로 건너뛴다(중복 점검만 늘어난다).
 * - 저장소당 하나만 돈다: `.gitnexus/autosync.lock`을 O_EXCL로 만들고, 기록된 pid가 죽었거나
 *   너무 오래된 잠금은 회수한다. 실제 색인 쓰기는 GitNexus 자체 단일 작성자 잠금도 함께 지킨다.
 * - Windows의 GitNexus analyze는 색인 DB를 제자리에서 다시 쓴다. MCP 서버가 같은 DB를 열고 있으면
 *   쓰기 도중 충돌할 수 있으므로, 워커가 DB 파일을 공유 없이 열어 보고 다른 프로세스가 쥐고 있으면
 *   이번에는 건너뛴다(다음 세션이 다시 시도한다).
 * - 실패는 세션으로 올리지 않고 gitignore된 `.gitnexus/autosync.log`에만 남긴다.
 * - analyze가 끝나면(그리고 색인이 HEAD와 같아도 이 커밋의 검사 기록이 없으면 analyze 없이도) 색인 무결성을 읽는다.
 *   GitNexus 1.6.12 색인에서 Function 행의 id(심하면 이름까지)가 비는 손상을 실제로 봤다. 그러면 `impact`가 알려진
 *   심볼을 못 찾거나 부풀리고 `detect-changes`가 모든 프로세스를 영향으로 보고한다(증거: doc/history/2026/10/05-five-improvements/
 *   maker-gitnexus.md). 손상이 있으면 `analyze --index-only --force`로 한 번 다시 만들고, 결과를
 *   `.gitnexus/autosync-health.json` records the checked commit, avoiding repeated checks.
 * Native0.18.3 delete+COPY+CHECKPOINT now reproduces ID loss; force rebuild restores operation, not the defect.
 * The verified native0.21.2/format47 migration and historical-crash limits are recorded in
 * doc/history/2026/10/11-tool-repairs/gitnexus/native47-migration.md. Keep the recovery/lock behavior unchanged.
 */

const LOCK_NAME = "autosync.lock";
const LOG_NAME = "autosync.log";
const ANALYZE_ARGS = ["analyze", "--index-only"];
const HEALTH_NAME = "autosync-health.json";
/** 살아 있는 pid라도 이보다 오래된 잠금은 pid 재사용·고착으로 보고 회수한다. */
const LOCK_MAX_AGE_MS = 6 * 60 * 60 * 1000;
// O_EXCL publishes the name before the owner has finished writing the record.
const LOCK_WRITE_GRACE_MS = 30_000;
const GIT_TIMEOUT_MS = 10_000;
const LOG_ROTATE_BYTES = 512 * 1024;

export type SyncOutcome =
  | "no-repo"
  | "no-index"
  | "fresh"
  | "locked"
  | "no-runner"
  | "started"
  | "error";

export interface WorkerJob {
  root: string;
  head: string;
  lockPath: string;
  logPath: string;
  /** 색인 무결성 검사 결과를 남기는 파일. */
  healthPath: string;
  /** 색인이 이미 HEAD와 같아 analyze 없이 무결성 검사만 한다. */
  verifyOnly: boolean;
  token: string;
  /** analyze를 실행할 프로그램과 인자. 마지막 두 항목 앞이 실행기 접두이며 cypher 검사에도 쓴다. */
  command: string[];
  /** Windows `.cmd` 실행기처럼 셸이 필요한 경우. */
  shell: boolean;
  /** PATH 앞에 붙일 디렉터리(Windows Git mingw64/bin, FTS 확장의 OpenSSL DLL 위치). */
  pathPrefix?: string;
  /** 다른 프로세스가 열고 있으면 건너뛸 색인 DB 파일(Windows 전용 점검). */
  dbPath?: string;
}

export interface AutoSyncDeps {
  platform: NodeJS.Platform;
  now(): number;
  git(args: string[], cwd: string): Promise<string>;
  which(command: string): string | undefined;
  isAlive(pid: number): boolean;
  /** 워커를 detached로 띄우고 pid를 돌려준다. */
  spawnWorker(job: WorkerJob, nodePath: string): number;
}

interface LockRecord {
  pid: number;
  token: string;
  startedAt: number;
}

function execGit(args: string[], cwd: string): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  execFile("git", args, { cwd, timeout: GIT_TIMEOUT_MS, windowsHide: true, encoding: "utf8" }, (error, stdout) => {
    if (error) reject(error);
    else resolve(stdout.trim());
  });
  return promise;
}

/** Node 파일·프로세스 오류의 errno 코드. 오류 객체 모양이 아니면 undefined. */
function errnoCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

/**
 * 워커 본문. `node -e`로 실행되는 독립 스크립트라 확장 모듈을 불러오지 않는다.
 * argv[1]은 WorkerJob JSON이다.
 */
export const WORKER_SOURCE = String.raw`
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const job = JSON.parse(process.argv[1]);
// An analyze takes about 100 s on 2.5 cores while someone works on this PC. Its processes inherit the lowest priority.
try { require("node:os").setPriority(19); } catch {}
const log = (line) => { try { fs.appendFileSync(job.logPath, new Date().toISOString() + " " + line + "\n"); } catch {} };
const release = () => {
  try {
    const rec = JSON.parse(fs.readFileSync(job.lockPath, "utf8"));
    if (rec.token === job.token) fs.unlinkSync(job.lockPath);
  } catch {}
};
const dbInUse = () => {
  if (!job.dbPath) return false;
  try {
    // libuv UV_FS_O_EXLOCK: share mode 0으로 연다. 다른 프로세스 핸들이 있으면 EBUSY.
    fs.closeSync(fs.openSync(job.dbPath, fs.constants.O_RDONLY | 0x10000000));
    return false;
  } catch (error) {
    return error.code === "EBUSY" || error.code === "EPERM";
  }
};
const readLastCommit = () => {
  try { return JSON.parse(fs.readFileSync(job.root + "/.gitnexus/meta.json", "utf8")).lastCommit; } catch { return undefined; }
};
// 실행기 접두(analyze 앞부분)에 인자를 붙여 실행한다. capture면 stdout을 모아 돌려주고, 아니면 로그 fd로 보낸다.
const base = job.command.slice(0, job.command.indexOf("analyze"));
const quote = (text) => (job.shell ? '"' + text + '"' : text);
const execute = (env, args, out) => {
  const { promise, resolve } = Promise.withResolvers();
  let stdout = "";
  const child = spawn(base[0], base.slice(1).concat(args), {
    cwd: job.root, env, stdio: ["ignore", out === undefined ? "pipe" : out, out === undefined ? "ignore" : out], windowsHide: true, shell: job.shell,
  });
  if (out === undefined) child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.on("error", (error) => { log("spawn error: " + error.message); resolve({ code: -1, stdout }); });
  child.on("close", (exitCode, signal) => resolve({ code: exitCode === null ? "signal " + signal : exitCode, stdout }));
  return promise;
};
const readCount = async (env, query) => {
  const { code, stdout } = await execute(env, ["cypher", quote(query)]);
  if (code !== 0) return undefined;
  try {
    const json = JSON.parse(stdout.slice(stdout.indexOf("{"), stdout.lastIndexOf("}") + 1));
    const cell = String(json.markdown).split("\n").pop().split("|").map((s) => s.trim()).filter(Boolean)[0];
    const count = Number(cell);
    return Number.isInteger(count) ? count : undefined;
  } catch { return undefined; }
};
// Function 행 수와 id가 온전한(Function: 접두) 행 수. id가 빈 행이 있으면 impact와 detect-changes가 틀린다.
const functionRows = async (env) => {
  const total = await readCount(env, "MATCH (n:Function) RETURN count(n) AS c");
  const intact = await readCount(env, "MATCH (n:Function) WHERE n.id STARTS WITH 'Function:' RETURN count(n) AS c");
  return total === undefined || intact === undefined ? undefined : { total, intact };
};
(async () => {
  let out;
  try {
    if (dbInUse()) {
      log("skip: index DB is open by another process (e.g. a GitNexus MCP reader); next session retries");
      return;
    }
    const env = { ...process.env };
    if (!env.GITNEXUS_LBUG_BUFFER_POOL_SIZE) env.GITNEXUS_LBUG_BUFFER_POOL_SIZE = "4294967296";
    if (job.pathPrefix) {
      const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") || "PATH";
      env[key] = job.pathPrefix + (process.platform === "win32" ? ";" : ":") + (env[key] || "");
    }
    out = fs.openSync(job.logPath, "a");
    const analyzeArgs = job.command.slice(base.length);
    if (!job.verifyOnly) {
      const started = Date.now();
      log("start: " + job.command.join(" ") + " (head " + job.head.slice(0, 12) + ")");
      const { code } = await execute(env, analyzeArgs, out);
      const indexed = readLastCommit();
      log("end: exit=" + code + " seconds=" + ((Date.now() - started) / 1000).toFixed(1) +
        " lastCommit=" + String(indexed).slice(0, 12) + (indexed === job.head ? " (matches head)" : " (differs from head)"));
      if (code !== 0) return;
    } else {
      log("verify: index is at head " + job.head.slice(0, 12) + "; checking index integrity only");
    }
    let rows = await functionRows(env);
    // 손상이 보이면 증분 갱신 뒤든 검사만 하는 경우든 --force 전체 재빌드를 한 번 한다.
    if (rows && rows.intact < rows.total) {
      log("integrity: " + (rows.total - rows.intact) + " of " + rows.total + " Function rows lost their id; rebuilding with --force");
      if (dbInUse()) {
        log("skip: index DB is open by another process; rebuild deferred");
        return;
      } else {
        const started = Date.now();
        const { code } = await execute(env, analyzeArgs.concat("--force"), out);
        log("forced rebuild end: exit=" + code + " seconds=" + ((Date.now() - started) / 1000).toFixed(1));
        rows = await functionRows(env);
      }
    }
    log("integrity: " + (rows ? rows.intact + "/" + rows.total + " Function rows have their id" : "unreadable"));
    // 같은 커밋을 세션마다 다시 검사하지 않도록 결과를 남긴다.
    try {
      fs.writeFileSync(job.healthPath, JSON.stringify({ lastCommit: readLastCommit(), checkedAt: Date.now(), rows: rows ?? null }));
    } catch {}
  } catch (error) {
    log("worker error: " + (error && error.message ? error.message : String(error)));
  } finally {
    if (out !== undefined) try { fs.closeSync(out); } catch {}
    release();
  }
})();
`;

function spawnDetachedWorker(job: WorkerJob, nodePath: string): number {
  const child = spawn(nodePath, ["-e", WORKER_SOURCE, JSON.stringify(job)], {
    cwd: job.root,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  if (child.pid === undefined) throw new Error("worker spawn returned no pid");
  return child.pid;
}

export const defaultDeps: AutoSyncDeps = {
  platform: process.platform,
  now: () => Date.now(),
  git: execGit,
  which: (command) => Bun.which(command) ?? undefined,
  isAlive: processAlive,
  spawnWorker: spawnDetachedWorker,
};

function appendLog(logPath: string, now: number, line: string): void {
  try {
    if ((fs.statSync(logPath, { throwIfNoEntry: false })?.size ?? 0) > LOG_ROTATE_BYTES)
      fs.renameSync(logPath, `${logPath}.1`);
    fs.appendFileSync(logPath, `${new Date(now).toISOString()} ${line}\n`);
  } catch {
    // 로그 실패도 세션으로 올리지 않는다.
  }
}

/** JSON 파일을 읽어 객체면 돌려준다. 없거나 깨졌으면 undefined. */
function readJsonObject(file: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // 없거나 깨진 파일은 호출자가 판단한다.
  }
  return undefined;
}

function readLock(lockPath: string): LockRecord | undefined {
  const record = readJsonObject(lockPath);
  const { pid, token, startedAt } = record ?? {};
  if (typeof pid === "number" && Number.isInteger(pid) && typeof token === "string" && typeof startedAt === "number")
    return { pid, token, startedAt };
  return undefined;
}

function writeLockAtomically(lockPath: string, record: LockRecord): void {
  const temp = `${lockPath}.${record.token}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(record));
  fs.renameSync(temp, lockPath);
}

/** O_EXCL로 잠금을 만든다. 죽었거나 오래된 잠금은 한 번 회수한다. 잡지 못하면 false. */
function acquireLock(lockPath: string, token: string, deps: AutoSyncDeps, logPath: string): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, token, startedAt: deps.now() } satisfies LockRecord));
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (error) {
      if (errnoCode(error) !== "EEXIST") throw error;
    }
    if (attempt > 0) return false;
    const holder = readLock(lockPath);
    const now = deps.now();
    if (holder && deps.isAlive(holder.pid) && now - holder.startedAt <= LOCK_MAX_AGE_MS) return false;
    // 회수 직전에 같은 잠금인지 다시 확인해 방금 다른 세션이 새로 잡은 잠금을 지우지 않는다.
    const again = readLock(lockPath);
    if (again?.token !== holder?.token) return false;
    if (!again) {
      const info = fs.statSync(lockPath, { throwIfNoEntry: false });
      if (!info) continue;
      if (now - info.mtimeMs < LOCK_WRITE_GRACE_MS) return false;
    }
    try {
      fs.unlinkSync(lockPath);
      appendLog(logPath, now, `reclaim stale lock (pid ${holder?.pid ?? "unreadable"})`);
    } catch (error) {
      if (errnoCode(error) !== "ENOENT") throw error;
    }
  }
  return false;
}

function resolveRunner(deps: AutoSyncDeps): { command: string[]; shell: boolean; nodePath: string } | undefined {
  // 워커 스크립트는 node로 돈다.
  const nodePath = deps.which("node");
  if (!nodePath) return undefined;
  const installed = deps.which("gitnexus");
  if (installed) {
    const shell = deps.platform === "win32" && /\.(cmd|bat)$/i.test(installed);
    return { command: [shell ? `"${installed}"` : installed, ...ANALYZE_ARGS], shell, nodePath };
  }
  // --no-install: 캐시에 없으면 내려받지 않고 바로 실패한다.
  const bun = deps.which("bun");
  if (bun) return { command: [bun, "x", "--no-install", "gitnexus", ...ANALYZE_ARGS], shell: false, nodePath };
  return undefined;
}

/** Windows에서 FTS 확장이 찾는 OpenSSL DLL이 있는 Git `mingw64/bin`. */
async function gitDllDir(root: string, deps: AutoSyncDeps): Promise<string | undefined> {
  if (deps.platform !== "win32") return undefined;
  try {
    const execPath = await deps.git(["--exec-path"], root);
    const bin = path.resolve(execPath, "..", "..", "bin");
    return fs.existsSync(path.join(bin, "libssl-3-x64.dll")) ? bin : undefined;
  } catch {
    return undefined;
  }
}

export async function syncGitNexusIndex(cwd: string, deps: AutoSyncDeps = defaultDeps): Promise<SyncOutcome> {
  let root: string;
  try {
    root = path.resolve(await deps.git(["rev-parse", "--show-toplevel"], cwd));
  } catch {
    return "no-repo";
  }
  const storage = path.join(root, ".gitnexus");
  const metaPath = path.join(storage, "meta.json");
  if (!fs.existsSync(metaPath)) return "no-index";
  const logPath = path.join(storage, LOG_NAME);
  try {
    const lastCommit = readJsonObject(metaPath)?.lastCommit;
    const head = await deps.git(["rev-parse", "HEAD"], root);
    // 색인이 HEAD와 같아도 무결성을 한 번도 확인하지 않은 커밋이면 analyze 없이 검사만 하는 워커를 띄운다.
    const healthPath = path.join(storage, HEALTH_NAME);
    const verifyOnly = lastCommit === head;
    if (verifyOnly && readJsonObject(healthPath)?.lastCommit === head) return "fresh";
    const runner = resolveRunner(deps);
    if (!runner) {
      appendLog(logPath, deps.now(), "skip: no node or GitNexus runner available");
      return "no-runner";
    }
    const lockPath = path.join(storage, LOCK_NAME);
    const token = randomUUID();
    if (!acquireLock(lockPath, token, deps, logPath)) return "locked";
    const job: WorkerJob = {
      root,
      head,
      lockPath,
      logPath,
      healthPath,
      verifyOnly,
      token,
      command: runner.command,
      shell: runner.shell,
      pathPrefix: await gitDllDir(root, deps),
      dbPath: deps.platform === "win32" ? path.join(storage, "lbug") : undefined,
    };
    let pid: number;
    try {
      pid = deps.spawnWorker(job, runner.nodePath);
    } catch (error) {
      fs.rmSync(lockPath, { force: true });
      throw error;
    }
    // 잠금 소유자를 실제 워커로 넘겨 이 세션이 끝나도 워커가 사는 동안 잠금이 유지되게 한다.
    // 워커가 이미 끝나 잠금을 지웠다면 되살리지 않는다.
    if (readLock(lockPath)?.token === token) writeLockAtomically(lockPath, { pid, token, startedAt: deps.now() });
    appendLog(
      logPath,
      deps.now(),
      `spawned ${verifyOnly ? "verify-only " : ""}worker pid ${pid} (index ${String(lastCommit).slice(0, 12)} -> head ${head.slice(0, 12)})`,
    );
    return "started";
  } catch (error) {
    appendLog(logPath, deps.now(), `error: ${error instanceof Error ? error.message : String(error)}`);
    return "error";
  }
}

export function createGitNexusAutoSync(deps: AutoSyncDeps = defaultDeps) {
  return function gitnexusAutoSync(pi: ExtensionAPI): void {
    pi.on("session_start", (_event, ctx) => {
      if (ctx.agent?.kind === "sub") return;
      // 기다리지 않는다. 결과와 실패는 저장소 `.gitnexus/autosync.log`에만 남는다.
      void syncGitNexusIndex(ctx.cwd, deps).catch(() => undefined);
    });
  };
}

export default createGitNexusAutoSync();
