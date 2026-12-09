"use client";

import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { SessionInfo } from "@/lib/types";
import { WorkbenchIcon } from "../workspace/WorkbenchIcon";
import { readSessionDragId, SESSION_DRAG_TYPE, type SessionBesideControls } from "../workspace/session-beside";
import type { Translate } from "./types";

/** 옆 창: each chat pane needs this much width; two panes and their gutter fit, or the split folds. */
const SPLIT_PANE_MIN_PX = 520;
const SPLIT_GUTTER_PX = 8;
/** The pane list in screen order. Keyed elements in one array let a pane keep its chat when roles trade. */
export function orderPanes(mainFirst: boolean, beside: ReactNode, main: ReactNode): ReactNode[] {
  if (!beside) return [main];
  return mainFirst ? [main, beside] : [beside, main];
}

/** 옆 창 layout: whether the two panes fit and show, the drop target for a dragged session, and the list's beside controls. */
export function useSplitView({
  isCompactWorkspace,
  isMobile,
  showChat,
  deckReplacesTranscript,
  besideSession,
  splitShownRef,
  showAuxiliaryDeck,
  inspectorPinned,
  translate,
  openBeside,
  fullSessions,
}: {
  isCompactWorkspace: boolean;
  isMobile: boolean;
  showChat: boolean;
  deckReplacesTranscript: boolean;
  besideSession: SessionInfo | null;
  splitShownRef: RefObject<boolean>;
  showAuxiliaryDeck: boolean;
  inspectorPinned: boolean;
  translate: Translate;
  openBeside: (session: SessionInfo) => void;
  fullSessions: SessionInfo[];
}) {
  const [chatLayoutWidth, setChatLayoutWidth] = useState(0);
  const [besideDropActive, setBesideDropActive] = useState(false);
  // Measures the conversation column (callback ref: the column remounts with the workspace views).
  const chatLayoutObserverRef = useRef<ResizeObserver | null>(null);
  const chatLayoutRef = useCallback((node: HTMLDivElement | null) => {
    chatLayoutObserverRef.current?.disconnect();
    chatLayoutObserverRef.current = null;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => {
      // Rounded down: a fractional width just short of two panes must not count as room for both.
      if (entry) setChatLayoutWidth(Math.floor(entry.contentRect.width));
    });
    observer.observe(node);
    chatLayoutObserverRef.current = observer;
  }, []);

  // 옆 창 needs the conversation on screen and room for two readable panes. On a narrower layout it
  // folds to the pane being typed in and returns when there is room again; compact and phone
  // layouts never split, and neither does a view that replaces the conversation.
  const splitAvailable = !isCompactWorkspace && !isMobile && showChat && !deckReplacesTranscript;
  const splitFits = chatLayoutWidth >= SPLIT_PANE_MIN_PX * 2 + SPLIT_GUTTER_PX;
  const splitShown = splitAvailable && splitFits && besideSession !== null;
  useLayoutEffect(() => { splitShownRef.current = splitShown; });
  const besideBlockedReason = splitFits
    ? null
    : translate(showAuxiliaryDeck && inspectorPinned ? "sidebar.openBesideNarrowDeck" : "sidebar.openBesideNarrow");
  const besideControls = useMemo<SessionBesideControls | null>(() => (
    splitAvailable
      ? { besideSessionId: splitShown ? besideSession?.id ?? null : null, blockedReason: besideBlockedReason, openBeside }
      : null
  ), [besideBlockedReason, besideSession?.id, openBeside, splitAvailable, splitShown]);

  const handleChatDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    if (!splitAvailable || !event.dataTransfer.types.includes(SESSION_DRAG_TYPE)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = splitFits ? "copy" : "none";
    if (!besideDropActive) setBesideDropActive(true);
  };
  const handleChatDragLeave = (event: React.DragEvent<HTMLDivElement>) => {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
    setBesideDropActive(false);
  };
  const handleChatDrop = (event: React.DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes(SESSION_DRAG_TYPE)) return;
    event.preventDefault();
    setBesideDropActive(false);
    if (!splitAvailable || !splitFits) return;
    const sessionId = readSessionDragId(event.dataTransfer);
    const session = sessionId ? fullSessions.find((listed) => listed.id === sessionId) : undefined;
    if (session) openBeside(session);
  };
  return {
    chatLayoutRef,
    besideDropActive,
    splitFits,
    splitShown,
    besideBlockedReason,
    besideControls,
    handleChatDragOver,
    handleChatDragLeave,
    handleChatDrop,
  };
}

/** A split pane's title row with its close button. */
export function ChatPaneHead({ title, onClose }: { title: string; onClose: () => void }) {
  const { t: translate } = useI18n();
  return (
    <div className="chat-pane-head">
      <span className="chat-pane-title" title={title}>{title}</span>
      <button
        type="button"
        className="chat-pane-close"
        onClick={onClose}
        aria-label={translate("workspace.closePane")}
        title={translate("workspace.closePane")}
      >
        <WorkbenchIcon name="x" size={14} />
      </button>
    </div>
  );
}
