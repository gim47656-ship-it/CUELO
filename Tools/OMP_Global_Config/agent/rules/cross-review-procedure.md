---
description: Before cross_review.
---

계열 교차검증. 목적은 결함을 많이 찾는 것이 아니라 사용자가 요청한 작업을 안전하고 정확하게 끝내는 것이다. review는 Main과 Maker가 부르고 resolve는 Main 전용이다. 세부 동작의 정본은 `extensions/lib/cross-review.ts`다.

## 역할과 무엇이 통과를 막는가 (2026-12-07)

교차검수는 독립적인 게시 차단 검증이다. 일반 결함 탐색은 여기서 하지 않는다.
- 일반 작업은 변경 경로를 실행해 확인한다. 게시 게이트나 명시된 검토 요구가 없으면 여기서 끝낸다. 게이트 대상도 `highRisk:true`가 아니면 Sol 자문 없이 독립 검토로 바로 간다. 인증·권한, 데이터 손실, 게시·배포 등 실질적 고위험은 기존 검토를 유지하되 구조 사전 점검은 선택이다.
- Neon은 코드 교차검수에 참여하지 않는다. 수동 계획 자문은 교차검수를 대신하지 않는다.
- Main: 사용자 원문에서 필수 수용 조건, 유지할 기존 동작, 검수 제외 범위를 정해 `acceptance`에 적는다. 업무별 핵심 불변식(PLC 주소·신호 순서, 측정 단위·환산, 판정 기준, 저장 형식 등)은 프로젝트 AGENTS.md와 실제 코드에서 가져온다. Sol·Neon 후보는 사용자 요구와 실행 근거로 확인된 것만 고친다. 이미 검증한 내용은 다시 검수하지 않으며 최종 resolve를 책임진다.
- 교차검수 reviewer(OpenAI 자리 Astra, Anthropic 자리 Opus 5.6): 아래 셋만 blocker/major로 낸다. 각 지적은 `basis`, 실패 조건(`trigger`), 이번 변경이 그렇게 만드는 이유(`why`, 바뀐 코드 인용), 사용자나 호출자 영향(`impact`), 검토 파일의 `file`과 `line`을 갖는다.
  1. `request`: 명시된 사용자 요청이나 수용 조건의 누락(실패 경로 포함).
  2. `regression`: 이번 변경이 실제 호출자, API, 저장 데이터, 상태가 기대던 계약을 깨는 것.
  3. `safety`: 데이터 손실, 잘못된 대상 변경, 권한이나 신뢰 경계 위반(인증 우회, 비밀 노출), 오류, 시간 초과, 해석 불가 입력을 성공으로 처리하는 것.

첫 코드 검토에서는 변경으로 생긴 중복 판정, 복잡한 분기, 불필요한 계층, 근거 없는 타입 단언, 결과는 맞지만 원인 문맥을 잃는 오류 재포장도 살핀다. 실패를 성공이나 잘못된 기본값으로 숨긴 오작동은 safety로 차단한다. 구체적으로 어떤 수정이나 진단이 어려워졌는지 밝힐 수 있으면 해당 줄과 최소 개선안을 `minor`(`basis:"defect"`)로 남긴다. 위 세 차단 조건에 해당하는 결함을 참고 의견으로 낮추지 않는다.

일반 결함(`basis:"defect"`), 변경이 만들지 않은 기존 결함, 취향, 문체, 리팩터링, 구체적 실패 경로 없는 위험, 결함 없는 시험 추가 요구, 시험 개수는 막지 않는다. 막을 것이 없으면 지적 없이 통과한다. 2회차 이후 라운드는 새 감사가 아니다.

도구가 새 답의 지적만 분류해 원장에 남긴다(`narrowFinding`, 막지 않는 것은 `notBlocking` 이유와 결과의 NOTE). 경로를 모르는 minor·evidence·style과 동명 파일 지적, 근거 칸 없이 파일도 없는 major, `basis:"defect"`, 실패 조건이나 영향이 빠진 `request`·`regression`은 참고다. 바뀐 줄을 찍을 수 없는 요구 누락은 1회차에서만 받고, `criterion`이 수용 조건·사용자 요청·입력에 글자 그대로 있고 `symbol`이 그 검토 파일에 있을 때만 막는다. `safety`는 파일을 몰라도 막고, 실행해야 가려지는 것(`needs-run`)은 probe나 수정으로 정해질 때까지 막는다(`mustSettle`). 확인할 수 없으면 그 경우만 게시를 보류하고 같은 검수를 반복하지 않는다. `basis`를 주지 않은 답은 경로 없는 major 말고는 예전 기준으로 막는다. 이 표시가 없는 옛 원장 지적과 이미 확인된 차단은 새 기준으로 풀리지 않는다. 정책이 바뀌면 프롬프트 지문이 달라 옛 답은 재시도에 재사용되지 않는다.

