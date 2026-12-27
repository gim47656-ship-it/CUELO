import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { installDom } from "@/lib/test-dom";
import { handleGlobalKeyboardShortcut, registerAbortHandler, type UseGlobalKeyboardShortcutsOptions } from "./useKeyboardShortcuts";

const dom = installDom();
after(() => dom.restore());
afterEach(() => {
  registerAbortHandler(null);
  document.body.replaceChildren();
});

function dispatch(target: Element, init: KeyboardEventInit, options: UseGlobalKeyboardShortcutsOptions) {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  // happy-dom reports every Alt press as AltGraph. Model both physical keys
  // independently so ordinary Korean shortcuts and AltGr text are tested.
  const getModifierState = event.getModifierState.bind(event);
  event.getModifierState = (key) => key === "AltGraph" ? !!init.modifierAltGraph : getModifierState(key);
  target.addEventListener("keydown", (key) => handleGlobalKeyboardShortcut(key as KeyboardEvent, options), { once: true });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

test("Escape belongs to the top layer, then a dialog/editor, then a running agent", () => {
  const actions: string[] = [];
  registerAbortHandler(() => actions.push("abort"));
  const options = { enabled: false, onEscape: () => { actions.push("dismiss"); return false; } };
  const dialog = document.body.appendChild(document.createElement("div"));
  dialog.setAttribute("role", "dialog");
  const menu = dialog.appendChild(document.createElement("div"));
  menu.setAttribute("role", "menu");
  const editor = document.body.appendChild(document.createElement("textarea"));
  const escape = { key: "Escape" };
  assert.equal(dispatch(menu, escape, options), false);
  assert.deepEqual(actions, []);
  assert.equal(dispatch(dialog, escape, options), false);
  assert.equal(dispatch(editor, escape, options), false);
  assert.deepEqual(actions, ["dismiss", "dismiss"]);
  assert.equal(dispatch(document.body, escape, options), true);
  assert.deepEqual(actions, ["dismiss", "dismiss", "dismiss", "abort"]);
});

test("Korean Alt keys work only in the composer, never in a terminal or during composition", () => {
  const input = document.body.appendChild(document.createElement("textarea"));
  const chord = { key: "ㅓ", code: "KeyJ", altKey: true };
  const actions: string[] = [];
  const options = { dockActions: { previous: () => actions.push("previous") }, onToggleCommandPalette: () => actions.push("palette") };
  assert.equal(dispatch(input, chord, options), false);
  input.setAttribute("data-chat-composer", "");
  assert.equal(dispatch(input, { ...chord, isComposing: true }, options), false);
  assert.equal(dispatch(input, { ...chord, modifierAltGraph: true }, options), false);
  assert.equal(dispatch(input, chord, options), true);
  assert.equal(dispatch(input, { ...chord, repeat: true }, options), true);
  input.setAttribute("data-capture-keys", "");
  assert.equal(dispatch(input, chord, options), false);
  assert.equal(dispatch(input, { key: "k", metaKey: true }, options), false);
  assert.deepEqual(actions, ["previous"]);
});
