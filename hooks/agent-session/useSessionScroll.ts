import { useCallback, useEffect, useLayoutEffect } from "react";
import { PROGRAMMATIC_SCROLL_IGNORE_MS, USER_SCROLL_INTENT_MS, AUTO_FOLLOW_BOTTOM_THRESHOLD_PX, SCROLL_KEYS } from "./helpers";
import type { SessionStateApi } from "./useSessionState";
import type { SessionLoadingApi } from "./useSessionLoading";
import type { SessionOverlaysApi } from "./useSessionOverlays";
import type { SessionTransportApi } from "./useSessionTransport";
import type { SessionControlsApi } from "./useSessionControls";
import type { SessionModelControlsApi } from "./useSessionModelControls";

export function useAutoFollow(ctx: SessionStateApi & SessionLoadingApi & SessionOverlaysApi & SessionTransportApi & SessionControlsApi & SessionModelControlsApi) {
  const {
    agentRunningRef, bashRunningRef, completionScrollAllowedRef, setAutoFollowPaused,
    userScrollIntentUntilRef, middleScrollRef, ignoreProgrammaticScrollUntilRef, setAutoFollowRef,
    messagesEndRef, scrollContainerRef,
  } = ctx;

  // Single writer for the follow flag so the ref (read by the scroll effects)
  // and the state (read by the jump-to-bottom button) never drift apart.
  const setAutoFollow = useCallback((following: boolean) => {
    completionScrollAllowedRef.current = following;
    setAutoFollowPaused((paused) => (paused === !following ? paused : !following));
  }, [completionScrollAllowedRef, setAutoFollowPaused]);
  setAutoFollowRef.current = (following) => {
    middleScrollRef.current = null;
    setAutoFollow(following);
  };

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    ignoreProgrammaticScrollUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_IGNORE_MS;
    messagesEndRef.current?.scrollIntoView({ behavior });
  }, [ignoreProgrammaticScrollUntilRef, messagesEndRef]);

  const resumeAutoFollow = useCallback(() => {
    // Clear any lingering intent window so the smooth scroll we are about to
    // start is not mistaken for the user scrolling away again.
    userScrollIntentUntilRef.current = 0;
    middleScrollRef.current = null;
    setAutoFollow(true);
    scrollToBottom("smooth");
  }, [scrollToBottom, setAutoFollow, middleScrollRef, userScrollIntentUntilRef]);

  /** A jump (search, question rail, palette hit) leaves the bottom on purpose; stop following. */
  const pauseAutoFollow = useCallback(() => {
    userScrollIntentUntilRef.current = 0;
    middleScrollRef.current = null;
    setAutoFollow(false);
  }, [setAutoFollow, middleScrollRef, userScrollIntentUntilRef]);

  const finishMiddleScroll = useCallback(() => {
    if (!middleScrollRef.current) return;
    middleScrollRef.current = null;
    const container = scrollContainerRef.current;
    if (container) setAutoFollow(container.scrollHeight - container.scrollTop - container.clientHeight <= AUTO_FOLLOW_BOTTOM_THRESHOLD_PX);
  }, [setAutoFollow, middleScrollRef, scrollContainerRef]);

  const markUserScrollIntent = useCallback((event: Event) => {
    if (
      event instanceof PointerEvent && event.pointerType === "mouse" && event.button === 1
      && !(event.target instanceof Element && event.target.closest("a[href], input, textarea"))
      && !(event.target instanceof HTMLElement && event.target.isContentEditable)
    ) {
      if (middleScrollRef.current) {
        finishMiddleScroll();
        return;
      }
      pauseAutoFollow();
      const container = scrollContainerRef.current;
      middleScrollRef.current = container ? { top: container.scrollTop, moved: false, released: false } : null;
      return;
    }
    finishMiddleScroll();
    if (event instanceof KeyboardEvent) {
      if (!SCROLL_KEYS.has(event.key)) return;
      if (event.target instanceof Element && event.target.closest("input, textarea, [contenteditable='true']")) return;
    }
    userScrollIntentUntilRef.current = Date.now() + USER_SCROLL_INTENT_MS;
  }, [finishMiddleScroll, pauseAutoFollow, middleScrollRef, scrollContainerRef, userScrollIntentUntilRef]);

  const handleScrollPositionChange = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    // The native gesture owns scrolling until it ends. App-driven scrollTo
    // would fight it and emit scrollend events indistinguishable from its end.
    const middleScroll = middleScrollRef.current;
    if (middleScroll !== null) {
      const previousTop = middleScroll.top;
      middleScroll.moved ||= container.scrollTop !== previousTop;
      middleScroll.top = container.scrollTop;
      return;
    }
    if (!agentRunningRef.current && !bashRunningRef.current) return;
    const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
    // The auto-follow effect refreshes the programmatic-scroll window on every
    // streaming chunk, so during a stream it is always open. Honour a scroll
    // the user actually drove (wheel/touch/pointer/keys) regardless of it,
    // otherwise following could never be paused mid-turn.
    const userDriven = Date.now() <= userScrollIntentUntilRef.current;
    if (!userDriven && Date.now() < ignoreProgrammaticScrollUntilRef.current) return;
    if (distanceFromBottom <= AUTO_FOLLOW_BOTTOM_THRESHOLD_PX) {
      setAutoFollow(true);
      return;
    }
    if (userDriven) {
      setAutoFollow(false);
    }
  }, [setAutoFollow, agentRunningRef, bashRunningRef, ignoreProgrammaticScrollUntilRef, middleScrollRef, scrollContainerRef, userScrollIntentUntilRef]);

  return {
    scrollToBottom, resumeAutoFollow, pauseAutoFollow, finishMiddleScroll, markUserScrollIntent,
    handleScrollPositionChange,
  };
}

