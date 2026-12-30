/** The server stores recovery instructions as user messages. Keep the same boundary in the UI and handoff. */

/**
 * 끊긴 바깥 행동을 되풀이하지 않게 하는 공통 문장(2026-11-02, DSH 슈퍼에이전트의 복구 노트를 참고). 재시작으로 결과를
 * 받지 못한 push·배포·댓글은 이미 반영됐을 수 있어, 다시 하기 전에 반영 여부부터 본다.
 */
const EXTERNAL_ACTION_RECHECK =
  "끊기기 전에 바깥에 영향을 주는 행동(커밋·push, `git_finalize`·`git_integrate`, 배포·`update.sh`, CI 재실행, 이슈·PR 댓글, 메시지 전송)을 하던 중이었다면 "
  + "다시 하기 전에 그 결과가 이미 반영됐는지 `git log`·`git status`·원격 브랜치, `gh run list`, 배포 로그, 해당 페이지로 먼저 확인하고, 반영됐으면 되풀이하지 않는다. ";

/** 업데이트·재시작으로 abort된 세션에 새 서버가 넣는 재개 지시. */
export const INTERRUPT_RESUME_MESSAGE =
  "[자동 재개] CUELO 업데이트·재시작 때문에 이 세션의 진행 중 작업이 중단(abort)됐다. 서버가 새 버전으로 다시 떴다. "
  + "중단 직전에 돌던 명령·도구 결과는 사라졌을 수 있으니 파일·프로세스 상태를 먼저 확인하고, 하던 작업을 이어서 진행한다. "
  + EXTERNAL_ACTION_RECHECK
  + "그때 돌던 SubAgent(task child)도 멈췄지만 기록은 남아 있다. 결과를 받지 못한 child에는 먼저 `write agent://<id>`로 이어서 하라고 보내 되살리고, "
  + "되살아나지 않으면(isolated 작업 공간 등) 남은 파일 상태를 확인한 뒤 새로 맡긴다. "
  + "이름을 붙여 띄운 서비스(`bash`의 `name`)도 서버와 함께 끝났으니 아직 필요하면 다시 띄운다.";

/** 서버가 갑자기 죽어(전원·강제 종료·크래시) abort 없이 끊긴 부모 세션용. 명령을 다시 실행하라고 하지 않는다. */
export const ABRUPT_RESUME_MESSAGE =
  "[자동 재개] CUELO 서버가 예기치 않게 종료돼 이 세션의 진행 중 작업이 중간에 끊겼다. 서버가 다시 떴다. "
  + "끊기기 직전에 돌던 명령·도구 결과는 사라졌을 수 있다. 그 명령을 그대로 다시 실행하지 말고, 파일·프로세스 상태를 먼저 확인한 뒤 하던 작업을 이어서 진행한다. "
  + EXTERNAL_ACTION_RECHECK
  + "그때 돌던 SubAgent(task child)도 멈췄지만 기록은 남아 있다. 결과를 받지 못한 child에는 먼저 `write agent://<id>`로 이어서 하라고 보내 되살리고, "
  + "되살아나지 않으면 남은 파일 상태를 확인한 뒤 새로 맡긴다.";

/** 업데이트 drain이 abort했지만 업데이트가 교체 없이 실패해, 그대로 살아 있는 기존 서버가 다시 잇는 세션용. */
export const UPDATE_FAILED_RESUME_MESSAGE =
  "[자동 재개] CUELO 업데이트의 세션 정지 단계가 이 세션의 진행 중 작업을 중단(abort)했지만, 업데이트가 실패해 기존 서버가 그대로 돌고 있다(새 버전으로 바뀌지 않았다). "
  + "중단 직전에 돌던 명령·도구 결과는 사라졌을 수 있으니 파일·프로세스 상태를 먼저 확인하고, 하던 작업을 이어서 진행한다. "
  + EXTERNAL_ACTION_RECHECK
  + "그때 돌던 SubAgent(task child)도 멈췄지만 기록은 남아 있다. 결과를 받지 못한 child에는 먼저 `write agent://<id>`로 이어서 하라고 보내 되살리고, "
  + "되살아나지 않으면(isolated 작업 공간 등) 남은 파일 상태를 확인한 뒤 새로 맡긴다.";

