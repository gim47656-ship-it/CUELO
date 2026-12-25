import type { CustomToolFactory } from "@oh-my-pi/pi-coding-agent";
import { dlopen, FFIType } from "bun:ffi";
import { mkdir, open, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AFTER_CHANGES } from "../../extensions/lib/call-order";
import { buildOnVm, clampCpu, type BuildAction, type BuildEngine, type VmBuildOptions, type VmBuildRun } from "./build";
import { cancellable, Cancelled, runProcess, type Runner } from "./remote";
import { appendVmBuildRecord, vmBuildLedgerPath, type VmBuildRecord } from "./ledger";
import { formatVmExecResult, runVmExec, runVmServe, streamProcess, type ExecDeps, type VmExecParams, type VmServeParams } from "./exec";
import { Blocked, blocked, excludePathspecs, findMapping, linuxGit, resolveLinuxRoot, syncToVm, type SyncMode, type SyncResult, type VmBuildConfig, type VmStatus, vmStatus } from "./sync";

/**
 * Linux 정본 저장소를 SSH로 연결된 Windows VM 사본에 한 방향으로 반영하고, 원하면 그 사본에서 빌드·테스트한다.
 * WSL interop용 `windows_build`와 달리 Linux 호스트 + VM 구성(WinBoat `ssh winboat`)을 위한 도구다.
 * CUELO 자체의 Linux 서버 배포(update.sh)와는 관계가 없다.
 *
 * 저장소 매핑은 `~/.omp/agent/vm-build.json`(또는 `CUELO_VM_BUILD_CONFIG`)에만 있다. 매핑이 없는 저장소·경로는 다루지
 * 않으므로 보존 사본(예: 다른 드라이브의 백업 폴더)은 설정에 넣지 않는 한 건드리지 않는다.
 * 무거운 일은 한 번에 하나만 돈다(`~/.omp/vm-build/lock`).
 */

export interface VmBuildParams extends Partial<Omit<VmBuildOptions, "project">> {
  repo?: string;
  mode?: SyncMode;
  /** 이 저장소의 ref에서 닿는 커밋을 HEAD 대신 VM에 detached로 올린다(commit 모드만). */
  revision?: string;
  /** 게시된 브랜치를 fast-forward할 대상 VM 브랜치(`revision`과 함께). 그 브랜치에서 닿는 커밋만 받고, 못 올리면 detached로 대신하지 않고 멈춘다. */
  branch?: string;
  /** 아무것도 바꾸지 않고 VM 사본 상태와 Linux 브랜치와의 관계만 보고한다. */
  status?: boolean;
  project?: string;
  timeoutSeconds?: number;
}

export interface VmBuildResult {
  ok: boolean;
  /** built-unrecorded: 빌드는 exit 0이었지만 git_integrate가 읽는 통과 기록을 남기지 못했다(ok false). */
  status: "synced" | "already-current" | "status" | "built" | "built-unrecorded" | "build-failed" | "blocked" | "cancelled";
  reason?: string;
  sync?: SyncResult;
  vmStatus?: VmStatus;
  build?: Omit<VmBuildRun, "logText"> & { localLogPath: string };
  /** 통과한 빌드를 git_integrate가 읽는 기록에 남긴 내용. 남기지 못했으면 evidenceError. */
  evidence?: VmBuildRecord;
  evidenceError?: string;
}

const DEFAULT_TIMEOUT_SECONDS = 900;
const MAX_TIMEOUT_SECONDS = 3600;
const DEFAULT_MAX_ERRORS = 20;
const STATE_DIR = join(homedir(), ".omp", "vm-build");

export function configPath(): string {
  return process.env.CUELO_VM_BUILD_CONFIG || join(homedir(), ".omp", "agent", "vm-build.json");
}

