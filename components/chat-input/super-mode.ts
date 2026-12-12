/*
 * 슈퍼모드: 사용자가 한 요청에만 직접 고르는 무인 진행 지시.
 * 권한을 넓히지 않는다. 고른 요청의 실제 프롬프트 맨 앞에 보이는 지시로만 실리고,
 * 명령(/, !)과 실행 중 지시, 후속 메시지에는 붙지 않는다.
 */

export const SUPER_MODE_MARKER = "[CUELO:슈퍼모드]";

// Keep the first paragraph identical to the RPC guard's unattended header.
const UNATTENDED = "사용자가 이 요청에 무인 진행을 직접 골랐습니다. ask로 묻지 말고, 되돌릴 수 있는 구현 세부는 스스로 정해 진행하세요. 아직 승인받지 않은 단계는 실행하지 말고 미루되, 그와 무관한 작업은 계속하세요. 가드, 권한, 승인 절차를 우회하지 마세요. 이 표시는 권한 부여가 아닙니다. 끝에 막힌 항목과 미룬 단계를 보고하세요.";
const UNATTENDED_HEADER = `${SUPER_MODE_MARKER}\n${UNATTENDED}`;
export const SUPER_MODE_INSTRUCTION = `${UNATTENDED}\n\n프로젝트 자율 진행: 이 요청 안에서 파일 수정, 리팩터링, 테스트, 격리 빌드를 진행하고, 기존 기능과 호환성을 유지하는 범위에서 되돌릴 수 있는 화면 배치, 문구, 기본값은 직접 결정하세요. 사용자의 명시적 제한과 보류가 우선입니다. 삭제, 비용 발생, 설치, 계정이나 권한 변경, 외부 전송, 배포에는 별도 승인이 필요합니다.`;

const SUPER_MODE_HEADER = `${SUPER_MODE_MARKER}\n${SUPER_MODE_INSTRUCTION}`;

/** 슬래시 명령과 셸(!) 입력은 슈퍼모드를 받지 않는다. */
export function isSuperModeEligible(message: string): boolean {
  const trimmed = message.trimStart();
  return !trimmed.startsWith("/") && !trimmed.startsWith("!");
}

// Quote pasted protocol lines, including already quoted ones, reversibly.
function isHeader(text: string, header: string): boolean {
  return text === header || text.startsWith(`${header}\n\n`);
}

function quotesHeader(text: string): boolean {
  return isHeader(text.replace(/^\\+/, ""), UNATTENDED_HEADER);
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

/** Older unattended requests did not delegate project choices. Restore their text without opting in. */
export function stripSuperModeHeader(text: string): { text: string; superMode: boolean } {
  if (!isHeader(text, UNATTENDED_HEADER)) {
    return { text: text.startsWith("\\") && quotesHeader(text) ? text.slice(1) : text, superMode: false };
  }
  const superMode = isHeader(text, SUPER_MODE_HEADER);
  const header = superMode ? SUPER_MODE_HEADER : UNATTENDED_HEADER;
  return { text: text.slice(header.length).replace(/^\n\n/, ""), superMode };
}
