"use client";

import { isAudioPath, isDocumentPreviewPath, isImagePath, isVideoPath } from "@/lib/file-types";
import { AudioViewer, DocumentViewer, ImageViewer, VideoViewer } from "./file-viewer/MediaViewers";
import { TextFileViewer } from "./file-viewer/TextFileViewer";
import type { FileViewerProps } from "./file-viewer/types";

export type { DisplayMode, FileLineRequest, FileViewState, FileViewStateStore } from "./file-viewer/types";

export function FileViewer(props: FileViewerProps) {
  const { filePath, cwd, sourceSessionId } = props;
  if (isImagePath(filePath)) {
    return <ImageViewer filePath={filePath} cwd={cwd} sourceSessionId={sourceSessionId} />;
  }
  if (isAudioPath(filePath)) {
    return <AudioViewer filePath={filePath} cwd={cwd} sourceSessionId={sourceSessionId} />;
  }
  if (isVideoPath(filePath)) {
    return <VideoViewer filePath={filePath} cwd={cwd} sourceSessionId={sourceSessionId} />;
  }
  if (isDocumentPreviewPath(filePath)) {
    return <DocumentViewer filePath={filePath} cwd={cwd} sourceSessionId={sourceSessionId} />;
  }
  return <TextFileViewer {...props} />;
}
