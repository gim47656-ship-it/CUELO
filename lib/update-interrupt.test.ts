/**
 * update-interrupt.ts의 재개 보존 계약 검증.
 *
 * 격리 규약: rpc-manager/session-reader를 대체하는 module mock은 프로세스 전역이라, 이 파일은
 * 케이스마다 자기 자신을 자식 프로세스(`bun run <이 파일>`)로 띄워 그 안에서만 mock을 쓴다.
 * 그래서 `bun test` 전체 실행에서 다른 테스트가 real export를 import해도 이 mock이 새지 않는다.
 *  - 부모(`bun test`): 케이스 이름마다 자식 하나를 실행하고 exit status와 `CASE OK`를 확인한다.
 *  - 자식(`UPDATE_INTERRUPT_CASE=<name>`): 임시 CUELO_EXTERNAL_UPDATE_ROOT에서 케이스 하나만
 *    실행하고, 성공/실패와 무관하게 자기 root를 지우고 env를 되돌린다.
 *
 * vendor(CUELO)는 exact input이라 그 폴더에서 직접 실행하지 않는다. 변경 파일만 격리 경로로
 * 복사한 사본에서 `bun test lib/update-interrupt.test.ts`를 돌린다.
 */
import { expect, mock, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UPDATE_FAILED_RESUME_MESSAGE, UPDATE_FAILURE_HEADLINE } from "./harness-notices";
import type { DrainState } from "./rpc/drain";
import { getUpdateMutationBlock, getUpdateTurnAdmissionBlock } from "./update-maintenance";

const SID = (n: number): string => `a0000000-0000-0000-0000-${String(n).padStart(12, "0")}`;

type FakeSession = {
  isAlive: () => boolean;
  isRunning: () => boolean;
  drainAbortPending: boolean;
  sendInternalPrompt: (message: string) => Promise<void>;
  inner: { messages: unknown[] };
  stopForDrain: (deadline: number, isClosed: () => boolean) => Promise<{ held: string[]; error?: string }>;
  drainState: () => DrainState;
  restoreDrainQueue: (state: DrainState) => void;
  resumeDrainedGoal: () => Promise<void>;
  /** 도구 제한(`restrictTools`)을 쥔 wrapper만 갖는다. 제한 없는 세션은 undefined. */
  restrictTools?: readonly string[];
};

const control = {
  running: [] as string[],
  runningSessions: new Set<string>(),
  failStart: new Set<string>(),
  /** 멈추는 중 오류가 난 세션. */
  failAbort: new Set<string>(),
  alive: new Set<string>(),
  /** 시한까지 멈추지 않는 세션. */
  stuck: new Set<string>(),
  /** 시한을 넘긴 abort가 아직 돌아오지 않은 세션. */
  abortPending: new Set<string>(),
  /** 세션이 지금 메모리에 쥔 대기열과 목표. 콜드 기동(`startRpcSession`)은 비운다. */
  states: new Map<string, DrainState>(),
  goalResumes: [] as string[],
  onStop: null as ((sessionId: string) => Promise<void> | void) | null,
  /** 정지를 요청받은 세션과 그때 받은 시한. */
  drainCalls: [] as string[],
  deadlines: [] as number[],
  prompts: [] as string[],
  /** 전송된 prompt 원문. 문구 변형(정상 중단·갑작스러운 종료)을 가른다. */
  fullPrompts: [] as string[],
  /** 세션 id별 저장 기록(없으면 빈 기록). 중단 판정과 재개 직전 재확인이 읽는다. */
  transcripts: new Map<string, unknown[]>(),
  startCalls: [] as string[],
  /** `startRpcSession`이 받은 4번째 인자(옵션). 콜드 재개가 도구 제한을 다시 넘기는지 본다. */
  startOptions: [] as Array<{ sessionId: string; options: unknown }>,
  /** 세션 id별로 wrapper가 쥔 도구 제한. */
  restricted: new Map<string, string[]>(),
  /** 실패한 업데이트 뒤 child 복원 호출(`<세션>@<그때까지 보낸 prompt 수>`)과, 복원이 실패하는 세션. */
  restores: [] as string[],
  failRestore: new Set<string>(),
  gate: null as Promise<void> | null,
  releaseGate: null as (() => void) | null,
  /** `startRpcSession` 진입 직후 호출된다. 중간 저장 상태를 관측하는 테스트 훅. */
  onStart: null as ((sessionId: string) => void) | null,
};

const sessions = new Map<string, FakeSession>();

/** 같은 wrapper는 늘 같은 객체다. 대기열을 이미 쥔 wrapper인지 앱이 객체로 가린다. */
function sessionFor(sessionId: string): FakeSession {
  const existing = sessions.get(sessionId);
  if (existing) return existing;
  const session: FakeSession = {
    isAlive: () => control.alive.has(sessionId),
    isRunning: () => control.runningSessions.has(sessionId),
    get drainAbortPending() { return control.abortPending.has(sessionId); },
    sendInternalPrompt: async (message: string) => {
      control.prompts.push(`${sessionId}:${message.slice(0, 4)}`);
      control.fullPrompts.push(message);
    },
    inner: { messages: control.transcripts.get(sessionId) ?? [] },
    restrictTools: control.restricted.get(sessionId),
    stopForDrain: async (deadline) => {
      control.drainCalls.push(sessionId);
      control.deadlines.push(deadline);
      const wait = control.onStop?.(sessionId);
      if (wait) await wait;
      return {
        held: control.stuck.has(sessionId) ? ["turn"] : [],
        ...(control.failAbort.has(sessionId) ? { error: `abort failed: ${sessionId}` } : {}),
      };
    },
    drainState: () => control.states.get(sessionId) ?? {},
    restoreDrainQueue: (state) => {
      const held = control.states.get(sessionId);
      control.states.set(sessionId, {
        ...held,
        steering: [...(state.steering ?? []), ...(held?.steering ?? [])],
        followUp: [...(state.followUp ?? []), ...(held?.followUp ?? [])],
      });
    },
    resumeDrainedGoal: async () => { control.goalResumes.push(`${sessionId}@${control.prompts.length}`); },
  };
  sessions.set(sessionId, session);
  return session;
}

let root = "";
let generation = 0;

const interruptDir = (): string => join(root, "interrupts");
const pendingPath = (): string => join(interruptDir(), "pending-resume.json");
const ackPath = (id: string): string => join(interruptDir(), `${id}.ack.json`);

/** 이전 프로세스가 남긴 재개 목록. 케이스마다 다른 세대가 되도록 requestId를 새로 준다. */
function seedPending(
  sessionIds: string[],
  options: { writerPid?: number; requestId?: string | null; failures?: Array<{ sessionId: string; error: string }> } = {},
): void {
  mkdirSync(interruptDir(), { recursive: true });
  generation += 1;
  const requestId = options.requestId === undefined ? `probe-${generation}` : options.requestId;
  writeFileSync(pendingPath(), JSON.stringify({
    schemaVersion: 1,
    writerPid: options.writerPid ?? 999999,
    ...(requestId === null ? {} : { requestId }),
    sessionIds,
    updatedAtUtc: new Date().toISOString(),
    ...(options.failures
      ? { failures: options.failures.map((failure) => ({ ...failure, atUtc: new Date().toISOString() })) }
      : {}),
  }), "utf8");
}

function readPendingFile(): Record<string, unknown> | null {
  if (!existsSync(pendingPath())) return null;
  return JSON.parse(readFileSync(pendingPath(), "utf8")) as Record<string, unknown>;
}

function failureIds(): string[] {
  const failures = (readPendingFile()?.failures ?? []) as Array<{ sessionId: string }>;
  return failures.map((failure) => failure.sessionId);
}

