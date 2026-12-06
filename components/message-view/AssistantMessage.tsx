import { useState, useRef, useEffect, useMemo } from "react";
import type { OpenFileHandler } from "@/lib/file-links";
import { copyText } from "@/lib/clipboard";
import { useI18n } from "@/hooks/useI18n";
import { estimateUpdatedTokens, getAssistantErrorMessage, getTokenEstimateText, isHiddenAssistantBlock, toolCallDurations as measureToolCallDurations, type TokenEstimateCacheEntry } from "@/lib/message-display";
import { useDisplaySettings } from "@/hooks/useDisplaySettings";
import { useAccountFace } from "@/hooks/useAccountFaces";
import { CHARACTER_ROSTER, characterRoster, displayAlias, providerDisplayName } from "@/lib/hanse-resource-client";
import { useAnswerStatusText } from "../answer-status/i18n";
import { AccountAvatar } from "../workspace/AccountAvatar";
import { TurnWrittenFiles } from "../TurnWrittenFiles";
import type { WrittenFile } from "@/lib/turn-written-files";
import type { AssistantMessage, ToolResultMessage, TextContent } from "@/lib/types";
import { SafeMarkdownBody, formatTime } from "./shared";
import { BlockView } from "./ContentBlocks";

export function AssistantMessageView({
  message,
  isStreaming,
  toolResults,
  modelNames,
  cwd,
  onOpenFile,
  showTimestamp,
  prevTimestamp,
  sessionId,
  entryId,
  writtenFiles,
  hasTurnSummary,
  recoveredError,
  turnHeader,
}: {
  message: AssistantMessage;
  isStreaming?: boolean;
  toolResults?: Map<string, ToolResultMessage>;
  modelNames?: Record<string, string>;
  cwd?: string;
  onOpenFile?: OpenFileHandler;
  showTimestamp?: boolean;
  prevTimestamp?: number;
  sessionId?: string;
  entryId?: string;
  writtenFiles?: WrittenFile[];
  hasTurnSummary?: boolean;
  recoveredError?: boolean;
  /**
   * Set inside the conversation transcript, which draws the model header once per turn:
   * true draws the compact model line here, false draws none, and the usage and copy
   * actions show on hover or focus through CSS. Unset keeps the standalone header.
   */
  turnHeader?: boolean;
}) {
  const { t } = useI18n();
  const { hideThinkingBlock } = useDisplaySettings();
  const time = showTimestamp ? formatTime(message.timestamp) : null;
  // 이 답을 만든 계정. 기록에 `credentialId` 가 있으면 그것이, 없으면 실행 중 세션의 pin 이
  // 답하고, 둘 다 없으면 `null` 이다(그때는 얼굴도 별칭도 그리지 않는다).
  const recordedFace = useAccountFace(sessionId, message.provider, message.credentialId, message.model);
  // 음성 통화 답은 Codex가 만들지만(푸터 그대로) 얼굴·이름은 실제로 말한 캐릭터다. 기록에 화자가
  // 없거나 목록에 없는 별칭이면 계정 얼굴을 그대로 쓴다.
  const liveSpeakerEntry = message.liveSpeaker
    ? characterRoster().find((entry) => entry.alias === message.liveSpeaker?.alias)
      ?? CHARACTER_ROSTER.find((entry) => entry.alias === message.liveSpeaker?.alias)
    : undefined;
  // 사무실 모드에서는 기본 자리의 별칭으로 기록된 화자도 그 자리를 대신하는 캐릭터로 보인다.
  const accountFace = liveSpeakerEntry ? { seed: liveSpeakerEntry.seed, alias: displayAlias(liveSpeakerEntry.alias) } : recordedFace;
  const nativeVoice = Boolean(liveSpeakerEntry) && message.liveSpeaker?.mode === "native";
  const { st } = useAnswerStatusText();
  const modelLabel = modelNames?.[`${message.provider}:${message.model}`] ?? modelNames?.[message.model] ?? message.model;
  const blockItems = useMemo(() => (message.content ?? [])
    .map((block, originalIndex) => ({ block, originalIndex }))
    .filter(({ block }) => !isHiddenAssistantBlock(block, { isStreaming, hideThinking: hideThinkingBlock })), [message.content, isStreaming, hideThinkingBlock]);
  const blocks = useMemo(() => blockItems.map(({ block }) => block), [blockItems]);
  const providerError = getAssistantErrorMessage(message, { isStreaming });
  const inTurn = turnHeader !== undefined;
  const [hovered, setHovered] = useState(false);
  const [copied, setCopied] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const streamStartRef = useRef<number | null>(null);
  const [tps, setTps] = useState<number | null>(null);
  const blockItemsRef = useRef(blockItems);
  blockItemsRef.current = blockItems;
  const tokenEstimateCacheRef = useRef<Map<number, TokenEstimateCacheEntry>>(new Map());
  const estimatedTokens = useMemo(() => {
    if (!isStreaming) {
      tokenEstimateCacheRef.current = new Map();
      return 0;
    }
    const nextCache = new Map<number, TokenEstimateCacheEntry>();
    let total = 0;
    for (const { block, originalIndex } of blockItems) {
      const text = getTokenEstimateText(block);
      if (text === null) continue;
      const tokens = estimateUpdatedTokens(tokenEstimateCacheRef.current.get(originalIndex), text);
      nextCache.set(originalIndex, { text, tokens });
      total += tokens;
    }
    tokenEstimateCacheRef.current = nextCache;
    return total;
  }, [blockItems, isStreaming]);
  const estimatedTokensRef = useRef(estimatedTokens);
  estimatedTokensRef.current = estimatedTokens;

  // Streaming-based timing for thinking blocks
  const blockStartTimesRef = useRef<Map<number, number>>(new Map());
  const [streamingDurations, setStreamingDurations] = useState<Map<number, number>>(new Map());

  // Thinking duration derived from file timestamps: time from prev message end to this message end
  // This is the total generation time (thinking + any text before first tool call)
  const thinkingDurationFromFile = useMemo<number | undefined>(() => {
    if (!message.timestamp || !prevTimestamp) return undefined;
    const secs = Math.round((message.timestamp - prevTimestamp) / 1000);
    return secs > 0 ? secs : undefined;
  }, [message.timestamp, prevTimestamp]);

  // 모델 생성 종료→결과 도착 경과(모델 추론 제외). 근거가 없으면 비운다 — lib/message-display.ts.
  const toolCallDurations = useMemo(
    () => measureToolCallDurations(message, toolResults),
    [message, toolResults],
  );

  const replyTranslation = message.replyTranslation;
  const translatedReply = replyTranslation?.kind === "translated" ? replyTranslation : undefined;
  const firstTextIndex = translatedReply ? blockItems.findIndex(({ block }) => block.type === "text") : -1;
  // 번역이 본문이 된 답은 보이는 한국어를 복사한다.
  const textContent = translatedReply
    ? translatedReply.text
    : blocks
      .filter((b): b is TextContent => b.type === "text")
      .map((b) => b.text)
      .join("\n");

  const copyContent = () => {
    copyText(textContent).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  useEffect(() => {
    if (!isStreaming) {
      // Finalise any un-finished thinking block durations on stream end
      const now = new Date().getTime();
      setStreamingDurations((prev: Map<number, number>) => {
        const next = new Map(prev);
        for (const [idx, start] of blockStartTimesRef.current) {
          if (!next.has(idx)) next.set(idx, Math.round((now - start) / 1000));
        }
        return next;
      });
      streamStartRef.current = null;
      setTps(null);
      return;
    }
    const tick = () => {
      const items = blockItemsRef.current;
      const now = Date.now();

      // Record start time for each block the first time we see it
      items.forEach(({ originalIndex }) => {
        if (!blockStartTimesRef.current.has(originalIndex)) blockStartTimesRef.current.set(originalIndex, now);
      });

      // When a non-last block has a successor already started, finalise its duration
      setStreamingDurations((prev: Map<number, number>) => {
        let changed = false;
        const next = new Map(prev);
        for (let i = 0; i < items.length - 1; i++) {
          const originalIndex = items[i].originalIndex;
          const nextOriginalIndex = items[i + 1].originalIndex;
          if (!next.has(originalIndex) && blockStartTimesRef.current.has(originalIndex)) {
            const start = blockStartTimesRef.current.get(originalIndex)!;
            const nextStart = blockStartTimesRef.current.get(nextOriginalIndex) ?? now;
            next.set(originalIndex, Math.round((nextStart - start) / 1000));
            changed = true;
          }
        }
        return changed ? next : prev;
      });

      const tokens = estimatedTokensRef.current;
      if (tokens === 0) return;
      if (streamStartRef.current === null) streamStartRef.current = now;
      const elapsed = (now - streamStartRef.current) / 1000;
      if (elapsed > 0.5) setTps(tokens / elapsed);
    };
    const id = setInterval(tick, 300);
    return () => clearInterval(id);
  }, [isStreaming]);

  if (blocks.length === 0 && !isStreaming && !providerError) return null;

  return (
    <div
      className={`message-assistant${isStreaming ? " is-streaming" : ""}${inTurn ? " in-turn" : ""}`}
      style={{ marginBottom: 16 }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {/* 누가 이 답을 만들었는가: 계정(얼굴 + 별칭) 다음에 provider · 모델.
          계정을 특정하지 못하면 앞의 둘이 빠지고 provider · 모델만 남는다. 얼굴이 줄의
          중심이므로 별칭은 한 단계 크게, provider · 모델은 보조 크기로 남겨 위계를 만든다.
          줄 높이는 얼굴이 있을 때만 얼굴 크기로 잡는다 — 얼굴이 없는 기록까지 그 높이를
          비워 두면 옛 대화가 통째로 성기게 벌어진다. */}
      {inTurn ? (
        turnHeader && <TurnModelHeader message={message} modelNames={modelNames} sessionId={sessionId} />
      ) : (
      <div
        className="message-assistant-role"
        style={{
          fontSize: 11,
          color: "var(--text-dim)",
          marginBottom: 2,
          display: "flex",
          alignItems: "center",
          gap: 9,
          ...(accountFace ? { minHeight: 40 } : null),
        }}
      >
        {message.provider && (
          <>
            {accountFace && <AccountAvatar seed={accountFace.seed} size={40} provider={message.provider} />}
            {accountFace && (
              <span style={{ fontSize: 15, fontWeight: 600, color: "var(--text)" }}>{accountFace.alias}</span>
            )}
            {nativeVoice && <span>{st("live.nativeVoice")}</span>}
            {/* 모델 이름은 계속 보이되 별칭 옆의 보조 정보로 남는다. */}
            <span>{`${assistantProviderLabel(message, t)} · ${modelLabel}`}</span>
          </>
        )}
        {/* Live token/throughput telemetry is not a per-message label; it
            folds into the same usage disclosure as the settled numbers. */}
      </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {blockItems.map(({ block, originalIndex }, itemIndex) => {
          if (translatedReply && block.type === "text") {
            return itemIndex === firstTextIndex
              ? <TranslatedReplyBody key={`${entryId ?? "stream"}-${originalIndex}`} translation={translatedReply.text} original={translatedReply.original} cwd={cwd} onOpenFile={onOpenFile} />
              : null;
          }
          return <BlockView key={`${entryId ?? "stream"}-${originalIndex}`} block={block} toolResults={toolResults} isStreaming={isStreaming} streamingDuration={streamingDurations.get(originalIndex) ?? (block.type === "thinking" ? thinkingDurationFromFile : undefined)} toolCallDurations={toolCallDurations} runStartedAt={message.completedAt} cwd={cwd} onOpenFile={onOpenFile} sessionId={sessionId} entryId={entryId} blockIndex={originalIndex} />;
        })}
        {replyTranslation && !translatedReply && (
          <div className="reply-translation-note" style={{ fontSize: 12, color: "var(--text-dim)" }}>{replyTranslation.text}</div>
        )}
      </div>
      {providerError && recoveredError ? (
        <details
          className="message-recovered-error"
          style={{ marginTop: blocks.length > 0 ? 6 : 0, fontSize: 12, color: "var(--text-dim)" }}
        >
          <summary style={{ cursor: "pointer" }}>
            {t("chat.recoveredError")} <span style={{ textDecoration: "underline" }}>{t("chat.recoveredErrorDetail")}</span>
          </summary>
          <div style={{ marginTop: 4, fontFamily: "var(--font-mono)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
            {providerError}
          </div>
        </details>
      ) : providerError && (
        <div
          role="alert"
          style={{
            marginTop: blocks.length > 0 ? 8 : 0,
            padding: "7px 10px",
            border: 0,
            borderRadius: "var(--radius-control)",
            background: "var(--danger-soft)",
            color: "var(--danger)",
            fontFamily: "var(--font-mono)",
            fontSize: 12,
            lineHeight: 1.5,
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
          }}
        >
          Error: {providerError}
        </div>
      )}

      {!hasTurnSummary && writtenFiles && writtenFiles.length > 0 && (
        <TurnWrittenFiles files={writtenFiles} onOpenFile={onOpenFile} />
      )}

      <div className={inTurn ? "message-meta-row" : undefined} style={{
        display: "flex", alignItems: "center", gap: 8, marginTop: 4,
      }}>
        {message.usage && !isStreaming && (
          <button
            type="button"
            className="message-meta-action"
            onClick={() => setUsageOpen((open) => !open)}
            onFocus={() => setHovered(true)}
            onBlur={() => setHovered(false)}
            aria-expanded={usageOpen}
            title={t("i18n.messageUsageTitle")}
            style={{
              padding: "3px 8px", height: 22,
              background: "none", border: "none", borderRadius: "var(--radius-control)",
              color: usageOpen ? "var(--text-muted)" : "var(--text-dim)",
              cursor: "pointer",
              fontSize: 11, fontWeight: 400,
              whiteSpace: "nowrap",
              ...(inTurn ? null : {
                opacity: hovered || usageOpen ? 1 : 0,
                pointerEvents: hovered || usageOpen ? "auto" as const : "none" as const,
              }),
              transition: "opacity 0.12s, color 0.12s",
            }}
          >
            {usageOpen ? formatUsage(message.usage) : t("i18n.messageUsage")}
          </button>
        )}
        {isStreaming && Math.round(estimatedTokens) > 0 && (
          <button
            type="button"
            className="message-meta-action"
            onClick={() => setUsageOpen((open) => !open)}
            aria-expanded={usageOpen}
            title={t("i18n.estimatedTokens")}
            style={{
              padding: "3px 8px", height: 22,
              background: "none", border: "none", borderRadius: "var(--radius-control)",
              color: usageOpen ? "var(--text-muted)" : "var(--text-dim)",
              cursor: "pointer",
              fontSize: 11, fontWeight: 400,
              whiteSpace: "nowrap",
              fontVariantNumeric: "tabular-nums",
            }}
          >
            {usageOpen
              ? `~${Math.round(estimatedTokens)}${tps !== null ? ` · ${tps.toFixed(1)} t/s` : ""}`
              : t("i18n.messageUsage")}
          </button>
        )}
        {textContent && !isStreaming && (
          <button
            className="message-meta-action"
            onClick={copyContent}
             title={t("i18n.copyMessage")}
            style={{
              display: "flex", alignItems: "center", gap: 4,
              padding: "3px 8px", height: 22,
              background: "none", border: "none",
              borderRadius: "var(--radius-control)",
              color: copied ? "var(--accent)" : "var(--text-muted)",
              cursor: "pointer",
              fontSize: 11, fontWeight: 400,
              whiteSpace: "nowrap",
              ...(inTurn ? null : {
                opacity: hovered ? 1 : 0,
                pointerEvents: hovered ? "auto" as const : "none" as const,
              }),
              transition: "opacity 0.12s, color 0.12s",
            }}
            onMouseEnter={(e) => { if (!copied) e.currentTarget.style.color = "var(--accent)"; }}
            onMouseLeave={(e) => { if (!copied) e.currentTarget.style.color = "var(--text-muted)"; }}
          >
            {copied ? (
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="20 6 9 17 4 12" />
              </svg>
            ) : (
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
              </svg>
            )}
             {copied ? t("i18n.copied") : t("i18n.copy")}
          </button>
        )}
        {time && !isStreaming && (
          <span style={{ fontSize: 10, color: "var(--text-muted)", marginLeft: "auto" }}>{time}</span>
        )}
      </div>
    </div>
  );
}

/** The turn's model line: the model name, with the account and provider in its title. */
export function TurnModelHeader({ message, modelNames, sessionId }: { message: AssistantMessage; modelNames?: Record<string, string>; sessionId?: string }) {
  const { t } = useI18n();
  const face = useAccountFace(sessionId, message.provider, message.credentialId, message.model);
  if (!message.provider) return null;
  const modelLabel = modelNames?.[`${message.provider}:${message.model}`] ?? modelNames?.[message.model] ?? message.model;
  const title = [face?.alias, assistantProviderLabel(message, t), modelLabel].filter(Boolean).join(" · ");
  return <div className="message-turn-model" title={title}>{modelLabel}</div>;
}

/** 영어로 나간 답의 한국어 번역을 본문으로 두고 영어 원문은 접어 둔다(korean-reply-guard). */
function TranslatedReplyBody({ translation, original, cwd, onOpenFile }: { translation: string; original: string; cwd?: string; onOpenFile?: OpenFileHandler }) {
  const { t } = useI18n();
  const [originalOpen, setOriginalOpen] = useState(false);
  return (
    <div className="reply-translation" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <SafeMarkdownBody cwd={cwd} onOpenFile={onOpenFile}>{translation}</SafeMarkdownBody>
      <button
        type="button"
        onClick={() => setOriginalOpen((open) => !open)}
        aria-expanded={originalOpen}
        style={{
          alignSelf: "flex-start",
          padding: "2px 0",
          background: "none", border: "none",
          color: "var(--text-dim)",
          cursor: "pointer",
          fontSize: 11,
        }}
      >
        {originalOpen ? t("i18n.hideOriginalReply") : t("i18n.showOriginalReply")}
      </button>
      {originalOpen && (
        <div className="reply-translation-original" style={{ padding: "8px 10px", borderRadius: "var(--radius-control)", background: "var(--bg-subtle)", color: "var(--text-muted)" }}>
          <SafeMarkdownBody cwd={cwd} onOpenFile={onOpenFile}>{original}</SafeMarkdownBody>
        </div>
      )}
    </div>
  );
}

/**
 * 답 머리줄의 provider 이름. Anthropic은 코어가 그 요청에 적은 자격 종류(usage.credentialKind)가 있을 때만
 * 구독과 API를 가른다. 기록이 없거나 다른 값이면 지금 로그인 상태로 짐작하지 않고 그냥 Anthropic이다.
 */
function assistantProviderLabel(message: AssistantMessage, t: (key: string) => string): string {
  if (message.provider === "anthropic") {
    const kind = message.usage?.credentialKind;
    if (kind === "oauth") return t("i18n.providerAnthropicSubscription");
    if (kind === "api-key") return t("i18n.providerAnthropicApi");
  }
  return providerDisplayName(message.provider);
}

function formatUsage(usage: {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: { total: number };
}): string {
  const parts = [];
  if (usage.input) parts.push(`${usage.input.toLocaleString()} in`);
  if (usage.output) parts.push(`${usage.output.toLocaleString()} out`);
  if (usage.cacheRead) parts.push(`${usage.cacheRead.toLocaleString()} cache R`);
  if (usage.cacheWrite) parts.push(`${usage.cacheWrite.toLocaleString()} cache W`);
  if (usage.cost?.total) parts.push(`$${usage.cost.total.toFixed(4)}`);
  return parts.join(" · ");
}
