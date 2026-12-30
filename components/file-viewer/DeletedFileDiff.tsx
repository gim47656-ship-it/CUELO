"use client";

import { useLayoutEffect, useRef } from "react";
import { useI18n } from "@/hooks/useI18n";
import { DiffView } from "./DiffView";
import { FileHeader } from "./FileHeader";
import { FileReadError } from "./FileReadError";
import { useFileDiff } from "./useTextFile";
import type { FileViewerProps } from "./types";

/**
 * The viewer of a file Git reports as deleted. Nothing exists on disk, so it reads only the Git diff: no content
 * read, watch, download, edit or mention. Mount it keyed by cwd and path so one target never shows another's result.
 */
export function DeletedFileDiff({ filePath, cwd, sourceSessionId, gitRefreshKey, viewStateStore, viewStateKey }: FileViewerProps) {
  const { t } = useI18n();
  const comparison = useFileDiff({ filePath, cwd, gitRefreshKey, deleted: true });
  const patch = !comparison.lastError && comparison.data?.status === "deleted" ? comparison.data.patch : null;
  const contentRef = useRef<HTMLDivElement | null>(null);
  const scrollRestoredRef = useRef(false);

  // The deck remounts the viewer when it is widened or restored; return to where this tab was being read.
  useLayoutEffect(() => {
    if (!patch || scrollRestoredRef.current || !contentRef.current) return;
    scrollRestoredRef.current = true;
    const scrollTop = viewStateKey ? viewStateStore?.get(viewStateKey)?.scrollTop : undefined;
    if (scrollTop) contentRef.current.scrollTop = scrollTop;
  }, [patch, viewStateKey, viewStateStore]);

  return (
    <div className="file-viewer-shell" tabIndex={-1} style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      <FileHeader filePath={filePath} cwd={cwd} sourceSessionId={sourceSessionId} meta={t("files.deleted")} watching={null} downloadable={false} />
      {patch ? (
        <div
          ref={contentRef}
          className="file-viewer-content"
          style={{ flex: 1, overflow: "auto", background: "var(--bg)" }}
          onScroll={(event) => {
            if (!viewStateStore || !viewStateKey) return;
            viewStateStore.set(viewStateKey, { ...viewStateStore.get(viewStateKey), scrollTop: event.currentTarget.scrollTop });
          }}
        >
          <DiffView patch={patch} />
        </div>
      ) : comparison.lastError ? (
        <FileReadError label={t("files.diffLoadFailed")} request={comparison} />
      ) : (
        <div role="status" aria-busy={comparison.loading}
          style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", padding: 16, color: "var(--text-muted)", fontSize: 13 }}>
          {comparison.loading ? t("i18n.loading") : t("files.deletedNoDiff")}
        </div>
      )}
    </div>
  );
}
