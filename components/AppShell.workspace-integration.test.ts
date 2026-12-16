import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_WORKSPACE_LAYOUT_STATE, reduceWorkspaceLayout } from "../lib/workspace-layout";
import { createSideChatHistoryStore, resolveSidePanelSessionPath } from "../lib/hanse-sidechat-client";
import { handleGlobalKeyboardShortcut, registerAbortHandler, updateGlobalShortcutComposition } from "../hooks/useKeyboardShortcuts";


function keyboardEvent(overrides: Partial<Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "isComposing" | "keyCode">> = {}) {
  const event = {
    key: "",
    code: "",
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    keyCode: 0,
    defaultPrevented: false,
    target: null,
    prevented: false,
    stopped: false,
    preventDefault() {
      this.defaultPrevented = true;
      this.prevented = true;
    },
    stopPropagation() {
      this.stopped = true;
    },
    ...overrides,
  };
  // Deliberately partial KeyboardEvent: only the fields the shortcut handler reads.
  return event as unknown as KeyboardEvent & { prevented: boolean; stopped: boolean };
}

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    getItem(key: string) {
      return values.get(key) ?? null;
    },
    setItem(key: string, value: unknown) {
      values.set(key, String(value));
    },
    removeItem(key: string) {
      values.delete(key);
    },
    key(index: number) {
      return [...values.keys()][index] ?? null;
    },
  };
}

test("session views and transient layers remain mutually exclusive", () => {
  const drawer = reduceWorkspaceLayout(DEFAULT_WORKSPACE_LAYOUT_STATE, {
    type: "open-layer",
    layer: "navigator-drawer",
  });
  const palette = reduceWorkspaceLayout(drawer, {
    type: "open-layer",
    layer: "command-palette",
  });
  assert.equal(palette.transientLayer, "command-palette");

  const resource = reduceWorkspaceLayout(palette, {
    type: "select-view",
    view: "resource",
  });
  assert.deepEqual(resource, { activeView: "resource", transientLayer: null, deckExpanded: false });
});

test("side-chat cleanup waits for a complete census", () => {
  const store = createSideChatHistoryStore(memoryStorage(), { now: () => 100 });
  store.append("missing-session", { q: "question", a: "answer", at: 1 });

  store.cleanup({ sessions: [], complete: false });
  assert.equal(store.read("missing-session").length, 1);

  store.cleanup({ sessions: [], complete: true });
  assert.equal(store.read("missing-session").length, 0);
});

test("a session created in this tab gives the side panels its loaded file before the list has it", () => {
  // handleSessionCreated/handleSessionForked select the session with an empty path; the list
  // lookup at that moment can run before the session file exists.
  const created = { id: "01a0dc45-0000-7000-8000-000000000001", path: "" };
  const loaded = { sessionId: created.id, sessionFile: "C:/profile/sessions/created.jsonl" };
  assert.equal(resolveSidePanelSessionPath(created, loaded), "C:/profile/sessions/created.jsonl");
  assert.equal(resolveSidePanelSessionPath(created, { ...loaded, sessionId: "another-session" }), null);
  assert.equal(resolveSidePanelSessionPath(created, { sessionId: created.id }), null);
  assert.equal(
    resolveSidePanelSessionPath({ ...created, path: "C:/profile/sessions/listed.jsonl" }, loaded),
    "C:/profile/sessions/listed.jsonl",
  );
  assert.equal(resolveSidePanelSessionPath(null, loaded), null);
});

test("Escape dismisses the top application layer before abort", () => {
  let dismissed = 0;
  let aborted = 0;
  registerAbortHandler(() => { aborted += 1; });
  const event = keyboardEvent({ key: "Escape" });

  assert.equal(handleGlobalKeyboardShortcut(event, {
    onEscape: () => {
      dismissed += 1;
      return true;
    },
  }), true);
  assert.equal(dismissed, 1);
  assert.equal(aborted, 0);
  assert.equal(event.prevented, true);
  assert.equal(event.stopped, true);
  registerAbortHandler(null);
});

test("non-reserved cycle shortcut and resource shortcut remain reachable", () => {
  const cycles: number[] = [];
  let resources = 0;
  const cycleEvent = keyboardEvent({
    key: ">",
    code: "Period",
    ctrlKey: true,
    shiftKey: true,
  });
  const resourceEvent = keyboardEvent({ key: "u", code: "KeyU", ctrlKey: true });

  handleGlobalKeyboardShortcut(cycleEvent, { onCycleView: (direction) => cycles.push(direction) });
  handleGlobalKeyboardShortcut(resourceEvent, { onToggleResources: () => { resources += 1; } });

  assert.deepEqual(cycles, [1]);
  assert.equal(resources, 1);
  assert.equal(cycleEvent.prevented, true);
  assert.equal(resourceEvent.prevented, true);
});

