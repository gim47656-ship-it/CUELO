"use client";

import { useCallback, useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { DOCX_PREVIEW_MAX_BYTES, getFileExt } from "@/lib/file-types";
import { getFileName } from "@/lib/file-paths";
import { FileHeader } from "./FileHeader";
import { formatSize, getFileApiUrl } from "./file-api";
import { useFileWatch } from "./useFileWatch";
import type { FileViewerProps } from "./types";

function fileSize(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function useMediaSource({ filePath, sourceSessionId }: FileViewerProps, resetDetails?: () => void) {
  const [revision, setRevision] = useState(0);
  const [size, setSize] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const watching = useFileWatch(filePath, sourceSessionId, event => {
    let bytes: unknown;
    try {
      bytes = JSON.parse(event.data)?.size;
    } catch { /* A change without a size still invalidates the preview. */ }
    setSize(fileSize(bytes));
    setError(null);
    resetDetails?.();
    setRevision(current => current + 1);
  });
  const ext = getFileExt(filePath);
  const src = getFileApiUrl(filePath, ext === "docx" ? "preview" : "read", sourceSessionId, revision ? { v: revision } : undefined);
  return { ext, src, watching, size, error, setError };
}

type FileMeta = { size: number | null; error?: string };

/** Video and document previews need the initial size. A later save supplies its
 * own size, which takes precedence even if the original response is delayed. */
function useFileMeta({ filePath, sourceSessionId }: FileViewerProps, savedSize: number | null): FileMeta {
  const [initial, setInitial] = useState<FileMeta>({ size: null });
  useEffect(() => {
    if (savedSize !== null) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function read() {
      try {
        const response = await fetch(getFileApiUrl(filePath, "meta", sourceSessionId), { cache: "no-store", signal });
        const data: { size?: unknown; error?: unknown } | null = await response.json();
        if (signal.aborted) return;
        const size = fileSize(data?.size);
        if (response.ok && size !== null) setInitial({ size });
        else {
          const reason = response.ok ? "Invalid file size" : `HTTP ${response.status}`;
          setInitial({ size: null, error: typeof data?.error === "string" && data.error ? data.error : reason });
        }
      } catch (error) {
        if (!signal.aborted) setInitial({ size: null, error: String(error) });
      }
    }
    void read();
    return () => controller.abort();
  }, [filePath, sourceSessionId, savedSize]);
  return savedSize === null ? initial : { size: savedSize };
}

export function ImageViewer(props: FileViewerProps) {
  const { filePath, cwd, sourceSessionId } = props;
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const { ext, src, watching, size, error, setError } = useMediaSource(props, () => setNaturalSize(null));
  const formatSizeStr = size != null ? formatSize(size) : null;
  // React can set img.src once before a suspended view is visible and again at
  // commit. Start the request on attachment, without waiting for lazy loading.
  const loadImage = useCallback((image: HTMLImageElement | null) => {
    if (image && image.getAttribute("src") !== src) image.src = src;
  }, [src]);

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      <FileHeader
        filePath={filePath}
        cwd={cwd}
        sourceSessionId={sourceSessionId}
        watching={watching}
        meta={[ext || "image", naturalSize ? `${naturalSize.w} × ${naturalSize.h}` : null, formatSizeStr].filter(Boolean).join(" · ")}
      />
      <div
        style={{
          flex: 1,
          overflow: "auto",
          background: "var(--bg-panel)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 16,
          backgroundImage:
            "linear-gradient(45deg, var(--bg) 25%, transparent 25%), linear-gradient(-45deg, var(--bg) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, var(--bg) 75%), linear-gradient(-45deg, transparent 75%, var(--bg) 75%)",
          backgroundSize: "16px 16px",
          backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0px",
        }}
      >
        {error ? (
          <div style={{ color: "var(--danger)", fontSize: 13 }}>{error}</div>
        ) : (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            key={src}
            ref={loadImage}
            alt={filePath}
            onLoad={(e) => {
              const img = e.currentTarget;
              setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
            }}
            onError={() => setError("Failed to load image")}
            style={{
              maxWidth: "100%",
              maxHeight: "100%",
              objectFit: "contain",
            }}
          />
        )}
      </div>
    </div>
  );
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds)) return "";
  const totalSeconds = Math.round(seconds);
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function AudioViewer(props: FileViewerProps) {
  const { filePath, cwd, sourceSessionId } = props;
  const [duration, setDuration] = useState<number | null>(null);
  const { ext, src, watching, size, error, setError } = useMediaSource(props, () => setDuration(null));

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      <FileHeader
        filePath={filePath}
        cwd={cwd}
        sourceSessionId={sourceSessionId}
        watching={watching}
        meta={[ext || "audio", duration != null ? formatDuration(duration) : null, size != null ? formatSize(size) : null].filter(Boolean).join(" · ")}
      />
      <div
        style={{
          flex: 1,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
          background: "var(--bg-panel)",
        }}
      >
        <div style={{ width: "min(680px, 100%)" }}>
          {error && (
            <div style={{ color: "var(--danger)", fontSize: 13, marginBottom: 12, textAlign: "center" }}>
              {error}
            </div>
          )}
          <audio
            key={src}
            controls
            preload="metadata"
            src={src}
            onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
            onError={() => setError("Failed to load audio")}
            style={{ width: "100%" }}
          />
        </div>
      </div>
    </div>
  );
}

