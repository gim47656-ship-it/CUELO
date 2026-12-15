// Per-browser session activity: unread and pinned markers kept in localStorage, and the
// running/waiting snapshot poll.

import { useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from "react";

const UNREAD_SESSIONS_STORAGE_KEY = "omp-web:unread-session-ids";
const PINNED_SESSIONS_STORAGE_KEY = "omp-web:pinned-session-ids";
const RUNNING_SESSIONS_POLL_MS = 2500;

export function loadPinnedSessionIds(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(PINNED_SESSIONS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? new Set(parsed.filter((id): id is string => typeof id === "string"))
      : new Set();
  } catch {
    return new Set();
  }
}

export function savePinnedSessionIds(ids: Set<string>): void {
  if (typeof window === "undefined") return;
  try {
    if (ids.size === 0) window.localStorage.removeItem(PINNED_SESSIONS_STORAGE_KEY);
    else window.localStorage.setItem(PINNED_SESSIONS_STORAGE_KEY, JSON.stringify([...ids]));
  } catch {
    // Keep the current-tab pins when browser storage is unavailable.
  }
}
export function loadUnreadSessionIds(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(UNREAD_SESSIONS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return new Set(parsed.filter((id): id is string => typeof id === "string"));
    return new Set();
  } catch {
    return new Set();
  }
}

export function saveUnreadSessionIds(ids: Set<string>): void {
  if (typeof window === "undefined") return;
  try {
    if (ids.size === 0) window.localStorage.removeItem(UNREAD_SESSIONS_STORAGE_KEY);
    else window.localStorage.setItem(UNREAD_SESSIONS_STORAGE_KEY, JSON.stringify([...ids]));
  } catch {
    // ignore storage quota / privacy-mode errors
  }
}

/** Polls the lightweight running snapshot while the tab is visible. Once a poll has
 *  delivered, `authoritativeRef` marks it as the source of truth for running state. */
export function useRunningSessionPoll(
  authoritativeRef: MutableRefObject<boolean>,
  setRunningSessionIds: Dispatch<SetStateAction<Set<string>>>,
  setWaitingSessionIds: Dispatch<SetStateAction<Set<string>>>,
): void {
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;
    let recovering = false;

    const clearTimer = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };

    const schedule = () => {
      clearTimer();
      if (stopped || document.visibilityState !== "visible") return;
      timer = setTimeout(() => void poll(), RUNNING_SESSIONS_POLL_MS);
    };

    const poll = async () => {
      if (stopped || document.visibilityState !== "visible") return;
      const current = new AbortController();
      clearTimer();
      controller?.abort();
      const timeout = setTimeout(() => current.abort(), 5000);
      controller = current;
      try {
        const res = await fetch("/api/agent/running", {
          cache: "no-store",
          signal: current.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json() as { runningSessionIds?: string[]; waitingSessionIds?: string[] };
        if (!Array.isArray(data.runningSessionIds)) throw new Error("Missing running session list");
        if (stopped || controller !== current || current.signal.aborted) return;
        authoritativeRef.current = true;
        setRunningSessionIds(new Set(data.runningSessionIds ?? []));
        setWaitingSessionIds(new Set(data.waitingSessionIds ?? []));
        if (recovering) {
          recovering = false;
          window.dispatchEvent(new CustomEvent("cuelo:connection-restored", { detail: data }));
        }
      } catch {
        if (controller === current) recovering = true;
      } finally {
        clearTimeout(timeout);
        if (controller === current) {
          controller = null;
          schedule();
        }
      }
    };

    const resume = () => {
      if (document.visibilityState !== "visible" || (recovering && controller)) return;
      recovering = true;
      void poll();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) resume();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        resume();
        return;
      }
      clearTimer();
      controller?.abort();
      controller = null;
    };

    void poll();
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("online", resume);
    return () => {
      stopped = true;
      clearTimer();
      controller?.abort();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("online", resume);
    };
  }, [authoritativeRef, setRunningSessionIds, setWaitingSessionIds]);
}