/** 예전 재개 지시 문구. 이미 저장된 세션 기록의 재개 안내를 계속 이어짐으로 읽으려고 남긴다. */
const PREVIOUS_RESUME_MESSAGES: ReadonlySet<string> = new Set([
  // 2026-12-25 이전
  "[자동 재개] CUELO 업데이트·재시작 때문에 이 세션의 진행 중 작업이 중단(abort)됐다. 서버가 새 버전으로 다시 떴다. "
  + "중단 직전에 돌던 명령·도구 결과는 사라졌을 수 있으니 파일·프로세스 상태를 먼저 확인하고, 하던 작업을 이어서 진행한다. "
  + EXTERNAL_ACTION_RECHECK
  + "그때 돌던 SubAgent(task child)도 멈췄지만 기록은 남아 있다. 결과를 받지 못한 child에는 먼저 `write agent://<id>`로 이어서 하라고 보내 되살리고, "
  + "되살아나지 않으면(isolated 작업 공간 등) 남은 파일 상태를 확인한 뒤 새로 맡긴다.",
  // 2026-11-02 이전
  "[자동 재개] CUELO 업데이트·재시작 때문에 이 세션의 진행 중 작업이 중단(abort)됐다. 서버가 새 버전으로 다시 떴다. "
  + "중단 직전에 돌던 명령·도구 결과는 사라졌을 수 있으니 파일·프로세스 상태를 먼저 확인하고, 하던 작업을 이어서 진행한다. "
  + "그때 돌던 SubAgent(task child)도 멈췄지만 기록은 남아 있다. 결과를 받지 못한 child에는 먼저 `write agent://<id>`로 이어서 하라고 보내 되살리고, "
  + "되살아나지 않으면(isolated 작업 공간 등) 남은 파일 상태를 확인한 뒤 새로 맡긴다.",
  "[자동 재개] CUELO 서버가 예기치 않게 종료돼 이 세션의 진행 중 작업이 중간에 끊겼다. 서버가 다시 떴다. "
  + "끊기기 직전에 돌던 명령·도구 결과는 사라졌을 수 있다. 그 명령을 그대로 다시 실행하지 말고, 파일·프로세스 상태를 먼저 확인한 뒤 하던 작업을 이어서 진행한다. "
  + "그때 돌던 SubAgent(task child)도 멈췄지만 기록은 남아 있다. 결과를 받지 못한 child에는 먼저 `write agent://<id>`로 이어서 하라고 보내 되살리고, "
  + "되살아나지 않으면 남은 파일 상태를 확인한 뒤 새로 맡긴다.",
  "[자동 재개] CUELO 업데이트의 세션 정지 단계가 이 세션의 진행 중 작업을 중단(abort)했지만, 업데이트가 실패해 기존 서버가 그대로 돌고 있다(새 버전으로 바뀌지 않았다). "
  + "중단 직전에 돌던 명령·도구 결과는 사라졌을 수 있으니 파일·프로세스 상태를 먼저 확인하고, 하던 작업을 이어서 진행한다. "
  + "그때 돌던 SubAgent(task child)도 멈췄지만 기록은 남아 있다. 결과를 받지 못한 child에는 먼저 `write agent://<id>`로 이어서 하라고 보내 되살리고, "
  + "되살아나지 않으면(isolated 작업 공간 등) 남은 파일 상태를 확인한 뒤 새로 맡긴다.",
]);

/** 업데이트를 시작한 세션에 복귀 뒤 넣는 성공 통지의 첫 줄. 다음 줄은 `requestId=… stageHash=…`다. */
export const UPDATE_WAKE_HEADLINE = "[하네스 통지] 이 세션이 시작한 CUELO 업데이트가 끝나 런타임이 새 버전으로 교체됐고, 이 세션이 그 위에서 재개됐습니다.";

/** 성공 통지의 마지막 줄. 이 줄 뒤에 붙은 글은 하네스가 아니라 사용자가 쓴 것이다. */
export const UPDATE_WAKE_LAST_LINE = "산출물 정리는 백그라운드로 따로 진행되며 그 상태는 화면 상단 줄에 표시됩니다. 정리 결과를 기다리지 마세요.";

/** 업데이트를 시작한 세션에 넣는 실패 통지의 첫 줄. 다음 줄은 `requestId=… stageHash=…`다. */
export const UPDATE_FAILURE_HEADLINE = "[하네스 통지] 이 세션이 시작한 CUELO 업데이트가 실패했습니다.";

/** 실패 통지의 마지막 줄. */
export const UPDATE_FAILURE_LAST_LINE = "사용자 발화가 아니라 하네스 통지입니다. 사용자에게 실패를 보고하고, 원인에 맞춰 다음 행동을 정하세요.";

/** An attachment, an extra text block or a note after the final line is a user's own input. */
export function isHarnessResumeNotice(content: string | readonly { type: string; text?: string }[]): boolean {
  const text = typeof content === "string" ? content
    : content.length === 1 && content[0].type === "text" ? content[0].text : undefined;
  if (!text || text[0] !== "[") return false;
  if (text === INTERRUPT_RESUME_MESSAGE || text === ABRUPT_RESUME_MESSAGE || text === UPDATE_FAILED_RESUME_MESSAGE || PREVIOUS_RESUME_MESSAGES.has(text)) return true;
  return (text.startsWith(`${UPDATE_WAKE_HEADLINE}\nrequestId=`) && text.endsWith(`\n${UPDATE_WAKE_LAST_LINE}`))
    || (text.startsWith(`${UPDATE_FAILURE_HEADLINE}\nrequestId=`) && text.endsWith(`\n${UPDATE_FAILURE_LAST_LINE}`));
}
