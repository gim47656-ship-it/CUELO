"use client";

import { useCallback, useReducer } from "react";
import { useWorkspaceRead } from "@/hooks/useWorkspaceRead";
import type { GitFileDiffResponse } from "@/lib/git-types";
import { getFileApiUrl } from "./file-api";
import type { FileData, FileViewerProps } from "./types";
import { useFileWatch } from "./useFileWatch";

async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null) as (T & { error?: unknown }) | null;
  if (typeof body?.error === "string" && body.error) throw new Error(body.error);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (!body || typeof body !== "object") throw new Error("Invalid file response");
  return body;
}

export function useFileDiff({ filePath, cwd, gitRefreshKey, deleted }: FileViewerProps, revision = 0) {
  const compare = useCallback(async (signal: AbortSignal) => {
    if (!cwd) return null;
    const query = new URLSearchParams({ cwd, path: filePath });
    if (!deleted) query.set("view", "worktree");
    const result = await readJson<GitFileDiffResponse>(await fetch(`/api/git/diff?${query}`, { cache: "no-store", signal }));
    if (result.supported === false) return null;
    if (result.supported !== true || !result.status || typeof result.patch !== "string" || !result.patch) {
      throw new Error("Invalid Git diff response");
    }
    return { status: result.status, patch: result.patch };
  }, [cwd, filePath, deleted]);
  return useWorkspaceRead(compare, !!cwd, `${gitRefreshKey}:${revision}`);
}

/** The viewer is keyed by the file and its access context. A save invalidates both reads;
 * a Git-only refresh must not restart the source request or the watcher. */
export function useTextFile({ filePath, cwd, sourceSessionId, gitRefreshKey }: FileViewerProps) {
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  const watching = useFileWatch(filePath, sourceSessionId, refresh);

  const read = useCallback(async (signal: AbortSignal) => {
    const response = await fetch(getFileApiUrl(filePath, "read", sourceSessionId), {
      headers: { "X-Cuelo-Preview-Origin": window.location.origin },
      cache: "no-store", signal,
    });
    const data = await readJson<FileData>(response);
    if (typeof data.content !== "string" || typeof data.language !== "string" || !Number.isFinite(data.size)) {
      throw new Error("Invalid file response");
    }
    return data;
  }, [filePath, sourceSessionId]);
  const source = useWorkspaceRead(read, true, revision);
  const comparison = useFileDiff({ filePath, cwd, gitRefreshKey }, revision);
  return { source, comparison, watching };
}
