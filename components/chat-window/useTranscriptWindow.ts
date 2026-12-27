import { workbench } from "@/lib/native/workbench";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { AgentMessage } from "@/lib/types";
import type { ConversationRenderItem } from "@/lib/transcript-plan";
import { buildChatSearchIndex } from "@/lib/chat-search";
import type { useAgentSession } from "@/hooks/useAgentSession";
import { captureScrollDistance, restoreScrollTop, TAIL_WINDOW, type RenderWindow } from "@/lib/chat-lazy-load";
import { moveWindow, visibleWindow } from "@/lib/native/render";

const EMPTY_SEARCH_INDEX: readonly string[] = [];

export interface ChatJumpRequest {
  id: number;
  sessionId: string;
  entryId: string;
}

type AgentSession = ReturnType<typeof useAgentSession>;

interface TranscriptWindowOptions extends Pick<AgentSession, "loading" | "entryIds" | "scrollContainerRef" | "pauseAutoFollow" | "resumeAutoFollow"> {
  main: ConversationRenderItem[];
  messages: AgentMessage[];
  sessionId: string | undefined;
  jumpRequest: ChatJumpRequest | null;
  onJumpHandled?: (id: number) => void;
  shellConnected: boolean;
}

/** Which part of the conversation is in the DOM and where the transcript scrolls: lazy pages, jumps and in-chat find. */
export function useTranscriptWindow({ main, messages, entryIds, loading, sessionId, scrollContainerRef, pauseAutoFollow, resumeAutoFollow, jumpRequest, onJumpHandled, shellConnected }: TranscriptWindowOptions) {
  // Only a window of the conversation is in the DOM: the last page, growing
  // upward as the reader scrolls to the top. A jump detaches it around an older
  // item; new messages then wait below until the reader returns to the latest.
  const [renderWindow, setRenderWindow] = useState<RenderWindow>(TAIL_WINDOW);
  const { startIndex, endIndex, hasLater } = visibleWindow(main.length, renderWindow);
  const detached = renderWindow.end !== null && hasLater;
  const mainLengthRef = useRef(main.length);
  mainLengthRef.current = main.length;
  const sentinelRef = useRef<HTMLDivElement>(null);
  const laterSentinelRef = useRef<HTMLDivElement>(null);
  const prevScrollDistanceRef = useRef<number | null>(null);

  // A detached window whose end the conversation no longer reaches (branch
  // switch, compaction) follows the tail again.
  useEffect(() => {
    if (renderWindow.end !== null && renderWindow.end >= main.length) setRenderWindow((current) => ({ count: current.count, end: null }));
  }, [renderWindow.end, main.length]);

  // Start the next small page just before the reader reaches the edge.
  useEffect(() => {
    const sentinel = sentinelRef.current;
    const container = scrollContainerRef.current;
    if (!sentinel || !container) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && sentinel.isConnected) {
          // Save distance from top before prepending to restore scroll later
          prevScrollDistanceRef.current = captureScrollDistance(container.scrollHeight, container.scrollTop);
          setRenderWindow((current) => moveWindow(current, mainLengthRef.current, "earlier"));
        }
      },
      { root: container, rootMargin: "320px 0px 0px" }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [renderWindow, main.length, scrollContainerRef]);

  // After more messages are prepended, restore the scroll position so the
  // viewport doesn't jump.
  useLayoutEffect(() => {
    if (prevScrollDistanceRef.current == null) return;
    const container = scrollContainerRef.current;
    if (!container) return;
    container.scrollTop = restoreScrollTop(container.scrollHeight, prevScrollDistanceRef.current);
    prevScrollDistanceRef.current = null;
  }, [renderWindow.count, scrollContainerRef]);

  // A detached window grows downward as the reader scrolls to its bottom.
  useEffect(() => {
    const sentinel = laterSentinelRef.current;
    const container = scrollContainerRef.current;
    if (!sentinel || !container) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && sentinel.isConnected) setRenderWindow((current) => moveWindow(current, mainLengthRef.current, "later"));
      },
      { root: container, rootMargin: "0px 0px 320px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [renderWindow, main.length, scrollContainerRef]);

  // --- Jumps: search hits, question rail, palette results ---
  const [flashItem, setFlashItem] = useState<number | null>(null);
  const [jumpTick, setJumpTick] = useState(0);
  const pendingJumpRef = useRef<number | null>(null);
  const jumpToItem = useCallback((item: number) => {
    pauseAutoFollow();
    pendingJumpRef.current = item;
    setFlashItem(null);
    setRenderWindow((current) => moveWindow(current, mainLengthRef.current, item));
    setJumpTick((tick) => tick + 1);
  }, [pauseAutoFollow]);
  useLayoutEffect(() => {
    const item = pendingJumpRef.current;
    const container = scrollContainerRef.current;
    if (item === null || !container) return;
    const holder = container.querySelector<HTMLElement>(`[data-chat-item="${item}"]`);
    if (!holder) return;
    pendingJumpRef.current = null;
    const range = document.createRange();
    range.selectNodeContents(holder);
    container.scrollTop += range.getBoundingClientRect().top - container.getBoundingClientRect().top - 24;
    setFlashItem(item);
  }, [jumpTick, renderWindow, main, scrollContainerRef]);
  useEffect(() => {
    if (flashItem === null) return;
    const timer = setTimeout(() => setFlashItem(null), 1800);
    return () => clearTimeout(timer);
  }, [flashItem]);
  // Back from a detached window: swap in the tail and land on its bottom at
  // once, so the new window's top sentinel never sees the viewport and
  // prepends mid-scroll. An attached window keeps its loaded range.
  const snapToTail = useCallback(() => {
    flushSync(() => setRenderWindow(TAIL_WINDOW));
    const container = scrollContainerRef.current;
    if (container) container.scrollTop = container.scrollHeight;
  }, [scrollContainerRef]);
  const returnToLatest = useCallback(() => {
    if (detached) snapToTail();
    resumeAutoFollow();
  }, [detached, snapToTail, resumeAutoFollow]);

  // A palette hit opens this session at one message. The entry may be gone from
  // the active branch (another branch, compacted away); then say so instead.
  const handledJumpRef = useRef<number | null>(null);
  const [jumpMissing, setJumpMissing] = useState(false);
  useEffect(() => {
    if (!jumpRequest) return;
    const messageIdx = entryIds.indexOf(jumpRequest.entryId);
    const action = workbench().jump(handledJumpRef.current === jumpRequest.id,
      jumpRequest.sessionId === sessionId, loading, messages.length, messageIdx);
    if (!action) return;
    handledJumpRef.current = jumpRequest.id;
    onJumpHandled?.(jumpRequest.id);
    if (action < 0) {
      setJumpMissing(true);
      return;
    }
    let target = 0;
    for (let position = 0; position < main.length; position++) {
      const idx = main[position].idx;
      if (idx > messageIdx) break;
      target = position;
      if (idx === messageIdx) break;
    }
    jumpToItem(target);
  }, [jumpRequest, sessionId, loading, messages.length, entryIds, main, jumpToItem, onJumpHandled]);
  useEffect(() => {
    if (!jumpMissing) return;
    const timer = setTimeout(() => setJumpMissing(false), 6000);
    return () => clearTimeout(timer);
  }, [jumpMissing]);

  // --- In-chat find (Ctrl/Cmd+F) over the whole conversation ---
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchFocusRequest, setSearchFocusRequest] = useState(0);
  const searchIndex = useMemo(
    () => (searchOpen ? buildChatSearchIndex(main, messages) : EMPTY_SEARCH_INDEX),
    [searchOpen, main, messages],
  );
  const revealSearchItem = useCallback((item: number) => {
    pauseAutoFollow();
    setRenderWindow((current) => moveWindow(current, mainLengthRef.current, item));
  }, [pauseAutoFollow]);
  const closeSearch = useCallback(() => setSearchOpen(false), []);
  useEffect(() => {
    // Two visible chats would race for Ctrl+F; the shell-connected one answers it.
    if (!shellConnected) return;
    const onKeyDown = (event: KeyboardEvent) => {
      // Avoid reading layout on ordinary typing, even in the inactive pane.
      if (event.key.toLowerCase() !== "f" || !(event.ctrlKey || event.metaKey)) return;
      const target = event.target instanceof Element ? event.target : null;
      const editable = target?.closest("input, textarea, select, [contenteditable='true']");
      if (!workbench().find_shortcut(event.defaultPrevented, event.isComposing, event.altKey, event.shiftKey,
        !!scrollContainerRef.current?.checkVisibility({ visibilityProperty: true }),
        !!target?.closest("[data-capture-keys], [role='dialog']"), !!editable,
        !!editable?.closest("[data-chat-composer], .chat-find-bar"))) return;
      event.preventDefault();
      setSearchOpen(true);
      setSearchFocusRequest((request) => request + 1);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [scrollContainerRef, shellConnected]);

  return {
    renderWindow, startIndex, endIndex, detached, sentinelRef, laterSentinelRef, flashItem, jumpToItem, snapToTail, returnToLatest,
    jumpMissing, searchOpen, searchFocusRequest, searchIndex, revealSearchItem, closeSearch,
  };
}
