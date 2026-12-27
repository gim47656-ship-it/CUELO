import { required, surface, dom, widget } from "@/components/workbench";
import { useState, useEffect } from "react";
import { MarkdownBody } from "../MarkdownBody";
import type { OpenFileHandler } from "@/lib/file-links";
import { useI18n } from "@/hooks/useI18n";
import { isToolImageBlock } from "@/lib/message-display";
import type { ToolResultMessage, AssistantContentBlock, ThinkingContent } from "@/lib/types";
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
  const tool = block.type === "toolCall" ? block : null;
  const image = block.type === "image" ? block : null;
  const toolImage = image && isToolImageBlock(image) ? image.toolImage : null;
  const src = image && !toolImage ? imageSource(image) : null;
  const text = block.type === "text" ? block.text : null;
  const thinking = block.type === "thinking" ? block : null;
  return surface("content_block", [text !== null, thinking, tool, image, toolImage, sessionId, src], {
    markdown: () => widget(SafeMarkdownBody, { isStreaming, cwd, onOpenFile }),
    text: () => text,
    thinking: () => widget(ThinkingBlock, { block: required(thinking), duration: streamingDuration, sessionId, entryId, blockIndex }),
    tool: () => {
      const call = required(tool);
      return widget(ToolCallBlock, { block: call, result: toolResults?.get(call.toolCallId),
        duration: toolCallDurations?.get(call.toolCallId), runStartedAt, sessionId });
    },
    toolImage: () => widget(ToolImageStrip, { sessionId: required(sessionId), toolCallId: required(toolImage).toolCallId }),
    image: () => dom<"img">({ src: required(src), style: { maxWidth: "100%", maxHeight: 420,
      borderRadius: "var(--radius-control)", objectFit: "contain", display: "block" } }),
  });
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
    surface("thinking", [loading, error, hasText, duration !== undefined], {
      markdownThinking: () => dom<"div">({ "aria-label": t("i18n.thinking") }),
      error: () => error,
      markdownBody: () => widget(MarkdownBody, { className: "markdown-thinking-body" }),
      text: () => text,
      duration: () => duration,
    }, t)
  );
}
