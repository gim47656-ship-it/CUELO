"use client";

import { useSyncExternalStore } from "react";
import { isGraphiteEnabled, setGraphiteEnabled, subscribeGraphite } from "@/lib/graphite-theme";

/** 설정 화면의 흑연 테마 스위치. */
export function useGraphiteTheme() {
  const enabled = useSyncExternalStore(subscribeGraphite, isGraphiteEnabled, () => false);
  return { enabled, setEnabled: setGraphiteEnabled };
}
