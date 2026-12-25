"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { copyText } from "@/lib/clipboard";
import type { CueloUpdateApplyState, CueloUpdateJob, CueloUpdateResponse } from "@/lib/api-types";
import { computePopupPlacement, preferredPopupHeight } from "@/lib/popup-placement";
import { MarkdownBody } from "./MarkdownBody";
import { CueloMark } from "./workspace/WorkbenchIcon";

/** 소스 체크아웃에서 수동으로 갱신할 때 안내하는 명령. */
const SOURCE_UPDATE_COMMAND = "git pull --ff-only && node install.mjs setup";

const TERMINAL_PHASE: Record<string, true> = {
  done: true,
  "handed-off": true,
  "restart-required": true,
  failed: true,
};
/** Stages shown while the app updates itself, and how far each reported phase has got. Phases without a known position show no stages. */
const STAGES = ["fetch", "install", "build", "restart"] as const;
const STAGE_OF_PHASE: Partial<Record<CueloUpdateJob["phase"], number>> = {
  starting: -1,
  fetching: 0,
  installing: 1,
  building: 2,
  restarting: 3,
  "restart-required": 3,
  done: 4,
};
/** 서버가 내려간 동안에도 진행 상황을 놓치지 않도록 계속 묻는다. 실패하면 간격을 늘린다. */
const APPLY_POLL_MS = 2000;
const APPLY_POLL_IDLE_MS = 5000;
/**
 * 열어 둔 화면도 새 릴리스를 알아차리도록 보이는 동안 다시 묻는 간격. 서버가 GitHub 릴리스 정보를
 * 한 시간 캐시하므로(lib/omp-updates.ts `RELEASE_CACHE_SECONDS`) 더 자주 물어도 새 정보가 없다.
 */
const STATUS_REFRESH_MS = 60 * 60 * 1000;
/** 탭으로 돌아올 때 visibilitychange·focus·online이 겹쳐 와도 한 번만 묻는다. */
const STATUS_RETURN_GAP_MS = 10_000;


function displayVersion(version: string): string {
  return version === "unknown" ? version : `v${version}`;
}

