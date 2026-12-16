import test from "node:test";
import assert from "node:assert/strict";

async function loadSubject() {
  return import("./chat-lazy-load.ts");
}

test("the tail window shows only the last visible render items", async () => {
  const { getVisibleRenderWindow, TAIL_WINDOW, VISIBLE_PAGE_SIZE } = await loadSubject();
  assert.deepEqual(getVisibleRenderWindow(200, TAIL_WINDOW), { startIndex: 200 - VISIBLE_PAGE_SIZE, endIndex: 200, hasMore: true, hasLater: false });
});

test("shows all render items when the visible count reaches the total", async () => {
  const { getVisibleRenderWindow, TAIL_WINDOW, VISIBLE_PAGE_SIZE } = await loadSubject();
  for (const total of [1, VISIBLE_PAGE_SIZE]) {
    assert.deepEqual(getVisibleRenderWindow(total, TAIL_WINDOW), { startIndex: 0, endIndex: total, hasMore: false, hasLater: false });
  }
  assert.deepEqual(getVisibleRenderWindow(0, TAIL_WINDOW), { startIndex: 0, endIndex: 0, hasMore: false, hasLater: false });
});

test("continues paging earlier items when render items outnumber source messages", async () => {
  const { loadEarlier, getVisibleRenderWindow, TAIL_WINDOW, VISIBLE_PAGE_SIZE } = await loadSubject();
  const total = VISIBLE_PAGE_SIZE * 2 + 1;
  const window = loadEarlier(TAIL_WINDOW);
  assert.equal(getVisibleRenderWindow(total, window).startIndex, 1);
  assert.deepEqual(getVisibleRenderWindow(total, loadEarlier(window)), { startIndex: 0, endIndex: total, hasMore: false, hasLater: false });
});

test("a jump to an old item detaches a window around it; new items stay outside until it re-attaches", async () => {
  const { windowAround, loadLater, getVisibleRenderWindow, TAIL_WINDOW, VISIBLE_PAGE_SIZE } = await loadSubject();
  const detached = windowAround(1000, 3, TAIL_WINDOW);
  assert.deepEqual(getVisibleRenderWindow(1000, detached), { startIndex: 0, endIndex: VISIBLE_PAGE_SIZE, hasMore: false, hasLater: true });
  // Messages arriving meanwhile do not move the detached window.
  assert.deepEqual(getVisibleRenderWindow(1010, detached), getVisibleRenderWindow(1000, detached));

  const middle = windowAround(1000, 500, TAIL_WINDOW);
  const { startIndex, endIndex } = getVisibleRenderWindow(1000, middle);
  assert.ok(startIndex < 500 && endIndex > 500);
  assert.equal(windowAround(1000, endIndex - 1, middle), middle, "an item already rendered keeps the window");

  // Paging down keeps the top where it is and re-attaches at the tail.
  let window = middle;
  while (window.end !== null) window = loadLater(1000, window);
  assert.deepEqual(getVisibleRenderWindow(1000, window), { startIndex, endIndex: 1000, hasMore: true, hasLater: false });
});

test("a jump near the end stays attached to the tail", async () => {
  const { windowAround, TAIL_WINDOW } = await loadSubject();
  const nearEnd = windowAround(100, 95, { count: 3, end: null });
  assert.equal(nearEnd.end, null);
  assert.ok(nearEnd.count >= 5);
  assert.equal(windowAround(100, 99, TAIL_WINDOW), TAIL_WINDOW);
});

test("restores the viewport after prepending content", async () => {
  const { captureScrollDistance, restoreScrollTop } = await loadSubject();
  const savedDistance = captureScrollDistance(2000, 500);

  assert.equal(savedDistance, 1500);
  assert.equal(restoreScrollTop(2500, savedDistance), 1000);
});

test("restores top and bottom boundary positions", async () => {
  const { captureScrollDistance, restoreScrollTop } = await loadSubject();
  assert.equal(restoreScrollTop(3000, captureScrollDistance(2000, 0)), 1000);
  assert.equal(restoreScrollTop(3000, captureScrollDistance(2000, 2000)), 3000);
});
