"use client";

import { useCallback, useEffect, useState, type RefObject } from "react";
import { WIDE_SHELL_MIN_WIDTH } from "@/lib/panel-layout";
import { getWorkspacePinDecision } from "@/lib/workspace-layout";

const WIDE_CHAT_STORAGE_KEY = "omp-web:wide-chat";
const INSPECTOR_STORAGE_KEY = "omp-web:inspector-open";

/**
 * 넓게: on (the default) the reading column widens with the window (960px from a 1440px shell,
 * 1120px from 1800px); off keeps 720px at every width. Per browser; only "0" turns it off.
 */
export function useWideChat() {
  const [wideChat, setWideChat] = useState(true);
  useEffect(() => {
    try {
      setWideChat(window.localStorage.getItem(WIDE_CHAT_STORAGE_KEY) !== "0");
    } catch {
      // Without storage the automatic width stays.
    }
  }, []);
  const toggleWideChat = useCallback(() => {
    setWideChat((current) => {
      const next = !current;
      try {
        window.localStorage.setItem(WIDE_CHAT_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // The choice lasts for this tab only.
      }
      return next;
    });
  }, []);
  return { wideChat, toggleWideChat };
}

/**
 * The right inspector stays open on a wide desktop until the operator hides it (per browser).
 * Below its pin width, and on the phone, 이번 턴 opens on request (turn row, peek strip, toggle).
 */
export function useInspectorOpen() {
  const [inspectorOpen, setInspectorOpenState] = useState(true);
  useEffect(() => {
    try {
      setInspectorOpenState(window.localStorage.getItem(INSPECTOR_STORAGE_KEY) !== "0");
    } catch {
      // Without storage the inspector stays open.
    }
  }, []);
  const setInspectorOpen = useCallback((open: boolean) => {
    setInspectorOpenState(open);
    try {
      window.localStorage.setItem(INSPECTOR_STORAGE_KEY, open ? "1" : "0");
    } catch {
      // The choice lasts for this tab only.
    }
  }, []);
  return { inspectorOpen, setInspectorOpen };
}

/**
 * Pin decisions follow the shell's measured width. `wideShell` (>= 1440px) enables the 넓게 toggle,
 * layout presets and the new-session inspector.
 */
export function useShellWidth(shellRef: RefObject<HTMLDivElement | null>) {
  const [pinDecision, setPinDecision] = useState(() => getWorkspacePinDecision(0));
  const [wideShell, setWideShell] = useState(false);
  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    const updateDecision = (width: number) => {
      setPinDecision((current) => {
        const next = getWorkspacePinDecision(width);
        return current.navigator === next.navigator && current.deck === next.deck
          ? current
          : next;
      });
      setWideShell(width >= WIDE_SHELL_MIN_WIDTH);
    };
    updateDecision(shell.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (typeof width === "number") updateDecision(width);
    });
    observer.observe(shell);
    return () => observer.disconnect();
  }, [shellRef]);
  return { pinDecision, wideShell };
}
