"use client";

import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from "react";
import type { SessionInfo } from "@/lib/types";
import { isTemporaryProjectPath } from "@/lib/navigator-modes";
import { ambiguousProjectNames, normalizeProjectKey, projectParentPath } from "@/lib/project-ordering";
import type { ProjectRegistryFile } from "@/lib/project-registry";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import type { BulkClearScope } from "./bulk-clear";
import { displayCwd } from "./display";
import { ProjectActionsMenu } from "./project-menu";
import { SessionTreeItem, buildSessionTree, showProjectActivity } from "./session-row";
import type { Worktrees } from "./worktrees";

// The 프로젝트 place: projects grouped and searched into sections, and the row of each project
// with its session tree.

const PROJECT_SESSION_LIMIT = 5;

type ProjectActivity = { running: number; unread: number };

export interface ProjectGroupEntry {
  project: string;
  key: string;
  name: string;
  sessions: SessionInfo[];
  hidden: boolean;
}

/** Indexes every session under its project, and each project's sessions pinned first then newest.
 *  This is the costly pass over the whole list; it depends only on the sessions and pins, so the
 *  sidebar memoizes it apart from the project list, search and selection. */
export function indexProjectSessions(
  sessionsForDisplay: readonly SessionInfo[],
  pinnedSessionIds: ReadonlySet<string>,
) {
  // 프로젝트 정체성은 정규화 키다. 같은 폴더의 두 표기가 각각의 행을 만들면 세션도 그 둘로
  // 갈라져 한쪽 세션이 화면에서 사라진다.
  const sessionsByProject = new Map<string, SessionInfo[]>();
  for (const session of sessionsForDisplay) {
    const project = session.projectRoot ?? session.cwd;
    if (!project) continue;
    const key = normalizeProjectKey(project);
    const projectSessions = sessionsByProject.get(key);
    if (projectSessions) projectSessions.push(session);
    else sessionsByProject.set(key, [session]);
  }
  const sortedSessionsByProject = new Map<string, SessionInfo[]>();
  for (const [key, sessions] of sessionsByProject) {
    sortedSessionsByProject.set(key, sessions.slice().sort((left, right) => {
      const pinnedDelta = Number(pinnedSessionIds.has(right.id)) - Number(pinnedSessionIds.has(left.id));
      if (pinnedDelta !== 0) return pinnedDelta;
      return right.modified.localeCompare(left.modified);
    }));
  }
  return { sessionsByProject, sortedSessionsByProject };
}

/** Builds one group per listed project from the session index and applies the search filter. */
export function groupProjectSessions({
  sortedSessionsByProject,
  projectPaths,
  projectRegistryByKey,
  projectFilter,
}: {
  sortedSessionsByProject: ReadonlyMap<string, SessionInfo[]>;
  projectPaths: readonly string[];
  projectRegistryByKey: ReadonlyMap<string, ProjectRegistryFile["projects"][number]>;
  projectFilter: string;
}) {
  const normalizedProjectFilter = projectFilter.trim().toLowerCase();
  const projectFilterActive = projectFilter.length > 0;
  const projectGroups = projectPaths.flatMap((project): ProjectGroupEntry[] => {
    const segments = project.replace(/[\\/]+$/, "").split(/[\\/]/);
    const pathName = segments.at(-1) || project;
    const key = normalizeProjectKey(project);
    const registryEntry = projectRegistryByKey.get(key);
    const name = registryEntry?.alias ?? pathName;
    const sessions = sortedSessionsByProject.get(key) ?? [];
    if (!normalizedProjectFilter) {
      return [{ project, key, name, sessions, hidden: registryEntry?.hidden === true }];
    }

    const projectMatches = name.toLowerCase().includes(normalizedProjectFilter)
      || pathName.toLowerCase().includes(normalizedProjectFilter);
    const matchingSessions = sessions.filter((session) => {
      const title = session.name || session.firstMessage.slice(0, 50) || session.id.slice(0, 12);
      return title.toLowerCase().includes(normalizedProjectFilter);
    });
    if (!projectMatches && matchingSessions.length === 0) return [];
    return [{
      project,
      key,
      name,
      sessions: projectMatches ? sessions : matchingSessions,
      hidden: registryEntry?.hidden === true,
    }];
  });
  return { normalizedProjectFilter, projectFilterActive, projectGroups };
}

