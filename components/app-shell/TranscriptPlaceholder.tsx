"use client";

import type { Translate } from "./types";
import { StudioArt } from "../StudioArt";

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
      className="workspace-start workspace-start-status"
    >
       <div style={{ fontSize: 14, color: "var(--text)" }}>{translate("workspace.opening")}</div>
      <div style={{ maxWidth: "min(720px, 100%)", overflowWrap: "anywhere", fontFamily: "var(--font-mono)", fontSize: 12 }}>
        {requestedCwd}
      </div>
    </div>
  ) : initialCwdStatus === "error" ? (
    <div
      role="alert"
      className="workspace-start workspace-start-status"
    >
       <div style={{ fontSize: 14, color: "var(--danger)" }}>{translate("workspace.unable")}</div>
      <div style={{ maxWidth: "min(720px, 100%)", overflowWrap: "anywhere", fontFamily: "var(--font-mono)", fontSize: 12 }}>
        {requestedCwd}
      </div>
      <div style={{ maxWidth: 720, fontSize: 12 }}>{initialCwdError}</div>
    </div>
  ) : showPlaceholder ? (
    <div className="workspace-start">
      <div className="workspace-start-guide">
        <StudioArt />
        {activeCwd ? (
          <p>{translate("workspace.selectSession")}</p>
        ) : (
          <>
            <h2>{translate("workspace.getStarted")}</h2>
            <ol>
              <li>{translate("workspace.selectProject")}</li>
              <li>{translate("workspace.addModels")}</li>
            </ol>
          </>
        )}
      </div>
    </div>
  ) : null;
}
