"use client";

import { useEffect, useRef, useLayoutEffect } from "react";
import { WORKSPACE_VIEW_IDS, type WorkspaceViewId } from "@/lib/workspace-layout";
import { escape_action, workspace_shortcut } from "@/lib/native/navigation.rules";

// ChatWindow registers the current run's abort action here. AppShell gets the
// first chance to dismiss its own transient layer before abort is considered.
let globalAbortHandler: (() => void) | null = null;
const POST_COMPOSITION_GUARD_MS = 100;
let compositionActive = false;
let lastCompositionEndAt = Number.NEGATIVE_INFINITY;

// An open popover, listbox, menu or expanded combobox owns Escape: it closes
// itself, so the key must not reach the workspace layer stack or abort the run.
const ESCAPE_LAYER_SELECTOR = [
  "[data-dismissible-layer]",
  "[data-capture-keys]",
  "[role='listbox']",
  "[role='menu']",
  "[role='combobox'][aria-expanded='true']",
  "[aria-haspopup][aria-expanded='true']",
].join(", ");

// Escape inside a dialog closes that dialog. Abort is registered only while the
// agent is busy, so without this an Escape aimed at a blocking prompt would
// also kill the run that is waiting for the answer.
const DIALOG_SELECTOR = "[role='dialog']";

// Terminal-like surfaces need Ctrl+U/K/B and Alt+Arrow as literal input, so the
// application shortcuts step aside instead of swallowing them.
const KEY_CAPTURE_SELECTOR = "[data-capture-keys]";

export function updateGlobalShortcutComposition(active: boolean, at = Date.now()): void {
  compositionActive = active;
  if (!active) lastCompositionEndAt = at;
}


export function registerAbortHandler(handler: (() => void) | null): void {
  globalAbortHandler = handler;
}

export const DOCK_SHORTCUTS = [
  { action: "previous", key: "J" },
  { action: "changes", key: "G" },
  { action: "log", key: "T" },
  { action: "composer", key: "I" },
] as const;
export type DockActions = Partial<Record<typeof DOCK_SHORTCUTS[number]["action"], () => void>>;

export interface UseGlobalKeyboardShortcutsOptions {
  onNewSession?: (cwd: string) => void;
  onToggleCommandPalette?: () => void;
  onToggleNavigator?: () => void;
  onToggleResources?: () => void;
  onSelectView?: (view: WorkspaceViewId) => void;
  onCycleView?: (direction: -1 | 1) => void;
  onNavigateSession?: (direction: -1 | 1) => void;
  dockActions?: DockActions;
  /** Return true when an application layer or non-chat view was dismissed. */
  onEscape?: () => boolean;
  activeCwd?: string | null;
  /** Deterministic clock seam for the post-composition guard. */
  now?: () => number;
  enabled?: boolean;
}

// Action ordinals are shared with navigation.rn. Keep DOM access and handler
// availability local: an unavailable command must not swallow the keystroke.
enum Shortcut { None, Palette, Navigator, Resources, View, Cycle, Dock, Session, NewSession }

function fallbackShortcut(event: KeyboardEvent, key: string, cycle: number, dock: boolean, enabled: boolean, captured: boolean) {
  if (!enabled || captured) return Shortcut.None;
  if ((event.ctrlKey || event.metaKey) && !event.altKey) {
    if (event.shiftKey) return cycle ? Shortcut.Cycle : Shortcut.None;
    if (key === "k") return Shortcut.Palette;
    if (key === "b") return Shortcut.Navigator;
    if (key === "u") return Shortcut.Resources;
    if (/^[1-7]$/.test(key)) return Shortcut.View;
  } else if (event.altKey && !event.metaKey) {
    if (event.ctrlKey) return key === "n" ? Shortcut.NewSession : Shortcut.None;
    if (dock && !event.shiftKey) return Shortcut.Dock;
    if (event.key === "ArrowUp" || event.key === "ArrowDown") return Shortcut.Session;
  }
  return Shortcut.None;
}