/** Splits the temporary/system projects into their own collapsed section, keeping the selected
 *  project and projects with running sessions in the always-visible area. */
export function splitProjectSections({
  projectGroups,
  projectFilterActive,
  selectedProjectKey,
  projectActivity,
  temporaryProjectsOpen,
}: {
  projectGroups: readonly ProjectGroupEntry[];
  projectFilterActive: boolean;
  selectedProjectKey: string | null;
  projectActivity: ReadonlyMap<string, ProjectActivity>;
  temporaryProjectsOpen: boolean;
}) {
  // 선택된 프로젝트와 실행 중 세션이 있는 프로젝트는 접힌 그룹이 아니라 항상 보이는
  // 기본 영역에 남긴다. 나머지 임시·시스템 경로만 별도 접힘 그룹으로 내린다.
  const defaultProjectGroups: ProjectGroupEntry[] = [];
  const temporaryProjectGroups: ProjectGroupEntry[] = [];
  for (const group of projectGroups) {
    const staysVisible = group.key === selectedProjectKey
      || (projectActivity.get(group.key)?.running ?? 0) > 0;
    if (isTemporaryProjectPath(group.project) && !staysVisible) temporaryProjectGroups.push(group);
    else defaultProjectGroups.push(group);
  }
  const temporaryProjectActivity = { running: 0, unread: 0 };
  for (const group of temporaryProjectGroups) {
    const activity = projectActivity.get(group.key);
    if (!activity) continue;
    temporaryProjectActivity.running += activity.running;
    temporaryProjectActivity.unread += activity.unread;
  }
  // 검색은 접힌 그룹 안의 항목까지 계속 찾는다.
  const temporaryProjectsVisible = projectFilterActive || temporaryProjectsOpen;
  // 접힌 그룹의 머리글도 같은 목록에 넣어 순서와 key를 한 곳에서 관리한다.
  const projectSections: (
    | { kind: "project"; group: ProjectGroupEntry }
    | { kind: "temporary" }
  )[] = [
    ...defaultProjectGroups.map((group) => ({ kind: "project" as const, group })),
    ...(temporaryProjectGroups.length > 0 ? [{ kind: "temporary" as const }] : []),
    ...(temporaryProjectsVisible
      ? temporaryProjectGroups.map((group) => ({ kind: "project" as const, group }))
      : []),
  ];
  // 화면에 뜬 이름이 겹치는 프로젝트만 부모 경로를 함께 보여 준다. 이름이 같아도 폴더가
  // 다르면 사용자가 둘을 구분할 수 있어야 한다. 겹치지 않는 이름은 한 줄로 남는다.
  const ambiguousNames = ambiguousProjectNames(
    projectSections.flatMap((section) => (section.kind === "project" ? [section.group.name] : [])),
  );
  return {
    temporaryProjectGroups,
    temporaryProjectActivity,
    temporaryProjectsVisible,
    projectSections,
    ambiguousNames,
  };
}

