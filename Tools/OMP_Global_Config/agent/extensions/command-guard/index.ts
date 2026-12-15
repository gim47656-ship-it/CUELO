import { execFile } from "node:child_process";
import { connect } from "node:net";
import { appendFileSync, existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { isToolCallEventType, type ExtensionAPI, type ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { resolveToCwd } from "@oh-my-pi/pi-coding-agent/tools/path-utils";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import {
  characterTarget,
  confirmCharacterIntent,
  containsCharacterSummonMarker,
  malformedSummonMarkerReason,
  parseCharacterSummonMarker,
  parseCharacterIntent,
  parseCharacterSummonDirectives,
  rewriteTaskInputForCharacterSummon,
  type CharacterAlias,
} from "../character-voice";
import { onSessionLifecycle } from "../lib/session-identity";
import { configuredPlanner, renderPlan, type DispatchPlanner, type PlanOutcome } from "../lib/agy-planner";
import { readSpawnBrief, readSpawnSteps } from "../lib/spawn-brief.mjs";
import { didNotSucceed, toolNonSuccess } from "../lib/tool-outcome";
import { selectGitExecutor, type GitExecutor } from "../../tools/git-finalizer/wsl-git";
import { defaultExec as egoBrowserExec, isNativeLinux, linuxHostPath } from "../../tools/ego-browser/index";

import { isNotRepositoryDiagnostic, matchBlockedCommand, WRANGLER_CONFIG_NAMES, type WranglerPathUse } from "./matcher";
import { pythonEnvHint } from "./python-env-hint";
import { createRestartNoticeGate } from "./restart-notice";
import { hostSystemChangeHint } from "./host-change-hint";
import { matchPtyBash } from "./pty-guard";
import { buildConcurrencyBlockReason, type BuildResourceReaders } from "./build-concurrency";
import { createBuildReservationStore, type BuildReservationStore } from "./build-reservations";
import { overlapChoice, PLAN_RECORD_ENTRY, planForRouting, planNeed, planRouting, recordPlanHold, restorePlanGateState, runPlan, type PlanGateDecision, type PlanGateState, type PlanNeed } from "./plan-gate";
import {
  bindSpawnAliases,
  bindTaskGuardSession,
  bindWriterOwners,
  claimSharedWriters,
  cancelRequestedIds,
  cancelRequestedKeys,
  createEgoLiteProbe,
  createLinuxEgoProbe,
  createOwnershipState,
  createTaskGuardState,
  createWriterClaimState,
  decideOwnerWrite,
  dropOwnedChildren,
  hasUnreportedChildren,
  matchBlockedEvalGateOrigin,
  matchBlockedEvalModelBridge,
  matchRelayBrowserOpen,
  matchUserEgoAppCdp,
  noteUserRedirect,
  noteCancelRequested,
  readCancelledChildIds,
  readSettledTaskIds,
  readSpawnProgress,
  registerSpawnedMakers,
  releaseCancelledSpawns,
  noteOwnershipWrites,
  OWNERSHIP_MAIN_WRITER,
  reportOwnedChildren,
  reserveTaskCall,
  reservedMakers,
  resetOwnershipState,
  scopeGrantDirectory,
  resetTaskGuardState,
  resetWriterClaimState,
  settleSharedWriters,
  settleTaskCall,
  stripScopePrefix,
  unbindTaskGuardSession,
  unbindWriterOwners,
  writerOwnersOf,
  type EvalCallInput,
  type MakerSpawn,
  type OwnershipOutsideRow,
  type OwnershipState,
  type RunningTaskJob,
  type TaskCallInput,
  type TaskCallOutcome,
  type TaskJobRow,
  type TreeSnapshot,
  type WriterOwnerView,
} from "./task-guard";

/** 사용자 ego lite 앱(Linux `~/.local/bin/ego-lite`)의 DevTools 포트 파일. 다른 PC에는 없다. */
const USER_EGO_PORT_PATH = join(homedir(), ".local", "share", "ego-lite-gui", "chromium-profile", "DevToolsActivePort");
function readUserEgoDevToolsPort(): string | undefined {
  try {
    return readFileSync(USER_EGO_PORT_PATH, "utf8").split("\n")[0];
  } catch {
    return undefined;
  }
}

/** ego Chromium CDP(`ego_browser` Linux 경로의 대체 대상)가 지금 연결을 받는지. 짧게만 기다린다. */
function egoCdpListening(): Promise<boolean> {
  const configured = Number(process.env.EGO_LITE_CDP_PORT || 32899);
  const port = Number.isInteger(configured) && configured > 0 ? configured : 32899;
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const socket = connect({ host: "127.0.0.1", port });
  const finish = (listening: boolean) => {
    socket.destroy();
    resolve(listening);
  };
  socket.setTimeout(500, () => finish(false));
  socket.once("connect", () => finish(true));
  socket.once("error", () => finish(false));
  return promise;
}

/**
 * ego가 있는 PC인지. `browser.open`이 든 eval 셀에서만 묻는다. Windows·WSL은 `ego-browser --version`을 프로세스당
 * 한 번, 네이티브 Linux는 `ego_browser` 도구가 붙는 Linux 호스트와 떠 있는 ego를 매번 본다.
 */
const egoLiteAvailable = isNativeLinux()
  ? createLinuxEgoProbe({
      hostInstalled: () => existsSync(linuxHostPath()),
      appPortFileExists: () => existsSync(USER_EGO_PORT_PATH),
      cdpListening: egoCdpListening,
    })
  : createEgoLiteProbe(egoBrowserExec);

/** eval이 자동으로 고르는 관리 Python 환경(코어 `getPythonEnvDir()` 기본값). Linux에만 안내한다. */
function managedPythonPath(): string | undefined {
  if (process.platform !== "linux") return undefined;
  const python = join(homedir(), ".omp", "python-env", "bin", "python");
  return existsSync(python) ? python : undefined;
}

function normalizeRepositoryPath(value: string): string {
  return resolve(value).replace(/\\/g, "/").toLowerCase();
}

/** git status/hash-object가 주는 상대경로를 소유 판정과 같은 기준으로 정규화한다. */
function normalizeRelativePath(value: string): string {
  return value.replace(/\\/g, "/").toLowerCase();
}

/** 이벤트 컨텍스트의 세션 cwd. CUELO처럼 process.cwd()가 세션 cwd가 아닐 수 있어 우선한다. */
function eventSessionCwd(ctx: { cwd?: string } | undefined): string {
  return typeof ctx?.cwd === "string" && ctx.cwd ? resolve(ctx.cwd) : process.cwd();
}

/** package.json 이름이 이것인 폴더는 CUELO 소스(비공개 저장소·worktree·공개 사본)나 설치본이다. */
const CUELO_PACKAGE_NAME = "cuelo";
const UNATTENDED_HEADER = "[CUELO:슈퍼모드]\n사용자가 이 요청에 무인 진행을 직접 골랐습니다. ask로 묻지 말고, 되돌릴 수 있는 구현 세부는 스스로 정해 진행하세요. 아직 승인받지 않은 단계는 실행하지 말고 미루되, 그와 무관한 작업은 계속하세요. 가드, 권한, 승인 절차를 우회하지 마세요. 이 표시는 권한 부여가 아닙니다. 끝에 막힌 항목과 미룬 단계를 보고하세요.";

/**
 * `dir/package.json`이 CUELO 패키지인가. 그 자리에 아무것도 없을 때(lstat ENOENT, `dir`이 설정 파일처럼 폴더가 아니면 ENOTDIR)만
 * 아니라고 본다. 깨진 링크·권한 오류·풀 수 없는 내용은 CUELO로 본다(증명하지 못한 쪽은 막는다).
 */
function isCueloPackageDirectory(dir: string): boolean {
  const manifest = join(dir, "package.json");
  try {
    lstatSync(manifest);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifest, "utf8"));
  } catch {
    return true;
  }
  return Boolean(parsed && typeof parsed === "object" && "name" in parsed && parsed.name === CUELO_PACKAGE_NAME);
}

/** 실제 경로(`argument`면 가장 가까운 기존 조상)의 어느 조상에도 CUELO package.json이 없고 `~/cuelo-run` 아래도 아닌가. */
function isRealPathOutsideCuelo(real: string): boolean {
  const install = join(homedir(), "cuelo-run");
  const installReal = existsSync(install) ? realpathSync(install) : install;
  if (real === installReal || real.startsWith(`${installReal}${sep}`)) return false;
  for (let dir = real; ; dir = dirname(dir)) {
    if (isCueloPackageDirectory(dir)) return false;
    if (dirname(dir) === dir) return true;
  }
}

/**
 * 경로가 CUELO 소스·설치본 밖임이 증명되는가(command-guard의 wrangler 배포 판정, `use`는 `WranglerPathUse`). `project`면
 * wrangler가 하듯 그 폴더의 실제 경로부터 위로 올라가며 설정 파일 자리를 보고, 있는 파일은 실제 경로도 밖이어야 한다.
 * 그 자리에 아무것도 없을 때(ENOENT·ENOTDIR)만 건너뛰고, 깨진 링크·읽기 오류는 증명 실패다.
 */
function isOutsideCuelo(path: string, use: WranglerPathUse): boolean {
  let current = resolve(path);
  let real: string;
  for (;;) {
    try {
      real = realpathSync(current);
      break;
    } catch {
      if (use !== "argument") return false;
      const parent = dirname(current);
      if (parent === current) return false;
      current = parent;
    }
  }
  if (!isRealPathOutsideCuelo(real)) return false;
  if (use !== "project") return true;
  for (let dir = real; ; dir = dirname(dir)) {
    for (const name of WRANGLER_CONFIG_NAMES) {
      const candidate = join(dir, name);
      try {
        lstatSync(candidate);
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
        if (code === "ENOENT" || code === "ENOTDIR") continue;
        return false;
      }
      let target: string;
      try {
        target = realpathSync(candidate);
      } catch {
        return false;
      }
      if (!isRealPathOutsideCuelo(target)) return false;
    }
    if (dirname(dir) === dir) return true;
  }
}

