import assert from "node:assert/strict";
import test from "node:test";
import { trackTranscriptBottom } from "./chat-window/transcriptResize";

test("a late interruption notice and a growing composer keep the last reply visible", () => {
  const pane = { scrollHeight: 4000, clientHeight: 624, clientWidth: 720, scrollTop: 3376 };
  const { resize } = trackTranscriptBottom(pane);
  pane.scrollHeight += 73;
  resize();
  assert.equal(pane.scrollTop, 3449);
  pane.scrollHeight += 18;
  pane.clientHeight -= 102;
  resize();
  assert.equal(pane.scrollTop, 3569);
});

test("reading just above the end survives resizes until the reader returns", () => {
  const pane = { scrollHeight: 4000, clientHeight: 600, clientWidth: 720, scrollTop: 3400 };
  const { resize } = trackTranscriptBottom(pane);
  pane.scrollTop -= 24;
  pane.scrollHeight += 91;
  resize();
  pane.clientHeight -= 79;
  resize();
  assert.equal(pane.scrollTop, 3376);
  pane.scrollTop = 3569.75;
  pane.clientHeight -= 20;
  resize();
  assert.equal(pane.scrollTop, 3590);
});

test("prepending history and hiding a pane do not discard the reading position", () => {
  const pane = { scrollHeight: 4000, clientHeight: 600, clientWidth: 720, scrollTop: 200 };
  const { resize } = trackTranscriptBottom(pane);
  Object.assign(pane, { scrollHeight: 0, clientHeight: 0, scrollTop: 0 });
  resize();
  Object.assign(pane, { scrollHeight: 4800, clientHeight: 600, scrollTop: 1000 });
  resize();
  assert.equal(pane.scrollTop, 1000);
});

test("a tracker created while hidden respects the restored reading position", () => {
  const pane = { scrollHeight: 0, clientHeight: 0, clientWidth: 0, scrollTop: 0 };
  const { scroll, resize } = trackTranscriptBottom(pane);
  Object.assign(pane, { scrollHeight: 4800, clientHeight: 600, clientWidth: 720, scrollTop: 1000 });
  scroll();
  resize();
  assert.equal(pane.scrollTop, 1000);
});

test("a pinned reader follows a width clamp and the dock settling in separate layouts", () => {
  const pane = { scrollHeight: 3129, clientHeight: 686, clientWidth: 390, scrollTop: 2443 };
  const { scroll, resize } = trackTranscriptBottom(pane);
  Object.assign(pane, { scrollHeight: 2617, clientHeight: 891, clientWidth: 1160, scrollTop: 1713 });
  scroll();
  resize();
  pane.clientHeight = 855;
  resize();
  assert.equal(pane.scrollTop, 1762);
});

test("browser anchoring inline turn cards follows the tail, not a reader who scrolled away", () => {
  for (const reading of [false, true]) {
    const pane = { scrollHeight: 2797, clientHeight: 763, clientWidth: 1800, scrollTop: 2034 };
    const { scroll, resize } = trackTranscriptBottom(pane);
    if (reading) {
      pane.scrollTop -= 500;
      scroll();
    }
    pane.scrollTop += 803;
    pane.scrollHeight += 1206;
    scroll();
    resize();
    assert.equal(pane.scrollTop, reading ? 2337 : 3240);
  }
});
