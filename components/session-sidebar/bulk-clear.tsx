"use client";

import { useEffect, useRef, type CSSProperties, useLayoutEffect } from "react";
import { useI18n } from "@/hooks/useI18n";

// Bulk session deletion: the scope being cleared and its confirmation dialog.

const BULK_CLEAR_FOCUSABLES = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** 무엇을 지우는지가 곧 사용자 확인 문구이므로 범위를 값으로 들고 다닌다. */
export type BulkClearScope =
  | { kind: "project"; project: string; label: string }
  | { kind: "priority" };

export function bulkClearButtonStyle(disabled: boolean, isMobile: boolean): CSSProperties {
  return {
    minHeight: isMobile ? 44 : 30,
    padding: "3px 10px",
    border: 0,
    borderRadius: "var(--radius-control)",
    background: "var(--bg-hover)",
    color: disabled ? "var(--text-dim)" : "var(--text-muted)",
    cursor: disabled ? "default" : "pointer",
    fontSize: "var(--seed-font-size-t2-static)",
    lineHeight: 1.3,
    textAlign: "left",
    whiteSpace: "normal",
    overflowWrap: "anywhere",
  };
}

/** 되돌릴 수 없는 삭제이므로 범위와 건수를 문장으로 확인받는다. */
export function BulkClearDialog({
  scope,
  eligible,
  runningExcluded,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  scope: BulkClearScope;
  eligible: number;
  runningExcluded: number;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  const confirmDisabled = busy || eligible === 0;
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const busyRef = useRef(busy);
  useLayoutEffect(() => { busyRef.current = busy; });
  const onCancelRef = useRef(onCancel);
  useLayoutEffect(() => { onCancelRef.current = onCancel; });

  // aria-modal 선언만으로는 초점이 옮겨지지 않는다. 파괴적 확인이므로 안전한
  // 쪽인 취소 버튼에서 시작하고, 배경은 키보드로 조작되지 않게 Tab을 가둔다.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    // 트리거가 드롭다운과 함께 사라진 뒤 열리는 경우가 많아, 이 시점의
    // activeElement는 body인 것이 보통이다. body/html은 "돌아갈 곳"이 아니므로
    // 보관하지 않고 아래의 사이드바 루트 fallback이 쓰이게 둔다.
    const active = document.activeElement;
    const opener = active instanceof HTMLElement
      && active !== document.body
      && active !== document.documentElement
      && !dialog.contains(active)
      ? active
      : null;
    (cancelRef.current ?? dialog).focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        // 삭제가 진행 중일 때는 되돌릴 수 없으므로 Escape로 닫지 않는다.
        if (busyRef.current) return;
        event.preventDefault();
        onCancelRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const items = Array.from(dialog.querySelectorAll<HTMLElement>(BULK_CLEAR_FOCUSABLES))
        .filter((element) => element.getClientRects().length > 0);
      const active = document.activeElement as HTMLElement | null;
      if (items.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && (active === first || !dialog.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };
    dialog.addEventListener("keydown", onKeyDown);
    return () => {
      dialog.removeEventListener("keydown", onKeyDown);
      // 드롭다운 안의 트리거는 닫히면서 사라질 수 있다. 살아 있는 요소에만
      // 초점을 돌려주고, 사라졌으면 사이드바 루트로 되돌린다.
      const restore = opener?.isConnected
        ? opener
        : dialog.closest<HTMLElement>(".session-navigator");
      restore?.focus();
    };
  }, []);

  return (
    <div
      role="presentation"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1100,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
        background: "var(--scrim)",
      }}
      onClick={(event) => {
        if (!busy && event.target === event.currentTarget) onCancel();
      }}
    >
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="bulk-clear-title"
        aria-describedby="bulk-clear-body"
        tabIndex={-1}
        style={{
          width: 420,
          maxWidth: "100%",
          border: 0,
          borderRadius: "var(--radius-surface)",
          background: "var(--bg-raised)",
          boxShadow: "var(--shadow-float)",
          overflow: "hidden",
        }}
      >
        <div style={{ padding: "18px 18px 14px" }}>
          <div id="bulk-clear-title" style={{ color: "var(--text)", fontSize: "var(--seed-font-size-t4-static)", fontWeight: 600 }}>
            {t("sidebar.clearSessionsTitle")}
          </div>
          <div id="bulk-clear-body" style={{ marginTop: 8, color: "var(--text-muted)", fontSize: "var(--seed-font-size-t3-static)", lineHeight: 1.6, overflowWrap: "anywhere" }}>
            {scope.kind === "project"
              ? t("sidebar.clearSessionsProjectBody", { project: scope.label, count: eligible })
              : t("sidebar.clearSessionsPriorityBody", { count: eligible })}
            {runningExcluded > 0 && (
              <div style={{ marginTop: 6 }}>{t("sidebar.clearSessionsRunningExcluded", { count: runningExcluded })}</div>
            )}
            {eligible === 0 && (
              <div style={{ marginTop: 6 }}>{t("sidebar.clearSessionsNone")}</div>
            )}
          </div>
          {error && (
            <div role="alert" style={{ marginTop: 10, color: "var(--danger)", fontSize: "var(--seed-font-size-t3-static)", lineHeight: 1.5, overflowWrap: "anywhere" }}>
              {error}
            </div>
          )}
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 8, padding: "12px 18px" }}>
          <button
            ref={cancelRef}
            type="button"
            onClick={onCancel}
            disabled={busy}
            style={{
              minHeight: 36,
              padding: "0 12px",
              border: 0,
              borderRadius: "var(--radius-control)",
              background: "var(--bg-hover)",
              color: "var(--text-muted)",
              cursor: busy ? "default" : "pointer",
              fontSize: "var(--seed-font-size-t3-static)",
            }}
          >
            {t("sidebar.clearSessionsCancel")}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={confirmDisabled}
            aria-busy={busy}
            style={{
              minHeight: 36,
              padding: "0 14px",
              border: 0,
              borderRadius: "var(--radius-control)",
              background: confirmDisabled ? "var(--bg-hover)" : "var(--danger-soft)",
              color: confirmDisabled ? "var(--text-dim)" : "var(--danger)",
              cursor: confirmDisabled ? "default" : "pointer",
              fontSize: "var(--seed-font-size-t3-static)",
              fontWeight: 600,
            }}
          >
            {busy ? t("sidebar.clearSessionsBusy") : t("sidebar.clearSessionsConfirm")}
          </button>
        </div>
      </div>
    </div>
  );
}
