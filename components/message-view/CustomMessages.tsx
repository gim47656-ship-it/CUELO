import { required, surface, dom, widget } from "@/components/workbench";
import { useState, useMemo } from "react";
import { MarkdownBody } from "../MarkdownBody";
import type { OpenFileHandler } from "@/lib/file-links";
import { copyText } from "@/lib/clipboard";
import { useI18n } from "@/hooks/useI18n";
import { parseCompactionSummary } from "@/lib/compaction-summary";
import { formatTokenCount } from "@/lib/format-tokens";
import type { CustomMessage, ToolResultMessage, BashExecutionMessage, ToolCallContent } from "@/lib/types";
import { formatCustomType, formatTime, getMessageImages, getMessageText, imageSource, previewText, safeJson } from "./shared";
import { ToolCallBlock } from "./ToolCallBlock";

export function CompactionMessageView({ message }: { message: CustomMessage }) {
  const { t } = useI18n();
  const summary = getMessageText(message.content);
  const parsedSummary = useMemo(() => parseCompactionSummary(summary), [summary]);
  const time = formatTime(message.timestamp);
  const tokensBefore = message.details && typeof message.details === "object" && "tokensBefore" in message.details
    && typeof message.details.tokensBefore === "number" && message.details.tokensBefore > 0
    ? message.details.tokensBefore
    : null;

  return (
    surface("compaction", [tokensBefore !== null, time, parsedSummary.body], {
      div: () => dom<"div">({ style: { marginBottom: 16 } }),
      div2: () => dom<"div">({
        style: {
          border: 0,
          borderRadius: "var(--radius-surface)",
          overflow: "hidden",
          background: "var(--bg-subtle)",
        },
      }),
      div3: () => dom<"div">({
        style: {
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "7px 10px",
          background: "var(--bg-panel)",
          color: "var(--text-muted)",
        },
      }),
      span: () => dom<"span">({ style: { fontFamily: "var(--font-mono)", fontSize: 11, fontWeight: 650 } }),
      span2: () => dom<"span">({ style: { fontSize: 11 } }),
      chatCompactedFrom: () => t("chat.compactedFrom", { tokens: formatTokenCount(required(tokensBefore)) }),
      span3: () => dom<"span">({ style: { marginLeft: "auto", color: "var(--text-dim)", fontSize: 10 } }),
      time: () => time,
      div4: () => dom<"div">({ style: { padding: "11px 13px 12px" } }),
      div5: () => dom<"div">({ style: { color: "var(--text)", fontSize: 15, fontWeight: 700, lineHeight: 1.35 } }),
      div6: () => dom<"div">({
        style: { marginTop: 3, marginBottom: 10, color: "var(--text)", fontSize: 14, lineHeight: 1.5 },
      }),
      markdownBody: () => widget(MarkdownBody, { className: "markdown-compaction-message" }),
      parsedSummaryBody: () => parsedSummary.body,
      span4: () => dom<"span">({ style: { color: "var(--text-dim)", fontSize: 12 } }),
      compactionFileMetadata: () => widget(CompactionFileMetadata, { readFiles: parsedSummary.readFiles, modifiedFiles: parsedSummary.modifiedFiles }),
    }, t)
  );
}

function CompactionFileMetadata({ readFiles, modifiedFiles }: { readFiles: string[]; modifiedFiles: string[] }) {
  const { t } = useI18n();
  const total = readFiles.length + modifiedFiles.length;
  if (total === 0) return null;

  const parts: string[] = [];
  if (readFiles.length > 0) parts.push(`${readFiles.length} read`);
  if (modifiedFiles.length > 0) parts.push(`${modifiedFiles.length} modified`);

  return (
    surface("compaction_files", [modifiedFiles.length > 0, readFiles.length > 0], {
      i18nFileContext: () => t("i18n.fileContext", { details: parts.join(", ") }),
      compactionFileList: () => widget(CompactionFileList, { title: t("i18n.modifiedFiles"), files: modifiedFiles }),
      compactionFileList2: () => widget(CompactionFileList, { title: t("i18n.readFiles"), files: readFiles }),
    })
  );
}

