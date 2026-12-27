import type { AgentStateResponse, SessionData } from "./types";
import { takeOpeningRead } from "@/lib/startup-reads";

// Only client event handlers and effects populate this cache. Never cache live agent state.
const recent = new Map<string, { data: SessionData; cost: number }>();
/** JSON characters kept in total. Only the newest transcript, which is on screen anyway, may exceed it alone. */
const budget = 32 * 1024 * 1024;
/** Charged for even the smallest transcript, so the budget also bounds their number (128). */
const minimumCost = 256 * 1024;
let kept = 0;

export function forgetSession(id: string) {
  kept -= recent.get(id)?.cost ?? 0;
  recent.delete(id);
}

export function rememberSession(seed: SessionSeed) {
  const data = seed.preload ? { ...seed } : seed;
  if (data.preload) delete data.preload;
  forgetSession(data.sessionId);
  const cost = Math.max(minimumCost, data.chars ?? JSON.stringify(data).length);
  recent.set(data.sessionId, { data, cost });
  kept += cost;
  while (kept > budget && recent.size > 1) {
    // Going around one more conversation than fits, the oldest is always the next one needed.
    // Any of the older half spares most of them, and conversations no longer visited still leave.
    const older = [...recent.keys()].slice(0, Math.ceil((recent.size - 1) / 2));
    forgetSession(older[Math.floor(Math.random() * older.length)]);
  }
}

/** Chat never shows a finished command's bash trace, about half of a tool-heavy session. */
export const TRANSCRIPT_QUERY = "deferThinking=1&deferMedia=1&omitBashTrace=1";

/** `stale`: show it at once, then load the full transcript over it. */
export type SessionSeed = SessionData & {
  preload?: { state: Promise<Awaited<ReturnType<typeof fetchAgentState>> | null>; stale: boolean };
};

export async function fetchAgentState(id: string, signal?: AbortSignal) {
  const response = await fetch(`/api/sessions/${encodeURIComponent(id)}/state`, { cache: "no-store", signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.json() as { running: boolean; state?: AgentStateResponse };
}

async function readTranscript(response: Response, id: string): Promise<SessionData> {
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const text = await response.text();
  const data: SessionData = JSON.parse(text);
  if (data.sessionId !== id) throw new Error("Session response returned the wrong session");
  const etag = response.headers.get("etag");
  return { ...data, chars: text.length, ...(etag ? { etag } : {}) };
}

/** The full transcript, or null when the session is gone. An unchanged recent one is confirmed instead of downloaded. */
export async function fetchTranscript(id: string, signal?: AbortSignal): Promise<SessionData | null> {
  const held = recent.get(id)?.data;
  const response = await fetch(`/api/sessions/${encodeURIComponent(id)}?${TRANSCRIPT_QUERY}`, {
    signal,
    ...(held?.etag ? { headers: { "If-None-Match": held.etag } } : {}),
  });
  if (held && response.status === 304) return held;
  return response.status === 404 ? null : readTranscript(response, id);
}

async function fetchBriefTranscript(id: string, signal?: AbortSignal): Promise<SessionData> {
  return readTranscript(await fetch(`/api/sessions/${encodeURIComponent(id)}?${TRANSCRIPT_QUERY}&brief=1`, { cache: "no-store", signal }), id);
}

let primed: { id: string; transcript: Promise<SessionData> } | null = null;

/** App start on a session link: read its transcript alongside the session list, not after it. */
export function primeSession(id: string) {
  const opening = takeOpeningRead(`/api/sessions/${encodeURIComponent(id)}?${TRANSCRIPT_QUERY}&brief=1`);
  const transcript = opening ? opening.then(response => response ? readTranscript(response, id) : fetchBriefTranscript(id))
    : fetchBriefTranscript(id);
  transcript.catch(() => {});
  primed = { id, transcript };
}

export function preloadSession(id: string, signal?: AbortSignal): SessionSeed | Promise<SessionSeed> {
  // Only the first session opened can be the primed one; later its read would be old.
  const early = primed?.id === id ? primed.transcript : null;
  primed = null;
  // A failed speculative read is retried by the normal mount path. Attach the
  // rejection handler now, even if the user abandons this selection.
  const state = fetchAgentState(id, signal).catch(() => null);
  const cached = recent.get(id)?.data;
  if (cached) {
    rememberSession(cached);
    return { ...cached, preload: { state, stale: true } };
  }
  return (early ?? fetchBriefTranscript(id, signal))
    .then(data => ({ ...data, preload: { state, stale: data.context.brief === true } }));
}
