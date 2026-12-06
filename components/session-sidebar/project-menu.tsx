"use client";

import { normalizeProjectKey } from "@/lib/project-ordering";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { AnimatedDropdown, PathLabel, displayCwd } from "./display";
import type { ProjectGroupEntry, ProjectTreeView } from "./project-tree";

// The ⋯ menu of one project row: new session (phone), worktree switcher, alias, order,
// hide and bulk clear.
export function ProjectActionsMenu({
  group,
  isSelectedProject,
  moveUpDisabled,
  moveDownDisabled,
  tree,
}: {
  group: ProjectGroupEntry;
  isSelectedProject: boolean;
  moveUpDisabled: boolean;
  moveDownDisabled: boolean;
  tree: ProjectTreeView;
}) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const { project, key: projectKey, name, hidden } = group;
  const {
    selectedCwd, setSelectedCwd, homeDir, hoveredProject, setHoveredProject, projectMenuOpen, setProjectMenuOpen,
    handleNewSession, showWorktreeSwitcher, worktrees, projectMutationBusy, startProjectAliasEdit, projectRegistryByKey,
    projectFilterActive, handleMoveProject, handleProjectHidden, sessionsByProject, countClearableSessions,
    bulkClearBusy, resetProjectMenu, setBulkClearError, setBulkClearScope,
  } = tree;
  const {
    worktreeState, currentWt, handleCreateWorktree, handleRemoveWorktree, wtFilter, setWtFilter, wtDropdownOpen,
    setWtDropdownOpen, wtNewOpen, setWtNewOpen, wtNewBranch, setWtNewBranch, wtError, setWtError, wtBusy,
    wtConfirmRemove, setWtConfirmRemove, wtNewInputRef,
  } = worktrees;
  const showWtFilter = (worktreeState?.worktrees.length ?? 0) >= 8;
  const visibleWorktrees = showWtFilter && wtFilter.trim()
    ? (worktreeState?.worktrees ?? []).filter((worktree) =>
        (worktree.branch ?? displayCwd(worktree.path, homeDir)).toLowerCase().includes(wtFilter.trim().toLowerCase()))
    : (worktreeState?.worktrees ?? []);

  return (
    <div style={{ position: "static", flexShrink: 0 }}>
      <button
        type="button"
        onClick={() => {
          const nextOpen = projectMenuOpen === project ? null : project;
          setProjectMenuOpen(nextOpen);
          setWtDropdownOpen(false);
          setWtNewOpen(false);
          setWtError(null);
          if (!isSelectedProject) setSelectedCwd(project);
        }}
        title={t("sidebar.projectActions")}
        aria-label={t("sidebar.projectActions")}
        aria-expanded={projectMenuOpen === project}
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          width: 26,
          height: 26,
          marginRight: 3,
          padding: 0,
          border: "none",
          borderRadius: "var(--radius-control)",
          background: projectMenuOpen === project ? "var(--bg-selected)" : "transparent",
          color: isSelectedProject && currentWt && !currentWt.isMain ? "var(--accent)" : "var(--text-dim)",
          cursor: "pointer",
          // 터치 기기에는 hover가 없으므로 프로젝트 동작 메뉴는 항상 노출한다.
          opacity: isMobile || hoveredProject === project || projectMenuOpen === project ? 1 : 0,
          pointerEvents: isMobile || hoveredProject === project || projectMenuOpen === project ? "auto" : "none",
          transition: "opacity 0.12s, background 0.12s, color 0.12s",
        }}
        onFocus={() => setHoveredProject(project)}
      >
        <svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">
          <circle cx="3" cy="7" r="1.1" />
          <circle cx="7" cy="7" r="1.1" />
          <circle cx="11" cy="7" r="1.1" />
        </svg>
      </button>
      <AnimatedDropdown
        open={projectMenuOpen === project}
        style={{
          position: "absolute",
          top: "calc(100% + 4px)",
          right: 3,
          width: "min(260px, calc(100vw - 24px))",
          zIndex: 110,
          background: "var(--bg-raised)",
          border: 0,
          borderRadius: "var(--radius-surface)",
          boxShadow: "var(--shadow-float)",
          boxSizing: "border-box",
          overflow: "hidden",
        }}
      >
        {isMobile && (
          <button
            type="button"
            className="navigator-project-menu-new-session"
            onClick={() => {
              setProjectMenuOpen(null);
              handleNewSession(project);
            }}
            title={t("sidebar.newSessionTitle", { path: project })}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              width: "100%",
              minHeight: 44,
              padding: "0 10px",
              border: "none",
              background: "transparent",
              color: "var(--text)",
              cursor: "pointer",
              textAlign: "left",
              fontSize: 13,
            }}
          >
            <svg width="13" height="13" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
              <line x1="6" y1="1.5" x2="6" y2="10.5" />
              <line x1="1.5" y1="6" x2="10.5" y2="6" />
            </svg>
            {t("i18n.newSession")}
          </button>
        )}
        {showWorktreeSwitcher && worktreeState && (
          <>
            <button
              type="button"
              onClick={() => setWtDropdownOpen((open) => !open)}
              title={currentWt ? t("sidebar.switchWorktreeTitle", { path: currentWt.path }) : t("sidebar.switchWorktree")}
              aria-label={t("sidebar.worktrees")}
              aria-expanded={wtDropdownOpen}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                width: "100%",
                minHeight: 34,
                padding: "0 10px",
                border: "none",
                background: wtDropdownOpen ? "var(--bg-selected)" : "transparent",
                color: "var(--text-muted)",
                cursor: "pointer",
                textAlign: "left",
                fontSize: 11,
              }}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <line x1="6" y1="3" x2="6" y2="15" />
                <circle cx="18" cy="6" r="3" />
                <circle cx="6" cy="18" r="3" />
                <path d="M18 9a9 9 0 0 1-9 9" />
              </svg>
              <span style={{ flex: 1 }}>{t("sidebar.worktrees")}</span>
              <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <polyline points="4 2.5 8 6 4 9.5" />
              </svg>
            </button>
            <AnimatedDropdown
    open={wtDropdownOpen}
              style={{
                position: "static",
                width: "auto",
                zIndex: 100,
                background: "var(--bg)",
                border: "none",
                borderRadius: 0,
                boxShadow: "none",
                boxSizing: "border-box",
                overflow: "hidden",
              }}
    >
    {showWtFilter && (
      <div style={{ padding: "6px 8px" }}>
        <input
          value={wtFilter}
          onChange={(e) => setWtFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setWtFilter("");
              setWtDropdownOpen(false);
            }
          }}
          placeholder={t("sidebar.filterWorktrees")}
          autoFocus
          style={{
            width: "100%",
            fontSize: 11,
            fontFamily: "var(--font-mono)",
            padding: "5px 8px",
            border: 0,
            borderRadius: "var(--radius-control)",
            outline: "none",
            background: "var(--bg-subtle)",
            color: "var(--text)",
            boxSizing: "border-box",
          }}
        />
      </div>
    )}
    <div style={{ maxHeight: "min(40vh, 300px)", overflowY: "auto" }}>
      {visibleWorktrees.map((wt) => {
        const isCurrent = wt.path === selectedCwd || (wt.isMain && !worktreeState.worktrees.some((w) => w.path === selectedCwd));
        if (wtConfirmRemove === wt.path) {
          return (
            <div key={wt.path} style={{ display: "flex", alignItems: "center", gap: 6, padding: "7px 10px", background: "var(--danger-soft)" }}>
              <span style={{ flex: 1, fontSize: 11, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {t("sidebar.forceRemoveCheckout")}
              </span>
              <button
                onClick={() => void handleRemoveWorktree(wt.path, true)}
                disabled={wtBusy}
                style={{ padding: "3px 9px", background: "var(--danger)", border: "none", borderRadius: "var(--radius-control)", color: "var(--bg)", fontSize: 11, fontWeight: 600, cursor: "pointer", flexShrink: 0 }}
              >
                {t("sidebar.force")}
              </button>
              <button
                onClick={() => setWtConfirmRemove(null)}
                style={{ padding: "3px 9px", background: "var(--bg-hover)", border: 0, borderRadius: "var(--radius-control)", color: "var(--text-muted)", fontSize: 11, cursor: "pointer", flexShrink: 0 }}
              >
                {t("sidebar.cancel")}
              </button>
            </div>
          );
        }
        return (
          <div
            key={wt.path}
            className="wt-row"
            style={{ display: "flex", alignItems: "center" }}
          >
            <button
              onClick={() => {
                setSelectedCwd(wt.path);
                setWtDropdownOpen(false);
                setWtError(null);
                setWtFilter("");
              }}
              title={wt.path}
              style={{
                flex: 1,
                minWidth: 0,
                display: "flex",
                alignItems: "center",
                gap: 7,
                padding: "8px 10px",
                background: "var(--bg)",
                border: "none",
                color: isCurrent ? "var(--text)" : "var(--text-muted)",
                cursor: "pointer",
                textAlign: "left",
                fontSize: 11,
                fontFamily: "var(--font-mono)",
              }}
            >
              {isCurrent ? (
                <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                  <polyline points="1.5 5 4 7.5 8.5 2.5" />
                </svg>
              ) : (
                <span style={{ width: 10, flexShrink: 0 }} />
              )}
              <PathLabel text={wt.branch ?? displayCwd(wt.path, homeDir)} style={{ flex: 1 }} />
              {wt.isMain && <span style={{ flexShrink: 0, color: "var(--text-dim)", fontSize: 10 }}>{t("sidebar.main")}</span>}
            </button>
            {!wt.isMain && (
              <button
                onClick={() => void handleRemoveWorktree(wt.path, false)}
                disabled={wtBusy}
                 title={t("sidebar.removeWorktreeTitle", { path: wt.path })}
                style={{
                  display: "flex", alignItems: "center", justifyContent: "center",
                  width: 34, height: 28, padding: 0, marginRight: 4,
                  background: "none", border: "none",
                  color: "var(--text-dim)", cursor: "pointer",
                  borderRadius: "var(--radius-control)", flexShrink: 0,
                  transition: "color 0.12s, background 0.12s",
                }}
                onMouseEnter={(e) => { e.currentTarget.style.color = "var(--danger)"; e.currentTarget.style.background = "var(--danger-soft)"; }}
                onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-dim)"; e.currentTarget.style.background = "none"; }}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="3 6 5 6 21 6" />
                  <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                  <path d="M10 11v6M14 11v6" />
                  <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
                </svg>
              </button>
            )}
          </div>
        );
      })}
      {showWtFilter && visibleWorktrees.length === 0 && wtFilter.trim() && (
        <div style={{ padding: "8px 10px", fontSize: 11, color: "var(--text-dim)" }}>{t("sidebar.noMatchingWorktrees")}</div>
      )}
    </div>

    {!wtNewOpen ? (
      <button
        onClick={(e) => {
          e.stopPropagation();
          setWtNewOpen(true);
          setWtError(null);
          setTimeout(() => wtNewInputRef.current?.focus(), 0);
        }}
        title={t("sidebar.createWorktreeTitle")}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 7,
          width: "100%",
          padding: "8px 10px",
          background: "none",
          border: "none",
          color: "var(--text-muted)",
          cursor: "pointer",
          textAlign: "left",
          fontSize: 11,
        }}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" style={{ flexShrink: 0 }}>
          <line x1="5" y1="1" x2="5" y2="9" />
          <line x1="1" y1="5" x2="9" y2="5" />
        </svg>
         <span>{t("sidebar.newWorktree")}</span>
      </button>
    ) : (
      <div style={{ padding: "6px 8px" }}>
        <input
          ref={wtNewInputRef}
          value={wtNewBranch}
          onChange={(e) => {
            setWtNewBranch(e.target.value);
            setWtError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void handleCreateWorktree();
            }
            if (e.key === "Escape") {
              setWtNewOpen(false);
              setWtNewBranch("");
              setWtError(null);
            }
          }}
           placeholder={t("sidebar.branchName")}
          style={{
            width: "100%",
            fontSize: 11,
            fontFamily: "var(--font-mono)",
            padding: "5px 8px",
            border: 0,
            borderRadius: "var(--radius-control)",
            outline: "none",
            background: "var(--bg-subtle)",
            color: "var(--text)",
            boxSizing: "border-box",
          }}
        />
        <div style={{ display: "flex", gap: 5, marginTop: 5 }}>
          <button
            onClick={() => void handleCreateWorktree()}
            disabled={wtBusy || !wtNewBranch.trim()}
            style={{
              flex: 1,
              padding: "4px 0",
              background: "var(--accent)",
              border: "none",
              borderRadius: "var(--radius-control)",
              color: "var(--bg)",
              fontSize: 11,
              fontWeight: 600,
              cursor: wtBusy || !wtNewBranch.trim() ? "not-allowed" : "pointer",
              opacity: wtBusy || !wtNewBranch.trim() ? 0.65 : 1,
            }}
          >
             {wtBusy ? t("sidebar.creating") : t("sidebar.create")}
          </button>
          <button
            onClick={() => { setWtNewOpen(false); setWtNewBranch(""); setWtError(null); }}
            style={{
              flex: 1,
              padding: "4px 0",
              background: "var(--bg-hover)",
              border: 0,
              borderRadius: "var(--radius-control)",
              color: "var(--text-muted)",
              fontSize: 11,
              cursor: "pointer",
            }}
          >
             {t("sidebar.cancel")}
          </button>
        </div>
      </div>
    )}
    {wtError && (
      <div style={{
        padding: "5px 10px 8px",
        color: "var(--danger)",
        fontSize: 11,
        lineHeight: 1.35,
        overflowWrap: "anywhere",
      }}>
        {wtError}
      </div>
    )}
    </AnimatedDropdown>
            </>
          )}
          <button
            type="button"
            disabled={projectMutationBusy}
            onClick={() => startProjectAliasEdit(project)}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              width: "100%",
              minHeight: 34,
              padding: "0 10px",
              border: "none",
              background: "transparent",
              color: "var(--text-muted)",
              cursor: projectMutationBusy ? "default" : "pointer",
              textAlign: "left",
              fontSize: 11,
              opacity: projectMutationBusy ? 0.55 : 1,
            }}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m4 20 4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10L4 20Z" />
              <path d="m13.5 8 3 3" />
            </svg>
            {t(projectRegistryByKey.get(normalizeProjectKey(project))?.alias ? "sidebar.projectAliasEdit" : "sidebar.projectAlias")}
          </button>
          <button
            type="button"
            disabled={moveUpDisabled}
            title={projectFilterActive ? t("sidebar.projectMoveDisabledWhileFiltering") : undefined}
            onClick={() => void handleMoveProject(project, -1)}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              width: "100%",
              minHeight: 34,
              padding: "0 10px",
              border: "none",
              background: "transparent",
              color: "var(--text-muted)",
              cursor: moveUpDisabled ? "default" : "pointer",
              textAlign: "left",
              fontSize: 11,
              opacity: moveUpDisabled ? 0.55 : 1,
            }}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m6 15 6-6 6 6" />
            </svg>
            {t("sidebar.projectMoveUp")}
          </button>
          <button
            type="button"
            disabled={moveDownDisabled}
            title={projectFilterActive ? t("sidebar.projectMoveDisabledWhileFiltering") : undefined}
            onClick={() => void handleMoveProject(project, 1)}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              width: "100%",
              minHeight: 34,
              padding: "0 10px",
              border: "none",
              background: "transparent",
              color: "var(--text-muted)",
              cursor: moveDownDisabled ? "default" : "pointer",
              textAlign: "left",
              fontSize: 11,
              opacity: moveDownDisabled ? 0.55 : 1,
            }}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m6 9 6 6 6-6" />
            </svg>
            {t("sidebar.projectMoveDown")}
          </button>
          <button
            type="button"
            disabled={projectMutationBusy}
            onClick={() => void handleProjectHidden(project, !hidden)}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              width: "100%",
              minHeight: 34,
              padding: "0 10px",
              border: "none",
              background: "transparent",
              color: "var(--text-muted)",
              cursor: projectMutationBusy ? "default" : "pointer",
              textAlign: "left",
              fontSize: 11,
              opacity: projectMutationBusy ? 0.55 : 1,
            }}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z" />
              <circle cx="12" cy="12" r="2.5" />
              {!hidden && <path d="m4 4 16 16" />}
            </svg>
            {t(hidden ? "sidebar.projectUnhide" : "sidebar.projectHide")}
          </button>
          {(() => {
            const projectSessions = sessionsByProject.get(projectKey) ?? [];
            const clearable = countClearableSessions(projectSessions);
            const disabled = clearable === 0 || bulkClearBusy;
            return (
              <button
                type="button"
                disabled={disabled}
                onClick={() => {
                  resetProjectMenu();
                  setBulkClearError(null);
                  setBulkClearScope({ kind: "project", project, label: name });
                }}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  width: "100%",
                  minHeight: 34,
                  padding: "0 10px",
                  border: "none",
                  background: "transparent",
                  color: "var(--text-muted)",
                  cursor: disabled ? "default" : "pointer",
                  textAlign: "left",
                  fontSize: 11,
                  opacity: disabled ? 0.55 : 1,
                }}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13" />
                </svg>
                {t("sidebar.clearProjectSessions")}
              </button>
            );
          })()}
        </AnimatedDropdown>
    </div>
  );
}
