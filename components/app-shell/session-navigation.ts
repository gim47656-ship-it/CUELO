"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { SessionData } from "@/hooks/useAgentSession";
import { censusFor, readSelectionCensus, settleCensus, type CensusState } from "./session-census";
import { forgetSession, preloadSession, primeSession } from "@/hooks/agent-session/session-preload";
import { createSessionListClient, initialSessionList } from "@/lib/session-list-client";
import type { InitialNavigation } from "@/lib/initial-navigation";
import type { SessionInfo, SessionTreeNode } from "@/lib/types";
import { clearLastOpen, getLastOpenSession, setLastOpenSession } from "@/lib/workspace-memory";
import type { SetState, WorkspaceLayoutDispatch } from "./types";
import type { FileTabState } from "./file-tabs";

function replaceSessionUrl(id: string | null) {
  // Next patches the native history API to notify useSearchParams without an RSC navigation.
  window.history.replaceState(null, "", id === null ? "/" : `?session=${encodeURIComponent(id)}`);
}

/** Mount keys of the chat panes come from one sequence, so the two panes never share a key when they trade roles. */
function nextPaneKey(sequence: { current: number }): number {
  sequence.current += 1;
  return sequence.current;
}

/**
 * Branch navigator state, attributed to the session it came from. `leafId` is
 * the session's current leaf, which advances on every ordinary append, so it
 * is display data only. `navigation` counts deliberate branch switches within
 * one session and is what identity-sensitive consumers key on: the
 * first branch identity for a session is not a switch, and a session's own
 * appends must not invalidate anything.
 */
export interface BranchState {
  sessionId: string | null;
  tree: SessionTreeNode[];
  leafId: string | null;
  navigation: number;
}

/**
 * Which session the shell shows and how it gets there: the selected and pending session, the
 * new-session cwd, the 옆 창 (beside pane), the project the navigator is in, the URL `?session=`,
 * the per-project last open session, the session list census and the selected session's branches.
 */
