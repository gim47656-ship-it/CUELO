"use client";

import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { persistDraftsOnPageHide } from "@/lib/draft-store";
import {
  describeUpdateCleanup,
  dismissUpdateReturn,
  enterUpdateMaintenance,
  heartbeatRecovery,
  heartbeatUpdateClient,
  readUpdateResumeIntent,
  readUpdateReturn,
  recordServerRestartReturn,
  SETTLED_CLEANUP_AUTO_HIDE_MS,
  settleUpdateReturn,
  takeServerRestartReturn,
  updateCleanupAutoHideMs,
  type UpdateReturnRecord,
  type UpdateReturnStatus,
} from "@/lib/update-maintenance-client";
import type { SessionInfo } from "@/lib/types";
import { OmpWordmark } from "../OmpWordmark";
import type { SetState, Translate } from "./types";

/**
 * Update and server-restart tracking for the shell: the client heartbeat, the restart waiting
 * screen, the notice after a restart, and the cleanup line after an update.
 */
export function useShellMaintenance({
  selectedSession,
  setRefreshKey,
  setGitRefreshKey,
}: {
  selectedSession: SessionInfo | null;
  setRefreshKey: SetState<number>;
  setGitRefreshKey: SetState<number>;
}) {
  const maintenanceEnteredRef = useRef(false);
  // 재시작 중에는 서버가 receipt를 쓸 수 없어 heartbeat가 그냥 실패한다. 한 번이라도 성공한 뒤
  // 연속으로 실패하면 끊긴 화면 대신 재시작 대기 화면을 띄운다. 다시 성공했을 때 서버가 바뀌었으면
  // 새 빌드로 새로고침하고, 같은 서버면(폰 망이 잠깐 끊긴 경우) 대기 화면만 걷어 통역·작업 화면을 지킨다.
  const [serverRestarting, setServerRestarting] = useState(false);
  const serverRestartingRef = useRef(false);
  const heartbeatOkRef = useRef(false);
  const heartbeatFailuresRef = useRef(0);
  // 재시작이 스크립트의 최대 대기(포트 회수 30초 + 준비 90초)를 넘기면 대기 화면에 지연을 알린다.
  const [serverRestartSlow, setServerRestartSlow] = useState(false);
  // 재시작 뒤 다시 열린 같은 세션 화면에 복귀를 알리는 상단 상태 줄.
  const [restartReturned, setRestartReturned] = useState(false);
  // 처음 본 서버 식별값. 세션 전환으로 effect가 다시 돌아도 유지해야 재시작만 골라낸다.
  const serverBootIdRef = useRef<string | null>(null);
  // 복귀한 탭이 가리키는 직전 업데이트와 그 정리 상태. 별도 polling을 만들지 않고
  // 아래 heartbeat가 같은 주기로 실제 receipt 값을 받아 온다.
  const [updateReturn, setUpdateReturn] = useState<UpdateReturnRecord | null>(null);
  const [updateStatus, setUpdateStatus] = useState<UpdateReturnStatus | null>(null);
  const updateSettledRef = useRef(false);
  const followedUpdate = useEffectEvent(() => updateSettledRef.current ? null : updateReturn);
  useEffect(() => {
    setUpdateReturn(readUpdateReturn());
  }, []);
  useEffect(() => {
    // persisted: the page goes to the back/forward cache with its drafts still in memory.
    const onPageHide = (event: PageTransitionEvent) => { if (!event.persisted) persistDraftsOnPageHide(); };
    window.addEventListener("pagehide", onPageHide);
    return () => window.removeEventListener("pagehide", onPageHide);
  }, []);
  useEffect(() => {
    let disposed = false;
    let pending: AbortController | undefined;
    let preservationError: string | null = null;
    const attemptEnter = (state: {
      phase?: string;
      requestId?: string;
      stageHash?: string;
    }) => {
      if (
        disposed
        || maintenanceEnteredRef.current
        || state.phase === "IDLE"
        || !state.requestId
        || !state.stageHash
      ) return;
      const resumeUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      const entered = enterUpdateMaintenance({
        requestId: state.requestId,
        stageHash: state.stageHash,
        sessionId: selectedSession?.id ?? null,
        resumeUrl,
      });
      if (entered.entered) {
        maintenanceEnteredRef.current = true;
        return;
      }
      preservationError = entered.error;
    };
    const heartbeat = async (reportError = false) => {
      if (disposed || maintenanceEnteredRef.current || (pending && !reportError)) return;
      // A draft preservation failure must reach the server before cutover.
      // Otherwise the next timer tick can wait for this request to settle.
      pending?.abort();
      const current = new AbortController();
      pending = current;
      try {
        const followed = followedUpdate();
        const state = await heartbeatUpdateClient({
          sessionId: selectedSession?.id ?? null,
          resumeUrl: `${window.location.pathname}${window.location.search}${window.location.hash}`,
          preservationError,
          update: followed ? { requestId: followed.requestId, stageHash: followed.stageHash } : null,
        }, current.signal);
        if (current.signal.aborted || maintenanceEnteredRef.current) return;
        heartbeatFailuresRef.current = 0;
        const recovery = heartbeatRecovery(serverRestartingRef.current, serverBootIdRef.current, state.serverBootId);
        if (recovery === "reload") {
          // 재시작이 짧아 대기 화면이 뜨지 않았어도 서버가 바뀌었으면 새 빌드·새 연결로 다시 연다.
          // 코어 배포 복귀처럼 draft를 먼저 남기고, 다시 열린 같은 세션 화면이 복귀를 알린다.
          recordServerRestartReturn(selectedSession?.id ?? null);
          window.location.reload();
          return;
        }
        if (recovery === "resume") {
          serverRestartingRef.current = false;
          setServerRestarting(false);
          setServerRestartSlow(false);
        }
        if (state.serverBootId) serverBootIdRef.current = state.serverBootId;
        heartbeatOkRef.current = true;
        if (state.update) {
          setUpdateStatus(state.update);
          // 정리가 끝났으면 같은 값을 계속 읽지 않는다. 표시는 이 상태로 유지된다.
          if (state.update.cleanup && state.update.cleanup.status !== "running") updateSettledRef.current = true;
        }
        attemptEnter(state);
      } catch {
        if (current.signal.aborted || maintenanceEnteredRef.current) return;
        // 일시적인 heartbeat 실패는 다음 주기에 다시 읽는다. 사용자 action은 재전송하지 않는다.
        heartbeatFailuresRef.current += 1;
        if (heartbeatOkRef.current && heartbeatFailuresRef.current >= 2) {
          serverRestartingRef.current = true;
          setServerRestarting(true);
        }
      } finally {
        if (pending === current) pending = undefined;
      }
    };
    const onMaintenance = (event: Event) => {
      attemptEnter((event as CustomEvent<{
        phase?: string;
        requestId?: string;
        stageHash?: string;
      }>).detail ?? {});
      if (preservationError) void heartbeat(true);
    };
    window.addEventListener("ompweb:update-maintenance", onMaintenance);
    void heartbeat();
    const timer = window.setInterval(() => void heartbeat(), 2_000);
    return () => {
      disposed = true;
      pending?.abort();
      window.clearInterval(timer);
      window.removeEventListener("ompweb:update-maintenance", onMaintenance);
    };
  }, [selectedSession?.id]);

  useEffect(() => {
    if (!serverRestarting) return;
    const timer = window.setTimeout(() => setServerRestartSlow(true), 120_000);
    return () => window.clearTimeout(timer);
  }, [serverRestarting]);

  useEffect(() => {
    if (takeServerRestartReturn(selectedSession?.id ?? null)) setRestartReturned(true);
  }, [selectedSession?.id]);

  useEffect(() => {
    if (!restartReturned) return;
    const timer = window.setTimeout(() => setRestartReturned(false), SETTLED_CLEANUP_AUTO_HIDE_MS);
    return () => window.clearTimeout(timer);
  }, [restartReturned]);

  // 정리가 끝난 상태 줄은 스스로 사라진다. 실패 줄도 예외가 아니며, 실패 증거는 배포
  // receipt에 남으므로 화면에서 사라져도 유실되지 않는다. 정리 receipt가 끝내 오지 않는 완료 줄도
  // 정해진 시간 뒤 사라진다(updateCleanupAutoHideMs). 진행 중에만 타이머를 걸지 않는다.
  const updateReturnRequestId = updateReturn?.requestId ?? null;
  const updateReturnDismissed = updateReturn?.dismissed ?? true;
  const updateStatusRequestId = updateStatus?.requestId ?? null;
  const updateDeploymentCompleted = updateStatus?.deploymentCompleted ?? false;
  const updateCleanupStatus = updateStatus?.cleanup?.status ?? null;
  useEffect(() => {
    if (!updateReturnRequestId || updateReturnDismissed) return;
    if (updateStatusRequestId !== updateReturnRequestId || !updateDeploymentCompleted) return;
    const autoHideMs = updateCleanupAutoHideMs(updateCleanupStatus);
    if (autoHideMs === null) return;
    const timer = window.setTimeout(() => {
      setUpdateReturn(dismissUpdateReturn(updateReturnRequestId));
    }, autoHideMs);
    return () => window.clearTimeout(timer);
  }, [
    updateReturnRequestId,
    updateReturnDismissed,
    updateStatusRequestId,
    updateDeploymentCompleted,
    updateCleanupStatus,
  ]);

  useEffect(() => {
    const intent = readUpdateResumeIntent();
    if (!intent || (intent.sessionId && selectedSession?.id !== intent.sessionId)) return;
    let disposed = false;
    void settleUpdateReturn(intent)
      .then((outcome) => {
        // 실패 복귀는 성공 기록·새로고침을 만들지 않는다. 이미 시작된 실패 통지 run에 붙는 것은
        // settleUpdateReturn이 보낸 Wake 신호를 채팅 훅이 처리한다.
        if (disposed || outcome !== "resumed") return;
        // confirmUpdateResume이 이번 request를 복귀 기록으로 남긴다. 그 기록을 읽어
        // 상단 상태 줄이 같은 request의 정리 상태를 이어서 표시한다.
        updateSettledRef.current = false;
        setUpdateReturn(readUpdateReturn());
        setRefreshKey((key) => key + 1);
        setGitRefreshKey((key) => key + 1);
      })
      .catch(() => {
        // exact service/session 확인 전에는 receipt를 쓰지 않는다. heartbeat가 다음 상태를 유지한다.
      });
    return () => {
      disposed = true;
    };
  }, [selectedSession?.id, setGitRefreshKey, setRefreshKey]);

  // 상단 업데이트 상태 줄. 배포 완료가 확인된 request에만 붙고, 정리 진행/완료/실패를
  // 같은 줄에서 구분한다. 정리가 끝난 줄은 닫으면 그 request에서 다시 뜨지 않는다.
  const updateBannerStatus = updateReturn && updateStatus
    && updateStatus.requestId === updateReturn.requestId
    && updateStatus.deploymentCompleted
    ? updateStatus
    : null;
  const updateBannerCleanup = updateBannerStatus?.cleanup ?? null;
  const updateBanner = updateBannerStatus && !updateReturn?.dismissed
    ? describeUpdateCleanup(updateBannerCleanup)
    : null;
  return {
    serverRestarting,
    serverRestartSlow,
    restartReturned,
    setRestartReturned,
    updateReturn,
    setUpdateReturn,
    updateBanner,
  };
}

