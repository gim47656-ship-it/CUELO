import { SessionRegistry } from "../native/agent";
import { readColdTransiently } from "@oh-my-pi/pi-coding-agent/session/cold-store";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { existsSync } from "fs";
import { getDocumentPromptUserMessage } from "../document-attachments";
import { canonicalProjectKey, isPathWithinRoots } from "../path-security";
import { processGlobal } from "../process-globals";
import { sessionEntryActivityMs } from "../session-activity";
import { recordRuntimeActivity } from "../update-maintenance";
import { SessionInfo, SessionMessageEntry } from "../types";
import type { EventListener } from "./events";
import { backgroundJobManagerOf } from "./job-manager";
import { AgentSessionWrapper } from "./wrapper";

export type ListenerHandover = { from: AgentSessionWrapper; keepAlive: ReadonlySet<EventListener> };

export function getListenerHandovers(): Map<string, ListenerHandover> {
  return processGlobal("__cueloLabListenerHandovers", () => new Map());
}

export function getRegistry(): Map<string, AgentSessionWrapper> {
  return processGlobal("__ompSessions", () => {
    // Look the map up when the handler runs: tests and hot reload can replace it.
    const cleanup = () => globalThis.__ompSessions?.forEach((s) => s.destroy("process-exit"));
    process.once("exit", cleanup);
    process.once("SIGINT", cleanup);
    process.once("SIGTERM", cleanup);
    return new SessionRegistry<AgentSessionWrapper>();
  });
}

export function getLocks(): Map<string, Promise<{ session: AgentSessionWrapper; realSessionId: string }>> {
  return processGlobal("__ompStartLocks", () => new SessionRegistry());
}

export function getClosingSessionIds(): Set<string> {
  return processGlobal("__ompClosingSessionIds", () => new Set());
}

/**
 * 보호된 세션 삭제의 시작점. 살아 있는 래퍼에는 닫힘을 예약해 새 명령을 막고,
 * 동시에 같은 id의 재기동(startRpcSession)도 막는다. 삭제 중에 이미 시작 중이던
 * 기동은 closeSessionForDeletion()이 기다리는 동안 등록 직전에 다시 검사되어 취소되므로,
 * 삭제된 파일 위에 세션이 남지 않는다.
 *
 * 예약은 한 번에 한 주인만 가진다. 이미 다른 삭제가 이 id를 잡고 있으면
 * reserved:false다. 그러지 않으면 먼저 끝난 쪽의 release가 아직 파일을 지우는
 * 중인 다른 삭제의 보호를 걷어내 버린다.
 * `onlyWhenIdle`이면 실행 중인 세션도 예약하지 않고 reserved:false를 돌려준다.
 * release는 성공·실패 어느 쪽이든 삭제가 끝난 뒤 반드시 호출하며, 자기 예약만
 * 푼다(중복 호출은 무시).
 */
export function beginGuardedSessionDeletion(
  sessionId: string,
  { onlyWhenIdle = false }: { onlyWhenIdle?: boolean } = {},
): { reserved: boolean; release: () => void } {
  const closing = getClosingSessionIds();
  if (closing.has(sessionId)) return { reserved: false, release: () => {} };

  const session = getRegistry().get(sessionId);
  const running = session
    ? !session.beginClose({ onlyWhenIdle })
    : onlyWhenIdle && getRunningRpcSessionIds().includes(sessionId);
  if (running) return { reserved: false, release: () => {} };

  closing.add(sessionId);
  let released = false;
  return {
    reserved: true,
    release: () => {
      if (released) return;
      released = true;
      closing.delete(sessionId);
      session?.cancelClose();
    },
  };
}

/** Transcript managers of closed sessions whose SDK teardown is still running, with their session ids. */
function getClosingTranscripts(): Map<SessionManager, string> {
  return processGlobal("__ompClosingTranscripts", () => new Map());
}

/**
 * Closing a wrapper does not wait for the SDK teardown, which can take seconds and still writes the
 * transcript. Remember its manager until the teardown settles, so a deletion can stop those writes.
 */
export function trackSessionTeardown(sessionId: string, manager: SessionManager, teardown: unknown): void {
  const closing = getClosingTranscripts();
  closing.set(manager, sessionId);
  void Promise.resolve(teardown).finally(() => closing.delete(manager));
}