근거(11-22~12-05 원장, `doc/history/2026/12/06-xr-lean`): 1회차 무지적 비율이 10월 38%에서 11-23 이후 4% 아래로 떨어졌고, 저자가 실행해 낸 probe의 56%를 검토자가 스스로 철회했다.

## review 호출

- authors는 코드를 쓴 모델 selector다. Anthropic·DeepSeek 저자는 OpenAI 자리 `crossReviewOpenAI`, 그 밖은 Anthropic 자리 `crossReviewAnthropic`이 검토한다(2026-11-08). 두 계열에 걸치면 둘 다 돈다. Main은 "main"을 쓸 수 있고, subagent는 자기 모델 selector를 준다. 새 라운드는 필수 자리만 부른다(2026-11-21, 옛 R*-ADV-*·R*-GGL-* 지적은 resolve에서 닫는다).
- `previousReviewId`를 주는 코드 검토는 직전 코드 검토 뒤 delta만 보며 바뀐 것이 없으면 거절한다. files와 acceptance를 생략하면 체인이 본 파일과 가장 늦은 acceptance를 이어받는다(carriedOver).
- OpenAI 자리를 agy headless가 먼저 답하던 경로(`modelRoles.crossReviewOpenAIAgy`, 2026-12-05)는 2026-12-07 사용자 결정으로 기본 설정에서 뺐고 2026-12-12에 코드를 지웠다. 옛 원장의 `parts[].fallback{model, kind}`는 그 경로가 남긴 표시다. 지적은 엔진이 아니라 자리(R*-OAI-*)에 속한다.
- files는 cwd 기준 상대 경로다. 모든 검토자는 강도 high 이하로 호출당 300KiB까지 받는다. 자리마다 최대 16묶음까지 같은 라운드로 심사하며 동시에 3개까지만 보낸다. 모든 자리가 작업 잔여 시간 안에서 라운드당 600초를 공유한다. 성공 없이 세 묶음이 실패하거나 공급자 한도·장애가 확인되면 해당 자리의 새 호출을 멈추고 저장된 답은 재사용한다. `base`(1회차 전용)는 HEAD 또는 그 조상 커밋이며 커밋된 변경을 보일 때 쓴다(대상의 작업 트리가 HEAD와 같아야 한다). 현재 HEAD를 주면 주지 않은 것과 같아 미커밋 변경을 심사한다.
- inputs(최대 10개)는 변경이 지켜야 할 명세·계약·호출자이며 통과에 묶인다(바뀌면 다시 검토). references(최대 10개)는 맥락뿐이다. 둘 다 파일당 200KiB, inputs 우선 합계 200KiB다. 비밀 경로, gitignore, 심볼릭 링크, 바이너리는 빠지고 skipped에 이유가 나온다. 이 경로 확인은 Linux의 /proc/self/fd에 기대므로 다른 OS에서는 읽지 않는다. 검사를 맞추려고 바꿀 시험은 `files`에 넣는다.
- 첫 라운드는 사용자 메시지(최초 요청 보존, 최근 우선, 32KiB, 비밀 가림)를 USER REQUEST로, 대상 파일을 부르거나 검사인 bash·eval 실행 최신 10건(24KiB)을 OBSERVED RUNS로 싣는다(2026-11-24, 11-25). acceptance가 경로로 부른 미커밋 변경은 맥락으로만 싣는다. 신고 증상 재현은 그 명령을 `checks`에 넣어 한다(2026-11-23).
- 문서와 작업 기록 데이터는 코드와 함께 오면 references로 옮기고 지적 대상에서 뺀다(2026-10-29). 비밀 파일(.env*, 키·인증서, id_*, agent.db, .npmrc, .netrc, .pypirc, .git-credentials, ~/.omp/agent 아래)과 개인키 블록은 보내지 않는다. 이름만 걸린 파일은 값만 [REDACTED]로 가린다. 파일 내용은 필수 자리의 provider(agy가 켜져 있으면 Google 포함)로 간다.
- 지적은 `severity`(blocker|major|minor, 없거나 모르면 답 전체를 해석 불가로 본다), `kind`(defect|evidence|style), `basis`, `origin`, 그리고 차단 지적이면 `trigger`, `impact`, `probe{steps, expectIfReal, expectIfNot?}`, `proof`(cited-line|reasoned|needs-run)를 갖는다. 줄 없는 요구 누락은 `criterion`과 `symbol`을 더한다.

