"use client";

import { useI18n } from "@/hooks/useI18n";
import { useTranslatorText } from "../translator/i18n";
import type { NavigatorMode } from "@/lib/navigator-modes";

/** The place's title with its tools (show hidden projects, add a project), and the project search box. */
export function NavigatorModeBar({
  translatorOn,
  navigatorMode,
  showHiddenProjects,
  setShowHiddenProjects,
  hasHiddenProjects,
  onAddProject,
}: {
  translatorOn: boolean;
  navigatorMode: NavigatorMode;
  showHiddenProjects: boolean;
  setShowHiddenProjects: (update: (show: boolean) => boolean) => void;
  hasHiddenProjects: boolean;
  onAddProject: () => void;
}) {
  const { t } = useI18n();
  const { tt } = useTranslatorText();
  return (
      <div className="navigator-mode-bar">
        <h2 className="navigator-place-title">
          {translatorOn ? tt("translator.tab") : navigatorMode === "projects" ? t("sidebar.projects") : t("navigator.priority")}
        </h2>
        <span className="navigator-mode-spacer" />
        {!translatorOn && navigatorMode === "projects" && (
          <button
            type="button"
            onClick={() => setShowHiddenProjects((show) => !show)}
            disabled={!hasHiddenProjects}
            title={t("sidebar.projectShowHidden")}
            aria-label={t("sidebar.projectShowHidden")}
            aria-pressed={showHiddenProjects}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              width: 26,
              height: 26,
              padding: 0,
              border: "none",
              borderRadius: "var(--radius-control)",
              background: showHiddenProjects ? "var(--bg-selected)" : "transparent",
              color: showHiddenProjects ? "var(--accent)" : "var(--text-dim)",
              cursor: hasHiddenProjects ? "pointer" : "default",
              opacity: hasHiddenProjects ? 1 : 0.45,
              flexShrink: 0,
            }}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z" />
              <circle cx="12" cy="12" r="2.5" />
              {!showHiddenProjects && <path d="m4 4 16 16" />}
            </svg>
          </button>
        )}
        {!translatorOn && navigatorMode === "projects" && (
          <button
            className="navigator-add-project"
            type="button"
            onClick={onAddProject}
            title={t("sidebar.addProject")}
            aria-label={t("sidebar.addProject")}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              width: 28,
              height: 28,
              padding: 0,
              border: "none",
              borderRadius: "var(--radius-control)",
              background: "var(--bg-hover)",
              color: "var(--text-muted)",
              cursor: "pointer",
              transition: "background 0.12s, color 0.12s",
            }}
            onMouseEnter={(event) => {
              event.currentTarget.style.background = "var(--bg-hover)";
              event.currentTarget.style.color = "var(--text)";
            }}
            onMouseLeave={(event) => {
              event.currentTarget.style.background = "var(--bg-hover)";
              event.currentTarget.style.color = "var(--text-muted)";
            }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2h7.5A2.5 2.5 0 0 1 21 9.5v7A2.5 2.5 0 0 1 18.5 19h-13A2.5 2.5 0 0 1 3 16.5v-9Z" />
              <path d="M15.5 10.5v5M13 13h5" />
            </svg>
          </button>
        )}
      </div>
  );
}

export function ProjectSearch({ projectFilter, setProjectFilter }: { projectFilter: string; setProjectFilter: (value: string) => void }) {
  const { t } = useI18n();
  return (
        <label className="navigator-search" style={{ position: "relative", display: "block", margin: "0 8px 8px" }}>
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            aria-hidden="true"
            style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", color: "var(--text-dim)", pointerEvents: "none" }}
          >
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <input
            className="navigator-search-input"
            type="search"
            value={projectFilter}
            onChange={(event) => setProjectFilter(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                setProjectFilter("");
                event.currentTarget.blur();
              }
            }}
            placeholder={t("sidebar.searchProjectsAndSessions")}
            aria-label={t("sidebar.searchProjectsAndSessions")}
            style={{
              width: "100%",
              height: 34,
              padding: "0 10px 0 32px",
              border: 0,
              borderRadius: "var(--radius-control)",
              outline: "none",
              background: "var(--bg-hover)",
              color: "var(--text)",
              fontFamily: "var(--font-mono)",
              fontSize: 11,
            }}
          />
        </label>
  );
}