/** Everything a project row and its actions menu read from the sidebar, built once per render. */
export interface ProjectTreeView {
  homeDir: string;
  selectedCwd: string | null;
  setSelectedCwd: Dispatch<SetStateAction<string | null>>;
  selectedProjectKey: string | null;
  ambiguousNames: ReadonlySet<string>;
  openProjects: ReadonlySet<string>;
  toggleProjectCollapsed: (project: string) => void;
  expandedProjects: ReadonlySet<string>;
  setExpandedProjects: Dispatch<SetStateAction<Set<string>>>;
  normalizedProjectFilter: string;
  projectFilterActive: boolean;
  projectPaths: readonly string[];
  projectActivity: ReadonlyMap<string, ProjectActivity>;
  hoveredProject: string | null;
  setHoveredProject: Dispatch<SetStateAction<string | null>>;
  projectMenuOpen: string | null;
  setProjectMenuOpen: Dispatch<SetStateAction<string | null>>;
  wtDropdownRef: RefObject<HTMLDivElement | null>;
  editingProjectAlias: string | null;
  setEditingProjectAlias: Dispatch<SetStateAction<string | null>>;
  projectAliasDraft: string;
  setProjectAliasDraft: Dispatch<SetStateAction<string>>;
  projectAliasInputRef: RefObject<HTMLInputElement | null>;
  projectAliasCancelRef: MutableRefObject<boolean>;
  startProjectAliasEdit: (project: string) => void;
  commitProjectAliasEdit: (project: string) => Promise<void>;
  projectMutationBusy: boolean;
  projectRegistryByKey: ReadonlyMap<string, ProjectRegistryFile["projects"][number]>;
  handleMoveProject: (project: string, delta: -1 | 1) => Promise<void>;
  handleProjectHidden: (project: string, hidden: boolean) => Promise<void>;
  resetProjectMenu: () => void;
  worktrees: Worktrees;
  showWorktreeSwitcher: boolean;
  handleNewSession: (project?: string | null) => void;
  sessionsByProject: ReadonlyMap<string, SessionInfo[]>;
  countClearableSessions: (sessions: readonly SessionInfo[]) => number;
  bulkClearBusy: boolean;
  setBulkClearError: Dispatch<SetStateAction<string | null>>;
  setBulkClearScope: Dispatch<SetStateAction<BulkClearScope | null>>;
  selectedSessionId: string | null;
  runningSessionIds: Set<string>;
  unreadSessionIds: Set<string>;
  pinnedSessionIds: Set<string>;
  handleSelectSessionFromList: (session: SessionInfo) => void;
  togglePinnedSession: (sessionId: string) => void;
  loadSessions: () => void;
  handleSessionDeleted: (sessionId: string) => void;
  handleSessionArchived: () => void;
}

