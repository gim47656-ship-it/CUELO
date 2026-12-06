import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  FAVORITE_SESSIONS_STORAGE_KEY,
  MUTED_SESSIONS_STORAGE_KEY,
  forgetSessionMarks,
  isSessionMuted,
  parseSessionIdSet,
  serializeSessionIdSet,
  toggleFavoriteSession,
  toggleMutedSession,
  toggleSessionId,
} from "./session-marks";

describe("parseSessionIdSet", () => {
  test("reads a JSON array of ids", () => {
    expect([...parseSessionIdSet('["a","b"]')]).toEqual(["a", "b"]);
  });

  test("drops non-string and empty entries", () => {
    expect([...parseSessionIdSet('["a",1,null,"",{"x":1},"b"]')]).toEqual(["a", "b"]);
  });

  test("anything but an array is empty", () => {
    for (const raw of [null, "", "not json", "{}", '"a"', "42"]) {
      expect(parseSessionIdSet(raw).size).toBe(0);
    }
  });
});

describe("serialize and toggle", () => {
  test("empty set removes the key, otherwise a JSON array", () => {
    expect(serializeSessionIdSet(new Set())).toBeNull();
    expect(serializeSessionIdSet(new Set(["a"]))).toBe('["a"]');
  });

  test("toggle adds then removes without mutating the input", () => {
    const start = new Set(["a"]);
    const added = toggleSessionId(start, "b");
    expect([...added]).toEqual(["a", "b"]);
    expect([...toggleSessionId(added, "a")]).toEqual(["b"]);
    expect([...start]).toEqual(["a"]);
  });
});

describe("stored marks", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  let store: Map<string, string>;
  let events: number;

  beforeEach(() => {
    store = new Map();
    events = 0;
    const target = new EventTarget();
    target.addEventListener("omp-web:session-marks-change", () => { events += 1; });
    (globalThis as { window?: unknown }).window = Object.assign(target, {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, value); },
        removeItem: (key: string) => { store.delete(key); },
      },
    });
  });

  afterEach(() => {
    (globalThis as { window?: unknown }).window = originalWindow;
  });

  test("favourites keep the old pinned-session key and format", () => {
    store.set(FAVORITE_SESSIONS_STORAGE_KEY, '["old"]');
    toggleFavoriteSession("new");
    expect(JSON.parse(store.get(FAVORITE_SESSIONS_STORAGE_KEY)!)).toEqual(["old", "new"]);
    expect(events).toBe(1);
  });

  test("mute toggles and is read back; emptying removes the key", () => {
    expect(isSessionMuted("s1")).toBe(false);
    toggleMutedSession("s1");
    expect(store.get(MUTED_SESSIONS_STORAGE_KEY)).toBe('["s1"]');
    expect(isSessionMuted("s1")).toBe(true);
    toggleMutedSession("s1");
    expect(store.has(MUTED_SESSIONS_STORAGE_KEY)).toBe(false);
    expect(isSessionMuted("s1")).toBe(false);
  });

  test("forgetting deleted sessions drops both marks", () => {
    store.set(FAVORITE_SESSIONS_STORAGE_KEY, '["a","b"]');
    store.set(MUTED_SESSIONS_STORAGE_KEY, '["a"]');
    forgetSessionMarks(["a"]);
    expect(store.get(FAVORITE_SESSIONS_STORAGE_KEY)).toBe('["b"]');
    expect(store.has(MUTED_SESSIONS_STORAGE_KEY)).toBe(false);
  });
});
