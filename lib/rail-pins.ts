"use client";

import { useSyncExternalStore } from "react";

// Which optional places sit on the rail. 프로젝트 and 설정 are always there; the rest are pinned
// until the user unpins them, and an unpinned place opens from the rail's 더 보기 menu.

export const RAIL_PINS_STORAGE_KEY = "omp-web:rail-pins";

export const OPTIONAL_RAIL_PLACES = ["priority", "translator", "upkeep"] as const;
export type OptionalRailPlace = (typeof OPTIONAL_RAIL_PLACES)[number];
export type RailPins = Readonly<Record<OptionalRailPlace, boolean>>;

const CHANGE_EVENT = "omp-web:rail-pins-change";

export const DEFAULT_RAIL_PINS: RailPins = Object.freeze({ priority: true, translator: true, upkeep: true });

function isOptionalRailPlace(value: string): value is OptionalRailPlace {
  return (OPTIONAL_RAIL_PLACES as readonly string[]).includes(value);
}

/** Stored as `{ "<place>": boolean }`; a missing place stays pinned and unknown ids are ignored. */
export function parseRailPins(raw: string | null): RailPins {
  if (!raw) return DEFAULT_RAIL_PINS;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return DEFAULT_RAIL_PINS;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return DEFAULT_RAIL_PINS;
  const pins: Record<OptionalRailPlace, boolean> = { ...DEFAULT_RAIL_PINS };
  for (const [place, pinned] of Object.entries(parsed)) {
    if (isOptionalRailPlace(place) && typeof pinned === "boolean") pins[place] = pinned;
  }
  return pins;
}

export function toggleRailPin(pins: RailPins, place: OptionalRailPlace): RailPins {
  return { ...pins, [place]: !pins[place] };
}

let cache: { raw: string | null; pins: RailPins } | null = null;

function readRailPins(): RailPins {
  if (typeof window === "undefined") return DEFAULT_RAIL_PINS;
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(RAIL_PINS_STORAGE_KEY);
  } catch {
    // Storage unavailable: fall through to the last written or default pins.
    if (cache) return cache.pins;
  }
  if (cache && cache.raw === raw) return cache.pins;
  cache = { raw, pins: parseRailPins(raw) };
  return cache.pins;
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener("storage", onChange);
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(CHANGE_EVENT, onChange);
  };
}

export function useRailPins(): RailPins {
  return useSyncExternalStore(subscribe, readRailPins, () => DEFAULT_RAIL_PINS);
}

export function toggleRailPinStored(place: OptionalRailPlace): void {
  const next = toggleRailPin(readRailPins(), place);
  const raw = JSON.stringify(next);
  try {
    window.localStorage.setItem(RAIL_PINS_STORAGE_KEY, raw);
  } catch {
    // Keep the change for this tab only.
  }
  cache = { raw, pins: next };
  window.dispatchEvent(new Event(CHANGE_EVENT));
}
