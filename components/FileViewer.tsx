"use client";

import { isAudioPath, isDocumentPreviewPath, isImagePath, isVideoPath } from "@/lib/file-types";
import { AudioViewer, DocumentViewer, ImageViewer, VideoViewer } from "./file-viewer/MediaViewers";
import { DeletedFileDiff } from "./file-viewer/DeletedFileDiff";
import { TextFileViewer } from "./file-viewer/TextFileViewer";
import type { FileViewerProps } from "./file-viewer/types";

export type { DisplayMode, FileLineRequest, FileViewState, FileViewStateStore } from "./file-viewer/types";

export function FileViewer(props: FileViewerProps) {
  const { filePath, cwd, sourceSessionId, deleted } = props;
  // Nothing is left on disk to preview, whatever the extension says.
  if (deleted) {
    return <DeletedFileDiff key={`${cwd}\0${filePath}`} {...props} />;
  }
  const Viewer = isImagePath(filePath) ? ImageViewer
    : isAudioPath(filePath) ? AudioViewer
    : isVideoPath(filePath) ? VideoViewer
    : isDocumentPreviewPath(filePath) ? DocumentViewer
    : TextFileViewer;
  return <Viewer key={`${cwd}\0${filePath}\0${sourceSessionId ?? ""}`} {...props} />;
}
