/*
 * 슈퍼모드: 사용자가 한 요청에만 직접 고르는 무인 진행 지시.
 * 권한을 넓히지 않는다. 고른 요청의 실제 프롬프트 맨 앞에 보이는 지시로만 실리고,
 * 명령(/, !)과 실행 중 지시, 후속 메시지에는 붙지 않는다.
 */

import { OPENAI_PERSISTENT_HEADER, quotesHeader, SUPER_MODE_HEADER } from "../../lib/harness-contracts/super-mode";

/** 슬래시 명령과 셸(!) 입력은 슈퍼모드를 받지 않는다. */
export function isSuperModeEligible(message: string): boolean {
  const trimmed = message.trimStart();
  return !trimmed.startsWith("/") && !trimmed.startsWith("!");
}

// Quote pasted protocol lines, including already quoted ones, reversibly.
export function escapeLiteralMarker(text: string): string {
  return quotesHeader(text) ? `\\${text}` : text;
}

/**
 * 보낼 일반 요청에 슈퍼모드 지시를 붙인다. `consumed`가 참이면 선택은 이 요청에서 끝난다.
 * 명령이면 그대로 두고 선택도 남긴다.
 */
export function prepareSuperModeSubmission(message: string, superMode: boolean, persistent?: "openai" | "openai-codex"): { message: string; consumed: boolean } {
  if (!superMode || !isSuperModeEligible(message)) {
    return { message: escapeLiteralMarker(message), consumed: false };
  }
  if (!message.trim()) return { message: message ? `${SUPER_MODE_HEADER}\n\n${message}` : SUPER_MODE_HEADER, consumed: true };
  const header = persistent === "openai" ? OPENAI_PERSISTENT_HEADER : SUPER_MODE_HEADER;
  const task = persistent === "openai-codex" ? `+persistent\n${message}` : message;
  return { message: `${header}\n\n${task}`, consumed: true };
}