export type ShellMaintenance = ReturnType<typeof useShellMaintenance>;

export function ServerRestartOverlay({
  maintenance: { serverRestarting, serverRestartSlow },
  translate,
}: {
  maintenance: ShellMaintenance;
  translate: Translate;
}) {
  return serverRestarting ? <ServerRestartScreen body={translate(serverRestartSlow ? "restart.slow" : "restart.body")} translate={translate} /> : null;
}

/** Mounted only while the server is away, so the elapsed time starts at zero on each restart. */
function ServerRestartScreen({ body, translate }: { body: string; translate: Translate }) {
  const [seconds, setSeconds] = useState(0);
  const panel = useRef<HTMLDialogElement>(null);
  const title = useId();
  const description = useId();
  useLayoutEffect(() => {
    const dialog = panel.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  useEffect(() => {
    const startedAt = performance.now();
    const timer = window.setInterval(() => setSeconds(Math.floor((performance.now() - startedAt) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <dialog
      ref={panel}
      className="server-restart-overlay"
      data-capture-keys=""
      aria-labelledby={title}
      aria-describedby={description}
      onCancel={event => event.preventDefault()}
    >
      <div className="server-restart-card">
        <OmpWordmark markSize={32} gap={11} labelStyle={{ fontSize: 20 }} />
        <div role="status" aria-live="polite">
          <strong id={title}>{translate("restart.title")}</strong>
          <p id={description}>{body}</p>
        </div>
        <div className="server-restart-progress" aria-hidden="true" />
        <span className="server-restart-elapsed">
          {translate("restart.elapsed", { time: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` })}
        </span>
      </div>
    </dialog>
  );
}

export function ShellStatusBanners({
  maintenance: { updateBanner, updateReturn, setUpdateReturn, restartReturned, setRestartReturned },
  translate,
}: {
  maintenance: ShellMaintenance;
  translate: Translate;
}) {
  return (
    <>
      {updateBanner && updateReturn && (
        <div className="workspace-update-banner" data-tone={updateBanner.tone} role="status" aria-live="polite">
          <span className="workspace-update-banner-title">{updateBanner.title}</span>
          <span className="workspace-update-banner-detail">{updateBanner.detail}</span>
          {updateBanner.dismissible && (
            <button
              type="button"
              className="workspace-update-banner-dismiss"
              onClick={() => setUpdateReturn(dismissUpdateReturn(updateReturn.requestId))}
              aria-label="업데이트 상태 알림 닫기"
            >
              닫기
            </button>
          )}
        </div>
      )}
      {restartReturned && !(updateBanner && updateReturn) && (
        <div className="workspace-update-banner" data-tone="positive" role="status" aria-live="polite">
          <span className="workspace-update-banner-title">{translate("restart.returnedTitle")}</span>
          <span className="workspace-update-banner-detail">{translate("restart.returnedBody")}</span>
          <button
            type="button"
            className="workspace-update-banner-dismiss"
            onClick={() => setRestartReturned(false)}
            aria-label={translate("restart.returnedDismiss")}
          >
            {translate("i18n.close")}
          </button>
        </div>
      )}
    </>
  );
}