function CompactionFileList({ title, files }: { title: string; files: string[] }) {
  return (
    surface("file_section", [], {
      title: () => title,
      filesRows: () => files.map((file) => (
        <li key={file}>{file}</li>
      )),
    })
  );
}

export function CustomMessageView({ message, cwd, onOpenFile }: { message: CustomMessage; cwd?: string; onOpenFile?: OpenFileHandler }) {
  const { t } = useI18n();
  const isHiddenDisplay = message.display === false;
  const [contentExpanded, setContentExpanded] = useState(!isHiddenDisplay);
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const text = getMessageText(message.content);
  const images = getMessageImages(message.content);
  const hasDetails = message.details !== undefined;
  const detailsText = hasDetails ? safeJson(message.details) : "";
  const title = formatCustomType(message.customType);
  const time = formatTime(message.timestamp);

  const copyContent = () => {
    copyText(text || detailsText).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    surface("custom_message", [
        isHiddenDisplay,
        time,
        contentExpanded,
        images.length > 0,
        text,
        detailsText,
        copied,
        hasDetails,
        detailsExpanded
    ], {
      message: () => dom<"div">({ style: { marginBottom: 16 } }),
      card: () => dom<"div">({
        style: {
          border: 0,
          borderRadius: "var(--radius-surface)",
          overflow: "hidden",
          background: isHiddenDisplay ? "var(--bg-hover)" : "var(--bg-subtle)",
          opacity: isHiddenDisplay && !contentExpanded ? 0.82 : 1,
        },
      }),
      heading: () => dom<"div">({
        style: {
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "7px 10px",
          background: "var(--bg-panel)",
          color: "var(--text-muted)",
          fontSize: 12,
        },
      }),
      span: () => dom<"span">({
        style: { color: "var(--text-muted)", fontFamily: "var(--font-mono)", fontSize: 11, fontWeight: 650 },
      }),
      title: () => title,
      span2: () => dom<"span">({ style: { color: "var(--text-dim)", fontSize: 11 } }),
      span3: () => dom<"span">({ style: { marginLeft: "auto", color: "var(--text-dim)", fontSize: 10 } }),
      time: () => time,
      body: () => dom<"div">({ style: { padding: "6px 9px" } }),
      images: () => dom<"div">({ style: { display: "flex", gap: 6, flexWrap: "wrap", marginBottom: text ? 8 : 0 } }),
      imagesRows: () => images.map((img, i) => {
        const src = imageSource(img);
        if (!src) return null;
        return (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            key={i}
            src={src}
            alt=""
            style={{ maxWidth: 240, maxHeight: 240, borderRadius: "var(--radius-control)", objectFit: "contain", display: "block" }}
          />
        );
      }),
      markdownBody: () => widget(MarkdownBody, { className: "markdown-custom-message", cwd, onOpenFile }),
      text: () => text,
      span4: () => dom<"span">({ style: { color: "var(--text-dim)", fontSize: 12 } }),
      expand: () => dom<"button">({
        onClick: () => setContentExpanded(true),
        style: {
          display: "block",
          width: "100%",
          padding: "8px 10px",
          border: "none",
          background: "transparent",
          color: "var(--text-dim)",
          cursor: "pointer",
          fontSize: 12,
          textAlign: "left",
        },
      }),
      previewText: () => previewText(text),
      actions: () => dom<"div">({
        style: {
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "4px 9px",
          background: "var(--bg-subtle)",
        },
      }),
      messageMetaAction: () => dom<"button">({
        onClick: copyContent,
        style: {
          padding: "3px 7px",
          border: "none",
          background: "none",
          color: copied ? "var(--accent)" : "var(--text-dim)",
          cursor: "pointer",
          fontSize: 11,
        },
      }),
      details: () => dom<"button">({
        onClick: () => {
          if (isHiddenDisplay) setContentExpanded((v) => !v);
          else setDetailsExpanded((v) => !v);
        },
        style: {
          marginLeft: "auto",
          padding: "3px 7px",
          border: "none",
          background: "none",
          color: "var(--text-dim)",
          cursor: "pointer",
          fontSize: 11,
        },
      }),
      pre: () => dom<"pre">({
        style: {
          margin: 0,
          padding: "9px 10px",
          background: "var(--bg)",
          color: "var(--text-muted)",
          fontSize: 12,
          lineHeight: 1.5,
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          maxHeight: 360,
          overflow: "auto",
          fontFamily: "var(--font-mono)",
        },
      }),
      detailsText: () => detailsText,
    }, t)
  );
}