export type AutoFollowApi = ReturnType<typeof useAutoFollow>;

export function useAutoFollowEffects(ctx: SessionStateApi & SessionLoadingApi & SessionOverlaysApi & SessionTransportApi & SessionControlsApi & SessionModelControlsApi & AutoFollowApi) {
  const {
    loading, messages, streamState, agentRunning, bashRunning, pendingBash, agentPhase, agentRunningRef,
    bashRunningRef, initialScrollDoneRef, completionScrollAllowedRef, middleScrollRef,
    ignoreProgrammaticScrollUntilRef, scrollContainerRef, transitioningRef, mountedAtRef, opts,
    scrollToBottom, finishMiddleScroll, markUserScrollIntent, handleScrollPositionChange,
  } = ctx;

  useEffect(() => {
    const handleMiddlePointerUp = (event: PointerEvent) => {
      const middleScroll = middleScrollRef.current;
      if (!middleScroll) return;
      // Chromium consumes the cancelling pointerdown, but still sends pointerup.
      // The first unmoved middle release starts toggle mode; later clicks end it.
      if (
        event.button !== 1 || middleScroll.released || middleScroll.moved
        || !(event.target instanceof Node && scrollContainerRef.current?.contains(event.target))
      ) finishMiddleScroll();
      else middleScroll.released = true;
    };
    window.addEventListener("pointerup", handleMiddlePointerUp, true);
    window.addEventListener("keydown", markUserScrollIntent);
    return () => {
      window.removeEventListener("pointerup", handleMiddlePointerUp, true);
      window.removeEventListener("keydown", markUserScrollIntent);
    };
  }, [finishMiddleScroll, markUserScrollIntent, middleScrollRef, scrollContainerRef]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const endMiddleScroll = () => {
      // A queued programmatic scrollend can arrive just after middle pointerdown.
      if (middleScrollRef.current?.moved) finishMiddleScroll();
    };
    container.addEventListener("pointerdown", markUserScrollIntent, { passive: true });
    container.addEventListener("wheel", markUserScrollIntent, { passive: true });
    container.addEventListener("touchstart", markUserScrollIntent, { passive: true });
    container.addEventListener("scroll", handleScrollPositionChange, { passive: true });
    container.addEventListener("scrollend", endMiddleScroll, { passive: true });
    return () => {
      container.removeEventListener("pointerdown", markUserScrollIntent);
      container.removeEventListener("wheel", markUserScrollIntent);
      container.removeEventListener("touchstart", markUserScrollIntent);
      container.removeEventListener("scroll", handleScrollPositionChange);
      container.removeEventListener("scrollend", endMiddleScroll);
    };
  }, [messages.length, loading, finishMiddleScroll, handleScrollPositionChange, markUserScrollIntent, middleScrollRef, scrollContainerRef]);

  useEffect(() => {
    if (transitioningRef.current) return;
    if ((!agentRunning && !bashRunning) || !completionScrollAllowedRef.current) return;
    const container = scrollContainerRef.current;
    if (!container) return;
    const frame = requestAnimationFrame(() => {
      if (!completionScrollAllowedRef.current) return;
      ignoreProgrammaticScrollUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_IGNORE_MS;
      container.scrollTo({ top: container.scrollHeight, behavior: "instant" });
    });
    return () => cancelAnimationFrame(frame);
  }, [agentRunning, bashRunning, messages.length, streamState.streamingMessage, agentPhase, pendingBash, opts.transitioning, completionScrollAllowedRef, ignoreProgrammaticScrollUntilRef, scrollContainerRef, transitioningRef]);

  useLayoutEffect(() => {
    if (messages.length === 0) return;
    if (!initialScrollDoneRef.current) {
      initialScrollDoneRef.current = true;
      scrollToBottom("instant");
      return;
    }
    if (transitioningRef.current) return;
    if (completionScrollAllowedRef.current) {
      const recentMount = Date.now() - mountedAtRef.current < 1500;
      scrollToBottom(agentRunningRef.current || bashRunningRef.current || recentMount ? "instant" : "smooth");
    }
  }, [messages.length, agentRunning, bashRunning, scrollToBottom, opts.transitioning, agentRunningRef, bashRunningRef, completionScrollAllowedRef, initialScrollDoneRef, mountedAtRef, transitioningRef]);
}
