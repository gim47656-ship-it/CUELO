"use client";

import { useCallback } from "react";
import { UPKEEP_TEXT } from "../upkeep/text";
import { copyText } from "@/lib/clipboard";
import { getDraft, setDraft } from "@/lib/draft-store";

/**
 * 보수 점검판의 「작업 프롬프트로 새 세션」과 보안점검의 「고치기 맡기기」. 그 저장소의 새 세션 입력창 초안(`new:<cwd>`, ChatWindow의
 * draftKey)에 프롬프트를 넣고 새 세션 화면을 연다. 보내지는 않는다. 이미 쓰던 초안은 지우지 않고
 * 빈 줄 뒤에 붙이며(같은 프롬프트가 이미 있으면 그대로) 첨부도 그대로 둔다. 저장소를 못 찾았으면 복사해 두고 사이드바에서 고르게 한다.
 */
export function useStartUpkeepSession({
  handleNewSession,
  isCompactWorkspace,
  requestComposerFocus,
  setCompactDrawerOpen,
  setUpkeepNotice,
  setPlaceOpen,
  autoWorktree,
}: {
  handleNewSession: (sessionId: string, cwd: string, autoWorktree?: boolean) => void;
  isCompactWorkspace: boolean;
  requestComposerFocus: () => void;
  setCompactDrawerOpen: (open: boolean) => void;
  setUpkeepNotice: (message: string | null) => void;
  /** 버튼이 있던 전체 화면을 닫는다. */
  setPlaceOpen: (open: boolean) => void;
  /** 생략하면 보통 새 세션과 같다: 다른 세션이 같은 폴더를 쓸 때만 worktree에서 시작한다. */
  autoWorktree?: boolean;
}) {
  return useCallback((prompt: string, cwd: string | null) => {
    setPlaceOpen(false);
    if (!cwd) {
      copyText(prompt).then(
        () => setUpkeepNotice(UPKEEP_TEXT.noticeNoRepo),
        () => setUpkeepNotice(UPKEEP_TEXT.noticeNoRepoCopyFailed),
      );
      if (isCompactWorkspace) setCompactDrawerOpen(true);
      return;
    }
    const draftKey = `new:${cwd}`;
    const existing = getDraft(draftKey);
    if (!existing?.value.includes(prompt)) setDraft(draftKey, {
      value: existing?.value.trim() ? `${existing.value.trimEnd()}\n\n${prompt}` : prompt,
      images: existing?.images ?? [],
      documents: existing?.documents ?? [],
    });
    handleNewSession(`upkeep-${Date.now()}`, cwd, autoWorktree);
    requestComposerFocus();
    setUpkeepNotice(UPKEEP_TEXT.noticeDraft);
  }, [autoWorktree, handleNewSession, isCompactWorkspace, requestComposerFocus, setCompactDrawerOpen, setPlaceOpen, setUpkeepNotice]);
}
