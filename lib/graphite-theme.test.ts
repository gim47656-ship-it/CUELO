import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { GRAPHITE_BOOTSTRAP, isGraphiteEnabled, setGraphiteEnabled, subscribeGraphite } from "./graphite-theme";

// The graphite look is applied twice per page load: the inline <head> script
// paints the stored state before hydration, and the client store applies every
// change after it. Both must turn the same storage into the same <html>
// attribute, or a reload paints one look and flips to another.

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

/** The look, or "wallpaper" when the attribute of the removed wallpaper is set. */
const observed = () => document.documentElement.getAttribute("data-cuelo-wallpaper") === null
  ? document.documentElement.getAttribute("data-cuelo-look")
  : "wallpaper";

/** A reload: a fresh document with the same storage, painted by the inline script only. */
function firstPaintAfterReload(storage: Map<string, string>) {
  makeFakeDom(Object.fromEntries(storage));
  new Function(GRAPHITE_BOOTSTRAP)();
  return observed();
}

const rows: { name: string; stored?: Record<string, string>; steps: boolean[]; expect: string | null }[] = [
  { name: "off by default", steps: [], expect: null },
  { name: "on", steps: [true], expect: "graphite" },
  { name: "turned off again", steps: [true, false], expect: null },
  { name: "a wallpaper stored by an older version is ignored", stored: { "cuelo-look-wallpaper": "office" }, steps: [true], expect: "graphite" },
];

for (const row of rows) {
  test(`graphite look: ${row.name}`, () => {
    const storage = makeFakeDom(row.stored);
    for (const enabled of row.steps) setGraphiteEnabled(enabled);
    assert.equal(observed(), row.expect, "client store");
    assert.equal(firstPaintAfterReload(storage), row.expect, "inline script after reload");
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
  assert.deepEqual([isGraphiteEnabled(), observed()], [true, "graphite"]);
  setGraphiteEnabled(false);
  assert.deepEqual([isGraphiteEnabled(), observed()], [false, null]);
  // a successful write hands the state back to storage for the tests that follow
  Object.assign(globalThis, { localStorage: working });
  setGraphiteEnabled(false);
});

test("graphite look: unreadable storage paints the default look", () => {
  makeFakeDom();
  Object.assign(globalThis, { localStorage: { getItem() { throw new Error("blocked"); } } satisfies FakeStorage });
  new Function(GRAPHITE_BOOTSTRAP)();
  assert.equal(observed(), null);
});