export function handleGlobalKeyboardShortcut(
  event: KeyboardEvent,
  options: UseGlobalKeyboardShortcutsOptions,
): boolean {
  if (event.defaultPrevented) return false;
  const now = options.now?.() ?? Date.now();
  if (
    compositionActive
    || event.isComposing
    || event.keyCode === 229
    || now - lastCompositionEndAt < POST_COMPOSITION_GUARD_MS
  ) {
    return false;
  }
  if (event.key !== "Escape" && !event.ctrlKey && !event.metaKey && !event.altKey) return false;
  const target = event.target;
  const targetElement = typeof Element !== "undefined" && target instanceof Element ? target : null;
  // Tab can leave focus on the document while a native dialog still owns
  // the page. Escape must not abort the run behind it, nor Alt+G open files.
  if (targetElement && targetElement === targetElement.ownerDocument.body
    && targetElement.querySelector(`dialog[open]${KEY_CAPTURE_SELECTOR}`)) return false;
  const editable = () => Boolean(targetElement?.closest("input, textarea, select, [contenteditable='true']"));

  if (event.key === "Escape") {
    const layer = Boolean(targetElement?.closest(ESCAPE_LAYER_SELECTOR));
    const editing = editable();
    const dismissed = !layer && Boolean(options.onEscape?.());
    const dialog = Boolean(targetElement?.closest(DIALOG_SELECTOR));
    const action = escape_action(+layer, +dismissed, +editing, +dialog, Number(!!globalAbortHandler))
      ?? (layer ? 0 : dismissed ? 1 : editing || dialog || !globalAbortHandler ? 0 : 2);
    if (action === 1) {
      event.preventDefault();
      event.stopPropagation();
      return true;
    }
    if (action !== 2 || !globalAbortHandler) return false;
    event.preventDefault();
    globalAbortHandler();
    return true;
  }

  const captured = Boolean(targetElement?.closest(KEY_CAPTURE_SELECTOR));
  const enabled = options.enabled !== false;
  const key = event.key.toLowerCase();
  const code = event.key === "ArrowUp" ? 128 : event.key === "ArrowDown" ? 129
    : key.length === 1 && key.charCodeAt(0) < 128 ? key.charCodeAt(0) : 0;
  const modifiers = (event.ctrlKey ? 1 : 0) | (event.metaKey ? 2 : 0) | (event.shiftKey ? 4 : 0) | (event.altKey ? 8 : 0);
  const cycle = event.code === "Period" ? 1 : event.code === "Comma" ? -1 : 0;
  let dock: (() => void) | undefined;
  if (options.dockActions && modifiers === 8 && !event.getModifierState?.("AltGraph")
    && !targetElement?.closest(`${DIALOG_SELECTOR}, ${ESCAPE_LAYER_SELECTOR}`)
    && (!editable() || targetElement?.closest("[data-chat-composer], textarea[data-ru=composer]"))) {
    // Option may produce a symbol or a dead key. Only use physical codes for
    // uncomposed Korean keys; otherwise respect the character being typed.
    const korean = /^[ㄱ-ㅎㅏ-ㅣ]$/.test(key);
    const shortcut = DOCK_SHORTCUTS.find((entry) => korean
      ? event.code === `Key${entry.key}` : key === entry.key.toLowerCase());
    dock = shortcut && options.dockActions[shortcut.action];
    // The Rune palette and inline prompts can stay mounted over the focused composer.
    if (dock && targetElement?.ownerDocument.querySelector(
      ".studio-application :is([data-ru=actions], [data-ru=completion], [data-ru=question], [aria-modal=true])",
    )) return false;
  }
  const action = workspace_shortcut(code, modifiers, cycle, Number(!!dock), +enabled, +captured)
    ?? fallbackShortcut(event, key, cycle, !!dock, enabled, captured);
  const toggle = action === Shortcut.Palette ? options.onToggleCommandPalette
    : action === Shortcut.Navigator ? options.onToggleNavigator
    : action === Shortcut.Resources ? options.onToggleResources : undefined;
  if (toggle) {
    event.preventDefault();
    toggle.call(options);
    return true;
  }
  // Chrome/Edge reserve Ctrl+1..4 for browser tabs. Keep these as best-effort aliases.
  if (action === Shortcut.View && options.onSelectView) {
    const view = WORKSPACE_VIEW_IDS[Number(key) - 1];
    if (!view) return false;
    event.preventDefault();
    options.onSelectView(view);
    return true;
  }
  if (action === Shortcut.Cycle && cycle && options.onCycleView) {
    event.preventDefault();
    options.onCycleView(cycle);
    return true;
  }
  if (action === Shortcut.Dock && dock) {
    event.preventDefault();
    if (!event.repeat) dock();
    return true;
  }
  if (action === Shortcut.Session && options.onNavigateSession) {
    event.preventDefault();
    options.onNavigateSession(event.key === "ArrowUp" ? -1 : 1);
    return true;
  }
  if (action === Shortcut.NewSession && options.activeCwd && options.onNewSession) {
    event.preventDefault();
    options.onNewSession(options.activeCwd);
    return true;
  }
  return false;
}

export function useGlobalKeyboardShortcuts(
  options: UseGlobalKeyboardShortcutsOptions,
): void {
  const optionsRef = useRef(options);
  useLayoutEffect(() => { optionsRef.current = options; });
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      handleGlobalKeyboardShortcut(event, optionsRef.current);
    };
    const handleCompositionStart = () => updateGlobalShortcutComposition(true);
    const handleCompositionEnd = () => updateGlobalShortcutComposition(false);
    window.addEventListener("compositionstart", handleCompositionStart, { capture: true });
    window.addEventListener("compositionend", handleCompositionEnd, { capture: true });
    window.addEventListener("keydown", handler, { capture: true });
    return () => {
      window.removeEventListener("keydown", handler, { capture: true });
      window.removeEventListener("compositionstart", handleCompositionStart, { capture: true });
      window.removeEventListener("compositionend", handleCompositionEnd, { capture: true });
    };
  }, []);
}
