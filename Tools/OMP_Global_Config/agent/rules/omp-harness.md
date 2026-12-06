---
description: OMP updates, profile sync.
globs: ["Tools/OMP_Global_Config/**", "Tools/CUELO_Setup/**"]
---

# OMP 전역 설정 하네스
- 저장소는 `gim47656-ship-it/CUELO-private`이며 앱 소스 루트는 저장소 루트, 전역 설정 미러는
  `<repo>/Tools/OMP_Global_Config`다. 관례 경로 `D:/CUELO`는 예시일 뿐이며, 스크립트 경로는
  `$PSScriptRoot`에서 계산한다. 이 규칙의 `Tools/OMP_Global_Config/**` glob은 저장소 루트 기준이다.
- 공개 npm 설치는 `cuelo harness-diff`·`cuelo harness-update`, 공개 소스 설치는 저장소 루트의 `node install.mjs harness-diff`·`node install.mjs harness-update`를 사용한다. 아래의 `setup.ps1`·`export.ps1`·source manifest 절차는 해당 도우미가 있는 유지보수 사본용이며, 공개본에 없는 파일을 실행하거나 개인 프로필을 복사하지 않는다. 앱 SDK 패치는 별도 설치한 `omp` CLI에 적용되지 않는다.

- 미러(`Tools/OMP_Global_Config`)가 기준이다. Windows 원본 설치의 push/pull은 `setup.ps1`과 `export.ps1`,
  Linux/WSL 프로필 갱신은 아래 호스트 절차를 쓴다. Linux 소스의 Windows 사본 반영은 `rule://deploy-ops`가 정본이다.
  소스 사본 반영과 설치 프로필, 앱 갱신은 구별한다.