/**
 * Closes a session reserved by beginGuardedSessionDeletion() so that its file can be removed for good.
 * The SDK takes a missing transcript for an outside deletion and writes the whole file again, so every
 * manager that could still write it is sealed first: later writes are dropped, running ones are awaited.
 */
export async function closeSessionForDeletion(sessionId: string): Promise<void> {
  // A start already under way sees the reservation when it registers, and then closes what it opened.
  await getLocks().get(sessionId)?.catch(() => {});
  await getRegistry().get(sessionId)?.shutdown("session-deleted");
  for (const [manager, id] of getClosingTranscripts()) {
    if (id !== sessionId) continue;
    manager.seal();
    // close() finishes its work and then reports an earlier failed write. That must not block the deletion:
    // a full disk is when transcripts get deleted, and this one's last lines go away with it.
    await manager.close().catch((error) => {
      console.error(`[cuelo] transcript of deleted session ${sessionId} had an unsaved write:`, error);
    });
  }
}

function getStartingSessionCwds(): Map<string, number> {
  return processGlobal("__ompStartingSessionCwds", () => new Map());
}

export function trackStartingSession(cwd: string): () => void {
  const startingCwds = getStartingSessionCwds();
  // 신뢰 저장소와 같은 키여야 신뢰 적용이 시작 중인 세션을 정확히 기다린다.
  const key = canonicalProjectKey(cwd);
  startingCwds.set(key, (startingCwds.get(key) ?? 0) + 1);
  return () => {
    const remaining = (startingCwds.get(key) ?? 1) - 1;
    if (remaining > 0) startingCwds.set(key, remaining);
    else startingCwds.delete(key);
  };
}

export function getRemovingWorktrees(): Set<string> {
  return processGlobal("__ompRemovingWorktrees", () => new Set());
}

/**
 * worktree 삭제를 예약한다. 그 경로 아래에 아직 잃을 작업이 있는 세션(`isSafelyIdle()`이 아닌 세션:
 * 턴·Maker·background job·배달 대기·active goal)이나 시작 중인 세션이 있으면 예약하지 않고 그 목록을
 * 돌려준다. 예약이 걸린 동안 `startRpcSession()`은 그 아래 cwd로 세션을 띄우지 않는다. 확인과 예약이
 * 같은 동기 구간이라 세션 시작과 삭제가 겹쳐도 둘 중 하나만 진행된다.
 */
export function reserveWorktreeRemoval(worktreePath: string): { busy: string[]; release: () => void } {
  const key = canonicalProjectKey(worktreePath);
  const root = new Set([key]);
  const busy: string[] = [];
  for (const [sessionId, session] of getRegistry()) {
    if (session.isAlive() && !session.isSafelyIdle() && isPathWithinRoots(canonicalProjectKey(session.cwd), root)) {
      busy.push(session.sessionId || sessionId);
    }
  }
  for (const startingKey of getStartingSessionCwds().keys()) {
    if (isPathWithinRoots(startingKey, root)) busy.push(`starting:${startingKey}`);
  }
  if (busy.length > 0) return { busy, release: () => {} };
  const removing = getRemovingWorktrees();
  removing.add(key);
  let released = false;
  return {
    busy,
    release: () => {
      if (released) return;
      released = true;
      removing.delete(key);
    },
  };
}

export function getRpcSession(sessionId: string): AgentSessionWrapper | undefined {
  return getRegistry().get(sessionId);
}

export type SessionStartWatcher = (session: AgentSessionWrapper) => void;

function getSessionStartWatchers(): Map<string, Set<SessionStartWatcher>> {
  return processGlobal("__cueloSessionStartWatchers", () => new Map());
}

/** Calls `watcher` each time a wrapper for `sessionId` is registered, before it can emit a run event. */
export function watchRpcSessionStart(sessionId: string, watcher: SessionStartWatcher): () => void {
  const watchers = getSessionStartWatchers();
  let set = watchers.get(sessionId);
  if (!set) watchers.set(sessionId, set = new Set());
  set.add(watcher);
  return () => {
    const current = watchers.get(sessionId);
    if (!current?.delete(watcher) || current.size) return;
    watchers.delete(sessionId);
  };
}

export function notifyRpcSessionStarted(sessionId: string, session: AgentSessionWrapper): void {
  const set = getSessionStartWatchers().get(sessionId);
  if (!set) return;
  for (const watcher of [...set]) {
    try { watcher(session); } catch (error) { console.error("[pi-web] session start watcher failed", error); }
  }
}