/**
 * 세션이 소유한 task job(running+recent)을 읽는다. 조회 API가 없거나 실패하면 undefined로 두어 등록 여부를
 * 모르는 것으로 다룬다. 빈 registry로 간주하면 실제로 등록된 child의 예약을 해제할 수 있다.
 */
function readTaskJobRegistry(ctx: unknown): TaskJobRow[] | undefined {
  if (!ctx || typeof ctx !== "object" || !("getAsyncJobSnapshot" in ctx)) return undefined;
  const read = ctx.getAsyncJobSnapshot;
  if (typeof read !== "function") return undefined;
  let snapshot: unknown;
  try {
    snapshot = read.call(ctx, { recentLimit: Number.MAX_SAFE_INTEGER });
  } catch {
    return undefined;
  }
  if (!snapshot || typeof snapshot !== "object" || !("running" in snapshot) || !("recent" in snapshot)) {
    return undefined;
  }
  if (!Array.isArray(snapshot.running) || !Array.isArray(snapshot.recent)) return undefined;
  const rows: TaskJobRow[] = [];
  for (const job of [...snapshot.running, ...snapshot.recent]) {
    if (!job || typeof job !== "object" || !("type" in job) || job.type !== "task") continue;
    if (!("id" in job) || typeof job.id !== "string") continue;
    if (!("startTime" in job) || typeof job.startTime !== "number") continue;
    const agentId = "agentId" in job && typeof job.agentId === "string" ? job.agentId : undefined;
    rows.push({ id: job.id, startTime: job.startTime, ...(agentId ? { agentId } : {}) });
  }
  return rows;
}

/**
 * 세션이 소유한 실행 중 task job만 읽는다. core snapshot은 소유 세션 기준이라 child가 아니라 부모 ctx로 읽어야 한다.
 * core cancel()은 status만 `cancelled`로 바꾸고 곧바로 running에서 빼며, endTime은 실행이 실제로 끝날 때 찍는다.
 * 그래서 recent의 `cancelled`이면서 endTime이 없는 job도 아직 쓰고 있을 수 있는 실행으로 본다(jev-runtime의
 * pendingCancels 판정과 같은 기준). 조회 API가 없거나 실패하면 undefined(소유자 미상)이며, 빈 목록으로 대신하지 않는다.
 */
function readRunningTaskJobs(ctx: unknown): RunningTaskJob[] | undefined {
  if (!ctx || typeof ctx !== "object" || !("getAsyncJobSnapshot" in ctx)) return undefined;
  const read = ctx.getAsyncJobSnapshot;
  if (typeof read !== "function") return undefined;
  let snapshot: unknown;
  try {
    snapshot = read.call(ctx, { recentLimit: Number.MAX_SAFE_INTEGER });
  } catch {
    return undefined;
  }
  if (!snapshot || typeof snapshot !== "object" || !("running" in snapshot) || !Array.isArray(snapshot.running)) {
    return undefined;
  }
  const recent: unknown[] = "recent" in snapshot && Array.isArray(snapshot.recent) ? snapshot.recent : [];
  const cancelling = recent.filter((job) =>
    !!job && typeof job === "object" && "status" in job && job.status === "cancelled" &&
    !("endTime" in job && typeof job.endTime === "number"));
  const jobs: RunningTaskJob[] = [];
  for (const job of [...snapshot.running, ...cancelling]) {
    if (!job || typeof job !== "object" || !("type" in job) || job.type !== "task") continue;
    if (!("id" in job) || typeof job.id !== "string" || !job.id) continue;
    const agentId = "agentId" in job && typeof job.agentId === "string" && job.agentId ? job.agentId : undefined;
    jobs.push({ id: job.id, ...(agentId ? { agentId } : {}) });
  }
  return jobs;
}

/** edit·write 대상. core가 edit 이벤트 입력에 hashline 헤더를 풀어 `path`(한 파일)·`paths`(여러 파일)로 넣는다. */
function writeTargets(input: unknown): string[] {
  if (!input || typeof input !== "object") return [];
  const record = input as Record<string, unknown>;
  const raw: unknown[] = [...(Array.isArray(record.paths) ? record.paths : []), record.path];
  return [...new Set(raw.flatMap((value) => (typeof value === "string" && value.trim() ? [value.trim()] : [])))];
}

/**
 * OwnershipGuard의 `outside=none`이 아닌 완료 보고를 한 줄씩 덧붙이는 기록. 실행 프로필의 agent 루트
 * (routing-ledger.jsonl·steering-gate-miss.jsonl과 같은 자리)에 둔다. 원장 레코드 종류는 늘리지 않는다.
 */
export const OWNERSHIP_OUTSIDE_LOG_PATH = join(import.meta.dir, "..", "..", "ownership-outside.jsonl");

export interface CommandGuardDeps {
  /** 범위 밖 변경 기록 파일. 테스트만 바꾼다. 기본은 OWNERSHIP_OUTSIDE_LOG_PATH다. */
  ownershipOutsideLog?: string;
  buildResourceReaders?: BuildResourceReaders;
  buildReservationStore?: BuildReservationStore;
  /** 발주 전 플래너. 테스트만 바꾼다. 비우면 `modelRoles.dispatchPlanner` 설정을 따르고, null이면 계획 게이트를 끈다. */
  dispatchPlanner?: DispatchPlanner | null;
}

/**
 * bash 도구의 `cwd` 인자를 코어 bash와 같은 규칙으로 푼다. WSL에서 `E:/x`·`E:\x`는 코어가
 * `/mnt/e/x`에서 실행하므로, `path.resolve`로 `<세션 cwd>/E:/x`를 만들면 없는 경로의 저장소를
 * 증명하지 못해 다른 저장소의 git까지 막는다. 첫 판정 전에 명령을 동기적으로 읽어야 하므로 sync다.
 */
function bashToolCwd(sessionCwd: string, inputCwd: string): string {
  try {
    return resolve(resolveToCwd(inputCwd, sessionCwd));
  } catch {
    // 내부 URL 등 코어가 거절한 cwd는 기존 판정으로 넘긴다.
    return resolve(sessionCwd, inputCwd);
  }
}

/**
 * terminal id가 가리키는 현재 미보고 entry key를 await 전에 고정한다. 같은 child 이름을 다시 써도
 * reportOwnedChildren에 exact key를 넘기므로 먼저 끝난 capture가 새 항목을 소비하지 않는다.
 */
function exactUnreportedOwnedChildKeys(
  state: OwnershipState,
  ids: readonly string[],
): string[] {
  const keys: string[] = [];
  const selected = new Set<string>();
  for (const id of ids) {
    let foundKey: string | undefined;
    let foundOrder = Number.POSITIVE_INFINITY;
    for (const [key, entry] of state.entries) {
      if (entry.reported || (key !== id && !entry.aliases.includes(id))) continue;
      if (entry.startOrder >= foundOrder) continue;
      foundKey = key;
      foundOrder = entry.startOrder;
    }
    if (!foundKey || selected.has(foundKey)) continue;
    selected.add(foundKey);
    keys.push(foundKey);
  }
  return keys;
}

/** await 전후의 maker 예약이 같은지 확인해 재사용된 toolCallId나 rollback된 예약을 구분한다. */
function sameMakerReservation(
  expected: readonly MakerSpawn[],
  actual: MakerSpawn[] | undefined,
): actual is MakerSpawn[] {
  if (!actual || actual.length !== expected.length) return false;
  for (let index = 0; index < expected.length; index += 1) {
    const left = expected[index];
    const right = actual[index];
    if (
      !left ||
      !right ||
      left.name !== right.name ||
      left.index !== right.index ||
      left.isolated !== right.isolated ||
      left.ownedPaths.length !== right.ownedPaths.length
    ) {
      return false;
    }
    for (let pathIndex = 0; pathIndex < left.ownedPaths.length; pathIndex += 1) {
      if (left.ownedPaths[pathIndex] !== right.ownedPaths[pathIndex]) return false;
    }
  }
  return true;
}

async function gitCommonDirectory(directory: string): Promise<string | undefined> {
  try {
    const git = await selectGitExecutor(directory);
    const output = await runGit(
      git,
      directory,
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    );
    const commonDirectory = output?.trim();
    // Windows git은 `D:/repo/.git`을 돌려준다. Linux git 쪽 `/mnt/d/repo/.git`과 같은 키가 되게 되돌린다.
    return commonDirectory ? normalizeRepositoryPath(git.toPosix(commonDirectory)) : undefined;
  } catch {
    return undefined;
  }
}

// common-dir 조회 promise는 디렉터리별로 공유한다. CUELO처럼 한 프로세스가 여러 세션을 띄우면
// process.cwd()는 세션 cwd가 아니므로, 세션 저장소는 이벤트마다 ctx.cwd로 판정한다.
// 실패는 현재 판정에서 보수적으로 차단하되 영구 negative cache로 남기지 않는다.
const commonDirectoryCache = new Map<string, Promise<string | undefined>>();

function cachedCommonDirectory(directory: string): Promise<string | undefined> {
  const cacheKey = normalizeRepositoryPath(directory);
  const cached = commonDirectoryCache.get(cacheKey);
  if (cached) return cached;
  const pending = gitCommonDirectory(directory);
  commonDirectoryCache.set(cacheKey, pending);
  void pending.then((commonDirectory) => {
    if (commonDirectory === undefined && commonDirectoryCache.get(cacheKey) === pending) {
      commonDirectoryCache.delete(cacheKey);
    }
  });
  return pending;
}

/**
 * 대상 디렉터리가 세션 저장소인지 가르는 판정과, 그 판정이 증명하지 못해 차단으로 기운 대상(세션이나 대상의 common-dir을
 * 얻지 못함). 후자만 outsideRepositoryMatcher가 "어느 저장소에도 속하지 않음"을 따로 확인한다.
 */
