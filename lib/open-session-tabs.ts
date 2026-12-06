import { useSyncExternalStore } from "react";
import type { SessionInfo } from "./types";

/**
 * Sessions opened in this browser tab, in the order they were opened. The shell shows them as tabs
 * above the conversation; the list lives in sessionStorage so a reload keeps it and another browser
 * tab keeps its own.
 */
export const OPEN_SESSION_TABS_KEY = "omp-web:open-session-tabs";
export const OPEN_SESSION_TABS_CAP = 8;
const FIRST_MESSAGE_KEEP = 200;

export interface OpenSessionTab {
  session: SessionInfo;
  /** When the tab was last opened or selected; the least recent one goes first past the cap. */
  lastActive: number;
}

/**
 * Opens or re-selects `session`. A known session keeps its place and takes the new snapshot. Past the
 * cap the least recently active tab goes, skipping the one just opened and every id in `keep`
 * (shown in a pane or running); when all of them are kept the list stays over the cap.
 */
export function openSessionTab(
  tabs: readonly OpenSessionTab[],
  session: SessionInfo,
  now: number,
  keep: ReadonlySet<string> = new Set(),
): OpenSessionTab[] {
  const index = tabs.findIndex((tab) => tab.session.id === session.id);
  const next = index >= 0
    ? tabs.map((tab, at) => (at === index ? { session, lastActive: now } : tab))
    : [...tabs, { session, lastActive: now }];
  while (next.length > OPEN_SESSION_TABS_CAP) {
    let evict = -1;
    next.forEach((tab, at) => {
      if (tab.session.id === session.id || keep.has(tab.session.id)) return;
      if (evict < 0 || tab.lastActive < next[evict].lastActive) evict = at;
    });
    if (evict < 0) break;
    next.splice(evict, 1);
  }
  return next;
}

/** Closes one tab. `neighbour` is the tab to show if the closed one was selected: the next, else the previous. */
export function closeSessionTab(
  tabs: readonly OpenSessionTab[],
  id: string,
): { tabs: OpenSessionTab[]; neighbour: SessionInfo | null } {
  const index = tabs.findIndex((tab) => tab.session.id === id);
  if (index < 0) return { tabs: [...tabs], neighbour: null };
  const neighbour = tabs[index + 1] ?? tabs[index - 1] ?? null;
  return { tabs: tabs.filter((_, at) => at !== index), neighbour: neighbour?.session ?? null };
}

/** Drops deleted or archived sessions. */
export function removeSessionTabs(tabs: readonly OpenSessionTab[], ids: ReadonlySet<string>): OpenSessionTab[] {
  return tabs.filter((tab) => !ids.has(tab.session.id));
}

/**
 * Follows the session list: listed sessions refresh their snapshot (a rename shows on the tab), and a
 * complete list drops tabs it no longer carries (deleted or archived elsewhere) unless kept.
 */
export function syncSessionTabs(
  tabs: readonly OpenSessionTab[],
  sessions: readonly SessionInfo[],
  complete: boolean,
  keep: ReadonlySet<string> = new Set(),
): OpenSessionTab[] {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const next: OpenSessionTab[] = [];
  for (const tab of tabs) {
    const listed = byId.get(tab.session.id);
    if (listed) next.push(listed === tab.session ? tab : { ...tab, session: listed });
    else if (!complete || keep.has(tab.session.id)) next.push(tab);
  }
  return next;
}

function isSessionInfo(value: unknown): value is SessionInfo {
  if (!value || typeof value !== "object") return false;
  const session = value as Record<string, unknown>;
  return typeof session.id === "string" && session.id.length > 0
    && typeof session.path === "string"
    && typeof session.cwd === "string"
    && typeof session.created === "string"
    && typeof session.modified === "string"
    && typeof session.messageCount === "number"
    && typeof session.firstMessage === "string";
}

/** Reads the stored list; anything malformed is dropped rather than trusted. */
export function parseOpenSessionTabs(raw: string | null): OpenSessionTab[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<string>();
  const tabs: OpenSessionTab[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") continue;
    const { session, lastActive } = entry as Record<string, unknown>;
    if (!isSessionInfo(session) || typeof lastActive !== "number" || !Number.isFinite(lastActive)) continue;
    if (seen.has(session.id)) continue;
    seen.add(session.id);
    tabs.push({ session, lastActive });
  }
  return tabs;
}

export function serializeOpenSessionTabs(tabs: readonly OpenSessionTab[]): string {
  return JSON.stringify(tabs.map((tab) => ({
    lastActive: tab.lastActive,
    session: { ...tab.session, firstMessage: tab.session.firstMessage.slice(0, FIRST_MESSAGE_KEEP) },
  })));
}

const EMPTY: readonly OpenSessionTab[] = [];
const listeners = new Set<() => void>();
let cache: { raw: string | null; tabs: readonly OpenSessionTab[] } | null = null;

function readRaw(): string | null {
  try {
    return window.sessionStorage.getItem(OPEN_SESSION_TABS_KEY);
  } catch {
    return null;
  }
}

function getSnapshot(): readonly OpenSessionTab[] {
  const raw = readRaw();
  if (cache && cache.raw === raw) return cache.tabs;
  cache = { raw, tabs: parseOpenSessionTabs(raw) };
  return cache.tabs;
}

function getServerSnapshot(): readonly OpenSessionTab[] {
  return EMPTY;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Applies `update` to the stored list; same-tab subscribers hear the write. Returning the input skips the write. */
export function updateOpenSessionTabs(update: (tabs: readonly OpenSessionTab[]) => readonly OpenSessionTab[]): void {
  if (typeof window === "undefined") return;
  const current = getSnapshot();
  const next = update(current);
  if (next === current) return;
  const raw = serializeOpenSessionTabs(next);
  if (raw === serializeOpenSessionTabs(current)) return;
  try {
    window.sessionStorage.setItem(OPEN_SESSION_TABS_KEY, raw);
    cache = { raw, tabs: parseOpenSessionTabs(raw) };
  } catch {
    // Storage full or blocked: keep the list for this page only.
    cache = { raw: readRaw(), tabs: next };
  }
  for (const listener of listeners) listener();
}

export function useOpenSessionTabs(): readonly OpenSessionTab[] {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
