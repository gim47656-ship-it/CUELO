type Transcript = Pick<HTMLElement, "clientHeight" | "clientWidth" | "scrollHeight" | "scrollTop">;

/** Keep a pinned transcript pinned, even if its content and viewport resize together. */
export function trackTranscriptBottom(container: Transcript) {
  // A tracker can start while its pane is hidden. Zero bounds are not a
  // measurement of the reader's position before that pane was hidden.
  let previousWidth = container.clientHeight ? container.clientWidth : null;
  let previousMax = container.scrollHeight - container.clientHeight;
  let pinned = Math.abs(container.scrollTop - previousMax) <= 1;

  const scroll = () => {
    // A reflow can deliver a scroll event before ResizeObserver. Only update
    // reader intent while the measurements still describe the same layout.
    if (container.clientHeight && container.clientWidth === previousWidth &&
      container.scrollHeight - container.clientHeight === previousMax) {
      pinned = Math.abs(container.scrollTop - previousMax) <= 1;
    }
  };
  const resize = () => {
    // Hidden panes report zero for all dimensions; retain their last visible bounds.
    if (!container.clientHeight) return;
    const max = container.scrollHeight - container.clientHeight;
    // Native anchoring can move the viewport past its old limit when cards
    // expand above it. A width change can also clamp it to an intermediate
    // layout. In both cases the old position alone no longer tells us intent.
    const movedByLayout = previousWidth !== null &&
      (container.clientWidth !== previousWidth || container.scrollTop > previousMax);
    const follow = movedByLayout ? pinned : Math.abs(container.scrollTop - previousMax) <= 1;
    if (follow && Math.abs(container.scrollTop - max) > 1) {
      container.scrollTop = max;
    }
    previousWidth = container.clientWidth;
    previousMax = max;
    pinned = Math.abs(container.scrollTop - max) <= 1;
  };
  return { scroll, resize };
}
