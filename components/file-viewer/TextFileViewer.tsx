"use client";

import { useEffect, useLayoutEffect, useState, useRef, useCallback } from "react";
import { useTheme } from "@/hooks/useTheme";
import { useI18n } from "@/hooks/useI18n";
import type { GitFileDiffResponse } from "@/lib/git-types";
import { getRelativeFilePath } from "@/lib/file-paths";
import { buildAtMentionText, buildFileLineMentionText } from "@/lib/file-fuzzy";
import { buildElementLocatorText, findStartTagLine, type PickedElement } from "@/lib/html-element-pick";
import { HtmlElementPicker } from "../HtmlElementPicker";
import { DiffView } from "./DiffView";
import { formatSize, getFileApiUrl } from "./file-api";
import { FileHeader, MentionIcon, PICK_ICON, WRAP_ICON } from "./FileHeader";
import { MarkdownPreview } from "./MarkdownPreview";
import { getSelectedSourceLineRange, SourceView, type SelectedLineRange } from "./SourceView";
import type { DisplayMode, FileData, FileViewerProps, FileViewState } from "./types";

const DISPLAY_MODE_LABELS: Record<DisplayMode, string> = {
  source: "Source",
  preview: "Preview",
  diff: "Diff",
};


export function TextFileViewer({ filePath, cwd, sourceSessionId, onOpenFile, onMentionLines, onAtMention, onInsertText, gitRefreshKey, initialDisplayMode, lineRequest, viewStateStore, viewStateKey }: FileViewerProps) {
  const { isDark } = useTheme();
  const { t } = useI18n();
  // 사용자가 고른 보기와 스크롤. 넓게 보기로 덱이 다시 마운트돼도 탭 단위 저장소에서 이어 받는다.
  const viewState = viewStateKey ? viewStateStore?.get(viewStateKey) : undefined;
  const rememberViewState = useCallback((patch: FileViewState) => {
    if (!viewStateStore || !viewStateKey) return;
    viewStateStore.set(viewStateKey, { ...viewStateStore.get(viewStateKey), ...patch });
  }, [viewStateKey, viewStateStore]);
  const rememberedMode = viewState?.mode;
  const lineView = viewState?.lineView;
  const savedLineView = lineView && lineView.requestId === lineRequest?.id ? lineView : undefined;
  const [dismissedLineRequestId, setDismissedLineRequestId] = useState(
    savedLineView?.scrollTop === null ? savedLineView.requestId : undefined,
  );
  const linkedSource = lineRequest !== undefined && dismissedLineRequestId !== lineRequest.id;
  const appliedLineRequestId = useRef(savedLineView?.requestId);
  const [data, setData] = useState<(FileData & { sourceSessionId: FileViewerProps["sourceSessionId"] }) | null>(null);
  const [gitDiff, setGitDiff] = useState<GitFileDiffResponse | null>(null);
  const [gitDiffLoading, setGitDiffLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [displayMode, setDisplayMode] = useState<DisplayMode>("source");
  const [wrapLines, setWrapLines] = useState(false);
  // HTML 미리보기 「요소 지정」. 켜면 미리보기를 고르기 스크립트와 함께 다시 그린다.
  const [pickingElement, setPickingElement] = useState(false);
  const stopPicking = useCallback(() => setPickingElement(false), []);
  const [watching, setWatching] = useState(false);
  const esRef = useRef<EventSource | null>(null);
  const gitDiffRequestRef = useRef(0);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [selectedLineRange, setSelectedLineRange] = useState<SelectedLineRange | null>(null);

  const fetchContent = useCallback((filePath: string) => {
    return fetch(getFileApiUrl(filePath, "read", sourceSessionId), {
      headers: { "X-Cuelo-Preview-Origin": window.location.origin },
    })
      .then((r) => r.json())
      .then((d: FileData & { error?: string }) => {
        if (d.error) {
          setError(d.error);
          return null;
        }
        setError(null);
        setData({ ...d, sourceSessionId });
        return d;
      })
      .catch((e) => {
        setError(String(e));
        return null;
      });
  }, [sourceSessionId]);

  const fetchGitDiff = useCallback(async (targetPath: string) => {
    const requestId = ++gitDiffRequestRef.current;
    setGitDiffLoading(true);
    if (!cwd) {
      setGitDiff(null);
      setGitDiffLoading(false);
      return;
    }

    try {
      const params = new URLSearchParams({ cwd, path: targetPath });
      const response = await fetch(`/api/git/diff?${params.toString()}`);
      const next = await response.json() as GitFileDiffResponse & { error?: string };
      if (requestId !== gitDiffRequestRef.current) return;
      setGitDiff(response.ok && next.supported && typeof next.patch === "string" ? next : null);
    } catch {
      if (requestId === gitDiffRequestRef.current) setGitDiff(null);
    } finally {
      if (requestId === gitDiffRequestRef.current) setGitDiffLoading(false);
    }
  }, [cwd]);

  // Initial load + SSE watch setup
  useEffect(() => {
    setLoading(true);
    setError(null);
    setData(null);
    setGitDiff(null);
    setDisplayMode("source");
    setWrapLines(false);
    setWatching(false);

    if (esRef.current) {
      esRef.current.close();
      esRef.current = null;
    }

    fetchContent(filePath).finally(() => setLoading(false));

    // Set up SSE watch
    const es = new EventSource(getFileApiUrl(filePath, "watch", sourceSessionId));
    esRef.current = es;

    es.addEventListener("connected", () => {
      setWatching(true);
    });

    es.addEventListener("change", () => {
      void fetchContent(filePath);
      void fetchGitDiff(filePath);
    });

    es.addEventListener("error", () => {
      setWatching(false);
    });

    es.onerror = () => {
      setWatching(false);
    };

    return () => {
      es.close();
      esRef.current = null;
    };
  }, [filePath, fetchContent, fetchGitDiff, sourceSessionId]);

  useEffect(() => {
    void fetchGitDiff(filePath);
  }, [fetchGitDiff, filePath, gitRefreshKey]);

  useEffect(() => {
    // HTML gets the same rendered-first treatment as markdown: a generated page
    // is usually more useful viewed than read as source. Both have a preview
    // mode already; the source tab stays one click away. A mode the user picked
    // for this tab wins over that default; a remembered diff waits for the diff.
    const previewable = data?.language === "markdown" || data?.language === "html";
    if (rememberedMode) {
      if (rememberedMode === "preview" && previewable) setDisplayMode("preview");
      return;
    }
    if (previewable && initialDisplayMode !== "diff") {
      setDisplayMode("preview");
    }
  }, [data?.language, initialDisplayMode, rememberedMode]);

  const hasGitDiff = gitDiff?.supported === true && typeof gitDiff.patch === "string";
  const isDeletedDiff = hasGitDiff && gitDiff.status === "deleted";
  const effectiveDisplayMode = isDeletedDiff ? "diff" : linkedSource ? "source" : displayMode;

  useEffect(() => {
    if (!hasGitDiff && displayMode === "diff") setDisplayMode("source");
  }, [displayMode, hasGitDiff]);

  useEffect(() => {
    if (!isDeletedDiff || !esRef.current) return;
    esRef.current.close();
    esRef.current = null;
    setWatching(false);
  }, [isDeletedDiff]);

  // Opened from the Changes list (initialDisplayMode === "diff"): switch to the
  // diff view once the git diff has resolved. We do this after the diff loads
  // rather than at mount so files without a diff never flash an empty diff view.
  const autoDiffAppliedRef = useRef(false);
  useEffect(() => {
    autoDiffAppliedRef.current = false;
  }, [filePath]);
  useEffect(() => {
    const wantsDiff = rememberedMode ? rememberedMode === "diff" : initialDisplayMode === "diff";
    if (wantsDiff && hasGitDiff && !autoDiffAppliedRef.current) {
      autoDiffAppliedRef.current = true;
      setDisplayMode("diff");
    }
  }, [initialDisplayMode, hasGitDiff, rememberedMode]);

  // 이 탭에서 읽던 자리로 돌아간다. 기억한 보기가 적용된 뒤 한 번만 맞춘다.
  const scrollRestoredRef = useRef(false);
  useEffect(() => {
    scrollRestoredRef.current = false;
  }, [viewStateKey]);
  const rememberedScrollTop = linkedSource ? savedLineView?.scrollTop : viewState?.scrollTop;
  useEffect(() => {
    if (scrollRestoredRef.current || !data) return;
    if (!rememberedScrollTop) {
      scrollRestoredRef.current = true;
      return;
    }
    if (!linkedSource && rememberedMode && displayMode !== rememberedMode) return;
    // 같은 커밋에서 미리보기 자동 전환 같은 보기 변경이 이 프레임을 취소할 수 있다. 실제로 맞춘 뒤에만 끝낸다.
    const frame = requestAnimationFrame(() => {
      const content = contentRef.current;
      if (!content) return;
      content.scrollTop = rememberedScrollTop;
      scrollRestoredRef.current = true;
    });
    return () => cancelAnimationFrame(frame);
  }, [data, displayMode, linkedSource, rememberedMode, rememberedScrollTop]);

  // Decorate the committed rows without re-running the memoized syntax highlighter.
  useLayoutEffect(() => {
    if (!lineRequest || loading || error || effectiveDisplayMode !== "source") return;
    if (!data || data.sourceSessionId !== sourceSessionId) return;
    const content = contentRef.current;
    const code = content?.querySelector(".file-source-view > code");
    if (!content || !code) return;
    const rows = code.children;
    const first = lineRequest.startLine - 1;
    const end = Math.min(lineRequest.endLine, rows.length);
    for (let index = first; index < end; index++) {
      rows[index].setAttribute("data-line-link-highlight", "");
    }
    const target = appliedLineRequestId.current !== lineRequest.id
      ? rows[Math.min(first, rows.length - 1)]
      : undefined;
    let visibilityObserver: ResizeObserver | undefined;
    const jumpToLine = () => {
      if (!target || !content.clientHeight) return;
      visibilityObserver?.disconnect();
      const rowTop = target.getBoundingClientRect().top;
      const viewportTop = content.getBoundingClientRect().top + content.clientTop;
      content.scrollTop += rowTop - viewportTop - 24;
      appliedLineRequestId.current = lineRequest.id;
      rememberViewState({ lineView: { requestId: lineRequest.id, scrollTop: content.scrollTop } });
    };
    if (target) {
      if (content.clientHeight) jumpToLine();
      else {
        // Inspector tab panels can be mounted while hidden.
        visibilityObserver = new ResizeObserver(jumpToLine);
        visibilityObserver.observe(content);
      }
    }

    return () => {
      visibilityObserver?.disconnect();
      for (let index = first; index < end; index++) {
        rows[index]?.removeAttribute("data-line-link-highlight");
      }
    };
  }, [data, effectiveDisplayMode, error, lineRequest, loading, rememberViewState, sourceSessionId]);

  useEffect(() => {
    const updateSelectedLineRange = () => {
      const root = contentRef.current;
      const next = onMentionLines && effectiveDisplayMode === "source" && root
        ? getSelectedSourceLineRange(root, window.getSelection())
        : null;
      // selectionchange fires for every caret move; an unchanged range must not re-render the viewer.
      setSelectedLineRange((current) => (
        current?.startLine === next?.startLine && current?.endLine === next?.endLine ? current : next
      ));
    };

    updateSelectedLineRange();
    if (!onMentionLines || effectiveDisplayMode !== "source") return;

    document.addEventListener("selectionchange", updateSelectedLineRange);
    return () => document.removeEventListener("selectionchange", updateSelectedLineRange);
  }, [data?.content, effectiveDisplayMode, onMentionLines]);

  const mentionLineRange = useCallback((lineRange: SelectedLineRange | null) => {
    if (!onMentionLines || !lineRange) return;
    onMentionLines(
      getRelativeFilePath(filePath, cwd),
      lineRange.startLine,
      lineRange.endLine,
    );
  }, [cwd, filePath, onMentionLines]);

  useEffect(() => {
    if (!onMentionLines || effectiveDisplayMode !== "source") return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.key.toLowerCase() !== "i" || (!event.metaKey && !event.ctrlKey) || event.altKey || event.shiftKey) return;

      const target = event.target;
      if (target instanceof Element && target.closest("input, textarea, [contenteditable='true']")) return;

      const root = contentRef.current;
      const lineRange = root ? getSelectedSourceLineRange(root, window.getSelection()) : null;
      if (!lineRange) return;

      event.preventDefault();
      mentionLineRange(lineRange);
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [effectiveDisplayMode, mentionLineRange, onMentionLines]);

  // 불러오는 동안·실패해도 머리줄은 남아 무엇을 보고 있는지와 넓게 보기 토글이 그대로 있다.
  if (loading || (initialDisplayMode === "diff" && gitDiffLoading && !data)) {
    return (
      <div className="file-viewer-shell" style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
        <FileHeader filePath={filePath} cwd={cwd} sourceSessionId={sourceSessionId} meta={t("i18n.loading")} watching={null} downloadable={false} />
        <div role="status" style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-muted)", fontSize: 13 }}>
          {t("i18n.loading")}
        </div>
      </div>
    );
  }

  if (error && !isDeletedDiff) {
    return (
      <div className="file-viewer-shell" style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
        <FileHeader filePath={filePath} cwd={cwd} sourceSessionId={sourceSessionId} meta={error} watching={null} downloadable={false} />
        <div role="alert" style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--danger)", fontSize: 13 }}>
          {error}
        </div>
      </div>
    );
  }

  if (!data && !isDeletedDiff) return null;

  const language = data?.language ?? "text";
  const content = data?.content ?? "";
  const isHtml = language === "html";
  const isMarkdown = language === "markdown";
  const hasPreview = isHtml || isMarkdown;
  const lines = content.split("\n");
  const baseMode = rememberedMode ?? initialDisplayMode ?? (hasPreview ? "preview" : "source");
  const displayModes: DisplayMode[] = isDeletedDiff
    ? ["diff"]
    : [
        "source",
        ...(hasPreview ? ["preview" as const] : []),
        ...(hasGitDiff ? ["diff" as const] : []),
      ];
  const metadata = isDeletedDiff
    ? t("files.deleted")
    : `${language} · ${lines.length} lines · ${formatSize(data!.size)}`;
  const canPickElement = isHtml && effectiveDisplayMode === "preview" && Boolean(onInsertText);
  const picking = canPickElement && pickingElement;
  // 고른 요소의 여는 태그가 원문에 한 번만 있으면 그 줄을, 아니면 파일을 멘션하고 요소·글자·위치를 덧붙인다.
  const requestElementEdit = (element: PickedElement) => {
    if (!onInsertText) return;
    const relativePath = getRelativeFilePath(filePath, cwd);
    const line = findStartTagLine(content, element.startTag);
    const mention = line === null ? buildAtMentionText(relativePath, false) : buildFileLineMentionText(relativePath, line, line);
    onInsertText(buildElementLocatorText(mention, element, {
      element: (selector) => t("files.pickLocatorElement", { selector }),
      text: (text) => t("files.pickLocatorText", { text }),
      position: (values) => t("files.pickLocatorPosition", values),
    }));
  };

  return (
    <div className="file-viewer-shell" style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      <FileHeader
        filePath={filePath}
        cwd={cwd}
        sourceSessionId={sourceSessionId}
        meta={metadata}
        watching={isDeletedDiff ? null : watching}
        downloadable={!isDeletedDiff}
        viewSwitch={{
          label: t("i18n.fileViewMode"),
          value: effectiveDisplayMode,
          options: displayModes.map((mode) => ({
            value: mode,
            label: DISPLAY_MODE_LABELS[mode],
            title: mode === "diff" ? t("i18n.compareHead") : undefined,
          })),
          onChange: (mode) => {
            setDismissedLineRequestId(lineRequest?.id);
            setDisplayMode(mode);
            setPickingElement(false);
            rememberViewState({
              mode,
              lineView: lineRequest ? { requestId: lineRequest.id, scrollTop: null } : undefined,
            });
          },
        }}
        actions={[
          ...(onAtMention || onMentionLines ? [{
            id: "mention",
            label: t("files.mention"),
            icon: <MentionIcon />,
            // 선택한 줄이 있으면 그 줄을, 없으면 파일 전체를 @멘션한다. 누르는 동안 선택이 풀리지 않게 한다.
            onPointerDown: (event: { preventDefault: () => void }) => event.preventDefault(),
            onClick: () => {
              if (selectedLineRange && onMentionLines) mentionLineRange(selectedLineRange);
              else onAtMention?.(getRelativeFilePath(filePath, cwd), false);
            },
            title: selectedLineRange && onMentionLines
              ? `${t("i18n.mentionSelectedLines")} (L${selectedLineRange.startLine}${selectedLineRange.startLine !== selectedLineRange.endLine ? `-L${selectedLineRange.endLine}` : ""})`
              : t("files.insertPath"),
          }] : []),
          ...(effectiveDisplayMode === "source" ? [{
            id: "wrap",
            label: wrapLines ? t("i18n.disableWrap") : t("i18n.enableWrap"),
            icon: WRAP_ICON,
            pressed: wrapLines,
            onClick: () => setWrapLines((value) => !value),
          }] : []),
          ...(canPickElement ? [{
            id: "pick-element",
            label: t("files.pickElement"),
            icon: PICK_ICON,
            pressed: pickingElement,
            onClick: () => setPickingElement((value) => !value),
          }] : []),
        ]}
      />

      {/* Content area */}
      <div
        ref={contentRef}
        className="file-viewer-content"
        style={{ flex: 1, overflow: "auto", background: "var(--bg)" }}
        onScroll={(event) => {
          const scrollTop = event.currentTarget.scrollTop;
          if (!linkedSource) {
            rememberViewState({ scrollTop });
          } else if (appliedLineRequestId.current === lineRequest.id) {
            const lineView = { requestId: lineRequest.id, scrollTop };
            rememberViewState(baseMode === "source" ? { lineView, scrollTop } : { lineView });
          }
        }}
      >
        {effectiveDisplayMode === "diff" && hasGitDiff ? (
          <DiffView patch={gitDiff.patch!} />
        ) : isHtml && effectiveDisplayMode === "preview" ? (
          <HtmlElementPicker
            content={data?.preview ?? content}
            title={t("i18n.htmlPreview")}
            picking={picking}
            onExitPick={stopPicking}
            onRequestEdit={requestElementEdit}
          />
        ) : isMarkdown && effectiveDisplayMode === "preview" ? (
          <MarkdownPreview content={content} filePath={filePath} cwd={cwd} sourceSessionId={sourceSessionId} onOpenFile={onOpenFile} />
        ) : (
          <SourceView content={content} language={language} isDark={isDark} wrapLines={wrapLines} />
        )}
      </div>
    </div>
  );
}