export function OmpUpdateIndicator() {
  const { locale, t } = useI18n();
  const isMobile = useIsMobile();
  const [status, setStatus] = useState<CueloUpdateResponse | null>(null);
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [copiedCommand, setCopiedCommand] = useState<string | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [panelPosition, setPanelPosition] = useState<{ left: number; width: number; maxHeight: number; top?: number; bottom?: number } | null>(null);
  const [applyState, setApplyState] = useState<CueloUpdateApplyState | null>(null);
  const [starting, setStarting] = useState(false);
  /** 이 탭에서 시작한 업데이트. 서버가 바뀌면 새 버전이 응답할 때 새로 고친다. */
  const [applyingFrom, setApplyingFrom] = useState<string | null>(null);
  const [pollFailing, setPollFailing] = useState(false);

  const updatePanelPosition = useCallback(() => {
    const rect = rootRef.current?.getBoundingClientRect();
    if (!rect) return;
    const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
    const { side, maxHeight } = computePopupPlacement(
      rect.top,
      rect.bottom,
      viewportHeight,
      preferredPopupHeight(viewportHeight, 0.72, 620),
      { margin: 12, minHeight: 0 },
    );
    const width = Math.min(430, window.innerWidth - 24);
    const maxLeft = Math.max(12, window.innerWidth - width - 12);
    setPanelPosition({
      left: Math.min(rect.right + 8, maxLeft),
      width,
      maxHeight,
      ...(side === "above"
        ? { bottom: viewportHeight - rect.top + 8 }
        : { top: rect.bottom + 8 }),
    });
  }, []);

  useEffect(() => {
    if (!open) {
      setPanelPosition(null);
      return;
    }
    updatePanelPosition();
    window.addEventListener("resize", updatePanelPosition);
    window.addEventListener("scroll", updatePanelPosition, true);
    window.visualViewport?.addEventListener("resize", updatePanelPosition);
    window.visualViewport?.addEventListener("scroll", updatePanelPosition);
    return () => {
      window.removeEventListener("resize", updatePanelPosition);
      window.removeEventListener("scroll", updatePanelPosition, true);
      window.visualViewport?.removeEventListener("resize", updatePanelPosition);
      window.visualViewport?.removeEventListener("scroll", updatePanelPosition);
    };
  }, [open, updatePanelPosition]);


  // 처음 열 때만 물으면 그 뒤에 나온 릴리스는 새로 고침 전까지 보이지 않는다. 탭·창·네트워크로
  // 돌아올 때와 보이는 동안 한 시간마다 다시 묻고, 다시 묻다 실패하면 마지막으로 받은 상태를 둔다.
  useEffect(() => {
    let stopped = false;
    let controller: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastCheckAt = 0;
    const stopTimer = () => {
      clearTimeout(timer);
      timer = undefined;
    };
    const schedule = () => {
      stopTimer();
      if (stopped || document.visibilityState !== "visible") return;
      timer = setTimeout(() => void check(), STATUS_REFRESH_MS);
    };
    const check = async () => {
      if (stopped || controller) return;
      const current = new AbortController();
      controller = current;
      lastCheckAt = Date.now();
      try {
        const response = await fetch("/api/updates", { cache: "no-store", signal: current.signal });
        if (!response.ok) return;
        const next = await response.json() as CueloUpdateResponse;
        if (!stopped) setStatus(next);
      } catch {
        // 잠깐 끊겨도 마지막으로 받은 상태를 그대로 둔다.
      } finally {
        if (controller === current) controller = null;
        schedule();
      }
    };
    const onReturn = () => {
      if (document.visibilityState !== "visible") {
        stopTimer();
        return;
      }
      if (controller) return;
      if (Date.now() - lastCheckAt >= STATUS_RETURN_GAP_MS) void check();
      else if (timer === undefined) schedule();
    };

    void check();
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    window.addEventListener("online", onReturn);
    return () => {
      stopped = true;
      stopTimer();
      controller?.abort();
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
      window.removeEventListener("online", onReturn);
    };
  }, []);

  const readApplyState = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch("/api/updates/apply", { cache: "no-store", signal });
      if (!response.ok) return null;
      return await response.json() as CueloUpdateApplyState;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void readApplyState(controller.signal).then((next) => {
      if (!next || controller.signal.aborted) return;
      setApplyState(next);
      // 다른 탭에서 시작한 업데이트도 이어서 지켜본다.
      if (next.running && next.job) setApplyingFrom(next.job.currentVersion);
    });
    return () => controller.abort();
  }, [readApplyState]);

  /** 확인 문구에 넣을 실행 중 세션 수. 못 읽으면 수 없이 묻는다. */
  const askToApply = useCallback(async (version: string) => {
    setMessage(null);
    let runningSessions = 0;
    try {
      const response = await fetch("/api/agent/running", { cache: "no-store" });
      if (response.ok) {
        const data = await response.json() as { runningSessionIds?: string[] };
        runningSessions = data.runningSessionIds?.length ?? 0;
      }
    } catch {
      runningSessions = 0;
    }
    const text = runningSessions > 0
      ? t("updates.applyConfirmBusy", { version: displayVersion(version), count: runningSessions })
      : t("updates.applyConfirm", { version: displayVersion(version) });
    if (!window.confirm(text)) return;
    setStarting(true);
    try {
      const response = await fetch("/api/updates/apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const next = await response.json() as CueloUpdateApplyState & { error?: string; state?: string };
      if (!response.ok) {
        setMessage(next.error ?? t("updates.applyStartFailed", { reason: String(response.status) }));
        return;
      }
      setApplyState(next);
      if (next.job) setApplyingFrom(next.job.currentVersion);
    } catch (error) {
      setMessage(t("updates.applyStartFailed", { reason: error instanceof Error ? error.message : String(error) }));
    } finally {
      setStarting(false);
    }
  }, [t]);

  // 시작한 업데이트가 끝날 때까지 계속 묻는다. 서버가 내려가면(재시작) 응답이 끊기는데, 그때도
  // 멈추지 않고 이어서 물어 새 버전이 응답하면(=보고 있던 버전과 다른 버전) 화면을 새로 고친다.
  useEffect(() => {
    if (!applyingFrom) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      const next = await readApplyState();
      if (stopped) return;
      setPollFailing(next === null);
      if (next) {
        setApplyState(next);
        if (next.runningVersion !== applyingFrom && next.runningVersion !== "unknown") {
          window.location.reload();
          return;
        }
        // `running` stays true for a WSL hand-off while its own service update works, so the phase
        // alone is not the end: keep asking until the server has nothing more to report.
        if (next.job && TERMINAL_PHASE[next.job.phase] && !next.running) {
          setApplyingFrom(null);
          return;
        }
      }
      timer = setTimeout(() => void poll(), next ? APPLY_POLL_MS : APPLY_POLL_IDLE_MS);
    };
    timer = setTimeout(() => void poll(), APPLY_POLL_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [applyingFrom, readApplyState]);

  useEffect(() => () => {
    clearTimeout(copiedTimerRef.current ?? undefined);
    copiedTimerRef.current = null;
  }, []);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node) && !panelRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (!status?.updateAvailable || !status.latestRelease) return null;

  const release = status.latestRelease;
  const releaseDate = release.publishedAt
    ? new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(new Date(release.publishedAt))
    : null;
  const changelog = release.body.trim() || release.name;
  const job: CueloUpdateJob | null = applyState?.job ?? null;
  const stage = job ? STAGE_OF_PHASE[job.phase] : undefined;
  const busy = starting || Boolean(applyingFrom) || Boolean(applyState?.running);
  const copyCommand = async (command: string) => {
    try {
      await copyText(command);
      clearTimeout(copiedTimerRef.current ?? undefined);
      setCopiedCommand(command);
      copiedTimerRef.current = setTimeout(() => setCopiedCommand(null), 1600);
    } catch {
      setMessage(t("updates.copyFailed"));
    }
  };

  return (
    <div ref={rootRef} data-dismissible-layer={open ? "" : undefined} style={{ position: "relative", width: "100%" }}>
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => {
          setOpen((value) => !value);
          setMessage(null);
        }}
        title={t("updates.availableTitle", { version: displayVersion(release.version) })}
        style={{
          width: "100%",
          minHeight: isMobile ? 44 : 34,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          gap: 8,
          padding: "7px 10px",
          borderRadius: "var(--radius-surface)",
          background: "var(--bg-hover)",
          color: "var(--text-muted)",
          cursor: "pointer",
          fontSize: 12,
          transition: "background 0.12s",
        }}
        onMouseEnter={(event) => {
          event.currentTarget.style.background = "var(--bg-selected)";
        }}
        onMouseLeave={(event) => {
          event.currentTarget.style.background = "var(--bg-hover)";
        }}
      >
        <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: "50%", background: "var(--brand-lamp)" }} />
        <span>{t("updates.available")}</span>
        <span style={{ color: "var(--text)", fontVariantNumeric: "tabular-nums" }}>{displayVersion(release.version)}</span>
      </button>

      {open && panelPosition && createPortal(
        <div
          ref={panelRef}
          data-dismissible-layer=""
          role="dialog"
          aria-label={t("updates.dialogTitle")}
          style={{
            position: "fixed",
            left: panelPosition.left,
            top: panelPosition.top,
            bottom: panelPosition.bottom,
            zIndex: 700,
            width: panelPosition.width,
            maxHeight: panelPosition.maxHeight,
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
            borderRadius: "var(--radius-surface)",
            background: "var(--bg)",
            boxShadow: "var(--shadow-float)",
          }}
        >
          <div style={{ padding: "16px 16px 12px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 11 }}>
              <CueloMark size={26} />
              <div style={{ minWidth: 0 }}>
                <div style={{ color: "var(--text)", fontSize: 15, fontWeight: 650 }}>{t("updates.dialogTitle")}</div>
                <div style={{ marginTop: 2, color: "var(--text-muted)", fontSize: 12, fontVariantNumeric: "tabular-nums" }}>
                  {displayVersion(status.currentAppVersion)} → <span style={{ color: "var(--text)", fontWeight: 600 }}>{displayVersion(release.version)}</span>
                </div>
              </div>
              {releaseDate && <span style={{ marginInlineStart: "auto", color: "var(--text-dim)", fontSize: 11, whiteSpace: "nowrap" }}>{releaseDate}</span>}
            </div>
          </div>

          <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "11px 14px 14px" }}>
            <div style={{ marginBottom: 7, color: "var(--text-dim)", fontSize: 10 }}>{t("updates.changelog")}</div>
            <div className="update-changelog" style={{ color: "var(--text-muted)", fontSize: 11, lineHeight: 1.5 }}>
              <MarkdownBody>{changelog}</MarkdownBody>
            </div>

          </div>

          <div style={{ flexShrink: 0, padding: "10px 14px 12px", background: "var(--bg-panel)" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 9, marginBottom: 10 }}>
              <a
                href={release.htmlUrl}
                target="_blank"
                rel="noreferrer"
                style={{ color: "var(--accent)", fontSize: 11, textDecoration: "underline", textUnderlineOffset: 3 }}
              >
                {t("updates.viewRelease")}
              </a>
            </div>

            {applyState?.supported && (
              <div style={{ marginBottom: 11 }}>
                <button
                  type="button"
                  onClick={() => void askToApply(release.version)}
                  disabled={busy}
                  style={{
                    width: "100%",
                    minHeight: isMobile ? 44 : 32,
                    padding: "6px 12px",
                    borderRadius: "var(--radius-control)",
                    background: "var(--accent)",
                    color: "var(--accent-text)",
                    fontSize: 12,
                    fontWeight: 600,
                    cursor: busy ? "not-allowed" : "pointer",
                    opacity: busy ? 0.65 : 1,
                  }}
                >
                  {busy ? t("updates.applyBusy") : t("updates.apply")}
                </button>
                {job && (
                  <div style={{ marginTop: 8, fontSize: 11, lineHeight: 1.45 }}>
                    {stage !== undefined && (
                      <ol className="update-stages" aria-label={t("updates.stages")}>
                        {STAGES.map((name, index) => {
                          const state = index < stage ? "done" : index === stage && job.phase !== "restart-required" ? "current" : "pending";
                          return <li key={name} className="update-stage" data-state={state} aria-current={state === "current" ? "step" : undefined}>{t(`updates.stage.${name}`)}</li>;
                        })}
                      </ol>
                    )}
                    <div role="status" aria-live="polite" style={{ color: job.phase === "failed" ? "var(--danger)" : "var(--text)" }}>
                      {/* The phase is a fixed key set; an unknown value still falls back to the raw name. */}
                      {t(`updates.phase.${job.phase}`)}
                      {job.targetRef ? ` · ${job.targetRef}` : ""}
                    </div>
                    {job.phase === "failed" && job.error && (
                      <div style={{ marginTop: 4, color: "var(--danger)", overflowWrap: "anywhere" }}>{job.error}</div>
                    )}
                    {job.phase === "handed-off" && (
                      <div style={{ marginTop: 4, color: "var(--text-muted)" }}>{t("updates.handedOff")}</div>
                    )}
                    {applyingFrom && (
                      <div style={{ marginTop: 4, color: pollFailing ? "var(--text)" : "var(--text-muted)" }}>
                        {t("updates.waitingForRestart")}
                      </div>
                    )}
                    <div style={{ marginTop: 4, color: "var(--text-dim)", overflowWrap: "anywhere", fontFamily: "var(--font-mono)" }}>
                      {t("updates.logPath", { path: job.logPath })}
                    </div>
                  </div>
                )}
              </div>
            )}
            {applyState && !applyState.supported && applyState.reason && (
              <div style={{ marginBottom: 10, color: "var(--text-muted)", fontSize: 11, lineHeight: 1.45 }}>
                <div>{t("updates.unsupported")}</div>
                <div style={{ marginTop: 4, color: "var(--text-dim)", fontFamily: "var(--font-mono)", overflowWrap: "anywhere" }}>
                  {t("updates.unsupportedReason", { reason: applyState.reason })}
                </div>
              </div>
            )}

            <div style={{ color: "var(--text-muted)", fontSize: 11, lineHeight: 1.45 }}>
              <div style={{ marginBottom: 7, color: "var(--text-dim)" }}>{t("updates.manual")}</div>
              <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0, marginTop: 6, padding: "6px 7px", borderRadius: "var(--radius-surface)", background: "var(--bg)", fontFamily: "var(--font-mono)" }}>
                <code style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere", color: "var(--text)" }}>{SOURCE_UPDATE_COMMAND}</code>
                <button
                  type="button"
                  onClick={() => void copyCommand(SOURCE_UPDATE_COMMAND)}
                  title={copiedCommand === SOURCE_UPDATE_COMMAND ? t("updates.commandCopied") : t("updates.copyCommand")}
                  aria-label={copiedCommand === SOURCE_UPDATE_COMMAND ? t("updates.commandCopied") : t("updates.copyCommand")}
                  style={{ flex: "0 0 auto", width: isMobile ? 44 : 24, height: isMobile ? 44 : 24, padding: 0, borderRadius: "var(--radius-control)", background: "var(--bg-hover)", color: copiedCommand === SOURCE_UPDATE_COMMAND ? "var(--accent)" : "var(--text-dim)", cursor: "pointer" }}
                >
                  {copiedCommand === SOURCE_UPDATE_COMMAND ? (
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <polyline points="20 6 9 17 4 12" />
                    </svg>
                  ) : (
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                    </svg>
                  )}
                </button>
              </div>
            </div>
            {message && (
              <div role="alert" style={{ marginTop: 9, color: "var(--danger)", fontSize: 11, lineHeight: 1.45 }}>
                {message}
              </div>
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