function seedRequest(id: string, atUtc = new Date().toISOString(), excludeSessionIds?: string[]): void {
  mkdirSync(interruptDir(), { recursive: true });
  writeFileSync(join(interruptDir(), "request.json"), JSON.stringify({
    schemaVersion: 1,
    id,
    reason: "test",
    atUtc,
    ...(excludeSessionIds ? { excludeSessionIds } : {}),
  }), "utf8");
}

function seedDrainRequest(id: string, targetSessionIds: string[]): void {
  seedRequest(id);
  const path = join(interruptDir(), "request.json");
  const request = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...request, reason: "update-drain-timeout", targetSessionIds }));
}

function gateThis(): { release: () => void } {
  const gate = Promise.withResolvers<void>();
  control.gate = gate.promise;
  control.releaseGate = gate.resolve;
  return { release: gate.resolve };
}

/** 직전 세대 프로세스가 끝난 것으로 확인된 상황의 probe. */
const dead = () => ({ state: "dead" as const });

/** 서버로 표시된 이전 세대 영수증(runtime-activity/<pid>.json)을 만든다. */
function writeActivity(
  pid: number,
  options: { origin: string; startedAtMs: number; running: string[]; waiting?: string[]; marked?: boolean; restrictTools?: Record<string, string[]> },
): void {
  mkdirSync(join(root, "runtime-activity"), { recursive: true });
  writeFileSync(join(root, "runtime-activity", `${pid}.json`), JSON.stringify({
    schemaVersion: 2,
    processId: pid,
    processStartedAtUtc: new Date(options.startedAtMs).toISOString(),
    updatedAtUtc: new Date().toISOString(),
    runningSessionIds: options.running,
    ...(options.marked === false ? {} : {
      recovery: {
        eligible: true, origin: options.origin, startedAtMs: options.startedAtMs, waitingSessionIds: options.waiting ?? [],
        ...(options.restrictTools ? { restrictTools: options.restrictTools } : {}),
      },
    }),
  }), "utf8");
}

function activityConsumed(pid: number): boolean {
  const receipt = JSON.parse(readFileSync(join(root, "runtime-activity", `${pid}.json`), "utf8")) as { recovery?: { consumedAtUtc?: string } };
  return typeof receipt.recovery?.consumedAtUtc === "string";
}

/** 업데이트 request·command·drain ack를 update.sh가 쓰는 계약대로 만든다. 결과(result)는 `failUpdate`가 따로 쓴다. */
function seedUpdate(requestId: string, options: { initiator?: string; aborted?: string[] } = {}): void {
  const maintenance = join(root, "maintenance", requestId);
  mkdirSync(join(root, "requests"), { recursive: true });
  mkdirSync(maintenance, { recursive: true });
  writeFileSync(join(root, "requests", `${requestId}.json`), JSON.stringify({
    schemaVersion: 2,
    completionContractVersion: 1,
    requestId,
    maintenanceDirectory: maintenance,
    transactionReceiptPath: join(root, "transactions", `${requestId}.json`),
    resultPath: join(root, "results", `${requestId}.json`),
    initiatorSessionId: options.initiator ?? null,
  }), "utf8");
  writeFileSync(join(maintenance, "command.json"), JSON.stringify({
    schemaVersion: 2, requestId, stageHash: "c".repeat(64), phase: "DRAINING", revision: 1, updatedAtUtc: new Date().toISOString(),
  }), "utf8");
  if (options.aborted) writeFileSync(ackPath(`update-${requestId}`), JSON.stringify({
    schemaVersion: 1, id: `update-${requestId}`, processId: process.pid, aborted: options.aborted, failed: [], unsettled: [], atUtc: new Date().toISOString(),
  }), "utf8");
}

/** drain 실패로 끝난 update.sh의 result. 서비스는 교체되지 않았다. */
function failUpdate(requestId: string): void {
  mkdirSync(join(root, "results"), { recursive: true });
  writeFileSync(join(root, "results", `${requestId}.json`), JSON.stringify({
    schemaVersion: 2, requestId, status: "failed", phase: "FAILED", success: false, error: "CUELO drain 시간 초과",
  }), "utf8");
}

