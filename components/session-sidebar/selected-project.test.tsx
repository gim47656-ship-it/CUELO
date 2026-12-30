import assert from "node:assert/strict";
import { after, test } from "node:test";
import { getInitialNavigation } from "@/lib/initial-navigation";
import { DEFAULT_WORKSPACE_LAYOUT_STATE } from "@/lib/workspace-layout";
import { installDom, settle } from "@/lib/test-dom";

const dom = installDom();
after(() => dom.restore());
const { useEffect, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { I18nProvider } = await import("@/hooks/useI18n");
const { useSessionNavigation } = await import("../app-shell/session-navigation");
const { useFileTabs } = await import("../app-shell/file-tabs");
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
let transcriptGate: Promise<void> | null = null;
globalThis.fetch = (async (input: string) => {
  const url = new URL(String(input), "http://x");
  const id = /^\/api\/sessions\/(\w+)$/.exec(url.pathname)?.[1];
  if (id) await transcriptGate;
  if (id) return Response.json({ sessionId: id, filePath: "", totalActiveMs: 0, tree: [], leafId: null, context: { messages: [], entryIds: [], thinkingLevel: "off" } });
  if (url.pathname === "/api/sessions") return Response.json({ sessions: [row("part", PART), row("root", REPO)], runningSessionIds: [] });
  if (url.pathname === "/api/worktrees") return Response.json(checkouts(url.searchParams.get("cwd")!));
  return Response.json({ version: 1, projects: [] });
}) as typeof fetch;
after(() => { globalThis.fetch = realFetch; });

const start = getInitialNavigation(new URLSearchParams());
const ignore = () => {};
let shell: ReturnType<typeof useSessionNavigation>;
let files: ReturnType<typeof useFileTabs>;
function Shell() {
  const [refreshKey, setRefreshKey] = useState(0);
  const tabs = useFileTabs({
    dispatchWorkspaceLayout: ignore, setActiveTopPanel: ignore, isCompactWorkspace: false,
    setCompactDrawerOpen: ignore, selectWorkspaceView: ignore, workspaceLayout: DEFAULT_WORKSPACE_LAYOUT_STATE,
  });
  const nav = useSessionNavigation({
    initialNavigation: start, refreshKey, setRefreshKey, isCompactWorkspace: false, setCompactDrawerOpen: ignore, requestComposerFocus: ignore,
    setActiveTopPanel: ignore, dispatchWorkspaceLayout: ignore, selectFileProject: tabs.selectFileProject,
  });
  useEffect(() => { shell = nav; files = tabs; });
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
  await settle(() => files.handleOpenFile(`${PART}/component.ts`, "component.ts"));
  assert.equal(files.activeFileTab?.filePath, `${PART}/component.ts`);
  assert.equal(await open("root"), "root");
  assert.equal(files.activeFileTab, null);
  assert.deepEqual(files.fileTabs, []);
  assert.equal(await open("part"), "part");
  await settle(() => root.unmount());
});

test("a fork or first send that answers after the reader moved on does not take the view back", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const turns = async () => { for (let i = 0; i < 5; i++) await settle(() => new Promise((done) => setTimeout(done, 0))); };
  const shown = () => document.querySelector("output")!.textContent;
  const part = row("part", PART);
  const other = row("root", REPO);
  await settle(() => root.render(<Shell />));
  await turns();
  await settle(() => shell.handleSelectSession(part));
  await turns();

  const lateFork = shell.handleSessionForked;
  await settle(() => { shell.handleSelectSession(other); lateFork("fork-1"); });
  await turns();
  assert.equal(shown(), "root", "while the next session is still opening");
  await settle(() => lateFork("fork-1"));
  assert.equal(shown(), "root", "after the next session opened");

  await settle(() => shell.handleNewSession("", REPO));
  const lateCreated = shell.handleSessionCreated;
  await settle(() => shell.handleSelectSession(part));
  await settle(() => lateCreated({ ...other, id: "created" }));
  assert.equal(shown(), "part");

  await settle(() => shell.handleSessionForked("fork-2"));
  assert.equal(shown(), "fork-2", "a fork answered in place still opens");
  await settle(() => root.unmount());
});

test("deleting a session that is still opening leaves its project choosable", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const turns = async () => { for (let i = 0; i < 5; i++) await settle(() => new Promise((done) => setTimeout(done, 0))); };
  await settle(() => root.render(<Shell />));
  await turns();
  await settle(() => shell.handleSelectSession(row("part", PART)));
  await turns();
  const gate = Promise.withResolvers<void>();
  transcriptGate = gate.promise;
  await settle(() => shell.handleSelectSession(row("root", REPO)));
  assert.equal(shell.pendingSession?.id, "root");
  await settle(() => shell.handleSessionDeleted("root"));
  assert.equal(shell.pendingSession, null);
  assert.equal(shell.selectedSession?.id, "part", "the shown session stays");
  await settle(() => shell.handleCwdChange(REPO, REPO));
  assert.notEqual(shell.selectedSession?.id, "part", "choosing the other project leaves this one's session");
  transcriptGate = null;
  gate.resolve();
  await turns();
  await settle(() => root.unmount());
});

test("only a committed move to a different project retires open files", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const gate = Promise.withResolvers<void>();
  const current = row("active", REPO);
  const other = row("other", PART);
  const path = `${REPO}/active.ts`;
  try {
    await settle(() => root.render(<Shell />));
    await settle(() => shell.handleSelectSession(current));
    await settle(() => files.handleOpenFile(path, "active.ts"));
    transcriptGate = gate.promise;
    await settle(() => shell.handleSelectSession(other));
    assert.equal(shell.pendingSession?.id, "other");
    assert.equal(files.activeFileTab?.filePath, path);
    await settle(() => shell.handleSelectSession(current));
    transcriptGate = null;
    gate.resolve();
    await settle(() => gate.promise);
    assert.equal(shell.pendingSession, null);
    assert.equal(files.activeFileTab?.filePath, path);

    await settle(() => shell.openBeside({ ...row("tree", "/repo-wt"), projectRoot: REPO }));
    await settle(() => shell.promoteBesidePane());
    assert.equal(shell.selectedSession?.id, "tree");
    assert.equal(files.activeFileTab?.filePath, path);
    await settle(() => shell.openBeside(other));
    await settle(() => shell.promoteBesidePane());
    assert.equal(shell.selectedSession?.id, "other");
    assert.equal(files.activeFileTab, null);
    assert.deepEqual(files.fileTabs, []);
  } finally {
    transcriptGate = null;
    gate.resolve();
    await settle(() => root.unmount());
  }
});