function runtimeMessageText(entry: SessionMessageEntry): string {
  const { message } = entry;
  if (message.role === "bashExecution") return "";
  const content = readColdTransiently(() => message.content);
  const text = typeof content === "string"
    ? content
    : content
      .map((block) => block.type === "text" ? block.text : "")
      .filter(Boolean)
      .join(" ");
  return getDocumentPromptUserMessage(text);
}

/**
 * Return live sessions that should be visible in the session list. Pi delays
 * the first JSONL flush until an assistant message exists, so an accepted new
 * prompt must temporarily be described from its in-memory SessionManager.
 */
export function getRpcSessionInfos(): SessionInfo[] {
  const sessions: SessionInfo[] = [];
  for (const session of getRegistry().values()) {
    if (!session.isAlive()) continue;

    const manager = session.inner.sessionManager;
    const header = manager.getHeader();
    const entries = manager.getEntries() as unknown as Array<
      { type: string; timestamp: string } | SessionMessageEntry
    >;
    const messages = entries.filter((entry): entry is SessionMessageEntry => entry.type === "message");
    const firstUserMessage = messages.find((entry) => entry.message.role === "user");
    const sessionFile = manager.getSessionFile() ?? session.sessionFile;
    const persisted = Boolean(sessionFile && existsSync(sessionFile));

    // An ensure_session call creates an idle, empty runtime while the composer
    // loads commands. Do not leak it into history before a prompt is accepted.
    if (!persisted && (!session.isRunning() || !firstUserMessage)) continue;

    const created = header?.timestamp
      ?? entries[0]?.timestamp
      ?? new Date().toISOString();
    const headerTimestamp = new Date(created).getTime();
    // Same rule as the disk listing: the last appended activity, never before the session's creation.
    const lastEntry = entries.findLast((entry) => sessionEntryActivityMs(entry) !== null);
    const lastActivityMs = Math.max(Number.isNaN(headerTimestamp) ? 0 : headerTimestamp, (lastEntry && sessionEntryActivityMs(lastEntry)) ?? 0) || Date.now();

    sessions.push({
      path: sessionFile ?? "",
      id: header?.id ?? session.sessionId,
      cwd: header?.cwd ?? session.cwd,
      name: manager.getSessionName(),
      created,
      modified: new Date(lastActivityMs).toISOString(),
      messageCount: messages.length,
      firstMessage: firstUserMessage ? runtimeMessageText(firstUserMessage) || "(no messages)" : "(no messages)",
      transient: !persisted,
    });
  }
  return sessions;
}

export function getRunningRpcSessionIds(): string[] {
  const ids = new Set<string>();
  for (const [sessionId, session] of getRegistry()) {
    if (session.isRunning()) ids.add(session.sessionId || sessionId);
  }
  return [...ids];
}

/** Sessions an update drain must stop: running ones and those about to open their next turn on their own. */
export function getDrainableRpcSessionIds(): string[] {
  const ids = new Set<string>();
  for (const [sessionId, session] of getRegistry()) {
    if (session.isRunning() || session.willContinue()) ids.add(session.sessionId || sessionId);
  }
  return [...ids];
}

/** Sessions with an open dialog, running or not. An update drain closes these dialogs before its ack. */
export function getDialogRpcSessionIds(): string[] {
  const ids = new Set<string>();
  for (const [sessionId, session] of getRegistry()) {
    if (session.hasOpenDialog()) ids.add(session.sessionId || sessionId);
  }
  return [...ids];
}

/** Read-only checkout use, including idle live conversations and actual worker/job directories. */
export function getLiveSessionWorktreeUses(): Array<{ id: string; cwd: string }> {
  const uses: Array<{ id: string; cwd: string }> = [];
  for (const [id, session] of getRegistry()) {
    if (!session.isAlive()) continue;
    uses.push({ id: session.sessionId || id, cwd: session.cwd });
    for (const raw of backgroundJobManagerOf(session.inner)?.getRunningJobs() ?? []) {
      const job = raw as { id?: string; process?: { cwd?: string }; cwd?: string; ownerId?: string };
      const owner = job.ownerId ? AgentRegistry.global().get(job.ownerId)?.session : undefined;
      uses.push({ id: job.id ?? id, cwd: job.process?.cwd ?? job.cwd ?? owner?.sessionManager.getCwd() ?? session.cwd });
    }
  }
  for (const agent of AgentRegistry.global().list()) {
    if (agent.kind !== "sub" || !AgentRegistry.global().isRunning(agent)) continue;
    const parent = agent.parentId ? AgentRegistry.global().get(agent.parentId)?.session : undefined;
    const cwd = agent.session?.sessionManager.getCwd() ?? parent?.sessionManager.getCwd();
    if (cwd) uses.push({ id: agent.id, cwd });
  }
  for (const cwd of getStartingSessionCwds().keys()) uses.push({ id: `starting:${cwd}`, cwd });
  return uses;
}

