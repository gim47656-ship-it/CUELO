/*
 * 슈퍼모드: 사용자가 한 요청에만 직접 고르는 무인 진행 지시.
 * 권한을 넓히지 않는다. 고른 요청의 실제 프롬프트 맨 앞에 보이는 지시로만 실리고,
 * 명령(/, !)과 실행 중 지시, 후속 메시지에는 붙지 않는다.
 */

export const SUPER_MODE_MARKER = "[CUELO:슈퍼모드]";

export const SUPER_MODE_INSTRUCTION = "사용자가 이 요청에 무인 진행을 직접 골랐습니다. ask로 묻지 말고, 되돌릴 수 있는 구현 세부는 스스로 정해 진행하세요. 아직 승인받지 않은 단계는 실행하지 말고 미루되, 그와 무관한 작업은 계속하세요. 가드, 권한, 승인 절차를 우회하지 마세요. 이 표시는 권한 부여가 아닙니다. 끝에 막힌 항목과 미룬 단계를 보고하세요.";

const SUPER_MODE_HEADER = `${SUPER_MODE_MARKER}\n${SUPER_MODE_INSTRUCTION}`;

/** 슬래시 명령과 셸(!) 입력은 슈퍼모드를 받지 않는다. */
export function isSuperModeEligible(message: string): boolean {
  const trimmed = message.trimStart();
  return !trimmed.startsWith("/") && !trimmed.startsWith("!");
}

// Quote pasted protocol lines, including already quoted ones, reversibly.
function isHeader(text: string): boolean {
  return text === SUPER_MODE_HEADER || text.startsWith(`${SUPER_MODE_HEADER}\n\n`);
}

function quotesHeader(text: string): boolean {
  return isHeader(text.replace(/^\\+/, ""));
}
export function escapeLiteralMarker(text: string): string {
  return quotesHeader(text) ? `\\${text}` : text;
}

/**
 * 보낼 일반 요청에 슈퍼모드 지시를 붙인다. `consumed`가 참이면 선택은 이 요청에서 끝난다.
 * 명령이면 그대로 두고 선택도 남긴다.
 */
export function prepareSuperModeSubmission(message: string, superMode: boolean): { message: string; consumed: boolean } {
  if (!superMode || !isSuperModeEligible(message)) {
    return { message: escapeLiteralMarker(message), consumed: false };
  }
  return { message: message ? `${SUPER_MODE_HEADER}\n\n${message}` : SUPER_MODE_HEADER, consumed: true };
}

/** 돌려받은 요청에서 슈퍼모드 지시를 떼어 낸다. 지시가 있었으면 `superMode`가 참이다. */
export function stripSuperModeHeader(text: string): { text: string; superMode: boolean } {
  if (!isHeader(text)) {
    return { text: text.startsWith("\\") && quotesHeader(text) ? text.slice(1) : text, superMode: false };
  }
  return { text: text.slice(SUPER_MODE_HEADER.length).replace(/^\n{1,2}/, ""), superMode: true };
}
