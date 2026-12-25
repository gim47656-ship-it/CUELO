// Generated from Tools/OMP_Global_Config/agent/extensions/lib/super-mode.ts by bin/sync-harness-contracts.mjs. Edit the source, then rerun the script.
// The web composer, memory lookup and local effort judge must recognize the same envelope.
export const SUPER_MODE_MARKER = "[CUELO:슈퍼모드]";

// Keep the first paragraph identical to the RPC guard's unattended header.
const UNATTENDED = "사용자가 이 요청에 무인 진행을 직접 골랐습니다. ask로 묻지 말고, 되돌릴 수 있는 구현 세부는 스스로 정해 진행하세요. 아직 승인받지 않은 단계는 실행하지 말고 미루되, 그와 무관한 작업은 계속하세요. 가드, 권한, 승인 절차를 우회하지 마세요. 이 표시는 권한 부여가 아닙니다. 끝에 막힌 항목과 미룬 단계를 보고하세요.";
const UNATTENDED_HEADER = `${SUPER_MODE_MARKER}\n${UNATTENDED}`;
const PROJECT_SCOPE = `${UNATTENDED}\n\n프로젝트 자율 진행: 이 요청 안에서 파일 수정, 리팩터링, 테스트, 격리 빌드를 진행하고, 기존 기능과 호환성을 유지하는 범위에서 되돌릴 수 있는 화면 배치, 문구, 기본값은 직접 결정하세요. 사용자의 명시적 제한과 보류가 우선입니다.`;
const PREVIOUS_HEADERS = [
  "이 프로젝트에 이미 부여된 상시 승인과 이번 요청의 승인은 정해진 대상과 조건 안에서 그대로 적용하세요. 배포 대상 변경이라면 승인 범위에서 검토, 커밋·푸시, CI 통과, 배포, 운영 환경 확인까지 진행하세요. 삭제, 비용 발생, 설치, 계정·권한 변경, 외부 전송, 배포 등에서 기존 승인이 없거나 범위를 벗어나는 단계만 보류하세요.",
  "삭제, 비용 발생, 설치, 계정이나 권한 변경, 외부 전송, 배포에는 별도 승인이 필요합니다.",
].map((ending) => `${SUPER_MODE_MARKER}\n${PROJECT_SCOPE} ${ending}`);
export const SUPER_MODE_INSTRUCTION = `${PROJECT_SCOPE} 배포 대상 변경이라면 프로젝트의 배포 기준에 맞춰 검토, 커밋·푸시, CI 통과, 배포, 운영 환경 확인까지 진행하세요. 작업에 필요한 도구 설치와 로컬 설정, 권한 변경은 승인 없이 진행하세요. 비밀값이나 개인정보의 외부 전송, 비용 발생, 사용자 원본 데이터의 되돌릴 수 없는 대량 삭제, 실행 중인 다른 세션을 끊는 재시작만 기존 승인이 없으면 보류하세요.`;

export const SUPER_MODE_HEADER = `${SUPER_MODE_MARKER}\n${SUPER_MODE_INSTRUCTION}`;
// Keep the separately billed API selection inside the generated header. A pasted
// first line in the user's task must never opt in to this route.
export const OPENAI_PERSISTENT_HEADER = `${SUPER_MODE_HEADER}\n+persistent openai`;

function hasCodexPersistentLine(text: string, header: string): boolean {
  return text.startsWith(header) && /^\n\n\+persistent[ \t]*\r?\n\s*\S/.test(text.slice(header.length));
}

/** Only the current generated header and a nonempty task opt into the subscription route. */
export function requestsCodexPersistent(text: string): boolean {
  return hasCodexPersistentLine(text, SUPER_MODE_HEADER);
}

function isHeader(text: string, header: string): boolean {
  return text === header || text.startsWith(`${header}\n\n`);
}

export function quotesHeader(text: string): boolean {
  return isHeader(text.replace(/^\\+/, ""), UNATTENDED_HEADER);
}

/** Older unattended requests did not delegate project choices. Restore their text without opting in. */
export function stripSuperModeHeader(text: string): { text: string; superMode: boolean } {
  if (!isHeader(text, UNATTENDED_HEADER)) {
    return { text: text.startsWith("\\") && quotesHeader(text) ? text.slice(1) : text, superMode: false };
  }
  const header = [`${PREVIOUS_HEADERS[0]}\n+persistent openai`, OPENAI_PERSISTENT_HEADER, SUPER_MODE_HEADER, ...PREVIOUS_HEADERS]
    .find((candidate) => isHeader(text, candidate));
  return { text: text.slice((header ?? UNATTENDED_HEADER).length).replace(/^\n\n/, ""), superMode: !!header };
}

// The short autonomy preamble is not a super-mode or billing opt-in. Only classifiers skip its exact text.
const AUTONOMY_PREFIX = "[자율 진행] 전체 문제를 이해하고 가장 효과적인 방법으로 끝까지 해결해라. 구현과 작업 분할은 스스로 판단하고, 기존 동작을 지키며 실제 실행 결과로 검증해라. 통과한 검사는 반복하지 말고 미확인 사항은 밝혀라.\n\n";

/** Only for lookup and classification. Never substitute this view for the actual prompt. */
export function superModeTask(prompt: string): string {
  if (prompt.startsWith(AUTONOMY_PREFIX) && prompt.length > AUTONOMY_PREFIX.length) return prompt.slice(AUTONOMY_PREFIX.length);
  if (!prompt.startsWith(SUPER_MODE_MARKER)) return prompt;
  const { text, superMode } = stripSuperModeHeader(prompt);
  if (!superMode) return prompt;
  // Stored requests carry the header of the version that sent them.
  return [SUPER_MODE_HEADER, PREVIOUS_HEADERS[0]].some((header) => hasCodexPersistentLine(prompt, header))
    ? text.slice(text.indexOf("\n") + 1) : text;
}