## 라운드 구조

- **1회차**: 변경 전체를 독립적으로 본다.
- **2회차**(코드 검토 두 번째): 1회차에 차단 지적이 있고 코드가 바뀌었을 때만 연다. 직전 라운드 뒤 delta만 보이고, 열린 차단 지적마다 그 지적을 낸 자리에 `withdrawn|confirmed|unresolved` 판정을 받는다(판정 없는 지적은 기록하지 않는다). 새 지적은 delta에서 바뀐 줄에 걸린 것만 막고, 그 밖은 `outsideChange:"unanchored"` 참고다(2026-12-05).
- 같은 지적의 판정은 원래 실패 조건으로 한다. 다른 입력은 직전 수정이 새로 깨뜨린 계약이나 안전 문제일 때만 별도로 낸다. 후속 라운드의 새 `request`는 바뀐 줄과 함께 `criterion`에 수용 조건이나 입력에서 8자 이상의 근거를 그대로 인용해야 한다. 명시 요구를 없앤 수정은 회귀다. 기존 지적과 회귀·안전 판정은 유지한다.
- **probe**: `needs-run` 지적은 저자가 recipe를 돌려 `previousReviewId`와 `probeResults[{findingId, command, exitCode, output}]`로 체인당 한 번 판정을 받는다. 지적 파일과 묶인 입력이 그대로일 때만 심사하므로 그 파일을 고치기 전에 낸다. 코드 검토 횟수에 넣지 않는다. 출력은 건당 8KB, 합계 40KB다. 판정은 자문이고 자동으로 닫지 않는다. 확인되지 않은 `needs-run`은 참고다. `mustSettle` safety 지적만 예외로 확인될 때까지 막는다.
- **수정 확인**(`verifyFixes:true`, 체인당 한 번): 코드 검토를 다 쓴 뒤 남은 차단 지적만 확인한다. 유효한 철회가 없는 제출만 보내고(나머지는 `alreadyVerified`), 제출마다 지적이 나온 라운드의 사본부터의 diff를 보인다. 새 blocker/major는 마지막 수정이 만든 회귀·데이터 손실·보안 결함에만 쓴다. `unresolved`만 남은 제출은 수정 확인 뒤 선언 검사를 다시 통과하면 같은 근거로 resolve해 닫는다(2026-12-06).
- 같은 결함을 여러 자리·배치·라운드가 내면 뒤 지적에 `duplicateOf`가 붙는다(같은 경로, 3줄 이내, 주장 단어 절반 이상). 수정을 묶는 참고일 뿐 각 지적은 자기 근거로 닫는다.

## 종결 (resolve)

