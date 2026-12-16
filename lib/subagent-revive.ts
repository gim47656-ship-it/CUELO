/**
 * Cold revive of subagents after a CUELO restart.
 *
 * omp persists every subagent transcript under its root session's artifact
 * directory (`<root>.jsonl` → `<root>/…/<child>.jsonl`). After a restart, a
 * Main `write agent://<child>` restores that child as a `parked` ref and asks
 * `AgentLifecycleManager.ensureLive` to revive it, which needs a persisted
 * reviver factory. The omp CLI installs one bound to its single top-level
 * session (`main.ts`); CUELO runs many top-level sessions in one process, so a
 * factory bound to one of them would revive another session's child inside the
 * wrong cwd, artifacts and extension policy. The dispatcher below picks the
 * owning root from the child's transcript path — the same containment rule
 * omp's roster uses — and delegates to that root's own factory. A child whose
 * root is not open in this process is left transcript-only (`history://`).
 */
import path from "node:path";
import { AgentRegistry, type AgentRegistryApi, type AgentRef } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import {
  AgentLifecycleManager,
  type PersistedSubagentReviverFactory,
} from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";

type Revivers = Map<string, PersistedSubagentReviverFactory>;
/** root transcript → 그 root가 registry에서 쓰는 top-level agent id(`Main`, `Main#3`…). */
type RootAgentIds = Map<string, string>;

declare global {
  // Survives Next.js hot reload like the session registry itself.
  var __cueloRootRevivers: Revivers | undefined;
  var __cueloRootAgentIds: RootAgentIds | undefined;
  var __cueloOwnershipRepairs: WeakMap<AgentRegistryApi, () => void> | undefined;
}

function revivers(): Revivers {
  globalThis.__cueloRootRevivers ??= new Map();
  return globalThis.__cueloRootRevivers;
}

function rootAgentIds(): RootAgentIds {
  globalThis.__cueloRootAgentIds ??= new Map();
  return globalThis.__cueloRootAgentIds;
}

/** The open root session whose artifact directory holds `sessionFile`, if any. */
export function owningRoot(sessionFile: string, roots: Iterable<string>): string | undefined {
  const file = path.resolve(sessionFile);
  for (const root of roots) {
    const resolved = path.resolve(root);
    if (!resolved.endsWith(".jsonl")) continue;
    if (file.startsWith(`${resolved.slice(0, -".jsonl".length)}${path.sep}`)) return root;
  }
  return undefined;
}

/**
 * root가 등록되기 전에 디스크에서 복원한 parked child는 아직 실제 소유 root에 연결되지 않을 수 있다.
 * root가 열릴 때 artifact 디렉터리로 소유권을 확인해 실제 agent id에 연결한다.
 * root artifact 디렉터리 *직속* child만 그 root의 실제 agent id로 고친다. 더 깊은 child의 부모는
 * 이미 child id라 그대로 둔다. 열린 root가 아닌 child는 건드리지 않는다.
 */
export function adoptRestoredChild(ref: AgentRef, agentIds: ReadonlyMap<string, string>): boolean {
  if (!ref.sessionFile) return false;
  const root = owningRoot(ref.sessionFile, agentIds.keys());
  const agentId = root ? agentIds.get(root) : undefined;
  if (!root || !agentId || ref.parentId === agentId) return false;
  const rootDir = path.resolve(root).slice(0, -".jsonl".length);
  if (path.dirname(path.resolve(ref.sessionFile)) !== rootDir) return false;
  ref.parentId = agentId;
  return true;
}

/** Revive through the factory of the root that owns the child's transcript. */
export function createRootDispatchFactory(roots: Revivers): PersistedSubagentReviverFactory {
  return async (ref: AgentRef) => {
    if (!ref.sessionFile) return undefined;
    const root = owningRoot(ref.sessionFile, roots.keys());
    return root ? roots.get(root)!(ref) : undefined;
  };
}

