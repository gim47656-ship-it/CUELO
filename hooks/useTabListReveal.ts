"use client";

import { useLayoutEffect, useState } from "react";

/** Move the tab strip only. scrollIntoView can also displace the editor or the page. */
function revealSelectedTab(list: HTMLElement) {
  const tab = list.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
  if (!tab) return;
  // File tabs include a close button. Reveal the pair, not just the label.
  const selected = tab.parentElement?.getAttribute("role") === "presentation" ? tab.parentElement : tab;
  const frame = list.getBoundingClientRect();
  const rect = selected.getBoundingClientRect();
  if (rect.left < frame.left - 1) {
    list.scrollLeft += rect.left - frame.left;
  } else if (rect.right > frame.right + 1) {
    const needed = Math.min(rect.right - frame.right, rect.left - frame.left);
    if (selected !== tab) {
      list.scrollLeft += needed;
      return;
    }
    // Seed snaps to tab starts. Choose the first start far enough to expose the right edge.
    for (const item of list.querySelectorAll<HTMLElement>('[role="tab"]')) {
      const offset = item.getBoundingClientRect().left - frame.left;
      if (offset >= needed) {
        list.scrollLeft += offset;
        break;
      }
    }
  }
}

/** Seed handles selection itself; plain tab lists also request a reveal on selection. */
export function useTabListReveal(activeId?: string) {
  const [list, setList] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!list) return;
    if (activeId) revealSelectedTab(list);
    let width: number | undefined;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width === width) return;
      width = entry.contentRect.width;
      revealSelectedTab(list);
    });
    observer.observe(list);
    return () => observer.disconnect();
  }, [list, activeId]);
  return setList;
}
