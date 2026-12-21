"use client";

import { useEffect, useState, useCallback } from "react";
import type { SessionInfo } from "@/lib/types";
import { skillExpansionToCommand } from "@/lib/slash-display";
import { useI18n } from "@/hooks/useI18n";
import { setSessionArchived } from "./session-actions";

// The collapsible 보관함 section: archived sessions and their restore action.

export function ArchivedSessionsSection({
  refreshKey,
  selectedSessionId,
  onSelectSession,
  onRestored,
}: {
  refreshKey: number;
  selectedSessionId: string | null;
  onSelectSession: (s: SessionInfo) => void;
  onRestored: (id: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [restoreError, setRestoreError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/api/sessions?archived=1", { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json() as { sessions: SessionInfo[] };
        if (!cancelled) setSessions(data.sessions);
      } catch {
        // Archived section is best-effort; a failed fetch just leaves it stale.
      }
    })();
    return () => { cancelled = true; };
  }, [refreshKey]);

  const restore = useCallback(async (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    const result = await setSessionArchived(id, false);
    if (!result.ok) {
      setRestoreError(result.error);
      return;
    }
    setRestoreError(null);
    onRestored(id);
  }, [onRestored]);

  if (sessions.length === 0 && !open) return null;

  return (
    <section style={{ marginTop: 8 }}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        style={{
          display: "flex", alignItems: "center", gap: 6,
          width: "100%", padding: "7px 12px",
          background: "transparent", border: "none",
          color: "var(--text-muted)", cursor: "pointer",
          fontSize: 12, fontWeight: 600, textAlign: "left",
        }}
      >
        <svg
          width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor"
          strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
          style={{ transform: open ? "rotate(0deg)" : "rotate(-90deg)", transition: "transform 0.1s" }}
        >
          <polyline points="2 3.5 5 6.5 8 3.5" />
        </svg>
        {t("sidebar.archived")} ({sessions.length})
      </button>
      {open && (
        <div style={{ paddingLeft: 12 }}>
          {sessions.length === 0 && (
            <div style={{ padding: "4px 12px 8px 20px", color: "var(--text-dim)", fontSize: 11 }}>
              {t("sidebar.noArchivedSessions")}
            </div>
          )}
          {restoreError !== null && (
            <div role="alert" style={{ padding: "4px 12px 8px 20px", color: "var(--danger)", fontSize: 11 }}>
              {t("sidebar.actionFailed", { error: restoreError })}
            </div>
          )}
          {sessions.map((s) => {
            const firstMessage = skillExpansionToCommand(s.firstMessage) ?? s.firstMessage;
            const title = s.name || firstMessage.slice(0, 50) || s.id.slice(0, 12);
            return (
              <div
                key={s.id}
                onClick={() => onSelectSession(s)}
                style={{
                  height: 40, display: "flex", alignItems: "center",
                  paddingLeft: 20, paddingRight: 4, gap: 4,
                  cursor: "pointer", overflow: "hidden",
                  background: s.id === selectedSessionId ? "var(--bg-selected)" : "transparent",
                }}
              >
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); onSelectSession(s); }}
                  aria-current={s.id === selectedSessionId ? "page" : undefined}
                  title={title}
                  style={{
                    flex: 1, minWidth: 0, padding: 0, border: 0, background: "transparent",
                    fontFamily: "inherit", fontSize: 12, color: "var(--text)", textAlign: "left", cursor: "pointer",
                    overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
                  }}
                >
                  {title}
                </button>
                <button
                  onClick={(e) => restore(e, s.id)}
                  title={t("sidebar.restore")}
                  style={{
                    display: "flex", alignItems: "center", justifyContent: "center",
                    height: 24, padding: "0 8px", flexShrink: 0,
                    background: "var(--bg-hover)", border: 0,
                    borderRadius: "var(--radius-control)", color: "var(--text-muted)",
                    cursor: "pointer", fontSize: 11, fontWeight: 500,
                  }}
                >
                  {t("sidebar.restore")}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
