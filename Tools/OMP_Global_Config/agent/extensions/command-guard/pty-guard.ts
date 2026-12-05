/**
 * 2026-12-05 사용자 결정(「이거좀 없애고좀 백그라운드로돌려서 막아놔라진짜」): bash `pty: true`는 CUELO 웹에
 * 터미널 패널을 열고, 사용자가 그 패널에 친 글자가 실행을 끊는다. 긴 검사는 pty 없이 돌리면 60초 뒤 자동
 * background로 넘어가고, 그 완료 종료 코드는 cross_review 선언 검사로도 인정된다. 서비스(`name`)만 예외다.
 */
export function matchPtyBash(input: { pty?: unknown; name?: unknown }): string | undefined {
  if (input.pty !== true) return undefined;
  if (typeof input.name === "string" && input.name.trim() !== "") return undefined;
  return "[PtyGuard] bash pty는 쓰지 않습니다. pty 없이 다시 실행하세요. 60초가 넘는 명령은 자동으로 background로 넘어가고 완료 결과와 종료 코드가 전달되며, cross_review 선언 검사로도 인정됩니다.";
}
