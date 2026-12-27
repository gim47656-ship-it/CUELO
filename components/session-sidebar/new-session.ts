"use client";

import { useCallback, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { SessionInfo } from "@/lib/types";
import { rememberWorktreeNotice, type SessionWorktreeNotice } from "@/lib/session-worktree/client";
import { useI18n } from "@/hooks/useI18n";
import type { Worktrees } from "./worktrees";

/** 이슈로 새 세션: asks the server for a worktree session for the issue, retrying with the same request id. */
export function useIssueSession({
  worktreeState,
  refreshWorktrees,
  setSelectedCwd,
  onSelectSession,
}: {
  worktreeState: Worktrees["worktreeState"];
  refreshWorktrees: Worktrees["refreshWorktrees"];
  setSelectedCwd: Dispatch<SetStateAction<string | null>>;
  onSelectSession: (session: SessionInfo, isRestore?: boolean) => void;
}) {
  const [issueReference, setIssueReference] = useState("");
  const [issueBusy, setIssueBusy] = useState(false);
  const [issueError, setIssueError] = useState<string | null>(null);
  const issueRequestRef = useRef<{ issue: string; cwd: string; id: string } | null>(null);

  const handleIssueSession = useCallback(async () => {
    const cwd = worktreeState?.projectRoot;
    const issue = issueReference.trim();
    if (!cwd || !issue || issueBusy) return;
    setIssueBusy(true);
    setIssueError(null);
    const prior = issueRequestRef.current;
    const createRequestId = prior?.issue === issue && prior.cwd === cwd ? prior.id
      : typeof crypto.randomUUID === "function" ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
    issueRequestRef.current = { issue, cwd, id: createRequestId };
    try {
      const response = await fetch("/api/agent/new", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd, issue, type: "ensure_session", createRequestId }),
      });
      const data = await response.json() as { sessionId?: string; cwd?: string; worktree?: SessionWorktreeNotice; error?: string };
      if (!response.ok || !data.sessionId || !data.cwd) throw new Error(data.error ?? `HTTP ${response.status}`);
      rememberWorktreeNotice(data.cwd, data.worktree);
      issueRequestRef.current = null;
      setIssueReference("");
      setSelectedCwd(data.cwd);
      refreshWorktrees();
      onSelectSession({ id: data.sessionId, cwd: data.cwd, projectRoot: cwd, path: "", created: new Date().toISOString(), modified: new Date().toISOString(), messageCount: 0, firstMessage: "(no messages)", transient: true });
    } catch (error) { setIssueError(error instanceof Error ? error.message : String(error)); }
    finally { setIssueBusy(false); }
  }, [worktreeState, issueReference, issueBusy, onSelectSession, refreshWorktrees, setSelectedCwd]);

  return { issueReference, setIssueReference, issueBusy, issueError, setIssueError, handleIssueSession };
}

/** A new session in a project, or in the scratch folder from the priority view. */
export function useNewSession({
  selectedCwd,
  setSelectedCwd,
  onNewSession,
  scratchScope,
}: {
  selectedCwd: string | null;
  setSelectedCwd: Dispatch<SetStateAction<string | null>>;
  onNewSession?: (sessionId: string, cwd: string) => void;
  scratchScope?: string | null;
}) {
  const { t } = useI18n();
  const handleNewSession = useCallback((project = selectedCwd) => {
    if (!project) return;
    // Generate a temporary UUID client-side — no backend call needed.
    // Pi will be spawned lazily when the user sends the first message.
    const tempId = typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
    setSelectedCwd(project);
    onNewSession?.(tempId, project);
  }, [selectedCwd, onNewSession, setSelectedCwd]);

  const [scratchSessionBusy, setScratchSessionBusy] = useState(false);
  const [scratchSessionError, setScratchSessionError] = useState<string | null>(null);
  const scratch = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => scratch.current?.abort(), [selectedCwd, scratchScope]);
  const handleNewScratchSession = useCallback(async () => {
    if (scratch.current) return;
    const request = new AbortController();
    scratch.current = request;
    setScratchSessionBusy(true);
    setScratchSessionError(null);
    try {
      const res = await fetch("/api/default-cwd", { method: "POST", signal: request.signal });
      const data = await res.json().catch(() => ({})) as { cwd?: string; error?: string };
      if (request.signal.aborted) return;
      if (!res.ok || !data.cwd) throw new Error(data.error ?? `HTTP ${res.status}`);
      handleNewSession(data.cwd);
    } catch (err) {
      if (!request.signal.aborted) setScratchSessionError(t("sidebar.newScratchSessionFailed", { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      scratch.current = null;
      setScratchSessionBusy(false);
    }
  }, [handleNewSession, t]);

  return { handleNewSession, scratchSessionBusy, scratchSessionError, handleNewScratchSession };
}
