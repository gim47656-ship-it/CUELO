// Git worktrees of the selected project: the fetched list, create/remove, and the
// state of the worktree submenu in the project actions menu.

import { useCallback, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";

interface WorktreeEntry {
  path: string;
  branch: string | null;
  isMain: boolean;
}

interface WorktreeState {
  /** The cwd this data was fetched for — guards against stale responses */
  forCwd: string;
  projectRoot: string;
  isGit: boolean;
  /** False when forCwd is a repo subdirectory — the switcher is hidden there
   *  because subdir sessions keep their own project identity */
  isTopLevel: boolean;
  worktrees: WorktreeEntry[];
}

export type Worktrees = ReturnType<typeof useWorktrees>;

export function useWorktrees(
  selectedCwd: string | null,
  setSelectedCwd: Dispatch<SetStateAction<string | null>>,
  refreshKey: number | undefined,
) {
  const [wtFilter, setWtFilter] = useState("");
  const [worktreeState, setWorktreeState] = useState<WorktreeState | null>(null);
  const [wtDropdownOpen, setWtDropdownOpen] = useState(false);
  const [wtNewOpen, setWtNewOpen] = useState(false);
  const [wtNewBranch, setWtNewBranch] = useState("");
  const [wtError, setWtError] = useState<string | null>(null);
  const [wtBusy, setWtBusy] = useState(false);
  const [wtConfirmRemove, setWtConfirmRemove] = useState<string | null>(null);
  const wtNewInputRef = useRef<HTMLInputElement>(null);

  // Load worktrees for the current effective cwd
  const [wtRefreshKey, setWtRefreshKey] = useState(0);
  // The list last applied from a fetch and the refresh generation it was fetched in. Moving between
  // worktrees of that list needs no new request: every listed path is a top-level checkout of the
  // same project, so projectRoot/isGit/isTopLevel and the list itself still hold. Any change of
  // refreshKey or the create/remove counter - even back to an earlier value - starts a new
  // generation that always refetches, and a fetch cancelled before it landed never updates this,
  // so a pending refresh is not skipped.
  const loadedRef = useRef<{ state: WorktreeState; generation: number } | null>(null);
  const refreshRef = useRef({ wtRefreshKey, refreshKey, generation: 0 });
  useLayoutEffect(() => {
    const refresh = refreshRef.current;
    if (refresh.wtRefreshKey !== wtRefreshKey || refresh.refreshKey !== refreshKey) {
      refreshRef.current = { wtRefreshKey, refreshKey, generation: refresh.generation + 1 };
    }
    const generation = refreshRef.current.generation;
    if (!selectedCwd) {
      setWorktreeState(null);
      return;
    }
    const loaded = loadedRef.current;
    if (
      loaded
      && loaded.generation === generation
      && loaded.state.worktrees.some((worktree) => worktree.path === selectedCwd)
    ) {
      // Same object as before, so projectRootFor and everything memoized on it stay stable.
      setWorktreeState(loaded.state);
      return;
    }
    let cancelled = false;
    fetch(`/api/worktrees?cwd=${encodeURIComponent(selectedCwd)}`)
      .then((r) => r.json())
      .then((d: { projectRoot?: string; isGit?: boolean; isTopLevel?: boolean; worktrees?: WorktreeEntry[]; error?: string }) => {
        if (cancelled) return;
        if (d.error || !d.projectRoot) {
          loadedRef.current = null;
          setWorktreeState(null);
          return;
        }
        const state: WorktreeState = {
          forCwd: selectedCwd,
          projectRoot: d.projectRoot,
          isGit: d.isGit ?? false,
          isTopLevel: d.isTopLevel ?? false,
          worktrees: d.worktrees ?? [],
        };
        // Only a top-level checkout's list describes its siblings; a subdirectory keeps its own identity.
        loadedRef.current = state.isGit && state.isTopLevel ? { state, generation } : null;
        setWorktreeState(state);
      })
      .catch(() => {
        if (!cancelled) {
          loadedRef.current = null;
          setWorktreeState(null);
        }
      });
    return () => { cancelled = true; };
  }, [selectedCwd, wtRefreshKey, refreshKey]);

  const refreshWorktrees = useCallback(() => setWtRefreshKey((key) => key + 1), []);

  const handleCreateWorktree = useCallback(async () => {
    const branch = wtNewBranch.trim();
    if (!branch || wtBusy || !worktreeState) return;
    setWtBusy(true);
    setWtError(null);
    try {
      const res = await fetch("/api/worktrees", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: worktreeState.projectRoot, branch }),
      });
      const data = await res.json().catch(() => ({})) as { path?: string; error?: string };
      if (!res.ok || data.error || !data.path) {
        setWtError(data.error ?? `HTTP ${res.status}`);
        return;
      }
      setWtNewOpen(false);
      setWtNewBranch("");
      setWtDropdownOpen(false);
      // Optimistically register the new worktree so projectRootFor() resolves
      // it to the main repo before the refetch lands (keeps AppShell from
      // treating the new cwd as a different project).
      setWorktreeState((prev) => prev ? {
        ...prev,
        forCwd: data.path!,
        worktrees: [...prev.worktrees, { path: data.path!, branch, isMain: false }],
      } : prev);
      setSelectedCwd(data.path);
      setWtRefreshKey((k) => k + 1);
    } catch (e) {
      setWtError(e instanceof Error ? e.message : String(e));
    } finally {
      setWtBusy(false);
    }
  }, [wtNewBranch, wtBusy, worktreeState, setSelectedCwd]);

  const handleRemoveWorktree = useCallback(async (path: string, force: boolean) => {
    if (!worktreeState || wtBusy) return;
    setWtBusy(true);
    setWtError(null);
    try {
      const res = await fetch("/api/worktrees", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: worktreeState.projectRoot, path, force }),
      });
      const data = await res.json().catch(() => ({})) as { error?: string; dirty?: boolean };
      if (!res.ok) {
        if (data.dirty && !force) {
          // Dirty worktree — ask the user to confirm a force removal
          setWtConfirmRemove(path);
          return;
        }
        setWtError(data.error ?? `HTTP ${res.status}`);
        return;
      }
      setWtConfirmRemove(null);
      if (selectedCwd === path) setSelectedCwd(worktreeState.projectRoot);
      setWtRefreshKey((k) => k + 1);
    } catch (e) {
      setWtError(e instanceof Error ? e.message : String(e));
    } finally {
      setWtBusy(false);
    }
  }, [worktreeState, wtBusy, selectedCwd, setSelectedCwd]);

  /** Closes the worktree submenu and drops its draft input, filter and pending removal. */
  const resetWorktreeMenu = useCallback(() => {
    setWtDropdownOpen(false);
    setWtNewOpen(false);
    setWtNewBranch("");
    setWtError(null);
    setWtConfirmRemove(null);
    setWtFilter("");
  }, []);

  const currentWt = worktreeState?.worktrees.find((worktree) => worktree.path === selectedCwd)
    ?? worktreeState?.worktrees.find((worktree) => worktree.isMain);

  return {
    worktreeState,
    currentWt,
    refreshWorktrees,
    resetWorktreeMenu,
    handleCreateWorktree,
    handleRemoveWorktree,
    wtFilter, setWtFilter,
    wtDropdownOpen, setWtDropdownOpen,
    wtNewOpen, setWtNewOpen,
    wtNewBranch, setWtNewBranch,
    wtError, setWtError,
    wtBusy,
    wtConfirmRemove, setWtConfirmRemove,
    wtNewInputRef,
  };
}
