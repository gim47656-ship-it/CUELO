"use client";

import { useEffect, type RefObject } from "react";

const FOCUSABLES = "a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex='-1'])";

/** 전체 화면 창을 열면 초점을 안으로 옮기고, 닫을 때까지 Tab이 밖으로 새지 않게 한다. */
export function useDialogFocus(rootRef: RefObject<HTMLElement | null>, open: boolean) {
  useEffect(() => {
    const root = rootRef.current;
    if (!open || !root) return;
    const visible = () => Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLES))
      .filter((element) => element.getClientRects().length > 0);
    (visible()[0] ?? root).focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const items = visible();
      if (!items.length) return;
      const active = document.activeElement;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && (active === first || !root.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !root.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };
    root.addEventListener("keydown", onKeyDown);
    return () => root.removeEventListener("keydown", onKeyDown);
  }, [open, rootRef]);
}
