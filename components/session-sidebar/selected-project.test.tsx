import assert from "node:assert/strict";
import { after, test } from "node:test";
import { getInitialNavigation } from "@/lib/initial-navigation";
import { installDom, settle } from "@/lib/test-dom";

const dom = installDom();
after(() => dom.restore());
const { useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { I18nProvider } = await import("@/hooks/useI18n");
const { useSessionNavigation } = await import("../app-shell/session-navigation");
const { SessionSidebar } = await import("../SessionSidebar");

const REPO = "/repo";
const PART = "/repo/part";
const row = (id: string, cwd: string) => ({
  id, cwd, projectRoot: cwd, path: `/sessions/${id}.jsonl`, name: `Session ${id}`, firstMessage: id, messageCount: 2,
  created: "2026-12-24T01:00:00.000Z", modified: "2026-12-24T02:00:00.000Z",
});
// Git lists the main checkout for a subdirectory too, although the subdirectory is a project of its own.
const checkouts = (cwd: string) => ({
  projectRoot: cwd, isGit: true, isTopLevel: cwd === REPO, worktrees: [{ path: REPO, branch: "main", isMain: true }],
});
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string) => {
  const url = new URL(String(input), "http://x");
  const id = /^\/api\/sessions\/(\w+)$/.exec(url.pathname)?.[1];
  if (id) return Response.json({ sessionId: id, filePath: "", totalActiveMs: 0, tree: [], leafId: null, context: { messages: [], entryIds: [], thinkingLevel: "off" } });
  if (url.pathname === "/api/sessions") return Response.json({ sessions: [row("part", PART), row("root", REPO)], runningSessionIds: [] });
  if (url.pathname === "/api/worktrees") return Response.json(checkouts(url.searchParams.get("cwd")!));
  return Response.json({ version: 1, projects: [] });
}) as typeof fetch;
after(() => { globalThis.fetch = realFetch; });

const start = getInitialNavigation(new URLSearchParams());
const ignore = () => {};
function Shell() {
  const [refreshKey, setRefreshKey] = useState(0);
  const nav = useSessionNavigation({
    initialNavigation: start, refreshKey, setRefreshKey, isCompactWorkspace: false, setCompactDrawerOpen: ignore, requestComposerFocus: ignore,
    setActiveTopPanel: ignore, dispatchWorkspaceLayout: ignore, setFileTabs: ignore, setActiveFileTabId: ignore,
  });
  return (
    <I18nProvider>
      <output>{nav.selectedSession?.id ?? "none"}</output>
      <SessionSidebar
        sessionList={nav.sessionList}
        selectedSessionId={nav.pendingSession?.id ?? nav.selectedSession?.id ?? null}
        optimisticSession={nav.pendingSession ?? nav.selectedSession}
        onSelectSession={nav.handleSelectSession}
        selectedCwd={nav.selectedSession?.cwd ?? nav.newSessionCwd ?? null}
        onCwdChange={nav.handleCwdChange}
        refreshKey={refreshKey}
        navigatorMode="priority"
      />
    </I18nProvider>
  );
}

test("a priority row opens its session while a session in a subdirectory of the same repository is open", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const turns = async () => { for (let i = 0; i < 5; i++) await settle(() => new Promise((done) => setTimeout(done, 0))); };
  const open = async (id: string) => {
    const button = [...document.querySelectorAll<HTMLButtonElement>(".priority-session-row > button:first-child")].find((b) => b.title.startsWith(`Session ${id}`));
    assert.ok(button, `row ${id}`);
    await settle(() => button.click());
    await turns();
    return document.querySelector("output")!.textContent;
  };
  await settle(() => root.render(<Shell />));
  await turns();
  assert.equal(await open("part"), "part");
  assert.equal(await open("root"), "root");
  assert.equal(await open("part"), "part");
  await settle(() => root.unmount());
});
