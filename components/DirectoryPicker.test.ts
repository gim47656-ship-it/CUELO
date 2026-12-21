import assert from "node:assert/strict";
import test from "node:test";
import type { KeyboardEvent } from "react";
import { keepTabInside } from "./DirectoryPicker";

// Deliberately partial DOM: only what the Tab handler reads (visible focusables, containment, focus).
function picker(count: number) {
  const focused: string[] = [];
  const items = Array.from({ length: count }, (_, index) => ({
    id: `item-${index}`,
    getClientRects: () => [{}],
    focus() { focused.push(this.id); },
  }));
  const root = { querySelectorAll: () => items, contains: (node: unknown) => items.includes(node as typeof items[number]) };
  const press = (active: unknown, shiftKey = false) => {
    const scope = globalThis as { document?: unknown };
    const previous = scope.document;
    scope.document = { activeElement: active };
    let prevented = false;
    try {
      keepTabInside({ currentTarget: root, shiftKey, preventDefault: () => { prevented = true; } } as unknown as KeyboardEvent<HTMLElement>);
    } finally {
      scope.document = previous;
    }
    return prevented;
  };
  return { items, focused, press, root };
}

test("Tab on the last control wraps to the first instead of leaving the picker", () => {
  const { items, focused, press } = picker(3);
  assert.equal(press(items[2]), true);
  assert.deepEqual(focused, ["item-0"]);
});

test("Shift+Tab on the first control wraps to the last", () => {
  const { items, focused, press } = picker(3);
  assert.equal(press(items[0], true), true);
  assert.deepEqual(focused, ["item-2"]);
});

test("Tab between inner controls is left to the browser", () => {
  const { items, focused, press } = picker(3);
  assert.equal(press(items[1]), false);
  assert.deepEqual(focused, []);
});

test("focus outside the picker is pulled back in", () => {
  const { focused, press } = picker(2);
  assert.equal(press({ id: "page-button" }), true);
  assert.deepEqual(focused, ["item-0"]);
});

test("Shift+Tab from the focused backdrop wraps to the last control", () => {
  const { focused, press, root } = picker(3);
  assert.equal(press(root, true), true);
  assert.deepEqual(focused, ["item-2"]);
});