/** 케이스 표. 자식 프로세스에서 하나만 실행한다. 각 케이스는 자기 root를 새로 받는다. */
const CASES: Record<string, (mod: typeof import("./update-interrupt")) => Promise<void>> = {
  "재개에 실패한 세션은 목록에 남아 두 번째 시도가 다시 시도한다": async (mod) => {
    seedPending([SID(1)]);
    control.failStart.add(SID(1));

    const first = await mod.resumeInterruptedSessions();

    expect(first).toEqual([]);
    expect(readPendingFile()?.sessionIds).toEqual([SID(1)]);
    expect(failureIds()).toEqual([SID(1)]);
    const failures = (readPendingFile()?.failures ?? []) as Array<{ error: string }>;
    expect(failures[0].error).toBe(`rpc start failed: ${SID(1)}`);

    control.failStart.delete(SID(1));
    const second = await mod.resumeInterruptedSessions();

    expect(second).toEqual([SID(1)]);
    expect(control.prompts.length).toBe(1);
    expect(existsSync(pendingPath())).toBe(false);
  },

  "성공한 세션만 목록에서 빼고 남은 세션의 기존 원인을 지우지 않는다": async (mod) => {
    seedPending([SID(2), SID(3)], { failures: [{ sessionId: SID(3), error: "old cause for 3" }] });
    control.failStart.add(SID(3));
    // SID(2)가 성공해 중간 저장이 일어난 시점의 파일을 붙잡는다.
    let intermediate: Record<string, unknown> | null = null;
    control.onStart = () => {
      intermediate = readPendingFile();
    };

    const resumed = await mod.resumeInterruptedSessions();

    expect(resumed).toEqual([SID(2)]);
    const during = intermediate as Record<string, unknown> | null;
    expect(during?.sessionIds).toEqual([SID(3)]);
    expect(((during?.failures ?? []) as Array<{ sessionId: string; error: string }>).map((failure) => failure.error)).toEqual(["old cause for 3"]);
    expect(readPendingFile()?.sessionIds).toEqual([SID(3)]);
    expect(control.prompts).toEqual([`${SID(2)}:[자동 `]);
  },

  "이미 돌고 있는 세션은 다시 보내지 않고 목록에서 뺀다": async (mod) => {
    seedPending([SID(4)]);
    control.alive.add(SID(4));
    control.runningSessions.add(SID(4));

    const resumed = await mod.resumeInterruptedSessions();

    expect(resumed).toEqual([]);
    expect(control.prompts).toEqual([]);
    expect(existsSync(pendingPath())).toBe(false);
  },

  "동시 호출은 같은 시도를 공유해 prompt를 한 번만 보낸다": async (mod) => {
    seedPending([SID(5)]);
    const gate = gateThis();

    // async 함수라 반환 promise 객체는 매번 새로 만들어지므로 시작 호출·prompt 수로 공유를 본다.
    const first = mod.resumeInterruptedSessions();
    const second = mod.resumeInterruptedSessions();
    gate.release();

    expect(await first).toEqual([SID(5)]);
    expect(await second).toEqual([SID(5)]);
    expect(control.startCalls).toEqual([SID(5)]);
    expect(control.prompts.length).toBe(1);
  },

  "이 프로세스가 쓴 목록은 소비하지 않는다": async (mod) => {
    seedPending([SID(6)], { writerPid: process.pid });

    const resumed = await mod.resumeInterruptedSessions();

    expect(resumed).toEqual([]);
    expect(control.startCalls).toEqual([]);
    expect(readPendingFile()?.sessionIds).toEqual([SID(6)]);
  },

  "다른 writer가 목록을 갈아치우면 옛 snapshot으로 저장하지 않는다": async (mod) => {
    seedPending([SID(7)]);
    const gate = gateThis();
    const pass = mod.resumeInterruptedSessions();

    // 재개가 await 중인 사이 새 interrupt request가 들어와 목록을 다시 쓴다(다른 writerPid·새 세션).
    control.running = [SID(8)];
    seedRequest("probe-writer-change");
    await mod.handleInterruptRequest(new Set(), new Set());
    const during = readPendingFile();
    expect(during?.writerPid).toBe(process.pid);
    expect(during?.sessionIds).toEqual([SID(7), SID(8)].sort());

    gate.release();
    expect(await pass).toEqual([SID(7)]);

    const after = readPendingFile();
    expect(after?.writerPid).toBe(process.pid);
    expect(after?.sessionIds).toEqual([SID(7), SID(8)].sort());
    expect(control.prompts.length).toBe(1);
  },

  "같은 writer의 새 request 세대도 옛 완료 기억으로 지우지 않는다": async (mod) => {
    seedPending([SID(9)], { writerPid: 424242, requestId: "gen-1" });
    const gate = gateThis();
    const pass = mod.resumeInterruptedSessions();

    // 같은 writerPid가 새 request로 목록을 갈아치운다: 세대가 다르므로 옛 pass는 저장하면 안 된다.
    writeFileSync(pendingPath(), JSON.stringify({
      schemaVersion: 1,
      writerPid: 424242,
      requestId: "gen-2",
      sessionIds: [SID(9), SID(10)].sort(),
      updatedAtUtc: new Date().toISOString(),
    }), "utf8");

    gate.release();
    expect(await pass).toEqual([SID(9)]);

    const after = readPendingFile();
    expect(after?.requestId).toBe("gen-2");
    expect(after?.sessionIds).toEqual([SID(9), SID(10)].sort());

    // 새 세대는 자기 재개 의무를 다시 갖는다: 완료 기억이 세대별로 초기화돼 SID(9)에 다시 보낸다.
    const second = await mod.resumeInterruptedSessions();

    expect(second).toEqual([SID(9), SID(10)].sort());
    expect(control.prompts.filter((entry) => entry.startsWith(SID(9))).length).toBe(2);
    expect(control.prompts.filter((entry) => entry.startsWith(SID(10))).length).toBe(1);
    expect(existsSync(pendingPath())).toBe(false);
  },

  "성공 prompt 뒤 저장이 실패해도 다음 시도는 제거만 재시도한다": async (mod) => {
    seedPending([SID(16), SID(17)]);
    control.failStart.add(SID(17));
    // 남은 세션이 있어 저장 경로를 타야 실패가 재현된다. 읽기는 되고 저장만 실패하게 한다.
    // Windows는 읽기전용 파일로 rename을 막고, POSIX는 파일 권한과 무관하게 rename하므로
    // 폴더 쓰기를 막는다(임시 파일 생성에서 실패한다).
    chmodSync(pendingPath(), 0o444);
    if (process.platform !== "win32") chmodSync(interruptDir(), 0o555);
    const logged: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map((value) => String(value)).join(" "));
    };

    try {
      const first = await mod.resumeInterruptedSessions();

      expect(first).toEqual([SID(16)]);
      expect(control.prompts.filter((entry) => entry.startsWith(SID(16))).length).toBe(1);
      // 저장이 실패했으므로 성공한 SID(16)가 아직 목록에 남는다.
      expect(readPendingFile()?.sessionIds).toEqual([SID(16), SID(17)]);
      expect(logged.some((line) => line.includes("pending save failed"))).toBe(true);
    } finally {
      console.error = originalError;
      if (process.platform !== "win32") chmodSync(interruptDir(), 0o755);
      chmodSync(pendingPath(), 0o666);
    }

    const second = await mod.resumeInterruptedSessions();

    // 완료 기억이 있어 같은 세션에 prompt를 다시 보내지 않고, 제거와 남은 실패 기록만 갱신한다.
    expect(second).toEqual([]);
    expect(control.prompts.filter((entry) => entry.startsWith(SID(16))).length).toBe(1);
    expect(readPendingFile()?.sessionIds).toEqual([SID(17)]);
    expect(failureIds()).toEqual([SID(17)]);
  },

  "pending 저장이 실패하면 같은 request를 다시 처리하고, 성공 뒤에만 완료로 표시한다": async (mod) => {
    seedPending([]);
    // pending 자리를 디렉터리로 만들어 원자 저장의 rename을 실패시킨다.
    rmSync(pendingPath(), { force: true });
    mkdirSync(pendingPath(), { recursive: true });
    control.running = [SID(12)];
    seedRequest("probe-retry");
    const handled = new Set<string>();

    await expect(mod.handleInterruptRequest(handled, new Set())).rejects.toThrow();

    expect([...handled]).toEqual([]);
    expect(existsSync(ackPath("probe-retry"))).toBe(false);

    rmSync(pendingPath(), { recursive: true, force: true });
    const retried = await mod.handleInterruptRequest(handled, new Set());

    expect(retried).toBe(true);
    expect([...handled]).toEqual(["probe-retry"]);
    const ack = JSON.parse(readFileSync(ackPath("probe-retry"), "utf8")) as { aborted: string[]; failed: unknown[] };
    expect(ack.aborted).toEqual([SID(12)]);
    expect(ack.failed).toEqual([]);
    expect(readPendingFile()?.sessionIds).toEqual([SID(12)]);
  },

  "과거 request와 이미 ack가 있는 id는 처리하지 않는다": async (mod) => {
    seedPending([]);
    control.running = [SID(13)];
    seedRequest("probe-past", new Date(Date.now() - 3_600_000).toISOString());

    const past = await mod.handleInterruptRequest(new Set(), new Set());

    expect(past).toBe(false);
    expect(readPendingFile()?.sessionIds).toEqual([]);
    expect(existsSync(ackPath("probe-past"))).toBe(false);

    seedRequest("probe-acked");
    expect(await mod.handleInterruptRequest(new Set(), new Set())).toBe(true);
    expect(await mod.handleInterruptRequest(new Set(), new Set())).toBe(false);
    expect(readPendingFile()?.sessionIds).toEqual([SID(13)]);
  },

  "G1: 감시 전에 끝난 턴은 재개 없이 남은 작업만 정리하고, 멈추지 않는 세션이 있어도 정지를 거절하지 않는다": async (mod) => {
    const id = `update-${"f".repeat(32)}`;
    const [finished, stuck, closed] = [SID(128), SID(129), SID(130)];
    seedDrainRequest(id, [finished, stuck, closed]);
    control.alive.add(finished);
    control.alive.add(stuck);
    control.stuck.add(stuck);
    expect(await mod.handleInterruptRequest(new Set(), new Set())).toBe(true);
    expect(control.drainCalls).toEqual([finished, stuck]);
    expect(readPendingFile()?.sessionIds ?? []).toEqual([]);
    const ack = JSON.parse(readFileSync(ackPath(id), "utf8"));
    expect(ack).toMatchObject({ aborted: [], settled: [finished, stuck, closed], forced: [stuck], unsettled: [] });
  },

  "정지를 시작하면 ack 전에도 이 서버의 모든 세션이 새 턴을 열지 못하고, 업데이트가 끝나면 풀린다": async (mod) => {
    const requestId = "f".repeat(32);
    const [running, idle] = [SID(128), SID(129)];
    seedUpdate(requestId);
    writeFileSync(join(root, "active.json"), JSON.stringify({ schemaVersion: 2, requestId }));
    control.running = [running];
    control.alive.add(running);
    expect(getUpdateTurnAdmissionBlock(running)).toBeNull();
    seedDrainRequest(`update-${requestId}`, [running]);
    expect([getUpdateTurnAdmissionBlock(running)?.phase, getUpdateTurnAdmissionBlock(idle)?.phase]).toEqual(["DRAINING", "DRAINING"]);
    let during: unknown[] = [];
    control.onStop = () => { during = [getUpdateTurnAdmissionBlock(running)?.phase, getUpdateTurnAdmissionBlock(idle)?.phase]; };
    await mod.handleInterruptRequest(new Set(), new Set());
    expect(during).toEqual(["DRAINING", "DRAINING"]);
    // 교체된 새 서버에는 이 프로세스의 차단이 없다. ack만으로도 결과가 나올 때까지 모두 막는다.
    globalThis.__cueloUpdateTurnFence = undefined;
    expect([getUpdateTurnAdmissionBlock(running)?.phase, getUpdateTurnAdmissionBlock(idle)?.phase]).toEqual(["DRAINING", "DRAINING"]);
    failUpdate(requestId);
    expect(getUpdateTurnAdmissionBlock(running)).toBeNull();
  },

  "대기 메시지와 목표가 남은 세션도 정지하고, 새 서버가 prompt 전에 순서대로 되돌린다": async (mod) => {
    const [busy, finished] = [SID(140), SID(141)];
    const message = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }], timestamp: 1 });
    seedDrainRequest(`update-${"f".repeat(32)}`, [busy, finished]);
    control.running = [busy];
    control.alive.add(busy);
    control.alive.add(finished);
    control.states.set(busy, { steering: [message("taken")], goal: true });
    control.states.set(finished, { followUp: [message("next")] });
    // abort가 받아 간 메시지를 되돌리고 목표를 일시 정지한다. 적는 값은 멈춘 뒤의 대기열과 멈추기 전의 목표다.
    control.onStop = (sessionId) => {
      if (sessionId === busy) control.states.set(busy, { steering: [message("taken"), message("late")], followUp: [message("after")] });
    };
    expect(await mod.handleInterruptRequest(new Set(), new Set())).toBe(true);
    const pending = readPendingFile();
    expect(pending?.sessionIds).toEqual([busy, finished]);
    expect(pending?.drain).toEqual({
      [busy]: { steering: [message("taken"), message("late")], followUp: [message("after")], goal: true },
      [finished]: { followUp: [message("next")] },
    });
    if (process.platform !== "win32") expect(statSync(pendingPath()).mode & 0o777).toBe(0o600);

    // 새 서버: 첫 시도에서 finished의 기동이 실패해도 기록이 남아 다음 시도가 되돌린다.
    writeFileSync(pendingPath(), JSON.stringify({ ...pending, writerPid: 999999 }), "utf8");
    sessions.clear();
    control.alive.clear();
    control.states.clear();
    control.failStart.add(finished);
    expect(await mod.resumeInterruptedSessions()).toEqual([busy]);
    expect(control.states.get(busy)).toEqual({ steering: [message("taken"), message("late")], followUp: [message("after")] });
    expect(control.goalResumes).toEqual([`${busy}@0`]);
    expect(readPendingFile()?.drain).toEqual({ [finished]: { followUp: [message("next")] } });
    control.failStart.delete(finished);
    expect(await mod.resumeInterruptedSessions()).toEqual([finished]);
    expect(control.states.get(finished)?.followUp).toEqual([message("next")]);
    expect(readPendingFile()).toBeNull();
  },

  "목표 복원이 실패하면 해당 세션의 대기열을 보존하고 다음 복원 때 한 번만 전달한다": async (mod) => {
    const [retry, other] = [SID(150), SID(151)];
    seedPending([retry, other]);
    const queued = [{ role: "user" as const, content: "keep order", timestamp: 1 }];
    const drain = { [retry]: { goal: true, followUp: queued } };
    writeFileSync(pendingPath(), JSON.stringify({ ...readPendingFile(), drain }), "utf8");
    control.alive.add(retry);
    const session = sessionFor(retry);
    const resume = session.resumeDrainedGoal;
    session.resumeDrainedGoal = async () => { throw new Error("temporary goal store failure"); };
    expect(await mod.resumeInterruptedSessions()).toEqual([other]);
    expect(readPendingFile()).toMatchObject({ sessionIds: [retry], drain });
    expect(failureIds()).toEqual([retry]);
    expect(control.prompts).toHaveLength(1);

    session.resumeDrainedGoal = resume;
    expect(await mod.resumeInterruptedSessions()).toEqual([retry]);
    expect(control.goalResumes).toEqual([`${retry}@1`]);
    expect(control.states.get(retry)?.followUp).toEqual(queued);
    expect(readPendingFile()).toBeNull();
    expect(await mod.resumeInterruptedSessions()).toEqual([]);
    expect(control.prompts).toHaveLength(2);
  },

  "업데이트가 실패해 같은 서버가 이을 때는 메모리에 남은 대기열을 다시 넣지 않고, 늦은 abort가 끝난 뒤에 깨운다": async (mod) => {
    const requestId = "a".repeat(32);
    const sessionId = SID(142);
    const queue = { steering: [{ role: "user" as const, content: "queued", timestamp: 1 }] };
    seedDrainRequest(`update-${requestId}`, [sessionId]);
    seedUpdate(requestId);
    control.running = [sessionId];
    control.alive.add(sessionId);
    control.states.set(sessionId, queue);
    await mod.handleInterruptRequest(new Set(), new Set());
    failUpdate(requestId);
    control.abortPending.add(sessionId);
    control.runningSessions.add(sessionId);
    expect(await mod.resumeInterruptedSessions()).toEqual([]);
    expect(readPendingFile()?.sessionIds).toEqual([sessionId]);
    control.abortPending.clear();
    control.runningSessions.clear();
    expect(await mod.resumeInterruptedSessions()).toEqual([sessionId]);
    expect(control.states.get(sessionId)).toEqual(queue);
    expect(control.fullPrompts).toEqual([UPDATE_FAILED_RESUME_MESSAGE]);
  },

  "정지 시한은 갱신 실행이 적은 ack 대기 시간보다 먼저 끝나고, 값이 없는 옛 요청은 10초를 기준으로 한다": async (mod) => {
    control.running = [SID(143)];
    control.alive.add(SID(143));
    const at = Date.now();
    seedRequest("probe-old", new Date(at).toISOString());
    await mod.handleInterruptRequest(new Set(), new Set());
    seedRequest("probe-new", new Date(at).toISOString());
    const path = join(interruptDir(), "request.json");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ackWaitMs: 60_000 }));
    await mod.handleInterruptRequest(new Set(), new Set());
    expect(control.deadlines).toEqual([at + 8000, at + 58_000]);
  },

  "G2: 잠금 해제 뒤에 처음 읽은 interrupt가 새 작업을 끊지 않는다": async (mod) => {
    const requestId = "f".repeat(32);
    const id = `update-${requestId}`;
    const sessionId = SID(128);
    seedRequest(id);
    seedUpdate(requestId);
    writeFileSync(join(root, "active.json"), JSON.stringify({ schemaVersion: 2, requestId }));
    expect(getUpdateMutationBlock()?.requestId).toBe(requestId);

    failUpdate(requestId);
    expect(getUpdateMutationBlock()).toBeNull();
    control.running = [sessionId];
    control.alive.add(sessionId);
    const handled = await mod.handleInterruptRequest(new Set(), new Set());

    expect(control.drainCalls).toEqual([]);
    expect(handled).toBe(false);
    expect(readPendingFile()).toBeNull();
    expect(JSON.parse(readFileSync(ackPath(id), "utf8"))).toMatchObject({ aborted: [], unsettled: [sessionId] });
  },

  "G2: 멈출 세션이 없어도 이미 끝난 업데이트의 ack는 정리됐다고 읽히지 않는다": async (mod) => {
    const requestId = "f".repeat(32);
    const id = `update-${requestId}`;
    seedDrainRequest(id, []);
    seedUpdate(requestId);
    failUpdate(requestId);
    expect(await mod.handleInterruptRequest(new Set(), new Set())).toBe(false);
    expect(JSON.parse(readFileSync(ackPath(id), "utf8"))).toMatchObject({ aborted: [], failed: [], unsettled: [id] });
  },

  "G2: 정리 도중 업데이트가 먼저 끝나면 정리됐다고 알리지 않고 재개 목록을 되살리지 않는다": async (mod) => {
    const requestId = "f".repeat(32);
    const id = `update-${requestId}`;
    const sessionId = SID(128);
    const gate = Promise.withResolvers<void>();
    control.onStop = () => gate.promise;
    seedRequest(id);
    seedUpdate(requestId);
    writeFileSync(join(root, "active.json"), JSON.stringify({ schemaVersion: 2, requestId }));
    control.running = [sessionId];
    control.alive.add(sessionId);
    const handling = mod.handleInterruptRequest(new Set(), new Set());
    expect(control.drainCalls).toEqual([sessionId]);

    failUpdate(requestId);
    expect(await mod.resumeInterruptedSessions()).toEqual([sessionId]);
    gate.resolve();
    await handling;

    expect(readPendingFile()).toBeNull();
    const ack = JSON.parse(readFileSync(ackPath(id), "utf8"));
    expect(ack.aborted).toEqual([sessionId]);
    expect(ack.unsettled).toEqual([sessionId]);
  },

  "excludeSessionIds와 abort 실패는 ack에 그대로 반영된다": async (mod) => {
    seedPending([]);
    control.running = [SID(14), SID(15)];
    control.alive.add(SID(14));
    control.alive.add(SID(15));
    control.failAbort.add(SID(15));
    seedRequest("probe-ack-body", new Date().toISOString(), [SID(14).toUpperCase()]);

    expect(await mod.handleInterruptRequest(new Set(), new Set())).toBe(true);

    const ack = JSON.parse(readFileSync(ackPath("probe-ack-body"), "utf8")) as {
      aborted: string[];
      failed: Array<{ sessionId: string; error: string }>;
    };
    // 오류가 났어도 실제로 멈췄으면 정지된 것이다. 제외한 세션은 건드리지도 적지도 않는다.
    expect(ack.aborted).toEqual([SID(15)]);
    expect(ack.failed).toEqual([{ sessionId: SID(15), error: `abort failed: ${SID(15)}` }]);
    expect(readPendingFile()?.sessionIds).toEqual([SID(15)]);
  },

  "시한까지 멈추지 않는 세션이 있어도 ack를 쓰고 그 세션만 forced로 알린다": async (mod) => {
    seedPending([]);
    control.running = [SID(20), SID(21)];
    control.alive.add(SID(20));
    control.alive.add(SID(21));
    control.stuck.add(SID(20));
    seedRequest("probe-hang");

    expect(await mod.handleInterruptRequest(new Set(), new Set())).toBe(true);

    const ack = JSON.parse(readFileSync(ackPath("probe-hang"), "utf8"));
    expect(ack).toMatchObject({ aborted: [SID(20), SID(21)], forced: [SID(20)], unsettled: [] });
    expect(ack.failed).toEqual([{ sessionId: SID(20), error: "still running at the deadline: turn" }]);
    expect(readPendingFile()?.sessionIds).toEqual([SID(20), SID(21)]);
  },

  "직전 서버 세대 영수증의 running 중 기록이 끊긴 세션만 복구 대기열에 올리고 영수증을 소비한다": async (mod) => {
    const origin = "http://127.0.0.1:30141";
    const [cut, finished, userStopped, failed, waiting, truncated] = [SID(31), SID(32), SID(33), SID(34), SID(35), SID(36)];
    const user = { role: "user", content: "q" };
    const assistant = (stopReason: string) => ({ role: "assistant", content: [{ type: "text", text: "x" }], stopReason });
    control.transcripts.set(cut, [user]);
    control.transcripts.set(finished, [user, assistant("stop")]);
    control.transcripts.set(userStopped, [user, assistant("aborted")]);
    control.transcripts.set(failed, [user, assistant("error")]);
    control.transcripts.set(waiting, [user]);
    control.transcripts.set(truncated, [
      user, { ...assistant("length"), content: [{ type: "toolCall", toolCallId: "a" }] },
      { role: "toolResult", toolCallId: "a", isError: true, content: [] },
    ]);
    writeActivity(4242, { origin, startedAtMs: 1_000, running: [cut, finished, userStopped, failed, waiting, truncated], waiting: [waiting] });

    const result = await mod.recoverAbruptStop({ origin, probe: dead });
    expect(result.queued).toEqual([cut]);
    expect(result.skipped.sort()).toEqual([finished, userStopped, failed, waiting, truncated].sort());
    const pending = readPendingFile();
    expect(pending?.sessionIds).toEqual([cut]);
    expect(pending?.abruptSessionIds).toEqual([cut]);
    expect(pending?.writerPid).toBe(4242);
    expect(String(pending?.requestId).startsWith("abrupt-")).toBe(true);
    expect(activityConsumed(4242)).toBe(true);

    // 같은 세대는 두 번 올리지 않는다.
    expect(await mod.recoverAbruptStop({ origin, probe: dead })).toEqual({ queued: [], skipped: [] });
    expect(readPendingFile()?.sessionIds).toEqual([cut]);

    // 기존 재개 경로가 상태 확인 prompt 한 번으로 이어 가고 대기열을 비운다.
    expect(await mod.resumeInterruptedSessions()).toEqual([cut]);
    expect(control.fullPrompts.length).toBe(1);
    expect(control.fullPrompts[0]).toContain("예기치 않게 종료");
    expect(control.fullPrompts[0]).toContain("그대로 다시 실행하지 말고");
    expect(readPendingFile()).toBeNull();
    expect(await mod.resumeInterruptedSessions()).toEqual([]);
    expect(control.fullPrompts.length).toBe(1);
  },

  "정상 배포가 남긴 대기열·실패 원인·세대를 보존하고 겹치는 세션은 한 번만 올린다": async (mod) => {
    const origin = "http://127.0.0.1:30141";
    const [shared, onlyDeploy, abruptOnly] = [SID(41), SID(42), SID(43)];
    seedPending([shared, onlyDeploy], { requestId: "probe-deploy", writerPid: 777, failures: [{ sessionId: onlyDeploy, error: "boom" }] });
    control.transcripts.set(shared, [{ role: "user", content: "q" }]);
    control.transcripts.set(abruptOnly, [{ role: "user", content: "q" }]);
    writeActivity(4243, { origin, startedAtMs: 1_000, running: [shared, abruptOnly] });

    expect((await mod.recoverAbruptStop({ origin, probe: dead })).queued.sort()).toEqual([shared, abruptOnly].sort());
    const pending = readPendingFile();
    expect(pending?.sessionIds).toEqual([shared, onlyDeploy, abruptOnly].sort());
    expect(pending?.requestId).toBe("probe-deploy");
    expect(pending?.writerPid).toBe(777);
    expect(failureIds()).toEqual([onlyDeploy]);
    // 배포 대기열에 이미 있던 세션은 배포 문구 그대로, 새로 든 세션만 갑작스러운 종료 문구다.
    expect(pending?.abruptSessionIds).toEqual([abruptOnly]);
  },

  "표시 없는 옛 영수증·다른 origin·비어 있거나 이미 소비된 최근 세대는 자동 복구하지 않는다": async (mod) => {
    const origin = "http://127.0.0.1:30141";
    control.transcripts.set(SID(51), [{ role: "user", content: "q" }]);
    writeActivity(4300, { origin, startedAtMs: 100, running: [SID(51)], marked: false });
    writeActivity(4301, { origin: "http://127.0.0.1:9999", startedAtMs: 200, running: [SID(51)] });
    expect(await mod.recoverAbruptStop({ origin, probe: dead })).toEqual({ queued: [], skipped: [] });
    expect(readPendingFile()).toBeNull();

    // 더 최근 세대가 비었으면 그보다 오래된 running 세대로 올라가지 않는다.
    writeActivity(4302, { origin, startedAtMs: 300, running: [SID(51)] });
    writeActivity(4303, { origin, startedAtMs: 400, running: [] });
    expect(await mod.recoverAbruptStop({ origin, probe: dead })).toEqual({ queued: [], skipped: [] });
    expect(readPendingFile()).toBeNull();
    expect(activityConsumed(4302)).toBe(false);
  },

  "대기열 쓰기가 실패하면 영수증을 소비 표시하지 않는다": async (mod) => {
    const origin = "http://127.0.0.1:30141";
    control.transcripts.set(SID(61), [{ role: "user", content: "q" }]);
    writeActivity(4400, { origin, startedAtMs: 1_000, running: [SID(61)] });
    mkdirSync(pendingPath(), { recursive: true });
    let failed = false;
    try {
      await mod.recoverAbruptStop({ origin, probe: dead });
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
    expect(activityConsumed(4400)).toBe(false);
  },

  "살아 있는 같은 세대·확인 불가인 직전 세대는 올리지 않고, PID가 재사용됐으면 올린다": async (mod) => {
    const origin = "port:30141";
    control.transcripts.set(SID(81), [{ role: "user", content: "q" }]);
    writeActivity(4500, { origin, startedAtMs: 1_000_000, running: [SID(81)] });

    const alive = await mod.recoverAbruptStop({ origin, probe: () => ({ state: "alive", startedAtMs: 1_000_500 }) });
    expect(alive).toEqual({ queued: [], skipped: [] });
    const unknown = await mod.recoverAbruptStop({ origin, probe: () => ({ state: "unknown" }) });
    expect(unknown).toEqual({ queued: [], skipped: [] });
    expect(readPendingFile()).toBeNull();
    expect(activityConsumed(4500)).toBe(false);

    // 같은 PID가 다른 프로세스로 재사용됐다(시작 시각이 영수증 세대와 다르다).
    const reused = await mod.recoverAbruptStop({ origin, probe: () => ({ state: "alive", startedAtMs: 9_000_000 }) });
    expect(reused.queued).toEqual([SID(81)]);
    expect(activityConsumed(4500)).toBe(true);
  },

  "급사 복구를 기다리던 세션 중 다시 실행돼 drain이 끊은 턴만 잇고 사용자 중지는 지킨다": async (mod) => {
    const requestId = "3".repeat(32);
    const [drained, stopped] = [SID(152), SID(153)];
    seedPending([drained, stopped]);
    writeFileSync(pendingPath(), JSON.stringify({ ...readPendingFile(), abruptSessionIds: [drained, stopped] }));
    seedDrainRequest(`update-${requestId}`, [drained, stopped]);
    seedUpdate(requestId);
    control.running = [drained];
    const transcript: unknown[] = [{ role: "user", content: "work" }];
    control.transcripts.set(drained, transcript);
    control.transcripts.set(stopped, [{ role: "assistant", stopReason: "aborted" }]);
    control.alive.add(drained);
    control.onStop = () => { transcript.push({ role: "assistant", content: "", stopReason: "aborted" }); };
    expect(await mod.handleInterruptRequest(new Set(), new Set())).toBe(true);
    failUpdate(requestId);
    expect(await mod.resumeInterruptedSessions()).toEqual([drained]);
    expect(control.fullPrompts).toEqual([UPDATE_FAILED_RESUME_MESSAGE]);
    expect(readPendingFile()).toBeNull();
  },

  "재개 직전에 기록이 이미 끝나 있으면 갑작스러운 종료 세션에 prompt를 넣지 않는다": async (mod) => {
    const sid = SID(71);
    control.transcripts.set(sid, [{ role: "user", content: "q" }, { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }]);
    seedPending([sid], { requestId: "probe-abrupt-done", writerPid: 999999 });
    const pending = readPendingFile() as Record<string, unknown>;
    writeFileSync(pendingPath(), JSON.stringify({ ...pending, abruptSessionIds: [sid] }), "utf8");

    expect(await mod.resumeInterruptedSessions()).toEqual([]);
    expect(control.prompts).toEqual([]);
    expect(readPendingFile()).toBeNull();
  },

  "복구 결과 저장 전에 재시작해도 이미 전달한 지시와 완료한 작업을 다시 넣지 않는다": async (mod) => {
    const requestId = "4".repeat(32);
    const sid = SID(170);
    seedPending([sid], { requestId: `update-${requestId}` });
    seedUpdate(requestId, { aborted: [sid] });
    const delivered = { role: "user" as const, content: "same text", timestamp: 10 };
    const next = { ...delivered, timestamp: 11 };
    const different = { ...delivered, content: "same time, different message" };
    writeFileSync(pendingPath(), JSON.stringify({
      ...readPendingFile(), drain: { [sid]: { goal: true, followUp: [delivered, next, different] } },
    }));
    control.transcripts.set(sid, [
      { role: "user", content: "resumed", timestamp: Date.now() + 1 },
      delivered,
      { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] },
    ]);
    expect(await mod.resumeInterruptedSessions()).toEqual([]);
    expect(control.states.get(sid)?.followUp).toEqual([next, different]);
    expect(control.goalResumes).toEqual([]);
    expect(control.fullPrompts).toEqual([]);
    expect(readPendingFile()).toBeNull();
  },

  "업데이트가 교체 없이 실패하면 이 프로세스가 쓴 목록도 이 서버가 잇는다": async (mod) => {
    // 2026-10-25 사고: 주도 세션 없이 시작한 배포가 drain 시간 초과로 실패했고, abort된 세션이 깨어나지 않았다.
    const requestId = "a".repeat(32);
    seedPending([SID(90)], { writerPid: process.pid, requestId: `update-${requestId}` });
    seedUpdate(requestId, { aborted: [SID(90)] });

    // 결과가 아직 없으면(drain·교체 진행 중) 새 서버 몫일 수 있어 손대지 않는다.
    expect(await mod.resumeInterruptedSessions()).toEqual([]);
    expect(control.startCalls).toEqual([]);

    failUpdate(requestId);
    expect(await mod.resumeInterruptedSessions()).toEqual([SID(90)]);
    expect(control.fullPrompts).toEqual([UPDATE_FAILED_RESUME_MESSAGE]);
    expect(readPendingFile()).toBeNull();
    expect(await mod.resumeInterruptedSessions()).toEqual([]);
    expect(control.fullPrompts.length).toBe(1);
  },

  "복귀 탭이 중단 재개보다 먼저 오거나 재개가 끝난 뒤 와도 대기열 복원을 앞지르거나 두 번 깨우지 않는다": async (mod) => {
    const requestId = "5".repeat(32);
    const stageHash = "c".repeat(64);
    const sid = SID(154);
    seedPending([sid], { requestId: `update-${requestId}` });
    const queued = [{ role: "user" as const, content: "keep this", timestamp: 1 }];
    const drain = { [sid]: { goal: true, followUp: queued } };
    writeFileSync(pendingPath(), JSON.stringify({ ...readPendingFile(), drain }));
    seedUpdate(requestId, { initiator: sid, aborted: [sid] });
    mkdirSync(join(root, "transactions"));
    writeFileSync(join(root, "transactions", `${requestId}.json`), JSON.stringify({
      schemaVersion: 2, kind: "ompweb-runtime-transaction", requestId, stageHash, phase: "RESUME_CONFIRMED", success: true,
      deployment: {
        completionContractVersion: 1, completed: true, writeSafe: true, completedAtUtc: new Date().toISOString(), requestId, stageHash,
        service: { ready: true, exact: true, requestId, stageHash },
        resume: { status: "confirmed", targetCount: 1, confirmedCount: 1 },
        rollback: { kind: "git-revision", revision: "a".repeat(40), transactionRecorded: true },
      },
    }));
    const { wakeUpdateInitiatorSession } = await import("./update-wake");
    mod.ensureInterruptWatcher();
    const tab = (clientId: string) => wakeUpdateInitiatorSession({ requestId, stageHash, clientId, sessionId: SID(155) });
    const first = tab("returning_tab_first").then((decision) => ({ decision, prompts: control.prompts.length }));
    expect(control.startCalls).toEqual([]);
    expect(control.prompts).toEqual([]);
    expect(await mod.resumeInterruptedSessions()).toEqual([sid]);
    expect(await first).toEqual({ decision: { wake: false, reason: "user-already-active" }, prompts: 1 });
    expect(control.states.get(sid)?.followUp).toEqual(queued);
    expect(control.goalResumes).toEqual([`${sid}@0`]);
    expect(readPendingFile()).toBeNull();
    expect(await tab("returning_tab_late")).toEqual({ wake: false, reason: "user-already-active" });
    expect(control.prompts).toHaveLength(1);

    // 같은 세션에서 시작한 다음 업데이트는 앞 세대의 완료 기억 때문에 건너뛰면 안 된다.
    const next = "7".repeat(32);
    seedUpdate(next, { initiator: sid });
    failUpdate(next);
    const { notifyUpdateFailureToInitiator } = await import("./update-wake");
    expect(await notifyUpdateFailureToInitiator({ requestId: next, stageHash, clientId: "returning_tab_next", sessionId: null }))
      .toMatchObject({ notice: true, sessionId: sid });
  },

  "실패를 본 탭은 아직 끝나지 않은 abort를 앞지르지 않고 실패 통지 재시도를 중단 재개에 맡긴다": async (mod) => {
    const requestId = "6".repeat(32);
    const sid = SID(156);
    seedPending([sid], { writerPid: process.pid, requestId: `update-${requestId}` });
    seedUpdate(requestId, { initiator: sid, aborted: [sid] });
    failUpdate(requestId);
    control.alive.add(sid);
    control.abortPending.add(sid);
    const { notifyUpdateFailureToInitiator } = await import("./update-wake");
    mod.ensureInterruptWatcher();
    const tab = () => notifyUpdateFailureToInitiator({ requestId, stageHash: "c".repeat(64), clientId: "returning_tab_failure", sessionId: null });
    const first = tab();
    expect(await mod.resumeInterruptedSessions()).toEqual([]);
    expect(await first).toEqual({ notice: false, reason: "user-already-active" });
    expect(readPendingFile()?.sessionIds).toEqual([sid]);
    expect(control.prompts).toEqual([]);
    control.abortPending.clear();
    const session = sessionFor(sid);
    const send = session.sendInternalPrompt;
    session.sendInternalPrompt = async () => { throw new Error("prompt admission failed"); };
    expect(await mod.resumeInterruptedSessions()).toEqual([]);
    expect(failureIds()).toEqual([sid]);
    const retry = tab();
    session.sendInternalPrompt = send;
    expect(await mod.resumeInterruptedSessions()).toEqual([sid]);
    expect(await retry).toEqual({ notice: false, reason: "user-already-active" });
    expect(readPendingFile()).toBeNull();
    expect(control.fullPrompts).toHaveLength(1);
    expect(control.fullPrompts[0]).toContain(UPDATE_FAILURE_HEADLINE);
  },

  "실패한 업데이트의 주도 세션은 실패 통지로, 나머지는 실패 재개 문구로 한 번씩 잇는다": async (mod) => {
    const requestId = "b".repeat(32);
    seedPending([SID(92), SID(93)], { writerPid: process.pid, requestId: `update-${requestId}` });
    seedUpdate(requestId, { initiator: SID(92), aborted: [SID(92), SID(93)] });
    failUpdate(requestId);
    control.failRestore.add(SID(93));

    expect(await mod.resumeInterruptedSessions()).toEqual([SID(92), SID(93)]);
    const [notice, other] = control.fullPrompts;
    expect(notice.split("\n")[0]).toBe(UPDATE_FAILURE_HEADLINE);
    expect(notice).toContain("원인: CUELO drain 시간 초과");
    expect(notice).toContain("중단(abort)했습니다");
    expect(other).toBe(UPDATE_FAILED_RESUME_MESSAGE);
    expect(control.fullPrompts.length).toBe(2);
    // 대기 화면 탭의 실패 통지와 같은 claim이라, 탭이 뒤늦게 관측해도 다시 보내지 않는다.
    expect(existsSync(join(root, "maintenance", requestId, "wake", `${SID(92)}.failure.json`))).toBe(true);
    expect(readPendingFile()).toBeNull();
    // 세션마다 깨우기 전에 drain이 내린 child를 다시 올린다. 복원이 실패한 세션도 그대로 잇는다.
    expect(control.restores).toEqual([`${SID(92)}@0`, `${SID(93)}@1`]);
  },

  "대기 화면 탭이 먼저 실패를 알렸으면 주도 세션에 다시 보내지 않는다": async (mod) => {
    const requestId = "d".repeat(32);
    seedPending([SID(94)], { writerPid: process.pid, requestId: `update-${requestId}` });
    seedUpdate(requestId, { initiator: SID(94), aborted: [SID(94)] });
    failUpdate(requestId);
    mkdirSync(join(root, "maintenance", requestId, "wake"), { recursive: true });
    writeFileSync(join(root, "maintenance", requestId, "wake", `${SID(94)}.failure.json`), "{}\n", "utf8");

    expect(await mod.resumeInterruptedSessions()).toEqual([]);
    expect(control.prompts).toEqual([]);
    expect(readPendingFile()).toBeNull();
  },

  "제한 세션은 drain 때 허용 도구를 목록에 적고 새 서버의 콜드 재개는 같은 제한으로 다시 띄운다": async (mod) => {
    // 2026-11-16 재현: 루틴 비서(read, grep, glob, web_search 4개)가 업데이트 재개로 콜드 기동하면 제한이 풀려 도구 16개가 활성이었다.
    const [limited, open, none] = [SID(120), SID(121), SID(125)];
    const allowed = ["read", "grep", "glob", "web_search"];
    for (const sessionId of [limited, open, none]) control.alive.add(sessionId);
    control.running = [limited, open, none];
    control.restricted.set(limited, allowed);
    control.restricted.set(none, []);
    seedRequest("probe-restrict");

    expect(await mod.handleInterruptRequest(new Set(), new Set())).toBe(true);
    // 제한이 없는 세션은 적지 않는다. 도구를 모두 끈 빈 목록은 제한이므로 적는다.
    expect(readPendingFile()?.restrictTools).toEqual({ [limited]: allowed, [none]: [] });

    // 새 서버: 목록은 옛 서버가 썼고 세션은 모두 내려간 상태다.
    writeFileSync(pendingPath(), JSON.stringify({ ...readPendingFile(), writerPid: 999999 }), "utf8");
    control.alive.clear();
    control.running = [];
    control.restricted.clear();

    expect((await mod.resumeInterruptedSessions()).sort()).toEqual([limited, open, none].sort());
    const optionsOf = (sessionId: string) => control.startOptions.filter((entry) => entry.sessionId === sessionId).map((entry) => entry.options);
    expect(optionsOf(limited)).toEqual([{ restrictTools: allowed }]);
    expect(optionsOf(none)).toEqual([{ restrictTools: [] }]);
    expect(optionsOf(open)).toEqual([undefined]);
    expect(existsSync(pendingPath())).toBe(false);
  },

  "실패한 재개와 갑작스러운 종료 병합이 도구 제한 기록을 잃지 않는다": async (mod) => {
    const origin = "http://127.0.0.1:30141";
    const [limited, abruptOnly, stray] = [SID(122), SID(123), SID(124)];
    const allowed = ["read", "grep", "glob", "web_search"];
    seedPending([limited], { requestId: "probe-restrict-keep", writerPid: 777 });
    // 목록에 없는 세션의 기록은 읽을 때 버린다.
    writeFileSync(pendingPath(), JSON.stringify({ ...readPendingFile(), restrictTools: { [limited]: allowed, [stray]: ["read"] } }), "utf8");
    control.transcripts.set(abruptOnly, [{ role: "user", content: "q" }]);
    writeActivity(4244, { origin, startedAtMs: 1_000, running: [abruptOnly] });

    expect((await mod.recoverAbruptStop({ origin, probe: dead })).queued).toEqual([abruptOnly]);
    expect(readPendingFile()?.restrictTools).toEqual({ [limited]: allowed });

    // 첫 시도에서 제한 세션이 실패해도 목록에 남은 기록으로 다음 시도가 같은 제한으로 띄운다.
    control.failStart.add(limited);
    expect(await mod.resumeInterruptedSessions()).toEqual([abruptOnly]);
    expect(readPendingFile()?.sessionIds).toEqual([limited]);
    expect(readPendingFile()?.restrictTools).toEqual({ [limited]: allowed });

    control.failStart.delete(limited);
    expect(await mod.resumeInterruptedSessions()).toEqual([limited]);
    const limitedStarts = control.startOptions.filter((entry) => entry.sessionId === limited).map((entry) => entry.options);
    expect(limitedStarts).toEqual([{ restrictTools: allowed }, { restrictTools: allowed }]);
    expect(existsSync(pendingPath())).toBe(false);
  },

  "급사 뒤 복구는 영수증에 적힌 도구 제한을 대기열과 재개 옵션으로 그대로 옮긴다": async (mod) => {
    const origin = "http://127.0.0.1:30141";
    const [limited, none, open] = [SID(130), SID(131), SID(132)];
    const allowed = ["read", "grep", "glob", "web_search"];
    for (const sessionId of [limited, none, open]) control.transcripts.set(sessionId, [{ role: "user", content: "q" }]);
    // 대기열에 옛 기록이 남아 있어도 급사 직전 영수증이 정본이다.
    seedPending([limited, none], { requestId: "probe-stale", writerPid: 777 });
    writeFileSync(pendingPath(), JSON.stringify({ ...readPendingFile(), restrictTools: { [limited]: ["read"] } }), "utf8");
    writeActivity(4245, { origin, startedAtMs: 1_000, running: [limited, none, open], restrictTools: { [limited]: allowed, [none]: [] } });

    expect((await mod.recoverAbruptStop({ origin, probe: dead })).queued.sort()).toEqual([limited, none, open].sort());
    // 제한이 없는 세션은 적지 않는다. 빈 목록은 제한이므로 적는다.
    expect(readPendingFile()?.restrictTools).toEqual({ [limited]: allowed, [none]: [] });

    expect((await mod.resumeInterruptedSessions()).sort()).toEqual([limited, none, open].sort());
    const optionsOf = (sessionId: string) => control.startOptions.filter((entry) => entry.sessionId === sessionId).map((entry) => entry.options);
    expect(optionsOf(limited)).toEqual([{ restrictTools: allowed }]);
    expect(optionsOf(none)).toEqual([{ restrictTools: [] }]);
    expect(optionsOf(open)).toEqual([undefined]);
  },

  "다시 drain할 때 실행 중인 세션은 지금 wrapper의 제한이 정본이고 실행 중이 아닌 세션의 기록은 그대로 둔다": async (mod) => {
    const [now, waiting] = [SID(126), SID(127)];
    seedPending([now, waiting], { requestId: "probe-restrict-stale", writerPid: 777 });
    writeFileSync(pendingPath(), JSON.stringify({ ...readPendingFile(), restrictTools: { [now]: ["read"], [waiting]: ["grep"] } }), "utf8");
    // `now`는 앞 drain 뒤 제한 없이 다시 떠서 실행 중이다. `waiting`은 아직 재개 대기 중이다.
    control.alive.add(now);
    control.running = [now];
    seedRequest("probe-restrict-stale-2");

    expect(await mod.handleInterruptRequest(new Set(), new Set())).toBe(true);
    expect(readPendingFile()?.restrictTools).toEqual({ [waiting]: ["grep"] });
  },
};