- 막는 지적: 코드나 시험이 있는 체인에서는 검토 파일의 blocker/major `defect`와 파일을 특정하지 못한 지적 가운데 위 분류가 참고로 돌리지 않은 것. 나머지는 `advisoryOpen`이다. 문서만 본 체인은 분류하지 않고 모든 지적을 닫는다(2026-12-02).
- `fixed`: 지적 파일(검토자가 본 수정이면 근거가 부른 검토 대상 코드 파일도)의 blob이 지적 뒤 바뀌고 그 뒤 선언 검사가 통과해야 한다. 코드가 그대로인 시험 누락 지적은 검토자의 철회와 새로 선언하거나 바꾼 검사의 통과가 함께 있어야 닫힌다. 2회차·수정 확인의 `withdrawn`도 종결 근거다.
- 철회는 지적별로 묶인다: 지적 파일, 묶인 입력, 수용 기준, 이름으로 이어진 다른 코드 파일(시험 제외)이 그대로면 유효하다. 관계없는 파일이나 시험만 바뀌면 유지된다(2026-12-06).
- `refuted`: 현재 내용에 묶인 probe 철회가 있어야 한다. 명세가 다루지 않는 보안 기본값(접근 제어, 범위 밖 입력, 인젝션)은 「명세가 요구하지 않는다」만으로 닫지 않는다(2026-11-22).
- `limit`: 1회차 참고성 지적에만 쓴다. 나중 라운드에서 새로 나온 차단 결함과 검토자가 `confirmed`한 지적은 `limit`로 닫지 않는다.
- `preexisting`: 같은 결함이 diff 기준 커밋에도 있고 diff가 넓히지 않았을 때다. probe 결과에 `baseline{revision, command, exitCode, output}`을 붙이고(revision은 체인 1회차 diff 기준의 전체 sha, 명령은 그 커밋의 깨끗한 worktree에서 이 세션에 실행), 지적을 낸 자리가 `preexisting` 판정을 내려야 한다. `platform`은 harness가 돌지 않는 비 Linux에서만 닫힌 채 실패하는 경우다(2026-12-04). 검토자가 `origin:"pre-existing"`으로 밝히고 바뀐 줄에 걸리지 않은 지적은 처음부터 참고이며 `preExistingFindings`로 사용자에게 따로 보고한다.
- 코드가 있는 체인은 선언한 `checks` 중 하나가 마지막 수정 뒤 bash에서 exit 0이어야 한다(`cd <dir> && <cmd>`는 루트에서 그대로 또는 `<dir>`을 cwd로 `<cmd>`만. 세션 cwd가 저장소 밖이면 `cd <저장소> && <cmd>`로 선언하고 그대로 또는 저장소를 cwd로 실행한다). 60초를 넘겨 background로 간 검사도 완료 전달의 `completed`와 정수 종료 코드로 인정한다(2026-12-05). bash `pty`는 쓰지 않는다. 파이프 등을 붙인 실행만 있으면 resolve와 `verifyFixes`가 선언한 명령을 직접 한 번 돌린다(2026-12-22). resolve는 새 검사를 더할 수 없다.
- 선언할 때는 실행한 명령을 그대로 쓴다. `python3 -c`, `python -c`, `bun -e`, `node -e`, `bun test`, `grep`의 작은따옴표 인자 안에 있는 `;`와 `|`는 셸 구분자가 아니다. 실제 파이프, 백그라운드 실행, `||` 등 실패를 가리는 연결은 허용하지 않는다. 일반 `RESOLVE`에서는 `mainAcceptance`를 생략하고, `nextStep`에 검사 실행이 나오면 그 명령의 성공을 확인한 다음 종결한다.
- 마지막 검토 뒤 바뀐 코드 파일은 `unreviewedChanges`로 나온다. 남은 코드 검토가 있으면 delta를 검토하고, 없으면 `unreviewedAcknowledgements[{path, evidence}]`에 그 내용에 실행한 검사를 적는다. 바뀐 시험 입력도 마지막 수정 뒤 검사 통과가 있어야 한다. 받아들인 확인 응답은 경로·blob이 그대로면 이어받는다.
- 지적을 낸 자리가 차단 지적을 `confirmed`하면 그 지적은 확인 응답과 검사만으로 닫히지 않고, 같은 저장소에서 그 경로와 blob을 덮던 이전 PASS는 `git_finalize`·`git_integrate`에서 쓰이지 않는다(2026-12-02).
- resolve는 여러 번에 나눠 보낼 수 있고, 받아들인 판정은 현재 내용에서도 유효하면 이어받는다. 통과 지문은 resolve 시점의 git blob이다. 다른 세션이 연 체인도 닫을 수 있다.

## 실패한 검토의 재시도 (2026-12-12)