async function repositoryMatcher(
  sessionCwd: string,
  targetDirectories: readonly string[],
): Promise<{ isSessionRepository: (directory: string) => boolean; unproven: string[] }> {
  const targets = new Map<string, string>();
  for (const directory of targetDirectories) {
    const normalized = normalizeRepositoryPath(directory);
    if (!targets.has(normalized)) targets.set(normalized, directory);
  }
  const sessionPending = cachedCommonDirectory(sessionCwd);
  const targetEntries = [...targets.entries()];
  const targetPending = targetEntries.map(([, directory]) => cachedCommonDirectory(directory));
  const [sessionCommonDirectory, targetCommonDirectories] = await Promise.all([
    sessionPending,
    Promise.all(targetPending),
  ]);
  const resolvedTargets = new Map(
    targetEntries.map(([normalized], index) => [normalized, targetCommonDirectories[index]]),
  );
  const unproven = targetEntries.flatMap(([, directory], index) =>
    !sessionCommonDirectory || !targetCommonDirectories[index] ? [directory] : [],
  );
  const isSessionRepository = (directory: string): boolean => {
    if (!directory) return true;
    const normalized = normalizeRepositoryPath(directory);
    // 1차 target 수집 뒤 입력이 달라져 미리 확인하지 않은 directory가 나타나도 허용하지 않는다.
    if (!resolvedTargets.has(normalized)) return true;
    const commonDirectory = resolvedTargets.get(normalized);
    // 세션 또는 대상의 common-dir을 증명할 수 없으면 같은 저장소로 보고 차단한다.
    return (
      !sessionCommonDirectory ||
      !commonDirectory ||
      commonDirectory === sessionCommonDirectory
    );
  };
  return { isSessionRepository, unproven };
}

/**
 * Linux git 호출 대상 디렉터리마다 하네스가 Windows `git.exe`로 다룰 저장소인지 미리 판정한다. 판정은
 * git_finalize·앱·소유권 스냅샷과 같은 `selectGitExecutor`다. 1차 수집에 없던 디렉터리는 막지 않는다.
 */
async function windowsGitMatcher(targetDirectories: readonly string[]): Promise<(directory: string) => boolean> {
  const verdicts = new Map<string, boolean>();
  await Promise.all(
    [...new Set(targetDirectories)].map(async (directory) => {
      verdicts.set(directory, (await selectGitExecutor(directory)).windows);
    }),
  );
  return (directory) => verdicts.get(directory) === true;
}

