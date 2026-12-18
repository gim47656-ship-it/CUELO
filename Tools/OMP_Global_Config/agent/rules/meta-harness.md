---
description: Generating or syncing agent definitions.
globs: ["Tools/OMP_Global_Config/**"]
---

# 에이전트 정의 빌드 하네스
- 저장소 루트가 CUELO 앱 소스 루트이며, 이 미러는
  `<repo>/Tools/OMP_Global_Config`에 있다. glob은 저장소 루트 기준이다. 집과 사무실 호스트는 네이티브 Linux Mint이고,
  Windows 경로를 두 PC의 실행본 위치로 가정하지 않는다.

- `agent/agents/maker.md`는 `agent/sop/` 조각에서 `patches/build-agents.mjs`가 생성한다.
- 위임 정의는 `maker` 하나이며 `_writer.md`와 `_common.md`를 합친다.
- `thinking-level`은 SOP에 쓰지 않는다. 생성 기본값은 추론 `auto`, 모델 `model:"@implSonnet"`이다.
  모듈 연동은 Opus high, 고난도 구현과 구조 재설계는 각각 Astra high, xhigh로 고정한다. 일반 구현과 일반 UI는 Sonnet auto, 복잡한 UI는 Opus high다.
  발주 때 `LIGHT_SONNET`, `LIGHT_ASTRA`, `LIGHT_TERRA`는 `low` 또는 `medium`으로 고정한다. `LIGHT_DEEPSEEK`은 low, 일반 DeepSeek와 Sol, 고난도 Opus는 high다. 다른 프로필은 `:auto`가 child auto를 켜며 시작값은
  로컬 판정의 하한이 아니다. 첫 발주도 모델이 지원하는 `low`~`xhigh`와 프로필 상한 안에서 판정한다.
  모델·fallback은 `modelRoles`, 모델 분류·추론은 `routing.modelSelection`·`routing.effortSelection`이 정한다.
- frontmatter 도구는 `read, bash, edit, write, grep, glob, skim, draft, lsp, eval,
  generate_image, ast_grep, ast_edit, debug, todo, web_search, windows_build, windows_control, vm_exec, vm_serve, ego_browser, checkpoint, cross_review, slop_check`다
  (`cross_review`와 `slop_check`는 review만 되고 resolve는 Main 전용이다. `vm_exec`와 `vm_serve`는 `~/.omp/agent/vm-build.json`의 빌드 VM에서만 돈다). 고정한 core v19.8.0-cuelo.1에도 `hub`는 없다.
  `wait`는 top-level 전용이라 Maker(depth 1)의 frontmatter에 둘 다 넣지 않는다.
  restricted session에서 `checkpoint`를 명시하면 core `createTools`가 `rewind`를 안전 쌍으로
  자동 추가하므로 frontmatter에는 `rewind`를 중복하지 않지만 실제 runtime에는 둘 다 노출된다.
- `ast_grep`·`ast_edit`은 구조 검색·편집, `debug`는 runtime state·breakpoint, `web_search`는 최신
  외부 자료 발견 뒤 `read`로 1차 출처 확인, `todo`는 3단계 이상 작업에만 쓴다. `eval`은 실제 화면
  관측, 살아 있어야 하는 process는 `bash`의 `name` 서비스(이름은 세션마다 고유), peer 메시지는 `write agent://<id>`,
  job·서비스 조회·중지는 `read proc://`·`write proc://<id>/kill`이다. `generate_image`는 이미지 자산용이고
  `config.yml`의 `generate_image.enabled: true`와 에이전트 도구 목록 gate
  (`restrictToolNames`/`options.toolNames`)를 모두 통과해야 실제로 붙는다. 새 도구도 기존 권한·
  프로젝트 경계·외부 side-effect 승인 규칙을 낮추지 않으며 검수는 Main이 소유한다.
- 재생성은 `node patches/build-agents.mjs`, 검사는 `node patches/build-agents.mjs --check`다.
  어긋나면 exit 1이다.
- 생성 파일 머리에는 `source-hash` 스탬프가 있다. 손편집과 조각 변경 후 미재생성이 서로 다른
  상태로 잡히고, 손편집은 병합되지 않는다.
- 바꾸는 PC는 SOP 수정 뒤 재생성과 검사를 하고, 받는 PC는 해당 branch를 fast-forward한 뒤 지원 설치 절차를 따른다.
  집과 사무실 첫 설치는 `Tools/CUELO_Setup/linux/setup.sh`, Linux 갱신은 `rule://deploy-ops`다.
  적용과 게시의 승인 경계는 유지한다.
- `agent/agents/*.md`는 직접 고치지 않는다. 적발 지점은 `node patches/build-agents.mjs --check`의 exit 1이고,
  해결은 항상 `agent/sop/`를 고친 뒤 재생성하는 것이다.
- `agent/sop/`는 생성 원본이다. 갱신이 프로필에도 복사하지만 프로필 사본은 고치지 않는다.
- 어디를 고칠지: 공통 문구 → `_common.md`, Maker 계약 → `_writer.md`,
  역할 정체성 → `maker.md`, 모델·fallback → `config.yml`의 `modelRoles`,
  생성 기본 추론 → `patches/build-agents.mjs`. 재생성 뒤
  `node patches/build-agents.mjs --check`와 `node patches/validate-harness-policy.mjs --json`을
  그 변경의 owner가 실행한다. 지원 setup·재시작은 Main이 한다.
