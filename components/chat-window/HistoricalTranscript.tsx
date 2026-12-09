"use client";
import { Fragment, memo, useEffect, useMemo, type ReactNode } from "react";
import type { AgentMessage, AssistantContentBlock, AssistantMessage, CustomMessage, ToolResultMessage, UserMessage } from "@/lib/types";
import { isRecoveredAssistantError, withAssistantBlocks } from "@/lib/message-display";
import { AUTOLEARN_SAVED_CUSTOM_TYPE, collectUserInputTranslations, isLocalCommandEntryId, type ConversationRenderItem, type ProcessTurnGroup } from "@/lib/transcript-plan";
import { collectSavedLessonPlacements } from "@/lib/turn-saved-lessons";
import { extractTurnWrittenFiles, type WrittenFile } from "@/lib/turn-written-files";
import { MessageView } from "../MessageView";
import { TurnStreamRow } from "../answer-status/TurnInspector";
import type { FinishedTurnSummary } from "@/lib/answer-status/turn-summary";
import { InlineTurnThreads } from "../workspace/InlineUtteranceThread";
import type { ProcessLogData } from "../workspace/ProcessLogPanel";
import { CueBubble } from "../CueBubble";
import { storedCueSticker, usePublishedCueManifest } from "@/lib/inline-sticker";
import type { LiveCue } from "./useCharacterCues";
import type { OpenFileHandler } from "@/lib/file-links";

/**
 * 한 답이 도구 호출로 나뉘어 말풍선이 여럿이 돼도 번역은 그 답 전체에 하나다. 번역은 첫 텍스트 블록을
 * 가진 말풍선이 그리고, 번역이 된 답의 나머지 말풍선은 영어 텍스트를 다시 보이지 않는다.
 */
function answerRunMessage(message: AssistantMessage, blocks: AssistantContentBlock[]): AssistantMessage {
  const run = withAssistantBlocks(message, blocks);
  if (!message.replyTranslation) return run;
  const firstText = message.content.find((block) => block.type === "text");
  if (firstText && blocks.includes(firstText)) return run;
  run.replyTranslation = undefined;
  if (message.replyTranslation.kind === "translated") run.content = blocks.filter((block) => block.type !== "text");
  return run;
}

interface HistoricalTranscriptProps {
  messages: AgentMessage[];
  entryIds: string[];
  toolResultsMap: Map<string, ToolResultMessage>;
  modelNames: Record<string, string>;
  messageCwd?: string;
  onOpenFile?: OpenFileHandler;
  sessionBusy: boolean;
  isNew: boolean;
  isStreaming: boolean;
  handleFork: (entryId: string) => void;
  forkingEntryId: string | null;
  handleNavigate: (entryId: string) => void;
  handleEditContent: (message: UserMessage) => void;
  sessionId?: string;
  /** The conversation (user turns and answer runs) and the work log behind it. */
  main: ConversationRenderItem[];
  process: ProcessTurnGroup[];
  /** Finished-turn summaries by conversation position (`summarizeFinishedTurns`); each draws one result row. */
  turnSummaries: ReadonlyMap<number, FinishedTurnSummary>;
  /** Rendered conversation items: [startIndex, endIndex). */
  startIndex: number;
  endIndex: number;
  sentinelRef: React.RefObject<HTMLDivElement | null>;
  laterSentinelRef: React.RefObject<HTMLDivElement | null>;
  /** The item a jump just landed on; it flashes once. */
  flashItem: number | null;
  t: (key: string, params?: Record<string, string | number>) => string;
  /** Hands the settled work log behind this conversation to the process view. */
  onProcessLogChange: (data: ProcessLogData) => void;
  /** 턴마다 박힌 캐릭터 스티커. 그 턴의 마지막 메시지(entryId) 뒤에 붙는다. */
  cues: readonly LiveCue[];
  /** 새로 뜬 스티커를 보이는 자리로 끌어올지. 사용자가 위로 스크롤해 따라가기를 멈췄으면 끌지 않는다. */
  cueFollowRef: { readonly current: boolean };
}