export function ProjectGroup({ group, tree }: { group: ProjectGroupEntry; tree: ProjectTreeView }) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const { project, key: projectKey, name, sessions, hidden } = group;
  const {
    homeDir, setSelectedCwd, selectedProjectKey, ambiguousNames, openProjects, toggleProjectCollapsed, expandedProjects,
    setExpandedProjects, normalizedProjectFilter, projectFilterActive, projectPaths, projectActivity, hoveredProject,
    setHoveredProject, projectMenuOpen, wtDropdownRef, editingProjectAlias, setEditingProjectAlias, projectAliasDraft,
    setProjectAliasDraft, projectAliasInputRef, projectAliasCancelRef, commitProjectAliasEdit, projectMutationBusy,
    handleNewSession, selectedSessionId, runningSessionIds, unreadSessionIds, pinnedSessionIds,
    handleSelectSessionFromList, togglePinnedSession, loadSessions, handleSessionDeleted, handleSessionArchived,
  } = tree;
  const isSelectedProject = projectKey === selectedProjectKey;
  // 이름이 겹치는 행만 부모 경로를 함께 그린다. 홈 디렉터리 아래는 ~로 줄여 쓴다.
  const parentPath = ambiguousNames.has(name.toLowerCase())
    ? displayCwd(projectParentPath(project), homeDir) || null
    : null;
  const isCollapsed = !openProjects.has(project) && !normalizedProjectFilter;
  const isExpanded = expandedProjects.has(project);
  const isEditingAlias = editingProjectAlias === project;
  const projectIndex = projectPaths.indexOf(project);
  const moveUpDisabled = projectMutationBusy || projectFilterActive || projectIndex <= 0;
  const moveDownDisabled = (
    projectMutationBusy
    || projectFilterActive
    || projectIndex >= projectPaths.length - 1
  );
  const visibleSessionsForProject = isExpanded ? sessions : sessions.slice(0, PROJECT_SESSION_LIMIT);
  const sessionTree = buildSessionTree(visibleSessionsForProject);
  const showMore = sessions.length > PROJECT_SESSION_LIMIT;

  return (
    <section className="navigator-project-group" style={{ marginBottom: isCollapsed ? 3 : 9 }}>
      <div
        className={`navigator-project-row${isSelectedProject ? " is-selected" : ""}`}
        ref={projectMenuOpen === project ? wtDropdownRef : undefined}
        onMouseEnter={() => setHoveredProject(project)}
        onMouseLeave={() => setHoveredProject((current) => current === project && projectMenuOpen !== project ? null : current)}
        style={{
          display: "flex",
          alignItems: "center",
          minHeight: 34,
          position: "relative",
          borderRadius: "var(--radius-control)",
          background: isSelectedProject ? "var(--bg-hover)" : "transparent",
          opacity: hidden ? 0.55 : 1,
        }}
      >
        <button
          type="button"
          onClick={() => toggleProjectCollapsed(project)}
          title={isCollapsed ? t("sidebar.expandProject") : t("sidebar.collapseProject")}
          aria-label={isCollapsed ? t("sidebar.expandProject") : t("sidebar.collapseProject")}
          aria-expanded={!isCollapsed}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            width: 24,
            height: 28,
            marginLeft: 2,
            padding: 0,
            border: "none",
            background: "transparent",
            color: "var(--text-dim)",
            cursor: "pointer",
            flexShrink: 0,
          }}
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 12 12"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            style={{ transform: isCollapsed ? "rotate(-90deg)" : "rotate(0deg)", transition: "transform 0.12s" }}
          >
            <polyline points="2.5 4 6 7.5 9.5 4" />
          </svg>
        </button>
        {isEditingAlias ? (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              flex: 1,
              minWidth: 0,
              height: 34,
              padding: "0 4px",
            }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0, color: "var(--accent)" }}>
              <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2h7.5A2.5 2.5 0 0 1 21 9.5v7A2.5 2.5 0 0 1 18.5 19h-13A2.5 2.5 0 0 1 3 16.5v-9Z" />
            </svg>
            <input
              ref={projectAliasInputRef}
              value={projectAliasDraft}
              onChange={(event) => setProjectAliasDraft(event.target.value)}
              onBlur={() => void commitProjectAliasEdit(project)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  event.currentTarget.blur();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  projectAliasCancelRef.current = true;
                  setEditingProjectAlias(null);
                }
              }}
              aria-label={t("sidebar.projectAlias")}
              style={{
                flex: 1,
                minWidth: 0,
                height: 24,
                padding: "2px 6px",
                border: 0,
                borderRadius: "var(--radius-control)",
                outline: "none",
                background: "var(--bg)",
                color: "var(--text)",
                fontFamily: "var(--font-mono)",
                fontSize: 12,
                fontWeight: 600,
              }}
            />
          </div>
        ) : (
          <button
            className="navigator-project-name"
            type="button"
            onClick={() => setSelectedCwd(project)}
            title={project}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              flex: 1,
              minWidth: 0,
              height: 34,
              padding: "0 4px",
              border: "none",
              background: "transparent",
              color: isSelectedProject ? "var(--text)" : "var(--text-muted)",
              cursor: "pointer",
              textAlign: "left",
              fontSize: 12.5,
              fontWeight: isSelectedProject ? 600 : 500,
            }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0, color: isSelectedProject ? "var(--accent)" : "var(--text-dim)" }}>
              <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2h7.5A2.5 2.5 0 0 1 21 9.5v7A2.5 2.5 0 0 1 18.5 19h-13A2.5 2.5 0 0 1 3 16.5v-9Z" />
            </svg>
            <span style={{ flexShrink: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{name}</span>
            {parentPath === null ? null : (
              // 같은 이름의 다른 폴더를 가르는 값. 호버 title 이 아니라 화면에 남긴다 —
              // 터치 화면에는 title 이 닿지 않고 사이드바는 늘 열려 있다.
              <span
                style={{
                  flexShrink: 2,
                  minWidth: 0,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  color: "var(--text-dim)",
                  fontFamily: "var(--font-mono)",
                  fontSize: 10,
                }}
              >
                {parentPath}
              </span>
            )}
            {showProjectActivity(projectActivity.get(projectKey), t)}
          </button>
        )}

        {/* 휴대폰에서는 + 를 따로 두지 않고 ⋯ 메뉴 첫 항목으로 옮긴다(사용자 결정 2026-11-15). 이름 칸이 44px 넓어진다. */}
        {!isMobile && <button
          type="button"
          onClick={() => handleNewSession(project)}
          title={t("sidebar.newSessionTitle", { path: project })}
          aria-label={t("sidebar.newSessionTitle", { path: project })}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            width: 28,
            height: 28,
            padding: 0,
            border: "none",
            borderRadius: "var(--radius-control)",
            background: "transparent",
            color: "var(--text-dim)",
            cursor: "pointer",
            // 휴대폰에서는 이 버튼 대신 ⋯ 메뉴의 「새 세션」을 쓴다. 여기서는 호버로 드러난다.
            opacity: hoveredProject === project ? 1 : 0,
            pointerEvents: hoveredProject === project ? "auto" : "none",
            transition: "opacity 0.12s, background 0.12s, color 0.12s",
            flexShrink: 0,
          }}
          onFocus={() => setHoveredProject(project)}
          onMouseEnter={(event) => {
            event.currentTarget.style.background = "var(--bg-selected)";
            event.currentTarget.style.color = "var(--accent)";
          }}
          onMouseLeave={(event) => {
            event.currentTarget.style.background = "transparent";
            event.currentTarget.style.color = "var(--text-dim)";
          }}
        >
          <svg width="13" height="13" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
            <line x1="6" y1="1.5" x2="6" y2="10.5" />
            <line x1="1.5" y1="6" x2="10.5" y2="6" />
          </svg>
        </button>}
        <ProjectActionsMenu group={group} isSelectedProject={isSelectedProject} moveUpDisabled={moveUpDisabled} moveDownDisabled={moveDownDisabled} tree={tree} />
      </div>

      {!isCollapsed && sessions.length === 0 && isSelectedProject && (
        <div style={{ padding: "6px 12px 7px 32px", color: "var(--text-dim)", fontSize: 11 }}>
          {t("sidebar.noSessions")}
        </div>
      )}
      {!isCollapsed && sessionTree.length > 0 && (
        <div style={{ paddingLeft: 12 }}>
          {sessionTree.map((node) => (
            <SessionTreeItem
              key={node.session.id}
              node={node}
              selectedSessionId={selectedSessionId}
              runningSessionIds={runningSessionIds}
              unreadSessionIds={unreadSessionIds}
              pinnedSessionIds={pinnedSessionIds}
              onSelectSession={handleSelectSessionFromList}
              onTogglePinnedSession={togglePinnedSession}
              onRenamed={loadSessions}
              onSessionDeleted={handleSessionDeleted}
              onSessionArchived={handleSessionArchived}
              depth={0}
            />
          ))}
        </div>
      )}
      {!isCollapsed && showMore && (
        <button
          type="button"
          onClick={() => {
            setExpandedProjects((current) => {
              const next = new Set(current);
              if (next.has(project)) next.delete(project);
              else next.add(project);
              return next;
            });
          }}
          style={{
            display: "block",
            margin: "3px 0 3px 32px",
            padding: "5px 8px",
            border: "none",
            background: "transparent",
            color: "var(--text-muted)",
            cursor: "pointer",
            fontSize: 12,
            textAlign: "left",
          }}
        >
          {isExpanded ? t("sidebar.showLess") : t("sidebar.showMore")}
        </button>
      )}
    </section>
  );
}

