"use client";

import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { normalizeProjectKey } from "@/lib/project-ordering";
import { useI18n } from "@/hooks/useI18n";
import type { useProjectRegistry } from "./project-registry";

type ProjectRegistry = ReturnType<typeof useProjectRegistry>;

/**
 * The project rows' own state: hover, the actions menu, alias editing, and the registry writes (hide,
 * rename, reorder). The registry is the truth; a failed write leaves the row as it was.
 */
export function useProjectEditing({
  applyProjectRegistryUpdates,
  projectRegistryByKey,
  resetWorktreeMenu,
  selectedProjectKey,
  setSelectedCwd,
  setShowHiddenProjects,
  orderedProjectPaths,
  projectPaths,
  projectFilter,
}: {
  applyProjectRegistryUpdates: ProjectRegistry["applyProjectRegistryUpdates"];
  projectRegistryByKey: ReadonlyMap<string, ProjectRegistry["projectRegistry"]["projects"][number]>;
  resetWorktreeMenu: () => void;
  selectedProjectKey: string | null;
  setSelectedCwd: Dispatch<SetStateAction<string | null>>;
  setShowHiddenProjects: Dispatch<SetStateAction<boolean>>;
  orderedProjectPaths: string[];
  projectPaths: string[];
  projectFilter: string;
}) {
  const { t } = useI18n();
  const [hoveredProject, setHoveredProject] = useState<string | null>(null);
  const [projectMenuOpen, setProjectMenuOpen] = useState<string | null>(null);
  const [editingProjectAlias, setEditingProjectAlias] = useState<string | null>(null);
  const [projectAliasDraft, setProjectAliasDraft] = useState("");
  const [projectMutationError, setProjectMutationError] = useState<string | null>(null);
  const wtDropdownRef = useRef<HTMLDivElement>(null);
  const projectAliasInputRef = useRef<HTMLInputElement>(null);
  const projectAliasCancelRef = useRef(false);
  useEffect(() => {
    if (!editingProjectAlias) return;
    projectAliasInputRef.current?.select();
  }, [editingProjectAlias]);

  // Close the project actions menu on outside click.
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (wtDropdownRef.current && !wtDropdownRef.current.contains(e.target as Node)) {
        setProjectMenuOpen(null);
        resetWorktreeMenu();
        setHoveredProject(null);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [resetWorktreeMenu]);

  const resetProjectMenu = () => {
    setProjectMenuOpen(null);
    resetWorktreeMenu();
  };

  const handleProjectHidden = async (project: string, hidden: boolean) => {
    resetProjectMenu();
    try {
      await applyProjectRegistryUpdates([{ key: normalizeProjectKey(project), path: project, hidden }]);
      if (hidden && selectedProjectKey && selectedProjectKey === normalizeProjectKey(project)) {
        setSelectedCwd(null);
      }
      if (!hidden && !orderedProjectPaths.some((path) => (
        normalizeProjectKey(path) !== normalizeProjectKey(project)
        && projectRegistryByKey.get(normalizeProjectKey(path))?.hidden
      ))) {
        setShowHiddenProjects(false);
      }
    } catch {
      // Keep the current registry-backed row state when the update fails.
    }
  };

  const startProjectAliasEdit = (project: string) => {
    const alias = projectRegistryByKey.get(normalizeProjectKey(project))?.alias ?? "";
    projectAliasCancelRef.current = false;
    setProjectMutationError(null);
    setProjectAliasDraft(alias);
    setEditingProjectAlias(project);
    resetProjectMenu();
  };

  const commitProjectAliasEdit = async (project: string) => {
    if (projectAliasCancelRef.current) {
      projectAliasCancelRef.current = false;
      setEditingProjectAlias(null);
      return;
    }
    const alias = projectAliasDraft.trim();
    const currentAlias = projectRegistryByKey.get(normalizeProjectKey(project))?.alias ?? "";
    if (alias === currentAlias) {
      setEditingProjectAlias(null);
      return;
    }
    setProjectMutationError(null);
    try {
      await applyProjectRegistryUpdates([{
        key: normalizeProjectKey(project),
        path: project,
        alias: alias || null,
      }]);
      setEditingProjectAlias(null);
    } catch {
      setProjectMutationError(t("sidebar.projectUpdateFailed"));
    }
  };

  const handleMoveProject = async (project: string, delta: -1 | 1) => {
    if (projectFilter) return;
    const visibleIndex = projectPaths.indexOf(project);
    const targetIndex = visibleIndex + delta;
    if (visibleIndex < 0 || targetIndex < 0 || targetIndex >= projectPaths.length) return;

    const visibleProjects = new Set(projectPaths);
    const visibleSlots = orderedProjectPaths
      .map((path, index) => visibleProjects.has(path) ? index : -1)
      .filter((index) => index >= 0);
    const nextOrder = [...orderedProjectPaths];
    const sourceSlot = visibleSlots[visibleIndex];
    const targetSlot = visibleSlots[targetIndex];
    [nextOrder[sourceSlot], nextOrder[targetSlot]] = [nextOrder[targetSlot], nextOrder[sourceSlot]];
    resetProjectMenu();
    try {
      await applyProjectRegistryUpdates(nextOrder.map((path, order) => ({
        key: normalizeProjectKey(path),
        path,
        order,
      })));
    } catch {
      // Keep the current order when the update fails.
    }
  };

  return {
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
  };
}