export function parseConfig(text: string, source: string): VmBuildConfig {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return blocked(`설정 파일을 읽지 못했다(${source}): ${error instanceof Error ? error.message : String(error)}`);
  }
  const config = value as Partial<VmBuildConfig>;
  if (typeof config.host !== "string" || !/^[\w.@-]+$/.test(config.host)) blocked(`설정 host가 올바르지 않다(${source})`);
  if (!Array.isArray(config.repos) || config.repos.length === 0) blocked(`설정 repos가 비어 있다(${source})`);
  for (const item of config.repos) {
    if (typeof item?.linux !== "string" || !item.linux.startsWith("/")) blocked(`repos.linux는 절대 경로여야 한다(${source})`);
    if (typeof item?.vm !== "string" || !/^[A-Za-z]:\\[^"*?<>|]+$/.test(item.vm)) blocked(`repos.vm은 드라이브 Windows 경로여야 한다(${source}): ${item?.vm}`);
    if (item.ignoreDirty !== undefined && (!Array.isArray(item.ignoreDirty)
      || item.ignoreDirty.some((path) => typeof path !== "string" || !/^[^/:!\\]/.test(path) || /\\|(^|\/)\.\.(\/|$)/.test(path)))) {
      blocked(`repos.ignoreDirty는 저장소 기준 상대 경로(git glob) 목록이어야 한다(${source})`);
    }
  }
  return {
    host: config.host,
    repos: config.repos.map((item) => ({ linux: item.linux, vm: item.vm.replace(/\\+$/, ""), ...(item.ignoreDirty?.length ? { ignoreDirty: [...item.ignoreDirty] } : {}) })),
  };
}

const LOCK_EX = 2;
const LOCK_NB = 4;
let libc: { symbols: { flock: (fd: number, operation: number) => number } } | undefined;

/**
 * 같은 PC의 다른 세션과 겹치지 않게 한 번에 하나만 돈다. 커널 advisory lock(`flock`)을 쓰므로 주인 프로세스가 죽으면
 * 잠금이 저절로 풀려 죽은 잠금을 넘겨받는 처리가 필요 없다. 잠금 파일은 지우지 않는다(지우면 다른 호출이 새 파일에
 * 잠금을 걸어 겹친다). 같은 프로세스 안에서도 열기마다 잠금이 따로라 두 번째 호출은 막힌다.
 */
export async function withLock<T>(dir: string, work: () => Promise<T>): Promise<T> {
  await mkdir(dir, { recursive: true });
  libc ??= dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  });
  const handle = await open(join(dir, "lock"), "a");
  try {
    if (libc.symbols.flock(handle.fd, LOCK_EX | LOCK_NB) !== 0) blocked("다른 vm_build가 돌고 있다. 끝난 뒤 다시 부른다");
    return await work();
  } finally {
    await handle.close();
  }
}

export interface RunDeps {
  run: Runner;
  cwd: string;
  signal?: AbortSignal;
  now: () => number;
  lockDir: string;
  ledgerPath: string;
  readConfig: () => Promise<VmBuildConfig>;
  saveLog: (name: string, text: string) => Promise<string>;
}

/** 빌드 직전 VM 사본이 깨끗하게 동기화한 커밋 그대로였을 때만 통과를 커밋·트리와 함께 남긴다. */
async function recordPass(run: Runner, root: string, host: string, sync: SyncResult, build: VmBuildRun, params: VmBuildParams, ledger: string, now: number): Promise<VmBuildRecord> {
  if (build.source.head !== sync.vmHead || build.source.status) blocked(`빌드 직전 VM 사본이 동기화한 ${sync.vmHead}와 다르거나 변경이 있어 통과 기록을 남기지 않는다`);
  const tree = await linuxGit(run, root, ["rev-parse", "--verify", `${sync.vmHead}^{tree}`], "빌드한 트리 확인");
  const commonDir = await realpath(await linuxGit(run, root, ["rev-parse", "--path-format=absolute", "--git-common-dir"], "git common dir 확인"));
  const record: VmBuildRecord = {
    version: 1, at: new Date(now).toISOString(), commonDir, repo: root, host, vmPath: sync.vmPath, commit: sync.vmHead, tree,
    project: params.project ?? build.project, action: build.action, engine: build.engine, exitCode: 0,
    ...(params.configuration ? { configuration: params.configuration } : {}), ...(params.platform ? { platform: params.platform } : {}),
    ...(params.target ? { target: params.target } : {}),
  };
  await appendVmBuildRecord(ledger, record);
  return record;
}