- 집·사무실 모두 같은 적용 계약을 따른다. 대상 PC에서 최신 미러·`HANDOFF.md`와 실제 런타임을 먼저 대조하고, 실제 OS·`HOME`/`USERPROFILE`·설치 경로·버전·저장소 branch/upstream으로 적용 경로를 정한다. 진행 작업을 보존해 해당 branch를 `git pull --ff-only`로 갱신하며 자동 reset·rebase로 우회하지 않는다. 다른 PC의 경로·PID·세션·과거 `READY`는 대상 PC의 증거가 아니다.
- Windows 원본 설치에서만 pull 뒤 `setup.ps1`로 managed `rules`를 설치하고 `verify.ps1 -StrictRuntime`으로 확인한다. WSL 단일 CUELO의 프로필 갱신·완료 판정은 아래 WSL 항목을 따른다. 런타임 설치·업그레이드는 필요하고 승인된 경우에만 수행하며, 설정만 바뀌면 지원되는 프로필 갱신을 사용하고 웹을 매번 빌드·설치하지 않는다. 두 절차는 같은 PC에서 겹쳐 돌리지 않는다. 로컬 검사가 PC 부하로 timeout에 걸리면 사용자에게 부하를 낮추거나 부하가 내려가길 기다리라고 요청하지 말고 그 검사의 시간 제한을 올린다(2026-12-05 사용자 결정; 로컬 `bin/ci-local.mjs`는 `CUELO_TEST_DEADLINE_SCALE`=4와 `bun test --timeout=60000`을 쓴다). 단언은 약화하지 않고 시간 제한만 올린다. 자원을 다투지 않는 가벼운 읽기·조회는 그대로 병행한다.
- Git Bash나 OMP `bash` tool에서 Windows PowerShell을 호출할 때 `-File .\script.ps1`처럼 역슬래시 상대 경로를 넘기지 않는다. Bash가 `\`를 escape로 소비해 `.script.ps1`로 변형한다. 이 경로에서는 `powershell.exe ... -File ./script.ps1`처럼 `/` 상대 경로를 사용하고, PowerShell 셸 안에서 직접 실행할 때만 `.\script.ps1` 표기를 쓴다. WSL의 `bash`는 진짜 `/bin/bash`라 같은 이유가 그대로 적용되며, 거기서는 Windows 프로그램에 넘기는 경로를 `"$(wslpath -w <파일>)"`로 변환한다(`Tools/CUELO_Setup/wsl/APPEND_SYSTEM.md`).
- 승인된 일회성 유지보수 스크립트는 지원되는 설치 절차의 파라미터와 전제를 먼저 읽고 그 위에서 조율만 한다. `Stop-KnownCueloProcesses`의 무조건 활성 클라이언트 guard처럼 절차가 이미 강제하는 전제를 빼먹지 않는다. `-NoRelaunch`를 지정하지 않으면 새 런타임 기동과 readiness 판정은 설치 transaction이 소유하므로 wrapper가 재시작·`READY` 판정을 다시 구현하지 않는다. cutover 이후 실패 시의 package/shim 복원은 `-NoRelaunch` 여부와 무관하게 transaction이 시도하고 기록하지만 성공이 보장되지는 않으므로, wrapper가 자체 rollback을 만들지 않고 `rollback-errors.txt`를 포함한 transaction 증거를 읽어 실제 복원 결과를 판정한다. 절차에 없는 단계만 wrapper에 남기고, 실패는 원본 오류 문구와 그 증거를 그대로 보존해 보고한다.
- `export.ps1`은 미러 파일이나 `config.yml` 키가 사라지는 방향이면 대상을 출력하고 중단한다. 프로필이 미러보다 오래된 경우이므로 `setup.ps1`을 먼저 실행한다. 삭제가 의도된 경우에만 `-Force`를 쓴다.
- `agent/agents/*.md`는 `agent/sop/`에서 생성된 빌드 산출물이다. 직접 고치지 말고 `agent/sop/`를 고친 뒤 `node patches/build-agents.mjs`로 재생성한다. 절차 전체는 `rule://meta-harness`.
- source manifest(`Tools/CUELO_Setup/files/source-integrity.json`)와 `Tools/CUELO_Setup/files/source-build-helper.js`가 있는 유지보수 사본에서만 다음 절차를 적용한다. manifest가 덮는 파일(앱 코드, `CHANGELOG`·`README`·`docs/`, 이 미러의 규칙·확장 일부)을 고쳤으면 마지막 수정 뒤 `git_finalize` 전에 cwd `Tools/CUELO_Setup`에서 `node files/source-build-helper.js create-manifest ../.. files/runtime-integrity.json --output files/source-integrity.json`과 `node files/source-build-helper.js verify-source ../.. files/source-integrity.json files/runtime-integrity.json`을 돌리고 `source-integrity.json`을 같은 커밋에 넣는다. manifest는 `git ls-files`만 보므로 새 파일이 있으면 `cuelo-release-deploy` 스킬의 manifest 절차를 따른다. 릴리스의 `set-release-version.js`는 이 둘을 함께 돌린다.
- 검증 소유권과 변경 범위별 종료 조건은 `rule://subagent` 「검증 소유권」이 정본이다.
  브라우저 경로와 사용자 화면 보호는 `rule://surface-verification-procedure`를 따른다.
  cold compile은 로그로 구분하고 같은 navigation이나 재시작을 반복하지 않는다. dev가 실제 환경 교정 뒤에도 불가하면
  동일 revision production 산출물을 재사용하거나 격리 source/CUELO_DIST_DIR와 HOME/USERPROFILE로 build/start한다.
  기존 cache와 stage를 보존하고 자동 생성된 tsconfig include와 next-env를 소스 변경에 섞지 않는다.
- `modelRoles`나 `models.yml`의 provider 정의를 바꾼 뒤에는 `omp`를 재시작한다. 실행 중인 Main·세션의 역할 스냅샷과 ModelRegistry가 디스크 변경만으로 교체된다고 가정하지 않는다. SubAgent spawn 때 일부 설정을 다시 읽더라도 전체 런타임 반영의 증거는 아니다. 새 API 응답과 새 세션에서 실제 역할·설정과 저장된 자격증명 해석을 확인한다.
  - 새 모델 ID는 예전 ID의 `modelOverrides`를 상속하지 않는다. 모델을 추가·교체하면 실제 등록된 selector별 `contextWindow`와 core의 압축 발동점을 각각 대조하고, 기존에 승인한 창 정책의 누락인지 새 변경인지 구분한다. 표시 한도를 맞췄다는 사실만으로 제공자의 최대 크기 요청까지 검증했다고 보고하지 않는다.
- 컨텍스트 창과 압축 시작점은 별개다. 먼저 실제 모델 ID에 적용된 창과 core의 `compaction.thresholdPercent`·`modelThresholds` 해석을 확인한다. 지원되는 core 설정으로 해결할 수 있으면 새 hook·JEV 호출을 붙이지 않는다. 임계값 조정은 같은 기준의 실제 요청·압축 후 재탐색·보고 비용과 품질 근거로 판단하며, cache read/write·압축 뒤 재작성 비용을 구분하고 없는 값은 unknown으로 남긴다. API 가격 환산을 구독 사용 한도로, 외부 개인 사례의 절감률을 이 하네스의 보장으로 바꾸지 않는다.
- **하네스 동작 변경은 편집 전에 예측을 적는다(2026-10-30 사용자 결정).** 규칙·SOP·가드·extension·도구 설명·설정처럼 세션 행동을 바꾸는 변경은 편집 전에 작업 기록(`doc/history/.../main.md`)에 볼 지표와 현재 값, 기대 방향·크기, 재는 명령, 다시 잴 날짜를 적는다. 마감 때 그 예측을 `HANDOFF.md` 관찰 행의 종료 조건(`rule://docs-handoff`)으로 옮기고, 다시 잰 날 실제 값과 적중·빗나감을 같은 기록에 남긴다. 빗나가면 되돌릴지, 원인을 기록하고 조건을 고칠지 정한다. 근거: 수정마다 반증 가능한 예측을 먼저 적고 다음 관측과 대조한 루프가 하네스 개선을 수렴시켰다(AHE, arXiv 2604.25850). 예측은 관문이 아니며, 측정할 지표가 없는 문구 정리·문서 정합 수정은 해당하지 않는다.
- omp는 CLI 실행마다 프로필 `config.yml`에 자기 기본값을 덧붙인다. 그래서 `verify.ps1`은 파일 완전일치가 아니라 미러 키·값이 프로필에 반영됐는지만 본다.
- 인증 정보, 세션, 로그, 캐시, 플러그인 데이터는 미러에 넣지 않는다. 새 PC에서는 manifest로 다시 설치한다.
- 완료 증거의 범위와 동일 입력 결과 재사용은 `rule://subagent` 「검증 소유권」을 따른다.
- 환경 전체 `READY`는 과제 수용 조건과 별개 상태다. 과제 범위가 통과해도 남은 `PARTIAL`·`FAIL`·`AUTH REQUIRED`는 상태 그대로 보고하고 PASS로 바꿔 적지 않는다. 과제 범위와 관련된 실패는 계속 완료를 막고, 인증 안내는 실제 `Provider Auth` 결과가 요구할 때만 낸다.
- 사용자가 승인한 CUELO 영향 설정·런타임 변경은 미러 적용 → 지원되는 reload 또는 프로세스 재시작 → HTTP 200·브라우저 동작과 실제 역할·설정 확인까지 수행한다. 프로필 동기화나 `verify.ps1` 성공만으로 웹 적용을 완료했다고 보고하지 않는다.
- (앱이 Windows에서 도는 PC) CUELO 재시작은 작업을 보존한 뒤 `CUELO` 프로세스 계보 밖에서 수행한다. Git Bash·OMP `bash` tool 같은 비대화형 자동화는 `powershell.exe ... -File C:/Users/<user>/.omp/restart-ompweb.ps1`처럼 배치된 PowerShell 정본을 `/` 경로로 직접 실행한다. `restart-ompweb.cmd`는 ASCII·CRLF wrapper로 유지하고 Win+R 또는 `CUELO-Restart` 작업 스케줄러에서만 사용한다. 스케줄러의 접수 성공만으로 재시작을 판정하지 말고 재시작 로그와 실제 HTTP·브라우저 응답을 확인한다. PC 재부팅을 기본 해결책으로 요구하지 않는다.
- Windows 앱에서만 세션 안 재시작과 deploy-live에 `-InitiatorSessionId <현재 session id>`를 넘긴다.
  자동 재개 결과는 재시작 로그의 `RESUME_SENT`와 `RESUME_FAILED`로 확인하고 재시작 전에 사용자에게 알린다.
- 집과 사무실은 네이티브 Linux Mint다. 첫 설치는 `Tools/CUELO_Setup/linux/setup.sh`, 갱신은 `wsl/update.sh`를 쓴다.
  Windows 설치와 StrictRuntime 검사를 Linux의 완료 증거로 쓰지 않는다. 실행 명령과 완료 기준은 `rule://deploy-ops`가 정본이다.
  폰과 클라우드 런타임은 이 규칙에서 확인되지 않았다. WSL 지원은 유지하며 WSL에서만 WSL 전용 규칙을 설치한다.
- 웹 런타임에 영향 없는 문구 변경만으로 재시작하지 않는다. 무관한 진행 중 작업이나 인증 상태를 자동 변경하지 않는다.

## CUELO 화면 검증 경로

- 검증 시작 전에 현재 `vendor/omp-web/package.json` scripts와 `next.config.ts`, 기존 유효
  stage를 확인한다. SDK의 TypeScript·`bun:` 외부화를 webpack이 담당하는 구성에서는
  Turbopack으로 임의 전환하지 않는다. 그 계약이 바뀌면 현재 소스 근거를 우선한다.
- 격리 서버·빌드의 `NODE_ENV`·`HOME`·`USERPROFILE`을 용도에 맞게 명시하고 같은 source와
  의존성을 사용한다. 포트 충돌이면 실제 listener와 관리 프로세스 계보를 먼저 확인한다.
  readiness나 HTTP 200만으로 화면 동작 검증을 대신하지 않는다.
- dev 화면이 안정적이면 그대로 검증한다. on-demand compile/HMR 전체 navigation이 실제
  확인을 방해하면 반복 navigation 대신 유효한 동일 revision 빌드본을 우선 사용한다. 없으면
  owner가 격리 검증용 production build/start를 수행한다. 검증용 build는 설치·배포 승인이
  아니며 pack·운영 cutover·재시작을 포함하지 않는다.
- 재빌드를 유발할 코드·계약 finding이 남아 있으면 먼저 수정한다. 필요한 독립 코드 검토는
  frozen diff와 caller가 준비되면 가벼운 검사와 병행할 수 있다(high-risk 직렬 경계 유지).
  통과한 무거운 검사는 같은 입력이면 재사용한다. 추가 검수 단계는 `git_finalize`의 계열 교차검증
  gate(`rule://cross-review-procedure`) 하나뿐이며, 그 밖의 영구 gate를 새로 두지 않는다.
- 유료 외부 호출 대신 실제 handler·저장소·화면 callback에 일회성 입력을 주입했다면 그
  경계와 미검증 구간을 보고한다. 주입용 route·export·fixture는 정본이나 배포물에 넣지 않는다.

## OMP upstream 업데이트와 downstream rebase

사용자가 OMP 업데이트·업그레이드·최신 버전 적용·버전 교체를 요청하면 **upstream rebase 작업**으로
취급한다. CUELO는 공식 OMP 위에 정책·검증·core patch·CUELO runtime 계약을 올린 downstream
배포판이다. 여기서 rebase는 소스와 계약의 통합을 뜻하며 Git의 자동 rebase·reset을 허용하지 않는다.
목표는 최신판 추종이 아니라 upstream 개선을 가져오면서 기존 해결책과 고유 작업 계약을 보존하고,
upstream이 해결한 workaround를 제거해 patch debt를 줄이는 것이다.

사용자가 “최신으로 올려줘”라고만 해도 내장 코어의 새 API·상태·데이터 흐름에 맞춘 호출부 이관,
기존 패치의 KEEP/ADAPT/RETIRE/BLOCK 판정, 회귀·실행 검증을 요청에 포함한다. 충돌 조정은 별도
재지시를 기다리지 않는다. CLI 실행 파일 교체와 CUELO 내장 코어 이식의 완료 증거는 구분한다.
이 기본 범위가 배포·삭제·비용·인증 변경의 별도 승인 경계를 낮추지는 않는다.

### 판단 정본과 upstream 조사

현재 설치 버전만으로 판단하지 않는다. 다음 미러와 실제 Known-Good runtime을 먼저 대조한다.

- `Tools/OMP_Global_Config/agent/config.yml`, `agent/models.yml`, `agent/rules/`, `agent/sop/`
- `Tools/OMP_Global_Config/patches/apply-core-patch.mjs`, `patches/core-patch-test.ts`
- `Tools/OMP_Global_Config/evals/`, `HANDOFF.md`
- `Tools/CUELO_Setup/files/runtime-integrity.json`과 CUELO이 고정한 core version·vendor dependency·관련 테스트

대상 버전의 공식 release/changelog, 실제 source diff, 관련 GitHub issue/PR, 출시 후 회귀 보고를
확인한다. 특히 현재 patch가 건드리는 upstream 파일, breaking change, 설정 migration,
provider/model 변경을 조사한다. 릴리스 노트나 anchor 일치만으로 의미 검증을 대신하지 않는다.

### patch별 판정

`apply-core-patch.mjs`의 각 **독립 수정 목적**마다 upstream 구현과 비교하고 아래 하나로 판정한다.
여러 anchor가 한 문제를 고치면 목적 단위로 묶되 누락 없이 연결한다.

|판정|근거와 조치|
|---|---|
|`RETIRE`|upstream이 동일 문제를 충분히 해결했다. 로컬 patch를 제거하고 issue/PR/version 근거를 남긴다. 동작 regression test는 가능하면 upstream 보장 검사용으로 유지한다.|
|`KEEP`|새 upstream에서도 문제가 남아 있다. 실제 구현이 해결하지 않았다는 근거와 새 source에서 anchor·의미가 유효하다는 증거를 확보해 유지한다.|
|`ADAPT`|upstream 구조는 바뀌었지만 필요한 의미는 없다. 예전 조각을 억지로 삽입하지 않고 새 구조에 맞는 최소 수정으로 복원한다. 관련 regression을 수정 전 실패·수정 후 통과시킨다.|
|`BLOCK`|의미 충돌이 크거나 안전한 통합 근거가 부족하다. 업데이트를 중단하고 기존 Known-Good를 유지하며 충돌 지점과 필요한 후속 작업을 보고한다.|

CUELO **제품 정책**은 upstream에 비슷한 기능이 생겨도 자동 삭제하지 않는다.

- Main/Maker 2역할, 소유권 기반 분할, Maker end-to-end 구현·자기 검증, Main의 중간 검수·최종 수용
- frozen revision, integration overlap/high-risk serial, evidence contract, no polling/barrier 계약
- Eval analyzer·acceptance fixtures, CUELO 모델 배치·비용·fallback 정책

다음 **core workaround**는 upstream 흡수 여부를 먼저 확인한다: agent/session routing,
result/yield 전달, browser/runtime race, model/auth fallback, event 전달, tool output/evidence 누락,
runtime crash/hang, provider/model 호환성. 제품 정책과 workaround를 같은 기준으로 제거하지 않는다.

### 실행 순서

1. 현재 Known-Good 버전과 runtime contract를 확인한다.
2. 대상 upstream 버전의 실제 source를 확보한다.
3. 현재 local patch 목록을 독립 목적별로 추출한다.
4. 모든 patch를 `RETIRE / KEEP / ADAPT / BLOCK`으로 판정한다.
5. 필요한 patch만 새 upstream에 적용한다.
6. 새 버전에서 불필요해진 patch를 제거한다.
7. core patch regression test를 실행한다.
8. CUELO policy validation을 실행한다.
9. Agent 생성물 일치를 검사한다.
10. FAST Eval을 실행한다.
11. 필요하면 변경 경계의 focused regression을 실행한다.
12. CUELO runtime manifest·coreVersion·vendor dependency·관련 테스트를 일관되게 갱신한다.
13. staging/runtime을 검증한다.
14. 기존 인증·세션·history·사용자 데이터 보존을 확인한다.
15. 실제 smoke test를 수행한다.
16. 모든 필수 증거가 통과한 경우에만 지원되는 설치 절차로 stable runtime에 승격한다.

최종 manifest/runtime revision이 기존 검증 입력을 바꾸면 그 영향 범위만 다시 검증한다.
입력이 그대로인 기존 증거는 재사용한다. 별도 상시 gate·검증 엔진을 새로 만들라는 뜻은 아니다.

### 이식 효율 계약 (2026-11-29 사용자 결정)

코어 이식의 유지보수성 지표는 패치 개수가 아니라 새 upstream에 안전하게 대응하는 데 드는 토큰과 시간이다.
목표는 공정 통제군(같은 버전 쌍, 이식 범위만, 이전 절차) 대비 토큰 −30%, 요청→`READY` 시간 −20%이고,
어느 쪽도 −10%를 넘지 못하면 개선으로 보고하지 않는다. 성능 동등(손실·모호 0, 세 대상 왕복, 통제군과 같은
패치 결과 트리, 코어 시험 통과 집합 동일, 앱·CI·배포 뒤 확인 통과)은 효율보다 먼저다. 측정은
`patches/core-bump-metrics.ts`로 하며 리뷰어 usage가 없는 라운드는 추정하지 않고 unknown으로 둔다.

- **도구(2026-11-30).** 조사는 `bun Tools/OMP_Global_Config/patches/core-bump-survey.ts survey --old <old> --new <new> --json <out>` 한 번으로 실행한다.
  검증된 버전은 캐시에서 읽고 없거나 불완전한 버전만 받는다. 오프라인 조사는 기존 `run`을 쓴다. 이식 Maker에는 JSON의 손실 앵커와 해당 upstream hunk만 넘긴다.
  고정값은 `node Tools/CUELO_Setup/files/core-bump-pins.mjs <old> <new> --web <x.y.z>`, 검증은 선언 검사로 그대로 쓰는
  `bun Tools/OMP_Global_Config/patches/core-bump-verify.ts --old <old> --new <new>` 한 줄이다(세 대상 왕복, 코어 매트릭스의
  기존·새 실패 구분, SDK fixture, ci-local harness-extensions·app, 정책·setup·공개 스캔).
  손실 앵커는 먼저 `bun Tools/OMP_Global_Config/patches/core-bump-autoport.ts --old <old> --new <new> --survey <survey.json> --out <out.mjs> --json <report>`로
  자동 이식하고(실제 변경을 그대로 재현할 때만 받는다; 19.3.0→19.4.0 재연 22/107, 출하본과 불일치 0), 남은 manual 항목만 Maker에게 넘긴다.
  마커가 이미 새 순정 core에 있는 항목(`marker-in-pristine`, 19.4.0의 #249·#977)은 applied가 아니라 manual이다.
  손실이 아니어도 새 순정이 옛 순정보다 앞 번호(더 옛) 후보를 고르면 판별자가 움직인 것이라 `older-candidate` manual로 낸다(19.4.6의 #581).
  READY에서도 이 목록은 STATE 줄과 JSON `next.manual`에 남고 autoport가 넘겨받지 않으니 Main이 같은 이식에서 직접 판단한다.
- **다음 행동(2026-12-01).** survey·autoport·verify·pins는 마지막에 `STATE <READY|PASS|RETRY|MANUAL|BLOCKED|STALE>: <이유>`와
  `NEXT <명령|manual 목록|none>`을 찍고 `--json` 보고에 `state`·`next`를 남긴다(`patches/core-bump-state.ts`). 다음 단계는 그 명령을 그대로
  실행하고 MANUAL 항목만 판단한다. STALE은 조사 뒤 패치나 버전이 바뀐 것이므로 조사부터 다시 한다. 이전 릴리스 설치본을 현재 패치로
  올리는 경로는 `core-upgrade-path-test.ts`가 core 매트릭스·CI·finalize에서 확인한다.

- **범위 분리.** 이식 커밋에는 손실 앵커의 alternate, 버전 고정값, upstream 계약 변경에 따른 호출부·시험·설정 적응만 넣는다.
  같은 기회에 발견한 CUELO 결함 수정이나 새 동작은 별도 커밋과 별도 `cross_review`로 낸다. 19.3.0에서는 둘을 묶어
  검토 체인 4개, 지적 30건, 66분이 들었고 지적 대부분이 묶인 기능 수정에서 나왔다.
- **전용 세션.** 이식은 다른 작업이 섞이지 않은 세션에서 진행한다. 이식 Maker에게는 1.7MB 패치 파일 전체가 아니라
  손실 앵커 목록과 해당 upstream hunk를 넘긴다.
- **리뷰 1회.** 편집과 검증을 모두 끝내고 입력을 동결한 뒤 리뷰한다. 시험 파일은 `references`로 넘겨 묶인 입력이 바뀌는 재리뷰를
  막는다. 선언 검사는 파이프·변수·`| tail` 없이 그대로 다시 실행할 한 줄 명령으로 적는다.
- **손절.** 검토 체인이 2개를 넘으면 멈추고 이식 범위 밖 지적을 떼어 낸다. Maker의 호출당 문맥이 10만 토큰을 넘으면 패치 파일 통째
  읽기를 멈추고 충돌 항목만 다시 넘긴다. 단계 예산(조사·이식 30M/25분, 통합 10M/8분, 검토 15M/20분, 릴리스·배포 9M/17분)의
  120%를 넘으면 원인을 작업 기록에 남긴다.

### 보존할 동작과 금지 사항

새 버전 검증은 OMP 기동 확인만으로 끝내지 않는다. 현재 patch가 보호하는 아래 동작을 직접
검증하고 변경된 경계는 focused regression으로 확인한다.

- 다중 top-level session 격리, `Main` alias의 자기 session tree 해석, cross-session IRC 차단
- 세션 범위의 `read proc://`·peer roster·`wait`(실행 중 peer liveness), parent steer 이후 subagent terminal yield, 실패·취소 전달, 중복 relay 방지
- browser relay의 사용자 탭 비침범, 승인되지 않은 parent model로의 조용한 fallback 방지
- requested/resolved/fallback model 증거, TODO/event 실시간 전달, Bash 성공·실패 exit status evidence
- Maker orchestration Eval, frozen revision·review evidence 계약

upstream 해결로 patch를 지워도 해당 동작 regression은 가능하면 남긴다. 다음은 금지한다.

- 새 버전이라는 이유만으로 설치하거나 기존 patch 전체를 검토 없이 그대로 재적용
- anchor 일치만 확인하고 의미 검증 생략, upstream이 해결한 patch 중복 적용
- core version만 바꾸고 CUELO contract/test/manifest를 방치
- 실패 patch를 주석 처리해 성공으로 보고하거나 테스트 실패를 새 버전 탓으로 추측해 무시
- 인증·세션·history·사용자 데이터 초기화로 우회하거나 검증 없이 Known-Good runtime 교체

### 업데이트 결론과 보고

|결론|조건|
|---|---|
|`UPDATE`|실사용 이점이 있고 local patch와의 rebase가 검증됐다.|
|`UPDATE_WITH_REBASE`|업데이트할 가치가 있으며 일부 patch의 RETIRE/ADAPT가 필요하다. 수정·검증을 마친 뒤 적용한다.|
|`HOLD`|Known-Good 대비 이득이 작거나 새 회귀가 있거나 아직 검증되지 않았다.|
|`BLOCKED`|현재 patch/runtime contract와 안전하게 통합할 수 없다.|

보고에는 기존→대상 버전, 업데이트 결론, upstream 주요 이점, patch별 RETIRE/KEEP/ADAPT/BLOCK과
근거, runtime contract 변경 여부, 실제 검증 명령·결과, 잔여 위험, 최종 Known-Good 버전을 남긴다.
최신 버전 출시 자체는 `UPDATE` 근거가 아니다. 이 판단은 `rule://verdict`의 작업 완료 판정과 구분한다.
