"use client";

import { useCallback, type RefObject } from "react";
import type { ChatInputHandle } from "../ChatInput";
import { buildAtMentionText, buildFileLineMentionText } from "@/lib/file-fuzzy";
import type { WorkspacePinDecision } from "@/lib/workspace-layout";
import type { WorkspaceLayoutDispatch } from "./types";

/**
 * What the file view, the palette and the screenshot viewer hand to the composer: the text or files go in at
 * the cursor, then the shell returns to the conversation and focuses the input. Nothing is sent.
 */
export function useComposerBridge({
  chatInputRef,
  pinDecision,
  isCompactWorkspace,
  setCompactDrawerOpen,
  requestComposerFocus,
  dispatchWorkspaceLayout,
}: {
  chatInputRef: RefObject<ChatInputHandle | null>;
  pinDecision: WorkspacePinDecision;
  isCompactWorkspace: boolean;
  setCompactDrawerOpen: (open: boolean) => void;
  requestComposerFocus: () => void;
  dispatchWorkspaceLayout: WorkspaceLayoutDispatch;
}) {
  const returnToComposer = useCallback(() => {
    if (pinDecision.deck === "view-stack") {
      dispatchWorkspaceLayout({ type: "select-view", view: "chat" });
    }
    if (isCompactWorkspace) setCompactDrawerOpen(false);
    requestComposerFocus();
  }, [dispatchWorkspaceLayout, isCompactWorkspace, pinDecision.deck, requestComposerFocus, setCompactDrawerOpen]);

  // Same @mention format as the chat input's @ autocomplete, so the agent's
  // read tool resolves it the same way (it strips the @ prefix).
  const handleAtMention = useCallback((relativePath: string, isDir: boolean) => {
    chatInputRef.current?.insertText(buildAtMentionText(relativePath, isDir));
    returnToComposer();
  }, [chatInputRef, returnToComposer]);

  const handleFileLineMention = useCallback((relativePath: string, startLine: number, endLine: number) => {
    chatInputRef.current?.insertText(buildFileLineMentionText(relativePath, startLine, endLine));
    returnToComposer();
  }, [chatInputRef, returnToComposer]);

  // 스크린샷 확대창의 「이 화면 수정 요청」: 붙여넣기와 같은 첨부 경로로 붙이고, 표시한 구역 설명이 있으면
  // 커서 자리에 넣은 뒤 입력창으로 돌아간다. 보내지 않는다.
  const attachToComposer = useCallback((files: File[], text?: string) => {
    const input = chatInputRef.current;
    if (!input) return false;
    input.addAttachments(files);
    if (text) input.insertText(text);
    returnToComposer();
    return true;
  }, [chatInputRef, returnToComposer]);

  // 파일 보기 「이 요소 수정 요청」: 위치 설명을 커서 자리에 넣고 입력창으로 돌아간다(줄 멘션과 같은 길).
  const insertIntoComposer = useCallback((text: string) => {
    chatInputRef.current?.insertText(text);
    returnToComposer();
  }, [chatInputRef, returnToComposer]);

  return { handleAtMention, handleFileLineMention, attachToComposer, insertIntoComposer };
}