- 형식 오류는 기존 재시도에서 같은 검토자에게 JSON 형식과 허용 등급을 다시 알린다. `advisory`를 자동으로 `minor`로 바꾸거나 원문을 명령으로 다시 보내지 않는다.
- 같은 검토 계획에서 한 자리의 모든 호출이 본문 없이 502, 503, 504, 529로 실패하면 첫 재시도만 그 자리의 예비 모델 `modelRoles.crossReviewAnthropicFallback` 또는 `crossReviewOpenAIFallback`(기본 Fable 5.2, Sol 6.2)으로 보낸다(2026-12-17부터 고정 조합 대신 설정을 읽는다). 예비 모델이 없거나, 그 자리와 다른 계열이거나, 주 검토 모델과 같으면 원래 모델을 쓴다. 일부만 실패하면 성공한 답을 보존하고 같은 모델에 실패한 부분만 다시 묻는다.
- 인증, 취소, 정책 거절과 실제 지적은 전환 사유가 아니다. 슈퍼모드도 HOLD면 게시와 배포를 보류하고 독립 작업을 계속한 뒤 막힌 사유를 보고한다. 자동 예외 승인은 없다.
- 실패가 줄어든 뒤라도 같은 실패가 반복되거나 두 번째 재시도 상한에 걸려 HOLD가 되면 안내를 확인한다. 직전과 같은 세션에서 미완료 호출이 모두 중단 또는 시간 초과이고 예산이 남았을 때만 원래 세션 Main이 `action:"review"`와 안내에 나온 최신 `previousReviewId`로 복구를 요청한다. 사용자가 대화창에서 승인하면 체인 전체에서 한 번만 실패한 호출을 다시 보낸다. 거부·취소·무응답, 계획 변경, 저장한 답 손상 시 보내지 않는다. 승인은 PASS나 게시 허가가 아니다. 기존 지적, 검사, resolve 조건은 그대로다.
- 최초 요청과 보통 재시도의 계획이 달라도 복구 기준은 마지막 실패 시도다. 그때와 지금의 계획을 대조하고 다른 계획에서 받은 답은 쓰지 않는다.
- 공급자 한도(2026-12-15 사용자 결정 「지금 gpt 한도거의없어서 그런건수정해줘야할듯한데」, 「한도에 걸린 쪽은 건너뛰고, 남은 검토자 한 명이 통과하면 통과로 처리」): 한 자리의 모든 호출이 한도로만 실패하고 다른 필수 자리가 모두 답하면 그 라운드는 통과할 수 있다(원장 `limitSkipped`). 자리가 하나뿐이었다면 `previousReviewId` 재시도가 한도 자리를 건너뛰고 다른 계열 자리에 맡긴다. 한도 자리 옆에 해석 불가·시간 초과가 있으면 그 자리만 다시 묻는다. 두 계열이 모두 한도면 재시도 시각까지 기다린다.

## 상한, HOLD, 체인

- 코드 검토는 기본 한 번이고 2회차는 위 조건에서만 연다(2026-12-02). 작업 단위의 코드 검토 상한은 3회이며 `supersedes`로 이은 체인과 같은 작업 트리에서 통과하지 않은 경로가 겹친 체인을 모두 센다(세션이 달라도). resolve 통과가 그 경로의 계산을 끝낸다(2026-12-05). 변경 크기는 검토 요구 기준이 아니다(2026-12-04).
- 작업 단위 실행 예산은 검토자 호출 48회, 대기 120분이다(2026-12-07, 네온 high 고정으로 60분에서 올림). 실패한 시도와 probe도 센다. 예산을 다 쓰면 HOLD다.
- 시간 초과, 공급자 오류, 해석 불가, 사용량 한도로 끝나지 못한 부분은 라운드를 쓰지 않는다. `previousReviewId`로 다시 부르면 실패한 부분만 한 번 다시 돌고, 같은 호출이 또 실패하면 HOLD다. 공급자가 알린 재시도 시각 전에는 그 자리를 부르지 않는다. 한도 자리는 위 「공급자 한도」대로 건너뛴다.
- 결과의 `action`이 다음 행동이다: RESOLVE, FIX, DELTA, VERIFY, RETRY, HOLD, PASS. 어떤 검토를 더 돌릴 수 있는지는 `nextReview` 한 곳이 정하고 review, resolve, 열린 체인 거절, `git_finalize`, Thin Main이 같은 판정을 쓴다. 호출 예산이나 시간 예산의 HOLD면 새 체인을 열거나 같은 검토를 반복하지 않고 근거와 함께 사용자에게 보고하며 게시를 보류한다. 코드 검토 상한의 HOLD면 아래 「왕복 줄이기」의 연장 검토(아직 쓰지 않았을 때), 그다음 Main 수용 순서로 끝낸다. 상한 도달은 PASS가 아니다.
- 같은 세션의 열린 체인과 파일이 겹치는 새 1회차는 거절되고 거절문이 그 체인과 돌릴 검사를 알린다. 닫을 수 없을 때만 `supersedes[{reviewId, reason}]`로 새 체인을 연다(2026-12-01). 같은 세션·cwd에서 같은 파일 묶음이나 `supersedes` 하나로 이어 연 체인은 앞 체인의 사본과 현재 코드의 차이만 보이고 열린 지적을 R0 ID로 이어받는다. 사본, 입력, 참고, 기준, 검사, 정책, 모델 중 확인할 수 없거나 바뀐 것이 있으면 전체를 다시 본다(2026-12-02, 12-05).
- 사용자 승인 예외(waiver)로 게시한 경로의 체인은 끝난 것으로 본다. 작업 단위의 PASS나 waiver는 같은 저장소(git 공통 디렉터리)의 같은 경로만 닫는다. waiver는 확인 창 없이 사유가 원장에 남는다(2026-12-05).

