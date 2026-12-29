"use client";
import { surface, Surface, dom } from "@/components/workbench";
import { requestPreview } from "@/lib/request-preview";

import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";

const TICK_HEIGHT = 24;
const OVERSCAN = 5;

export interface RailQuestion {
  /** Index of the question in the conversation items. */
  item: number;
  text: string;
}

interface QuestionRailProps {
  questions: readonly RailQuestion[];
  /** The transcript scroller whose `[data-chat-item]` holders mark item positions. */
  containerRef: RefObject<HTMLElement | null>;
  /** Changes whenever the rendered range of items changes. */
  layoutKey: string;
  onJump: (item: number) => void;
  label: string;
}

/**
 * A thin strip of ticks, one per question the user asked, in the transcript's
 * right margin (on phones inside the column padding, clear of the messages and
 * the composer). Each tick jumps to its question. Ticks keep a 24px pitch; a
 * longer list scrolls inside the strip. Up/Down/Home/End move between ticks.
 */
export function QuestionRail({ questions, containerRef, layoutKey, onJump, label }: QuestionRailProps) {
  const listRef = useRef<HTMLDivElement>(null);
  // The question the reader is at, or -1. Tracked here so scrolling re-renders
  // only the rail, never the transcript.
  const [activePosition, setActivePosition] = useState(-1);
  const [focusedPosition, setFocusedPosition] = useState(-1);
  const [range, setRange] = useState({ start: 0, end: 0 });
  const count = questions.length;
  // The strip is secondary: it mounts in its own task after the transcript's
  // first render instead of lengthening it.
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setMounted(true), 0);
    return () => clearTimeout(timer);
  }, []);
  const tracking = mounted && questions.length >= 2;

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !tracking) return;
    let frame = 0;
    // Holders only change with the rendered range (this effect's key); scroll
    // frames reuse the list instead of querying the DOM each time.
    let holders: NodeListOf<HTMLElement> | null = null;
    const update = () => {
      frame = 0;
      // The first rendered item still visible at the top; holders are in order.
      if (!holders?.[0]?.isConnected) holders = container.querySelectorAll<HTMLElement>("[data-chat-item]");
      const top = container.getBoundingClientRect().top + 8;
      let low = 0;
      let high = holders.length - 1;
      let first = holders.length - 1;
      while (low <= high) {
        const mid = (low + high) >> 1;
        const box = holders[mid].firstElementChild?.getBoundingClientRect();
        if (box && box.bottom > top) {
          first = mid;
          high = mid - 1;
        } else {
          low = mid + 1;
        }
      }
      const visibleItem = first >= 0 ? Number(holders[first].dataset.chatItem) : -1;
      low = 0;
      high = questions.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (questions[mid].item <= visibleItem) low = mid + 1;
        else high = mid;
      }
      setActivePosition(low - 1);
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    frame = requestAnimationFrame(update);
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      container.removeEventListener("scroll", onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [questions, tracking, layoutKey, containerRef]);

  // The track represents every question. Only visible ticks and the two keyboard
  // anchors need buttons, including when the rail is scrolled independently.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!tracking || !list) return;
    const update = () => {
      const start = Math.max(0, Math.floor(list.scrollTop / TICK_HEIGHT) - OVERSCAN);
      const end = Math.min(count, Math.ceil((list.scrollTop + list.clientHeight) / TICK_HEIGHT) + OVERSCAN);
      setRange((old) => old.start === start && old.end === end ? old : { start, end });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(list);
    list.addEventListener("scroll", update, { passive: true });
    return () => {
      observer.disconnect();
      list.removeEventListener("scroll", update);
    };
  }, [tracking, count]);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || activePosition < 0) return;
    const top = activePosition * TICK_HEIGHT;
    if (top < list.scrollTop || top + TICK_HEIGHT > list.scrollTop + list.clientHeight) {
      list.scrollTop = top - (list.clientHeight - TICK_HEIGHT) / 2;
    }
  }, [activePosition, tracking]);

  const pendingFocus = useRef<number | null>(null);
  const moveFocus = useCallback((event: KeyboardEvent<HTMLButtonElement>, position: number) => {
    const target = event.key === "ArrowUp" ? position - 1
      : event.key === "ArrowDown" ? position + 1
        : event.key === "Home" ? 0
          : event.key === "End" ? count - 1
            : null;
    if (target === null) return;
    event.preventDefault();
    const clamped = Math.max(0, Math.min(count - 1, target));
    if (clamped === position) return;
    pendingFocus.current = clamped;
    setFocusedPosition(clamped);
  }, [count]);
  useLayoutEffect(() => {
    if (pendingFocus.current === null) return;
    listRef.current?.querySelector<HTMLButtonElement>(`[data-tick="${pendingFocus.current}"]`)?.focus();
    pendingFocus.current = null;
  }, [focusedPosition]);

  if (!tracking) return null;
  // One tab stop for the whole strip: the active tick, or the first one.
  const focusPosition = activePosition >= 0 && activePosition < count ? activePosition : 0;
  const positions: number[] = [];
  for (let i = range.start; i < Math.min(range.end, count); i++) positions.push(i);
  for (const position of [focusPosition, focusedPosition]) {
    if (position >= 0 && position < count && !positions.includes(position)) positions.push(position);
  }
  return (
    <Surface name="question_rail" bindings={{
      questionRail: () => dom<"nav">({ "aria-label": label }),
      questionRailList: () => dom<"div">({
        ref: listRef,
        onFocus: (event) => setFocusedPosition(Number(event.target.dataset.tick)),
        onBlur: () => setFocusedPosition(-1),
      }),
      track: () => dom<"div">({ style: { position: "relative", flex: "none", height: count * TICK_HEIGHT } }),
      positionsRows: () => positions.map((position) => (
        <RailTick
          key={questions[position].item}
          question={questions[position]}
          position={position}
          count={count}
          active={position === activePosition}
          focusable={position === focusPosition}
          onJump={onJump}
          onMoveFocus={moveFocus}
        />
      )),
    }} />
  );
}

interface RailTickProps {
  question: RailQuestion;
  position: number;
  count: number;
  active: boolean;
  focusable: boolean;
  onJump: (item: number) => void;
  onMoveFocus: (event: KeyboardEvent<HTMLButtonElement>, position: number) => void;
}

// Memoized so moving through the conversation re-renders two ticks, not all.
const RailTick = memo(function RailTick({ question, position, count, active, focusable, onJump, onMoveFocus }: RailTickProps) {
  const text = requestPreview(question.text).trim();
  const preview = text.length > 140 ? `${text.slice(0, 140).replace(/[\uD800-\uDBFF]$/, "")}…` : text;
  return (
    surface("question_tick", [], {
      questionRailTick: () => dom<"button">({
        "data-tick": position,
        style: { top: position * TICK_HEIGHT, height: TICK_HEIGHT },
        tabIndex: focusable ? 0 : -1,
        "aria-current": active ? "true" : undefined,
        "aria-label": `${position + 1}/${count} ${preview}`,
        title: preview,
        onClick: () => onJump(question.item),
        onKeyDown: (event) => onMoveFocus(event, position),
      }),
    })
  );
});
