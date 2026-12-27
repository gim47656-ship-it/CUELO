"use client";

import { useCallback, useRef, useState } from "react";
import type { FileLineRequest, FileViewStateStore } from "../FileViewer";
import { TabBar, type Tab } from "../TabBar";
import { lazyView } from "./lazy-view";
import { getFileName } from "@/lib/file-paths";
import type { FileLineRange, OpenFileHandler } from "@/lib/file-links";
import type { SessionInfo } from "@/lib/types";
import type { WorkspaceLayoutState, WorkspaceViewId } from "@/lib/workspace-layout";
import type { SetState, WorkspaceLayoutDispatch } from "./types";

const FileViewer = lazyView(async () => (await import("../FileViewer")).FileViewer);
const FileDocShortcuts = lazyView(async () => (await import("../workspace/FileDocShortcuts")).FileDocShortcuts);
const ProjectOverview = lazyView(async () => (await import("../workspace/ProjectOverview")).ProjectOverview);

/** The inspector's open file tabs: which files are open, the active one, and each tab's kept view. */
export function useFileTabs({
  dispatchWorkspaceLayout,
  setActiveTopPanel,
  isCompactWorkspace,
  setCompactDrawerOpen,
  selectWorkspaceView,
  workspaceLayout,
}: {
  dispatchWorkspaceLayout: WorkspaceLayoutDispatch;
  setActiveTopPanel: SetState<"branches" | "system" | "session" | null>;
  isCompactWorkspace: boolean;
  setCompactDrawerOpen: (open: boolean) => void;
  selectWorkspaceView: (view: WorkspaceViewId, restoreFocus?: boolean) => void;
  workspaceLayout: WorkspaceLayoutState;
}) {
  // File tabs are rendered in the AuxiliaryDeck's existing FileViewer slot.
  const fileLineRequestId = useRef(0);
  // `viewerMount` changes when a plain open leaves a ranged view, so the viewer remounts and restores
  // the tab's own mode and scroll exactly as a plain open does.
  const [fileTabs, setFileTabs] = useState<(Tab & { lineRequest?: FileLineRequest; viewerMount?: number })[]>([]);
  const [activeFileTabId, setActiveFileTabId] = useState<string | null>(null);
  // 파일 탭마다 고른 보기(원본·미리보기·비교)와 스크롤. 넓게 보기로 덱이 다시 마운트돼도 이어진다.
  const [fileViewStates] = useState<FileViewStateStore>(() => new Map());

  const handleOpenFile = useCallback((
    filePath: string,
    fileName: string,
    options?: { sourceSessionId?: string | null; modeHint?: "diff"; lines?: FileLineRange },
  ) => {
    const sourceSessionId = options?.sourceSessionId;
    const modeHint = options?.modeHint;
    const lineRequest = options?.lines ? { id: ++fileLineRequestId.current, ...options.lines } : undefined;
    const tabId = `file:${filePath}`;
    // 비교로 열어 달라는 요청은 그 탭에서 전에 고른 보기보다 앞선다.
    if (modeHint) fileViewStates.delete(tabId);
    setFileTabs((prev) => {
      const existing = prev.find((t) => t.id === tabId);
      if (!existing) {
        return [...prev, {
          id: tabId,
          label: fileName,
          filePath,
          sourceSessionId,
          initialDisplayMode: modeHint,
          lineRequest,
        }];
      }
      const sourceUnchanged = !sourceSessionId || existing.sourceSessionId === sourceSessionId;
      const modeUnchanged = !modeHint || existing.initialDisplayMode === modeHint;
      if (sourceUnchanged && modeUnchanged && !lineRequest && !existing.lineRequest) return prev;
      return prev.map((t) => t.id === tabId ? {
        ...t,
        sourceSessionId: sourceSessionId || t.sourceSessionId,
        initialDisplayMode: modeHint ?? t.initialDisplayMode,
        lineRequest,
        viewerMount: !lineRequest && t.lineRequest ? (t.viewerMount ?? 0) + 1 : t.viewerMount,
      } : t);
    });
    setActiveFileTabId(tabId);
    dispatchWorkspaceLayout({ type: "select-view", view: "files" });
    setActiveTopPanel(null);
    if (isCompactWorkspace) setCompactDrawerOpen(false);
  }, [dispatchWorkspaceLayout, fileViewStates, isCompactWorkspace, setActiveTopPanel, setCompactDrawerOpen]);

  const handleCloseFileTab = useCallback((tabId: string) => {
    fileViewStates.delete(tabId);
    const remaining = fileTabs.filter((tab) => tab.id !== tabId);
    setFileTabs(remaining);
    setActiveFileTabId((current) => {
      if (current !== tabId) return current;
      return remaining.length > 0 ? remaining[remaining.length - 1].id : null;
    });
    if (remaining.length === 0 && workspaceLayout.activeView === "files") {
      selectWorkspaceView("chat", true);
    }
  }, [fileTabs, fileViewStates, selectWorkspaceView, workspaceLayout.activeView]);
  const activeFileTab = fileTabs.find((tab) => tab.id === activeFileTabId) ?? null;
  return {
    fileTabs,
    setFileTabs,
    activeFileTabId,
    setActiveFileTabId,
    fileViewStates,
    handleOpenFile,
    handleCloseFileTab,
    activeFileTab,
  };
}

