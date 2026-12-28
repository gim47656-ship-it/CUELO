---
description: After publication: CI, deploy, restart, Windows sync.
---

# 배포·CI 감시·Windows 사본 반영

승인 경계는 `RULES.md`를 따르고, 프로젝트 `AGENTS.md`에 확인된 상시 승인이 있으면 그 범위에서 적용한다.

- 포크 게시(2026-12-12): 사용자가 해당 릴리스를 요청했을 때만 CUELO 소스의 Linux Main이 `cuelo_fork_release --action check --tag <태그> --commit <전체 SHA>`를 실행한다. 운영판의 `Tools/CUELO_Setup/files/fork-release.json`과 포크 변경의 검토 기록, 패키지 해시를 대조한 뒤 같은 인자로 `--action publish`를 쓴다. 대상은 `gim47656-ship-it/oh-my-pi-cuelo`뿐이다. 실패하면 태그와 초안 상태를 보고한다. 기존 릴리스를 고치거나 삭제하지 않는다. 다음 후보는 승인 기록을 새로 검토하고 배포한다.
  포크와 승인 파일 모두 검토 상한 뒤 Main이 근거와 검사로 종결한 PASS도 인정한다. 포크 티켓의 `review`에는 통과한 회차 ID를 적고, 부모 커밋은 그 체인의 첫 검토와 대조한다. 상한 도달이나 검토 면제만으로는 게시하지 않는다.
  파일을 나눠 검토했다면 `review`에 서로 다른 고위험 PASS 회차 ID 2~8개를 배열로 적고 `data`는 비운다. 모든 검토는 같은 포크와 부모 커밋에서 시작해야 한다. 변경 파일마다 정확히 한 검토가 해당 파일의 최종 내용을 승인해야 한다.
- 배포 확인(사용자, 2026-09-26, 2026-09-29, 2026-09-30): 집과 사무실은 현재 네이티브 Linux Mint이며 같은 절차를 따른다.
  실제 hostname과 런타임을 확인하고, 검증, 커밋, push 뒤 해당 CI가 통과한 것을 보고 배포한다. 배포 시점은 저장소 `AGENTS.md`를 따른다.
  예약 작업은 스스로 배포하거나 재시작하지 않는다. 비용이 드는 일, stage와 rollback 삭제, 실행 중인 세션이 있는 다른 PC의 재시작은 먼저 확인받는다. CLI 갱신은 묻지 않는다.
  폰과 클라우드 런타임은 이 규칙에서 확인하지 못했으므로 unknown이다. 경로나 옛 READY를 다른 PC의 증거로 쓰지 않는다.
- Linux 배포: 집과 사무실의 CUELO는 운영 장애 수정과 사용자가 요청한 배포만 검사 직후 적용한다. 일반 변경은 저장소 `AGENTS.md`의 간격을 해당 PC의 마지막 `READY`부터 계산한다. 배포할 때는
  `systemd-run --user --unit=cuelo-update-$(date +%s) --collect bash ~/cuelo-run/Tools/CUELO_Setup/linux/update.sh --after-ci <비공개 main 전체 SHA> "$PI_SESSION_ID"`를 쓴다. 재시작 알림은 가드가 화면에 띄운다.
  `--after-ci`는 비공개 CI, 게시, 공개 CI를 확인하는 동안 새 버전을 미리 빌드하고, 모두 성공한 뒤에만 세션을 멈추고 교체한다. 실패하거나 확인하지 못하면 라이브를 그대로 두고 exit 1로 끝난다. 이때 CI를 따로 기다리지 않는다.
  CI를 이미 확인한 revision이나 공개 트리가 그대로인 push는 `--after-ci` 없이 부른다. 2026-12-22 이전 트리의 스크립트는 이 옵션을 몰라 아무것도 바꾸지 않고 거절하므로 CI 확인 뒤 옵션 없이 부른다.
  다른 세션이 실행 중이면 재시작할 때를 묻지 않는다. `--when-idle`을 함께 붙이고 턴을 마친다. 준비가 끝나고 다른 세션이 30초 동안 쉬면 교체한 뒤 이 세션을 깨운다. 4시간 안에 쉬지 않으면 라이브를 그대로 두고 exit 1로 끝난다. 2026-12-29 이전 트리의 스크립트는 이 옵션을 몰라 아무것도 바꾸지 않고 거절한다.
  `~/cuelo-run`에 `linux/update.sh`가 아직 없는 PC(2026-12-08 이전 트리)는 그 한 번만 옛 경로 `wsl/update.sh`로 부른다.
  현재 세션 id는 반드시 두 번째 인자로 넘긴다. drain, 빌드, 프로필 반영, 재시작과 복귀는 스크립트가 소유한다.
  서비스는 `linux/launch.sh`로 돌아온다.
  Windows 프로필 검사는 배포 증거가 아니다.
  완료는 `deploy_verify`에 revision과 세션 cwd를 주어 한 번 확인한다:
  최신 갱신 로그의 `READY <revision>`, 런처 `matched: true`, `node install.mjs health` 1/1,
  `/api/models?cwd=<세션 cwd>` selector와 해당 프로필 `modelRoles` 일치다. cwd 없이 API를 부르면 403이다.
  런처 조회는 `bash ~/cuelo-run/Tools/CUELO_Setup/linux/launch.sh status`(일치 0, 불일치 3)다. update exit 2와 3은 실패다.
  설정 파일 touch는 실행 중 Settings를 바꾸지 않으므로 프로필만 바꿨어도 지원되는 갱신과 재시작 뒤 역할을 확인한다.
  자세한 운영 절차는 `Tools/CUELO_Setup/LINUX-SETUP.md`를 따른다.
