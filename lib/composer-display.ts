"use client";

import { useSyncExternalStore } from "react";

/**
 * How much the composer's status line under the input shows. Kept per browser.
 * - simple: the todo summary only
 * - normal: plus context use and one `model · effort` chip
 * - detailed: plus usage limits, cache hit and output speed, the Main preset and the Fast state
 */
export type ComposerDisplayLevel = "simple" | "normal" | "detailed";

export const COMPOSER_DISPLAY_LEVELS: readonly ComposerDisplayLevel[] = ["simple", "normal", "detailed"];
export const COMPOSER_DISPLAY_LEVEL_STORAGE_KEY = "omp-web:composer-display-level";
export const DEFAULT_COMPOSER_DISPLAY_LEVEL: ComposerDisplayLevel = "normal";

/** Reads a stored value; anything unknown (missing, legacy, hand-edited) means the default. */
export function parseComposerDisplayLevel(raw: string | null | undefined): ComposerDisplayLevel {
  return COMPOSER_DISPLAY_LEVELS.includes(raw as ComposerDisplayLevel)
    ? raw as ComposerDisplayLevel
    : DEFAULT_COMPOSER_DISPLAY_LEVEL;
}

/** Which status-line items a level shows. The todo summary shows at every level when there is one. */
export function composerStatusParts(level: ComposerDisplayLevel) {
  return {
    context: level !== "simple",
    modelChip: level !== "simple",
    metrics: level === "detailed",
    presetChip: level === "detailed",
    fastChip: level === "detailed",
  };
}

const listeners = new Set<() => void>();

function readStored(): ComposerDisplayLevel {
  try {
    return parseComposerDisplayLevel(window.localStorage.getItem(COMPOSER_DISPLAY_LEVEL_STORAGE_KEY));
  } catch {
    return DEFAULT_COMPOSER_DISPLAY_LEVEL;
  }
}

function subscribe(callback: () => void): () => void {
  listeners.add(callback);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === COMPOSER_DISPLAY_LEVEL_STORAGE_KEY) callback();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(callback);
    window.removeEventListener("storage", onStorage);
  };
}

function getServerSnapshot(): ComposerDisplayLevel {
  return DEFAULT_COMPOSER_DISPLAY_LEVEL;
}

export function useComposerDisplayLevel(): ComposerDisplayLevel {
  return useSyncExternalStore(subscribe, readStored, getServerSnapshot);
}

/** Stores the level and tells every composer in this tab; other tabs follow through the `storage` event. */
export function setComposerDisplayLevel(level: ComposerDisplayLevel): void {
  try {
    window.localStorage.setItem(COMPOSER_DISPLAY_LEVEL_STORAGE_KEY, level);
  } catch {
    /* storage unavailable: nothing to remember */
  }
  for (const listener of listeners) listener();
}
