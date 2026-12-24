"use client";

import { useCallback, useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import type { SessionInfo } from "@/lib/types";
import { mergeProjectOrder, normalizeProjectKey, recentProjectPaths } from "@/lib/project-ordering";
import type { useProjectRegistry } from "./project-registry";
import type { Worktrees } from "./worktrees";

/**
 * Keeps the effective cwd in step with the rest of the shell: the parent hears about it once per change,
 * the worktree switcher follows the selected session's cwd, and the first load restores the session named by
 * the URL (or the most recent visible project).
 */
export function useSelectedProject({
  selectedCwd,
  setSelectedCwd,
  selectedCwdProp,
  onCwdChange,
  worktreeState,
  allSessions,
  complete,
  sessionsForDisplay,
  initialSessionId,
  skipInitialProjectSelection,
  onSelectSession,
  onInitialRestoreDone,
  projectRegistry,
  projectRegistryLoaded,
}: {
  selectedCwd: string | null;
  setSelectedCwd: Dispatch<SetStateAction<string | null>>;
  selectedCwdProp?: string | null;
  onCwdChange?: (cwd: string | null, projectRoot?: string | null) => void;
  worktreeState: Worktrees["worktreeState"];
  allSessions: SessionInfo[];
  complete: boolean;
  sessionsForDisplay: SessionInfo[];
  initialSessionId?: string | null;
  skipInitialProjectSelection?: boolean;
  onSelectSession: (session: SessionInfo, isRestore?: boolean) => void;
  onInitialRestoreDone?: () => void;
  projectRegistry: ReturnType<typeof useProjectRegistry>["projectRegistry"];
  projectRegistryLoaded: boolean;
}) {
  const restoredRef = useRef(false);

  /** Resolve the project root for a cwd from the freshest data available */
  const projectRootFor = useCallback((cwd: string | null): string | null => {
    if (!cwd) return null;
    if (worktreeState && worktreeState.forCwd === cwd) return worktreeState.projectRoot;
    // A top-level checkout's list covers its worktrees, with or without sessions, so switching to them keeps the row
    // mounted. A subdirectory is a project of its own: its list must not claim the repository's other sessions.
    if (worktreeState?.isTopLevel && worktreeState.worktrees.some((w) => w.path === cwd)) return worktreeState.projectRoot;
    const match = sessionsForDisplay.find((s) => s.cwd === cwd);
    return match?.projectRoot ?? cwd;
  }, [worktreeState, sessionsForDisplay]);

  // Notify parent only when the effective cwd actually changes (not when
  // projectRootFor identity changes due to session/worktree refreshes).
  const lastNotifiedCwdRef = useRef<string | null>(null);
  useEffect(() => {
    if (lastNotifiedCwdRef.current === selectedCwd) return;
    lastNotifiedCwdRef.current = selectedCwd;
    onCwdChange?.(selectedCwd, projectRootFor(selectedCwd));
  }, [selectedCwd, onCwdChange, projectRootFor]);

  // Sync the worktree switcher to the selected session's cwd. Sessions of all
  // worktrees in a project share one list, so clicking a session from another
  // worktree should move the effective cwd there. Only fires when the prop
  // value changes, so a manual switcher change is not snapped back.
  const lastSyncedCwdPropRef = useRef<string | null>(null);
  useEffect(() => {
    if (selectedCwdProp && selectedCwdProp !== lastSyncedCwdPropRef.current) {
      lastSyncedCwdPropRef.current = selectedCwdProp;
      setSelectedCwd(selectedCwdProp);
    }
  }, [selectedCwdProp, setSelectedCwd]);

  // Auto-select cwd and restore session from URL on first load
  useEffect(() => {
    if (skipInitialProjectSelection) return;

    if (selectedCwd === null) {
      // If restoring a session, set cwd to match that session
      if (initialSessionId && !restoredRef.current) {
        const target = allSessions.find((s) => s.id === initialSessionId);
        if (!target && !complete) return;
        restoredRef.current = true;
        if (target) {
          setSelectedCwd(target.cwd);
          onSelectSession(target, true);
          return;
        }
        // Session not found — notify parent so it can show the placeholder
        onInitialRestoreDone?.();
      }
      if (!complete || !projectRegistryLoaded || allSessions.length === 0) return;
      const registryByKey = new Map(projectRegistry.projects.map((entry) => [entry.key, entry]));
      const projects = mergeProjectOrder(allSessions.length > 0 ? recentProjectPaths(allSessions) : [], projectRegistry.projects)
        .filter((project) => !registryByKey.get(normalizeProjectKey(project))?.hidden);
      if (projects.length > 0) setSelectedCwd(projects[0]);
    }
  }, [allSessions, complete, selectedCwd, initialSessionId, skipInitialProjectSelection, onSelectSession, onInitialRestoreDone, projectRegistry, projectRegistryLoaded, setSelectedCwd]);

  return { projectRootFor };
}