export function useSessionNavigation({
  initialNavigation,
  refreshKey,
  setRefreshKey,
  isCompactWorkspace,
  setCompactDrawerOpen,
  requestComposerFocus,
  setActiveTopPanel,
  dispatchWorkspaceLayout,
  setFileTabs,
  setActiveFileTabId,
}: {
  initialNavigation: InitialNavigation;
  refreshKey: number;
  setRefreshKey: SetState<number>;
  isCompactWorkspace: boolean;
  setCompactDrawerOpen: (open: boolean) => void;
  requestComposerFocus: () => void;
  setActiveTopPanel: SetState<"branches" | "system" | "session" | null>;
  dispatchWorkspaceLayout: WorkspaceLayoutDispatch;
  setFileTabs: FileTabState["setFileTabs"];
  setActiveFileTabId: FileTabState["setActiveFileTabId"];
}) {
  const [selectedSession, setSelectedSession] = useState<SessionInfo | null>(null);
  // The shown session's id for callbacks that run after a switch. Updated in the layout phase, so a chat's passive
  // effect that reports branch data in the same commit already sees the new id.
  const activeSessionIdRef = useRef<string | null>(selectedSession?.id ?? null);
  useLayoutEffect(() => {
    activeSessionIdRef.current = selectedSession?.id ?? null;
  }, [selectedSession?.id]);
  const [pendingSession, setPendingSession] = useState<SessionInfo | null>(null);
  const [preloadedSessionData, setPreloadedSessionData] = useState<SessionData | null>(null);
  const sessionPreloadRequestRef = useRef(0);
  const sessionPreloadAbortRef = useRef<AbortController | null>(null);
  // When user clicks +, we only store the cwd — no fake session id
  const [newSessionCwd, setNewSessionCwd] = useState<string | null>(null);
  const [newSessionAutoWorktree, setNewSessionAutoWorktree] = useState<boolean | undefined>();
  // The answer to the requested cwd's check, for the navigation that asked; until it arrives the cwd is validating.
  const [cwdCheck, setCwdCheck] = useState<{ navigation: InitialNavigation; error: string | null } | null>(null);
  const cwdChecked = cwdCheck?.navigation === initialNavigation ? cwdCheck : null;
  const initialCwdStatus: "idle" | "validating" | "ready" | "error" = !initialNavigation.requestedCwd ? "idle"
    : !cwdChecked ? "validating"
    : cwdChecked.error === null ? "ready" : "error";
  const initialCwdError = cwdChecked?.error ?? null;
  const [sessionKey, setSessionKey] = useState(0);
  const paneKeySequenceRef = useRef(0);
  const shownPaneKeyRef = useRef(sessionKey);
  useLayoutEffect(() => {
    shownPaneKeyRef.current = sessionKey;
  }, [sessionKey]);
  // A first send or fork can answer after the reader opened (or started opening) something else. Each pane's handlers
  // hold the key they were made for, so a late answer only refreshes the list instead of taking the view back.
  const readerMovedOn = useCallback(
    () => shownPaneKeyRef.current !== sessionKey || sessionPreloadAbortRef.current !== null,
    [sessionKey],
  );
  // 옆 창: a second session laid beside the selected one. The pane being typed in is always the
  // selected session; using the other pane makes the two trade roles without remounting either chat.
  const [besideSession, setBesideSession] = useState<SessionInfo | null>(null);
  const [besideKey, setBesideKey] = useState(0);
  // Which side the selected session's pane sits on. Panes keep their side when roles trade.
  const [mainPaneFirst, setMainPaneFirst] = useState(true);
  // Read by handlers defined above the render-time split decision.
  const splitShownRef = useRef(false);
  // The beside pane key promoted last. Promotion changes the beside key, so a second event from the same gesture,
  // which still holds the promoted key, cannot trade the roles back.
  const promotedKeyRef = useRef(-1);
  const [snapshot, setSnapshot] = useState(initialSessionList);
  const [listClient] = useState(() => createSessionListClient(setSnapshot));
  const sessionList = useMemo(() => ({ ...snapshot, refresh: listClient.refresh }), [snapshot, listClient]);
  const fullSessions = snapshot.sessions;
  const restoredId = useRef<string | null>(null);
  // The census answers one refresh of one selected session; it is complete only once that request's answer arrived.
  const censusKey = `${refreshKey}:${selectedSession?.id ?? ""}`;
  const [census, setCensus] = useState<CensusState>({ forKey: censusKey, sessions: [], complete: false });
  // A new key resets the census during render (React's pattern for state that follows a changed value).
  let current = censusFor(census, censusKey);
  if (snapshot.key === censusKey && snapshot.complete) {
    // Returning to a previous key does not make its old array a new answer.
    if (current.sessions !== fullSessions) current = settleCensus(current, censusKey, fullSessions);
  } else if (current.complete) {
    current = { ...current, complete: false };
  }
  if (current !== census) setCensus(current);
  const sideChatSessionCensus = useMemo(() => !current.complete && snapshot.complete
    ? { ...current, read: readSelectionCensus }
    : current, [current, snapshot.complete]);
  const selectedId = selectedSession?.id;
  useEffect(() => {
    listClient.select(censusKey, refreshKey, selectedId === restoredId.current);
    restoredId.current = null;
  }, [censusKey, refreshKey, selectedId, listClient]);
  const [branchState, setBranchState] = useState<BranchState>({
    sessionId: null,
    tree: [],
    leafId: null,
    navigation: 0,
  });
  const branchLeafChangeFnRef = useRef<((leafId: string | null) => void) | null>(null);

  const handleBranchDataChange = useCallback((tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void) => {
    branchLeafChangeFnRef.current = onLeafChange;
    setBranchState((prev) => {
      const sessionId = activeSessionIdRef.current;
      // A different session's data replaces the state outright: the previous
      // session's leaf is never carried into the new selection.
      if (prev.sessionId !== sessionId) return { sessionId, tree, leafId: activeLeafId, navigation: 0 };
      return { ...prev, tree, leafId: activeLeafId };
    });
  }, []);

  const handleBranchLeafChange = useCallback((leafId: string | null) => {
    // A reader-driven branch switch is the only leaf move that changes identity,
    // and re-picking the leaf that is already active is not a switch.
    setBranchState((prev) => (
      prev.leafId === leafId ? prev : { ...prev, navigation: prev.navigation + 1 }
    ));
    branchLeafChangeFnRef.current?.(leafId);
  }, []);



  const [systemPrompt, setSystemPrompt] = useState<string | null>(null);

  const handleSystemPromptChange = useCallback((prompt: string | null) => {
    setSystemPrompt(prompt);
  }, []);
  useEffect(() => () => sessionPreloadAbortRef.current?.abort(), []);

  const initialSessionId = initialNavigation.sessionId;
  useEffect(() => {
    if (initialSessionId) primeSession(initialSessionId);
  }, [initialSessionId]);
  const [activeCwd, setActiveCwd] = useState<string | null>(null);
  const activeProjectRootRef = useRef<string | null>(null);
  // True once the initial ?session= URL param has been resolved (or confirmed absent)
  const [initialSessionRestored, setInitialSessionRestored] = useState<boolean>(() => !initialSessionId);
  // Suppresses sessionKey bump in handleCwdChange during the initial URL restore
  const suppressCwdBumpRef = useRef(false);
  // Guards the async workspace restore so a slow response from an earlier
  // switch cannot resurrect a session into a project the user already left.
  const workspaceRestoreTokenRef = useRef(0);

  const invalidateWorkspaceRestore = useCallback(() => {
    workspaceRestoreTokenRef.current += 1;
  }, []);

  // Persist every active-session transition, including new and forked sessions
  // that bypass the sidebar selection handler. Transient sessions do not yet
  // carry projectRoot, so use the active project identity until hydration.
  useEffect(() => {
    if (!selectedSession) return;
    const projectKey = selectedSession.projectRoot
      ?? activeProjectRootRef.current
      ?? selectedSession.cwd;
    setLastOpenSession(projectKey, selectedSession.id);
  }, [selectedSession]);

  useEffect(() => {
    const requestedCwd = initialNavigation.requestedCwd;
    if (!requestedCwd) return;

    const controller = new AbortController();

    void fetch("/api/cwd/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: requestedCwd }),
      signal: controller.signal,
    })
      .then(async (response) => {
        const data = await response.json().catch(() => ({})) as { cwd?: string; error?: string };
        if (!response.ok || !data.cwd) {
          throw new Error(data.error ?? `HTTP ${response.status}`);
        }

        // The sidebar will notify us when it adopts this cwd. Avoid remounting
        // the just-created empty chat during that initial synchronization.
        suppressCwdBumpRef.current = true;
        setNewSessionCwd(data.cwd);
        setNewSessionAutoWorktree(undefined);
        setCwdCheck({ navigation: initialNavigation, error: null });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setCwdCheck({ navigation: initialNavigation, error: error instanceof Error ? error.message : String(error) });
      });

    return () => controller.abort();
  }, [initialNavigation]);

  // Restore the workspace's last open session after switching to it. Called
  // from handleCwdChange once the outgoing context has been reset. The session
  // is looked up against the live list so a deleted or drifted session falls
  // back to the default welcome page instead of erroring.
  const restoreWorkspaceContext = useCallback((projectKey: string, initial: boolean) => {
    const token = ++workspaceRestoreTokenRef.current;
    const lastOpenSessionId = getLastOpenSession(projectKey);
    if (!lastOpenSessionId) return;
    const sessions = initial ? listClient.currentSessions() : listClient.refresh().then(listClient.currentSessions);
    void sessions.then((rows) => {
        if (token !== workspaceRestoreTokenRef.current || !rows) return;
        const s = rows.find((x) => x.id === lastOpenSessionId);
        if (!s) {
          clearLastOpen(projectKey);
          return;
        }
        if ((s.projectRoot ?? s.cwd) !== projectKey) {
          // Defensive: the remembered session drifted out of this workspace.
          clearLastOpen(projectKey);
          return;
        }
        // Selecting the session must remount the chat with the session
        // present: useAgentSession loads content in a mount-only effect, so
        // the null-session welcome mount from the switch would never load
        // the restored session's messages.
        restoredId.current = s.id;
        setSelectedSession(s);
        setSessionKey(nextPaneKey(paneKeySequenceRef));
        if (new URLSearchParams(window.location.search).get("session") !== s.id) {
          replaceSessionUrl(s.id);
        }
      })
      .catch(() => {
        // Network hiccup: keep the remembered session for a later retry.
      });
  }, [listClient]);

  const handleCwdChange = useCallback((cwd: string | null, projectRoot?: string | null) => {
    // A pending session preload is aborted only when the project really changes
    // (below). Selecting a session in another cwd — common in the priority view —
    // moves the sidebar cwd right after the preload starts; aborting here left the
    // chat on the previous session.
    invalidateWorkspaceRestore();
    setActiveCwd(cwd);
    // Skip if cwd is null (initial mount).
    if (!cwd) return;
    const newProject = projectRoot ?? cwd;
    const currentProject = activeProjectRootRef.current
      ?? (selectedSession ? (selectedSession.projectRoot ?? selectedSession.cwd) : null);
    activeProjectRootRef.current = newProject;

    // Keep the project identity in sync during the initial URL restore without
    // remounting the just-created or restored chat.
    if (suppressCwdBumpRef.current) {
      suppressCwdBumpRef.current = false;
      return;
    }
    // Worktrees of one repo share a project root. Moving the effective cwd
    // within the same project (e.g. switching worktree, or clicking a session
    // that lives in another worktree) must not close the open session.
    if (currentProject === newProject) {
      return;
    }
    sessionPreloadRequestRef.current += 1;
    sessionPreloadAbortRef.current?.abort();
    sessionPreloadAbortRef.current = null;
    setPendingSession(null);
    setPreloadedSessionData(null);
    // Close any session that belongs to a different project — it no longer
    // matches the selected project directory.
    setSelectedSession(null);
    // The 옆 창 belongs to the workspace being left, like its file tabs.
    setBesideSession(null);
    setNewSessionAutoWorktree(undefined);
    setNewSessionCwd((prev) => {
      if (prev && prev !== cwd) return null;
      return prev;
    });
    setSessionKey(nextPaneKey(paneKeySequenceRef));
    setBranchState({ sessionId: null, tree: [], leafId: null, navigation: 0 });
    setSystemPrompt(null);
    setActiveTopPanel(null);
    // File tabs are keyed by absolute path, so tabs opened in the previous
    // project would otherwise linger after switching to a different project.
    // Reached only past the same-project early return above, so worktrees of
    // one repo keep their open tabs.
    setFileTabs([]);
    setActiveFileTabId(null);
    dispatchWorkspaceLayout({ type: "select-view", view: "chat" });
    // Restore the workspace we switched to: its last open session, or keep
    // the default welcome page when none is remembered.
    restoreWorkspaceContext(newProject, currentProject === null);
    replaceSessionUrl(null);
  }, [selectedSession, invalidateWorkspaceRestore, restoreWorkspaceContext, dispatchWorkspaceLayout, setActiveFileTabId, setActiveTopPanel, setFileTabs]);

  // 옆 창 → the pane being typed in. Its chat stays mounted (same key, same side); only the roles
  // trade, so the shell (header, 이번 턴, URL) follows the pane in use.
  const promoteBesidePane = useCallback((fromKey?: number) => {
    const next = besideSession;
    if (!next || promotedKeyRef.current === besideKey) return;
    if (fromKey !== undefined && fromKey !== besideKey) return;
    promotedKeyRef.current = besideKey;
    const previous = selectedSession;
    activeProjectRootRef.current = next.projectRoot ?? next.cwd;
    invalidateWorkspaceRestore();
    sessionPreloadRequestRef.current += 1;
    sessionPreloadAbortRef.current?.abort();
    sessionPreloadAbortRef.current = null;
    setPendingSession(null);
    setNewSessionCwd(null);
    setNewSessionAutoWorktree(undefined);
    setPreloadedSessionData(null);
    setSelectedSession(next);
    setBranchState({ sessionId: next.id, tree: [], leafId: null, navigation: 0 });
    setSystemPrompt(null);
    setSessionKey(besideKey);
    if (previous) {
      setBesideSession(previous);
      setBesideKey(sessionKey);
      setMainPaneFirst((first) => !first);
    } else {
      // A new-session composer has no session to keep beside; the promoted pane stands alone.
      setBesideSession(null);
    }
    replaceSessionUrl(next.id);
  }, [besideKey, besideSession, invalidateWorkspaceRestore, selectedSession, sessionKey]);

  const openBeside = useCallback((session: SessionInfo) => {
    if (session.id === selectedSession?.id || session.id === besideSession?.id) return;
    // A first 옆 창 opens on the right; a replacement takes the current beside pane's side.
    if (!besideSession) setMainPaneFirst(true);
    setBesideSession(session);
    setBesideKey(nextPaneKey(paneKeySequenceRef));
  }, [besideSession, selectedSession?.id]);

  const closeBesidePane = useCallback(() => setBesideSession(null), []);

  // Closing the pane being typed in keeps the other session, now as the only pane.
  const closeMainPane = useCallback(() => {
    promoteBesidePane();
    setBesideSession(null);
  }, [promoteBesidePane]);

  const commitSessionSelection = useCallback((session: SessionInfo, isRestore: boolean, initialData: SessionData | null) => {
    setNewSessionCwd(null);
    setNewSessionAutoWorktree(undefined);
    setPreloadedSessionData(initialData);
    setSelectedSession(session);
    // The selection owns its branch identity: the previous session's tree and
    // leaf go out with it, and nothing is consumed until this session's own
    // branch data arrives.
    setBranchState({ sessionId: session.id, tree: [], leafId: null, navigation: 0 });
    setSessionKey(nextPaneKey(paneKeySequenceRef));
    // A session opened in the main pane leaves the 옆 창 if it was there.
    setBesideSession((current) => (current?.id === session.id ? null : current));
    setSystemPrompt(null);
    setInitialSessionRestored(true);
    // Collapse the drawer after selection so the transcript is revealed.
    if (isCompactWorkspace && !isRestore) {
      setCompactDrawerOpen(false);
      dispatchWorkspaceLayout({ type: "select-view", view: "chat" });
    }
    if (isRestore) {
      restoredId.current = session.id;
      // Suppress the redundant sessionKey bump that would come from the
      // onCwdChange effect firing after setSelectedCwd in the sidebar.
      suppressCwdBumpRef.current = true;
    }
    if (!isRestore) replaceSessionUrl(session.id);
  }, [dispatchWorkspaceLayout, isCompactWorkspace, setCompactDrawerOpen]);

  const handleSelectSession = useCallback((session: SessionInfo, isRestore = false) => {
    // Mark the target project before the cwd synchronization effect runs.
    // Otherwise selecting a session in another project looks like a manual
    // project switch and the just-selected session is cleared.
    activeProjectRootRef.current = session.projectRoot ?? session.cwd;
    invalidateWorkspaceRestore();
    // Choosing the session shown in the 옆 창 moves typing there instead of opening it twice.
    if (!isRestore && besideSession?.id === session.id && splitShownRef.current) {
      promoteBesidePane();
      return;
    }
    // Re-clicking the already-open session cancels any pending transition
    // without remounting the chat or re-running its positioning cycle.
    if (!isRestore && selectedSession) {
      const sameProject =
        (selectedSession.projectRoot ?? selectedSession.cwd) ===
        (session.projectRoot ?? session.cwd);
      if (selectedSession.id === session.id && sameProject) {
        sessionPreloadRequestRef.current += 1;
        sessionPreloadAbortRef.current?.abort();
        sessionPreloadAbortRef.current = null;
        setPendingSession(null);
        if (isCompactWorkspace) setCompactDrawerOpen(false);
        return;
      }
    }
    if (!isRestore && pendingSession?.id === session.id) return;

    sessionPreloadRequestRef.current += 1;
    const requestId = sessionPreloadRequestRef.current;
    sessionPreloadAbortRef.current?.abort();

    // Initial restore/welcome transitions have no outgoing transcript to keep.
    if (isRestore || !selectedSession) {
      sessionPreloadAbortRef.current = null;
      setPendingSession(null);
      commitSessionSelection(session, isRestore, null);
      return;
    }

    const controller = new AbortController();
    sessionPreloadAbortRef.current = controller;
    const preload = preloadSession(session.id, controller.signal);
    if (!(preload instanceof Promise)) {
      sessionPreloadAbortRef.current = null;
      setPendingSession(null);
      commitSessionSelection(session, false, preload);
      return;
    }
    setPendingSession(session);
    void preload
      .then(data => {
        if (sessionPreloadRequestRef.current !== requestId) return;
        commitSessionSelection(session, false, data);
      })
      .catch((error) => {
        if (controller.signal.aborted || sessionPreloadRequestRef.current !== requestId) return;
        console.error("Failed to preload session before switching:", error);
        commitSessionSelection(session, false, null);
      })
      .finally(() => {
        if (sessionPreloadRequestRef.current !== requestId) return;
        sessionPreloadAbortRef.current = null;
        setPendingSession(null);
      });
  }, [besideSession?.id, commitSessionSelection, invalidateWorkspaceRestore, isCompactWorkspace, pendingSession?.id, promoteBesidePane, selectedSession, setCompactDrawerOpen]);

  const handleNewSession = useCallback((_sessionId: string, cwd: string, autoWorktree?: boolean) => {
    sessionPreloadRequestRef.current += 1;
    sessionPreloadAbortRef.current?.abort();
    sessionPreloadAbortRef.current = null;
    setPendingSession(null);
    setPreloadedSessionData(null);
    invalidateWorkspaceRestore();
    setSelectedSession(null);
    setNewSessionCwd(cwd);
    setNewSessionAutoWorktree(autoWorktree);
    setSessionKey(nextPaneKey(paneKeySequenceRef));
    setBranchState({ sessionId: null, tree: [], leafId: null, navigation: 0 });
    setSystemPrompt(null);
    setActiveTopPanel(null);
    dispatchWorkspaceLayout({ type: "select-view", view: "chat" });
    if (isCompactWorkspace) setCompactDrawerOpen(false);
    replaceSessionUrl(null);
  }, [dispatchWorkspaceLayout, invalidateWorkspaceRestore, isCompactWorkspace, setActiveTopPanel, setCompactDrawerOpen]);

  // Client-built transient SessionInfo (new session / fork) lacks the
  // server-computed projectRoot, which the same-project check in
  // handleCwdChange relies on. Hydrate it from the session list so switching
  // worktrees right after creating a session doesn't close the chat.
  const hydrateId = useRef<string | null>(null);
  const hydrateSelectedSession = useCallback((id: string) => {
    forgetSession(id);
    hydrateId.current = id;
  }, []);
  useEffect(() => {
    const id = hydrateId.current;
    if (!id || !snapshot.complete || snapshot.key !== censusKey) return;
    hydrateId.current = null;
    const full = snapshot.sessions.find(s => s.id === id);
    if (full) setSelectedSession(prev => prev?.id === id
      ? { ...prev, ...full, transient: full.transient ?? false }
      : prev);
  }, [snapshot, censusKey]);

  // Called by ChatWindow when a new session gets its real id from omp
  const handleSessionCreated = useCallback((session: SessionInfo) => {
    if (readerMovedOn()) {
      setRefreshKey((k) => k + 1);
      return;
    }
    invalidateWorkspaceRestore();
    setNewSessionCwd(null);
    setNewSessionAutoWorktree(undefined);
    setSelectedSession(session);
    setRefreshKey((k) => k + 1);
    hydrateSelectedSession(session.id);
    replaceSessionUrl(session.id);
  }, [hydrateSelectedSession, invalidateWorkspaceRestore, readerMovedOn, setRefreshKey]);

  const handleSessionForked = useCallback((newSessionId: string) => {
    if (readerMovedOn()) {
      setRefreshKey((k) => k + 1);
      return;
    }
    invalidateWorkspaceRestore();
    if (activeSessionIdRef.current) forgetSession(activeSessionIdRef.current);
    setPreloadedSessionData(null);
    setRefreshKey((k) => k + 1);
    setSessionKey(nextPaneKey(paneKeySequenceRef));
    setNewSessionCwd(null);
    setNewSessionAutoWorktree(undefined);
    setSelectedSession((prev) => ({
      ...(prev ?? { path: "", cwd: "", created: "", modified: "", messageCount: 0, firstMessage: "" }),
      id: newSessionId,
      transient: false,
    }));
    hydrateSelectedSession(newSessionId);
    replaceSessionUrl(newSessionId);
  }, [hydrateSelectedSession, invalidateWorkspaceRestore, readerMovedOn, setRefreshKey]);

  const handleInitialRestoreDone = useCallback(() => {
    setInitialSessionRestored(true);
  }, []);

  const handleSessionDeleted = useCallback((sessionId: string) => {
    invalidateWorkspaceRestore();
    forgetSession(sessionId);
    if (pendingSession?.id === sessionId) {
      sessionPreloadRequestRef.current += 1;
      sessionPreloadAbortRef.current?.abort();
      sessionPreloadAbortRef.current = null;
      setPendingSession(null);
      // The open that marked its project was called off; the shown session's project is current again.
      if (selectedSession) activeProjectRootRef.current = selectedSession.projectRoot ?? selectedSession.cwd;
    }
    setRefreshKey((k) => k + 1);
    setBesideSession((current) => (current?.id === sessionId ? null : current));
    if (selectedSession?.id === sessionId) {
      const cwd = selectedSession.cwd;
      setPreloadedSessionData(null);
      setSelectedSession(null);
      setNewSessionCwd(cwd ?? null);
      setNewSessionAutoWorktree(undefined);
      setSessionKey(nextPaneKey(paneKeySequenceRef));
      setBranchState({ sessionId: null, tree: [], leafId: null, navigation: 0 });
      setSystemPrompt(null);
      setActiveTopPanel(null);
      dispatchWorkspaceLayout({ type: "select-view", view: "chat" });
      requestComposerFocus();
      replaceSessionUrl(null);
    }
  }, [dispatchWorkspaceLayout, invalidateWorkspaceRestore, pendingSession?.id, requestComposerFocus, selectedSession, setActiveTopPanel, setRefreshKey]);

  const remountMainPane = useCallback(() => {
    setPreloadedSessionData(null);
    setSessionKey(nextPaneKey(paneKeySequenceRef));
  }, []);

  return {
    selectedSession,
    setSelectedSession,
    pendingSession,
    preloadedSessionData,
    newSessionCwd,
    newSessionAutoWorktree,
    initialCwdStatus,
    initialCwdError,
    sessionKey,
    besideSession,
    besideKey,
    mainPaneFirst,
    splitShownRef,
    sessionList,
    fullSessions,
    sideChatSessionCensus,
    branchState,
    handleBranchDataChange,
    handleBranchLeafChange,
    systemPrompt,
    handleSystemPromptChange,
    activeSessionIdRef,
    initialSessionId,
    activeCwd,
    activeProjectRootRef,
    initialSessionRestored,
    handleCwdChange,
    promoteBesidePane,
    openBeside,
    closeBesidePane,
    closeMainPane,
    handleSelectSession,
    handleNewSession,
    hydrateSelectedSession,
    handleSessionCreated,
    handleSessionForked,
    handleInitialRestoreDone,
    handleSessionDeleted,
    remountMainPane,
  };
}
