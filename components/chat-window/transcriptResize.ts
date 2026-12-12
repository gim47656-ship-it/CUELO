type Transcript = Pick<HTMLElement, "clientHeight" | "scrollHeight" | "scrollTop">;

/** Keep a pinned transcript pinned, even if its content and viewport resize together. */
export function trackTranscriptBottom(container: Transcript) {
  let previousMax = container.scrollHeight - container.clientHeight;
  return () => {
    // Hidden panes report zero for all dimensions; retain their last visible bounds.
    if (!container.clientHeight) return;
    const max = container.scrollHeight - container.clientHeight;
    // Read the live position against the *old* bottom so a reader who scrolled
    // away since the last resize stays put. scrollTop can be fractional.
    if (max > previousMax && Math.abs(container.scrollTop - previousMax) <= 1) {
      container.scrollTop = max;
    }
    previousMax = max;
  };
}