/** 사람 답(ask·승인 등 확장 UI)을 기다리며 멈춘 세션. 사이드바 「확인할 결과」와 업데이트 영수증이 쓴다. */
export function getWaitingRpcSessionIds(): string[] {
  const ids = new Set<string>();
  for (const [sessionId, session] of getRegistry()) {
    if (session.isWaitingForUser()) ids.add(session.sessionId || sessionId);
  }
  return [...ids];
}

export type RunningChangeListener = (failedSessionId?: string) => void;

function getRunningChangeListeners(): Set<RunningChangeListener> {
  return processGlobal("__cueloRunningChangeListeners", () => new Set());
}

/** Calls `listener` on every running or waiting state change of any session, and with the session's id when a run fails. */
export function subscribeRunningChange(listener: RunningChangeListener): () => void {
  const listeners = getRunningChangeListeners();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function callRunningChangeListeners(failedSessionId?: string): void {
  for (const listener of [...getRunningChangeListeners()]) {
    try { listener(failedSessionId); } catch (error) { console.error("[cuelo] running change listener failed", error); }
  }
}

/** A session's run ended in an error. */
export function notifySessionFailed(sessionId: string): void {
  callRunningChangeListeners(sessionId);
}

declare global {
  // Host-wide event streams (lib/global-events.ts).
  var __cueloRunningChangeListeners: Set<RunningChangeListener> | undefined;
  // Deferred progress notification, shared so any bundle's immediate notification absorbs it.
  var __cueloDeferredRunningChange: ReturnType<typeof setTimeout> | undefined;
  // Passive event streams waiting for a session id to start (or restart).
  var __cueloSessionStartWatchers: Map<string, Set<SessionStartWatcher>> | undefined;
}

/** 실행 중인 세션 목록을 업데이트·롤백 복구용 영수증에 기록한다. 미뤄 둔 알림도 이 호출로 함께 처리한다. */
export function notifyRunningChange(): void {
  if (globalThis.__cueloDeferredRunningChange !== undefined) {
    clearTimeout(globalThis.__cueloDeferredRunningChange);
    globalThis.__cueloDeferredRunningChange = undefined;
  }
  callRunningChangeListeners();
  const running = getRunningRpcSessionIds();
  const restrictTools: Record<string, readonly string[]> = {};
  for (const sessionId of running) {
    const tools = getRpcSession(sessionId)?.restrictTools;
    if (tools !== undefined) restrictTools[sessionId] = tools;
  }
  recordRuntimeActivity(running, getWaitingRpcSessionIds(), restrictTools);
}

/**
 * 잦은 진행 프레임용. 같은 틱에 몰린 알림을 다음 타이머 한 번으로 모은다. 그때의 현재 상태를 읽으므로 마지막 상태가 남는다.
 * 상태 경계(lifecycle·종료·drain 등)는 `notifyRunningChange`를 바로 부르고, 그 호출이 미뤄 둔 알림을 흡수한다.
 */
export function scheduleRunningChange(): void {
  globalThis.__cueloDeferredRunningChange ??= setTimeout(notifyRunningChange, 0);
}

export type NewSessionRequestEntry = {
  starting: Promise<{ session: AgentSessionWrapper; realSessionId: string }>;
  expiresAt: number;
};

// 래퍼의 idle 종료(10분)와 같은 길이. 그 뒤에는 키가 가리킬 살아 있는 세션이 없다.
export const NEW_SESSION_REQUEST_TTL_MS = 10 * 60 * 1000;

export function getNewSessionRequests(): Map<string, NewSessionRequestEntry> {
  return processGlobal("__ompNewSessionRequests", () => new SessionRegistry());
}