export function VideoViewer(props: FileViewerProps) {
  const { filePath, cwd, sourceSessionId } = props;
  const [duration, setDuration] = useState<number | null>(null);
  const [videoSize, setVideoSize] = useState<{ w: number; h: number } | null>(null);
  const { ext, src, watching, size: savedSize, error, setError } = useMediaSource(props, () => {
    setDuration(null);
    setVideoSize(null);
  });
  // A missing size does not prevent the player from loading its own metadata.
  const { size } = useFileMeta(props, savedSize);

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      <FileHeader
        filePath={filePath}
        cwd={cwd}
        sourceSessionId={sourceSessionId}
        watching={watching}
        meta={[
          ext || "video",
          videoSize ? `${videoSize.w} × ${videoSize.h}` : null,
          duration != null ? formatDuration(duration) : null,
          size != null ? formatSize(size) : null,
        ].filter(Boolean).join(" · ")}
      />
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 12,
          padding: 16,
          background: "var(--bg-panel)",
        }}
      >
        {error && <div style={{ color: "var(--danger)", fontSize: 13, textAlign: "center" }}>{error}</div>}
        <video
          key={src}
          controls
          preload="metadata"
          playsInline
          src={src}
          onLoadedMetadata={(e) => {
            const video = e.currentTarget;
            setDuration(video.duration);
            if (video.videoWidth && video.videoHeight) setVideoSize({ w: video.videoWidth, h: video.videoHeight });
          }}
          onError={() => setError("Failed to load video")}
          style={{ maxWidth: "100%", maxHeight: "100%", minHeight: 0, background: "#000" }}
        />
      </div>
    </div>
  );
}

export function DocumentViewer(props: FileViewerProps) {
  const { filePath, cwd, sourceSessionId } = props;
  const { t } = useI18n();
  const { ext, src: previewUrl, watching, size: savedSize } = useMediaSource(props);
  const { size, error: metaError } = useFileMeta(props, savedSize);
  const isPdf = ext === "pdf";
  const error = !isPdf && size !== null && size > DOCX_PREVIEW_MAX_BYTES
    ? "DOCX too large for preview (>10MB)"
    : metaError;

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      <FileHeader
        filePath={filePath}
        cwd={cwd}
        sourceSessionId={sourceSessionId}
        watching={watching}
        meta={[ext === "docx" ? "docx preview" : "pdf", size != null ? formatSize(size) : null].filter(Boolean).join(" · ")}
      />
      <div style={{ flex: 1, minHeight: 0, background: "var(--bg-panel)" }}>
        {error ? (
          <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", padding: 24, color: "var(--danger)", fontSize: 13, textAlign: "center" }}>
            {error}
          </div>
        ) : !isPdf && size === null ? (
          <div role="status">{t("i18n.loading")}</div>
        ) : (
          <iframe
            key={previewUrl}
            src={previewUrl}
            sandbox={isPdf ? undefined : "allow-same-origin"}
            title={t("i18n.previewFile", { file: getFileName(filePath) })}
            style={{ width: "100%", height: "100%", background: isPdf ? "var(--bg)" : "var(--bg-raised)" }}
          />
        )}
      </div>
    </div>
  );
}
