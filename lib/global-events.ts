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

function changeKinds(before: LiveSessionState, after: LiveSessionState): SessionChangeKind[] {
  const flags = sessionChanges(+before.running, +after.running, before.pendingUiCount, after.pendingUiCount)
    ?? ((before.running === after.running ? 0 : after.running ? 1 : 8)
      | (before.pendingUiCount === after.pendingUiCount ? 0 : after.pendingUiCount > 0 ? 2 : 4));
  const kinds: SessionChangeKind[] = [];
  if (flags & 1) kinds.push("started");
  if (flags & 2) kinds.push("waiting");
  if (flags & 4) kinds.push("waiting_cleared");
  if (flags & 8) kinds.push("stopped");
  return kinds;
}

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
  let states = initial;
  const stop = subscribeRunningChange((failedSessionId) => {
    const previous = states;
    states = liveSessionStates();
    const changes: SessionChange[] = [];
    for (const sessionId of new Set([...previous.keys(), ...states.keys()])) {
      const before = previous.get(sessionId) ?? IDLE;
      const after = states.get(sessionId) ?? IDLE;
      for (const kind of changeKinds(before, after)) changes.push({ sessionId, kind, before, after });
    }
    if (failedSessionId) {
      const after = states.get(failedSessionId) ?? IDLE;
      changes.push({ sessionId: failedSessionId, kind: "error", before: previous.get(failedSessionId) ?? IDLE, after });
    }
    if (changes.length > 0) onChanges(changes, states);
  });
  return { states: initial, stop };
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
      let maintenance = maintenanceState();
      send("snapshot", {
        protocolVersion: PROTOCOL_VERSION,
        serverVersion: serverVersion(),
        maintenance,
        host: hostInfo(),
        ...liveIds(sessions.states),
      } satisfies GlobalSnapshotEvent);

      const setMaintenance = (next: MaintenanceState) => {
        if (next.active === maintenance.active && next.phase === maintenance.phase) return;
        maintenance = next;
        send("maintenance", next);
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