export async function runVmBuild(params: VmBuildParams, deps: RunDeps): Promise<VmBuildResult> {
  const run = cancellable(deps.run, deps.signal);
  let sync: SyncResult | undefined;
  try {
    const mode = params.mode ?? "commit";
    if (params.status) {
      if (params.project) blocked("status는 읽기 전용이라 project와 함께 쓸 수 없다");
      if (params.revision !== undefined) blocked("status는 revision과 함께 쓸 수 없다");
      const config = await deps.readConfig();
      const root = await resolveLinuxRoot(run, resolve(deps.cwd, params.repo ?? "."));
      const mapping = await findMapping(config, root, run);
      // 읽기 전용이므로 무거운 일 잠금을 잡지 않는다.
      return { ok: true, status: "status", vmStatus: await vmStatus({ run, host: config.host, now: deps.now }, root, mapping, params.branch?.trim() || undefined) };
    }
    if (mode !== "commit" && mode !== "snapshot") blocked(`mode는 commit 또는 snapshot이다: ${mode}`);
    const config = await deps.readConfig();
    const root = await resolveLinuxRoot(run, resolve(deps.cwd, params.repo ?? "."));
    const mapping = await findMapping(config, root, run);
    return await withLock(deps.lockDir, async () => {
      sync = await syncToVm({ run, host: config.host, now: deps.now }, root, mapping, mode, params.revision?.trim(), params.branch?.trim() || undefined);
      if (!params.project) return { ok: true, status: sync.status, sync };
      const timeoutSeconds = Math.max(30, Math.min(MAX_TIMEOUT_SECONDS, Math.trunc(params.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS)));
      const maxErrors = Math.max(1, Math.min(200, Math.trunc(params.maxErrors ?? DEFAULT_MAX_ERRORS)));
      const { repo: _repo, mode: _mode, revision: _revision, branch: _branch, status: _status, timeoutSeconds: _timeout, ...rest } = params;
      const build = await buildOnVm({ run, host: config.host, now: deps.now }, mapping.vm, sync.vmHead,
        { ...rest, project: params.project, maxCpuCount: clampCpu(params.maxCpuCount) }, timeoutSeconds, maxErrors, excludePathspecs(mapping));
      const { logText, ...summary } = build;
      const localLogPath = await deps.saveLog(`${build.logPath.split("\\").at(-1) ?? "build.log"}`, logText);
      const result: VmBuildResult = { ok: build.ok, status: build.ok ? "built" : "build-failed", sync, build: { ...summary, localLogPath } };
      if (!build.ok || build.exitCode !== 0) return result;
      try {
        result.evidence = await recordPass(run, root, config.host, sync, build, params, deps.ledgerPath, deps.now());
      } catch (error) {
        if (error instanceof Cancelled) throw error;
        result.evidenceError = error instanceof Error ? error.message : String(error);
        result.ok = false;
        result.status = "built-unrecorded";
      }
      return result;
    });
  } catch (error) {
    if (error instanceof Blocked) return { ok: false, status: "blocked", reason: error.message };
    if (error instanceof Cancelled) {
      // 이미 반영된 VM 사본은 되돌리지 않는다. 어디까지 끝났는지만 알린다.
      const reason = sync
        ? error.started
          ? "VM 빌드 중 취소됐다. VM 사본 반영은 끝났고, VM 안의 빌드 프로세스가 멈췄는지는 확인하지 못했다"
          : "VM 사본 반영은 끝났고, 취소돼 빌드는 시작하지 않았다"
        : error.duringApply
          ? "VM 반영 중 취소됐다. VM 사본이 일부 또는 전부 바뀌었을 수 있으니 상태를 확인해야 한다"
          : "VM 사본을 바꾸기 전에 취소돼 멈췄다";
      return { ok: false, status: "cancelled", reason, ...(sync ? { sync } : {}) };
    }
    throw error;
  }
}

