"use client";

import { useCallback, useState, type Dispatch, type SetStateAction } from "react";
import { normalizeProjectKey } from "@/lib/project-ordering";
import { useI18n } from "@/hooks/useI18n";
import type { useProjectRegistry } from "./project-registry";

type ProjectRegistry = ReturnType<typeof useProjectRegistry>;

/** 「프로젝트 추가」: the folder picker's open state and validation of the chosen path before it becomes the cwd. */
export function useCustomProjectPath({
  projectRegistry,
  applyProjectRegistryUpdates,
  setSelectedCwd,
}: {
  projectRegistry: ProjectRegistry["projectRegistry"];
  applyProjectRegistryUpdates: ProjectRegistry["applyProjectRegistryUpdates"];
  setSelectedCwd: Dispatch<SetStateAction<string | null>>;
}) {
  const { t } = useI18n();
  const [customPathOpen, setCustomPathOpen] = useState(false);
  const [customPathError, setCustomPathError] = useState<string | null>(null);
  const [customPathValidating, setCustomPathValidating] = useState(false);

  const commitCustomPath = useCallback(async (candidate: string) => {
    const path = candidate.trim();
    if (!path || customPathValidating) return;

    setCustomPathValidating(true);
    setCustomPathError(null);
    try {
      const res = await fetch("/api/cwd/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: path }),
      });
      const data = await res.json().catch(() => ({})) as { cwd?: string; error?: string };
      if (!res.ok || data.error) {
        setCustomPathError(data.error ?? t("workspace.unable"));
        return;
      }
      const selectedPath = data.cwd ?? path;
      const projectKey = normalizeProjectKey(selectedPath);
      const registryEntry = projectRegistry.projects.find((entry) => entry.key === projectKey);
      if (registryEntry?.hidden === true) {
        try {
          await applyProjectRegistryUpdates([{
            key: projectKey,
            path: selectedPath,
            hidden: false,
          }]);
        } catch {
          // Displaying a validated project must not depend on metadata storage.
        }
      }
      setSelectedCwd(selectedPath);
      setCustomPathOpen(false);
    } catch {
      setCustomPathError(t("workspace.unable"));
    } finally {
      setCustomPathValidating(false);
    }
  }, [applyProjectRegistryUpdates, customPathValidating, projectRegistry.projects, setSelectedCwd, t]);

  const handleCustomPathClick = useCallback(() => {
    setCustomPathOpen(true);
    setCustomPathError(null);
  }, []);

  const cancelCustomPath = useCallback(() => {
    setCustomPathOpen(false);
    setCustomPathError(null);
  }, []);

  return { customPathOpen, customPathError, customPathValidating, commitCustomPath, handleCustomPathClick, cancelCustomPath };
}
