import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createSessionListClient, initialSessionList } from "@/lib/session-list-client";
import { useSessionListState } from "../session-sidebar/session-list-state";

test("sidebar displays preview plus the optimistic row even when the full list fails", async () => {
  const original = globalThis.fetch;
  const row = { id: "recent", path: "", cwd: "/project", modified: "2026-12-15", created: "", firstMessage: "", messageCount: 0 };
  let snapshot = initialSessionList;
  const client = createSessionListClient(next => { snapshot = next; });
  function SidebarRows() {
    const list = useSessionListState({
      sessionList: { ...snapshot, refresh: client.refresh },
      optimisticSession: { ...row, id: "new" }, selectedSessionId: "new", navigatorMode: "projects",
    });
    return list.loading ? "loading" : list.sessionsForDisplay.map(session => session.id).join(",");
  }
  try {
    globalThis.fetch = (async url => String(url).includes("recent")
      ? Response.json({ sessions: [row], partial: true })
      : new Response(null, { status: 500 })) as typeof fetch;
    client.select("0:", 0, false);
    expect(await client.currentSessions()).toBeNull();
    expect(snapshot.error).toContain("500");
    expect(renderToStaticMarkup(createElement(SidebarRows))).toBe("new,recent");
  } finally {
    globalThis.fetch = original;
  }
});