## 왕복 줄이기 (2026-12-09 사용자 결정)

- 총량: 한 작업 단위는 구조 사전 점검 1회, 코드 검토 3회, 상한 뒤 연장 검토 1회를 넘지 않고 모두 원장에서만 센다. 입력, 재시도, `supersedes`, 새 체인, 세션 재시작, 거절 경로 어느 것도 이 수를 늘리지 못한다. 검토자 호출 48회와 대기 120분 예산은 그 위에 그대로다. 정본은 `unitSpent`, `extensionRefusal`, `precheckRefusal`이다.
- 0회차(구조 사전 점검, 선택): `highRisk:true`여도 기본은 바로 교차 검토다. 자원 소유, 경쟁 상태, 잘못된 대상에 대한 변경이나 실패 처리에 별도 의견이 필요할 때만 Main이 첫 검토 전에 같은 코드 파일로 `lab_preflight {plan, files:[...]}`를 한 번 부를 수 있다. Maker는 Main에 요청한다. 점검 여부와 관계없이 정식 검토와 통과 요건은 같다. 점검했다면 한 검토의 코드 파일은 점검 기록 하나로 모두 덮여야 한다. 두 기록에 걸치거나 일부만 덮이면 파일 묶음을 나눠 따로 검토한다. 점검 뒤 파일이 바뀌어도 검토는 진행하고 점검 id, 내용 변경 여부, 점검 실패 여부를 기록한다. 호출 전에 `started`를 기록하지 못하면 호출하지 않는다. 호출 실패나 결과 유실도 한 번으로 세고 구조 의견이 없었다고 알린다. 다른 파일의 점검은 세지 않으며 통과하지 않은 같은 작업 단위의 두 번째 점검은 거절된다.
- 사전 점검과 첫 검토는 겹치는 코드 경로에만 같은 잠금을 쓴다. Main은 점검 결과를 받은 뒤 Maker에 알린다. 종료 뒤에도 결과가 없을 때만 기록 유실로 처리한다.
- 사전 점검의 본문 예산은 160KiB다. 파일별 몫을 넘는 코드(로컬 읽기 최대 4MiB)는 HEAD 대비 바뀐 부분과 주변 줄을 우선 보낸다. 일부 발췌·누락한 파일은 `omitted`에 남기며, 보여 줄 코드가 하나도 없으면 모델을 부르지 않고 실패로 기록한다.
- 재작성 차단: 체인의 나중 라운드(delta, verifyFixes)는 코드 파일 하나라도 직전 라운드가 본 줄의 절반을 넘게 바꾸거나 지웠으면 거절된다. 측정은 직전 라운드 사본과 현재 내용의 줄 diff에서 `-` 줄 수를 사본 줄 수로 나눈 값이다. 40줄 미만, 새 파일, 지우거나 옮긴 파일은 제외한다. 거절은 라운드와 호출을 쓰지 않는다. 길은 지적에 대한 최소 수정이고, 구조를 꼭 바꿔야 하면 아래 Main 수용으로 체인을 닫거나 사용자에게 연장 검토를 묻는다. 같은 경로의 새 체인도 같은 작업 단위라 이 길을 우회하지 못한다.
- 수용 한계: review에 `acceptedLimits`(최대 12개, 각 10~300자)를 주면 체인을 따라 이어지고 검토자 프롬프트의 별도 절로 간다. 검토자는 이를 지적으로 내지 않고, 위험하다고 보면 요약에 한 번 참고로만 적는다. 배포하지 않은 코드는 acceptance가 배포된 형식을 부르지 않는 한 하위 호환 의무가 없다. 나중 라운드에서 바꾸면 바뀐 것으로 보인다. 원장과 결과에 남을 뿐 도구가 지적을 닫거나 낮추지 않는다.
- 연장 검토(사용자 승인 필요): 코드 검토 상한으로 막힌 작업 단위는 구조를 다시 짜야 할 때 한 번만, 새 review에 막힌 체인을 `supersedes`로 적고 `capExtension:{reason}`(20자 이상)을 주어 현재 내용 전체를 다시 검토받는다. Main만 줄 수 있고(subagent는 거절된다) `userQuote`에 사용자의 승인 문장을 8자 이상 그대로 옮긴다. 그 문장은 이 세션의 사용자 메시지(도구, assistant, 시스템 글은 세지 않는다)에 그대로 있어야 하고 그 작업 단위의 마지막 코드 검토 기록보다 뒤에 한 말이어야 한다. 원장과 결과에는 인용문과 그 메시지 시각만 남는다. 호출이나 시간 예산이 원인일 때, 상한 전, 연장을 이미 썼을 때, 나중 라운드에서는 이유와 함께 거절된다. 연장 라운드는 열린 지적을 모두 이어받고, 그 뒤에는 delta, verifyFixes, 두 번째 연장이 없다. 검토자를 부른 연장 시도는 실패해도 쓴 것이라 그 id로 다시 시도해도 거절되고, 검토자를 한 번도 부르지 않은 실패만 다시 시도할 수 있다. 호출 전 거절은 쓰지 않는다.
- Main 수용: 작업 단위가 코드 검토 상한을 다 써서 `nextReview`가 none이면(연장을 썼는지와 무관하다. 다시 돌릴 수 있는 실패 검토나 남은 delta, verifyFixes가 있으면 아니다) Main이 `cross_review resolve {reviewId, mainAcceptance:true, resolutions, unreviewedAcknowledgements}`로 이어받아 끝낸다. 열린 차단 지적마다 fixed|limit|refuted|preexisting|platform 상태와 40자 이상의 근거가 있어야 하며, 검토자가 confirmed한 지적도 이렇게 닫힌다. 마지막 라운드 뒤 바뀐 코드와 검토한 시험 파일은 확인 응답에 적고, 선언 검사는 마지막 수정 뒤 통과해야 한다. 모델을 부르지 않고 `cross-review-resolve`의 `pass:true`, `acceptedBy:"main"`, `mainClosed`로 남아 게시 게이트가 그대로 쓴다. Main 전용이며, Main은 사용자 보고에 이렇게 닫은 지적을 상태와 함께 모두 적는다.

