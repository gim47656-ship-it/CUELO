"use client";

import { useI18n } from "@/hooks/useI18n";
import { missingSubdirectoryText, readWorktreeNotice, worktreeText } from "@/lib/session-worktree/client";
import { PiWebTitle } from "./brand";
import type { Worktrees } from "./worktrees";

/** The list's top: the brand, the new-session and refresh buttons, the issue form and the worktree notice. */
export function SidebarHeader({
  selectedCwd,
  handleNewSession,
  sessionRefreshDone,
  refreshSessions,
  showWorktreeSwitcher,
  currentWt,
  issueReference,
  setIssueReference,
  issueBusy,
  issueError,
  setIssueError,
  handleIssueSession,
}: {
  selectedCwd: string | null;
  handleNewSession: () => void;
  sessionRefreshDone: boolean;
  refreshSessions: () => void;
  showWorktreeSwitcher: boolean;
  currentWt: Worktrees["currentWt"];
  issueReference: string;
  setIssueReference: (value: string) => void;
  issueBusy: boolean;
  issueError: string | null;
  setIssueError: (error: string | null) => void;
  handleIssueSession: () => Promise<void>;
}) {
  const { t, locale } = useI18n();
  const issueText = worktreeText[locale.startsWith("ko") ? "ko" : locale.startsWith("zh") ? "zh" : "en"];
  const worktreeNotice = readWorktreeNotice(selectedCwd);
  return (
      <div
        className="session-navigator-header"
        style={{
          padding: "4px 10px",
          flexShrink: 0,
        }}
      >
        <div className="session-navigator-titlebar" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <PiWebTitle />
          {/* 12px: 모바일에서 두 아이콘 버튼의 확장된 터치 표적이 서로 겹치지 않는 간격. */}
          <div style={{ display: "flex", gap: 12 }}>
            {/* 옆 새로고침 버튼과 같은 계열의 아이콘 버튼. 의미는 title/aria-label이
                그대로 들고 있고, 기능·위치·비활성 조건은 바뀌지 않는다. */}
            <button
              className="navigator-icon-action"
              onClick={() => handleNewSession()}
              disabled={!selectedCwd}
              style={{
                display: "flex", alignItems: "center", justifyContent: "center",
                background: "var(--bg-hover)",
                border: 0,
                color: selectedCwd ? "var(--text-muted)" : "var(--text-dim)",
                cursor: selectedCwd ? "pointer" : "not-allowed",
                width: 32, height: 32,
                padding: 0,
                borderRadius: "var(--radius-control)",
                fontSize: 12,
                flexShrink: 0,
                transition: "background 0.12s, color 0.12s",
              }}
              title={selectedCwd ? t("sidebar.newSessionTitle", { path: selectedCwd }) : t("sidebar.selectProject")}
              aria-label={selectedCwd ? t("sidebar.newSessionTitle", { path: selectedCwd }) : t("sidebar.selectProject")}
              onMouseEnter={(event) => {
                if (!selectedCwd) return;
                event.currentTarget.style.background = "var(--bg-selected)";
                event.currentTarget.style.color = "var(--accent)";
              }}
              onMouseLeave={(event) => {
                event.currentTarget.style.background = "var(--bg-hover)";
                event.currentTarget.style.color = selectedCwd ? "var(--text-muted)" : "var(--text-dim)";
              }}
            >
              <svg width="14" height="14" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
                <line x1="6" y1="1" x2="6" y2="11" />
                <line x1="1" y1="6" x2="11" y2="6" />
              </svg>
            </button>
            <button
              className={`navigator-icon-action${sessionRefreshDone ? " is-success" : ""}`}
              onClick={refreshSessions}
              style={{
                display: "flex", alignItems: "center", justifyContent: "center",
                background: sessionRefreshDone ? "var(--success-soft)" : "var(--bg-hover)",
                border: 0,
                color: sessionRefreshDone ? "var(--success)" : "var(--text-muted)",
                cursor: "pointer",
                width: 32, height: 32,
                borderRadius: "var(--radius-control)",
                padding: 0,
                flexShrink: 0,
                transition: "background 0.3s, color 0.3s",
              }}
              onMouseEnter={(event) => {
                if (sessionRefreshDone) return;
                event.currentTarget.style.background = "var(--bg-selected)";
                event.currentTarget.style.color = "var(--accent)";
              }}
              onMouseLeave={(event) => {
                if (sessionRefreshDone) return;
                event.currentTarget.style.background = "var(--bg-hover)";
                event.currentTarget.style.color = "var(--text-muted)";
              }}
              title={t("sidebar.refresh")}
            >
              {sessionRefreshDone ? (
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="var(--success)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              ) : (
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                  <path d="M3 3v5h5" />
                </svg>
              )}
            </button>
          </div>
        </div>
        {showWorktreeSwitcher && (
          <form onSubmit={(event) => { event.preventDefault(); void handleIssueSession(); }} style={{ marginTop: 8 }}>
            <label htmlFor="session-issue" style={{ display: "block", fontSize: 12, color: "var(--text-muted)" }}>{issueText.issueLabel}</label>
            <div style={{ display: "flex", gap: 4, marginTop: 4 }}>
              <input id="session-issue" value={issueReference} disabled={issueBusy}
                onChange={(event) => { setIssueReference(event.target.value); setIssueError(null); }}
                placeholder={issueText.issuePlaceholder} aria-describedby={issueError ? "session-issue-error" : undefined}
                aria-invalid={Boolean(issueError)}
                style={{ minWidth: 0, flex: 1, padding: "6px 8px", fontSize: 12, background: "var(--bg)", color: "var(--text)", border: 0, borderRadius: "var(--radius-control)" }} />
              <button type="submit" disabled={issueBusy || !issueReference.trim()} title={issueText.issueStart} aria-label={issueText.issueStart}
                style={{ minWidth: 32, padding: "4px 8px", border: 0, borderRadius: "var(--radius-control)", background: "var(--bg-hover)", color: "var(--text)", cursor: issueBusy ? "wait" : "pointer" }}>
                {issueBusy ? "…" : "↵"}
              </button>
            </div>
            {issueBusy && <div role="status" style={{ fontSize: 12 }}>{issueText.issueBusy}</div>}
            {issueError && <div id="session-issue-error" role="alert" style={{ fontSize: 12, color: "var(--danger)", overflowWrap: "anywhere" }}>{issueError}</div>}
          </form>
        )}
        {(worktreeNotice || (currentWt && !currentWt.isMain)) && (
          <div role="status" title={selectedCwd ?? undefined} style={{ marginTop: 4, fontSize: 12, color: "var(--text-muted)", overflowWrap: "anywhere" }}>
            {worktreeNotice?.branch ?? currentWt?.branch}
            {worktreeNotice?.fallback && <div>{issueText.fallbackBase.replace("{branch}", worktreeNotice.base)}</div>}
            {worktreeNotice?.missingSubdirectory && <div>{missingSubdirectoryText[locale.startsWith("ko") ? "ko" : locale.startsWith("zh") ? "zh" : "en"].replace("{path}", worktreeNotice.missingSubdirectory)}</div>}
          </div>
        )}

      </div>
  );
}
