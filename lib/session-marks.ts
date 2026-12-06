"use client";

import { useSyncExternalStore } from "react";

// Per-browser session marks: 즐겨찾기 (favourites) and 알림 끄기 (muted notifications).
// Favourites keep the storage key the earlier 「고정」 marker used, so existing marks carry over.

export const FAVORITE_SESSIONS_STORAGE_KEY = "omp-web:pinned-session-ids";
export const MUTED_SESSIONS_STORAGE_KEY = "omp-web:muted-session-ids";

const CHANGE_EVENT = "omp-web:session-marks-change";
const EMPTY: ReadonlySet<string> = new Set();

/** Reads a stored JSON array of session ids; anything else is an empty set. */
export function parseSessionIdSet(raw: string | null): Set<string> {
  if (!raw) return new Set();
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? new Set(parsed.filter((id): id is string => typeof id === "string" && id.length > 0))
      : new Set();
  } catch {
    return new Set();
  }
}

/** The stored form: a JSON array, or null when the set is empty (the key is removed). */
export function serializeSessionIdSet(ids: ReadonlySet<string>): string | null {
  return ids.size === 0 ? null : JSON.stringify([...ids]);
}

export function toggleSessionId(ids: ReadonlySet<string>, sessionId: string): Set<string> {
  const next = new Set(ids);
  if (next.has(sessionId)) next.delete(sessionId);
  else next.add(sessionId);
  return next;
}

const snapshotCache = new Map<string, { raw: string | null; ids: ReadonlySet<string> }>();

function readSessionIdSet(key: string): ReadonlySet<string> {
  if (typeof window === "undefined") return EMPTY;
  const cached = snapshotCache.get(key);
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(key);
  } catch {
    // Storage unavailable: keep the last written marks of this tab.
    return cached?.ids ?? EMPTY;
  }
  if (cached && cached.raw === raw) return cached.ids;
  const ids = raw ? parseSessionIdSet(raw) : EMPTY;
  snapshotCache.set(key, { raw, ids });
  return ids;
}

function writeSessionIdSet(key: string, ids: ReadonlySet<string>): void {
  if (typeof window === "undefined") return;
  const value = serializeSessionIdSet(ids);
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Storage unavailable (privacy mode, quota): the mark lasts only as long as this snapshot.
    snapshotCache.set(key, { raw: value, ids: new Set(ids) });
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener("storage", onChange);
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(CHANGE_EVENT, onChange);
  };
}

const serverSnapshot = () => EMPTY;

export function useFavoriteSessionIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => readSessionIdSet(FAVORITE_SESSIONS_STORAGE_KEY), serverSnapshot);
}

export function useMutedSessionIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => readSessionIdSet(MUTED_SESSIONS_STORAGE_KEY), serverSnapshot);
}

export function toggleFavoriteSession(sessionId: string): void {
  writeSessionIdSet(FAVORITE_SESSIONS_STORAGE_KEY, toggleSessionId(readSessionIdSet(FAVORITE_SESSIONS_STORAGE_KEY), sessionId));
}

export function toggleMutedSession(sessionId: string): void {
  writeSessionIdSet(MUTED_SESSIONS_STORAGE_KEY, toggleSessionId(readSessionIdSet(MUTED_SESSIONS_STORAGE_KEY), sessionId));
}

/** Whether the browser notification for this session is switched off. */
export function isSessionMuted(sessionId: string): boolean {
  return readSessionIdSet(MUTED_SESSIONS_STORAGE_KEY).has(sessionId);
}

/** Drops every mark of deleted sessions. */
export function forgetSessionMarks(sessionIds: readonly string[]): void {
  for (const key of [FAVORITE_SESSIONS_STORAGE_KEY, MUTED_SESSIONS_STORAGE_KEY]) {
    const current = readSessionIdSet(key);
    if (!sessionIds.some((id) => current.has(id))) continue;
    writeSessionIdSet(key, new Set([...current].filter((id) => !sessionIds.includes(id))));
  }
}