## 1차 검토 (2026-12-15, Sol 6.2)

- `highRisk:true`인 코드 체인의 첫 review 직전에만 같은 diff를 한 번 보인다. 커밋된 변경뿐이거나 질문과 diff 합계가 128KiB를 넘으면 건너뛴다. 새 파일이나 이동처럼 빠진 변경은 이전 내용과 비교해 포함한다.
- `set -o pipefail; diff=$(git diff HEAD -- <files> | iconv -f UTF-8 -t UTF-8) && test -n "$diff" && consult --model openai-codex/gpt-6.2-sol --question "First-pass review of this diff: report only real defects in calculations, conditions, exception handling, state handling or dropped data that make the changed code give a wrong result, crash or lose data. For each give file:line, the concrete input or state that triggers it, and the changed code. Report only what the diff itself shows: leave out anything that needs assumptions the diff does not support, and leave out design, refactoring, extensibility and speculative risk. Say NONE if nothing." --context "$diff"`
- `-f`는 실제 원본 인코딩으로 지정한다. 인코딩이 섞이면 파일별로 변환하고 모두 성공한 뒤 합친다. diff 생성·변환 실패, 빈 입력, 일부만 읽은 결과로는 호출하지 않는다. `--context` 안에 변환 명령을 직접 넣거나 오류를 무시하지 않는다. 입력을 복구할 수 없으면 미검토로 보고한다.
- 답은 결함 후보다. Main이 실행이나 시험으로 확인한 결함만 고친 뒤 review를 부르고, 확인되지 않는 지적은 버린다. 이 단계는 review·resolve·게이트를 대신하지 않고 두 번 돌리지 않는다.
- 근거(`doc/history/2026/12/06-first-pass-review`): 과거 1회차에서 고쳐진 blocker/major 102건을 다시 보인 실측에서 Terra가 22건(검토 31건 중 14건에서 하나 이상)을 잡았고 통과 건 15건 중 2건에만 지적을 냈다. Haiku 5.5는 비슷하게 잡았지만 통과 건 13건 중 10건에 헛지적을 냈다.
- 12-07 범위 조정 근거(`doc/history/2026/12/07-review-role-scope`): 산업 자동화 저장소의 과거 1회차 85건(고쳐진 결함 102건, 통과 35건)에 두 번씩 돌린 평균으로, 위 질문은 예전 질문보다 결함을 11건에서 17건, 결함을 모두 잡은 검토를 0.5건에서 4.5건으로 늘렸다. 잘못된 지적은 14건에서 21.5건(지적의 42%에서 45%, 예전 질문 두 번의 차이 31~51% 안)이고 모든 지적이 코드 위치를 댔다. 범위만 나열하고 엄격함을 뺀 질문은 결함 26.5건을 잡았지만 잘못된 지적이 47.5건(56%)이라 채택하지 않았다.