function formatVmStatus(s: VmStatus): string {
  const where = s.kind === "branch" ? `브랜치 ${s.vmBranch}` : s.kind === "own-snapshot" ? `detached(이 도구의 스냅샷${s.returnBranch ? `, 돌아갈 브랜치 ${s.returnBranch}` : ""})` : "detached(이 도구가 만들지 않은 HEAD)";
  const rel = (name: string, sha: string, relation: string) => `${name} ${sha ? sha : "(없음)"}: VM ${s.branch || "브랜치"} 끝(${s.vmBranchTip || "없음"})은 ${relation}`;
  return [
    `VM 사본 ${s.vmPath}: HEAD ${s.vmHead || "(없음)"} · ${where}`,
    s.statusError ?? (s.dirty.length ? `변경 ${s.dirty.length}개:\n${s.dirty.slice(0, 5).map((line) => `  ${line}`).join("\n")}${s.dirty.length > 5 ? `\n  … 외 ${s.dirty.length - 5}개` : ""}` : "변경 없음(깨끗함)"),
    s.branch ? rel(`Linux ${s.branch}`, s.linuxHead, s.vsLinux) : "Linux가 detached HEAD라 비교할 브랜치가 없다(branch를 지정한다)",
    ...(s.branch ? [rel(`origin/${s.branch}`, s.originHead, s.vsOrigin)] : []),
  ].join("\n");
}

export function formatVmBuildResult(result: VmBuildResult): string {
  if (result.status === "blocked") return `중단: ${result.reason}`;
  if (result.vmStatus) return formatVmStatus(result.vmStatus);
  const out: string[] = result.status === "cancelled" ? [`취소: ${result.reason}`] : [];
  const { sync, build } = result;
  if (sync) {
    const target = sync.snapshot ? `스냅샷 ${sync.snapshot} (부모 ${sync.commit})` : sync.commit;
    out.push(sync.status === "already-current"
      ? `동기화: VM 사본이 이미 ${target}이다`
      : `동기화: ${sync.previous || "(없음)"} → ${target} (pack ${sync.packBytes} B)`);
    out.push(`저장소: ${sync.repo} → VM ${sync.vmPath} [${sync.branch || "detached"}, ${sync.mode}]`);
    if (sync.detached) out.push(`VM 브랜치는 바꾸지 않고 ${sync.vmHead}를 detached로 올렸다. VM 사본의 브랜치로 되돌리려면 그 브랜치의 체크아웃에서 commit 모드로 동기화한다`);
    if (sync.mode === "commit" && sync.linuxChanges.length) {
      out.push(`Linux 미커밋 변경 ${sync.linuxChanges.length}개는 보내지 않았다(snapshot 모드로 보낼 수 있다)`);
    } else if (sync.mode === "snapshot" && sync.linuxChanges.length && sync.snapshot) {
      out.push(`스냅샷에 담은 Linux 변경 ${sync.linuxChanges.length}개`);
    }
    out.push(...sync.linuxChanges.slice(0, 5).map((line) => `  ${line}`));
    if (sync.linuxChanges.length > 5) out.push(`  … 외 ${sync.linuxChanges.length - 5}개`);
  }
  if (build) {
    const state = build.ok ? "성공" : build.killed ? "중단(시간 초과 또는 취소)" : "실패";
    out.push(`${build.action === "test" ? "테스트" : "빌드"} ${state} — exit ${build.exitCode}, ${(build.durationMs / 1000).toFixed(1)}s, ${build.engine}`);
    out.push(`프로젝트: ${build.project}`);
    out.push(`빌드한 소스: VM HEAD ${build.source.head}${build.source.branch ? ` (${build.source.branch})` : " (detached 스냅샷)"}${build.source.status ? " · 빌드 전 변경 있음" : " · 빌드 전 변경 없음"}`);
    out.push(`도구: ${build.tool} (${build.toolVersion})`);
    out.push(`오류 ${build.errorCount}개 · 경고 ${build.warningCount}개`);
    if (build.errors.length) out.push("오류:", ...build.errors.map((line) => `  ${line}`));
    if (build.warnings.length) out.push("경고(앞 일부):", ...build.warnings.map((line) => `  ${line}`));
    if (build.testSummary.length) out.push("테스트 요약:", ...build.testSummary.map((line) => `  ${line}`));
    if (!build.ok && build.errorCount === 0) out.push("콘솔 끝부분:", ...build.consoleTail.map((line) => `  ${line}`));
    const after = build.statusAfter.split(/\r?\n/).filter((line) => line.trim());
    if (after.length) {
      out.push(`주의: 빌드 뒤 VM 사본에 무시되지 않는 파일 ${after.length}개가 생겼다. 다음 동기화는 이것 때문에 멈춘다:`, ...after.slice(0, 5).map((line) => `  ${line}`));
    }
    out.push(`로그(VM): ${build.logPath}`, `로그 사본(Linux): ${build.localLogPath}`);
  }
  if (result.evidence) out.push(`통과 기록: 커밋 ${result.evidence.commit} · 트리 ${result.evidence.tree} (git_integrate가 같은 트리를 합칠 때 통합 검사로 받는다)`);
  if (result.evidenceError) out.push(`통과 기록을 남기지 못했다: ${result.evidenceError}`);
  return out.join("\n");
}

