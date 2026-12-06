import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { AgentMessage } from "@/lib/types";
import type { ConversationRenderItem } from "@/lib/transcript-plan";
import { buildChatSearchIndex } from "@/lib/chat-search";
import type { useAgentSession } from "@/hooks/useAgentSession";
import { captureScrollDistance, getVisibleRenderWindow, loadEarlier, loadLater, restoreScrollTop, TAIL_WINDOW, windowAround, type RenderWindow } from "@/lib/chat-lazy-load";
import { TOOL_RUN_FIND_EVENT, TOOL_RUN_ITEMS_ATTRIBUTE, TOOL_RUN_REVEAL_EVENT } from "@/lib/tool-run-summary";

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
  const { startIndex, endIndex, hasLater } = getVisibleRenderWindow(main.length, renderWindow);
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

  // IntersectionObserver on the sentinel div at the top of the message list.
  // When it becomes visible, load the next page of older messages.
  useEffect(() => {
    const sentinel = sentinelRef.current;
    const container = scrollContainerRef.current;
    if (!sentinel || !container) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          // Save distance from top before prepending to restore scroll later
          prevScrollDistanceRef.current = captureScrollDistance(container.scrollHeight, container.scrollTop);
          setRenderWindow((current) => loadEarlier(current));
        }
      },
      { root: container, threshold: 0 }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [renderWindow, main.length, scrollContainerRef]);

  // After more messages are prepended, restore the scroll position so the
  // viewport doesn't jump.
  useEffect(() => {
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
        if (entries[0]?.isIntersecting) setRenderWindow((current) => loadLater(mainLengthRef.current, current));
      },
      { root: container, threshold: 0 },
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
    setRenderWindow((current) => windowAround(mainLengthRef.current, item, current));
    setJumpTick((tick) => tick + 1);
  }, [pauseAutoFollow]);
  useLayoutEffect(() => {
    const item = pendingJumpRef.current;
    const container = scrollContainerRef.current;
    if (item === null || !container) return;
    const holder = container.querySelector<HTMLElement>(`[data-chat-item="${item}"]`);
    if (!holder) {
      // The item is folded into a collapsed tool-run line: open that group
      // (a synchronous update from this layout effect) and land on the next pass.
      const group = container.querySelector<HTMLElement>(`[${TOOL_RUN_ITEMS_ATTRIBUTE}~="${item}"][data-open="false"]`);
      if (group) {
        group.dispatchEvent(new Event(TOOL_RUN_REVEAL_EVENT));
        setJumpTick((tick) => tick + 1);
      }
      return;
    }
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
    if (!jumpRequest || handledJumpRef.current === jumpRequest.id) return;
    if (jumpRequest.sessionId !== sessionId || loading || messages.length === 0) return;
    handledJumpRef.current = jumpRequest.id;
    onJumpHandled?.(jumpRequest.id);
    const messageIdx = entryIds.indexOf(jumpRequest.entryId);
    if (messageIdx < 0) {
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
    setRenderWindow((current) => windowAround(mainLengthRef.current, item, current));
  }, [pauseAutoFollow]);
  const closeSearch = useCallback(() => setSearchOpen(false), []);
  // Find matches the DOM, so while it is open every tool-run group in view is
  // open too; closing it folds them back to the reader's own choice.
  const findGroupsOpenRef = useRef(false);
  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || (!searchOpen && !findGroupsOpenRef.current)) return;
    findGroupsOpenRef.current = searchOpen;
    for (const group of container.querySelectorAll<HTMLElement>(`[${TOOL_RUN_ITEMS_ATTRIBUTE}]`)) {
      group.dispatchEvent(new CustomEvent(TOOL_RUN_FIND_EVENT, { detail: searchOpen }));
    }
  }, [searchOpen, renderWindow, main, scrollContainerRef]);
  useEffect(() => {
    // Two visible chats would race for Ctrl+F; the shell-connected one answers it.
    if (!shellConnected) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return;
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "f") return;
      const container = scrollContainerRef.current;
      // Only the chat the reader is looking at: not a replaced transcript or a covered one.
      if (!container || !container.checkVisibility({ visibilityProperty: true })) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("[data-capture-keys], [role='dialog']")) return;
      const editable = target?.closest("input, textarea, select, [contenteditable='true']");
      if (editable && !editable.closest("[data-chat-composer], .chat-find-bar")) return;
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
