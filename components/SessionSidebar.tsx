"use client";

import { useEffect, useMemo, useState, useCallback, type ReactNode } from "react";
import { YearRecap } from "./YearRecap";
import type { SessionInfo } from "@/lib/types";
import type { SessionList } from "@/lib/session-list-client";
import { type NavigatorMode } from "@/lib/navigator-modes";
import { mergeProjectOrder, normalizeProjectKey, recentProjectPaths } from "@/lib/project-ordering";
import { useI18n } from "@/hooks/useI18n";
import { DirectoryPicker } from "./DirectoryPicker";
import { CloudProjectPicker } from "./CloudProjectPicker";
import { ArchivedSessionsSection } from "./session-sidebar/archived";
import { BulkClearDialog } from "./session-sidebar/bulk-clear";
import { countClearableSessions, resolveBulkClearTargets, useBulkClear } from "./session-sidebar/bulk-clear-state";
import { useCustomProjectPath } from "./session-sidebar/custom-path";
import { NavigatorModeBar, ProjectSearch } from "./session-sidebar/NavigatorModeBar";
import { useIssueSession, useNewSession } from "./session-sidebar/new-session";
import { PriorityPanel } from "./session-sidebar/priority-panel";
import { usePriorityView } from "./session-sidebar/priority-view";
import { useProjectEditing } from "./session-sidebar/project-editing";
import { useProjectRegistry } from "./session-sidebar/project-registry";
import { ProjectGroup, TemporaryProjectsRow, groupProjectSessions, indexProjectSessions, splitProjectSections, type ProjectTreeView } from "./session-sidebar/project-tree";
import { useSelectedProject } from "./session-sidebar/selected-project";
import { useSessionListState } from "./session-sidebar/session-list-state";
import { SidebarHeader } from "./session-sidebar/SidebarHeader";
import { useWorktrees } from "./session-sidebar/worktrees";

interface Props {
  sessionList: SessionList;
  selectedSessionId: string | null;
  optimisticSession?: SessionInfo | null;
  onSelectSession: (session: SessionInfo, isRestore?: boolean) => void;
  onNewSession?: (sessionId: string, cwd: string) => void;
  initialSessionId?: string | null;
  skipInitialProjectSelection?: boolean;
  onInitialRestoreDone?: () => void;
  refreshKey?: number;
  onSessionDeleted?: (sessionId: string) => void;
  selectedCwd?: string | null;
  onCwdChange?: (cwd: string | null, projectRoot?: string | null) => void;
  /** Fired when a session that is not currently selected stops running.
   *  The running snapshot has no outcome or Main identity, so consumers use a neutral tone. */
  onBackgroundTaskDone?: () => void;
  /** 「통역」 보기의 내용(안내 패널). 주어질 때만 보기 전환에 통역이 생긴다. */
  translatorPanel?: ReactNode;
  translatorActive?: boolean;
  /** The list's place (프로젝트 or 우선순위), chosen in the shell's rail. */
  navigatorMode?: NavigatorMode;
  /** Running and answer-waiting sessions, for the rail badge, the phone top bar and the palette. */
  onActivityChange?: (activity: SessionActivity) => void;
}

export interface SessionActivity {
  running: number;
  /** Sessions whose run waits for the user's answer or approval (입력 필요). */
  waiting: readonly SessionInfo[];
}

