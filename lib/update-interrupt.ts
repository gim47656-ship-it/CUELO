/**
 * 업데이트·재시작 때 끝나지 않은 세션을 끊고, 새 서버에서 다시 이어 가게 한다.
 *
 * 흐름(파일 계약, 모두 `<externalUpdateRoot>/interrupts/` 아래):
 * - `request.json` {id, reason}: 외부(업데이트 worker의 drain 시간 초과)가 쓴다.
 * - 이 프로세스가 처음 보는 id면 새 턴을 막고(`fenceTurnsForUpdateDrain`) 돌고 있는 세션을 `pending-resume.json`에 합쳐 적은 뒤,
 *   세션마다 턴·bash·task child·job이 모두 멈출 때까지 기다려 `<id>.ack.json`을 쓴다.
 *   감시 전에 턴이 끝난 요청 대상은 남은 작업만 정리해 `settled`로 적는다.
 * - 다른 프로세스가 쓴 `pending-resume.json`은 새 서버가 읽어 세션마다 재개 prompt를 넣는다.
 *
 * 목록을 abort보다 먼저 적는다. abort 뒤 서버가 바로 죽어도 재개 대상은 남는다.
 *
 * 정지는 거절되지 않는다(2026-12-25):
 * - 세션을 끊기 시작했으면 끝까지 멈춘다. 대기 메시지·활성 목표·보관함 질문·named service는 실행이 아니라 넘길 상태이므로
 *   정지를 막지 않는다. 0.10.329~0.10.652는 "잃을 것이 없는 상태"(`isSafelyIdle`)를 요구해, 이런 세션이 하나라도 있으면 모두
 *   끊어 놓고 배포를 실패시켰다.
 * - 대기열과 목표는 wrapper 메모리에만 있어 `drain`에 적고, 재개가 prompt보다 먼저 되돌린다.
 * - 시한까지 멈추지 않는 실행은 `forced`로 알리고 통과시킨다. 서버 교체가 cgroup째 끝낸다. `unsettled`는 정리 도중 업데이트가
 *   먼저 끝났을 때만 채운다.
 *
 * 재개 실패 보존(2026-09-25):
 * - 재개에 성공했거나 이미 돌고 있는 세션만 목록에서 뺀다. 실패한 세션은 최소 원인과 함께 남겨
 *   다음 시도가 다시 시도한다. 예전에는 시도 전에 목록을 지워서 RPC 시작 실패가 곧 재개 포기가 됐다.
 * - 성공은 세션마다 저장하고 저장 결과를 확인한다. 저장이 실패해도 이 프로세스는 그 성공을 기억해
 *   (`resumedHere`) 다음 시도에서 같은 세션에 prompt를 다시 보내지 않는다. 이미 돌고 있는 세션도
 *   다시 보내지 않는다.
 * - prompt 전송과 파일 저장 사이에 프로세스가 죽는 구간은 exactly-once를 보장하지 않는다. 재개를
 *   잃지 않는 쪽을 택했고, 그 경우 중복은 `isRunning()`과 이 프로세스의 완료 기억이 막는다.
 * - 저장 직전에 파일을 다시 읽는다. 그 사이 새 interrupt request가 목록을 갈아치웠으면(다른 writer)
 *   옛 snapshot으로 덮어쓰지 않는다. 남의 새 요청을 지우는 선삭제도 하지 않는다 — `<id>.ack.json`
 *   존재와 그 id의 `handled` 기억이 중복 처리를 이미 막는다.
 * - 실패 원인은 한 줄짜리 짧은 message만 남긴다(stack·원문 본문은 남기지 않는다).
 *
 * 도구 제한 보존(2026-11-17):
 * - 제한 세션(`restrictTools`)의 허용 도구는 wrapper 메모리에만 있다. drain이 세션 목록과 함께 `restrictTools`로 적고,
 *   새 서버의 콜드 재개가 같은 제한으로 `startRpcSession`을 부른다. 기록 없이 띄우면 제한 없는 도구 묶음이 열린다.
 * - 서버가 갑자기 죽은 뒤의 복구(`recoverAbruptStop`)도 같다: 영수증(`runtime-activity`)의 `recovery.restrictTools`에
 *   실행 중인 제한 세션의 허용 도구를 적어 두고, 복구가 그 값을 대기열의 같은 필드로 옮긴다.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isUserAuthoredQueuedMessage } from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import { getDialogRpcSessionIds, getDrainableRpcSessionIds, getRpcSession, startRpcSession } from "./rpc-manager";
import { isEmptyDrainState, parseDrainState, undeliveredQueue, type DrainState } from "./rpc/drain";
import { buildSessionContext, getSessionEntries, resolveSessionPath } from "./session-reader";
import { isRunInterrupted } from "./run-interruption";
import { fenceTurnsForUpdateDrain, getFailedUpdateForInterrupt, getUpdateTurnAdmissionBlock, isUpdateInterruptClosed, markPriorGenerationConsumed, markRuntimeActivityServer, readPriorGenerationActivity, type PriorGenerationActivity, type ProcessIdentity } from "./update-maintenance";
import { ABRUPT_RESUME_MESSAGE, INTERRUPT_RESUME_MESSAGE, UPDATE_FAILED_RESUME_MESSAGE } from "./harness-notices";
import { notifyUpdateFailureToInitiator, SERVER_FAILURE_CLIENT_ID, wakeInitiatorWithoutReturningTab } from "./update-wake";
import { restoreReleasedChildren } from "./subagent-revive";

const POLL_MS = 1000;
// 초기 재개 지연이자 재시도 최소 간격이다. 재시도 간격을 새로 만들지 않으려고 같은 값을 쓴다.
const RESUME_DELAY_MS = 3000;
// 서버 대체 Wake를 미루는 시간. 보이는 탭은 새 서버를 보자마자 새로고침해 복귀하므로 이 안에 먼저 깨운다.
const SERVER_WAKE_GRACE_MS = 30_000;
// 이 시간 안에 배포 완료가 기록되지 않으면 서버 대체 Wake를 포기한다. 탭 복귀 경로는 그대로 남는다.
const SERVER_WAKE_GIVE_UP_MS = 10 * 60_000;
const ID_PATTERN = /^[A-Za-z0-9_.-]{1,80}$/;
const SESSION_ID_PATTERN = /^[0-9a-f-]{36}$/;
const MAX_ERROR_CHARS = 200;
// 요청에 `ackWaitMs`가 없는 옛 갱신 실행은 ack를 10초만 기다린다.
const DEFAULT_ACK_WAIT_MS = 10_000;
// 세션 정지를 ack 시한보다 이만큼 먼저 끝내, 기록을 쓰고 갱신 실행이 읽을 시간을 남긴다.
const ACK_MARGIN_MS = 2000;
// 요청을 늦게 봤어도 정지에 주는 최소 시간.
const MIN_STOP_MS = 1000;
const MIN_ACK_MARGIN_MS = 500;

interface PendingFailure {
  sessionId: string;
  error: string;
  atUtc: string;
}

interface PendingResume {
  schemaVersion: 1;
  writerPid: number;
  /** 이 목록을 만든 interrupt request id(선택, 새 필드). 완료 기억을 request 세대별로 가른다. */
  requestId?: string;
  sessionIds: string[];
  updatedAtUtc: string;
  /** 재개에 실패한 세션과 최소 원인(선택, 새 필드). 없는 파일도 그대로 읽는다. */
  failures?: PendingFailure[];
  /** 갑작스러운 종료로 복구 대기열에 든 세션(선택, 새 필드). 재개 prompt 문구와 재확인 대상을 가른다. */
  abruptSessionIds?: string[];
  /**
   * drain 때 도구 제한(`restrictTools`)을 쥐고 있던 세션의 허용 도구(선택, 새 필드). 제한은 wrapper 메모리에만 있어서,
   * 새 서버가 재개로 콜드 기동할 때 이 기록이 없으면 제한 없이 다시 떠 `bash`·`write` 같은 도구가 열린다.
   */
  restrictTools?: Record<string, string[]>;
  /** 세션별 대기열과 목표(선택, 새 필드). 메모리에만 있던 것이라 재개가 prompt보다 먼저 되돌린다. */
  drain?: Record<string, DrainState>;
}