## 게시 게이트

- `git_finalize`는 `crossReviewHighRisk`로 선언했거나 바뀐 줄에 trigger marker가 있는 코드 파일의 통과를 요구한다. high-risk 선언은 `harness-policy.json`의 `routing.high-risk.materialRiskDefinition`에 해당할 때만 쓴다. 시험, 문서, 생성물, 바이너리 미디어·오피스·글꼴, 주석만 바뀐 TS/JS, 버전 문자열만 바뀐 수정은 빠지고, 통과한 내용에서 주석이나 버전만 바뀌면 기존 통과가 덮는다.
- 새 파일이 커밋된 파일의 사본이면 달라진 줄만 marker 판정에 넣는다. 바이트가 같은 사본과 이동은 빠진다(2026-11-30). credentials-auth marker는 HTML의 하이픈 CSS 선택자·UI 속성 값과 WinForms Designer 문구에서 세지 않는다.
- `git_integrate`는 충돌을 푼 경로에만 같은 게이트를 건다(새로 쓴 병합 코드이므로 중복 검증이 아니다).
- 믿기 어려운 작은 diff는 저자가 review 전에 `blast-radius` 스킬로 사전 점검할 수 있다. 그 결과는 근거로 쓸 수 있지만 review와 resolve를 대신하지 않는다.

## Maker의 보고 전 검토

- Maker는 브리프의 high-risk 선언, `# Acceptance`의 교차검토 요구, 바뀐 줄의 gate marker 중 하나에 해당하면 맡은 검사를 마친 뒤 보고 전에 review하고, finding별 제안 status와 근거, reviewId 체인을 보고한다. resolve는 Main이 한다. Main은 Maker 소유 코드를 직접 다시 review하지 않는다. 직접 처리와 발주 기준은 `rule://agent-workflow`가 정본이다.
- 격리 Maker(`isolated`)는 보고 전 검토를 하지 않는다. 그 통과는 Maker worktree에 묶여 Main이 닫을 수 없다. Main은 브리프에 `ISOLATED: yes`를 적고 통합한 트리에서 한 번 검토한다(2026-12-01).
- 여러 Maker의 변경을 Main이 통합 뒤 한 번에 검토할 때는 브리프, 후속 단계나 메시지에 `REVIEW: main` 한 줄을 적는다. 그 Maker는 검토 없이 보고하고, 끝난 뒤 Main이 Maker 모델을 `authors`에 넣어 검토한다. `HIGH_RISK: yes` 브리프에는 듣지 않는다. 산문으로 "검토하지 말라"고만 적으면 게이트가 계속 검토를 요구한다(2026-12-22).
- 남은 일이 Main의 resolve뿐이면 Maker는 reviewId를 적어 바로 보고하고 끝낸다. Main은 보고를 받은 뒤 resolve한다. 그 전에는 `git_finalize`가 게시를 막는다(2026-12-22).
- 두 번째 코드 검토를 열 수 없으면 바뀐 코드와 묶인 시험 입력마다 실행한 검사를 Main에 넘겨 `unreviewedAcknowledgements`에 남긴다. HOLD뿐인 Maker는 HOLD를 보고하고 끝낸다.
