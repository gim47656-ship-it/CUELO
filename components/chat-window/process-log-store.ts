import { useCallback, useSyncExternalStore } from "react";
import type { ProcessLogData } from "../workspace/ProcessLogPanel";

/**
 * Holds the published work log outside React state, so a streamed update only
 * re-renders the surfaces that read it, not the shell that owns them.
 */
export interface ProcessLogStore {
  set: (data: ProcessLogData | null) => void;
  get: () => ProcessLogData | null;
  subscribe: (listener: () => void) => () => void;
}

export function createProcessLogStore(): ProcessLogStore {
  let current: ProcessLogData | null = null;
  const listeners = new Set<() => void>();
  return {
    set(data) {
      if (Object.is(data, current)) return;
      current = data;
      for (const listener of listeners) listener();
    },
    get: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

/** The work log of `sessionId`; another session's log reads as none. */
export function selectProcessLog(data: ProcessLogData | null, sessionId: string | null): ProcessLogData | null {
  return (data?.sessionId ?? null) === sessionId ? data : null;
}

export function useProcessLog(store: ProcessLogStore, sessionId: string | null): ProcessLogData | null {
  const read = useCallback(() => selectProcessLog(store.get(), sessionId), [store, sessionId]);
  return useSyncExternalStore(store.subscribe, read, read);
}