export const defaultDeps = (cwd: string, run: Runner, signal?: AbortSignal): RunDeps => ({
  run,
  cwd,
  signal,
  now: () => Date.now(),
  lockDir: STATE_DIR,
  ledgerPath: vmBuildLedgerPath(),
  readConfig: async () => {
    const path = configPath();
    const text = await readFile(path, "utf8").catch(() => blocked(`설정 파일이 없다: ${path}`));
    return parseConfig(text, path);
  },
  saveLog: async (name, text) => {
    const dir = join(STATE_DIR, "logs");
    await mkdir(dir, { recursive: true });
    const path = join(dir, name);
    await writeFile(path, text);
    return path;
  },
});

const vmBuildTool: CustomToolFactory = (pi) => ({
  name: "vm_build",
  label: "VM Build",
  // VM 빌드 때만 쓰므로 시작 프롬프트에는 명령 목록으로만 제공한다.
  loadMode: "discoverable",
  ...AFTER_CHANGES,
  description:
    "Push the Linux source of truth one way to its Windows VM copy over SSH (mapping in ~/.omp/agent/vm-build.json, e.g. `ssh winboat`), then optionally build or test it there. "
    + "mode commit fast-forwards the VM branch to the Linux branch HEAD; mode snapshot also sends uncommitted Linux changes as a detached snapshot commit (Linux index, refs and files stay untouched). "
    + "A linked worktree uses its main checkout's mapping. With `status` true nothing is changed or locked: it reports the VM HEAD, branch or detached (own snapshot or foreign), dirty lines and how the VM branch tip relates to Linux <branch> and origin/<branch> (equal/behind/ahead/diverged/unknown); `branch` picks the branch to compare when Linux HEAD is detached; incompatible with `project` and `revision`. "
    + "With `branch` + `revision` (commit mode) the VM branch is fast-forwarded to that commit only when it is reachable from Linux refs/heads/<branch> or refs/remotes/origin/<branch>, the VM is on that branch (or on this tool's own snapshot that left it), clean, and its tip is an ancestor of the commit; otherwise it stops and never falls back to detached, so it works from a worktree or detached checkout. git_finalize and git_integrate run this automatically after publishing when the repo is mapped (skipped if another vm_build holds the lock). "
    + "When the Linux branch differs from the VM's branch or the VM lacks it (session wt/<topic> branches), or `revision` names a commit, the commit is checked out detached in the VM; no VM branch is switched, created or moved, and a later commit-mode sync from the VM branch's checkout returns to it. "
    + "A passing build (exit 0) on a clean synced copy is recorded with its commit and git tree in ~/.omp/vm-build/builds.jsonl; git_integrate accepts that record as the integration check when the integrated tree is identical. "
    + "Transfers only missing objects (thin pack via scp + git index-pack); never resets, cleans, force-checks-out or mirrors, so ignored build outputs in the VM copy stay. "
    + "Stops without changing anything when the VM copy is dirty, detached outside its own snapshot, or (same branch) holds commits Linux lacks. "
    + "A mapping's optional `ignoreDirty` (repo-relative git glob paths, e.g. a program's runtime cfg) leaves those VM-only changes out of every dirty check; a sync that would change such a file still fails in git checkout/merge. "
    + "With `project` (repo-relative .sln/*proj) it runs MSBuild (default) or `dotnet build|test` in the VM at BelowNormal priority with -m:1 by default, and returns exit code, errors, test summary, the VM HEAD it built and log paths; outputs stay in the VM. "
    + "Build only: Run/Deploy/Publish/Install targets and Pre/PostBuildEvent properties are rejected. Not for CUELO's own server deploy. One run at a time per PC. "
    + "A cancel starts no further command and returns status cancelled, saying whether the VM copy may already have changed.",
  parameters: pi.zod.object({
    repo: pi.zod.string().optional().describe("Linux repository (any path inside it); default session cwd"),
    mode: pi.zod.enum(["commit", "snapshot"]).optional().describe("commit (default): branch HEAD only. snapshot: include uncommitted working-tree changes"),
    revision: pi.zod.string().optional().describe("Commit to build instead of HEAD (commit mode only), e.g. the rebased commit git_integrate names; must be reachable from a ref of this repository"),
    branch: pi.zod.string().optional().describe("Target VM branch to fast-forward to `revision` (commit mode), e.g. main; with status, the branch to compare"),
    status: pi.zod.boolean().optional().describe("Read-only: report VM copy state and its relation to Linux <branch> and origin/<branch>; changes nothing, takes no lock"),
    project: pi.zod.string().optional().describe("Repo-relative .sln/.slnx/*proj to build or test after syncing; omit to sync only"),
    action: pi.zod.enum(["build", "test"]).optional().describe("build (default) or test (dotnet test)"),
    engine: pi.zod.enum(["msbuild", "dotnet"]).optional().describe("msbuild (default for build) or dotnet (needed for net10 and for test)"),
    configuration: pi.zod.string().optional().describe("Configuration, e.g. Debug or Release"),
    platform: pi.zod.string().optional().describe("Platform, e.g. x86, Any CPU"),
    target: pi.zod.string().optional().describe("MSBuild target(s), e.g. Rebuild. Run/Deploy/Publish/Install are rejected"),
    msbuildProperties: pi.zod.record(pi.zod.string()).optional().describe("Extra -p:Name=Value properties"),
    restore: pi.zod.boolean().optional().describe("Allow NuGet restore (network); default false"),
    maxCpuCount: pi.zod.number().optional().describe("MSBuild -m node count, 1-4 (default 1)"),
    maxErrors: pi.zod.number().optional().describe("Error lines to return (default 20, max 200)"),
    timeoutSeconds: pi.zod.number().optional().describe("Build time limit in seconds (default 900, max 3600)"),
  }),

  async execute(_toolCallId, params, onUpdate, _ctx, signal) {
    onUpdate?.({ content: [{ type: "text", text: "Linux 소스를 VM 사본에 반영하는 중입니다." }], details: { phase: "sync" } });
    const result = await runVmBuild(params as VmBuildParams, defaultDeps(pi.cwd, runProcess, signal));
    return { content: [{ type: "text", text: formatVmBuildResult(result) }], details: result };
  },
});

