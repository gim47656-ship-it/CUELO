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

test("Tab out of a key-capturing dialog does not expose background commands or abort", () => {
  const actions: string[] = [];
  registerAbortHandler(() => actions.push("abort"));
  const options = { dockActions: { changes: () => actions.push("files") } };
  const dialog = document.body.appendChild(document.createElement("dialog"));
  dialog.setAttribute("data-capture-keys", "");
  dialog.showModal();
  const chord = { key: "g", code: "KeyG", altKey: true };
  dispatch(document.body, chord, options);
  dispatch(document.body, { key: "Escape" }, options);
  assert.deepEqual(actions, []);
  dialog.close();
  dispatch(document.body, chord, options);
  assert.deepEqual(actions, ["files"]);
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

test("the Studio project shortcut leaves text entry, native commands and open prompts alone", () => {
  const studio = document.body.appendChild(document.createElement("div"));
  studio.className = "studio-application";
  const composer = studio.appendChild(document.createElement("textarea"));
  composer.dataset.ru = "composer";
  const actions: string[] = [];
  const options = { dockActions: { changes: () => actions.push("files") } };
  const chord = { key: "ㅎ", code: "KeyG", altKey: true };
  assert.equal(dispatch(composer, chord, options), true);
  assert.equal(dispatch(composer, { ...chord, repeat: true }, options), true);
  assert.equal(dispatch(composer, { ...chord, modifierAltGraph: true }, options), false);
  assert.equal(dispatch(composer, { ...chord, isComposing: true }, options), false);
  assert.equal(dispatch(composer, { key: "k", ctrlKey: true }, options), false);
  assert.equal(dispatch(composer, { key: "j", altKey: true }, options), false);
  assert.equal(dispatch(studio.appendChild(document.createElement("input")), chord, options), false);
  const layer = studio.appendChild(document.createElement("div"));
  for (const key of ["actions", "completion", "question"]) {
    layer.dataset.ru = key;
    assert.equal(dispatch(composer, chord, options), false);
    assert.equal(dispatch(document.body, chord, options), false);
  }
  layer.remove();
  assert.equal(dispatch(document.body, { ...chord, key: "g" }, options), true);
  assert.deepEqual(actions, ["files", "files"]);
});
