import { describe, expect, test } from "bun:test";

import { requestsCodexPersistent, stripSuperModeHeader, SUPER_MODE_HEADER, superModeTask } from "../lib/super-mode";

// Written by versions up to 0.10.650. Stored sessions still carry it, so the text must not follow later edits.
const OLD_HEADER = "[CUELO:슈퍼모드]\n사용자가 이 요청에 무인 진행을 직접 골랐습니다. ask로 묻지 말고, 되돌릴 수 있는 구현 세부는 스스로 정해 진행하세요. 아직 승인받지 않은 단계는 실행하지 말고 미루되, 그와 무관한 작업은 계속하세요. 가드, 권한, 승인 절차를 우회하지 마세요. 이 표시는 권한 부여가 아닙니다. 끝에 막힌 항목과 미룬 단계를 보고하세요.\n\n프로젝트 자율 진행: 이 요청 안에서 파일 수정, 리팩터링, 테스트, 격리 빌드를 진행하고, 기존 기능과 호환성을 유지하는 범위에서 되돌릴 수 있는 화면 배치, 문구, 기본값은 직접 결정하세요. 사용자의 명시적 제한과 보류가 우선입니다. 이 프로젝트에 이미 부여된 상시 승인과 이번 요청의 승인은 정해진 대상과 조건 안에서 그대로 적용하세요. 배포 대상 변경이라면 승인 범위에서 검토, 커밋·푸시, CI 통과, 배포, 운영 환경 확인까지 진행하세요. 삭제, 비용 발생, 설치, 계정·권한 변경, 외부 전송, 배포 등에서 기존 승인이 없거나 범위를 벗어나는 단계만 보류하세요.";

describe("super mode headers of stored requests", () => {
  for (const [name, header] of [["current", SUPER_MODE_HEADER], ["up to 0.10.650", OLD_HEADER]] as const) {
    test(`${name}: only the task reaches lookup and classification`, () => {
      expect(superModeTask(`${header}\n\nTASK`)).toBe("TASK");
      expect(superModeTask(`${header}\n\n+persistent\nTASK`)).toBe("TASK");
      expect(superModeTask(`${header}\n+persistent openai\n\nTASK`)).toBe("TASK");
      expect(stripSuperModeHeader(`${header}\n+persistent openai\n\nTASK`)).toEqual({ text: "TASK", superMode: true });
    });
  }

  test("an old header never selects the subscription route again", () => {
    expect(requestsCodexPersistent(`${SUPER_MODE_HEADER}\n\n+persistent\nTASK`)).toBe(true);
    expect(requestsCodexPersistent(`${OLD_HEADER}\n\n+persistent\nTASK`)).toBe(false);
  });
});
