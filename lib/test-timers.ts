/**
 * For tests that render a hook without ever unmounting it (`renderToStaticMarkup`, a fake React without effects): the
 * hook's own cleanup never runs, so a timer it set (the 30 s event-stream grace poll, for one) outlives the test and
 * later calls whatever `fetch` another test file has put on `globalThis` (CI run 48497206730). Call this before
 * rendering and the returned function from the test's cleanup: it clears every timer set in between.
 */
export function holdTestTimers(): () => void {
  const realSetTimeout = globalThis.setTimeout;
  const realSetInterval = globalThis.setInterval;
  const handles = new Set<ReturnType<typeof setTimeout>>();
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    const handle = realSetTimeout(callback, delay, ...args);
    handles.add(handle);
    return handle;
  }) as typeof setTimeout;
  globalThis.setInterval = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    const handle = realSetInterval(callback, delay, ...args);
    handles.add(handle);
    return handle;
  }) as typeof setInterval;
  return () => {
    globalThis.setTimeout = realSetTimeout;
    globalThis.setInterval = realSetInterval;
    for (const handle of handles) clearTimeout(handle);
    handles.clear();
  };
}
