import { afterEach, expect, spyOn, test } from "bun:test";
import { createMaintenanceWatch, subscribeUpdateMaintenance } from "./maintenance-heartbeat";
import type { UpdateMutationBlock } from "./update-maintenance";

const block = (phase: string): UpdateMutationBlock => ({ requestId: "a".repeat(32), stageHash: "b".repeat(64), phase } as UpdateMutationBlock);

afterEach(() => {
  globalThis.__cueloMaintenanceWatch = undefined;
});

test("one read per tick serves every listener, and each listener gets each new phase once", () => {
  let current: UpdateMutationBlock | null = null;
  let reads = 0;
  const watch = createMaintenanceWatch(() => { reads++; return current; }, 60_000);
  const first: string[] = [];
  const second: string[] = [];
  const stopFirst = watch.subscribe((value) => first.push(value.phase));
  watch.tick();
  expect(first).toEqual([]);

  current = block("DRAINING");
  watch.tick();
  watch.tick();
  // A stream that joins mid-maintenance still hears the active phase on its first tick.
  const stopSecond = watch.subscribe((value) => second.push(value.phase));
  watch.tick();
  // A null read between phases neither notifies nor resets, so the same phase is not resent.
  current = null;
  watch.tick();
  current = block("DRAINING");
  watch.tick();
  current = block("QUIESCENT");
  watch.tick();

  expect(reads).toBe(7);
  expect(first).toEqual(["DRAINING", "QUIESCENT"]);
  expect(second).toEqual(["DRAINING", "QUIESCENT"]);
  stopFirst();
  stopSecond();
});

test("the shared interval starts with the first listener and stops only after the last one leaves", () => {
  const intervals = spyOn(globalThis, "setInterval");
  const cleared = spyOn(globalThis, "clearInterval");
  try {
    const watch = createMaintenanceWatch(() => null, 60_000);
    const stops = [watch.subscribe(() => {}), watch.subscribe(() => {}), watch.subscribe(() => {})];
    expect(intervals).toHaveBeenCalledTimes(1);
    const handle = intervals.mock.results[0]?.value as ReturnType<typeof setInterval>;
    stops[0]();
    stops[0]();
    stops[1]();
    expect(cleared).not.toHaveBeenCalled();
    expect(watch.listenerCount).toBe(1);
    stops[2]();
    expect(watch.listenerCount).toBe(0);
    expect(cleared).toHaveBeenCalledTimes(1);
    expect(cleared.mock.calls[0]?.[0]).toBe(handle);

    // A later stream restarts one interval.
    const again = watch.subscribe(() => {});
    expect(intervals).toHaveBeenCalledTimes(2);
    again();
    expect(cleared).toHaveBeenCalledTimes(2);
  } finally {
    intervals.mockRestore();
    cleared.mockRestore();
  }
});

test("a failed read or a failing stream does not stop delivery to the others", () => {
  let fail = true;
  const watch = createMaintenanceWatch(() => {
    if (fail) throw new Error("receipt unreadable");
    return block("DRAINING");
  }, 60_000);
  const received: string[] = [];
  let unsubscribeClosed = () => {};
  unsubscribeClosed = watch.subscribe(() => {
    // A closed SSE stream throws on write and releases its subscription in the same call.
    unsubscribeClosed();
    throw new TypeError("Controller is already closed");
  });
  const stop = watch.subscribe((value) => received.push(value.phase));
  watch.tick();
  expect(received).toEqual([]);
  fail = false;
  watch.tick();
  expect(received).toEqual(["DRAINING"]);
  expect(watch.listenerCount).toBe(1);
  stop();
});

test("a listener removed by an earlier listener in the same tick is not notified", () => {
  const watch = createMaintenanceWatch(() => block("DRAINING"), 60_000);
  const received: string[] = [];
  let stopSecond = () => {};
  const stopFirst = watch.subscribe(() => stopSecond());
  stopSecond = watch.subscribe((value) => received.push(value.phase));
  watch.tick();
  expect(received).toEqual([]);
  stopFirst();
});

test("all subscribers in the process share one poller", () => {
  const intervals = spyOn(globalThis, "setInterval");
  try {
    const stops = [subscribeUpdateMaintenance(() => {}), subscribeUpdateMaintenance(() => {})];
    expect(intervals).toHaveBeenCalledTimes(1);
    expect(globalThis.__cueloMaintenanceWatch?.listenerCount).toBe(2);
    for (const stop of stops) stop();
    expect(globalThis.__cueloMaintenanceWatch?.listenerCount).toBe(0);
  } finally {
    intervals.mockRestore();
  }
});
