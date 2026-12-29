import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  renameSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

declare global {
  // Target path and content of the last runtime-activity receipt this process wrote, without its timestamps.
  var __cueloRuntimeActivityWritten: string | undefined;
}

const REQUEST_ID_PATTERN = /^[0-9a-f]{32}$/;
const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const GIT_REVISION_PATTERN = /^[0-9a-f]{40}$/;
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type UpdateMaintenancePhase = "DRAINING" | "QUIESCENT" | "CUTOVER";

interface ExternalUpdateRequest {
  schemaVersion: number;
  completionContractVersion: 0 | 1;
  requestId: string;
  preparedStagePrefix: string;
  stageTransactionPath: string;
  maintenanceDirectory: string;
  transactionReceiptPath: string;
  resultPath: string;
  /**
   * 배포를 시작한 세션. 추론하지 않고 launcher 호출자가 명시로 넘긴 값만 담는다.
   * 비어 있으면 자동 재개를 하지 않는다 — 잘못된 세션을 깨우는 것보다 낫다.
   */
  initiatorSessionId: string | null;
  /** 그 값이 실제로 채워졌는지. Wake가 안 나간 이유를 사후에 읽는 근거다. */
  initiatorSessionSource: "explicit" | "absent";
}

interface MaintenanceCommand {
  schemaVersion: number;
  requestId: string;
  stageHash: string;
  phase: UpdateMaintenancePhase;
  revision: number;
  updatedAtUtc: string;
}

interface ClientReceipt {
  schemaVersion: number;
  clientId: string;
  sessionId: string | null;
  resumeUrl: string;
  lastSeenAtUtc: string;
  preservationError: string | null;
}

interface ActiveDeployment {
  request: ExternalUpdateRequest;
  command: MaintenanceCommand;
}

interface CleanupProgress {
  schemaVersion: 1;
  owner: "runtime-transaction";
  ownerPid: number;
  requestId: string;
  stageHash: string;
  phase: "ARTIFACT_CLEANUP";
  status: "running" | "succeeded" | "failed" | "skipped" | "pending-approval";
  reason: string | null;
  startedAtUtc: string;
  updatedAtUtc: string;
  finishedAtUtc: string | null;
  currentTarget: string | null;
  completedCount: number;
  totalCount: number;
  removedCount: number;
  keptCount: number;
  elapsedSeconds: number;
  failureCount: number;
}

interface DeploymentCompletion {
  completionContractVersion: 1;
  completed: true;
  writeSafe: true;
  completedAtUtc: string;
  requestId: string;
  stageHash: string;
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as JsonRecord;
}

function externalUpdateRoot(): string {
  const configured = process.env.CUELO_EXTERNAL_UPDATE_ROOT?.trim();
  return resolve(configured || join(homedir(), ".omp", "external-update"));
}

function readJson(path: string): JsonRecord | null {
  try {
    const value = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(temporary, path);
}

function requestPath(requestId: string): string {
  return join(externalUpdateRoot(), "requests", `${requestId}.json`);
}

function resultPath(requestId: string): string {
  return join(externalUpdateRoot(), "results", `${requestId}.json`);
}

function clientPath(clientId: string): string {
  return join(externalUpdateRoot(), "clients", `${clientId}.json`);
}

function normalizeRequest(requestId: string): ExternalUpdateRequest | null {
  if (!REQUEST_ID_PATTERN.test(requestId)) return null;
  const raw = readJson(requestPath(requestId));
  if (!raw || raw.schemaVersion !== 2 || raw.requestId !== requestId) return null;
  const completionContractVersion = raw.completionContractVersion === undefined
    ? 0
    : Number(raw.completionContractVersion);
  if (completionContractVersion !== 0 && completionContractVersion !== 1) return null;
  const maintenanceDirectory = resolve(String(raw.maintenanceDirectory ?? ""));
  // externalUpdateRoot() is already absolute; these are runtime receipts, not build assets.
  const expectedMaintenance = join(externalUpdateRoot(), "maintenance", requestId);
  const transactionReceiptPath = resolve(String(raw.transactionReceiptPath ?? ""));
  const expectedTransaction = join(externalUpdateRoot(), "transactions", `${requestId}.json`);
  const expectedResult = resultPath(requestId);
  if (
    maintenanceDirectory !== expectedMaintenance
    || transactionReceiptPath !== expectedTransaction
    || resolve(String(raw.resultPath ?? "")) !== expectedResult
  ) return null;
  const declaredInitiator = raw.initiatorSessionId === null || raw.initiatorSessionId === undefined
    ? ""
    : String(raw.initiatorSessionId).trim().toLowerCase();
  const initiatorSessionId = SESSION_ID_PATTERN.test(declaredInitiator) ? declaredInitiator : null;
  return {
    schemaVersion: 2,
    completionContractVersion,
    requestId,
    preparedStagePrefix: String(raw.preparedStagePrefix ?? ""),
    stageTransactionPath: String(raw.stageTransactionPath ?? ""),
    maintenanceDirectory,
    transactionReceiptPath,
    resultPath: expectedResult,
    initiatorSessionId,
    initiatorSessionSource: initiatorSessionId ? "explicit" : "absent",
  };
}

function normalizeCommand(request: ExternalUpdateRequest): MaintenanceCommand | null {
  const raw = readJson(join(request.maintenanceDirectory, "command.json"));
  if (!raw || raw.schemaVersion !== 2 || raw.requestId !== request.requestId) return null;
  const phase = raw.phase;
  const stageHash = String(raw.stageHash ?? "");
  const revision = Number(raw.revision);
  if ((phase !== "DRAINING" && phase !== "QUIESCENT" && phase !== "CUTOVER") || !SHA256_PATTERN.test(stageHash) || !Number.isInteger(revision) || revision < 1) {
    return null;
  }
  return {
    schemaVersion: 2,
    requestId: request.requestId,
    stageHash,
    phase,
    revision,
    updatedAtUtc: String(raw.updatedAtUtc ?? ""),
  };
}

/** 정리 실행이 결과 없이 끝났을 때 상단 줄과 대기 화면이 보이는 사유. */
const CLEANUP_OWNER_EXITED_REASON = "정리 실행이 결과를 남기지 않고 끝났습니다.";

/**
 * 영수증에 적힌 Linux 부팅 ID와 시작 tick이 지금 그 pid의 값과 다른지 본다(update-state.mjs의 ownerAlive와 같은 규칙).
 * 다르면 재부팅이나 PID 재사용으로 원래 프로세스는 끝난 것이다. `/proc`을 읽지 못하면 null이다.
 */
function linuxProcessReplaced(pid: number, identity: JsonRecord): boolean | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() !== identity.bootId
      || Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]) !== identity.startTicks;
  } catch {
    return null;
  }
}

