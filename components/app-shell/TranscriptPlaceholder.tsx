"use client";

import type { Translate } from "./types";

/** The conversation area when no chat is open: opening a requested cwd, its error, or the getting-started hint. */
export function TranscriptPlaceholder({
  initialCwdStatus,
  requestedCwd,
  initialCwdError,
  showPlaceholder,
  activeCwd,
  translate,
}: {
  initialCwdStatus: "idle" | "validating" | "ready" | "error";
  requestedCwd: string | null;
  initialCwdError: string | null;
  showPlaceholder: boolean;
  activeCwd: string | null;
  translate: Translate;
}) {
  return initialCwdStatus === "validating" ? (
    <div
      role="status"
      style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 8, padding: 24, color: "var(--text-muted)", textAlign: "center" }}
    >
       <div style={{ fontSize: 14, color: "var(--text)" }}>{translate("workspace.opening")}</div>
      <div style={{ maxWidth: "min(720px, 100%)", overflowWrap: "anywhere", fontFamily: "var(--font-mono)", fontSize: 12 }}>
        {requestedCwd}
      </div>
    </div>
  ) : initialCwdStatus === "error" ? (
    <div
      role="alert"
      style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 8, padding: 24, color: "var(--text-muted)", textAlign: "center" }}
    >
       <div style={{ fontSize: 14, color: "var(--danger)" }}>{translate("workspace.unable")}</div>
      <div style={{ maxWidth: "min(720px, 100%)", overflowWrap: "anywhere", fontFamily: "var(--font-mono)", fontSize: 12 }}>
        {requestedCwd}
      </div>
      <div style={{ maxWidth: 720, fontSize: 12 }}>{initialCwdError}</div>
    </div>
  ) : showPlaceholder ? (
    activeCwd ? (
      <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-muted)", fontSize: 15 }}>
         {translate("workspace.selectSession")}
      </div>
    ) : (
      <div style={{ position: "absolute", top: 12, left: 12, display: "flex", alignItems: "flex-start", gap: 8, userSelect: "none", pointerEvents: "none" }}>
        <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.7, flexShrink: 0 }}>
          <line x1="20" y1="12" x2="4" y2="12" /><polyline points="10 6 4 12 10 18" />
        </svg>
        <div>
           <div style={{ fontSize: 18, fontWeight: 600, color: "var(--text)", marginBottom: 8 }}>{translate("workspace.getStarted")}</div>
          <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.8 }}>
             <span style={{ color: "var(--text-dim)", marginRight: 6 }}>1.</span>{translate("workspace.selectProject")}<br />
             <span style={{ color: "var(--text-dim)", marginRight: 6 }}>2.</span>{translate("workspace.addModels")}
          </div>
        </div>
      </div>
    )
  ) : null;
}
