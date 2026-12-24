import { hostInfo, maintenanceState, PROTOCOL_VERSION, serverVersion, type HostInfo, type MaintenanceState } from "./client-contract";
import { liveSessionStates, type LiveSessionState } from "./inbox";
import { subscribeUpdateMaintenance } from "./maintenance-heartbeat";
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
  const kinds: SessionChangeKind[] = [];
  if (!before.running && after.running) kinds.push("started");
  if (before.pendingUiCount !== after.pendingUiCount) kinds.push(after.pendingUiCount > 0 ? "waiting" : "waiting_cleared");
  if (before.running && !after.running) kinds.push("stopped");
  return kinds;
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
      let states = liveSessionStates();
      let maintenance = maintenanceState();
      send("snapshot", {
        protocolVersion: PROTOCOL_VERSION,
        serverVersion: serverVersion(),
        maintenance,
        host: hostInfo(),
        ...liveIds(states),
      } satisfies GlobalSnapshotEvent);

      const changed = (sessionId: string, kind: SessionChangeKind, ids: LiveSessionIds) => {
        const state = states.get(sessionId) ?? IDLE;
        send("session_changed", {
          sessionId, kind, running: state.running, waiting: state.pendingUiCount > 0, pendingUiCount: state.pendingUiCount, ...ids,
        } satisfies SessionChangedEvent);
      };
      sse.onClose(subscribeRunningChange((failedSessionId) => {
        const before = states;
        states = liveSessionStates();
        const ids = liveIds(states);
        for (const id of new Set([...before.keys(), ...states.keys()])) {
          for (const kind of changeKinds(before.get(id) ?? IDLE, states.get(id) ?? IDLE)) changed(id, kind, ids);
        }
        if (failedSessionId) changed(failedSessionId, "error", ids);
      }));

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
