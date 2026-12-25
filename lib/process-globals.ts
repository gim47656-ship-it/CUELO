/**
 * Process-wide singletons kept on `globalThis` so Next's split bundles and dev hot reloads share one copy.
 * Declarations for the session, session-reader, sidechat, usage and update-maintenance modules live here;
 * the modules keep their lazy creation logic through `processGlobal`.
 */
import type { SessionManager } from "@oh-my-pi/pi-coding-agent";
import type { ListenerHandover, NewSessionRequestEntry } from "./rpc/registry";
import type { AgentSessionWrapper } from "./rpc/wrapper";
import type { SessionActivityTimes } from "./session-reader";
import type { UpdateMutationBlock } from "./update-maintenance";
import type { SessionInfo } from "./types";
import type { SidechatService } from "./services/sidechat-runtime";

declare global {
  // rpc-manager: session registry
  var __ompSessions: Map<string, AgentSessionWrapper> | undefined;
  var __ompStartLocks: Map<string, Promise<{ session: AgentSessionWrapper; realSessionId: string }>> | undefined;
  var __ompStartingSessionCwds: Map<string, number> | undefined;
  // 삭제가 진행 중인 세션 id. 프로세스 메모리에만 존재하고 삭제가 끝나거나
  // 실패하면 즉시 비워진다(영속 tombstone이 아니다).
  var __ompClosingSessionIds: Set<string> | undefined;
  // Transcript managers of closed sessions whose SDK teardown can still write, with their session ids.
  var __ompClosingTranscripts: Map<SessionManager, string> | undefined;
  // 새 세션 생성 요청의 멱등 키(createRequestId) → 그 요청이 시작한 세션.
  var __ompNewSessionRequests: Map<string, NewSessionRequestEntry> | undefined;
  // 삭제 중인 worktree의 canonical 경로. 그 아래 cwd로는 새 세션을 띄우지 않는다.
  var __ompRemovingWorktrees: Set<string> | undefined;
  // Plugin Lab restart: session id → stopped wrapper whose open event streams the next start adopts.
  var __cueloLabListenerHandovers: Map<string, ListenerHandover> | undefined;

  // Open event streams, ended together when the server is asked to stop.
  var __cueloSseStreams: { ends: Set<() => void>; stopping: boolean } | undefined;

  // session-reader caches
  var __ompSessionActivityCache: Map<string, { mtimeMs: number; size: number; activity: SessionActivityTimes }> | undefined;
  var __ompSessionFirstMessageCache: Map<string, { mtimeMs: number; size: number; text: string | null }> | undefined;
  var __ompSessionPathCache: Map<string, string> | undefined;
  var __ompPathToSessionIdCache: Map<string, string> | undefined;
  var __ompSessionListPromise: Promise<SessionInfo[]> | undefined;
  var __ompSessionListPromiseGeneration: number | undefined;
  var __ompSessionListGeneration: number | undefined;
  var __ompSessionListCache: { data: SessionInfo[]; ts: number } | undefined;

  // services
  var __cueloSidechatService: SidechatService | undefined;
  var __cueloSidechatSweep: ReturnType<typeof setInterval> | undefined;
  var __cueloUsageBackground: { stop: () => void } | undefined;
  /** `/usage` for code running in this process (the agent extensions' quota reader). */
  var __cueloReadUsage: (() => Promise<{ status: number; body: string }>) | undefined;

  // update-maintenance
  // Next 번들이 모듈을 나눠 읽어도 한 서버 프로세스는 하나의 식별만 갖는다.
  var __cueloRuntimeServer: { origin: string; startedAtMs: number } | undefined;
  var __cueloUpdateTurnAdmissionError: (new (maintenance: UpdateMutationBlock) => Error & { readonly maintenance: UpdateMutationBlock }) | undefined;
  // The update drain that is stopping this process's sessions; no new turn opens until that update ends.
  var __cueloUpdateTurnFence: { interruptId: string; excluded: ReadonlySet<string> } | undefined;
  var __cueloRuntimeLinuxIdentity: { bootId: string; startTicks: number } | null | undefined;
}

type GlobalKey = Extract<keyof typeof globalThis, `__${string}`>;

/** Lazily create the `globalThis[key]` object on first use and return the shared instance. */
export function processGlobal<K extends GlobalKey>(key: K, create: () => NonNullable<(typeof globalThis)[K]>): NonNullable<(typeof globalThis)[K]> {
  const existing = globalThis[key];
  if (existing !== undefined && existing !== null) return existing as NonNullable<(typeof globalThis)[K]>;
  const created = create();
  (globalThis as Record<string, unknown>)[key] = created;
  return created;
}