/** 아직 없을 수 있는 경로의 가장 가까운 기존 조상 폴더(자기 자신 포함). 없으면 undefined. */
function nearestExistingDirectory(path: string): string | undefined {
  let current = resolve(path);
  for (;;) {
    try {
      if (statSync(current).isDirectory()) return current;
    } catch {
      // 없는 경로는 조상으로 올라간다.
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/**
 * 대상 디렉터리(아직 없을 수 있다)가 git이 찾는 어느 저장소에도 속하지 않는지. 가장 가까운 기존 조상에서 git 자신의 저장소
 * 탐색을 돌려 "not a git repository"로 끝날 때만 참이다. git 실행 실패·시간 초과·다른 오류는 증명이 아니므로 거짓(차단)이다.
 * 같은 탐색을 실제 명령의 git도 하므로, 참이면 그 위치의 git add·commit은 세션 저장소에 닿지 못한다.
 */
async function outsideRepositoryMatcher(targetDirectories: readonly string[]): Promise<(directory: string) => boolean> {
  const verdicts = new Map<string, boolean>();
  await Promise.all(
    [...new Set(targetDirectories)].map(async (directory) => {
      const ancestor = nearestExistingDirectory(directory);
      if (!ancestor) return;
      const git = await selectGitExecutor(ancestor);
      const { promise, resolve: settle } = Promise.withResolvers<boolean>();
      execFile(
        git.command,
        ["rev-parse", "--git-dir"],
        {
          cwd: ancestor,
          encoding: "utf8",
          windowsHide: true,
          timeout: GIT_SPAWN_TIMEOUT_MS,
          env: { ...process.env, LC_ALL: "C", LANG: "C", LANGUAGE: "C" },
        },
        (error, _stdout, stderr) => settle(Boolean(error) && isNotRepositoryDiagnostic(String(stderr))),
      );
      verdicts.set(directory, await promise);
    }),
  );
  return (directory) => verdicts.get(directory) === true;
}

/**
 * 대상 디렉터리(아직 없을 수 있다)의 실제 경로가 임시 루트(os.tmpdir()·/tmp) 아래이고 세션 cwd·세션 작업 트리와 겹치지 않는지.
 * 기존 조상의 realpath로 보므로 /tmp 아래 심볼릭 링크가 세션 저장소를 가리키면 임시로 보지 않는다. 세션 cwd가 저장소의
 * 하위 폴더일 때 같은 작업 트리의 다른 폴더를 임시로 보지 않도록 작업 트리 root(`sessionRoot`)도 함께 지킨다. root를
 * 알아내지 못했으면(`undefined`) 무엇도 임시로 보지 않는다. `null`은 세션이 어느 저장소에도 속하지 않음이 증명된 경우다.
 */
function temporaryDirectoryMatcher(sessionCwd: string, sessionRoot: string | null | undefined): (directory: string) => boolean {
  if (sessionRoot === undefined) return () => false;
  const real = (path: string): string | undefined => {
    const ancestor = nearestExistingDirectory(path);
    if (!ancestor) return undefined;
    try {
      return join(realpathSync(ancestor), relative(ancestor, resolve(path)));
    } catch {
      return undefined;
    }
  };
  const roots = [...new Set([tmpdir(), "/tmp"].flatMap((root) => (existsSync(root) ? [real(root)] : [])))].filter(
    (root): root is string => root !== undefined,
  );
  const protectedPaths = [sessionCwd, ...(sessionRoot ? [sessionRoot] : [])].map((path) => real(path) ?? resolve(path));
  const within = (path: string, base: string) => path === base || path.startsWith(`${base}${sep}`);
  return (directory) => {
    const path = real(directory);
    if (!path || protectedPaths.some((session) => within(path, session) || within(session, path))) return false;
    return roots.some((root) => path.startsWith(`${root}${sep}`));
  };
}

/**
 * 세션 cwd가 속한 작업 트리의 root. git이 "not a git repository"로 끝나면 `null`(지킬 작업 트리 없음), 그 밖의 실패·
 * 시간 초과·work tree 아님은 `undefined`(알 수 없음: 임시 면제를 쓰지 않는다)다.
 */
async function sessionWorktreeRoot(sessionCwd: string): Promise<string | null | undefined> {
  const git = await selectGitExecutor(sessionCwd);
  const { promise, resolve: settle } = Promise.withResolvers<string | null | undefined>();
  execFile(
    git.command,
    ["rev-parse", "--show-toplevel"],
    {
      cwd: sessionCwd,
      encoding: "utf8",
      windowsHide: true,
      timeout: GIT_SPAWN_TIMEOUT_MS,
      env: { ...process.env, LC_ALL: "C", LANG: "C", LANGUAGE: "C" },
    },
    (error, stdout, stderr) => {
      if (error) return settle(isNotRepositoryDiagnostic(String(stderr)) ? null : undefined);
      const root = String(stdout).trim();
      settle(root && isAbsolute(root) ? root : undefined);
    },
  );
  return promise;
}

/**
 * git 호출 하나의 상한. 각 child callback을 기다리는 extension handler의 상한은 기본 30초이므로
 * 세 순차 호출의 최악값을 그 아래로 둔다. 비동기 child를 써 대기 중 JS event loop는 계속 돈다.
 */
const GIT_SPAWN_TIMEOUT_MS = 5000;
const GIT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

function runGit(git: GitExecutor, directory: string, args: string[], input?: string): Promise<string | undefined> {
  const { promise, resolve: resolveOutput } = Promise.withResolvers<string | undefined>();
  const child = execFile(
    // /mnt/<드라이브> 저장소는 Windows git이 훨씬 빠르다(9p stat). 판정은 git_finalize·앱과 같다.
    git.command,
    args,
    {
      cwd: directory,
      encoding: "utf8",
      windowsHide: true,
      timeout: GIT_SPAWN_TIMEOUT_MS,
      maxBuffer: GIT_MAX_OUTPUT_BYTES,
    },
    (error, stdout) => {
      resolveOutput(error || typeof stdout !== "string" ? undefined : stdout);
    },
  );
  // hash-object만 stdin을 읽는다. 조기 종료(EPIPE)는 callback error와 같은 unobserved 경계다.
  child.stdin?.on("error", () => {});
  if (input === undefined) child.stdin?.end();
  else child.stdin?.end(input);
  return promise;
}

/**
 * 세션 cwd의 working tree 스냅샷: 정규화된 cwd 기준 상대경로 → 내용 지문(삭제·부재는 undefined).
 *
 * `git status --porcelain`의 경로는 cwd가 아니라 저장소 root 기준이다(세션 cwd가 저장소
 * 하위 디렉터리일 때가 이 워크스페이스의 기본형이다). 그래서 `rev-parse --show-prefix`로
 * cwd→root 접두사를 얻어 pathspec `-- .`로 session cwd 전체를 스캔하고, 돌려받은 경로에서
 * 접두사를 떼어 스냅샷 키를 cwd 기준으로 맞춘다. `hash-object --stdin-paths`는 반대로 stdin
 * 경로를 저장소 root 기준으로 여므로(실측) 해싱 입력에는 접두사가 붙은 원래 경로를 쓴다.
 *
 * 경로 목록만으로는 부족하다: spawn 전부터 dirty였던 파일은 그대로 dirty이므로 내용 지문이
 * 바뀌었는지까지 봐야 한다. git을 쓸 수 없거나 어느 한 호출이라도 실패·타임아웃·출력 상한에
 * 걸리면 undefined를 돌려 호출부가 추정 대신 `outside=unobserved`로 남기게 한다.
 */
async function takeTreeSnapshot(directory: string): Promise<TreeSnapshot | undefined> {
  try {
    const git = await selectGitExecutor(directory);
    const prefixOutput = await runGit(git, directory, ["rev-parse", "--show-prefix"]);
    if (prefixOutput === undefined) return undefined;
    const scope = prefixOutput.trim().replace(/\\/g, "/");

    const statusOutput = await runGit(
      git,
      directory,
      ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."],
    );
    if (statusOutput === undefined) return undefined;

    const entries: Array<{ path: string; relative: string; deleted: boolean }> = [];
    const tokens = statusOutput.split("\0");
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index]!;
      if (token.length < 4) continue;
      const code = token.slice(0, 2);
      const path = token.slice(3);
      if (!path) continue;
      // -z 형식에서 rename/copy 항목은 다음 토큰이 원본 경로다.
      if (code.includes("R") || code.includes("C")) index += 1;
      // scope 접두사는 stripScopePrefix가 소유 판정과 같은 대소문자 무시 기준으로 비교한다.
      // `-- .`로 좁힌 결과인데도 접두사가 안 맞으면 관측을 신뢰할 수 없으므로 항목을 버리지
      // 않고 undefined(unobserved)로 만들어, 빈 스냅샷이 outside=none으로 보이는 것을 막는다.
      const relative = stripScopePrefix(path, scope);
      if (relative === undefined) return undefined;
      if (!relative) continue;
      entries.push({ path, relative, deleted: code.includes("D") });
    }

    const fingerprint = new Map<string, string | undefined>();
    const hashedPaths = entries.filter((entry) => !entry.deleted).map((entry) => entry.path);
    if (hashedPaths.length > 0) {
      const hashOutput = await runGit(
        git,
        directory,
        ["hash-object", "--stdin-paths", "--no-filters"],
        hashedPaths.join("\n") + "\n",
      );
      if (hashOutput === undefined) return undefined;
      const hashLines = hashOutput.split("\n");
      if (hashLines.length < hashedPaths.length) return undefined;
      hashedPaths.forEach((path, position) => fingerprint.set(path, hashLines[position]));
    }
    // 삭제된 경로는 지문이 없다. 다시 나타나면 해시와 비교돼 변경으로 잡힌다.
    for (const entry of entries) {
      if (entry.deleted) fingerprint.set(entry.path, undefined);
    }
    const snapshot = new Map<string, string | undefined>();
    for (const entry of entries) {
      snapshot.set(normalizeRelativePath(entry.relative), fingerprint.get(entry.path));
    }
    return snapshot;
  } catch {
    return undefined;
  }
}

// A shortcut carries no authority. Only Main can consume a single, held, in-memory
// proposal; the restored input goes through the entire normal admission path.
type Proposal = { input: TaskCallInput; gate: PlanGateState; waitId: string; offered?: string; ready?: PlanOutcome };
type Preview = {
  key: string;
  cwd: string;
  result: ReturnType<DispatchPlanner>;
  draft?: Proposal;
};

function astraMain(ctx: ExtensionContext): boolean {
  return ctx.agent?.kind === "main" && ctx.model?.provider === "openai-codex" && ctx.model.id === "gpt-6.3-astra";
}

function shortcutStep(input: TaskCallInput): string | undefined {
  if (!Array.isArray(input.tasks) || input.tasks.length !== 1 ||
      Object.keys(input).some(key => key !== "context" && key !== "tasks" && key !== "i")) return;
  const item = input.tasks[0];
  const steps = readSpawnSteps(item);
  if (steps?.length !== 1 || item.solutionSpace !== "reuse" ||
      Object.keys(item).some(key => key !== "steps" && key !== "solutionSpace")) return;
  return steps[0];
}

function shortcut(context: string, step: string): string {
  return JSON.stringify({ context, tasks: [{ steps: [step], solutionSpace: "reuse" }] });
}

function offerPlan(draft: Proposal, outcome: PlanOutcome): string {
  if (!outcome.ok) return `[PlanGuard] No reusable plan (${outcome.reason}). Finalise the full task yourself. Nothing dispatched.`;
  draft.offered ??= crypto.randomUUID();
  return [
    `[PlanGuard] Held. Review this advisory plan from ${outcome.model} (${outcome.scope}) against the repo before dispatch. Nothing dispatched.`,
    renderPlan(outcome.plan),
    `Review now. If the contract still fits, dispatch next with ${shortcut(`PLAN_USE: ${draft.offered}`, "reuse")} without another collection. For one additive implementation detail replace the step with "NOTE: <one line>". For other changes send the full task.`,
  ].join("\n");
}

/**
 * genuine 입력과 사람의 steering으로 캐릭터를 호출하면 첫 관련 행동은 exact marker를 단 task child다.
 *
 * 그 뒤 기존 task budget/ownership, eval bridge, bash guard를 같은 순서로 적용한다.
 * 이 index.ts만 자동 로드되며 matcher/guard 오류는 잡지 않아 OMP 코어의 fail-closed 동작을 보존한다.
 */
function commandGuardWith(pi: ExtensionAPI, deps: CommandGuardDeps): void {
  const taskGuard = createTaskGuardState();
  const ownership = createOwnershipState();
  const buildReservations = deps.buildReservationStore ?? createBuildReservationStore();
  const summonCalls = new Map<string, CharacterAlias[]>();
  const restartNotice = createRestartNoticeGate();
  // One unattended request suppresses questions, never grants permission.
  let unattended = false;
  // IDs of eval calls and of every call dispatched under one (eval -> bash -> git_integrate still runs under the cell
  // deadline). Kept past the call's end, because a backgrounded cell keeps dispatching under its ID; bounded.
  const evalCallIds = new Set<string>();
  let pendingSummons: CharacterAlias[] = [];
  let ownershipGeneration = 0;
  // 사용자 문장의 호출 의도는 정규식 후보를 JEV로 확인한다(character-voice confirmCharacterIntent; 같은 문장은 한 번만 판정).
  // 확인 전과 판정 실패 때는 정규식 결과 그대로다. steering의 message_start는 core가 기다리지 않으므로
  // (pi-agent-core agent.ts `#emit`이 listener promise를 기다리지 않는다) tool_call이 판정을 먼저 기다린 뒤 pendingSummons를 읽는다.
  // 판정은 confirmCharacterIntent의 제한 시간(1.5초) 안에 끝난다.
  let summonGeneration = 0;
  let summonDecision: Promise<void> | undefined;
  const decideSummons = (text: string, ctx: ExtensionContext, regexAliases: CharacterAlias[]): Promise<void> => {
    const generation = ++summonGeneration;
    pendingSummons = regexAliases;
    if (regexAliases.length === 0) {
      summonDecision = undefined;
      return Promise.resolve();
    }
    const decision = confirmCharacterIntent(text, ctx).then(
      (confirmed) => {
        if (generation === summonGeneration && confirmed?.kind !== "summon") pendingSummons = [];
      },
      () => undefined,
    );
    summonDecision = decision;
    return decision;
  };
  const ownershipOutsideLog = deps.ownershipOutsideLog ?? OWNERSHIP_OUTSIDE_LOG_PATH;

  // OwnerWriteGuard: 이 세션이 띄운 공유 작업공간 Maker의 쓰기 소유. child 세션은 자기 parentId로 이 view를 찾는다.
  // 실행 중 job은 소유 세션 기준 snapshot에만 보이므로 이 세션이 최근 받은 ctx로 읽는다.
  const writers = createWriterClaimState();
  let ownerCtx: unknown;
  let ownerCwd = "";
  let boundOwnerId = "";
  const writerView: WriterOwnerView = {
    get cwd() {
      return ownerCwd;
    },
    state: writers,
    running: () => readRunningTaskJobs(ownerCtx),
    noteWrite: (writer, paths) => noteOwnershipWrites(ownership, writer, paths),
  };
  const bindWriterView = (ctx: { cwd?: string; agent?: { id?: string } }): void => {
    ownerCtx = ctx;
    ownerCwd = eventSessionCwd(ctx);
    const id = (ctx.agent?.id ?? "").trim();
    if (!id || id === boundOwnerId) return;
    if (boundOwnerId) unbindWriterOwners(boundOwnerId, writerView);
    bindWriterOwners(id, writerView);
    boundOwnerId = id;
  };

  /** 소유 밖 변경·미관측 보고 한 건을 덧붙인다. 진단 기록 실패가 보고 전달을 막지 않는다. */
  const recordOwnershipOutside = (
    row: OwnershipOutsideRow,
    ctx: { sessionManager?: { getSessionId?: () => string } } | undefined,
  ): void => {
    try {
      const sessionId = (ctx?.sessionManager?.getSessionId?.() ?? "").trim();
      appendFileSync(ownershipOutsideLog, `${JSON.stringify({ ts: new Date().toISOString(), sessionId, ...row })}\n`);
    } catch (error) {
      pi.logger?.debug("command-guard: ownership-outside 기록 실패", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  /** edit·write 대상 중 base 아래 작업 트리 파일을 base 기준 상대경로로. 내부 URL·base 밖 경로는 뺀다. */
  const relativeWriteTargets = (input: unknown, cwd: string, base: string): string[] => {
    const targets: string[] = [];
    for (const path of writeTargets(input)) {
      let absolute: string;
      try {
        absolute = resolveToCwd(path, cwd);
      } catch {
        continue; // agent://·proc:// 같은 내부 URL은 작업 트리 파일이 아니다.
      }
      const rel = relative(base, absolute);
      if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
      targets.push(rel);
    }
    return targets;
  };

  /**
   * 공유 작업공간 Maker child의 edit·write가 같은 부모의 다른 활성 Maker 소유 경로를 건드리면 막을 이유를 돌린다.
   * Main·Maker가 아닌 agent·격리 child(부모와 cwd가 다름)는 대상이 아니고, 부모 view나 job snapshot이 없어 소유자를
   * 확정하지 못하면 debug 기록만 남기고 막지 않는다. bash 쓰기는 대상 경로를 믿을 만하게 풀 수 없어 보지 않는다.
   * 막지 않은 쓰기는 부모의 OwnershipGuard 귀속 기록에 남긴다(Main 자신의 쓰기는 이 세션의 기록에 남긴다).
   */
  const ownerWriteBlockReason = (
    toolName: string,
    input: unknown,
    ctx: { cwd?: string; sessionManager?: { getSessionId?: () => string }; agent?: { kind?: string; id?: string; name?: string; parentId?: string } },
  ): string | undefined => {
    const agent = ctx.agent;
    if (!agent) pi.logger?.debug("command-guard: OwnerWriteGuard 판정 생략(ctx.agent 없음)");
    if (agent?.kind !== "sub") {
      const cwd = eventSessionCwd(ctx);
      noteOwnershipWrites(ownership, OWNERSHIP_MAIN_WRITER, relativeWriteTargets(input, cwd, cwd));
      return undefined;
    }
    const profile = getAgentDir();
    const lexicalReceiptRoot = scopeGrantDirectory(resolve(profile));
    let receiptRoot = lexicalReceiptRoot;
    try { receiptRoot = scopeGrantDirectory(realpathSync(profile)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        return "[OwnerWriteGuard] Cannot resolve the Maker grant store.";
    }
    const sessionId=ctx.sessionManager?.getSessionId?.() ?? boundSessionId;
    const policy = agent.name === "maker" && Reflect.get(globalThis, Symbol.for("@cuelo/scope-worker/policy"))?.(sessionId);
    if (!policy && Reflect.get(globalThis, Symbol.for("@cuelo/scope-worker/directory-session"))?.(sessionId))
      return "[OwnerWriteGuard] Confined Maker grant unavailable; write refused until a fresh epoch is admitted.";
    const inRoot = (target: string, root: string) => target === root || target.startsWith(root + sep);
    for (const path of writeTargets(input)) {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) continue; // Internal URLs have their own handlers.
      const originalCwd=eventSessionCwd(ctx);
      const logical=resolveToCwd(path,originalCwd);
      const local=relative(originalCwd,logical);
      const absolute=policy && local!==".." && !local.startsWith(".."+sep) && !isAbsolute(local) ? resolve(realpathSync(originalCwd),local) : logical;
      if (inRoot(absolute, lexicalReceiptRoot))
        return `[OwnerWriteGuard] ${toolName} target is outside the writable grant: ${path}`;
      let cursor = absolute;
      while (lstatSync(cursor, { throwIfNoEntry: false }) === undefined && cursor !== dirname(cursor)) cursor = dirname(cursor);
      let physical: string;
      try { physical = resolve(realpathSync(cursor), relative(cursor, absolute)); }
      catch {
        if (!policy) continue; // The file tool reports invalid targets in unconfined sessions.
        return `[OwnerWriteGuard] Unresolvable write target: ${path}`;
      }
      if (inRoot(physical, receiptRoot) || (policy && (policy.protected.some((root: string) => inRoot(physical, root)) ||
          (policy.mode === "directories" && !policy.grants.some((root: string) => inRoot(absolute, root) && inRoot(physical, root)))))) {
        return `[OwnerWriteGuard] ${toolName} target is outside the writable grant: ${path}`;
      }
    }
    if (agent.name !== "maker") return undefined;
    const skip = (why: string, detail?: Record<string, unknown>): undefined => {
      pi.logger?.debug(`command-guard: OwnerWriteGuard 판정 생략(${why})`, { agentId: agent.id, ...detail });
      return undefined;
    };
    const selfId = (agent.id ?? "").trim();
    const parentId = (agent.parentId ?? "").trim();
    if (!selfId || !parentId) return skip("agent id 미상");
    const view = writerOwnersOf(parentId);
    if (!view) return skip("부모 view 없음", { parentId });
    const cwd = eventSessionCwd(ctx);
    if (!view.cwd || normalizeRepositoryPath(cwd) !== normalizeRepositoryPath(view.cwd)) {
      return skip("공유 checkout 아님", { cwd, parentCwd: view.cwd });
    }
    const targets = relativeWriteTargets(input, cwd, view.cwd);
    if (targets.length === 0) return undefined;
    const decision = decideOwnerWrite(view, selfId, targets);
    if (decision?.conflict) {
      const { owner, path } = decision.conflict;
      return (
        `[OwnerWriteGuard] ${path}은(는) 지금 실행 중인 다른 Maker ${owner}의 OWNED_PATHS 안이라 ${toolName}을 막았습니다. ` +
        `직접 고치지 말고 필요한 변경·이유·근거 위치를 write agent://${parentId}로 Main에 보고하세요. ` +
        "자기 OWNED_PATHS 안이나 다른 실행 중 Maker가 소유하지 않은 경로는 그대로 쓸 수 있습니다."
      );
    }
    view.noteWrite?.(selfId, targets);
    if (!decision) return skip("부모 job snapshot 없음", { parentId });
    if (decision.unknown.length > 0) skip("소유 주장 없는 실행 중 child", { unknown: decision.unknown });
    return undefined;
  };

  /**
   * 한 terminal event의 exact child들은 스냅샷 하나를 공유한다. await 중 reset되거나 다른
   * terminal 경계가 먼저 같은 child를 소비했으면 새 상태를 건드리지 않고 남은 exact child만 보고한다.
   */
  const reportPendingOwnedChildren = async (
    ids: readonly string[],
    ctx: { cwd?: string; sessionManager?: { getSessionId?: () => string } } | undefined,
  ): Promise<string[]> => {
    // 취소를 요청한 child는 실행이 끝났다는 관측 뒤에 보고한다. 요청 직후에 닫으면 abort가 풀리는 동안의 쓰기가 빠진다.
    // 실행 목록을 읽을 수 없는 host는 끝났는지 알 수 없어 기다리지 않는다.
    const pendingKeys = exactUnreportedOwnedChildKeys(ownership, ids).filter((key) => {
      const waitIds = cancelRequestedIds(ownership, key);
      if (waitIds.length === 0) return true;
      const live = readRunningTaskJobs(ctx);
      return !live?.some((job) => waitIds.includes(job.id) || (job.agentId !== undefined && waitIds.includes(job.agentId)));
    });
    if (pendingKeys.length === 0) return [];
    const generation = ownershipGeneration;
    const tree = await takeTreeSnapshot(eventSessionCwd(ctx));
    if (generation !== ownershipGeneration) return [];
    const stillPendingKeys = pendingKeys.filter((key) => {
      const entry = ownership.entries.get(key);
      return entry !== undefined && !entry.reported;
    });
    if (stillPendingKeys.length === 0) return [];
    return reportOwnedChildren(ownership, stillPendingKeys, tree, (row) => recordOwnershipOutside(row, ctx));
  };

  /** 보고 줄을 다음 턴 경계에 aside로 흘려 모델이 그 턴에 보게 한다. */
  const sendOwnershipLines = (lines: readonly string[]): void => {
    pi.sendMessage(
      { customType: "ownership-guard", content: lines.join("\n"), display: true, attribution: "agent" },
      { deliverAs: "aside" },
    );
  };

  // 실제로 뜨지 못한 child는 첫 행동 계약을 다시 요구한다. 모드가 바뀐 alias도 남겨 fail-closed 검사를 탄다.
  const restoreRetryableSummons = (claimedAliases: readonly CharacterAlias[]): void => {
    pendingSummons = [
      ...claimedAliases,
      ...pendingSummons.filter((alias) => !claimedAliases.includes(alias)),
    ];
  };

  const unresolvedSummonReason = (aliases: readonly CharacterAlias[]): string =>
    `[CharacterSummonGuard] ${aliases.join(", ")} 호출을 받은 뒤 캐릭터 모드나 roster가 바뀌어 대상 모델을 확인할 수 없습니다. ` +
    "다른 도구나 모델로 우회하지 말고, 사용자에게 모드가 바뀌었다고 알린 뒤 다시 호출을 요청받으세요.";

  /**
   * task 호출 결과를 TaskBudget과 OwnershipGuard에 함께 반영한다. 해제된 항목은 뜨지 않은 child의 임시
   * ownership을 버리고, 뒤늦은 시작 증거로 다시 과금한 항목은 baseline 없이(unobserved) 추적을 되살린다.
   */
  const settleTaskOutcome = (
    toolCallId: string,
    outcome: TaskCallOutcome,
    progress: readonly { index: number; id: string }[],
  ): void => {
    // 쓰기 소유 주장은 요청 경계와 무관하게 이 호출의 결과로 in-flight를 내리고 canonical id를 묶는다.
    settleSharedWriters(writers, toolCallId, progress);
    const before = reservedMakers(taskGuard, toolCallId) ?? [];
    const settlement = settleTaskCall(taskGuard, toolCallId, outcome);
    if (!settlement) return;
    const released = before.filter((maker) => settlement.released.includes(maker.index));
    if (released.length > 0) dropOwnedChildren(ownership, toolCallId, released);
    const after = reservedMakers(taskGuard, toolCallId);
    if (!after) return;
    const recharged = after.filter((maker) => settlement.recharged.includes(maker.index));
    if (recharged.length > 0) registerSpawnedMakers(ownership, toolCallId, recharged, undefined);
    // 이름 없는 spawn은 결과의 progress id를 별칭으로 연결해야 나중에 완료를 되찾을 수 있다.
    bindSpawnAliases(ownership, toolCallId, after, progress);
  };

  // 발주 전 계획 게이트(2026-12-05 사용자 결정). 기록은 세션 로그에 남기고, 세션이 바뀌면 그 세션이 남긴 기록만 다시 읽는다.
  let planGate: PlanGateState | undefined;
  // Prefetch only the read-only computation. No record, admission or ownership until a fresh task call.
  let planning = new AbortController();
  let preview: Preview | undefined;
  function resetPlanning() {
    planning.abort();
    planning = new AbortController();
    preview = undefined;
    if (planGate?.inflight.size) planGate = undefined;
  }
  const planGateFor = (ctx: ExtensionContext): PlanGateState => {
    const sessionId = (ctx.sessionManager?.getSessionId?.() ?? "").trim();
    if (!planGate || planGate.sessionId !== sessionId) {
      if (planGate) resetPlanning();
      let branch: readonly unknown[] = [];
      try { branch = ctx.sessionManager?.getBranch?.() ?? []; } catch { /* 기록을 못 읽으면 빈 상태로 시작한다 */ }
      planGate = restorePlanGateState(branch, sessionId);
    }
    return planGate;
  };
  const awaitPlan = async (state: PlanGateState, need: Extract<PlanNeed, { kind: "plan" }>, planner: DispatchPlanner, ctx: ExtensionContext): Promise<PlanGateDecision> => {
    // agy가 계획하는 동안 task 호출은 결과 없이 기다린다. 상태 줄이 있으면 그 이유를 보인다.
    const shown: DispatchPlanner = async (briefs, at, signal) => {
      try { ctx.ui?.setStatus?.("plan-guard", "agy is drafting a dispatch plan"); } catch { /* 상태 줄 없는 실행 */ }
      try {
        return await planner(briefs, at, signal);
      } finally {
        try { ctx.ui?.setStatus?.("plan-guard", undefined); } catch { /* 상태 줄 없는 실행 */ }
      }
    };
    const signal = planning.signal;
    return runPlan(state, need, shown, eventSessionCwd(ctx), signal, (decision) => {
      if (signal.aborted || state !== planGate) return;
      try { pi.appendEntry?.(PLAN_RECORD_ENTRY, decision.record); } catch { /* 재시작 뒤 같은 일이 플래너를 한 번 더 거칠 뿐이다 */ }
      if (decision.kind === "skip") {
        pi.sendMessage({ customType: "plan-guard", content: decision.advisory, display: true, attribution: "agent" }, { deliverAs: "aside" });
      }
    });
  };

  // ctx.cwd is captured before the first handler. A move during admission is
  // visible only through the session manager's live cwd.
  const sameScope = (pending: Preview, ctx: ExtensionContext) =>
    pending.draft?.gate === planGate && pending.draft?.gate.sessionId === ctx.sessionManager.getSessionId() &&
    pending.cwd === eventSessionCwd(ctx) && pending.cwd === resolve(ctx.sessionManager.getCwd?.() ?? ctx.cwd) &&
    astraMain(ctx) && !pendingSummons.length;
  const currentPreview = (pending: Preview | undefined, ctx: ExtensionContext): pending is Preview & { draft: Proposal } =>
    !!pending?.draft && pending === preview && sameScope(pending, ctx);
  const routingCopy = (token: string) => {
    const draft = preview?.draft;
    if (draft && (token === `PLAN_WAIT: ${draft.waitId}` || (draft.offered && token === `PLAN_USE: ${draft.offered}`))) {
      return structuredClone(draft.input);
    }
  };

  // Showing advice never settles a title, issues a PLAN_RECORD or wakes a session.
  // Only a fresh, explicit task call may collect the held plan at the gate.
  pi.on("tool_result", (event, ctx) => {
    const pending = preview;
    if (!pending?.draft?.ready?.ok || pending.draft.offered || event.toolName === "task" || !currentPreview(pending, ctx)) return;
    return { additionalContext: offerPlan(pending.draft, pending.draft.ready) };
  });

  // Bind the canonical Task Guard lock that the task admission hook reads.
  // 사본을 만들지 않으므로 취소 환불·정산이 lock을 풀면 준비 쪽도 같은 순간 푼 상태를 본다.
  let boundSessionId = "";
  const bindSession = (ctx: { sessionManager?: { getSessionId?: () => string } } | undefined): void => {
    const id = (ctx?.sessionManager?.getSessionId?.() ?? "").trim();
    if (!id || id === boundSessionId) return;
    if (boundSessionId) unbindTaskGuardSession(boundSessionId, taskGuard);
    bindTaskGuardSession(id, taskGuard, {
      pending: () => pendingSummons,
      claimed: (toolCallId) => summonCalls.has(toolCallId),
    });
    boundSessionId = id;
  };

  // core는 session_start를 런타임 초기화 때만 보내고 /new·resume·fork·reload는 session_switch로 알린다.
  // 다른 session id로 옮겨 가면 이전 session의 budget·lock·소유권·대기 summon을 잇지 않는다. 같은 id의 reload는
  // 같은 요청의 연속이므로 비우지 않는다(요청 경계는 아래 input 이벤트가 이미 소유한다).
  onSessionLifecycle(pi, {
    start(ctx) {
      resetPlanning();
      ownershipGeneration += 1;
      unattended = false;
      resetTaskGuardState(taskGuard);
      resetOwnershipState(ownership);
      resetWriterClaimState(writers);
      summonCalls.clear();
      planGate = undefined;
      pendingSummons = [];
      bindSession(ctx);
    },
  });
  pi.on("session_shutdown", () => {
    resetPlanning();
    if (boundSessionId) unbindTaskGuardSession(boundSessionId, taskGuard);
    boundSessionId = "";
    if (boundOwnerId) unbindWriterOwners(boundOwnerId, writerView);
    boundOwnerId = "";
  });

  // 실제 사용자 입력 하나를 budget 단위로 본다. extension 내부 주입은 같은 요청의
  // 연속이므로 reset하지 않는다. CUELO은 RPC 입력이므로 interactive와 rpc를 모두 포함한다.
  pi.on("input", async (event, ctx) => {
    if (event.source !== "interactive" && event.source !== "rpc") return;
    unattended = event.source === "rpc" && (event.text === UNATTENDED_HEADER || event.text.startsWith(`${UNATTENDED_HEADER}\n\n`));
    restartNotice.noteUserInput(ctx.sessionManager?.getSessionId?.());
    bindSession(ctx);
    ownershipGeneration += 1;
    resetPlanning();
    resetTaskGuardState(taskGuard);
    resetOwnershipState(ownership);
    summonCalls.clear();
    // 다른 input handler가 이미 확인해 routing prompt로 바꾼 문장은 그 지시를 그대로 쓴다.
    const directives = parseCharacterSummonDirectives(event.text);
    if (directives.length > 0) {
      summonGeneration += 1;
      summonDecision = undefined;
      pendingSummons = directives;
      return;
    }
    const intent = parseCharacterIntent(event.text);
    await decideSummons(event.text, ctx, intent?.kind === "summon" ? intent.aliases : []);
  });

  // 사람이 실행 중인 턴에 끼워 넣은 redirect는 모델이 위조할 수 없다. 이때는 deliverable lock만
  // 풀어 새 완료물로 재고정할 수 있게 하고, 비용 상한인 누적 budget은 그대로 유지한다.
  // synthetic 주입과 agent 귀속 메시지는 사용자 redirect가 아니다.
  pi.on("message_start", async (event, ctx) => {
    const message = event.message as {
      role?: string;
      content?: unknown;
      steering?: boolean;
      synthetic?: boolean;
      attribution?: string;
      customType?: string;
      details?: unknown;
    };
    const redirect = message.role === "user" && message.steering === true && message.synthetic !== true && message.attribution !== "agent";
    if (redirect) resetPlanning();
    // 취소를 요청한 child는 core가 async-result를 보내지 않는다. 메시지 경계마다 실행이 끝났는지 다시 보고, 끝난 child를 한 번 보고한다.
    const cancelWaiting = cancelRequestedKeys(ownership);
    if (cancelWaiting.length > 0) {
      const lines = await reportPendingOwnedChildren(cancelWaiting, ctx);
      if (lines.length > 0) sendOwnershipLines(lines);
    }
    // async-result 주입은 task child의 완료가 Main에 도달하는 가장 이른 자동 관측점이다.
    // 여기서 만든 OwnershipGuard 줄은 다음 턴 경계에 aside로 흘러 모델이 그 턴에 본다.
    if (message.role === "custom" && message.customType === "async-result") {
      if (!hasUnreportedChildren(ownership)) return;
      const settled = readSettledTaskIds(message.details);
      if (settled.length === 0) return;
      // 이미 보고된 child만 담긴 전달에는 git 스냅샷을 뜨지 않는다.
      const lines = await reportPendingOwnedChildren(settled, ctx);
      if (lines.length === 0) return;
      sendOwnershipLines(lines);
      return;
    }
    if (!redirect) return;
    const messageText = Array.isArray(message.content)
      ? message.content
          .flatMap((part) => {
            if (
              !part ||
              typeof part !== "object" ||
              !("type" in part) ||
              part.type !== "text" ||
              !("text" in part) ||
              typeof part.text !== "string"
            ) {
              return [];
            }
            return [part.text];
          })
          .join("\n")
      : typeof message.content === "string"
        ? message.content
        : "";
    unattended = false;
    const intent = parseCharacterIntent(messageText);
    void decideSummons(messageText, ctx, intent?.kind === "summon" ? intent.aliases : []);
    restartNotice.noteUserInput(ctx.sessionManager?.getSessionId?.());
    noteUserRedirect(taskGuard);
  });

  pi.on("agent_end", async (_event, ctx) => {
    resetPlanning();
    unattended = false;
    await Reflect.get(globalThis, Symbol.for("@cuelo/scope-worker/end-turn"))?.(ctx.sessionManager?.getSessionId?.());
  });
  pi.on("tool_call", async (event, ctx) => {
    if (unattended && event.toolName === "ask") {
      return {
        block: true,
        reason: "[슈퍼모드] 질문은 전송되지 않았고 승인도 받지 않았다. 사용자가 이번 요청에서 맡긴 결정은 직접 내린다. 새 승인이나 위임 밖의 결정이 필요한 단계는 보류하고 나머지를 계속한 뒤 이유를 보고한다.",
      };
    }
    const lookup = planning;
    try {
      const admit=ctx.agent?.name==="maker" && Reflect.get(globalThis, Symbol.for("@cuelo/scope-worker/resume"));
      if(admit)await admit(ctx.sessionManager?.getSessionId?.());
    }
    catch(error) { return {block:true, reason:String(error)}; }
    // 기다리는 동안 새 steering이 판정을 바꿔 걸 수 있으므로, 마지막으로 건 판정까지 끝난 뒤에 pendingSummons를 읽는다.
    for (let decision = summonDecision; decision; decision = summonDecision === decision ? undefined : summonDecision) {
      await decision;
    }
    if (event.toolName === "eval" || (event.parentToolCallId !== undefined && evalCallIds.has(event.parentToolCallId))) {
      evalCallIds.add(event.toolCallId);
      if (evalCallIds.size > 1000) evalCallIds.delete(evalCallIds.values().next().value!);
    }
    const evalGateReason = matchBlockedEvalGateOrigin(event, evalCallIds);
    if (evalGateReason) return { block: true, reason: evalGateReason };
    if (isToolCallEventType<"task", TaskCallInput>("task", event)) {
      // Main의 maker 발주만 계획 게이트를 거친다. 플래너 설정은 맨 먼저 읽는다: 아래 summon 확인부터 예약, claim까지는
      // 계획이 필요 없는 한 await 없이 이어져야 같은 summon을 두 호출이 함께 쓰지 못한다.
      const planner = ctx.agent?.kind === "sub" ? undefined
        : deps.dispatchPlanner === undefined ? await configuredPlanner(eventSessionCwd(ctx), ctx) : deps.dispatchPlanner;
      if (lookup.signal.aborted) return { block: true, reason: "[PlanGuard] Request changed. Call task again." };
      let canonicalInput = event.input;
      const route = planRouting.get(canonicalInput);
      const raw = route?.raw ?? canonicalInput;
      let reviewed: (Preview & { draft: Proposal }) | undefined;
      const context = raw.context;
      const short = typeof context === "string" && /^PLAN_(?:WAIT|USE):/.test(context);
      if (short) {
        const step = shortcutStep(raw);
        const pending = preview;
        if (!planner || !currentPreview(pending, ctx)) {
          return { block: true, reason: "[PlanGuard] Expired plan. Send the full task for review." };
        }
        const { draft } = pending;
        if (step === "wait" && context === `PLAN_WAIT: ${draft.waitId}`) {
          const result = await pending.result;
          return { block: true, reason: currentPreview(pending, ctx) ? offerPlan(draft, result) : "[PlanGuard] Request changed. Call task again." };
        }
        if (!draft.offered || context !== `PLAN_USE: ${draft.offered}` || !step ||
            (step !== "reuse" && (!/^NOTE: [^\r\n\u2028\u2029]{1,500}$/u.test(step) ||
              /(?:\b[A-Z][A-Z_]+:|character-summon)/i.test(step.slice(6))))) {
          return { block: true, reason: "[PlanGuard] Invalid, changed or expired shortcut. Send the full task for review." };
        }
        // No await between checking the request, consuming the ticket and
        // recording the hold. PLAN_USE is issued only with the successful plan.
        canonicalInput = route?.routed ?? draft.input;
        reviewed = pending;
        if (step !== "reuse") {
          const item = (canonicalInput.tasks as [{ steps: [string] }])[0];
          canonicalInput = { ...canonicalInput, tasks: [{ ...item, steps: [`${item.steps[0]}\n\nImplementation note: ${step.slice(6)}`] }] };
        }
      }
      // Summon authorization is read from the first instruction, including in a mixed batch.
      const items = Array.isArray(canonicalInput.tasks) ? canonicalInput.tasks : [canonicalInput];
      for (const item of items) {
        // The child checks every delivered prompt, so later steps cannot introduce another marker.
        const steps = readSpawnSteps(item);
        if (steps?.some((step, index) => index > 0 && containsCharacterSummonMarker(step))) {
          return { block: true, reason: "[CharacterSummonGuard] character-summon marker는 steps[0]에만 쓸 수 있습니다." };
        }
        const text = readSpawnBrief(item) ?? "";
        const malformed = malformedSummonMarkerReason(text);
        if (malformed) return { block: true, reason: malformed };
        // Only a character requested by the user may use the summon exception.
        const marked = parseCharacterSummonMarker(text);
        if (marked !== undefined && !pendingSummons.includes(marked)) {
          return {
            block: true,
            reason:
              `[CharacterSummonGuard] character-summon marker ${marked}은 이번 사용자 호출이 요청한 캐릭터가 아니거나 이미 사용됐습니다. ` +
              "marker는 사용자가 캐릭터를 부른 요청에서만 쓰며, 일반 구현은 marker 없이 task로 발주하세요.",
          };
        }
      }
      bindSession(ctx);

      const unresolvedSummons = pendingSummons.filter((alias) => characterTarget(alias) === undefined);
      if (unresolvedSummons.length > 0) return { block: true, reason: unresolvedSummonReason(unresolvedSummons) };
      let guardedInput = canonicalInput;
      const claimedAliases: CharacterAlias[] = [];
      if (pendingSummons.length > 0) {
        const rewritten = rewriteTaskInputForCharacterSummon(canonicalInput, pendingSummons);
        if (!rewritten.ok) return { block: true, reason: rewritten.reason };
        guardedInput = rewritten.input;
        claimedAliases.push(...rewritten.claimed);
      }

      const lockBefore = taskGuard.lock;
      let decision = reserveTaskCall(taskGuard, event.toolCallId, guardedInput);
      if (!decision.ok) return { block: true, reason: decision.reason };
      let makers = reservedMakers(taskGuard, event.toolCallId);
      const choice = items.length === 1 && makers?.length === 1 && astraMain(ctx) && !claimedAliases.length
        ? overlapChoice(readSpawnBrief(items[0]) ?? "") : "ordinary";
      if (choice === "main") {
        settleTaskCall(taskGuard, event.toolCallId, { executed: false, isError: true, details: undefined });
        taskGuard.lock = lockBefore;
        return { block: true, reason: "[PlanGuard] No clear saving from independent implementation. Main implements directly; keep required verification and review. No planner or Maker started." };
      }
      if (reviewed) {
        preview = undefined;
        const record = recordPlanHold(reviewed.draft.gate, [reviewed.key]);
        try { pi.appendEntry?.(PLAN_RECORD_ENTRY, record); } catch { /* In-memory record still applies. */ }
      }
      if (planner && makers && makers.length > 0) {
        const gate = planGateFor(ctx);
        const need = planNeed(gate, makers.map((maker) => ({ brief: readSpawnBrief(items[maker.index]) ?? "", ...(maker.name ? { name: maker.name } : {}) })), preview?.key);
        if (need.kind !== "none") {
          // 계획이 필요한 발주는 방금 잡은 예약을 그 자리에서 되돌린 뒤에 기다린다. 기다리는 동안과 보류된 뒤에
          // budget, 완료물 lock, 소유권, summon은 발주 전 그대로이고 입력도 바꾸지 않는다.
          settleTaskCall(taskGuard, event.toolCallId, { executed: false, isError: true, details: undefined });
          taskGuard.lock = lockBefore;
          if (need.kind === "refuse") return { block: true, reason: need.reason };
          const request = planning;
          const generation = ownershipGeneration;
          const at = eventSessionCwd(ctx);
          const first = need.pending[0];
          const single = items.length === 1 && first && !need.joined.length;
          let selected = planner;
          if (preview && need.pending.some(item => item.key === preview?.key)) {
            if (!single || preview.cwd !== at) {
              return { block: true, reason: "[PlanGuard] Collect the pending plan with its original single task and workspace before regrouping." };
            }
            const { result } = preview;
            preview = undefined;
            selected = () => result;
          } else if (choice === "overlap" && single && !preview) {
            const result = Promise.resolve().then(() => {
              request.signal.throwIfAborted();
              return planner(need.pending, at, request.signal);
            })
              .catch((error: unknown) => ({ ok: false as const, reason: error instanceof Error ? error.message : String(error) }));
            const item = items[0];
            if (Array.isArray(guardedInput.tasks) && readSpawnSteps(item)?.length === 1 && !claimedAliases.length &&
                !containsCharacterSummonMarker(first.brief) && typeof item.model === "string" && typeof item.solutionSpace === "string") {
              const input = structuredClone(decision.input ?? guardedInput);
              // Restore the role selector, not a normalized :auto model whose
              // first matching profile could have a different effort ceiling.
              if (Array.isArray(raw.tasks) && Array.isArray(input.tasks)) input.tasks[0].model = raw.tasks[0].model;
              const draft: Proposal = { input, gate, waitId: crypto.randomUUID() };
              preview = { key: first.key, cwd: at, result, draft };
              planForRouting.set(ctx.sessionManager, routingCopy);
              void result.then(outcome => { draft.ready = outcome; });
              return { block: true, reason: `[PlanGuard] Planning in background; no Maker dispatched. Start a short independent batch outside OWNED_PATHS. Review the plan on arrival before starting the next long batch. Only if blocked before delivery, collect with ${shortcut(`PLAN_WAIT: ${draft.waitId}`, "wait")}.` };
            }
            preview = { key: first.key, cwd: at, result };
            return { block: true, reason: "[PlanGuard] Planning in background; no Maker dispatched. Do one independent Main work batch outside OWNED_PATHS now. Then call task with the same TASK_TITLE and brief to collect the plan (it waits if needed). Review it before dispatch. Prepare independent integration tests while the Maker works." };
          }
          const planned = await awaitPlan(gate, need, selected, ctx);
          if (request.signal.aborted || gate !== planGate) return { block: true, reason: "[PlanGuard] Request changed. Call task again." };
          if (planned.kind === "hold" || planned.kind === "refuse") return { block: true, reason: planned.reason };
          // 플래너를 건너뛴 발주는 여기서 다시 예약한다. 기다리는 사이 요청이나 summon이 바뀌었으면 낡은 입력으로 진행하지 않는다.
          if (generation !== ownershipGeneration || claimedAliases.some((alias) => !pendingSummons.includes(alias))) {
            return { block: true, reason: "[PlanGuard] The request changed while agy was planning. Call task again." };
          }
          decision = reserveTaskCall(taskGuard, event.toolCallId, guardedInput);
          if (!decision.ok) return { block: true, reason: decision.reason };
          makers = reservedMakers(taskGuard, event.toolCallId);
        }
      }
      if (claimedAliases.length > 0) {
        pendingSummons = pendingSummons.filter((alias) => !claimedAliases.includes(alias));
        summonCalls.set(event.toolCallId, claimedAliases);
      }
      // spawn 직전 트리 스냅샷을 child별 baseline으로 남긴다. await 중 request reset이나
      // task 실패가 세대 또는 같은 예약을 무효화하면 ownership만 버리는 것으로는 부족하다.
      // core는 queued steer 뒤 non-interruptible task를 계속 실행하므로 stale spawn 자체를 막는다.
      if (makers && makers.length > 0) {
        const generation = ownershipGeneration;
        const snapshot = await takeTreeSnapshot(eventSessionCwd(ctx));
        const currentMakers = reservedMakers(taskGuard, event.toolCallId);
        if (
          (reviewed && (lookup.signal.aborted || !sameScope(reviewed, ctx))) ||
          generation !== ownershipGeneration ||
          !sameMakerReservation(makers, currentMakers)
        ) {
          return {
            block: true,
            reason:
              "[OwnershipGuard] spawn baseline 대기 중 요청 세대 또는 task 예약이 바뀌어 stale task 실행을 차단했습니다.",
          };
        }
        registerSpawnedMakers(ownership, event.toolCallId, currentMakers, snapshot);
        claimSharedWriters(writers, event.toolCallId, currentMakers);
        bindWriterView(ctx);
      }
      // task guard의 metadata 파생이 character summon brief보다 나중에 적용돼야 둘 다 보존된다.
      if (decision.input) return { input: decision.input };
      if (guardedInput !== event.input) return { input: guardedInput };
      return;
    }

    if (event.toolName === "edit" || event.toolName === "write") {
      const reason = ownerWriteBlockReason(event.toolName, event.input, ctx);
      if (reason) return { block: true, reason };
    }

    // 호출을 받은 뒤 모드·roster가 바뀌어 alias의 target을 더는 풀 수 없으면 우회하지 않고 막는다(다음 사용자 입력이 새로 정한다).
    const unresolvedSummons = pendingSummons.filter((alias) => characterTarget(alias) === undefined);
    if (unresolvedSummons.length > 0) return { block: true, reason: unresolvedSummonReason(unresolvedSummons) };
    if (pendingSummons.length > 0) {
      return {
        block: true,
        reason:
          `[CharacterSummonGuard] ${pendingSummons.join(", ")} 호출의 첫 관련 행동은 task child여야 합니다. ` +
          "먼저 task를 호출하고, 그 뒤 필요한 도구는 child가 사용하게 하세요.",
      };
    }
    if (isToolCallEventType<"eval", EvalCallInput>("eval", event)) {
      const reason =
        matchBlockedEvalModelBridge(event.input) ??
        matchUserEgoAppCdp(event.input.code, readUserEgoDevToolsPort) ??
        (await matchRelayBrowserOpen(event.input, egoLiteAvailable));
      if (reason) return { block: true, reason };
      return;
    }

    if (!isToolCallEventType("bash", event)) return;

    const ptyReason = matchPtyBash(event.input as { pty?: unknown; name?: unknown });
    if (ptyReason) return { block: true, reason: ptyReason };
    const userEgoAppReason = matchUserEgoAppCdp(event.input.command, readUserEgoDevToolsPort);
    if (userEgoAppReason) return { block: true, reason: userEgoAppReason };

    const sessionCwd = eventSessionCwd(ctx);
    const cwd =
      typeof event.input.cwd === "string" ? bashToolCwd(sessionCwd, event.input.cwd) : sessionCwd;
    const targetDirectories: string[] = [];
    const windowsGitTargets: string[] = [];
    let temporaryTargets = false;
    const temporaryRoot = tmpdir();
    // 1차는 대상만 모은다. 저장소 콜백이 true(차단)를 돌려주면 그 세그먼트에서 판정이 끝나 같은 git의
    // Windows git 판정과 뒤 세그먼트의 대상을 놓친다. 그래서 둘 다 false로 끝까지 훑고 2차에서 실제 판정을 쓴다.
    // 임시 작업 트리 면제도 1차에서는 참(면제)으로 두고 끝까지 훑은 뒤 2차에서 실제 경로로 판정한다.
    const preliminaryReason = matchBlockedCommand(event.input.command, {
      cwd,
      temporaryRoot,
      isOutsideCuelo,
      isSessionRepository: (directory) => {
        targetDirectories.push(directory);
        return false;
      },
      usesWindowsGit: (directory) => {
        windowsGitTargets.push(directory);
        return false;
      },
      isTemporaryDirectory: () => {
        temporaryTargets = true;
        return true;
      },
    });
    let reason = preliminaryReason;
    if (targetDirectories.length > 0 || windowsGitTargets.length > 0 || temporaryTargets) {
      const [repository, usesWindowsGit, sessionRoot] = await Promise.all([
        targetDirectories.length > 0
          ? repositoryMatcher(sessionCwd, targetDirectories)
          : { isSessionRepository: (_directory: string) => true, unproven: [] },
        windowsGitMatcher(windowsGitTargets),
        temporaryTargets ? sessionWorktreeRoot(sessionCwd) : undefined,
      ]);
      const { isSessionRepository } = repository;
      // 세션 저장소임을 증명하지 못해 막힐 대상만 git이 "어느 저장소도 아님"을 증명하는지 따로 본다(보통은 git 호출이 늘지 않는다).
      const isOutsideRepository =
        repository.unproven.length > 0 ? await outsideRepositoryMatcher(repository.unproven) : () => false;
      reason = matchBlockedCommand(event.input.command, {
        cwd,
        temporaryRoot,
        isOutsideCuelo,
        isSessionRepository,
        usesWindowsGit,
        isOutsideRepository,
        isTemporaryDirectory: temporaryDirectoryMatcher(sessionCwd, sessionRoot),
      });
    }
    if (reason) return { block: true, reason };
    const buildReason = buildConcurrencyBlockReason(event.input.command, deps.buildResourceReaders, {
      cwd, sessionId: ctx.sessionManager.getSessionId(), store: buildReservations,
    });
    if (buildReason) return { block: true, reason: buildReason };
    // 라이브 CUELO 재시작은 사용자 입력마다 Main에게 한 번 막아 예고를 먼저 하게 한다(Maker·다른 agent는 대상이 아니다).
    if (ctx.agent?.kind === "main") {
      const noticeReason = restartNotice.check(ctx.sessionManager?.getSessionId?.(), event.input.command);
      if (noticeReason) return { block: true, reason: noticeReason };
    }
  });

  // 실행된 task 호출(tool_result)과 실행 전에 끝난 호출(tool_execution_end)은 같은 항목 단위 정산을 탄다.
  // 뜨지 않은 child의 예약·임시 ownership은 그 호출 것만 되돌리고, 시작 증거가 있는 child는 오류로 끝나도
  // 유지한다. `write proc://<id>/kill`로 발주를 되돌린 경우에도 런타임이 취소를 확인한 child만 canonical
  // agent id로 찾아 상한 안에서 환불하며, 취소된 child도 트리가 바뀌었으면 보고한다.
  pi.on("tool_result", async (event, ctx) => {
    const outcome = toolNonSuccess(event);
    const unsuccessful = outcome !== null;
    const claimedAliases = summonCalls.get(event.toolCallId);
    if (claimedAliases) {
      summonCalls.delete(event.toolCallId);
      if (unsuccessful) restoreRetryableSummons(claimedAliases);
    }
    if (event.toolName === "task") {
      const progress = readSpawnProgress(event.details);
      settleTaskOutcome(
        event.toolCallId,
        { executed: true, isError: unsuccessful, details: event.details, registry: readTaskJobRegistry(ctx) },
        progress,
      );
      if (unsuccessful) return;
      const makers = reservedMakers(taskGuard, event.toolCallId);
      if (!makers || makers.length === 0) return;
      const settled = progress
        .filter((row) => row.status && row.status !== "running" && row.status !== "pending")
        .map((row) => row.id);
      if (settled.length === 0 || !hasUnreportedChildren(ownership)) return;
      const lines = await reportPendingOwnedChildren(settled, ctx);
      if (lines.length === 0) return;
      return { content: [...event.content, { type: "text", text: lines.join("\n") }] };
    }

    if (event.toolName === "bash") {
      if (outcome === "refused" || outcome === "scriptError") return;
      const command = typeof event.input.command === "string" ? event.input.command : "";
      const output = event.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
      const hints = [pythonEnvHint(command, output, managedPythonPath()), hostSystemChangeHint(command)].filter(
        (hint): hint is string => hint !== undefined,
      );
      return hints.length > 0 ? { content: [...event.content, { type: "text", text: hints.join("\n") }] } : undefined;
    }
    if (unsuccessful) return;
    const path = typeof event.input.path === "string" ? event.input.path.trim() : "";
    // 18.3.0 write/read 결과의 proc:// details는 선언 타입에 없으므로 unknown으로 좁힌다.
    const details: unknown = event.details;
    const proc = details && typeof details === "object" && "proc" in details ? details.proc : undefined;
    let cancelled: string[] = [];
    let jobDetails: unknown;
    if (event.toolName === "write" && /^proc:\/\/[^/?#]+\/kill$/.test(path)) {
      cancelled = readCancelledChildIds(details);
      if (cancelled.length > 0) {
        releaseCancelledSpawns(taskGuard, cancelled);
        noteCancelRequested(ownership, cancelled);
      }
      jobDetails = proc;
    } else if (event.toolName === "wait") {
      jobDetails = details;
    } else if (event.toolName === "read" && path.startsWith("proc://")) {
      jobDetails = proc && typeof proc === "object" && "job" in proc && proc.job ? { jobs: [proc.job] } : proc;
    } else {
      return;
    }
    if (!hasUnreportedChildren(ownership)) return;
    const settled = readSettledTaskIds(jobDetails);
    const ids = [...new Set([...settled, ...cancelled])];
    if (ids.length === 0) return;
    const lines = await reportPendingOwnedChildren(ids, ctx);
    if (lines.length === 0) return;
    return { content: [...event.content, { type: "text", text: lines.join("\n") }] };
  });

  // core는 tool_result 없이 끝난 호출(하류 guard 거절·승인 거부·승인 예외·실행 전 abort·skip)에도
  // tool_execution_end를 낸다. 이때 claim한 summon도 실행되지 않았다. tool_result를 이미 본 호출은
  // summon 기록이 지워졌고 settleTaskCall도 결과를 바꾸지 않는다.
  pi.on("tool_execution_end", (event, ctx) => {
    const result: unknown = event.result;
    const details = result && typeof result === "object" && "details" in result ? result.details : undefined;
    const unsuccessful = didNotSucceed({ isError: event.isError, details });
    const claimedAliases = summonCalls.get(event.toolCallId);
    if (claimedAliases) {
      summonCalls.delete(event.toolCallId);
      if (unsuccessful) restoreRetryableSummons(claimedAliases);
    }
    if (event.toolName !== "task") return;
    settleTaskOutcome(
      event.toolCallId,
      { executed: false, isError: unsuccessful, details, registry: readTaskJobRegistry(ctx) },
      readSpawnProgress(details),
    );
  });
}

export function createCommandGuard(deps: CommandGuardDeps = {}): (pi: ExtensionAPI) => void {
  return (pi) => commandGuardWith(pi, deps);
}

export default createCommandGuard();
