import { useState, useEffect } from "react";
import { MarkdownBody } from "../MarkdownBody";
import { A2uiPartScope } from "../a2ui/A2uiSession";
import type { OpenFileHandler } from "@/lib/file-links";
import { useI18n } from "@/hooks/useI18n";
import { isToolImageBlock } from "@/lib/message-display";
import type { ToolResultMessage, AssistantContentBlock, TextContent, ImageContent, ToolCallContent, ThinkingContent } from "@/lib/types";
import { SafeMarkdownBody, imageSource } from "./shared";
import { ToolImageStrip } from "./ToolImages";
import { ToolCallBlock } from "./ToolCallBlock";

const MAX_THINKING_CACHE_ENTRIES = 100;
const thinkingContentCache = new Map<string, Promise<string>>();

function loadThinkingContent(sessionId: string, entryId: string, blockIndex: number): Promise<string> {
  const key = `${sessionId}:${entryId}:${blockIndex}`;
  const cached = thinkingContentCache.get(key);
  if (cached) {
    thinkingContentCache.delete(key);
    thinkingContentCache.set(key, cached);
    return cached;
  }

  const request = fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/entries/${encodeURIComponent(entryId)}/thinking?blockIndex=${blockIndex}`,
  ).then(async (response) => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json() as { thinking?: unknown };
    if (typeof data.thinking !== "string") throw new Error("Invalid thinking response");
    return data.thinking;
  }).catch((error) => {
    thinkingContentCache.delete(key);
    throw error;
  });

  thinkingContentCache.set(key, request);
  if (thinkingContentCache.size > MAX_THINKING_CACHE_ENTRIES) {
    const oldestKey = thinkingContentCache.keys().next().value;
    if (oldestKey) thinkingContentCache.delete(oldestKey);
  }
  return request;
}

export function BlockView({ block, toolResults, isStreaming, streamingDuration, toolCallDurations, runStartedAt, cwd, onOpenFile, sessionId, entryId, blockIndex }: { block: AssistantContentBlock; toolResults?: Map<string, ToolResultMessage>; isStreaming?: boolean; streamingDuration?: number; toolCallDurations?: Map<string, number>; runStartedAt?: number; cwd?: string; onOpenFile?: OpenFileHandler; sessionId?: string; entryId?: string; blockIndex: number }) {
  if (block.type === "text") {
    // A2UI fences find their card through the text part they belong to.
    return <A2uiPartScope part={block}><TextBlock block={block as TextContent} isStreaming={isStreaming} cwd={cwd} onOpenFile={onOpenFile} /></A2uiPartScope>;
  }
  if (block.type === "thinking") {
    return <ThinkingBlock block={block as ThinkingContent} duration={streamingDuration} sessionId={sessionId} entryId={entryId} blockIndex={blockIndex} />;
  }
  if (block.type === "toolCall") {
    const tc = block as ToolCallContent;
    const result = toolResults?.get(tc.toolCallId);
    const duration = toolCallDurations?.get(tc.toolCallId);
    return <ToolCallBlock block={tc} result={result} duration={duration} runStartedAt={runStartedAt} sessionId={sessionId} />;
  }
  if (block.type === "image") {
    if (isToolImageBlock(block)) {
      return sessionId ? <ToolImageStrip sessionId={sessionId} toolCallId={block.toolImage.toolCallId} /> : null;
    }
    return <ImageBlock block={block as ImageContent} />;
  }
  return null;
}

/**
 * An image the agent produced is part of the answer it wrote, so it renders in the transcript the
 * same way an attached image does - same `source` shapes, same element - only sized for the wider
 * answer column instead of a user bubble.
 */
function ImageBlock({ block }: { block: ImageContent }) {
  const src = imageSource(block);
  if (!src) return null;
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt=""
      style={{
        maxWidth: "100%",
        maxHeight: 420,
        borderRadius: "var(--radius-control)",
        objectFit: "contain",
        display: "block",
      }}
    />
  );
}

function TextBlock({ block, isStreaming, cwd, onOpenFile }: { block: TextContent; isStreaming?: boolean; cwd?: string; onOpenFile?: OpenFileHandler }) {
  return <SafeMarkdownBody isStreaming={isStreaming} cwd={cwd} onOpenFile={onOpenFile}>{block.text}</SafeMarkdownBody>;
}

function ThinkingBlock({ block, duration, sessionId, entryId, blockIndex }: {
  block: ThinkingContent;
  duration?: number;
  sessionId?: string;
  entryId?: string;
  blockIndex: number;
}) {
  const { t } = useI18n();
  const [content, setContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(block.deferred === true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!block.deferred) {
      setContent(null);
      setLoading(false);
      setError(null);
      return;
    }

    let cancelled = false;
    if (!sessionId || !entryId) {
      setLoading(false);
      setError(t("i18n.thinkingUnavailable"));
      return () => {
        cancelled = true;
      };
    }

    setLoading(true);
    setError(null);
    void loadThinkingContent(sessionId, entryId, blockIndex)
      .then((value) => {
        if (!cancelled) setContent(value);
      })
      .catch((reason) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [block.deferred, block.thinking, blockIndex, entryId, sessionId, t]);

  const text = block.deferred ? content : block.thinking;
  const hasText = typeof text === "string" && text.trim().length > 0;

  return (
    <div className="markdown-thinking" aria-label={t("i18n.thinking")}>
      <div className="markdown-thinking-content">
        {loading ? (
          <span className="markdown-thinking-status">{t("i18n.loadingThinking")}</span>
        ) : error ? (
          <span className="markdown-thinking-error">{error}</span>
        ) : hasText ? (
          <MarkdownBody className="markdown-thinking-body">{text}</MarkdownBody>
        ) : (
          <span className="markdown-thinking-status">{t("chat.thinking")}</span>
        )}
      </div>
      {duration !== undefined && hasText && (
        <span className="markdown-thinking-duration">{duration}s</span>
      )}
    </div>
  );
}