const CASE_NAMES = Object.keys(CASES);

if (process.env.UPDATE_INTERRUPT_CASE) {
  // 자식 프로세스: mock을 먼저 등록해야 rpc-manager/session-reader가 대체되고 무거운 실제
  // 의존성이 딸려 오지 않는다(정적 import로는 불가능한 지점).
  mock.module("./rpc-manager", () => ({
    getDrainableRpcSessionIds: () => [...control.running],
    getDialogRpcSessionIds: () => [],
    getRpcSession: (sessionId: string) => (control.alive.has(sessionId) ? sessionFor(sessionId) : undefined),
    startRpcSession: async (sessionId: string, _file?: string, _cwd?: string, options?: unknown) => {
      control.startOptions.push({ sessionId, options });
      control.startCalls.push(sessionId);
      control.onStart?.(sessionId);
      if (control.gate) await control.gate;
      if (control.failStart.has(sessionId)) throw new Error(`rpc start failed: ${sessionId}`);
      control.alive.add(sessionId);
      return { session: sessionFor(sessionId) };
    },
  }));
  mock.module("./session-reader", () => ({
    resolveSessionPath: async (sessionId: string) => `/fake/sessions/${sessionId}`,
    getSessionEntries: async (filePath: string) => [filePath],
    buildSessionContext: (entries: string[]) => ({ messages: control.transcripts.get(entries[0].split("/").pop() ?? "") ?? [] }),
  }));
  mock.module("./subagent-revive", () => ({
    restoreReleasedChildren: async (filePath: string) => {
      const sessionId = filePath.split("/").pop() ?? "";
      control.restores.push(`${sessionId}@${control.prompts.length}`);
      if (control.failRestore.has(sessionId)) throw new Error(`restore failed: ${sessionId}`);
    },
  }));

  const caseName = process.env.UPDATE_INTERRUPT_CASE;
  const savedRoot = process.env.CUELO_EXTERNAL_UPDATE_ROOT;
  const childRoot = mkdtempSync(join(tmpdir(), "update-interrupt-case-"));
  try {
    root = childRoot;
    process.env.CUELO_EXTERNAL_UPDATE_ROOT = childRoot;
    const runCase = CASES[caseName];
    if (!runCase) throw new Error(`unknown case: ${caseName}`);
    const mod = await import("./update-interrupt");
    await runCase(mod);
    console.log(`CASE OK ${caseName}`);
  } catch (error) {
    console.error(`CASE FAIL ${caseName}: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  } finally {
    // 실패해도 자기 임시 root를 지우고 env를 되돌린다.
    if (savedRoot === undefined) delete process.env.CUELO_EXTERNAL_UPDATE_ROOT;
    else process.env.CUELO_EXTERNAL_UPDATE_ROOT = savedRoot;
    rmSync(childRoot, { recursive: true, force: true });
  }
} else {
  // 부모: 케이스마다 자식 프로세스 하나. 이 프로세스는 mock을 등록하지 않으므로 다른 테스트의
  // real export를 오염시키지 않는다.
  for (const caseName of CASE_NAMES) {
    test(caseName, () => {
      const result = spawnSync(process.execPath, ["run", import.meta.path], {
        env: { ...process.env, UPDATE_INTERRUPT_CASE: caseName },
        encoding: "utf8",
        timeout: 60_000,
      });
      const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
      const ok = result.status === 0 && output.includes(`CASE OK ${caseName}`);
      if (!ok) console.error(output.trim());
      else console.log(`  OK  ${caseName}`);
      expect({ case: caseName, status: result.status, caseOk: output.includes(`CASE OK ${caseName}`) })
        .toEqual({ case: caseName, status: 0, caseOk: true });
    });
  }
}