export function SessionSidebar({ sessionList, selectedSessionId, optimisticSession, onSelectSession, onNewSession, initialSessionId, skipInitialProjectSelection, onInitialRestoreDone, refreshKey, onSessionDeleted, selectedCwd: selectedCwdProp, onCwdChange, onBackgroundTaskDone, translatorPanel, translatorActive = false, navigatorMode = "projects", onActivityChange }: Props) {
  const { t } = useI18n();
  const {
    allSessions,
    sessionsForDisplay,
    loading,
    error,
    sessionRefreshDone,
    loadSessions,
    runningSessionIds,
    setRunningSessionIds,
    runningPollAuthoritativeRef,
    waitingSessionIds,
    unreadSessionIds,
    setUnreadSessionIds,
    pinnedSessionIds,
    setPinnedSessionIds,
    resultReview,
    setResultReview,
    handleSessionDeleted,
    archiveRefreshKey,
    handleSessionArchived,
    togglePinnedSession,
  } = useSessionListState({
    optimisticSession,
    selectedSessionId,
    sessionList,
    navigatorMode,
    onSessionDeleted,
    onBackgroundTaskDone,
    onActivityChange,
  });
  const [selectedCwd, setSelectedCwd] = useState<string | null>(null);
  const [homeDir, setHomeDir] = useState<string>("");
  const [cloudProjects, setCloudProjects] = useState(false);
  const [projectFilter, setProjectFilter] = useState("");
  // navigatorMode comes from the rail (AppShell owns it and its stored value).
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(() => new Set());
  // Every project starts collapsed on each load: only a click in this view opens one, and nothing
  // - selecting a session, a finished answer, a refresh - opens one on the user's behalf.
  const [openProjects, setOpenProjects] = useState<Set<string>>(() => new Set());
  const [showHiddenProjects, setShowHiddenProjects] = useState(false);
  // 임시·시스템 경로 프로젝트는 별도 그룹으로만 분리한다: 기본 접힘, 검색 중에는 결과를 노출한다.
  const [temporaryProjectsOpen, setTemporaryProjectsOpen] = useState(false);
  // Worktree switcher state
  const worktrees = useWorktrees(selectedCwd, setSelectedCwd, refreshKey);
  const { worktreeState, currentWt, refreshWorktrees, resetWorktreeMenu } = worktrees;
  const { projectRegistry, projectRegistryLoaded, projectMutationBusy, applyProjectRegistryUpdates } = useProjectRegistry(refreshKey);
  const { projectRootFor } = useSelectedProject({
    selectedCwd,
    setSelectedCwd,
    selectedCwdProp,
    onCwdChange,
    worktreeState,
    allSessions,
    complete: sessionList.complete,
    sessionsForDisplay,
    initialSessionId,
    skipInitialProjectSelection,
    onSelectSession,
    onInitialRestoreDone,
    projectRegistry,
    projectRegistryLoaded,
  });
  const {
    customPathOpen,
    customPathError,
    customPathValidating,
    commitCustomPath,
    handleCustomPathClick,
    cancelCustomPath,
  } = useCustomProjectPath({ projectRegistry, applyProjectRegistryUpdates, setSelectedCwd });
  const { issueReference, setIssueReference, issueBusy, issueError, setIssueError, handleIssueSession } = useIssueSession({
    worktreeState,
    refreshWorktrees,
    setSelectedCwd,
    onSelectSession,
  });
  const { handleNewSession, scratchSessionBusy, scratchSessionError, handleNewScratchSession } = useNewSession({
    selectedCwd,
    setSelectedCwd,
    onNewSession,
  });
  const { bulkClearScope, setBulkClearScope, bulkClearBusy, bulkClearError, setBulkClearError, closeBulkClear, runBulkClear } = useBulkClear({
    loadSessions,
    onSessionDeleted,
    runningPollAuthoritativeRef,
    setRunningSessionIds,
    setUnreadSessionIds,
    setPinnedSessionIds,
    setResultReview,
  });

  useEffect(() => {
    fetch("/api/home").then((r) => r.json()).then((d: { home?: string; cloudProjects?: boolean }) => {
      if (d.home) setHomeDir(d.home);
      setCloudProjects(d.cloudProjects === true);
    }).catch(() => {});
  }, []);

  // Clicking a session moves the effective cwd to that session's worktree.
  // Done on the click path (not via the selectedCwd prop sync) so it also
  // works when the prop value won't change — e.g. re-clicking the already
  // open session after manually switching worktrees.
  const handleSelectSessionFromList = useCallback((s: SessionInfo) => {
    if (s.cwd) setSelectedCwd(s.cwd);
    onSelectSession(s);
  }, [onSelectSession]);

  const toggleProjectCollapsed = useCallback((project: string) => {
    setOpenProjects((current) => {
      const next = new Set(current);
      if (next.has(project)) next.delete(project);
      else next.add(project);
      return next;
    });
  }, []);

  const selectedProject = projectRootFor(selectedCwd);
  const selectedProjectKey = selectedProject === null ? null : normalizeProjectKey(selectedProject);
  const projectRegistryByKey = useMemo(
    () => new Map(projectRegistry.projects.map((entry) => [entry.key, entry])),
    [projectRegistry.projects],
  );
  // These scan every session; memoized so selecting a session or worktree does not redo them.
  const recentPaths = useMemo(() => recentProjectPaths(sessionsForDisplay), [sessionsForDisplay]);
  // 선택된 프로젝트가 이미 목록에 있으면 그대로 둔다. 표기만 다른 같은 폴더를 다시 넣으면
  // 정규화 키로 합쳐 둔 행이 하나 더 생긴다.
  const discoveredProjectPaths = useMemo(() => {
    if (selectedProject === null) return recentPaths;
    const selectedKey = normalizeProjectKey(selectedProject);
    return recentPaths.some((project) => normalizeProjectKey(project) === selectedKey)
      ? recentPaths
      : [selectedProject, ...recentPaths];
  }, [recentPaths, selectedProject]);
  const orderedProjectPaths = useMemo(
    () => mergeProjectOrder(discoveredProjectPaths, projectRegistry.projects),
    [discoveredProjectPaths, projectRegistry.projects],
  );
  const { projectPaths, hasHiddenProjects } = useMemo(() => {
    const isHidden = (project: string) => projectRegistryByKey.get(normalizeProjectKey(project))?.hidden === true;
    return {
      projectPaths: showHiddenProjects ? orderedProjectPaths : orderedProjectPaths.filter((project) => !isHidden(project)),
      hasHiddenProjects: orderedProjectPaths.some(isHidden),
    };
  }, [orderedProjectPaths, projectRegistryByKey, showHiddenProjects]);

  const {
    hoveredProject,
    setHoveredProject,
    projectMenuOpen,
    setProjectMenuOpen,
    wtDropdownRef,
    editingProjectAlias,
    setEditingProjectAlias,
    projectAliasDraft,
    setProjectAliasDraft,
    projectAliasInputRef,
    projectAliasCancelRef,
    projectMutationError,
    startProjectAliasEdit,
    commitProjectAliasEdit,
    handleMoveProject,
    handleProjectHidden,
    resetProjectMenu,
  } = useProjectEditing({
    applyProjectRegistryUpdates,
    projectRegistryByKey,
    resetWorktreeMenu,
    selectedProjectKey,
    setSelectedCwd,
    setShowHiddenProjects,
    orderedProjectPaths,
    projectPaths,
    projectFilter,
  });

  // Per-project activity counts (running / unread) for the project rows, keyed
  // the same way as recentProjectPaths (normalized projectRoot ?? cwd). Small
  // data set — cheap to recompute.
  const projectActivity = useMemo(() => {
    const counts = new Map<string, { running: number; unread: number }>();
    for (const session of sessionsForDisplay) {
      const project = session.projectRoot ?? session.cwd;
      if (!project) continue;
      const key = normalizeProjectKey(project);
      let entry = counts.get(key);
      if (!entry) { entry = { running: 0, unread: 0 }; counts.set(key, entry); }
      if (runningSessionIds.has(session.id)) entry.running++;
      if (unreadSessionIds.has(session.id)) entry.unread++;
    }
    return counts;
  }, [sessionsForDisplay, runningSessionIds, unreadSessionIds]);
  const { sessionsByProject, sortedSessionsByProject } = useMemo(
    () => indexProjectSessions(sessionsForDisplay, pinnedSessionIds),
    [sessionsForDisplay, pinnedSessionIds],
  );
  const { normalizedProjectFilter, projectFilterActive, projectGroups } = useMemo(
    () => groupProjectSessions({ sortedSessionsByProject, projectPaths, projectRegistryByKey, projectFilter }),
    [sortedSessionsByProject, projectPaths, projectRegistryByKey, projectFilter],
  );
  const {
    temporaryProjectGroups,
    temporaryProjectActivity,
    temporaryProjectsVisible,
    projectSections,
    ambiguousNames,
  } = useMemo(
    () => splitProjectSections({ projectGroups, projectFilterActive, selectedProjectKey, projectActivity, temporaryProjectsOpen }),
    [projectGroups, projectFilterActive, selectedProjectKey, projectActivity, temporaryProjectsOpen],
  );
  const {
    resultsToCheck,
    reviewFilterActive,
    setReviewFilterOn,
    setKeptReviewId,
    priorityGroups,
    priorityStateGroups,
    selectSessionFromReview,
  } = usePriorityView({
    sessionsForDisplay,
    runningSessionIds,
    waitingSessionIds,
    pinnedSessionIds,
    resultReview,
    handleSelectSessionFromList,
  });

  const showWorktreeSwitcher = Boolean(
    worktreeState?.isGit
    && worktreeState.isTopLevel
    && selectedCwd
    && selectedProject === worktreeState.projectRoot
  );

  const bulkClearTargets = useMemo(
    () => resolveBulkClearTargets(bulkClearScope, sessionsByProject, priorityGroups),
    [bulkClearScope, sessionsByProject, priorityGroups],
  );
  const bulkClearEligible = useMemo(
    () => bulkClearTargets.filter((session) => !runningSessionIds.has(session.id)),
    [bulkClearTargets, runningSessionIds],
  );
  const countClearable = useCallback(
    (sessions: readonly SessionInfo[]) => sessionList.complete ? countClearableSessions(sessions, runningSessionIds) : 0,
    [sessionList.complete, runningSessionIds],
  );
  // 통역 보기는 프로젝트·우선 보기 위에 얹힌다. 그 두 보기의 선택(과 저장값)은 그대로 남아,
  // 통역에서 돌아오면 떠나기 전 보기로 돌아간다.
  const translatorOn = translatorPanel !== undefined && translatorActive;
  const ProjectPicker = cloudProjects ? CloudProjectPicker : DirectoryPicker;

  const projectTree: ProjectTreeView = {
    homeDir,
    selectedCwd,
    setSelectedCwd,
    selectedProjectKey,
    ambiguousNames,
    openProjects,
    toggleProjectCollapsed,
    expandedProjects,
    setExpandedProjects,
    normalizedProjectFilter,
    projectFilterActive,
    projectPaths,
    projectActivity,
    hoveredProject,
    setHoveredProject,
    projectMenuOpen,
    setProjectMenuOpen,
    wtDropdownRef,
    editingProjectAlias,
    setEditingProjectAlias,
    projectAliasDraft,
    setProjectAliasDraft,
    projectAliasInputRef,
    projectAliasCancelRef,
    startProjectAliasEdit,
    commitProjectAliasEdit,
    projectMutationBusy,
    projectRegistryByKey,
    handleMoveProject,
    handleProjectHidden,
    resetProjectMenu,
    worktrees,
    showWorktreeSwitcher,
    handleNewSession,
    sessionsByProject,
    countClearableSessions: countClearable,
    bulkClearBusy,
    setBulkClearError,
    setBulkClearScope,
    selectedSessionId,
    runningSessionIds,
    unreadSessionIds,
    pinnedSessionIds,
    handleSelectSessionFromList,
    togglePinnedSession,
    loadSessions,
    handleSessionDeleted,
    handleSessionArchived,
  };

  return (
    // tabIndex -1: 탭 순서에 끼지 않되, 모달을 띄운 트리거가 메뉴와 함께
    // 사라졌을 때 초점을 돌려줄 수 있는 대상은 남겨 둔다.
    <div className="session-navigator" tabIndex={-1} style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden", outline: "none" }}>
      {customPathOpen && (
        <ProjectPicker
          busy={customPathValidating}
          error={customPathError}
          onCancel={cancelCustomPath}
          onSelect={(path) => void commitCustomPath(path)}
        />
      )}
      {bulkClearScope && (
        <BulkClearDialog
          scope={bulkClearScope}
          eligible={bulkClearEligible.length}
          runningExcluded={bulkClearTargets.length - bulkClearEligible.length}
          busy={bulkClearBusy}
          error={bulkClearError}
          onCancel={closeBulkClear}
          onConfirm={() => void runBulkClear(bulkClearEligible)}
        />
      )}

      <SidebarHeader
        selectedCwd={selectedCwd}
        handleNewSession={handleNewSession}
        sessionRefreshDone={sessionRefreshDone}
        refreshSessions={() => void loadSessions(false, true)}
        showWorktreeSwitcher={showWorktreeSwitcher}
        currentWt={currentWt}
        issueReference={issueReference}
        setIssueReference={setIssueReference}
        issueBusy={issueBusy}
        issueError={issueError}
        setIssueError={setIssueError}
        handleIssueSession={handleIssueSession}
      />
      <YearRecap />
      {cloudProjects && !translatorOn && (
        <button type="button" className="navigator-cloud-project" onClick={handleCustomPathClick}
          style={{ margin: "10px 12px 0", minHeight: 44, flexShrink: 0, border: 0, borderRadius: "var(--radius-control)", background: "var(--bg)", color: "var(--text)", fontSize: 13, fontWeight: 600, cursor: "pointer" }}>
          {t("cloudProjects.launch")}
        </button>
      )}


      {/* The place itself is chosen in the shell's rail; the list only names it and carries its tools. */}
      <NavigatorModeBar
        translatorOn={translatorOn}
        navigatorMode={navigatorMode}
        showHiddenProjects={showHiddenProjects}
        setShowHiddenProjects={setShowHiddenProjects}
        hasHiddenProjects={hasHiddenProjects}
        onAddProject={handleCustomPathClick}
      />
      {translatorOn && translatorPanel}
      {!translatorOn && navigatorMode === "projects" && (
        <ProjectSearch projectFilter={projectFilter} setProjectFilter={setProjectFilter} />
      )}

      {!translatorOn && navigatorMode === "projects" && (
      <div
        id="navigator-projects-panel"
        className="navigator-session-list"
        style={{ flex: "1 1 auto", overflowY: "auto", minHeight: 80, padding: "0 6px 10px" }}
      >
        {(loading || !projectRegistryLoaded) && (
          <div style={{ padding: "12px 8px", color: "var(--text-muted)", fontSize: 12 }}>
            {t("sidebar.loading")}
          </div>
        )}
        {error && (
          <div style={{ padding: "10px 8px", color: "var(--danger)", fontSize: 12 }}>
            {error}
          </div>
        )}
        {projectMutationError && (
          <div style={{ padding: "10px 8px", color: "var(--danger)", fontSize: 12 }}>
            {projectMutationError}
          </div>
        )}
        {!loading && projectRegistryLoaded && !error && projectGroups.length === 0 && (
          <div style={{ padding: "12px 8px", color: "var(--text-muted)", fontSize: 12 }}>
            {normalizedProjectFilter ? t("sidebar.noMatchingProjects") : t("sidebar.noSessions")}
          </div>
        )}
        {!loading && projectRegistryLoaded && projectSections.map((entry) => (
          entry.kind === "temporary" ? (
            <TemporaryProjectsRow
              key="navigator-temporary-projects"
              temporaryProjectsVisible={temporaryProjectsVisible}
              temporaryProjectCount={temporaryProjectGroups.length}
              temporaryProjectActivity={temporaryProjectActivity}
              setTemporaryProjectsOpen={setTemporaryProjectsOpen}
            />
          ) : (
            <ProjectGroup key={entry.group.project} group={entry.group} tree={projectTree} />
          )
        ))}
      </div>
      )}

      {!translatorOn && (
        <ArchivedSessionsSection
          refreshKey={archiveRefreshKey}
          selectedSessionId={selectedSessionId}
          onSelectSession={handleSelectSessionFromList}
          onRestored={handleSessionArchived}
        />
      )}

      {!translatorOn && navigatorMode === "priority" && (
        <PriorityPanel
          loading={loading}
          error={error}
          priorityGroups={priorityGroups}
          priorityStateGroups={priorityStateGroups}
          countClearableSessions={countClearable}
          scratchSessionBusy={scratchSessionBusy}
          scratchSessionError={scratchSessionError}
          handleNewScratchSession={handleNewScratchSession}
          bulkClearBusy={bulkClearBusy}
          setBulkClearError={setBulkClearError}
          setBulkClearScope={setBulkClearScope}
          resultReview={resultReview}
          setResultReview={setResultReview}
          resultsToCheck={resultsToCheck}
          reviewFilterActive={reviewFilterActive}
          setReviewFilterOn={setReviewFilterOn}
          setKeptReviewId={setKeptReviewId}
          selectedSessionId={selectedSessionId}
          runningSessionIds={runningSessionIds}
          waitingSessionIds={waitingSessionIds}
          unreadSessionIds={unreadSessionIds}
          pinnedSessionIds={pinnedSessionIds}
          selectSessionFromReview={selectSessionFromReview}
          handleSelectSessionFromList={handleSelectSessionFromList}
          togglePinnedSession={togglePinnedSession}
        />
      )}

    </div>
  );
}
