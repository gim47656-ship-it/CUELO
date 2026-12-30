"use client";

import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import styles from "./ProjectOverview.module.css";

interface ProjectRowsProps<T> {
  viewport: RefObject<HTMLDivElement | null>;
  items: readonly T[];
  itemKey: (item: T) => string;
  firstButton?: number;
  limit: number;
  expanded: boolean;
  onExpand: () => void;
  children: (item: T) => ReactNode;
}

// Both lists scroll with the overview, not in their own scroll boxes. Keep a
// block on either side of the viewport so Tab can move into the next rows.
const BLOCK = 16;

export function ProjectRows<T>({ viewport, items, itemKey, firstButton = 0, limit, expanded, onExpand, children }: ProjectRowsProps<T>) {
  const list = useRef<HTMLUListElement>(null);
  const expanding = useRef(false);
  const [focused, setFocused] = useState(-1);
  const [range, setRange] = useState({ from: 0, to: limit + BLOCK });
  const count = expanded ? items.length : Math.min(items.length, limit);
  const windowed = count > 120;

  useLayoutEffect(() => {
    const node = list.current;
    const pane = viewport.current;
    if (!node || !pane) return;
    if (expanding.current && expanded) {
      expanding.current = false;
      const next = node.querySelector<HTMLButtonElement>(`[aria-posinset="${limit + 1}"] button`);
      (next ?? node).focus({ preventScroll: true });
    }
    if (!windowed) return;
    const update = () => {
      const box = node.getBoundingClientRect();
      if (!box.height) return;
      const top = pane.getBoundingClientRect().top - box.top;
      const block = box.height / count * BLOCK;
      const from = Math.max(0, (Math.floor(top / block) - 1) * BLOCK);
      const to = Math.min(count, (Math.ceil((top + pane.clientHeight) / block) + 1) * BLOCK);
      setRange(old => old.from === from && old.to === to ? old : { from, to });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(pane);
    // Expanding the changes above the file list also moves its visible range.
    const overview = node.closest("section");
    if (overview) observer.observe(overview);
    pane.addEventListener("scroll", update, { passive: true });
    return () => {
      observer.disconnect();
      pane.removeEventListener("scroll", update);
    };
  }, [viewport, expanded, limit, count, windowed]);

  const indices: number[] = [];
  const from = windowed ? range.from : 0;
  const to = windowed ? Math.min(count, range.to) : count;
  for (let i = from; i < to; i++) indices.push(i);
  if (windowed) {
    // Keep keyboard entry from either direction, and never drop the focused
    // button when the pointer scrolls away. The last row sizes the CSS grid.
    for (const index of [firstButton, count - 1, focused]) {
      if (index >= 0 && index < count && !indices.includes(index)) indices.push(index);
    }
    indices.sort((a, b) => a - b);
  }

  return (
    <ul ref={list} tabIndex={-1} className={windowed ? `${styles.list} ${styles.windowed}` : styles.list}
      onKeyDown={event => {
        if (!windowed || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
        const index = event.key === "Home" ? firstButton : event.key === "End" ? count - 1 : -1;
        if (index < 0) return;
        const button = list.current?.querySelector<HTMLButtonElement>(`[aria-posinset="${index + 1}"] button`);
        if (!button) return;
        event.preventDefault();
        button.focus();
      }}>
      {indices.map(i => (
        <li key={itemKey(items[i])} aria-posinset={i + 1} aria-setsize={items.length}
          style={windowed ? { gridRowStart: i + 1 } : undefined}
          onFocus={windowed ? () => setFocused(i) : undefined}
          onBlur={windowed ? () => setFocused(-1) : undefined}>
          {children(items[i])}
        </li>
      ))}
      {count < items.length && (
        <li>
          <button type="button" className={`${styles.row} ${styles.rowButton} ${styles.more}`} aria-expanded={false}
            onClick={() => { expanding.current = true; onExpand(); }}>
            +{items.length - count}
          </button>
        </li>
      )}
    </ul>
  );
}
