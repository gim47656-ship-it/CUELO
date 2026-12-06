"use client";

import { memo } from "react";
import type { OpenFileHandler } from "@/lib/file-links";
import type { WrittenFile } from "@/lib/turn-written-files";
import type { AgentMessage, UserMessage, AssistantMessage, CustomMessage, ToolResultMessage, BashExecutionMessage } from "@/lib/types";
import { UserMessageView } from "./message-view/UserMessage";
import { AssistantMessageView } from "./message-view/AssistantMessage";
import { BashExecutionView, CompactionMessageView, CustomMessageView } from "./message-view/CustomMessages";

interface Props {
  message: AgentMessage;
  isStreaming?: boolean;
  toolResults?: Map<string, ToolResultMessage>;
  modelNames?: Record<string, string>;
  cwd?: string;
  onOpenFile?: OpenFileHandler;
  entryId?: string;
  onFork?: (entryId: string) => void;
  forking?: boolean;
  onNavigate?: (entryId: string) => void;
  prevAssistantEntryId?: string;
  onEditContent?: (message: UserMessage) => void;
  showTimestamp?: boolean;
  prevTimestamp?: number;
  sessionId?: string;
  /**
   * Files this turn wrote, derived by the caller from the whole turn's
   * successful write/edit tool calls. ChatWindow computes this because the
   * saved-message path splits tool calls into their own entries, leaving the
   * final answer text-only.
   */
  writtenFiles?: WrittenFile[];
  /** This answer closes a finished turn; its result row (and 이번 턴) replaces the segment file chips. */
  hasTurnSummary?: boolean;
  /** Hidden English rendering of this user message from older transcripts (user-input-interpreter, retired 2026-11-20); shown collapsed under the bubble. */
  inputTranslation?: string;
  /** A failed attempt the core retried within the same turn (`isRecoveredAssistantError`); drawn as a muted line, not an alert. */
  recoveredError?: boolean;
  /** Inside the conversation transcript: draw the compact model header (true) or none (false). Unset keeps the standalone header. */
  turnHeader?: boolean;
}

function haveSameRelevantToolResults(
  message: AgentMessage,
  previous: Map<string, ToolResultMessage> | undefined,
  next: Map<string, ToolResultMessage> | undefined,
): boolean {
  if (previous === next || message.role !== "assistant") return true;
  for (const block of (message as AssistantMessage).content ?? []) {
    if (block.type === "toolCall" && previous?.get(block.toolCallId) !== next?.get(block.toolCallId)) {
      return false;
    }
  }
  return true;
}

export const MessageView = memo(function MessageView({ message, isStreaming, toolResults, modelNames, cwd, onOpenFile, entryId, onFork, forking, onNavigate, prevAssistantEntryId, onEditContent, showTimestamp, prevTimestamp, sessionId, writtenFiles, hasTurnSummary, inputTranslation, recoveredError, turnHeader }: Props) {
  if (message.role === "user") {
    return <UserMessageView message={message as UserMessage} cwd={cwd} onOpenFile={onOpenFile} entryId={entryId} onFork={onFork} forking={forking} onNavigate={onNavigate} prevAssistantEntryId={prevAssistantEntryId} onEditContent={onEditContent} inputTranslation={inputTranslation} />;
  }
  if (message.role === "assistant") {
    return <AssistantMessageView message={message as AssistantMessage} isStreaming={isStreaming} toolResults={toolResults} modelNames={modelNames} cwd={cwd} onOpenFile={onOpenFile} showTimestamp={showTimestamp} prevTimestamp={prevTimestamp} sessionId={sessionId} entryId={entryId} writtenFiles={writtenFiles} hasTurnSummary={hasTurnSummary} recoveredError={recoveredError} turnHeader={turnHeader} />;
  }
  if (message.role === "toolResult") {
    // Rendered inline under its toolCall — skip standalone rendering if paired
    return null;
  }
  if (message.role === "custom") {
    if ((message as CustomMessage).customType === "compaction") {
      return <CompactionMessageView message={message as CustomMessage} />;
    }
    return <CustomMessageView message={message as CustomMessage} cwd={cwd} onOpenFile={onOpenFile} />;
  }
  if (message.role === "bashExecution") {
    return <BashExecutionView message={message as BashExecutionMessage} sessionId={sessionId} />;
  }
  return null;
}, (prev, next) => {
  return prev.message === next.message
    && prev.isStreaming === next.isStreaming
    && haveSameRelevantToolResults(prev.message, prev.toolResults, next.toolResults)
    && prev.modelNames === next.modelNames
    && prev.cwd === next.cwd
    && prev.onOpenFile === next.onOpenFile
    && prev.entryId === next.entryId
    && prev.onFork === next.onFork
    && prev.forking === next.forking
    && prev.onNavigate === next.onNavigate
    && prev.prevAssistantEntryId === next.prevAssistantEntryId
    && prev.onEditContent === next.onEditContent
    && prev.showTimestamp === next.showTimestamp
    && prev.prevTimestamp === next.prevTimestamp
    && prev.sessionId === next.sessionId
    && prev.hasTurnSummary === next.hasTurnSummary
    && prev.inputTranslation === next.inputTranslation
    && prev.recoveredError === next.recoveredError
    && prev.turnHeader === next.turnHeader;
});

export { AskAnswerList } from "./message-view/ToolCallBlock";
