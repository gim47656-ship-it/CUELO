import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { GRAPHITE_BOOTSTRAP, applyGraphiteWallpaper, isGraphiteEnabled, setGraphiteEnabled, subscribeGraphite } from "./graphite-theme";

// The graphite look is applied twice per page load: the inline <head> script
// paints the stored state before hydration, and the client store applies every
// change after it. Both must turn the same storage into the same two <html>
// attributes, or a reload paints one look and flips to another. The table also
// pins the wallpaper rule: office mode shows the office wallpaper and nothing
// else, and a disabled look leaves no attribute even when a wallpaper is stored.

const browserGlobals = ["window", "document", "localStorage"] as const;
const originals = browserGlobals.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
afterEach(() => {
  browserGlobals.forEach((key, index) => {
    const descriptor = originals[index];
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  });
});

/** The storage members the graphite scripts call; a fake lists only these, each checked against the real Storage. */
type FakeStorage = Partial<Pick<Storage, "getItem" | "setItem" | "removeItem">>;

function makeFakeDom(entries: Record<string, string> = {}) {
  const attributes = new Map<string, string>();
  const storage = new Map<string, string>(Object.entries(entries));
  Object.assign(globalThis, {
    window: {},
    document: {
      documentElement: {
        setAttribute: (name: string, value: unknown) => attributes.set(name, String(value)),
        removeAttribute: (name: string) => attributes.delete(name),
        getAttribute: (name: string) => attributes.get(name) ?? null,
      } satisfies Partial<Pick<Element, "setAttribute" | "removeAttribute" | "getAttribute">>,
    },
    localStorage: {
      getItem: (key: string) => (storage.has(key) ? (storage.get(key) as string) : null), // has() guarantees the value
      setItem: (key: string, value: unknown) => storage.set(key, String(value)),
      removeItem: (key: string) => storage.delete(key),
    } satisfies FakeStorage,
  });
  return storage;
}

function observed() {
  const root = document.documentElement;
  return { look: root.getAttribute("data-cuelo-look"), wallpaper: root.getAttribute("data-cuelo-wallpaper") };
}

/** A reload: a fresh document with the same storage, painted by the inline script only. */
function firstPaintAfterReload(storage: Map<string, string>) {
  makeFakeDom(Object.fromEntries(storage));
  new Function(GRAPHITE_BOOTSTRAP)();
  return observed();
}

type Step = ["enable", boolean] | ["mode", string];
const rows: { name: string; steps: Step[]; expect: { look: string | null; wallpaper: string | null } }[] = [
  { name: "off by default", steps: [], expect: { look: null, wallpaper: null } },
  { name: "on before the character mode is known", steps: [["enable", true]], expect: { look: "graphite", wallpaper: null } },
  { name: "on in default mode", steps: [["enable", true], ["mode", "default"]], expect: { look: "graphite", wallpaper: "default" } },
  { name: "on in office mode", steps: [["enable", true], ["mode", "office"]], expect: { look: "graphite", wallpaper: "office" } },
  { name: "mode switched office → default", steps: [["enable", true], ["mode", "office"], ["mode", "default"]], expect: { look: "graphite", wallpaper: "default" } },
  { name: "unknown mode value falls back to default", steps: [["enable", true], ["mode", "nonsense"]], expect: { look: "graphite", wallpaper: "default" } },
  { name: "turned off keeps no attribute though a wallpaper is stored", steps: [["enable", true], ["mode", "office"], ["enable", false]], expect: { look: null, wallpaper: null } },
  { name: "mode learned while off applies nothing", steps: [["mode", "office"]], expect: { look: null, wallpaper: null } },
  { name: "turned on again reuses the stored wallpaper", steps: [["mode", "office"], ["enable", true]], expect: { look: "graphite", wallpaper: "office" } },
];

for (const row of rows) {
  test(`graphite look: ${row.name}`, () => {
    const storage = makeFakeDom();
    for (const step of row.steps) {
      if (step[0] === "enable") setGraphiteEnabled(step[1]);
      else applyGraphiteWallpaper(step[1]);
    }
    assert.deepEqual(observed(), row.expect, "client store");
    assert.deepEqual(firstPaintAfterReload(storage), row.expect, "inline script after reload");
  });
}

test("graphite look: the switch notifies its subscribers", () => {
  makeFakeDom();
  let calls = 0;
  const unsubscribe = subscribeGraphite(() => { calls += 1; });
  setGraphiteEnabled(true);
  assert.equal(isGraphiteEnabled(), true);
  unsubscribe();
  setGraphiteEnabled(false);
  assert.equal(calls, 1);
  assert.equal(isGraphiteEnabled(), false);
});

test("graphite look: a blocked storage write keeps the switch and the screen in step", () => {
  makeFakeDom();
  const working = globalThis.localStorage;
  Object.assign(globalThis, {
    localStorage: {
      getItem: working.getItem,
      setItem() { throw new Error("quota"); },
      removeItem() { throw new Error("quota"); },
    } satisfies FakeStorage,
  });
  setGraphiteEnabled(true);
  assert.deepEqual([isGraphiteEnabled(), observed().look], [true, "graphite"]);
  setGraphiteEnabled(false);
  assert.deepEqual([isGraphiteEnabled(), observed().look], [false, null]);
  // a successful write hands the state back to storage for the tests that follow
  Object.assign(globalThis, { localStorage: working });
  setGraphiteEnabled(false);
});

test("graphite look: a mode change that cannot be saved still decides the wallpaper when turned on", () => {
  makeFakeDom();
  applyGraphiteWallpaper("office");
  const working = globalThis.localStorage;
  Object.assign(globalThis, { localStorage: { ...working, setItem() { throw new Error("quota"); } } satisfies FakeStorage });
  applyGraphiteWallpaper("default");
  setGraphiteEnabled(true);
  assert.deepEqual(observed(), { look: "graphite", wallpaper: "default" });
  // successful writes hand the state back to storage for the tests that follow
  Object.assign(globalThis, { localStorage: working });
  setGraphiteEnabled(false);
  applyGraphiteWallpaper("default");
});

test("graphite look: unreadable storage paints the default look", () => {
  makeFakeDom();
  Object.assign(globalThis, { localStorage: { getItem() { throw new Error("blocked"); } } satisfies FakeStorage });
  new Function(GRAPHITE_BOOTSTRAP)();
  assert.deepEqual(observed(), { look: null, wallpaper: null });
});
