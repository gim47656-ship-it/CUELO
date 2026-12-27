import { policy, StreamRuntime, Sync } from "./native/agent";
import { hostInfo, maintenanceState, PROTOCOL_VERSION, serverVersion, type HostInfo, type MaintenanceState } from "./client-contract";
import { liveSessionStates, type LiveSessionState } from "./inbox";
import { subscribeUpdateMaintenance } from "./maintenance-heartbeat";
import { sessionChanges } from "./native/runs.rules";
import { subscribeRunningChange } from "./rpc/registry";
import { createSseStream } from "./rpc/sse";

export const KEEPALIVE_MS = 25_000;

export type SessionChangeKind = "started" | "stopped" | "waiting" | "waiting_cleared" | "error";

interface LiveSessionIds {
  runningSessionIds: string[];
  waitingSessionIds: string[];
  waitingCount: number;
  ts: number;
}

export interface GlobalSnapshotEvent extends LiveSessionIds {
  protocolVersion: number;
  serverVersion: string;
  maintenance: MaintenanceState;
  host: HostInfo;
}

export interface SessionChangedEvent extends LiveSessionIds {
  sessionId: string;
  kind: SessionChangeKind;
  running: boolean;
  waiting: boolean;
  pendingUiCount: number;
}

const IDLE: LiveSessionState = { running: false, pendingUiCount: 0 };

const kinds: SessionChangeKind[] = ["started", "waiting", "waiting_cleared", "stopped", "error"];

export interface SessionChange {
  sessionId: string;
  kind: SessionChangeKind;
  before: LiveSessionState;
  after: LiveSessionState;
}

/**
 * Calls `onChanges` with what changed whenever any session starts, stops, waits, stops waiting or fails.
 * `states` is the state the first change is measured from.
 */
export function watchSessionChanges(
  onChanges: (changes: SessionChange[], states: Map<string, LiveSessionState>) => void,
): { states: Map<string, LiveSessionState>; stop: () => void } {
  const initial = liveSessionStates();
  const observer = new StreamRuntime();
  let states = initial;
  const stop = subscribeRunningChange((failedSessionId) => {
    const previous = states;
    states = liveSessionStates();
    const changes: SessionChange[] = [];
    const ids: string[] = [];
    const enqueue = (id: string, flags: number) => {
      if (flags) observer.change(ids.push(id) - 1, flags);
    };
    const observe = (id: string, before: LiveSessionState, after: LiveSessionState) => {
      enqueue(id, policy(sessionChanges(+before.running, +after.running, before.pendingUiCount, after.pendingUiCount)));
    };
    for (const [id, before] of previous) observe(id, before, states.get(id) ?? IDLE);
    for (const [id, after] of states) if (!previous.has(id)) observe(id, IDLE, after);
    if (failedSessionId) enqueue(failedSessionId, 16);
    for (let effect = observer.nextChange(); effect; effect = observer.nextChange()) {
      const sessionId = ids[effect >>> 3];
      changes.push({
        sessionId, kind: kinds[(effect & 7) - 1],
        before: previous.get(sessionId) ?? IDLE, after: states.get(sessionId) ?? IDLE,
      });
    }
    if (changes.length > 0) onChanges(changes, states);
  });
  return { states: initial, stop() { stop(); observer.release(); } };
}

function liveIds(states: Map<string, LiveSessionState>): LiveSessionIds {
  const runningSessionIds: string[] = [];
  const waitingSessionIds: string[] = [];
  for (const [id, state] of states) {
    if (state.running) runningSessionIds.push(id);
    if (state.pendingUiCount > 0) waitingSessionIds.push(id);
  }
  return { runningSessionIds, waitingSessionIds, waitingCount: waitingSessionIds.length, ts: Date.now() };
}

/** Every session's lifecycle on this host, plus update and restart notices, as one SSE stream. */
export function createGlobalEventStream(signal: AbortSignal): ReadableStream<Uint8Array> {
  return createSseStream(signal, {
    start(sse) {
      const send = (event: string, data: unknown) => sse.send(data, `event: ${event}\n`);
      // The snapshot and both subscriptions happen in one synchronous step, so no change falls between them.
      const sessions = watchSessionChanges((changes, states) => {
        const ids = liveIds(states);
        for (const { sessionId, kind, after } of changes) {
          send("session_changed", {
            sessionId, kind, running: after.running, waiting: after.pendingUiCount > 0, pendingUiCount: after.pendingUiCount, ...ids,
          } satisfies SessionChangedEvent);
        }
      });
      sse.onClose(sessions.stop);
      const maintenance = maintenanceState();
      const observe = (state: MaintenanceState) => sse.stream.sync(Sync.Maintenance, `${+state.active}:${state.phase}`);
      observe(maintenance);
      send("snapshot", {
        protocolVersion: PROTOCOL_VERSION,
        serverVersion: serverVersion(),
        maintenance,
        host: hostInfo(),
        ...liveIds(sessions.states),
      } satisfies GlobalSnapshotEvent);

      const setMaintenance = (next: MaintenanceState) => {
        if (observe(next)) send("maintenance", next);
      };
      sse.onClose(subscribeUpdateMaintenance(
        (block) => setMaintenance(maintenanceState(block)),
        () => setMaintenance(maintenanceState(null)),
      ));
      sse.onServerStop(() => setMaintenance({ active: true, phase: "RESTARTING", ts: Date.now() }));

      const keepalive = setInterval(() => sse.heartbeat(" keepalive"), KEEPALIVE_MS);
      sse.onClose(() => clearInterval(keepalive));
    },
  });
}
