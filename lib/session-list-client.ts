import type { SessionInfo } from "./types";
import { takeOpeningRead } from "./startup-reads";

type List = { sessions: SessionInfo[]; runningSessionIds?: string[] };
export type SessionListSnapshot = List & {
  key: string;
  complete: boolean;
  pending: boolean;
  error: string | null;
};
export const initialSessionList: SessionListSnapshot = {
  key: "", sessions: [], complete: false, pending: true, error: null,
};

async function fetchList(query: string, timeout: number): Promise<List & { partial?: boolean }> {
  const path = `/api/sessions${query}`;
  const opening = query === "?recent=1" ? takeOpeningRead(path) : undefined;
  const response = (opening && await opening) ?? await fetch(path, { cache: "no-store", signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = await response.json();
  if (!Array.isArray(data?.sessions) || (data.partial && query !== "?recent=1")
    || data.sessions.some((s: SessionInfo) => typeof s?.id !== "string" || typeof s.modified !== "string")
    || (data.runningSessionIds !== undefined && !Array.isArray(data.runningSessionIds))) {
    throw new Error("Invalid session census");
  }
  return { sessions: data.sessions, runningSessionIds: data.runningSessionIds, partial: data.partial };
}

/** One per shell. Only the latest request can publish, including after a manual refresh or deletion. */
export function createSessionListClient(publish: (snapshot: SessionListSnapshot) => void) {
  let snapshot = initialSessionList;
  let generation = 0;
  let refreshKey: number | undefined;
  let pending: Promise<void> | undefined;
  function update(change: Partial<SessionListSnapshot>) {
    snapshot = { ...snapshot, ...change };
    publish(snapshot);
  }

  async function read(request: number, startup: boolean, force: boolean) {
    try {
      if (startup) {
        // The preview is optional. A slow or incompatible server must not strand the full list.
        const recent = await fetchList("?recent=1", 3000).catch(() => null);
        if (request !== generation) return;
        if (recent) {
          const complete = !recent.partial;
          update({ ...recent, complete, pending: !complete });
          if (complete) return;
        }
      }
      const full = await fetchList(force ? "?force=1" : "", 30000);
      if (request === generation) update({ ...full, complete: true, pending: false });
    } catch (error) {
      if (request === generation) update({ pending: false, error: String(error) });
    }
  }

  function load(startup: boolean, force: boolean) {
    update({ pending: true, complete: false, error: null });
    pending = read(++generation, startup, force);
    return pending;
  }

  function select(key: string, refresh: number, restored: boolean) {
    if (key === snapshot.key) return;
    const startup = refreshKey === undefined;
    const changed = refreshKey !== refresh;
    refreshKey = refresh;
    snapshot = { ...snapshot, key };
    if (startup || changed || snapshot.error) void load(startup, !startup && changed);
    else if (restored) publish(snapshot);
  }

  async function currentSessions() {
    while (snapshot.pending && pending) await pending;
    return snapshot.complete ? snapshot.sessions : null;
  }

  return { select, currentSessions, refresh: (force = false) => load(false, force) };
}

export type SessionList = SessionListSnapshot & { refresh: ReturnType<typeof createSessionListClient>["refresh"] };