/** The collapsed header of the temporary/system projects section. */
export function TemporaryProjectsRow({
  temporaryProjectsVisible,
  temporaryProjectCount,
  temporaryProjectActivity,
  setTemporaryProjectsOpen,
}: {
  temporaryProjectsVisible: boolean;
  temporaryProjectCount: number;
  temporaryProjectActivity: ProjectActivity;
  setTemporaryProjectsOpen: Dispatch<SetStateAction<boolean>>;
}) {
  const { t } = useI18n();
  return (
    <div className="navigator-project-group">
      <button
        type="button"
        className="navigator-project-row"
        aria-expanded={temporaryProjectsVisible}
        title={t("sidebar.temporaryProjects")}
        onClick={() => setTemporaryProjectsOpen((open) => !open)}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          width: "100%",
          minHeight: 34,
          padding: "0 6px 0 2px",
          border: "none",
          background: "transparent",
          color: "var(--text-muted)",
          cursor: "pointer",
          textAlign: "left",
          fontSize: "var(--seed-font-size-t2-static)",
          fontWeight: 600,
        }}
      >
        <span
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            width: 24,
            height: 28,
            flexShrink: 0,
            color: "var(--text-dim)",
          }}
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 12 12"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            style={{
              transform: temporaryProjectsVisible ? "rotate(0deg)" : "rotate(-90deg)",
              transition: "transform 0.12s",
            }}
          >
            <polyline points="2.5 4 6 7.5 9.5 4" />
          </svg>
        </span>
        <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {t("sidebar.temporaryProjects")}
        </span>
        <span style={{ color: "var(--text-muted)", fontFamily: "var(--font-mono)", fontSize: 11, flexShrink: 0 }}>
          {temporaryProjectCount}
        </span>
        {showProjectActivity(temporaryProjectActivity, t)}
      </button>
    </div>
  );
}
