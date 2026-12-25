"use client";

import { useEffect, useSyncExternalStore } from "react";
import { fetchCompanyMode } from "@/lib/company-mode";

// One value for the whole tab, so the composer follows a change in the settings dialog at once.
let enabled = false;
let known = false;
let pending: Promise<void> | null = null;
let readAgain = false;
let revision = 0;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Takes over the value the server just answered with. */
export function publishCompanyMode(next: boolean): void {
  revision += 1;
  known = true;
  if (enabled === next) return;
  enabled = next;
  listeners.forEach((listener) => listener());
}

async function read(): Promise<void> {
  do {
    readAgain = false;
    const startedAt = revision;
    try {
      const settings = await fetchCompanyMode();
      // A save that finished meanwhile is newer than this read.
      if (startedAt === revision) publishCompanyMode(settings.enabled);
    } catch {
      // A failed read keeps the last answer.
    }
  } while (readAgain);
}

/** Reads the setting; a call during a read asks for one more, since that answer may be stale. */
function refresh(): Promise<void> {
  if (pending) readAgain = true;
  else pending = read().finally(() => { pending = null; });
  return pending;
}

/** True when nothing needs waiting for before an image can be taken as it is. */
export function isCompanyModeSurelyOff(): boolean {
  return known && !enabled && !pending;
}

/** The setting once any read in progress has answered; null when it could never be read. */
export async function isCompanyModeOn(): Promise<boolean | null> {
  // No read of its own: a failed one is retried on focus, not once per image.
  if (pending) await pending;
  return known ? enabled : null;
}

/** Whether company mode is on; read on mount and again when the window regains focus. */
export function useCompanyMode(): boolean {
  useEffect(() => {
    const reread = () => { void refresh(); };
    reread();
    window.addEventListener("focus", reread);
    return () => window.removeEventListener("focus", reread);
  }, []);
  return useSyncExternalStore(subscribe, () => enabled, () => false);
}
