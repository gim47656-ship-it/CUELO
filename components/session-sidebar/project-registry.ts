// The server-side project registry (alias, order, hidden) as the sidebar reads and patches it.

import { useCallback, useEffect, useRef, useState } from "react";
import { normalizeProjectKey } from "@/lib/project-ordering";
import type { ProjectRegistryFile, ProjectRegistryUpdate } from "@/lib/project-registry";

// Superseded by the server-side project registry. Kept only to migrate the
// client-only list of projects a user had removed from the sidebar.
const LEGACY_REMOVED_PROJECTS_STORAGE_KEY = "omp-web:removed-projects";
const PROJECT_REGISTRY_UPDATE_BATCH_SIZE = 500;

async function patchProjectRegistry(updates: readonly ProjectRegistryUpdate[]): Promise<void> {
  const response = await fetch("/api/projects", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ updates }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
}

export function useProjectRegistry(refreshKey: number | undefined) {
  const [projectRegistry, setProjectRegistry] = useState<ProjectRegistryFile>({ version: 1, projects: [] });
  const [projectRegistryLoaded, setProjectRegistryLoaded] = useState(false);
  const [projectMutationBusy, setProjectMutationBusy] = useState(false);
  const projectMutationBusyRef = useRef(false);

  const loadProjectRegistry = useCallback(async () => {
    try {
      const response = await fetch("/api/projects", {
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      setProjectRegistry(await response.json() as ProjectRegistryFile);
    } catch {
      // Registry failures are fail-open: keep every discovered project visible
      // with the existing activity-based ordering.
      setProjectRegistry({ version: 1, projects: [] });
    } finally {
      setProjectRegistryLoaded(true);
    }
  }, []);

  useEffect(() => {
    void loadProjectRegistry();
  }, [loadProjectRegistry, refreshKey]);

  // The legacy "remove from sidebar" list lived only in localStorage. Fold it
  // into hidden registry entries once so previously removed projects stay out
  // of the sidebar, then drop the client-only key. A failed PATCH keeps the key
  // so the migration retries on the next mount.
  useEffect(() => {
    if (typeof window === "undefined") return;
    let raw: string | null = null;
    try {
      raw = window.localStorage.getItem(LEGACY_REMOVED_PROJECTS_STORAGE_KEY);
    } catch {
      return;
    }
    if (!raw) return;
    let legacyKeys: string[] = [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) legacyKeys = parsed.filter((value): value is string => typeof value === "string");
    } catch {
      legacyKeys = [];
    }
    void (async () => {
      try {
        for (
          let index = 0;
          index < legacyKeys.length;
          index += PROJECT_REGISTRY_UPDATE_BATCH_SIZE
        ) {
          const batch = legacyKeys.slice(index, index + PROJECT_REGISTRY_UPDATE_BATCH_SIZE);
          await patchProjectRegistry(batch.map((path) => ({
            key: normalizeProjectKey(path),
            path,
            hidden: true,
          })));
        }
      } catch {
        return;
      }
      try {
        window.localStorage.removeItem(LEGACY_REMOVED_PROJECTS_STORAGE_KEY);
      } catch {
        // A cleared-but-unwritable store simply retries next mount.
      }
      await loadProjectRegistry();
    })();
  }, [loadProjectRegistry]);

  const applyProjectRegistryUpdates = useCallback(async (
    updates: readonly ProjectRegistryUpdate[],
  ): Promise<void> => {
    if (projectMutationBusyRef.current) throw new Error("Project update in progress");
    projectMutationBusyRef.current = true;
    setProjectMutationBusy(true);
    try {
      await patchProjectRegistry(updates);
      await loadProjectRegistry();
    } finally {
      projectMutationBusyRef.current = false;
      setProjectMutationBusy(false);
    }
  }, [loadProjectRegistry]);

  return { projectRegistry, projectRegistryLoaded, projectMutationBusy, applyProjectRegistryUpdates };
}