/**
 * vm_exec and vm_serve run arbitrary scripts, so their target comes only from the installed mapping: the
 * CUELO_VM_BUILD_CONFIG override vm_build accepts would let a caller point them at another SSH host.
 */
export async function readPinnedVmConfig(home: string = homedir()): Promise<VmBuildConfig> {
  const path = join(home, ".omp", "agent", "vm-build.json");
  const text = await readFile(path, "utf8").catch(() => blocked(`설정 파일이 없다: ${path}`));
  return parseConfig(text, path);
}

const execDeps = (cwd: string, signal: AbortSignal | undefined, onOutput?: (line: string) => void): ExecDeps =>
  ({ run: runProcess, stream: streamProcess, cwd, readConfig: () => readPinnedVmConfig(), signal, onOutput });

const SCRIPT_RULES = "The script is copied as a file and run with powershell -File (Windows PowerShell 5.1), so multi-line blocks, quotes and Korean text arrive intact; "
  + "output returns as UTF-8 text with error-stream lines prefixed `[stderr] `. Target is only the build VM named in ~/.omp/agent/vm-build.json; there is no host parameter. "
  + "Not for production servers, deploys or anything outside that VM.";

// The core refuses a tool command run after `cd` when a path-named parameter is omitted, because it could resolve against the
// session directory. `x-omp-path: false` exempts `cwd`, a path inside the VM. pi.zod cannot carry that mark, so these are JSON schemas.
const SCRIPT_PARAMETERS = {
  script: { type: "string", description: "Linux path of a .ps1 file, relative to the session cwd; exactly one of script or command" },
  command: { type: "string", description: "PowerShell source to run; exactly one of script or command" },
  args: { type: "array", items: { type: "string" }, description: "Positional arguments for the script" },
  cwd: { type: "string", description: "Working directory in the VM, absolute Windows path", "x-omp-path": false },
};

