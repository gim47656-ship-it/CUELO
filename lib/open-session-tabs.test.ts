import { describe, expect, test } from "bun:test";
import {
  OPEN_SESSION_TABS_CAP,
  closeSessionTab,
  openSessionTab,
  parseOpenSessionTabs,
  removeSessionTabs,
  serializeOpenSessionTabs,
  syncSessionTabs,
  type OpenSessionTab,
} from "./open-session-tabs";
import type { SessionInfo } from "./types";

const session = (id: string, name?: string): SessionInfo => ({
  id,
  name,
  path: `/s/${id}.jsonl`,
  cwd: "/repo",
  created: "2026-12-07T00:00:00Z",
  modified: "2026-12-07T00:00:00Z",
  messageCount: 1,
  firstMessage: `hello ${id}`,
});
const ids = (tabs: readonly OpenSessionTab[]) => tabs.map((tab) => tab.session.id);
const openAll = (list: string[]) => list.reduce<OpenSessionTab[]>((tabs, id, at) => openSessionTab(tabs, session(id), at), []);

describe("openSessionTab", () => {
  test("appends new sessions in open order and keeps the place of a re-selected one", () => {
    let tabs = openAll(["a", "b", "c"]);
    tabs = openSessionTab(tabs, session("a", "renamed"), 10);
    expect(ids(tabs)).toEqual(["a", "b", "c"]);
    expect(tabs[0]).toEqual({ session: session("a", "renamed"), lastActive: 10 });
  });

  test("past the cap drops the least recently active tab that is not kept", () => {
    let tabs = openAll(["a", "b", "c", "d", "e", "f", "g", "h"]);
    expect(tabs).toHaveLength(OPEN_SESSION_TABS_CAP);
    tabs = openSessionTab(tabs, session("a"), 20); // a is now the most recent
    tabs = openSessionTab(tabs, session("i"), 21, new Set(["b"])); // b shown in a pane or running
    expect(ids(tabs)).toEqual(["a", "b", "d", "e", "f", "g", "h", "i"]);
  });

  test("stays over the cap rather than dropping a kept tab", () => {
    const tabs = openAll(["a", "b", "c", "d", "e", "f", "g", "h"]);
    const next = openSessionTab(tabs, session("i"), 30, new Set(ids(tabs)));
    expect(next).toHaveLength(OPEN_SESSION_TABS_CAP + 1);
  });
});

describe("closeSessionTab", () => {
  test("closing a tab offers the next neighbour, else the previous, else none", () => {
    const tabs = openAll(["a", "b", "c"]);
    expect(closeSessionTab(tabs, "b")).toEqual({ tabs: [tabs[0], tabs[2]], neighbour: tabs[2].session });
    expect(closeSessionTab(tabs, "c").neighbour?.id).toBe("b");
    expect(closeSessionTab(openAll(["a"]), "a")).toEqual({ tabs: [], neighbour: null });
  });
});

describe("removal and sync", () => {
  test("deleted or archived sessions leave the tabs", () => {
    expect(ids(removeSessionTabs(openAll(["a", "b", "c"]), new Set(["b"])))).toEqual(["a", "c"]);
  });

  test("a complete list drops missing tabs unless kept and refreshes titles", () => {
    const tabs = openAll(["a", "b", "c"]);
    const synced = syncSessionTabs(tabs, [session("a", "named")], true, new Set(["c"]));
    expect(ids(synced)).toEqual(["a", "c"]);
    expect(synced[0].session.name).toBe("named");
    expect(ids(syncSessionTabs(tabs, [], false))).toEqual(["a", "b", "c"]);
  });
});

describe("storage", () => {
  test("round-trips and trims long first messages", () => {
    const long = { ...session("a"), firstMessage: "x".repeat(500) };
    const parsed = parseOpenSessionTabs(serializeOpenSessionTabs([{ session: long, lastActive: 3 }]));
    expect(parsed).toHaveLength(1);
    expect(parsed[0].session.firstMessage).toHaveLength(200);
  });

  test("bad storage parses to an empty or filtered list", () => {
    expect(parseOpenSessionTabs(null)).toEqual([]);
    expect(parseOpenSessionTabs("{not json")).toEqual([]);
    expect(parseOpenSessionTabs("{\"a\":1}")).toEqual([]);
    const good = { session: session("a"), lastActive: 1 };
    const raw = JSON.stringify([good, good, { session: { id: "b" }, lastActive: 2 }, { session: session("c"), lastActive: "x" }, null, 5]);
    expect(ids(parseOpenSessionTabs(raw))).toEqual(["a"]);
  });
});