function interruptsRoot(): string {
  const configured = process.env.CUELO_EXTERNAL_UPDATE_ROOT?.trim();
  return join(resolve(configured || join(homedir(), ".omp", "external-update")), "interrupts");
}

function pendingPath(): string {
  return join(interruptsRoot(), "pending-resume.json");
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(path: string, value: unknown, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", ...(mode === undefined ? {} : { mode }) });
    renameSync(temporary, path);
  } catch (error) {
    // 재시도가 반복되는 경로라 실패한 임시 파일을 남기지 않는다. 원래 오류는 그대로 올린다.
    try {
      rmSync(temporary, { force: true });
    } catch {
      // 정리 실패가 원래 오류를 가리면 안 된다.
    }
    throw error;
  }
}

/** 대기열에 든 사용자 메시지 원문을 담으므로 본인만 읽게 한다. */
function writePending(value: PendingResume): void {
  writeJsonAtomic(pendingPath(), value, 0o600);
}

function minimalError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/\s+/g, " ").trim().slice(0, MAX_ERROR_CHARS);
}

function readPending(): PendingResume | null {
  const raw = readJson(pendingPath());
  if (!raw || raw.schemaVersion !== 1 || !Array.isArray(raw.sessionIds)) return null;
  const sessionIds = raw.sessionIds.filter((id): id is string => typeof id === "string" && SESSION_ID_PATTERN.test(id));
  const failures: PendingFailure[] = [];
  if (Array.isArray(raw.failures)) {
    for (const entry of raw.failures) {
      if (!entry || typeof entry !== "object") continue;
      const value = entry as Record<string, unknown>;
      const sessionId = typeof value.sessionId === "string" ? value.sessionId : "";
      if (!SESSION_ID_PATTERN.test(sessionId)) continue;
      failures.push({ sessionId, error: String(value.error ?? ""), atUtc: String(value.atUtc ?? "") });
    }
  }
  const requestId = typeof raw.requestId === "string" && ID_PATTERN.test(raw.requestId) ? raw.requestId : undefined;
  const abruptSessionIds = Array.isArray(raw.abruptSessionIds)
    ? raw.abruptSessionIds.filter((id): id is string => typeof id === "string" && SESSION_ID_PATTERN.test(id) && sessionIds.includes(id))
    : [];
  const restrictTools: Record<string, string[]> = {};
  if (raw.restrictTools && typeof raw.restrictTools === "object" && !Array.isArray(raw.restrictTools)) {
    for (const [sessionId, names] of Object.entries(raw.restrictTools)) {
      if (sessionIds.includes(sessionId) && Array.isArray(names) && names.every((name) => typeof name === "string")) restrictTools[sessionId] = names;
    }
  }
  const drain: Record<string, DrainState> = {};
  if (raw.drain && typeof raw.drain === "object" && !Array.isArray(raw.drain)) {
    for (const [sessionId, value] of Object.entries(raw.drain)) {
      const state = sessionIds.includes(sessionId) ? parseDrainState(value) : null;
      if (state) drain[sessionId] = state;
    }
  }
  return {
    schemaVersion: 1,
    writerPid: Number(raw.writerPid),
    ...(requestId ? { requestId } : {}),
    sessionIds,
    updatedAtUtc: String(raw.updatedAtUtc ?? ""),
    ...(failures.length > 0 ? { failures } : {}),
    ...(abruptSessionIds.length > 0 ? { abruptSessionIds } : {}),
    ...(Object.keys(restrictTools).length > 0 ? { restrictTools } : {}),
    ...(Object.keys(drain).length > 0 ? { drain } : {}),
  };
}

