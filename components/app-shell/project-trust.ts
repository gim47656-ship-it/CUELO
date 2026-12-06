"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ProjectTrustState } from "@/lib/api-types";
import type { SetState, Translate } from "./types";

/** The open project's trust state, its trust dialog, and the grant / cancel actions it sends. */
export function useProjectTrust({
  projectTrustCwd,
  translate,
  requestComposerFocus,
  setModelsRefreshKey,
  remountMainPane,
}: {
  projectTrustCwd: string | null;
  translate: Translate;
  requestComposerFocus: () => void;
  setModelsRefreshKey: SetState<number>;
  remountMainPane: () => void;
}) {
  const [projectTrust, setProjectTrust] = useState<ProjectTrustState | null>(null);
  // 보류된 신뢰 변경을 다시 읽을 때(턴 종료·설정 닫힘)만 올린다. 주기적 조회는 하지 않는다.
  const [projectTrustRefreshKey, setProjectTrustRefreshKey] = useState(0);
  const projectTrustRef = useRef<ProjectTrustState | null>(null);
  const projectTrustCwdRef = useRef<string | null>(null);
  const [projectTrustDialogOpen, setProjectTrustDialogOpen] = useState(false);
  const [projectTrustBusy, setProjectTrustBusy] = useState(false);
  const [projectTrustError, setProjectTrustError] = useState<string | null>(null);

  // Settings와 서버 예약 적용이 바꾼 상태를 반영한다. 서버가 이 프로젝트의 세션을 실제로
  // 닫은 경우 — 저장 승인이 바뀐 채 대기가 없거나(즉시 적용·예약 grant 적용), 해제 뒤 남아
  // 있던 세션이 퇴역한 경우 — 에만 즉시 신뢰 때처럼 모델 목록과 세션 뷰를 다시 붙인다.
  // 예약 취소·적용 실패는 세션을 닫지 않으므로 다시 붙이지 않는다.
  const applyProjectTrust = useCallback((next: ProjectTrustState, previous: ProjectTrustState | null) => {
    projectTrustRef.current = next;
    setProjectTrust(next);
    setProjectTrustError(next.error ? translate("trust.applyFailed", { error: next.error }) : null);
    const replaced = previous !== null
      && next.pending === null
      && (previous.trusted !== next.trusted || previous.pending === "revoke");
    if (!replaced) return;
    if (next.trusted) setProjectTrustDialogOpen(false);
    setModelsRefreshKey((key) => key + 1);
    remountMainPane();
  }, [remountMainPane, setModelsRefreshKey, translate]);

  useEffect(() => {
    const cwdChanged = projectTrustCwdRef.current !== projectTrustCwd;
    projectTrustCwdRef.current = projectTrustCwd;
    if (cwdChanged) {
      projectTrustRef.current = null;
      setProjectTrust(null);
      setProjectTrustDialogOpen(false);
      setProjectTrustError(null);
    }
    if (!projectTrustCwd) return;
    const previous = projectTrustRef.current;

    const controller = new AbortController();
    fetch(`/api/project-trust?cwd=${encodeURIComponent(projectTrustCwd)}`, {
      signal: controller.signal,
    })
      .then(async (response) => {
        const data = await response.json() as ProjectTrustState & { error?: string };
        if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
        applyProjectTrust(data, previous);
      })
      .catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        console.error("Failed to load project trust:", error);
      });
    return () => controller.abort();
  }, [applyProjectTrust, projectTrustCwd, projectTrustRefreshKey]);

  const sendProjectTrustAction = useCallback(async (action: "grant" | "cancel") => {
    if (!projectTrustCwd || projectTrustBusy) return;
    setProjectTrustBusy(true);
    setProjectTrustError(null);
    try {
      const response = await fetch("/api/project-trust", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: projectTrustCwd, action }),
      });
      const data = await response.json() as ProjectTrustState & { error?: string };
      if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
      const previous = projectTrustRef.current;
      applyProjectTrust(data, previous);
      // 적용되면 위에서 세션을 다시 붙인다. 예약이면 dialog가 예약 상태로 남는다.
      if (data.trusted || action === "cancel") {
        setProjectTrustDialogOpen(false);
        requestComposerFocus();
      }
    } catch (error) {
      setProjectTrustError(error instanceof Error ? error.message : String(error));
    } finally {
      setProjectTrustBusy(false);
    }
  }, [applyProjectTrust, projectTrustBusy, projectTrustCwd, requestComposerFocus]);
  return {
    projectTrust,
    projectTrustRef,
    projectTrustDialogOpen,
    setProjectTrustDialogOpen,
    projectTrustBusy,
    projectTrustError,
    setProjectTrustError,
    setProjectTrustRefreshKey,
    sendProjectTrustAction,
  };
}
