import type { FileLineRange, OpenFileHandler } from "@/lib/file-links";

export interface FileViewerProps {
  filePath: string;
  cwd?: string;
  /** Git reports the file as deleted: only its diff is read, never the file itself. */
  deleted?: boolean;
  sourceSessionId?: string | null;
  onOpenFile?: OpenFileHandler;
  onMentionLines?: (relativePath: string, startLine: number, endLine: number) => void;
  /** Insert this file's relative path into the chat input (@ mention). */
  onAtMention?: (relativePath: string, isDir: boolean) => void;
  /** Insert text at the chat input's cursor and return focus there (HTML 「이 요소 수정 요청」). */
  onInsertText?: (text: string) => void;
  gitRefreshKey?: number;
  initialDisplayMode?: DisplayMode;
  lineRequest?: FileLineRequest;
  /**
   * Per-tab memory that outlives this viewer. The deck remounts when it is
   * widened or restored, so the mode the user picked and the scroll position
   * live here, keyed by the open tab, instead of in component state.
   */
  viewStateStore?: FileViewStateStore;
  viewStateKey?: string;
}

export interface FileData {
  content: string;
  preview?: string;
  language: string;
  size: number;
}

export type DisplayMode = "source" | "preview" | "diff";

export interface FileLineRequest extends FileLineRange {
  id: number;
}

export interface FileViewState {
  /** Only a mode the user chose; automatic defaults are never stored. */
  mode?: DisplayMode;
  scrollTop?: number;
  /** A link-open position, separate from the user's remembered mode and scroll. Null means the user switched modes. */
  lineView?: { requestId: number; scrollTop: number | null };
}

export type FileViewStateStore = Map<string, FileViewState>;