/** 남는 세션의 기록만 돌려준다. 하나도 없으면 undefined라 파일에 필드를 쓰지 않는다. */
function keptFor<T>(records: Record<string, T> | undefined, sessionIds: readonly string[]): Record<string, T> | undefined {
  const kept = Object.entries(records ?? {}).filter(([sessionId]) => sessionIds.includes(sessionId));
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

type LiveSession = NonNullable<ReturnType<typeof getRpcSession>>;

/** 적어 둔 대기열을 이미 메모리에 가진 wrapper. 재시도나 실패한 업데이트의 재개가 같은 메시지를 두 번 넣지 않게 한다. */
const holdsDrainQueue = new WeakSet<LiveSession>();

function restoreQueueOnce(session: LiveSession, state: DrainState | undefined): void {
  if (state && !holdsDrainQueue.has(session)) session.restoreDrainQueue(state);
  holdsDrainQueue.add(session);
}

function aliveSession(sessionId: string): LiveSession | undefined {
  const session = getRpcSession(sessionId);
  return session?.isAlive() ? session : undefined;
}

/**
 * 요청을 처리했으면 true. 같은 id는 프로세스당 한 번만 처리한다.
 * `inFlight`는 지금 처리 중인 id다. ack 저장 전 실패하면 다음 tick에 다시 시도하고, 이미 결과가 난
 * 업데이트는 다시 시도하지 않는다.
 */
export async function handleInterruptRequest(handled: Set<string>, inFlight: Set<string>): Promise<boolean> {
  const root = interruptsRoot();
  const request = readJson(join(root, "request.json"));
  const id = typeof request?.id === "string" ? request.id : "";
  if (!ID_PATTERN.test(id) || handled.has(id) || inFlight.has(id) || existsSync(join(root, `${id}.ack.json`))) return false;
  inFlight.add(id);
  try {
    // 이 프로세스가 뜨기 전에 쓴 요청은 옛 서버 몫이다. 새 서버가 받으면 막 재개한 세션을 끊는다.
    const requestedAt = Date.parse(String(request?.atUtc ?? ""));
    const processStartedAt = Date.now() - process.uptime() * 1000;
    if (!Number.isFinite(requestedAt) || requestedAt < processStartedAt) return false;
    const excluded = new Set(Array.isArray(request?.excludeSessionIds) ? request.excludeSessionIds.map((value) => String(value).toLowerCase()) : []);
    const running = getDrainableRpcSessionIds().filter((sessionId) => SESSION_ID_PATTERN.test(sessionId) && !excluded.has(sessionId));
    const runningSet = new Set(running);
    // 실행 중은 아니지만 정리할 것이 있는 세션: 요청을 쓴 뒤 턴이 끝난 대상과, 턴 없이 대화상자만 떠 있는 세션.
    const recorded: unknown[] = request?.reason === "update-drain-timeout" && Array.isArray(request.targetSessionIds) ? request.targetSessionIds : [];
    const finishedTargets = [...new Set([...recorded, ...getDialogRpcSessionIds()].filter((sessionId): sessionId is string =>
      typeof sessionId === "string" && SESSION_ID_PATTERN.test(sessionId) && !excluded.has(sessionId) && !runningSet.has(sessionId)))];
    // 빈 `unsettled`는 정리됐다는 뜻이다. 멈출 세션이 없었어도 이미 끝난 업데이트에는 그렇게 읽히지 않게 요청 id를 적는다.
    const targets = [...running, ...finishedTargets].sort();
    const unsettledTargets = targets.length > 0 ? targets : [id];
    // 새 작업을 받아들인 뒤라면 그 수락에 쓰인 결과 영수증이 실행 목록을 읽은 이 시점에도 있다. 아무것도 멈추지 않았다고 적는다.
    if (isUpdateInterruptClosed(id)) {
      writeJsonAtomic(join(root, `${id}.ack.json`), {
        schemaVersion: 1, id, processId: process.pid, aborted: [], failed: [],
        unsettled: unsettledTargets, atUtc: new Date().toISOString(),
      });
      handled.add(id);
      // 요청을 쓴 뒤 이 서버가 읽기 전에 막힌 턴은 재개 목록에 없다. 업데이트가 끝났으니 여기서 깨운다.
      for (const sessionId of running) {
        const session = aliveSession(sessionId);
        if (session?.awaitsRefusedTurn) {
          void session.sendInternalPrompt(UPDATE_FAILED_RESUME_MESSAGE)
            .catch((error) => console.error(`[update-interrupt] could not wake ${sessionId}: ${minimalError(error)}`));
        }
      }
      return false;
    }
    // 실행 목록을 읽은 같은 동기 구간에서 막는다. 이 뒤로는 목록에 없는 세션이 턴을 열 수 없다.
    fenceTurnsForUpdateDrain(id, excluded);
    const previous = readPending();
    const carriedStates: Record<string, DrainState> = { ...previous?.drain };
    for (const sessionId of [...running, ...finishedTargets]) {
      const session = aliveSession(sessionId);
      if (!session) continue;
      // 앞 재개가 아직 되돌리지 못한 대기열은 지금 되돌려, 한 번에 읽은 것이 그 세션의 전부가 되게 한다.
      const earlier = carriedStates[sessionId];
      restoreQueueOnce(session, earlier);
      carriedStates[sessionId] = { ...session.drainState(), ...(earlier?.goal ? { goal: true } : {}) };
    }
    // 이 서버가 아직 쥐고 있는 제한은 지금만 읽을 수 있다. 새 서버의 콜드 재개가 같은 제한으로 띄우도록 목록과 함께 적는다.
    // 떠 있는 세션은 지금 wrapper가 정본이다: 제한이 없으면 앞 요청이 적은 옛 기록을 지우고, 떠 있지 않은 세션의 기록은 둔다.
    const restricted: Record<string, string[]> = { ...previous?.restrictTools };
    for (const sessionId of [...running, ...finishedTargets]) {
      const session = getRpcSession(sessionId);
      if (!session) continue;
      if (session.restrictTools === undefined) delete restricted[sessionId];
      else restricted[sessionId] = [...session.restrictTools];
    }
    const save = (): void => {
      // 요청과 감시 사이에 턴이 끝난 세션도 대기 메시지나 목표가 남았으면 새 서버가 이어 가야 한다. 멈추는 동안 늦게 배달된
      // 메시지도 놓치지 않게 저장할 때마다 고른다.
      const states = Object.fromEntries(Object.entries(carriedStates).filter(([, state]) => !isEmptyDrainState(state)));
      const sessionIds = [...new Set([...(previous?.sessionIds ?? []), ...running, ...finishedTargets.filter((sessionId) => states[sessionId])])].sort();
      const failures = (previous?.failures ?? []).filter((failure) => sessionIds.includes(failure.sessionId));
      // 이 drain이 다시 끊은 턴은 기록이 aborted로 끝날 수 있다. 이전 급사 판정을 적용하면 사용자 중지로 오인한다.
      const abruptSessionIds = (previous?.abruptSessionIds ?? []).filter((sessionId) => !runningSet.has(sessionId) && sessionIds.includes(sessionId));
      const restrictTools = keptFor(restricted, sessionIds);
      const drain = keptFor(states, sessionIds);
      writePending({
        schemaVersion: 1,
        writerPid: process.pid,
        requestId: id,
        sessionIds,
        updatedAtUtc: new Date().toISOString(),
        ...(failures.length > 0 ? { failures } : {}),
        ...(abruptSessionIds.length > 0 ? { abruptSessionIds } : {}),
        ...(restrictTools ? { restrictTools } : {}),
        ...(drain ? { drain } : {}),
      });
    };
    save();

    const ackWaitMs = typeof request?.ackWaitMs === "number" && request.ackWaitMs > 0 ? request.ackWaitMs : DEFAULT_ACK_WAIT_MS;
    // 요청을 늦게 봤으면 최소 시간을 주되, 갱신 실행이 포기하기 전에 ack를 쓸 틈은 남긴다.
    const deadline = Math.min(requestedAt + ackWaitMs - MIN_ACK_MARGIN_MS, Math.max(Date.now() + MIN_STOP_MS, requestedAt + ackWaitMs - ACK_MARGIN_MS));
    const isClosed = () => isUpdateInterruptClosed(id);
    const failed: Array<{ sessionId: string; error: string }> = [];
    const forced: string[] = [];
    // 한 세션이 멈추지 않아도 나머지와 ack는 시한 안에 끝난다(2026-11-15 집 PC: 돌아오지 않는 abort 하나가 이후 배포를 모두 막았다).
    await Promise.all([...running, ...finishedTargets].map(async (sessionId) => {
      try {
        // 그 사이 닫힌 세션은 멈출 것이 없다. 다시 띄우는 것도 위 차단이 막는다.
        const outcome = await aliveSession(sessionId)?.stopForDrain(deadline, isClosed);
        if (outcome?.error) failed.push({ sessionId, error: minimalError(outcome.error) });
        if (!outcome?.held.length) return;
        forced.push(sessionId);
        failed.push({ sessionId, error: `still running at the deadline: ${outcome.held.join(", ")}` });
      } catch (error) {
        forced.push(sessionId);
        failed.push({ sessionId, error: minimalError(error) });
      }
    }));
    const closed = isClosed();
    if (!closed) {
      // 멈추는 동안 코어가 되돌린 메시지와 이미 기록에 남은 메시지를 반영한다. 목표는 abort가 일시 정지했으므로 끊기 전 값을 쓴다.
      for (const sessionId of [...running, ...finishedTargets]) {
        const session = aliveSession(sessionId);
        if (session) carriedStates[sessionId] = { ...session.drainState(), ...(carriedStates[sessionId]?.goal ? { goal: true } : {}) };
      }
      save();
    }
    writeJsonAtomic(join(root, `${id}.ack.json`), {
      schemaVersion: 1,
      id,
      processId: process.pid,
      aborted: [...running].sort(),
      ...(finishedTargets.length > 0 ? { settled: [...finishedTargets].sort() } : {}),
      ...(forced.length > 0 ? { forced: forced.sort() } : {}),
      failed,
      // 정리 도중 업데이트가 끝나 쓰기가 풀렸으면 더 멈추지 않았으므로 정리됐다고 하지 않는다.
      unsettled: closed ? unsettledTargets : [],
      atUtc: new Date().toISOString(),
    });
    // 여기까지 왔을 때만 완료로 표시한다. 앞에서 표시하면 pending 쓰기 실패가 재처리를 막는다.
    handled.add(id);
    return true;
  } finally {
    inFlight.delete(id);
  }
}

/** 이 프로세스가 재개를 끝낸(=다시 보내면 안 되는) 세션. 저장 실패나 중복 호출을 견디게 한다. */
let resumedHere = new Set<string>();
/** `resumedHere`가 어느 request 세대의 것인지. 새 세대가 오면 다시 시도해야 하므로 비운다. */
let resumedGeneration = "";

let resumeInFlight: Promise<string[]> | null = null;

/** 서버 대체 Wake가 중단 재개를 맡았거나 끝낸 세션을 다시 깨우지 않게 한다. */
function continuedByInterruptResume(sessionId: string): boolean {
  return resumedHere.has(sessionId) || readPending()?.sessionIds.includes(sessionId) === true;
}

// 복귀 화면은 응답 직후 한 번만 실행 여부를 확인한다. 같은 업데이트를 기다리는 탭은 감시자의
// 이번 재개 시도까지만 기다린다. 탭이 재개를 앞당기거나 실패 후 재시도까지 붙잡지는 않는다.
const returningTabs = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();

function observeInterruptResume(sessionId: string, requestId: string): Promise<void> | undefined {
  const generation = `update-${requestId}`;
  if (resumedGeneration === generation && resumedHere.has(sessionId)) return Promise.resolve();
  const pending = readPending();
  if (pending?.requestId !== generation || !pending.sessionIds.includes(sessionId)) return;
  const existing = returningTabs.get(sessionId);
  if (existing) return existing.promise;
  const waiting = Promise.withResolvers<void>();
  returningTabs.set(sessionId, waiting);
  return waiting.promise;
}

/**
 * 이전 프로세스가 남긴 재개 목록을 이어 간다. 이 프로세스가 쓴 목록은 보통 교체 뒤 새 서버 몫이라 건드리지 않는다.
 * 단, 그 목록을 쓴 업데이트가 교체 없이 실패로 끝났으면 이 서버가 그대로 살아 있으므로 직접 잇는다.
 */
export async function resumeInterruptedSessions(): Promise<string[]> {
  // 동시 호출은 같은 시도를 공유한다. 두 번 시작하면 같은 세션에 재개 prompt가 두 번 들어간다.
  if (resumeInFlight) return resumeInFlight;
  const pass = runResumePass().finally(() => {
    resumeInFlight = null;
    // 새 drain이 막거나 목록이 교체되어 이번에 시도하지 않은 세션도 탭을 붙잡지 않는다.
    for (const waiting of returningTabs.values()) waiting.resolve();
    returningTabs.clear();
  });
  resumeInFlight = pass;
  return pass;
}

/**
 * 재개 성공·이미 실행 중인 세션을 목록에서 뺀다. 저장 직전에 최신 파일을 다시 읽어, 그 사이 새
 * interrupt request가 목록을 갈아치웠으면 손대지 않는다. 실패는 원인과 함께 남긴다.
 */
function commitResumeProgress(snapshot: PendingResume, failures: Map<string, PendingFailure>): void {
  const current = readPending();
  // writer와 request 세대가 모두 같을 때만 갱신한다. 같은 writerPid가 새 request로 목록을
  // 갈아치운 경우에도 옛 완료 기억으로 새 재개 의무를 지우면 안 된다.
  if (!current || current.writerPid !== snapshot.writerPid || current.requestId !== snapshot.requestId) return;
  const remaining = current.sessionIds.filter((sessionId) => !resumedHere.has(sessionId));
  if (remaining.length === 0) {
    rmSync(pendingPath(), { force: true });
    return;
  }
  // 남은 세션의 기존 원인은 유지하고, 이번 시도가 만든 결과만 덮어쓴다. 다른 세션의 원인을
  // 이번 pass가 못 본 이유로 지우지 않는다.
  const kept = new Map<string, PendingFailure>();
  for (const failure of current.failures ?? []) {
    if (remaining.includes(failure.sessionId)) kept.set(failure.sessionId, failure);
  }
  for (const [sessionId, failure] of failures) {
    if (remaining.includes(sessionId)) kept.set(sessionId, failure);
  }
  const next: PendingResume = {
    schemaVersion: 1,
    // 처음 목록을 쓴 프로세스를 보존한다. 현재 pid로 바꾸면 `writerPid === process.pid` 규칙 때문에
    // 같은 프로세스의 다음 시도가 이 목록을 건너뛰어 재시도가 사라진다.
    writerPid: current.writerPid,
    ...(current.requestId ? { requestId: current.requestId } : {}),
    sessionIds: remaining,
    updatedAtUtc: new Date().toISOString(),
  };
  if (kept.size > 0) next.failures = [...kept.values()];
  const abrupt = (current.abruptSessionIds ?? []).filter((sessionId) => remaining.includes(sessionId));
  if (abrupt.length > 0) next.abruptSessionIds = abrupt;
  const restrictTools = keptFor(current.restrictTools, remaining);
  if (restrictTools) next.restrictTools = restrictTools;
  const drain = keptFor(current.drain, remaining);
  if (drain) next.drain = drain;
  writePending(next);
}

async function runResumePass(): Promise<string[]> {
  const snapshot = readPending();
  if (!snapshot) return [];
  // 2026-10-25: drain 시간 초과로 배포가 실패하자, abort된 세션의 목록을 쓴 서버가 살아남아 아무도 그 세션을 깨우지 않았다.
  const failedUpdate = snapshot.writerPid === process.pid ? getFailedUpdateForInterrupt(snapshot.requestId) : null;
  if (snapshot.writerPid === process.pid && !failedUpdate) return [];
  // The ack is the fixed point at which the old server stopped its turns.
  // pending.updatedAtUtc moves on every partial save and failed retry.
  const ack = snapshot.requestId && readJson(join(interruptsRoot(), `${snapshot.requestId}.ack.json`));
  const stoppedAt = ack && ack.id === snapshot.requestId ? Date.parse(String(ack.atUtc)) : NaN;
  const generation = snapshot.requestId ?? `pid:${snapshot.writerPid}`;
  if (generation !== resumedGeneration) {
    resumedGeneration = generation;
    resumedHere = new Set();
  }
  const resumed: string[] = [];
  const failures = new Map<string, PendingFailure>();
  const commit = (): void => {
    try {
      commitResumeProgress(snapshot, failures);
    } catch (error) {
      // 저장 실패로 이번 시도를 끝내지 않는다. 성공한 세션은 resumedHere에 남아 다음 시도가
      // 다시 보내지 않고 제거만 재시도한다.
      console.error("[update-interrupt] pending save failed:", error);
    }
  };
  for (const sessionId of snapshot.sessionIds) {
    if (resumedHere.has(sessionId)) continue;
    // 새 업데이트가 세션을 멈추는 중이면 이 목록은 그 요청이 합쳐 갔다. 여기서 더 깨우지 않는다.
    if (getUpdateTurnAdmissionBlock(sessionId)) break;
    try {
      if (failedUpdate) {
        // 서버가 그대로라 drain이 내린 task child를 core가 다시 찾지 못한다. 세션을 깨우기 전에 올려 둬야
        // 통지가 시키는 `write agent://<id>`가 닿는다. 복원 실패가 재개를 막지는 않는다.
        try {
          const filePath = await resolveSessionPath(sessionId);
          if (filePath) await restoreReleasedChildren(filePath);
        } catch (error) {
          console.error(`[update-interrupt] child restore failed ${sessionId}:`, error);
        }
      }
      const initiator = failedUpdate !== null && sessionId === failedUpdate.initiatorSessionId;
      const state = snapshot.drain?.[sessionId];
      // 주도 세션은 아래 실패 통지가 필요할 때 스스로 띄운다. 되돌릴 상태가 있을 때만 여기서 먼저 띄운다.
      const session = aliveSession(sessionId) ?? (initiator && !state ? undefined : await (async () => {
        const filePath = await resolveSessionPath(sessionId);
        if (!filePath) throw new Error(`session record not found: ${sessionId}`);
        // 제한 세션은 drain 때 적어 둔 허용 도구로 다시 띄운다. 옵션 없이 띄우면 wrapper가 제한 없는 도구 묶음으로 열린다.
        const restrictTools = snapshot.restrictTools?.[sessionId];
        return (await startRpcSession(sessionId, filePath, undefined, restrictTools === undefined ? undefined : { restrictTools: [...restrictTools] })).session;
      })());
      if (session) {
        // 시한까지 돌아오지 않은 abort가 아직 도는 중이다. 지금 깨우면 그 abort가 끊으므로 다음 시도로 미룬다.
        if (session.drainAbortPending) throw new Error("the update's abort has not finished yet");
        const messages = session.inner.messages;
        const newerInput = Number.isFinite(stoppedAt) && messages.some((message) =>
          message.timestamp > stoppedAt && isUserAuthoredQueuedMessage(message));
        restoreQueueOnce(session, newerInput && state ? undeliveredQueue(state, messages) : state);
        // A manual turn or a previous recovery already took over. Never resurrect
        // its old goal or send a prompt after the user stopped or finished it.
        // A second crash with a genuinely unfinished turn still needs recovery.
        if (newerInput && (session.isRunning() || !isRunInterrupted(messages))) {
          resumedHere.add(sessionId);
          commit();
          continue;
        }
        if (state?.goal && !newerInput) {
          await session.resumeDrainedGoal();
          // 계획 검토 중처럼 /goal resume이 예외 없이 거절되기도 한다. 끝나거나 지운 목표와 달리 일시 정지된 목표는 다시 시도한다.
          if (session.inner.getGoalModeState?.()?.goal.status === "paused") throw new Error("drained goal is still paused after resume");
        }
      }
      if (failedUpdate && initiator) {
        // 주도 세션은 실패 통지가 재개를 겸한다. 대기 화면 탭과 같은 claim을 써서 한 번만 보낸다.
        // 탭이 먼저 알렸거나(already-claimed) 세션이 이미 돌고 있으면(user-already-active) 이어진 것으로 본다.
        const notice = await notifyUpdateFailureToInitiator({
          requestId: failedUpdate.requestId,
          stageHash: failedUpdate.stageHash,
          clientId: SERVER_FAILURE_CLIENT_ID,
          sessionId,
        }, "interrupt-resume");
        if (notice.notice) resumed.push(sessionId);
        // 그 밖의 건너뜀(결과를 다시 읽지 못함 등)은 이어진 것이 아니다. 실패로 남겨 다음 시도가 다시 본다.
        else if (notice.reason !== "already-claimed" && notice.reason !== "user-already-active") throw new Error(`failure notice skipped: ${notice.reason}`);
        resumedHere.add(sessionId);
        commit();
        continue;
      }
      if (!session) continue;
      if (session.isRunning()) {
        // 사용자가 직접 이어 갔거나 앞선 prompt가 처리 중이다. 다시 보내지 않고 목록에서만 뺀다.
        resumedHere.add(sessionId);
        commit();
        continue;
      }
      const abrupt = snapshot.abruptSessionIds?.includes(sessionId) === true;
      // 갑작스러운 종료 복구는 prompt 직전에 한 번 더 본다. 그 사이 사용자가 직접 이어 갔고 이미 끝났으면
      // 같은 작업에 재개 prompt를 또 넣지 않는다(기록이 더는 중단 상태가 아니다).
      if (abrupt && !isRunInterrupted(session.inner.messages)) {
        resumedHere.add(sessionId);
        commit();
        continue;
      }
      await session.sendInternalPrompt(abrupt ? ABRUPT_RESUME_MESSAGE : failedUpdate ? UPDATE_FAILED_RESUME_MESSAGE : INTERRUPT_RESUME_MESSAGE);
      resumed.push(sessionId);
      resumedHere.add(sessionId);
      // 성공마다 저장하고 결과를 확인한다. 실패하면 resumedHere가 중복 전송을 막는다.
      commit();
    } catch (error) {
      failures.set(sessionId, { sessionId, error: minimalError(error), atUtc: new Date().toISOString() });
      console.error(`[update-interrupt] resume failed ${sessionId}:`, error);
    } finally {
      returningTabs.get(sessionId)?.resolve();
      returningTabs.delete(sessionId);
    }
  }
  // 성공이 하나도 없어도 실패 원인을 남긴다.
  commit();
  return resumed;
}

/** 프로세스당 한 번 감시를 켠다. heartbeat 라우트가 첫 요청에서 부른다. */
export function ensureInterruptWatcher(): void {
  if (globalThis.__ompwebInterruptWatcher) return;
  // instrumentation과 탭 라우트가 서로 다른 모듈 사본이어도, 감시 중인 사본의 완료 기억을 함께 본다.
  globalThis.__ompwebInterruptWatcher = observeInterruptResume;
  const handled = new Set<string>();
  const inFlight = new Set<string>();
  let resuming = false;
  // 시작 시각을 재개 시도 시각으로 둔다. 초기 지연 동안 tick이 앞질러 시도하지 않게 한다.
  let lastResumeAt = Date.now();
  const watcherStartedAt = lastResumeAt;
  const serverStartedAtMs = Date.now() - process.uptime() * 1000;
  let serverWakeDone = false;
  let serverWakeInFlight = false;
  const attemptResume = async () => {
    lastResumeAt = Date.now();
    await resumeInterruptedSessions();
  };
  // 탭이 하나도 복귀하지 않은 배포의 주도 세션 Wake. 한 번 판정하면(깨움·건너뜀·실패) 다시 보지 않는다.
  // 세션 재기동을 기다리므로 아래 tick의 busy 밖에서 따로 돈다. 여기서 멈춰도 interrupt 요청 처리(drain ack)는 막히지 않는다.
  const attemptServerWake = async () => {
    const elapsed = Date.now() - watcherStartedAt;
    if (serverWakeDone || serverWakeInFlight || elapsed < SERVER_WAKE_GRACE_MS) return;
    if (elapsed > SERVER_WAKE_GIVE_UP_MS) {
      serverWakeDone = true;
      return;
    }
    serverWakeInFlight = true;
    try {
      serverWakeDone = await wakeInitiatorWithoutReturningTab({ serverStartedAtMs, continuedByInterruptResume });
    } catch (error) {
      // 발화 실패는 claim 반납과 `.failed.json`이 남긴다. 매초 되살리지 않고 탭 복귀 경로에 맡긴다.
      serverWakeDone = true;
      console.error("[update-interrupt] server wake failed:", error);
    } finally {
      serverWakeInFlight = false;
    }
  };
  // 요청 처리는 재개를 기다리지 않는다. 세션을 하나씩 띄우는 재개가 길어지면 ack 시한을 넘긴다. 목록이 겹치면
  // `commitResumeProgress`가 요청 세대를 보고 옛 snapshot을 저장하지 않는다. 같은 요청의 중복 처리는 `inFlight`가 막는다.
  const tick = async () => {
    void handleInterruptRequest(handled, inFlight).catch((error) => console.error("[update-interrupt] request failed:", error));
    // 재시도 대상은 실패한 세션 재개뿐이다. 요청 재처리는 위 1초 tick이 담당한다.
    if (resuming || Date.now() - lastResumeAt < RESUME_DELAY_MS) return;
    resuming = true;
    try {
      await attemptResume();
    } catch (error) {
      console.error("[update-interrupt] resume failed:", error);
    } finally {
      resuming = false;
    }
  };
  setInterval(() => {
    void tick();
    void attemptServerWake();
  }, POLL_MS).unref?.();
  setTimeout(() => void tick(), RESUME_DELAY_MS).unref?.();
}

/**
 * 이 서버가 실제로 듣는 포트로 만든 같은 서버 묶음 식별자. Next가 `PORT`를 채운다. 알 수 없으면 복구 대상으로 표시하지 않는다.
 * 호스트 이름은 쓰지 않는다: dev 서버는 `CUELO_HOSTNAME`이 `0.0.0.0`으로 보이는 등 값이 일정하지 않아 같은 서버의
 * 세대끼리 값이 달라질 수 있다. 묶음 키일 뿐 이전 세대가 끝났다는 증거가 아니다 — 그것은 PID+시작 identity로 확인한다.
 */
export function effectiveServerOrigin(): string | null {
  const port = Number(process.env.PORT);
  if (!Number.isInteger(port) || port <= 0) return null;
  return `port:${port}`;
}

/** UI의 "지난 실행이 중단됐어요"와 같은 근거(저장된 기록이 실행 도중에 끊겼는가)로 본다. */
async function sessionWasCutOff(sessionId: string): Promise<boolean> {
  const filePath = await resolveSessionPath(sessionId);
  if (!filePath) return false;
  return isRunInterrupted(buildSessionContext(await getSessionEntries(filePath)).messages);
}

/** 기존 pending-resume.json에 합친다. 정상 배포가 남긴 대기열·실패 원인·세대는 그대로 보존한다. */
function queueAbruptResume(sessionIds: string[], prior: PriorGenerationActivity): void {
  const previous = readPending();
  const known = new Set(previous?.sessionIds ?? []);
  const merged = [...new Set([...known, ...sessionIds])].sort();
  const abrupt = [...new Set([...(previous?.abruptSessionIds ?? []), ...sessionIds.filter((sessionId) => !known.has(sessionId))])].sort();
  const failures = (previous?.failures ?? []).filter((failure) => merged.includes(failure.sessionId));
  // 영수증은 급사 직전 wrapper가 쓴 값이라 방금 올린 세션에는 대기열의 옛 기록보다 정본이다. 영수증에 없으면 제한 없이 돌던 세션이다.
  const restricted: Record<string, string[]> = { ...previous?.restrictTools };
  for (const sessionId of sessionIds) {
    const tools = prior.restrictTools?.[sessionId];
    if (tools === undefined) delete restricted[sessionId];
    else restricted[sessionId] = tools;
  }
  const restrictTools = keptFor(restricted, merged);
  writePending({
    schemaVersion: 1,
    // `runResumePass`는 이 프로세스가 쓴 목록을 건너뛴다. 옛 세대 pid가 우연히 같아도 건너뛰지 않게 한다.
    writerPid: previous?.writerPid ?? (prior.processId === process.pid ? 0 : prior.processId),
    requestId: previous?.requestId ?? `abrupt-${prior.startedAtMs}`,
    sessionIds: merged,
    updatedAtUtc: new Date().toISOString(),
    ...(failures.length > 0 ? { failures } : {}),
    ...(restrictTools ? { restrictTools } : {}),
    ...(previous?.drain ? { drain: previous.drain } : {}),
    abruptSessionIds: abrupt,
  });
}

/**
 * 서버 시작 때 한 번(instrumentation). 같은 origin의 직전 서버 세대가 영수증에 running으로 남기고 정상 종료
 * 절차 없이 사라졌다면, 그때 돌던 부모 세션 중 저장 기록이 실제로 끊긴 것만 기존 복구 대기열에 올린다.
 * 대기열은 `runResumePass`가 상태 확인 prompt로 이어 간다. 사용자 취소·완료·실패 종료·사용자 답 대기 세션은 뺀다.
 * 대기열 쓰기가 성공한 뒤에만 이전 세대 영수증을 소비 표시한다. 전송 직후 서버가 또 죽는 구간은
 * exactly-once가 아니다(재개 prompt가 한 번 더 갈 수 있다).
 */
export async function recoverAbruptStop(
  deps: { origin?: string | null; isInterrupted?: (sessionId: string) => Promise<boolean>; probe?: (pid: number) => ProcessIdentity } = {},
): Promise<{ queued: string[]; skipped: string[] }> {
  const origin = deps.origin === undefined ? effectiveServerOrigin() : deps.origin;
  if (!origin) return { queued: [], skipped: [] };
  const own = markRuntimeActivityServer(origin);
  const prior = readPriorGenerationActivity(origin, own.startedAtMs, deps.probe);
  if (!prior) return { queued: [], skipped: [] };
  const check = deps.isInterrupted ?? sessionWasCutOff;
  const queued: string[] = [];
  const skipped: string[] = [];
  for (const sessionId of prior.runningSessionIds) {
    if (!SESSION_ID_PATTERN.test(sessionId) || prior.waitingSessionIds.includes(sessionId)) {
      skipped.push(sessionId);
      continue;
    }
    try {
      (await check(sessionId) ? queued : skipped).push(sessionId);
    } catch (error) {
      // 기록을 읽지 못한 세션은 추정으로 prompt를 보내지 않는다.
      skipped.push(sessionId);
      console.error(`[update-interrupt] abrupt-stop check failed ${sessionId}:`, error);
    }
  }
  if (queued.length > 0) queueAbruptResume(queued, prior);
  markPriorGenerationConsumed(prior, own.startedAtMs);
  // 감시는 보통 탭 heartbeat가 켠다. 복구는 브라우저 없이도 이어져야 하므로 같은 감시를 여기서도 켠다.
  if (queued.length > 0) ensureInterruptWatcher();
  return { queued, skipped };
}