export type FileTabState = ReturnType<typeof useFileTabs>;

/** The inspector's 파일 view: the tab strip, the active file, or the project overview when none is open. */
export function WorkspaceFileView({
  tabs: { fileTabs, activeFileTabId, setActiveFileTabId, handleCloseFileTab, activeFileTab, fileViewStates, handleOpenFile },
  activeCwd,
  gitRefreshKey,
  visible,
  handleFileLineMention,
  handleAtMention,
  insertIntoComposer,
  wideShell,
  overviewCwd,
  handleOpenLinkedFile,
  selectedSession,
}: {
  tabs: FileTabState;
  activeCwd: string | null;
  gitRefreshKey: number;
  visible: boolean;
  handleFileLineMention: (relativePath: string, startLine: number, endLine: number) => void;
  handleAtMention: (relativePath: string, isDir: boolean) => void;
  insertIntoComposer: (text: string) => void;
  wideShell: boolean;
  overviewCwd: string | null;
  handleOpenLinkedFile: OpenFileHandler;
  selectedSession: SessionInfo | null;
}) {
  return (
    <div id="workspace-file-view" className="workspace-file-view">
      <div className="workspace-file-tabs">
        <TabBar
          tabs={fileTabs}
          activeTabId={activeFileTabId ?? ""}
          onSelectTab={setActiveFileTabId}
          onCloseTab={handleCloseFileTab}
        />
      </div>
      <div className="workspace-file-content">
        {activeFileTab?.filePath ? (
          <FileViewer
            key={`${activeFileTab.id}#${activeFileTab.viewerMount ?? 0}`}
            filePath={activeFileTab.filePath}
            cwd={activeCwd ?? undefined}
            sourceSessionId={activeFileTab.sourceSessionId}
            gitRefreshKey={gitRefreshKey}
            initialDisplayMode={activeFileTab.initialDisplayMode}
            lineRequest={activeFileTab.lineRequest}
            viewStateStore={fileViewStates}
            viewStateKey={activeFileTab.id}
            onMentionLines={handleFileLineMention}
            onAtMention={handleAtMention}
            onInsertText={insertIntoComposer}
            onOpenFile={(filePath, lines) => handleOpenFile(
              filePath,
              getFileName(filePath),
              { sourceSessionId: activeFileTab.sourceSessionId, lines },
            )}
          />
        ) : (
          <div className="workspace-file-empty" data-overview={wideShell && overviewCwd ? "true" : undefined}>
            {wideShell && overviewCwd && (
              <ProjectOverview
                cwd={overviewCwd}
                visible={visible}
                gitRefreshKey={gitRefreshKey}
                onOpenFile={handleOpenLinkedFile}
                onOpenChange={(path) => handleOpenFile(path, getFileName(path), { modeHint: "diff", sourceSessionId: selectedSession?.id })}
              />
            )}
            <FileDocShortcuts cwd={selectedSession?.cwd ?? activeCwd} onOpenFile={handleOpenLinkedFile} />
          </div>
        )}
      </div>
    </div>
  );
}