/**
 * `running`으로 남은 정리 receipt를 쓴 실행이 이미 끝났는지 본다. 끝난 실행은 receipt를 더 바꾸지 못해 상단 줄이
 * "정리 중"에 영영 남는다(갱신 유닛이 정리 도중 강제로 끝난 경우 등). 종료는 `kill(pid, 0)`의 ESRCH로만 판정하고
 * (EPERM은 살아 있음), 정리 실행이 적은 `ownerIdentity`가 있으면 재부팅·PID 재사용도 끝난 실행으로 본다.
 */
function cleanupOwnerExited(raw: JsonRecord, ownerPid: number): boolean {
  try {
    process.kill(ownerPid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
  }
  const identity = asRecord(raw.ownerIdentity);
  if (!identity || process.platform !== "linux") return false;
  return linuxProcessReplaced(ownerPid, identity) ?? true;
}

function normalizeCleanupProgress(
  request: ExternalUpdateRequest,
  command: MaintenanceCommand,
  checkOwner = true,
): CleanupProgress | null {
  const raw = readJson(join(request.maintenanceDirectory, "cleanup.json"));
  if (
    !raw
    || raw.schemaVersion !== 1
    || raw.owner !== "runtime-transaction"
    || raw.requestId !== request.requestId
    || raw.stageHash !== command.stageHash
    || raw.phase !== "ARTIFACT_CLEANUP"
  ) return null;
  const status = raw.status;
  if (
    status !== "running" && status !== "succeeded" && status !== "failed"
    && status !== "skipped" && status !== "pending-approval"
  ) return null;
  const ownerPid = Number(raw.ownerPid);
  const completedCount = Number(raw.completedCount);
  const totalCount = Number(raw.totalCount);
  const removedCount = Number(raw.removedCount);
  const keptCount = Number(raw.keptCount);
  const elapsedSeconds = Number(raw.elapsedSeconds);
  if (
    !Number.isInteger(ownerPid) || ownerPid <= 0
    || !Number.isInteger(completedCount) || completedCount < 0
    || !Number.isInteger(totalCount) || totalCount < completedCount
    || !Number.isInteger(removedCount) || removedCount < 0
    || !Number.isInteger(keptCount) || keptCount < 0
    || !Number.isFinite(elapsedSeconds) || elapsedSeconds < 0
  ) return null;
  if (status === "succeeded" && completedCount !== totalCount) return null;
  const currentTarget = raw.currentTarget === null ? null : String(raw.currentTarget ?? "");
  if (currentTarget !== null && !currentTarget) return null;
  const startedAtUtc = String(raw.startedAtUtc ?? "");
  const updatedAtUtc = String(raw.updatedAtUtc ?? "");
  const finishedAtUtc = raw.finishedAtUtc === null ? null : String(raw.finishedAtUtc ?? "");
  if (
    !Number.isFinite(Date.parse(startedAtUtc))
    || !Number.isFinite(Date.parse(updatedAtUtc))
    || (finishedAtUtc !== null && !Number.isFinite(Date.parse(finishedAtUtc)))
  ) return null;
  if (status === "running" && checkOwner && cleanupOwnerExited(raw, ownerPid)) {
    // 실행은 마지막 receipt를 쓴 뒤에 끝나므로, 끝난 것을 본 뒤 다시 읽어도 running이면 결과 없이 끝난 것이다.
    const latest = normalizeCleanupProgress(request, command, false);
    if (latest?.status !== "running") return latest;
    return {
      ...latest,
      status: "failed",
      reason: CLEANUP_OWNER_EXITED_REASON,
      currentTarget: null,
      failureCount: latest.failureCount + 1,
    };
  }
  return {
    schemaVersion: 1,
    owner: "runtime-transaction",
    ownerPid,
    requestId: request.requestId,
    stageHash: command.stageHash,
    phase: "ARTIFACT_CLEANUP",
    status,
    reason: raw.reason === null ? null : String(raw.reason ?? ""),
    startedAtUtc,
    updatedAtUtc,
    finishedAtUtc,
    currentTarget,
    completedCount,
    totalCount,
    removedCount,
    keptCount,
    elapsedSeconds,
    failureCount: Array.isArray(raw.failures) ? raw.failures.length : 0,
  };
}

function normalizeDeploymentCompletion(
  request: ExternalUpdateRequest,
  command: MaintenanceCommand,
): DeploymentCompletion | null {
  if (request.completionContractVersion !== 1) return null;
  const receipt = readJson(request.transactionReceiptPath);
  if (
    !receipt
    || receipt.schemaVersion !== 2
    || receipt.kind !== "ompweb-runtime-transaction"
    || receipt.requestId !== request.requestId
    || receipt.stageHash !== command.stageHash
    || receipt.success !== true
    || (receipt.phase !== "RESUME_CONFIRMED" && receipt.phase !== "RESUME_PENDING")
  ) return null;
  const deployment = asRecord(receipt.deployment);
  const service = asRecord(deployment?.service);
  const resume = asRecord(deployment?.resume);
  const rollback = asRecord(deployment?.rollback);
  const cleanupOwner = asRecord(deployment?.cleanup);
  if (
    !deployment
    || deployment.completionContractVersion !== 1
    || deployment.completed !== true
    || deployment.writeSafe !== true
    || deployment.requestId !== request.requestId
    || deployment.stageHash !== command.stageHash
    || !Number.isFinite(Date.parse(String(deployment.completedAtUtc ?? "")))
    || service?.ready !== true
    || service.exact !== true
    || service.requestId !== request.requestId
    || service.stageHash !== command.stageHash
    || rollback?.transactionRecorded !== true
  ) return null;
  const resumeStatus = String(resume?.status ?? "");
  const targetCount = Number(resume?.targetCount);
  const confirmedCount = Number(resume?.confirmedCount);
  if (
    (resumeStatus !== "confirmed" && resumeStatus !== "pending")
    || !Number.isInteger(targetCount) || targetCount < 0
    || !Number.isInteger(confirmedCount) || confirmedCount < 0 || confirmedCount > targetCount
  ) return null;
  const completion: DeploymentCompletion = {
    completionContractVersion: 1,
    completed: true,
    writeSafe: true,
    completedAtUtc: String(deployment.completedAtUtc),
    requestId: request.requestId,
    stageHash: command.stageHash,
  };
  // Linux CUELO(Tools/CUELO_Setup/linux/update.sh)는 npm 전역 package가 아니라 git checkout을 갱신한다. 되돌릴 근거는
  // 이전 commit이므로 package·shim 대신 그 revision을 확인한다. 산출물 정리는 이 receipt를 쓴 뒤에 시작해 같은
  // maintenance 폴더의 cleanup.json으로만 알리므로(update-state.mjs cleanupArtifacts) cleanup owner 포인터도 요구하지 않는다.
  if (rollback.kind === "git-revision") {
    return GIT_REVISION_PATTERN.test(String(rollback.revision ?? "")) ? completion : null;
  }
  if (rollback.packagePresent !== true || cleanupOwner?.owner !== "runtime-transaction") return null;
  const rollbackTransactionPath = resolve(String(rollback.transactionPath ?? ""));
  const rollbackRoot = dirname(rollbackTransactionPath);
  const rollbackPackagePath = resolve(String(rollback.packagePath ?? ""));
  const rollbackShimDirectory = resolve(String(rollback.shimDirectory ?? ""));
  // rename 전 설치에서 올라온 첫 배포는 옛 `omp-web` 패키지와 shim을 rollback으로 백업한다.
  const packageName = basename(rollbackPackagePath);
  if (packageName !== "cuelo" && packageName !== "omp-web") return null;
  const requiredShims = [packageName, `${packageName}.cmd`, `${packageName}.ps1`];
  const backedUpShims = Array.isArray(rollback.backedUpShims)
    ? rollback.backedUpShims.map((value) => String(value))
    : [];
  if (
    rollbackTransactionPath !== join(rollbackRoot, "transaction.json")
    || rollbackPackagePath !== join(rollbackRoot, packageName)
    || rollbackShimDirectory !== join(rollbackRoot, "shims")
    || !existsSync(rollbackTransactionPath)
    || !existsSync(rollbackPackagePath)
    || requiredShims.some((name) => !backedUpShims.includes(name) || !existsSync(join(rollbackShimDirectory, name)))
  ) return null;
  const expectedCleanupPath = join(request.maintenanceDirectory, "cleanup.json");
  if (
    resolve(String(cleanupOwner.progressPath ?? "")) !== expectedCleanupPath
    || Number(cleanupOwner.ownerPid) <= 0
  ) return null;
  // cleanup progress는 배포 완료 뒤 계속 바뀌는 비필수 receipt다. 여기 의존하면 파일 교체
  // 순간이나 정리 실패가 이미 열린 메시지 쓰기 경로를 다시 잠그므로 owner 포인터만 고정한다.
  return completion;
}
function getActiveDeployment(): ActiveDeployment | null {
  const active = readJson(join(externalUpdateRoot(), "active.json"));
  const requestId = String(active?.requestId ?? "");
  if (active?.schemaVersion !== 2 || !REQUEST_ID_PATTERN.test(requestId)) return null;
  const request = normalizeRequest(requestId);
  if (!request || existsSync(request.resultPath)) return null;
  const command = normalizeCommand(request);
  if (!command || normalizeDeploymentCompletion(request, command)) return null;
  return { request, command };
}

function normalizeResumeUrl(value: string): string | null {
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  try {
    const url = new URL(value, "http://127.0.0.1");
    if (url.origin !== "http://127.0.0.1") return null;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
}

function normalizeClientReceipt(raw: JsonRecord | null): ClientReceipt | null {
  if (!raw || raw.schemaVersion !== 2) return null;
  const clientId = String(raw.clientId ?? "");
  const resumeUrl = normalizeResumeUrl(String(raw.resumeUrl ?? ""));
  const sessionId = raw.sessionId === null ? null : String(raw.sessionId ?? "");
  if (!CLIENT_ID_PATTERN.test(clientId) || !resumeUrl || (sessionId !== null && !sessionId)) return null;
  return {
    schemaVersion: 2,
    clientId,
    sessionId,
    resumeUrl,
    lastSeenAtUtc: String(raw.lastSeenAtUtc ?? ""),
    preservationError: raw.preservationError === null ? null : String(raw.preservationError ?? ""),
  };
}

export function registerUpdateClient(input: {
  clientId: string;
  sessionId: string | null;
  resumeUrl: string;
  preservationError?: string | null;
}): { phase: "IDLE" | UpdateMaintenancePhase; requestId?: string; stageHash?: string } {
  const clientId = input.clientId.trim();
  const resumeUrl = normalizeResumeUrl(input.resumeUrl);
  const sessionId = input.sessionId?.trim() || null;
  if (!CLIENT_ID_PATTERN.test(clientId) || !resumeUrl) throw new Error("invalid update client identity");
  writeJsonAtomic(clientPath(clientId), {
    schemaVersion: 2,
    clientId,
    sessionId,
    resumeUrl,
    lastSeenAtUtc: new Date().toISOString(),
    preservationError: input.preservationError?.trim() || null,
  });
  const deployment = getActiveDeployment();
  if (!deployment) return { phase: "IDLE" };
  return {
    phase: deployment.command.phase,
    requestId: deployment.request.requestId,
    stageHash: deployment.command.stageHash,
  };
}

function validateRequestCommand(requestId: string, stageHash: string): ActiveDeployment {
  const request = normalizeRequest(requestId);
  if (!request) throw new Error("invalid update request identity");
  const command = normalizeCommand(request);
  if (!command || command.stageHash !== stageHash) throw new Error("update maintenance revision mismatch");
  return { request, command };
}

export function markUpdateClientParked(input: {
  requestId: string;
  stageHash: string;
  clientId: string;
}): ClientReceipt {
  const deployment = validateRequestCommand(input.requestId, input.stageHash);
  if (
    deployment.command.phase !== "DRAINING"
    && deployment.command.phase !== "QUIESCENT"
    && deployment.command.phase !== "CUTOVER"
  ) {
    throw new Error("update is not draining");
  }
  const client = normalizeClientReceipt(readJson(clientPath(input.clientId)));
  if (!client || client.clientId !== input.clientId) throw new Error("update client registration missing");
  writeJsonAtomic(join(deployment.request.maintenanceDirectory, "clients", `${client.clientId}.parked.json`), {
    ...client,
    requestId: input.requestId,
    stageHash: input.stageHash,
    parkedAtUtc: new Date().toISOString(),
  });
  return client;
}

export function markUpdateClientResumed(input: {
  requestId: string;
  stageHash: string;
  clientId: string;
  sessionId: string | null;
}): void {
  const service = getDeployedServiceIdentity();
  if (!service.ready || service.requestId !== input.requestId || service.stageHash !== input.stageHash) {
    throw new Error("deployed service identity mismatch");
  }
  const request = normalizeRequest(input.requestId);
  if (!request) throw new Error("invalid update request identity");
  const client = normalizeClientReceipt(readJson(clientPath(input.clientId)));
  if (!client) throw new Error("update client registration missing");
  if ((client.sessionId ?? null) !== (input.sessionId?.trim() || null)) throw new Error("resumed session identity mismatch");
  writeJsonAtomic(join(request.maintenanceDirectory, "clients", `${client.clientId}.resumed.json`), {
    schemaVersion: 2,
    requestId: input.requestId,
    stageHash: input.stageHash,
    clientId: client.clientId,
    sessionId: client.sessionId,
    resumeUrl: client.resumeUrl,
    resumedAtUtc: new Date().toISOString(),
  });
}

export type UpdateWakeSkipReason =
  | "deployment-incomplete"
  | "no-initiator"
  | "user-already-active"
  | "already-claimed";

export type UpdateWakeDecision =
  | { wake: true; requestId: string; stageHash: string; sessionId: string }
  | { wake: false; reason: UpdateWakeSkipReason };

/**
 * 업데이트를 시작한 바로 그 세션을 한 번만 자동 재개할지 판정하고, 발화 권리를
 * 배타적으로 가져간다.
 *
 * initiator는 launcher 호출자가 명시로 넘긴 값만 쓴다. 비어 있으면 추론하지 않고
 * 발화하지 않는다(오늘까지의 수동 재개로 떨어진다). 잘못된 세션을 깨우는 것보다
 * 안 깨우는 쪽이 낫기 때문이다.
 *
 * `<maintenance>/<requestId>/wake/<sessionId>.json`을 `wx`로 만들어 request+session당
 * 정확히 1회만 통과시킨다. 여러 탭이 동시에 복귀를 확정해도 파일을 만든 쪽만 발화한다.
 * 발화하지 않은 경우의 이유도 같은 디렉터리에 남겨 사후에 읽을 수 있게 한다.
 */
export function claimUpdateWake(input: {
  requestId: string;
  stageHash: string;
  clientId: string;
  sessionId: string | null;
  sessionBusy: boolean;
}): UpdateWakeDecision {
  const request = normalizeRequest(input.requestId);
  if (!request) throw new Error("invalid update request identity");
  const wakeDirectory = join(request.maintenanceDirectory, "wake");
  const resumedSessionId = input.sessionId?.trim().toLowerCase() || null;
  const skip = (reason: UpdateWakeSkipReason): UpdateWakeDecision => {
    writeJsonAtomic(join(wakeDirectory, `${input.clientId}.skipped.json`), {
      schemaVersion: 1,
      requestId: input.requestId,
      stageHash: input.stageHash,
      clientId: input.clientId,
      resumedSessionId,
      initiatorSessionId: request.initiatorSessionId,
      initiatorSessionSource: request.initiatorSessionSource,
      reason,
      observedAtUtc: new Date().toISOString(),
    });
    return { wake: false, reason };
  };

  const command = normalizeCommand(request);
  const deployment = command && command.stageHash === input.stageHash.toLowerCase()
    ? normalizeDeploymentCompletion(request, command)
    : null;
  // 정리 실패는 여기서 보지 않는다. 배포 성공과 산출물 정리 결과는 분리한다.
  if (!deployment) return skip("deployment-incomplete");
  if (!request.initiatorSessionId) return skip("no-initiator");
  // 복귀한 탭이 다른 세션을 보고 있어도 주도 세션을 깨운다(2026-09-25: 다른 세션 탭만 열려 있어 재개가 누락됨).
  // 한 번만 깨우는 것은 아래 claim 파일이 보장한다. sessionBusy는 주도 세션 기준이다.
  if (input.sessionBusy) return skip("user-already-active");

  mkdirSync(wakeDirectory, { recursive: true });
  try {
    const handle = openSync(join(wakeDirectory, `${request.initiatorSessionId}.json`), "wx");
    try {
      writeSync(handle, `${JSON.stringify({
        schemaVersion: 1,
        requestId: input.requestId,
        stageHash: input.stageHash,
        clientId: input.clientId,
        sessionId: request.initiatorSessionId,
        claimedAtUtc: new Date().toISOString(),
      }, null, 2)}\n`);
    } finally {
      closeSync(handle);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return skip("already-claimed");
    throw error;
  }
  return {
    wake: true,
    requestId: input.requestId,
    stageHash: input.stageHash,
    sessionId: request.initiatorSessionId,
  };
}

/** request에 명시된 업데이트 주도 세션. 복귀 탭이 보는 세션과 다를 수 있다. */
export function getUpdateInitiatorSessionId(requestId: string): string | null {
  return normalizeRequest(requestId)?.initiatorSessionId ?? null;
}

/**
 * 이 request의 성공 Wake가 이미 정해졌는지. 주도 세션 claim이 있거나, 배포 미완료가 아닌 이유로
 * 건너뛴 기록이 있으면 정해진 것이다. 발화에 실패해 반납된 claim(`.failed.json`)은 다시 시도할 수
 * 있으므로 정해진 것으로 보지 않는다. 신원이 잘못된 request는 깨울 대상이 없으므로 정해진 것이다.
 */
export function hasUpdateWakeOutcome(requestId: string): boolean {
  const request = normalizeRequest(requestId);
  if (!request) return true;
  const wakeDirectory = join(request.maintenanceDirectory, "wake");
  if (!existsSync(wakeDirectory)) return false;
  for (const name of readdirSync(wakeDirectory)) {
    if (request.initiatorSessionId && name === `${request.initiatorSessionId}.json`) return true;
    if (name.endsWith(".skipped.json") && readJson(join(wakeDirectory, name))?.reason !== "deployment-incomplete") return true;
  }
  return false;
}

/**
 * 발화에 실패한 claim을 반납한다.
 *
 * claim 파일은 동시 복귀 탭 사이의 배타성 때문에 발화 **전에** 만들어야 한다. 그래서
 * 발화가 터지면 아무도 깨우지 못한 채 `already-claimed`만 남아 다음 기회까지 막힌다.
 * 실패한 쪽이 claim을 지워 그 자리를 돌려주고, 왜 실패했는지는 같은 디렉터리의
 * `<sessionId>.failed.json`에 남겨 사후에 읽는다. 서버 stdout은 보관되지 않으므로
 * 이 파일이 유일한 원인 증거다.
 *
 * 기록 쓰기가 실패해도 반납은 시도한다. 기록 오류는 삼키지 않고 호출부로 올린다.
 */
export function releaseUpdateWakeClaim(input: {
  requestId: string;
  stageHash: string;
  clientId: string;
  sessionId: string;
  stage: "resume" | "prompt";
  error: unknown;
}): void {
  const request = normalizeRequest(input.requestId);
  if (!request) return;
  const wakeDirectory = join(request.maintenanceDirectory, "wake");
  try {
    writeJsonAtomic(join(wakeDirectory, `${input.sessionId}.failed.json`), {
      schemaVersion: 1,
      requestId: input.requestId,
      stageHash: input.stageHash,
      clientId: input.clientId,
      sessionId: input.sessionId,
      stage: input.stage,
      error: input.error instanceof Error
        ? { name: input.error.name, message: input.error.message, stack: input.error.stack ?? null }
        : { name: "unknown", message: String(input.error), stack: null },
      failedAtUtc: new Date().toISOString(),
    });
  } finally {
    // 반납 자체가 실패해도 배포·복귀는 이미 성공이다. 여기서 더 던지지 않는다.
    try {
      rmSync(join(wakeDirectory, `${input.sessionId}.json`), { force: true });
    } catch {
      // 다음 배포의 requestId는 다르므로 남은 claim이 영구 차단을 만들지는 않는다.
    }
  }
}

export type UpdateFailureNoticeSkipReason =
  | "no-terminal-result"
  | "deployment-succeeded"
  | "no-initiator"
  | "user-already-active"
  | "already-claimed";

export type UpdateFailureNoticeDecision =
  | { notice: true; requestId: string; stageHash: string; sessionId: string; terminalError: string | null }
  | { notice: false; reason: UpdateFailureNoticeSkipReason };

/**
 * 업데이트가 실패했을 때 배포를 시작한 세션에 한 번만 실패를 알릴지 판정하고, 발화 권리를
 * 배타적으로 가져간다.
 *
 * 실패 여부는 클라이언트 주장이 아니라 서버가 result 파일에서 다시 읽는다. 요청이 보내는
 * 것은 request/세션 신원뿐이고, `terminalStatus`가 있는데 `succeeded`가 아니며 배포
 * 완료(`writeSafe`)도 아니면 실패다. 그 밖에는 실패 통지를 하지 않는다.
 *
 * 성공 Wake와 같은 request를 쓰지만 claim 파일 이름이 다르다(`<sessionId>.failure.json`).
 * 성공·실패 claim이 서로를 `already-claimed`로 막지 않게 하려는 것이다.
 */
export function claimUpdateFailureNotice(input: {
  requestId: string;
  stageHash: string;
  clientId: string;
  sessionId: string | null;
  sessionBusy: boolean;
}): UpdateFailureNoticeDecision {
  const request = normalizeRequest(input.requestId);
  if (!request) throw new Error("invalid update request identity");
  // clientId는 skip 기록 파일 이름이 된다. 성공 Wake는 등록된 클라이언트만 오지만 이 경로는
  // 요청 본문 값을 그대로 받으므로, 경로를 벗어나는 이름을 쓰기 전에 여기서 거부한다.
  if (!CLIENT_ID_PATTERN.test(input.clientId)) throw new Error("invalid update client identity");
  const wakeDirectory = join(request.maintenanceDirectory, "wake");
  const resumedSessionId = input.sessionId?.trim().toLowerCase() || null;
  const skip = (reason: UpdateFailureNoticeSkipReason): UpdateFailureNoticeDecision => {
    writeJsonAtomic(join(wakeDirectory, `${input.clientId}.failure-skipped.json`), {
      schemaVersion: 1,
      requestId: input.requestId,
      stageHash: input.stageHash,
      clientId: input.clientId,
      resumedSessionId,
      initiatorSessionId: request.initiatorSessionId,
      initiatorSessionSource: request.initiatorSessionSource,
      reason,
      observedAtUtc: new Date().toISOString(),
    });
    return { notice: false, reason };
  };

  const failure = readUpdateFailure(request, input.stageHash);
  if (!failure.failed) return skip(failure.reason);
  if (!request.initiatorSessionId) return skip("no-initiator");
  // 성공 Wake와 같이 복귀 탭의 세션과 무관하게 주도 세션에 알린다. sessionBusy는 주도 세션 기준이다.
  if (input.sessionBusy) return skip("user-already-active");

  const { terminalStatus, terminalError } = failure;
  mkdirSync(wakeDirectory, { recursive: true });
  try {
    const handle = openSync(join(wakeDirectory, `${request.initiatorSessionId}.failure.json`), "wx");
    try {
      writeSync(handle, `${JSON.stringify({
        schemaVersion: 1,
        requestId: input.requestId,
        stageHash: input.stageHash,
        clientId: input.clientId,
        sessionId: request.initiatorSessionId,
        terminalStatus,
        terminalError,
        claimedAtUtc: new Date().toISOString(),
      }, null, 2)}\n`);
    } finally {
      closeSync(handle);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return skip("already-claimed");
    throw error;
  }
  return {
    notice: true,
    requestId: input.requestId,
    stageHash: input.stageHash,
    sessionId: request.initiatorSessionId,
    terminalError,
  };
}

/** result가 있고 성공도 배포 완료도 아니면 실패다. 실패 통지와 실패 뒤 중단 재개가 같은 판정을 쓴다. */
function readUpdateFailure(
  request: ExternalUpdateRequest,
  stageHash: string,
): { failed: true; terminalStatus: string; terminalError: string | null } | { failed: false; reason: "no-terminal-result" | "deployment-succeeded" } {
  const result = readJson(request.resultPath);
  const terminalStatus = result && typeof result.status === "string" ? result.status : null;
  if (terminalStatus === null) return { failed: false, reason: "no-terminal-result" };
  const command = normalizeCommand(request);
  const deployment = command && command.stageHash === stageHash.toLowerCase()
    ? normalizeDeploymentCompletion(request, command)
    : null;
  if (terminalStatus === "succeeded" || deployment?.writeSafe === true) return { failed: false, reason: "deployment-succeeded" };
  return { failed: true, terminalStatus, terminalError: typeof result?.error === "string" ? result.error : null };
}

const UPDATE_INTERRUPT_ID_PATTERN = /^update-([0-9a-f]{32})$/;

/** 쓰기 차단을 해제하는 결과 영수증은 같은 업데이트의 중단 요청도 닫는다. */
export function isUpdateInterruptClosed(interruptId: string): boolean {
  const requestId = UPDATE_INTERRUPT_ID_PATTERN.exec(interruptId)?.[1];
  return requestId !== undefined && existsSync(resultPath(requestId));
}

/**
 * 업데이트 drain이 쓴 interrupt id(`update-<requestId>`)의 업데이트가 교체 없이 실패로 끝났는지.
 * 그렇다면 drain에서 세션을 멈춘 서버가 그대로 살아 있으므로, 그 서버가 멈춘 세션을 다시 이어야 한다
 * (2026-10-25: drain 시간 초과로 실패한 배포에서 abort된 세션을 아무도 깨우지 않았다).
 * 결과가 아직 없거나(drain 진행 중) 배포가 완료됐으면 null이다.
 */
export function getFailedUpdateForInterrupt(interruptId: string | undefined): {
  requestId: string;
  stageHash: string;
  initiatorSessionId: string | null;
} | null {
  const requestId = UPDATE_INTERRUPT_ID_PATTERN.exec(interruptId ?? "")?.[1];
  const request = requestId ? normalizeRequest(requestId) : null;
  const command = request ? normalizeCommand(request) : null;
  if (!request || !command || !readUpdateFailure(request, command.stageHash).failed) return null;
  return { requestId: request.requestId, stageHash: command.stageHash, initiatorSessionId: request.initiatorSessionId };
}

/** 이 업데이트의 drain이 중단 요청으로 그 세션을 abort했는지. 서버 ack(`update-<requestId>.ack.json`)로 본다. */
export function wasAbortedByUpdateDrain(requestId: string, sessionId: string): boolean {
  if (!REQUEST_ID_PATTERN.test(requestId)) return false;
  const ack = readJson(join(externalUpdateRoot(), "interrupts", `update-${requestId}.ack.json`));
  const target = sessionId.trim().toLowerCase();
  return Array.isArray(ack?.aborted) && ack.aborted.some((id) => String(id).toLowerCase() === target);
}

/**
 * 발화에 실패한 실패 통지 claim을 반납한다.
 *
 * 성공 Wake의 `releaseUpdateWakeClaim`과 같은 이유다 — claim은 발화 전에 찍히므로, 발화가
 * 터지면 아무도 알리지 못한 채 그 자리만 점유된다. 실패한 쪽이 claim을 지워 다음 관측이
 * 다시 시도할 수 있게 하고, 왜 실패했는지는 `<sessionId>.failure-error.json`에 남긴다.
 * 기록 쓰기가 실패해도 반납은 시도하고, 기록 오류는 호출부로 올린다.
 */
export function releaseUpdateFailureNoticeClaim(input: {
  requestId: string;
  stageHash: string;
  clientId: string;
  sessionId: string;
  stage: "resume" | "prompt";
  error: unknown;
}): void {
  const request = normalizeRequest(input.requestId);
  if (!request) return;
  const wakeDirectory = join(request.maintenanceDirectory, "wake");
  try {
    writeJsonAtomic(join(wakeDirectory, `${input.sessionId}.failure-error.json`), {
      schemaVersion: 1,
      requestId: input.requestId,
      stageHash: input.stageHash,
      clientId: input.clientId,
      sessionId: input.sessionId,
      stage: input.stage,
      error: input.error instanceof Error
        ? { name: input.error.name, message: input.error.message, stack: input.error.stack ?? null }
        : { name: "unknown", message: String(input.error), stack: null },
      failedAtUtc: new Date().toISOString(),
    });
  } finally {
    try {
      rmSync(join(wakeDirectory, `${input.sessionId}.failure.json`), { force: true });
    } catch {
      // 다음 배포의 requestId는 다르므로 남은 claim이 영구 차단을 만들지는 않는다.
    }
  }
}

export interface UpdateMutationBlock {
  requestId: string;
  stageHash: string;
  phase: UpdateMaintenancePhase;
}

export function getUpdateMutationBlock(): UpdateMutationBlock | null {
  const deployment = getActiveDeployment();
  return deployment ? {
    requestId: deployment.request.requestId,
    stageHash: deployment.command.stageHash,
    phase: deployment.command.phase,
  } : null;
}

class UpdateTurnAdmissionErrorImpl extends Error {
  constructor(readonly maintenance: UpdateMutationBlock) {
    super(`CUELO update ${maintenance.phase}`);
  }
}

// One class per process: a second module copy (split bundles, parallel test loaders) must not
// mint a different class, or `instanceof` in route handlers misses errors thrown elsewhere.
export const UpdateTurnAdmissionError = (globalThis.__cueloUpdateTurnAdmissionError ??= UpdateTurnAdmissionErrorImpl);
export type UpdateTurnAdmissionError = InstanceType<typeof UpdateTurnAdmissionErrorImpl>;

/**
 * drain이 세션을 멈추기 시작할 때 부른다. ack는 다 멈춘 뒤에야 쓰이므로, 그 사이 abort된 세션이 대기 메시지로 새 턴을 열지 못하게
 * 이 서버의 모든 세션을 막는다. 그 업데이트의 결과가 나오면 저절로 풀린다.
 */
export function fenceTurnsForUpdateDrain(interruptId: string, excluded: ReadonlySet<string>): void {
  globalThis.__cueloUpdateTurnFence = { interruptId, excluded };
}

export function getUpdateTurnAdmissionBlock(sessionId: string): UpdateMutationBlock | null {
  const block = getUpdateMutationBlock();
  if (!block) return null;
  const interruptId = `update-${block.requestId}`;
  const fence = globalThis.__cueloUpdateTurnFence;
  if (fence?.interruptId === interruptId) return fence.excluded.has(sessionId) ? null : block;
  const interrupts = join(externalUpdateRoot(), "interrupts");
  const ack = readJson(join(interrupts, `${interruptId}.ack.json`));
  if (!ack) {
    // The request is written but this server has not read it yet. A turn opened now would only be cut a moment later.
    const request = readJson(join(interrupts, "request.json"));
    if (request?.id !== interruptId) return null;
    return Array.isArray(request.excludeSessionIds) && request.excludeSessionIds.some((id) => String(id).toLowerCase() === sessionId) ? null : block;
  }
  // The replacement server has no fence of its own. A settled ack keeps every session fenced there until the
  // update's result, so no turn starts that a rollback would cut. An unsettled ack cannot lead to cutover, and
  // must not stop queued work from finishing on this server.
  if (ack.schemaVersion !== 1 || ack.id !== interruptId
    || !Array.isArray(ack.unsettled) || ack.unsettled.length !== 0
    || !Array.isArray(ack.aborted) || !ack.aborted.every((id) => typeof id === "string")
    || (ack.settled !== undefined
      && (!Array.isArray(ack.settled) || !ack.settled.every((id) => typeof id === "string")))) return null;
  return block;
}

/**
 * 실제 Next 서버 프로세스만 호출한다(instrumentation). 이 뒤에 쓰는 영수증에만 `recovery` 표식이 붙어
 * 자동 복구 대상이 된다. 표식 없는 옛 영수증·일회성 node 검사 영수증은 수동 복구 경계로 남는다.
 * 시작 시각은 한 번만 고정한다(`processStartedAtUtc`는 호출마다 흔들려 세대 식별에 못 쓴다).
 */
export function markRuntimeActivityServer(origin: string): { origin: string; startedAtMs: number } {
  globalThis.__cueloRuntimeServer ??= { origin, startedAtMs: Math.round(Date.now() - process.uptime() * 1000) };
  return globalThis.__cueloRuntimeServer;
}

function normalizeSessionIds(ids: readonly string[]): string[] {
  return [...new Set(ids.filter((value) => typeof value === "string" && value.trim()).map((value) => value.trim()))].sort();
}

function getRuntimeLinuxIdentity(): { bootId: string; startTicks: number } | null {
  if (globalThis.__cueloRuntimeLinuxIdentity !== undefined) return globalThis.__cueloRuntimeLinuxIdentity;
  globalThis.__cueloRuntimeLinuxIdentity = null;
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${process.pid}/stat`, "utf8");
      globalThis.__cueloRuntimeLinuxIdentity = {
        bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
        startTicks: Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]),
      };
    } catch {
      // /proc를 읽지 못하는 환경은 기존 시작 시각 비교 경계로 남긴다.
    }
  }
  return globalThis.__cueloRuntimeLinuxIdentity;
}

/**
 * `waitingSessionIds`는 실행 중이지만 사용자 답(ask·승인)을 기다리는 세션 id다. 답·승인값·대화 원문은 쓰지 않는다.
 * 내용이 바뀐 호출만 그 호출 안에서 동기로 쓴다. 같은 상태의 반복 호출은 디스크를 건드리지 않으므로, 복구·drain·종료가 읽는
 * 영수증은 지연 없이 마지막 상태와 같다. 시각 필드는 이 영수증에서 읽는 쪽이 없어 같은 상태로는 갱신하지 않는다.
 */
export function recordRuntimeActivity(
  runningSessionIds: string[],
  waitingSessionIds: string[] = [],
  restrictTools: Record<string, readonly string[]> = {},
): void {
  const uniqueIds = normalizeSessionIds(runningSessionIds);
  const server = globalThis.__cueloRuntimeServer;
  const linuxIdentity = getRuntimeLinuxIdentity();
  const path = join(externalUpdateRoot(), "runtime-activity", `${process.pid}.json`);
  const restricted = restrictedIn(restrictTools, uniqueIds);
  const recovery = server ? {
    eligible: true,
    origin: server.origin,
    startedAtMs: server.startedAtMs,
    waitingSessionIds: normalizeSessionIds(waitingSessionIds).filter((id) => uniqueIds.includes(id)),
    // 도구 제한 세션만 적는다(빈 목록도 제한). 급사 뒤 복구가 같은 제한으로 세션을 다시 띄운다.
    ...(restricted ? { restrictTools: restricted } : {}),
  } : null;
  const written = JSON.stringify([path, linuxIdentity, uniqueIds, recovery]);
  if (globalThis.__cueloRuntimeActivityWritten === written) return;
  writeJsonAtomic(path, {
    schemaVersion: 2,
    processId: process.pid,
    processStartedAtUtc: new Date(Date.now() - process.uptime() * 1000).toISOString(),
    ...(linuxIdentity ? { linuxProcessIdentity: linuxIdentity } : {}),
    updatedAtUtc: new Date().toISOString(),
    runningSessionIds: uniqueIds,
    ...(recovery ? { recovery } : {}),
  });
  globalThis.__cueloRuntimeActivityWritten = written;
}

function restrictedIn(restrictTools: Record<string, readonly string[]>, ids: readonly string[]): Record<string, string[]> | undefined {
  const kept = Object.entries(restrictTools).filter(([id, names]) => ids.includes(id) && Array.isArray(names) && names.every((name) => typeof name === "string"));
  // Session order fixed, so the same restrictions always serialize the same way (receipt dedupe compares the text).
  kept.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return kept.length > 0 ? Object.fromEntries(kept.map(([id, names]) => [id, [...names]])) : undefined;
}

export interface PriorGenerationActivity {
  processId: number;
  startedAtMs: number;
  runningSessionIds: string[];
  waitingSessionIds: string[];
  /** 영수증을 쓸 때 도구 제한을 쥐고 있던 세션의 허용 도구. 제한 없는 세션은 없다. */
  restrictTools?: Record<string, string[]>;
}

/** 프로세스 한 개의 생존·시작 identity. `unknown`은 확인하지 못한 경우이며 호출자는 수동 경계로 둔다(fail-closed). */
export type ProcessIdentity = { state: "dead" } | { state: "alive"; startedAtMs: number } | { state: "unknown" };

/** `startedAtMs`는 `Date.now() - uptime`으로 잡은 값이라 OS가 기록한 시작 시각과 조금 어긋난다. worker(`external-update-worker.ps1`)와 같은 허용치다. */
const PROCESS_START_TOLERANCE_MS = 2000;

/**
 * pid의 생존과 시작 시각을 OS에서 읽는다. 기존 방식 재사용: `attachment-store.ts`의 `kill(pid, 0)` 생존 판정
 * (ESRCH만 확정된 종료)과 `external-update-worker.ps1`의 CIM `Win32_Process.CreationDate` 시작 시각 비교.
 * 살아 있는 pid의 시작 시각을 읽을 수 없으면(win32 아님·PowerShell 실패·시간 초과·해석 실패) `unknown`이다.
 */
export function probeProcessIdentity(pid: number): ProcessIdentity {
  if (!Number.isInteger(pid) || pid <= 0) return { state: "unknown" };
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return { state: "dead" };
    // EPERM 등: 프로세스는 있으나 신호 권한이 없다. 시작 시각은 아래 조회로 이어서 본다.
  }
  if (process.platform !== "win32") return { state: "unknown" };
  const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p) { $p.CreationDate.ToUniversalTime().ToString('o') }`;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) return { state: "unknown" };
  const text = String(result.stdout ?? "").trim();
  // 조회가 성공했는데 결과가 없으면 그 사이 프로세스가 사라진 것이다.
  if (text === "") return { state: "dead" };
  const startedAtMs = Date.parse(text);
  return Number.isFinite(startedAtMs) ? { state: "alive", startedAtMs } : { state: "unknown" };
}

/**
 * 같은 origin의 가장 최근 *이전* 서버 세대의 영수증을 읽는다. 세대는 영수증에 고정해 둔 시작 시각으로 가른다.
 * 가장 최근 세대가 비었거나 이미 소비됐으면 더 오래된 세대로 올라가지 않고 null이다.
 * 대상이 되려면 그 세대의 프로세스가 끝났다는 것이 확인돼야 한다: pid가 없으면 종료, pid가 살아 있어도 시작 시각이나
 * Linux 부팅 ID·시작 tick이 영수증의 세대와 다르면(PID 재사용) 그 세대는 끝난 것이다. 컨테이너는 다시 뜰 때마다, PC는
 * 재부팅 뒤에 같은 pid가 다시 쓰이기 쉽다. 같은 세대가 아직 살아 있거나 확인하지 못하면 null이다.
 * PID가 재사용돼 같은 파일 이름이어도, 이 서버가 자기 영수증을 쓰기 전에 읽어 메모리에 잡는다.
 */
export function readPriorGenerationActivity(
  origin: string,
  ownStartedAtMs: number,
  probe: (pid: number) => ProcessIdentity = probeProcessIdentity,
): PriorGenerationActivity | null {
  const directory = join(externalUpdateRoot(), "runtime-activity");
  if (!existsSync(directory)) return null;
  let latest: (PriorGenerationActivity & { consumed: boolean; linuxIdentity: JsonRecord | null }) | null = null;
  for (const name of readdirSync(directory)) {
    if (!name.endsWith(".json")) continue;
    const receipt = readJson(join(directory, name));
    const recovery = receipt && typeof receipt.recovery === "object" && receipt.recovery ? receipt.recovery as JsonRecord : null;
    if (!receipt || !recovery || recovery.eligible !== true || recovery.origin !== origin) continue;
    const startedAtMs = Number(recovery.startedAtMs);
    if (!Number.isFinite(startedAtMs) || startedAtMs >= ownStartedAtMs) continue;
    if (latest && startedAtMs <= latest.startedAtMs) continue;
    const ids = (value: unknown) => Array.isArray(value) ? normalizeSessionIds(value.filter((id): id is string => typeof id === "string")) : [];
    const restricted = receiptRestrictions(recovery.restrictTools);
    latest = {
      processId: Number(receipt.processId),
      startedAtMs,
      runningSessionIds: ids(receipt.runningSessionIds),
      waitingSessionIds: ids(recovery.waitingSessionIds),
      ...(Object.keys(restricted).length > 0 ? { restrictTools: restricted } : {}),
      consumed: typeof recovery.consumedAtUtc === "string",
      linuxIdentity: asRecord(receipt.linuxProcessIdentity),
    };
  }
  if (!latest) return null;
  const { consumed, linuxIdentity, ...prior } = latest;
  if (consumed) return null;
  // 복구할 세션이 없으면 프로세스를 조회할 이유가 없다(빈 세대는 그대로 돌려줘 호출자가 올라가지 않게 한다).
  if (prior.runningSessionIds.length === 0) return prior;
  const identity = probe(prior.processId);
  if (identity.state === "dead") return prior;
  if (identity.state === "alive" && Math.abs(identity.startedAtMs - prior.startedAtMs) > PROCESS_START_TOLERANCE_MS) return prior;
  if (identity.state === "unknown" && linuxIdentity && linuxProcessReplaced(prior.processId, linuxIdentity)) return prior;
  return null;
}

function receiptRestrictions(value: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [id, names] of Object.entries(value)) {
      if (Array.isArray(names) && names.every((name) => typeof name === "string")) out[id] = names;
    }
  }
  return out;
}

/**
 * 복구 대기열(pending-resume.json) 쓰기가 성공한 뒤에만 부른다. 그 사이 같은 파일 이름을 다른 세대가 덮었으면
 * (PID 재사용) 그 현재 세대의 영수증은 건드리지 않는다. 반환값은 실제로 표시했는지다.
 */
export function markPriorGenerationConsumed(prior: PriorGenerationActivity, consumerStartedAtMs: number): boolean {
  const path = join(externalUpdateRoot(), "runtime-activity", `${prior.processId}.json`);
  const receipt = readJson(path);
  const recovery = receipt && typeof receipt.recovery === "object" && receipt.recovery ? receipt.recovery as JsonRecord : null;
  if (!receipt || !recovery || Number(recovery.startedAtMs) !== prior.startedAtMs) return false;
  writeJsonAtomic(path, {
    ...receipt,
    recovery: { ...recovery, consumedAtUtc: new Date().toISOString(), consumedByStartedAtMs: consumerStartedAtMs },
  });
  return true;
}

export function getDeployedServiceIdentity(): {
  ready: boolean;
  requestId: string | null;
  stageHash: string | null;
  transactionId: string | null;
} {
  const requestId = process.env.CUELO_DEPLOY_REQUEST_ID?.trim() || null;
  const stageHash = process.env.CUELO_DEPLOY_STAGE_HASH?.trim().toLowerCase() || null;
  const markerPath = process.env.CUELO_DEPLOY_MARKER_PATH?.trim() || null;
  if (!requestId || !stageHash || !markerPath || !REQUEST_ID_PATTERN.test(requestId) || !SHA256_PATTERN.test(stageHash)) {
    return { ready: false, requestId, stageHash, transactionId: null };
  }
  const marker = readJson(resolve(markerPath));
  const transactionId = marker && typeof marker.transactionId === "string" ? marker.transactionId : null;
  const ready = marker?.schemaVersion === 1
    && marker.requestId === requestId
    && String(marker.stageHash ?? "").toLowerCase() === stageHash
    && typeof transactionId === "string"
    && transactionId.length > 0;
  return { ready, requestId, stageHash, transactionId };
}

export function getUpdateStatus(requestId?: string, stageHash?: string): JsonRecord {
  const service = getDeployedServiceIdentity();
  const request = requestId && REQUEST_ID_PATTERN.test(requestId) ? normalizeRequest(requestId) : null;
  const command = request ? normalizeCommand(request) : null;
  const result = request ? readJson(request.resultPath) : null;
  const deployment = request && command ? normalizeDeploymentCompletion(request, command) : null;
  const cleanup = request && command ? normalizeCleanupProgress(request, command) : null;
  const requestedHash = stageHash?.toLowerCase() || null;
  const mutationBlocked = getUpdateMutationBlock() !== null;
  return {
    schemaVersion: 2,
    phase: service.ready && service.requestId === requestId && service.stageHash === requestedHash
      ? "SERVICE_READY"
      : (command?.phase ?? "IDLE"),
    service,
    mutationBlocked,
    deploymentCompleted: deployment?.completed === true,
    writeSafe: deployment?.writeSafe === true,
    cleanup,
    terminalStatus: result && typeof result.status === "string" ? result.status : null,
    terminalError: result && typeof result.error === "string" ? result.error : null,
  };
}

export function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