const vmExecTool: CustomToolFactory = (pi) => ({
  name: "vm_exec",
  label: "VM Exec",
  loadMode: "discoverable",
  description:
    "Run a PowerShell script file (`script`) or inline source (`command`) in the mapped Windows build VM and return its exit code and output. "
    + SCRIPT_RULES
    + " Exit code: the script's `exit N`; 1 for an uncaught error; otherwise that of the last native command it ran. On timeout or cancel the script's process tree in the VM is stopped. "
    + "For a process that must keep running (dev server), use vm_serve as a bash service instead.",
  parameters: {
    type: "object",
    properties: {
      ...SCRIPT_PARAMETERS,
      timeoutSeconds: { type: "number", description: "Time limit in seconds (default 300, max 3600)" },
      maxOutputChars: { type: "number", description: "Output characters to return, keeping the end (default 200000, max 2000000)" },
    },
    additionalProperties: false,
  },

  async execute(_toolCallId, params, _onUpdate, _ctx, signal) {
    const result = await runVmExec(params as VmExecParams, execDeps(pi.cwd, signal));
    return { content: [{ type: "text", text: formatVmExecResult(result) }], details: result, isError: !result.ok };
  },
});

const vmServeTool: CustomToolFactory = (pi) => ({
  name: "vm_serve",
  label: "VM Serve",
  loadMode: "discoverable",
  description:
    "Keep a PowerShell script running in the mapped Windows build VM (a dev server) and forward local TCP ports to it. Run it as a bash service "
    + "(`name` set, with `ready.log` matching the server's own start line). A service shell has no tool commands, so the service command is the CLI: "
    + "`bun --no-install ~/.omp/agent/tools/vm-build/index.ts serve --script <absolute path>.ps1 --forward 15076:5076`. It stays in the foreground, prints the script's output, "
    + "and when the service is stopped it stops the script's process tree in the VM before exiting. `forward` items are `<port on this PC>:<port in the VM>`, loopback on both sides. "
    + "A later vm_serve with the same `name` first stops a leftover run. "
    + SCRIPT_RULES,
  parameters: {
    type: "object",
    properties: {
      ...SCRIPT_PARAMETERS,
      forward: { type: "array", items: { type: "string" }, description: "Port forwards, each `<local 1024-65535>:<VM port>`" },
      name: { type: "string", description: "Run name (letters, digits, _ and -); default derived from the forwards" },
    },
    additionalProperties: false,
  },

  async execute(_toolCallId, params, onUpdate, _ctx, signal) {
    const lines: string[] = [];
    const result = await runVmServe(params as VmServeParams, execDeps(pi.cwd, signal, (line) => {
      lines.push(line);
      if (lines.length > 400) lines.splice(0, lines.length - 400);
      onUpdate?.({ content: [{ type: "text", text: line }], details: { phase: "serve" } });
    }));
    return { content: [{ type: "text", text: [...lines, formatVmExecResult(result)].join("\n") }], details: result, isError: !result.ok };
  },
});