test("palette, navigator, and project-session shortcuts dispatch their actions", () => {
  const actions: string[] = [];
  handleGlobalKeyboardShortcut(
    keyboardEvent({ key: "k", code: "KeyK", ctrlKey: true }),
    { onToggleCommandPalette: () => actions.push("palette") },
  );
  handleGlobalKeyboardShortcut(
    keyboardEvent({ key: "b", code: "KeyB", ctrlKey: true }),
    { onToggleNavigator: () => actions.push("navigator") },
  );
  handleGlobalKeyboardShortcut(
    keyboardEvent({ key: "ArrowUp", code: "ArrowUp", altKey: true }),
    { onNavigateSession: (direction) => actions.push(`session:${direction}`) },
  );
  handleGlobalKeyboardShortcut(
    keyboardEvent({ key: "ArrowDown", code: "ArrowDown", altKey: true }),
    { onNavigateSession: (direction) => actions.push(`session:${direction}`) },
  );
  assert.deepEqual(actions, ["palette", "navigator", "session:-1", "session:1"]);
});

test("desktop actions respect Korean input, unavailable commands and other modifiers", () => {
  const actions: string[] = [];
  const options = { dockActions: {
    previous: () => actions.push("previous"),
    changes: () => actions.push("changes"),
    log: () => actions.push("log"),
    composer: () => actions.push("composer"),
  } };
  for (const [code, key] of [["KeyJ", "ㅓ"], ["KeyG", "g"], ["KeyT", "t"], ["KeyI", "i"]]) {
    const event = keyboardEvent({ altKey: true, code, key });
    assert.equal(handleGlobalKeyboardShortcut(event, options), true);
    assert.equal(event.prevented, true);
  }
  for (const [code, key] of [["KeyJ", "∆"], ["KeyG", "©"], ["KeyT", "†"], ["KeyI", "Dead"]]) {
    const event = keyboardEvent({ altKey: true, code, key });
    assert.equal(handleGlobalKeyboardShortcut(event, options), false);
    assert.equal(event.prevented, false);
  }
  const chord = { altKey: true, code: "KeyJ", key: "j" };
  for (const override of [{ isComposing: true }, { ctrlKey: true }, { shiftKey: true }, { metaKey: true }, { keyCode: 229 }]) {
    assert.equal(handleGlobalKeyboardShortcut(keyboardEvent({ ...chord, ...override }), options), false);
  }
  assert.equal(handleGlobalKeyboardShortcut(keyboardEvent(chord), { dockActions: {} }), false);
  assert.equal(handleGlobalKeyboardShortcut(keyboardEvent(chord), { ...options, enabled: false }), false);
  assert.deepEqual(actions, ["previous", "changes", "log", "composer"]);
});

test("global shortcuts stay inert throughout IME composition and its debounce", () => {
  let paletteToggles = 0;
  const options: Parameters<typeof handleGlobalKeyboardShortcut>[1] = {
    onToggleCommandPalette: () => { paletteToggles += 1; },
    now: () => 1_000,
  };

  updateGlobalShortcutComposition(true, 1_000);
  handleGlobalKeyboardShortcut(keyboardEvent({ key: "k", ctrlKey: true }), options);
  assert.equal(paletteToggles, 0);

  updateGlobalShortcutComposition(false, 1_000);
  handleGlobalKeyboardShortcut(keyboardEvent({ key: "k", ctrlKey: true }), {
    ...options,
    now: () => 1_099,
  });
  handleGlobalKeyboardShortcut(keyboardEvent({ key: "k", ctrlKey: true, isComposing: true }), {
    ...options,
    now: () => 1_101,
  });
  handleGlobalKeyboardShortcut(keyboardEvent({ key: "k", ctrlKey: true, keyCode: 229 }), {
    ...options,
    now: () => 1_101,
  });
  assert.equal(paletteToggles, 0);

  handleGlobalKeyboardShortcut(keyboardEvent({ key: "k", ctrlKey: true }), {
    ...options,
    now: () => 1_101,
  });
  assert.equal(paletteToggles, 1);
});