- CI 감시(사용자, 2026-09-28, 2026-10-03): 기다릴 워크플로를 이름으로 지정하고 그 run이 끝나면 즉시 보고한다.
  같은 SHA에 나중에 붙는 릴리스와 배포 run 전체를 기다리지 않는다. `bash`의 `gh run watch <id> --exit-status`나 직접 조회를 쓰고
  eval subprocess 폴링을 만들지 않는다. 직접 만든 폴링의 빈 출력과 0이 아닌 exit는 오류다. 공개 미러는 원본과 SHA가 다르므로 아래 게시 로그의 공개 커밋으로 찾는다.
- 게시 실행 먼저(사용자, 2026-12-01: 「실패했는디?」 「또감지를 못하네」, 「그거 방지할수있도록 규칙을 정해놔야댈거같은데」): 공개 파일이 바뀐 push 뒤에는 공개 미러 CI보다 먼저 비공개 저장소의 `Publish public mirror` 실행을 그 커밋으로 찾아(`gh run list -R <비공개 owner/repo> -w "Publish public mirror" --commit <sha> --json databaseId,status,conclusion`) 끝까지 기다린다. 실패하면 공개 CI를 기다리지 않고 즉시 `gh run view <id> --log-failed`로 원인을 보고한다. 공개 미러 CI는 게시가 성공해야 생기므로 성공한 뒤에만 그 run 하나를 기다린다. 공개 run은 커밋 제목으로 찾지 않는다(2026-12-07 사무실: 제목 대조가 끝내 맞지 않아 공개 CI 실패를 놓쳤다). 게시 실행 로그의 `PUBLIC_COMMIT=<공개 owner/repo>@<sha>` 줄(`gh run view <id> --log | grep -m1 -oE 'PUBLIC_COMMIT=[^[:space:]]+'`, `none`이면 공개 CI 없음)로 공개 커밋을 읽고 `gh run list -R <공개 owner/repo> --workflow CI --commit <sha>`로 찾는다. `git_finalize` 결과 안내도 같은 순서를 쓴다.
- 배포 준비는 Linux 잡만 본다(사용자, 2026-12-01: 「맥쪽 너무한데지금..」): 비공개 CI와 공개 CI의 Linux 잡이 성공하면 배포 준비다. 2026-12-09에 네이티브 리더와 그 빌드 잡(`Upkeep reader (darwin-*)` 포함)을 없애 CI에는 Linux 잡만 남았다. 공개 릴리스 노트(`CHANGELOG.md`와 `README.md`) 위반은 `.finalize-checks.json`의 `public-notes` 검사가 push 전에 거절한다.
- 경로 필터로 생략된 push(사용자 승인, 2026-10-28): private `CI`(`ci.yml`)와 `Publish public mirror`(`publish-public.yml`)는 `on.push` 경로 필터가 있어, 변경 파일이 전부 필터에 걸리는 push(작업 기록 `doc/`, HANDOFF, `Tools/*/*.md`, 기억 내보내기, 미러에 가지 않는 비공개 Tools 등)에는 run이 아예 생기지 않는다. run이 없다는 이유만으로 타임아웃까지 기다리거나 실패로 보고하지 않는다. run이 없으면 그 커밋의 변경 파일(`git show --name-only --format= <sha>`)을 그 시점 워크플로 파일의 필터와 대 보고, 모두 걸러지면 「CI 없음」으로 보고하고 통과로 센다. 필터 판정은 `.github/scripts/paths-filter.ts`의 `pushStartsWorkflow`를 쓴다. 이 상태는 코드가 바뀌지 않았다는 뜻일 뿐 배포 결정을 바꾸지 않는다. 배포는 이전처럼 바뀐 파일이 실행본·프로필에 닿을 때만 묻는다. 병합 커밋처럼 변경 파일 목록을 믿을 수 없는 push는 run이 곧 생기는지 따로 확인한다. 워크플로 파일 자체나 `.publicignore`·`.publicdeny`가 바뀌면 필터에 걸리지 않으므로 run이 생긴다.
- Linux 작업 결과의 Windows 사본 반영(사용자, 2026-10-11, 모든 세션; 2026-11-18 방향 정정):
  **Linux가 소스 정본이고 Windows가 받는 사본이다.** 대응하는 기존 사본이 확인되면 검증, 커밋과 게시를 마친 소스와 문서를 같은 커밋으로 반영한다.
  대상은 프로젝트 운영 문서의 대응 경로와 실제 origin/branch로 확인하며 새 사본이나 추정 경로는 만들지 않는다.
  Main은 게시 뒤 `bun ~/.omp/agent/tools/git-finalizer/sync-checkout.ts --source <Linux worktree> --target <Windows 사본의 /mnt 경로> --revision <게시한 전체 SHA>`를 쓴다.
  도구는 수정 없는 동일 origin/branch 사본만 fast-forward한다. 미커밋 수정, 미추적 파일, 분기, 락과 인증 실패는 보존해 보고하고
  reset, stash, 강제 덮어쓰기나 자동 rebase로 우회하지 않는다. 원본 완료와 사본 반영 완료는 구분한다.
  실시간 감시와 양방향 동기화는 만들지 않고 산출물, 설치 프로필, 인증 DB, 세션, 기억과 독립 CLI는 복사하지 않는다.
  활성 런타임은 위 배포 절차를 따르며 Windows 앱을 다시 설치하거나 Windows 전용 프로젝트의 위치와 도구를 임의 변경하지 않는다.
  WinBoat 빌드 사본의 `vm_build` 계약은 `rule://linux-runtime`의 별도 절차다.
  `git_finalize`와 `git_integrate`는 게시한 저장소가 `~/.omp/agent/vm-build.json`에 매핑돼 있으면(2026-11-27 사용자 승인, 2026-12-07 「vm은 보강좀해줘야하고」로 자동 반영) 게시한 브랜치와 커밋으로 VM 사본의 같은 브랜치를 fast-forward한다. 이 동기화는 게시와 분리된 별도 background job으로 돌고(2026-12-07 「Git 게시 성공과 VM 동기화 상태를 분리」), 게시 결과에는 그 job id와 「아직 완료되지 않았다」만 적는다. 게시 성공은 VM 준비가 아니다. 사용자가 VM에서 빌드·실행·확인까지 요청했거나 다음 단계가 VM 사본을 쓰면 그 job 결과를 기다린 뒤 진행하고, 결과가 fast-forward 완료나 「이미 같다」가 아니면 VM 준비를 완료로 보고하지 않는다. job은 최대 3분이며 다른 `vm_build`가 잠금을 쥐고 있으면 기다리지 않고 건너뛴다. VM 사본이 다른 브랜치이거나, 커밋하지 않은 변경이 있거나, 갈라졌거나, 닿지 못하면 아무것도 바꾸지 않고 사유와 `vm_build --repo <경로> --branch <브랜치> --revision <SHA>` 명령을 적는다. 그 줄이 있으면 사유를 해결한 뒤 그 명령으로 사본을 맞춘다. 검사를 `git_integrate`로 미룬 `wt/<주제>` 게시는 안내 줄만 적는다. job을 쓸 수 없는 호출은 지금처럼 동기화를 기다려 결과 줄을 적는다. 매핑이 없는 저장소는 줄이 없다.
- `git_integrate` 게시(2026-10-31): worktree 세션이 `git_integrate`로 대상 branch(기본 `main`)에 올린 SHA는 `git_finalize`로 게시한 커밋과 똑같이 다룬다. 그 SHA로 위 CI 감시와 배포 확인을 하고, Windows 사본 반영은 원본 branch(`wt/<주제>`)가 대상 branch와 다르므로 `sync-checkout.ts --source <그 worktree 폴더> --target <대응 Windows 사본의 /mnt 경로> --revision <게시한 전체 SHA> --branch <대상 branch>`로 부른다. `git_integrate`가 충돌로 멈췄거나 검사·게이트에서 실패했으면 게시된 커밋이 없으므로 CI를 기다리지 않고 그 결과를 보고한다.