export function BashExecutionView({ message, sessionId }: { message: BashExecutionMessage; sessionId?: string }) {
  const [fullOutput, setFullOutput] = useState<string | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);
  const [fullError, setFullError] = useState<string | null>(null);

  const isPending = !message.output && message.exitCode === undefined && !message.cancelled;
  const isError = message.cancelled || (message.exitCode !== undefined && message.exitCode !== 0);
  const fullOutputUrl = sessionId && message.fullOutputPath
    ? `/api/agent/${encodeURIComponent(sessionId)}/bash-output?path=${encodeURIComponent(message.fullOutputPath)}`
    : null;
  const showFullButton = message.truncated && fullOutputUrl && fullOutput === null;
  const displayOutput = fullOutput ?? message.output;

  async function loadFullOutput() {
    if (!fullOutputUrl) return;
    setLoadingFull(true);
    setFullError(null);
    try {
      const res = await fetch(fullOutputUrl);
      const d = await res.json() as { success?: boolean; data?: { output?: string }; error?: string };
      if (d.success) {
        setFullOutput(d.data?.output ?? "");
      } else {
        setFullError(d.error ?? "failed");
      }
    } catch (e) {
      setFullError(String(e));
    } finally {
      setLoadingFull(false);
    }
  }

  // Reuse the terminal renderer so user-run bash matches agent-run shell output.
  // Synthesize an equivalent ToolCallContent + ToolResultMessage pair.
  const toolName = message.excludeFromContext ? "bash (local)" : "bash";
  const block: ToolCallContent = {
    type: "toolCall",
    toolCallId: `bash-${message.timestamp ?? ""}`,
    toolName,
    input: { command: message.command },
  };
  const result: ToolResultMessage | undefined = isPending
    ? undefined
    : {
        role: "toolResult",
        toolCallId: block.toolCallId,
        toolName,
        content: displayOutput ? [{ type: "text", text: displayOutput }] : [],
        isError,
        details: message.exitCode !== undefined ? { exitCode: message.exitCode } : undefined,
        timestamp: message.timestamp,
      };

  return (
    surface("bash_execution", [message.truncated, fullOutputUrl, showFullButton, loadingFull, fullError], {
      execution: () => dom<"div">({ style: { margin: "6px 0" } }),
      toolCallBlock: () => widget(ToolCallBlock, { block, result, runStartedAt: message.timestamp }),
      actions: () => dom<"div">({ style: { padding: "4px 10px", fontSize: 11, marginTop: -1 } }),
      loadFullOutput: () => dom<"button">({
        onClick: loadFullOutput,
        disabled: loadingFull,
        style: { background: "none", border: "none", color: "var(--accent)", cursor: loadingFull ? "default" : "pointer", fontSize: 11, padding: 0, textDecoration: "underline" },
      }),
      download: () => dom<"a">({
        href: `${fullOutputUrl}&download=1`,
        style: { marginLeft: showFullButton ? 10 : 0, color: "var(--accent)", fontSize: 11, textDecoration: "underline" },
      }),
      failure: () => dom<"span">({ style: { marginLeft: 6, color: "var(--text-dim)", fontSize: 11 } }),
      fullError: () => fullError,
    })
  );
}
