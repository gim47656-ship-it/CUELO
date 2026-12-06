"use client";

import { useSyncExternalStore } from "react";

/**
 * How the transcript shows a turn's tool work. Kept per browser; a settings
 * row writes these later.
 * - tool runs: the summary line starts "collapsed" or "open"
 * - interim notes: narration between tool calls "fold"s into the line, or stays
 *   in the conversation ("show") with only the tool rows grouped
 */
export type ToolRunsDefault = "collapsed" | "open";
export type InterimNotesMode = "fold" | "show";

export const TOOL_RUNS_DEFAULT_STORAGE_KEY = "omp-web:tool-runs-default";
export const INTERIM_NOTES_STORAGE_KEY = "omp-web:interim-notes";
export const DEFAULT_TOOL_RUNS: ToolRunsDefault = "collapsed";
export const DEFAULT_INTERIM_NOTES: InterimNotesMode = "fold";

/** Anything unknown (missing, legacy, hand-edited) means the default. */
export function parseToolRunsDefault(raw: string | null | undefined): ToolRunsDefault {
  return raw === "open" || raw === "collapsed" ? raw : DEFAULT_TOOL_RUNS;
}

export function parseInterimNotesMode(raw: string | null | undefined): InterimNotesMode {
  return raw === "fold" || raw === "show" ? raw : DEFAULT_INTERIM_NOTES;
}

const listeners = new Set<() => void>();

function readStored<T>(key: string, parse: (raw: string | null) => T, fallback: T): T {
  try {
    return parse(window.localStorage.getItem(key));
  } catch {
    return fallback;
  }
}

function subscribe(callback: () => void): () => void {
  listeners.add(callback);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === TOOL_RUNS_DEFAULT_STORAGE_KEY || event.key === INTERIM_NOTES_STORAGE_KEY) callback();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(callback);
    window.removeEventListener("storage", onStorage);
  };
}

const readToolRunsDefault = () => readStored(TOOL_RUNS_DEFAULT_STORAGE_KEY, parseToolRunsDefault, DEFAULT_TOOL_RUNS);
const readInterimNotes = () => readStored(INTERIM_NOTES_STORAGE_KEY, parseInterimNotesMode, DEFAULT_INTERIM_NOTES);

export function useToolRunsDefault(): ToolRunsDefault {
  return useSyncExternalStore(subscribe, readToolRunsDefault, () => DEFAULT_TOOL_RUNS);
}

export function useInterimNotesMode(): InterimNotesMode {
  return useSyncExternalStore(subscribe, readInterimNotes, () => DEFAULT_INTERIM_NOTES);
}

function store(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* storage unavailable: nothing to remember */
  }
  for (const listener of listeners) listener();
}

/** Stores the choice and tells every transcript in this tab; other tabs follow through the `storage` event. */
export function setToolRunsDefault(value: ToolRunsDefault): void {
  store(TOOL_RUNS_DEFAULT_STORAGE_KEY, value);
}

export function setInterimNotesMode(value: InterimNotesMode): void {
  store(INTERIM_NOTES_STORAGE_KEY, value);
}