// Keep cumulative streaming snapshots outside this boundary so React can skip
// historical projection and JSX construction while only the live bubble changes.
export const HistoricalTranscript = memo(function HistoricalTranscript({
  messages, entryIds, toolResultsMap, modelNames, messageCwd, onOpenFile,
  sessionBusy, isNew, isStreaming, handleFork, forkingEntryId, handleNavigate,
  handleEditContent, sessionId, main, process, turnSummaries, startIndex, endIndex, sentinelRef, laterSentinelRef, flashItem, t,
  onProcessLogChange, cues, cueFollowRef,
}: HistoricalTranscriptProps) {
  // 에셋팩이 없는 설치에서는 팩이 있던 때 저장된 알림의 기본 캐릭터 스티커를 띄우지 않는다.
  const cueManifest = usePublishedCueManifest();
  useEffect(() => {
    onProcessLogChange({
      groups: process,
      messages,
      entryIds,
      toolResults: toolResultsMap,
      modelNames,
      cwd: messageCwd,
      sessionId,
    });
  }, [onProcessLogChange, process, messages, entryIds, toolResultsMap, modelNames, messageCwd, sessionId]);

  // 사용자 입력의 숨은 영어 통역은 그 사용자 말풍선 아래 접힌 토글로 보인다(lib/transcript-plan.ts).
  const inputTranslations = useMemo(() => collectUserInputTranslations(messages), [messages]);

  // A save the agent made itself folds with its tool call into the work log;
  // it surfaces as the card the auto-learn capture posts, right after the answer
  // or the folded work that holds it - not at the turn's end, which moves.
  const savedLessonNotices = useMemo(() => {
    const notices = new Map<number, CustomMessage>();
    for (const [position, lessons] of collectSavedLessonPlacements(main, process, messages, toolResultsMap)) {
      const lines = lessons.map((lesson) => {
        if (lesson.kind === "skill") return t("chat.savedSkill", { action: lesson.action, name: lesson.name });
        const line = t("chat.savedLesson", { memory: lesson.memory });
        return lesson.skill ? `${line} (${t("chat.savedSkill", lesson.skill)})` : line;
      });
      notices.set(position, {
        role: "custom",
        customType: AUTOLEARN_SAVED_CUSTOM_TYPE,
        content: [t("chat.lessonsSaved"), ...lines.map((line) => `- ${line}`)].join("\n"),
        display: true,
      });
    }
    return notices;
  }, [main, process, messages, toolResultsMap, t]);

  // 끝난 턴의 결과는 그 턴의 마지막 답변 아래 한 줄(TurnResultRow)이고, 흐름·발주·변경 결과는 인스펙터의 이번 턴에 있다.

  // Window the lightweight ordered items, not an already-built JSX transcript.
  const hasMore = startIndex > 0;
  const hasLater = endIndex < main.length;
  const renderMessage = (idx: number, options: { keyPrefix?: string; messageOverride?: AgentMessage; showTimestamp?: boolean; writtenFiles?: WrittenFile[]; turnSummary?: FinishedTurnSummary } = {}): ReactNode => {
    const msg = options.messageOverride ?? messages[idx];
    // A tab-local command result between the answer and the next prompt does
    // not take away the prompt's "edit from here" target.
    let prevIdx = idx - 1;
    while (prevIdx >= 0 && isLocalCommandEntryId(entryIds[prevIdx])) prevIdx -= 1;
    const prevAssistantEntryId =
      msg.role === "user" && prevIdx >= 0 && messages[prevIdx].role === "assistant"
        ? entryIds[prevIdx]
        : undefined;
    const keyPrefix = options.keyPrefix ?? "message";
    let showTimestamp = false;
    if (msg.role === "assistant") {
      showTimestamp = true;
      for (let j = idx + 1; j < messages.length; j++) {
        const r = messages[j].role;
        if (r === "user") break;
        if (r === "assistant") { showTimestamp = false; break; }
      }
      // The streaming bubble owns the live timestamp.
      if (showTimestamp && isStreaming && idx === messages.length - 1) {
        showTimestamp = false;
      }
    }
    if (options.showTimestamp !== undefined) showTimestamp = options.showTimestamp;
    return (
      <MessageView
        key={`${keyPrefix}-view-${idx}`}
        message={msg}
        toolResults={toolResultsMap}
        modelNames={modelNames}
        cwd={messageCwd}
        onOpenFile={onOpenFile}
        entryId={entryIds[idx]}
        onFork={sessionBusy || isNew || (idx === 0 && msg.role === "user") ? undefined : handleFork}
        forking={forkingEntryId === entryIds[idx]}
        onNavigate={sessionBusy ? undefined : handleNavigate}
        prevAssistantEntryId={sessionBusy ? undefined : prevAssistantEntryId}
        onEditContent={handleEditContent}
        showTimestamp={showTimestamp}
        prevTimestamp={idx > 0 ? (messages[idx - 1] as AgentMessage & { timestamp?: number }).timestamp : undefined}
        sessionId={sessionId}
        writtenFiles={options.writtenFiles}
        hasTurnSummary={options.turnSummary !== undefined}
        inputTranslation={msg.role === "user" ? inputTranslations.get(idx) : undefined}
        recoveredError={isRecoveredAssistantError(messages, idx)}
      />
    );
  };

  // Each conversation item sits in a box-less holder that names its index, so
  // search, the question rail and palette jumps can find it in the DOM. Only the
  // item itself is inside; cards, threads and stickers after it are not its text.
  const holder = (position: number, node: ReactNode) => {
    const item = main[position];
    const question = item.kind === "message" && messages[item.idx]?.role === "user";
    return (
      <div
        data-chat-item={position}
        data-chat-question={question ? "" : undefined}
        className={flashItem === position ? "chat-item chat-jump-flash" : "chat-item"}
      >
        {node}
      </div>
    );
  };

  return (
    <>
      {hasMore && (
        <div ref={sentinelRef} className="py-3 text-center text-xs text-text-muted">
          {t("chat.loadEarlier", { count: startIndex })}
        </div>
      )}
      {main.slice(startIndex, endIndex).map((item, offset) => {
        const position = startIndex + offset;
        // 이 턴의 발화는 그 턴의 마지막 항목 뒤에 붙는다. 어느 항목이 턴의 끝인지는
        // 작업 로그가 턴을 묶는 자리(anchorIdx)와 같은 규칙이라 두 화면이 어긋나지 않는다.
        const turnIndex = item.kind === "message" ? item.anchorIdx ?? item.idx : item.anchorIdx;
        const next = main[position + 1];
        const nextTurn = next ? (next.kind === "message" ? next.anchorIdx ?? next.idx : next.anchorIdx) : null;
        // 이 항목부터 다음 항목 직전까지의 메시지에 묶인 스티커를 이 항목 뒤에 붙인다.
        const upper = next ? next.idx : Number.POSITIVE_INFINITY;
        const itemCues = cues.filter((cue) => {
          // 기다리는 큐는 트리거 순간의 라이브 위치에 뜬다. 같은 항목 안에 머물러 확정돼도 다시 붙지 않는다.
          const at = cue.anchorEntryId !== null
            ? entryIds.indexOf(cue.anchorEntryId)
            : Math.min(cue.liveIndex ?? -1, messages.length - 1);
          return at >= item.idx && at < upper;
        });
        const cueNodes = itemCues.map((cue) => (
          <CueBubble key={`cue-${cue.id}`} sticker={storedCueSticker(cue.sticker, cueManifest)} text={cue.text} tag={cue.tag} followRef={cueFollowRef} />
        ));
        const turnEnds = nextTurn !== turnIndex;
        const savedNotice = savedLessonNotices.get(position);
        const savedLessons = savedNotice ? (
          <MessageView key={`saved-lessons-${position}`} message={savedNotice} cwd={messageCwd} onOpenFile={onOpenFile} />
        ) : null;
        const thread = !turnEnds ? null : (
          <InlineTurnThreads
            turnIndex={turnIndex}
            turnEntryId={entryIds[turnIndex]}
            sessionId={sessionId}
            cwd={messageCwd}
            onOpenFile={onOpenFile}
          />
        );
        if (item.kind === "message") {
          return (
            <Fragment key={`message-${item.idx}`}>
              {holder(position, renderMessage(item.idx))}
              {savedLessons}
              {thread}
              {cueNodes}
            </Fragment>
          );
        }
        // Each tool call is its own assistant entry, so the write/edit summaries
        // of this answer's own segment ride along with it.
        const writtenFiles = extractTurnWrittenFiles(item.precedingBlocks, toolResultsMap, messageCwd);
        const turnSummary = turnSummaries.get(position);
        return (
          <Fragment key={`answer-${item.idx}-${item.runIndex}`}>
            {holder(position, renderMessage(item.idx, {
              keyPrefix: `answer-${item.runIndex}`,
              messageOverride: answerRunMessage(messages[item.idx] as AssistantMessage, item.blocks),
              writtenFiles,
              turnSummary,
            }))}
            {turnSummary && <TurnStreamRow summary={turnSummary} turnKey={position} />}
            {savedLessons}
            {thread}
            {cueNodes}
          </Fragment>
        );
      })}
      {hasLater && (
        <div ref={laterSentinelRef} className="py-3 text-center text-xs text-text-muted">
          {t("chat.loadLater", { count: main.length - endIndex })}
        </div>
      )}
    </>
  );
});
