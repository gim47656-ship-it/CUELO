"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { workbench } from "@/lib/native/workbench";

export function useFullScreenPlaces(requestComposerFocus: () => void) {
  const [places, setPlaces] = useState(0);
  const snapshot = useRef(0);
  const [upkeepNotice, setUpkeepNotice] = useState<string | null>(null);
  const dismissUpkeepNotice = useCallback(() => setUpkeepNotice(null), []);
  const activate = useCallback((tool: number, active: boolean, focus = true) => {
    const next = workbench().place(snapshot.current, tool, active, focus);
    snapshot.current = next & 63;
    setPlaces(snapshot.current);
    if (next & 64) requestComposerFocus();
  }, [requestComposerFocus]);
  const setTranslatorActive = useCallback((open: boolean) => activate(0, open), [activate]);
  const setSecurityActive = useCallback((open: boolean) => activate(1, open), [activate]);
  const setUpkeepActive = useCallback((open: boolean) => activate(2, open), [activate]);
  // The upkeep session action handles its own composer focus after mounting.
  const setUpkeepOpen = useCallback((open: boolean) => activate(2, open, false), [activate]);
  useEffect(() => {
    const tool = new URLSearchParams(window.location.search).get("view");
    if (tool === "translator") setTranslatorActive(true);
    if (tool === "security") setSecurityActive(true);
    if (tool === "upkeep") setUpkeepActive(true);
  }, [setTranslatorActive, setSecurityActive, setUpkeepActive]);
  return {
    translatorOpen: !!(places & 1), translatorVisited: !!(places & 8), setTranslatorActive,
    securityOpen: !!(places & 2), securityVisited: !!(places & 16), setSecurityActive,
    upkeepOpen: !!(places & 4), upkeepVisited: !!(places & 32), setUpkeepActive, setUpkeepOpen,
    upkeepNotice, setUpkeepNotice, dismissUpkeepNotice,
  };
}