/** registry에 child가 등록될 때마다 소유 root를 바로잡는다. registry당 한 번만 건다. */
function ensureOwnershipRepair(registry: AgentRegistryApi): void {
  const repairs = (globalThis.__cueloOwnershipRepairs ??= new WeakMap());
  if (repairs.has(registry)) return;
  const observed = new WeakSet<NonNullable<AgentRef["session"]>>();
  const agentIds = rootAgentIds();
  repairs.set(registry, registry.onChange((event) => {
    if (event.type === "registered") adoptRestoredChild(event.ref, agentIds);
    // The SDK registers the ref before attaching its session.
    const { ref } = event;
    const session = ref.session;
    if (event.type === "removed" || ref.kind !== "sub" || !session || observed.has(session) ||
        !isLocalAgentSession(session) || !session.subscribe) return;
    observed.add(session);
    session.subscribe((pause) => {
      if (pause.type !== "agent_pause" || !pause.awaiting || !pause.yielded) return;
      const last = pause.messages.at(-1);
      if (last?.role !== "toolResult" || last.toolName !== "yield" || last.isError) return;
      if (registry.get(ref.id)?.session !== session || !session.wakeSources?.queued || !session.queuedIrcSenders().length) return;
      // Terminal yield suppresses the SDK's idle IRC drain. A broadcast queued
      // during yield then holds the run open, but its driver releases peer wakes
      // only after the run ends. Release just our hold to run the SDK drain:
      // the driver's own hold parks peers until the original result is delivered.
      const release = session.holdIrcWakes();
      release();
    });
  }));
}

/**
 * Register a top-level session's reviver factory and (re)install the shared
 * dispatcher. Reinstalling on every registration keeps a replaced global
 * lifecycle manager covered. Returns the unregister function for teardown.
 * `agentId`는 이 root가 registry에서 쓰는 id이며, 이미 복원돼 있던 child도 이때 바로잡는다.
 */
export function registerRootReviver(
  rootSessionFile: string,
  agentId: string,
  factory: PersistedSubagentReviverFactory,
  idleTtlMs: () => number,
  scope: { registry?: AgentRegistryApi; lifecycle?: AgentLifecycleManager } = {},
): () => void {
  const map = revivers();
  const agentIds = rootAgentIds();
  const registry = scope.registry ?? AgentRegistry.global();
  map.set(rootSessionFile, factory);
  agentIds.set(rootSessionFile, agentId);
  ensureOwnershipRepair(registry);
  for (const ref of registry.list()) adoptRestoredChild(ref, agentIds);
  (scope.lifecycle ?? AgentLifecycleManager.global())
    .setPersistedSubagentReviverFactory(createRootDispatchFactory(map), idleTtlMs);
  return () => {
    if (map.get(rootSessionFile) !== factory) return;
    map.delete(rootSessionFile);
    agentIds.delete(rootSessionFile);
  };
}

/**
 * 재시작 없이 살아남은 서버에서, 업데이트 drain이 내린 task child를 디스크 기록으로부터 parked ref로 다시 올린다.
 *
 * drain은 child를 종료 사유로 끊고(`stopBackgroundWorkForDrain`), core는 그 child를 registry에서 내린 채 재시작
 * 뒤의 roster 훑기가 복원하게 둔다. 업데이트가 실패해 프로세스가 그대로면 그 훑기는 다시 돌지 않는다. core는 root마다
 * 한 번 훑은 결과를 걸어 두고 그 훑기가 복원한 ref만 유효성으로 보므로, 훑은 뒤에 태어나 살아 있다가 내려간 child는
 * 빠진다. 2026-11-11 실패한 drain 뒤 세 세션의 `write agent://<id>`가 `Unknown agent`로 실패해 Main이 같은 일을
 * 새 Maker에게 다시 맡겼다. 그 걸쇠를 거치지 않고 같은 훑기를 한 번 돌린다. 훑기는 등록돼 있는 ref를 바꾸지 않는다.
 */
export async function restoreReleasedChildren(rootSessionFile: string, registry: AgentRegistryApi = AgentRegistry.global()): Promise<void> {
  await registerPersistedSubagents(registry, rootSessionFile, { hydrateHistory: false });
}
