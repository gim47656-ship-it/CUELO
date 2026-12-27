"use client";

import { useCallback, useMemo } from "react";
import { ComposerStartPlace, type StartPlaceProject } from "../chat-input/StartPlace";
import { getFileName } from "@/lib/file-paths";
import type { SessionInfo } from "@/lib/types";

/**
 * 「시작할 곳」: projects the app already knows from its sessions, most recent first, offered on a wide
 * shell's new-session screen.
 */
export function useComposerStartPlace({
  fullSessions,
  effectiveNewSessionCwd,
  selectedSession,
  wideShell,
  handleNewSession,
}: {
  fullSessions: SessionInfo[];
  effectiveNewSessionCwd: string | null;
  selectedSession: SessionInfo | null;
  wideShell: boolean;
  handleNewSession: (sessionId: string, cwd: string) => void;
}) {
  const startPlaceProjects = useMemo<StartPlaceProject[]>(() => {
    const seen = new Set<string>();
    const projects: StartPlaceProject[] = [];
    const ordered = [...fullSessions].sort((a, b) => b.modified.localeCompare(a.modified));
    for (const session of ordered) {
      const path = session.projectRoot ?? session.cwd;
      if (!path || seen.has(path)) continue;
      seen.add(path);
      projects.push({ path, name: getFileName(path) || path });
    }
    if (effectiveNewSessionCwd && !seen.has(effectiveNewSessionCwd)) {
      projects.unshift({ path: effectiveNewSessionCwd, name: getFileName(effectiveNewSessionCwd) || effectiveNewSessionCwd });
    }
    return projects;
  }, [effectiveNewSessionCwd, fullSessions]);
  const startInProject = useCallback((path: string) => {
    handleNewSession(`start-${Date.now()}`, path);
  }, [handleNewSession]);
  return wideShell && selectedSession === null && effectiveNewSessionCwd ? (
    <ComposerStartPlace cwd={effectiveNewSessionCwd} projects={startPlaceProjects} onChoose={startInProject} />
  ) : undefined;
}