const factory: CustomToolFactory = async (pi) => [await vmBuildTool(pi), await vmExecTool(pi), await vmServeTool(pi)].flat();

export default factory;

const EXEC_USAGE = "usage: index.ts exec|serve (--script <file> | --command <text>) [--arg <value>]... [--cwd <vm dir>] [--timeout <s>] [--forward <local>:<vm>]... [--name <run name>]";

/** `index.ts exec …` and `index.ts serve …`: the same runs as the vm_exec and vm_serve tools, as a foreground process. */
async function runExecCli(mode: "exec" | "serve", argv: string[]): Promise<number> {
  const params: VmExecParams & VmServeParams = {};
  for (let i = 0; i < argv.length; i++) {
    const value = () => argv[++i] ?? blocked(EXEC_USAGE);
    switch (argv[i]) {
      case "--script": params.script = value(); break;
      case "--command": params.command = value(); break;
      case "--arg": (params.args ??= []).push(value()); break;
      case "--cwd": params.cwd = value(); break;
      case "--timeout": params.timeoutSeconds = Number(value()); break;
      case "--forward": (params.forward ??= []).push(value()); break;
      case "--name": params.name = value(); break;
      default: blocked(EXEC_USAGE);
    }
  }
  const stop = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(name, () => stop.abort());
  const deps = execDeps(process.cwd(), stop.signal, (line) => console.log(line));
  const result = mode === "exec" ? await runVmExec(params, deps) : await runVmServe(params, deps);
  if (result.status !== "ran") console.error(result.reason);
  else if (result.timedOut) console.error(`시간 초과. ${result.stopError ?? "VM의 스크립트 프로세스를 끝냈다."}`);
  return result.status === "blocked" ? 2 : result.status === "cancelled" ? 130 : result.timedOut ? 124 : result.exitCode ?? 1;
}

const USAGE = "usage: index.ts [--repo <path>] [--mode commit|snapshot] [--revision <commit>] [--branch <name>] [--status] [--project <rel>] [--action build|test] [--engine msbuild|dotnet] "
  + "[--configuration <c>] [--platform <p>] [--target <t>] [--property Name=Value]... [--restore] [--max-cpu <n>] [--timeout <s>] [--json]";

export function parseCliArgs(argv: string[]): { params: VmBuildParams; json: boolean } {
  const params: VmBuildParams = {};
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === "--restore") { params.restore = true; continue; }
    if (key === "--status") { params.status = true; continue; }
    if (key === "--json") { json = true; continue; }
    const value = argv[++i];
    if (value === undefined) throw new Error(USAGE);
    switch (key) {
      case "--repo": params.repo = value; break;
      case "--mode": params.mode = value as SyncMode; break;
      case "--revision": params.revision = value; break;
      case "--branch": params.branch = value; break;
      case "--project": params.project = value; break;
      case "--action": params.action = value as BuildAction; break;
      case "--engine": params.engine = value as BuildEngine; break;
      case "--configuration": params.configuration = value; break;
      case "--platform": params.platform = value; break;
      case "--target": params.target = value; break;
      case "--max-cpu": params.maxCpuCount = Number(value); break;
      case "--timeout": params.timeoutSeconds = Number(value); break;
      case "--property": {
        const at = value.indexOf("=");
        if (at <= 0) throw new Error(USAGE);
        params.msbuildProperties = { ...params.msbuildProperties, [value.slice(0, at)]: value.slice(at + 1) };
        break;
      }
      default: throw new Error(USAGE);
    }
  }
  return { params, json };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const mode = process.argv[2];
    if (mode === "exec" || mode === "serve") process.exit(await runExecCli(mode, process.argv.slice(3)));
    const { params, json } = parseCliArgs(process.argv.slice(2));
    const result = await runVmBuild(params, defaultDeps(process.cwd(), runProcess));
    console.log(json ? JSON.stringify(result) : formatVmBuildResult(result));
    process.exit(result.ok ? 0 : 1);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}
