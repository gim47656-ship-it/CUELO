import assert from "node:assert/strict";
import test from "node:test";
import { trackTranscriptBottom } from "./chat-window/transcriptResize";

test("a late interruption notice and a growing composer keep the last reply visible", () => {
  const pane = { scrollHeight: 4000, clientHeight: 624, scrollTop: 3376 };
  const resize = trackTranscriptBottom(pane);
  pane.scrollHeight += 73;
  resize();
  assert.equal(pane.scrollTop, 3449);
  pane.scrollHeight += 18;
  pane.clientHeight -= 102;
  resize();
  assert.equal(pane.scrollTop, 3569);
});

test("reading just above the end survives resizes until the reader returns", () => {
  const pane = { scrollHeight: 4000, clientHeight: 600, scrollTop: 3400 };
  const resize = trackTranscriptBottom(pane);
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
  const pane = { scrollHeight: 4000, clientHeight: 600, scrollTop: 200 };
  const resize = trackTranscriptBottom(pane);
  Object.assign(pane, { scrollHeight: 0, clientHeight: 0, scrollTop: 0 });
  resize();
  Object.assign(pane, { scrollHeight: 4800, clientHeight: 600, scrollTop: 1000 });
  resize();
  assert.equal(pane.scrollTop, 1000);
});
