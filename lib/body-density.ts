"use client";

import { useSyncExternalStore } from "react";

/** Body text size of the transcript, composer and side panels. Kept per browser. */
export type BodyDensity = "16" | "14";

export const BODY_DENSITIES: readonly BodyDensity[] = ["16", "14"];
export const BODY_DENSITY_STORAGE_KEY = "omp-web:body-density";
export const DEFAULT_BODY_DENSITY: BodyDensity = "16";

/** Anything unknown (missing, legacy, hand-edited) means the default. */
export function parseBodyDensity(raw: string | null | undefined): BodyDensity {
  return raw === "14" || raw === "16" ? raw : DEFAULT_BODY_DENSITY;
}

const listeners = new Set<() => void>();

function readStored(): BodyDensity {
  try {
    return parseBodyDensity(window.localStorage.getItem(BODY_DENSITY_STORAGE_KEY));
  } catch {
    return DEFAULT_BODY_DENSITY;
  }
}

function subscribe(callback: () => void): () => void {
  listeners.add(callback);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === BODY_DENSITY_STORAGE_KEY) callback();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(callback);
    window.removeEventListener("storage", onStorage);
  };
}

export function useBodyDensity(): BodyDensity {
  return useSyncExternalStore(subscribe, readStored, () => DEFAULT_BODY_DENSITY);
}

/** Stores the size and tells every subscriber in this tab; other tabs follow through the `storage` event. */
export function setBodyDensity(value: BodyDensity): void {
  try {
    window.localStorage.setItem(BODY_DENSITY_STORAGE_KEY, value);
  } catch {
    /* storage unavailable: nothing to remember */
  }
  for (const listener of listeners) listener();
}
