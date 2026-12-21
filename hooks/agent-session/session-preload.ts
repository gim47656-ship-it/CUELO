import type { AgentStateResponse, SessionData } from "./types";

// Only client event handlers and effects populate this cache. Never cache live agent state.
const recent = new Map<string, SessionData>();
const capacity = 6;

export function forgetSession(id: string) {
  recent.delete(id);
}

export function rememberSession(seed: SessionSeed) {
  const data = seed.preload ? { ...seed } : seed;
  if (data.preload) delete data.preload;
  recent.delete(data.sessionId);
  recent.set(data.sessionId, data);
  if (recent.size > capacity) recent.delete(recent.keys().next().value!);
}

export type SessionSeed = SessionData & {
  preload?: { state: Promise<Awaited<ReturnType<typeof fetchAgentState>> | null>; stale: boolean };
};

export async function fetchAgentState(id: string, signal?: AbortSignal) {
  const response = await fetch(`/api/sessions/${encodeURIComponent(id)}/state`, { cache: "no-store", signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.json() as { running: boolean; state?: AgentStateResponse };
}

export function preloadSession(id: string, signal: AbortSignal): SessionSeed | Promise<SessionSeed> {
  const url = `/api/sessions/${encodeURIComponent(id)}`;
  const options = { cache: "no-store", signal } as const;
  // A failed speculative read is retried by the normal mount path. Attach the
  // rejection handler now, even if the user abandons this selection.
  const state = fetchAgentState(id, signal).catch(() => null);
  const cached = recent.get(id);
  if (cached) {
    rememberSession(cached);
    return { ...cached, preload: { state, stale: true } };
  }
  return fetch(`${url}?deferThinking=1&deferMedia=1&omitBashTrace=1`, options).then(async response => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data: SessionData = await response.json();
    if (data.sessionId !== id) throw new Error("Session preload returned the wrong session");
    return { ...data, preload: { state, stale: false } };
  });
}
