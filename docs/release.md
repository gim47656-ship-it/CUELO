# CUELO 웹 릴리스와 npm 준비

CUELO는 공개 저장소 `gim47656-ship-it/CUELO`의 GitHub Releases로 웹 소스를, npm의 [`cuelo`](https://www.npmjs.com/package/cuelo)로 설치형 웹 패키지를 배포합니다. 둘 다 공개 `main`의 CI가 성공하면 자동으로 게시됩니다. 데스크톱 설치 파일은 게시하지 않습니다.

## 릴리스 준비

1. `package.json`의 CUELO 버전과 `CHANGELOG.md`의 해당 버전 항목을 함께 갱신합니다. OMP SDK 버전은 별도입니다.
2. 웹 실행·설치 호환 코드의 버전 계약도 맞추고, 타입·lint·테스트·production 빌드 및 실제 웹 동작을 검증합니다.
3. 사용자에게 보이는 기능이 바뀐 릴리스는 게시 전에 `site/`의 설명을 `README.md`와 `CHANGELOG.md`에 대조합니다. 영어와 한국어 내용이 같은지 확인하고, 바뀐 내용에 맞춰 `site/llms.txt`와 `site/sitemap.xml`의 `<lastmod>`도 갱신합니다.
4. 변경을 공개 `main`에 올립니다. 게시할 버전만 올리면 되고, 따로 실행할 명령은 없습니다.

## 게시

공개 저장소의 `CI`가 `main` push에서 성공하면 **Publish CUELO web release**(`release.yml`)가 자동으로 실행됩니다.

문서·작업 지침만 바뀐 `main` push에서는 앱 빌드 job이 `skipped`로 표시될 수 있습니다. 이때는 두 앱 검사가 실제로 성공한 이전 소스와 비교해 앱에 영향이 없는 변경만 있음을 확인한 것입니다. PR·수동 실행·버전 변경·판단할 수 없는 변경에서는 전체 검사를 유지하며, 공개 내용 검사와 하네스 검사는 생략하지 않습니다. 앱 job의 생략은 새 버전의 빌드 검증을 대신하지 않습니다.

1. 그 커밋이 여전히 공개 `main`의 최신 커밋인지, CI가 성공했는지 확인합니다.
2. `package.json` 버전으로 `v<version>` 태그를 정합니다. 그 태그가 이미 다른 커밋에 있으면 버전을 올리지 않은 커밋으로 보고 아무것도 게시하지 않습니다. 기존 태그를 옮기거나 기존 릴리스 내용을 덮어쓰지 않습니다.
3. 데스크톱과 휴대폰 앱이 내려받는 화면 묶음 두 개를 준비하고, `CHANGELOG.md`의 같은 버전 항목으로 GitHub 릴리스를 만들어 함께 올립니다. 앱 저장소의 `native/studio.json`은 릴리스에 첨부된 같은 이름의 파일로 바꿉니다. GitHub의 Source code 다운로드가 릴리스 소스입니다. 변경 기록과 README는 사용자에게 보이는 변화만 적고, 공개 미러 게시 때 내부 구현 흔적·개발용 모델 배정·계정 운영 방식이 들어 있으면 게시가 막힙니다(로컬 확인: `python .github/scripts/public-notes-scan.py .`).
4. CI와 같은 Linux 환경에서 production 빌드를 만들고, 고정한 포크 SDK의 지문을 확인해 notices를 적용한 뒤 `npm publish`로 `cuelo`를 게시합니다. 그 버전이 이미 npm에 있으면 건너뜁니다.

Studio 소스, 생성 도구, 라이선스, 웹 산출물과 빌드 설정이 같으면 공개 `main`의 자동 릴리스 중 성공한 실행에서 원본을 가져옵니다. GitHub Actions가 기록한 압축 파일의 SHA-256과 그 안에 든 두 묶음 각각의 이름, 크기, SHA-256을 확인하고 `studio.json`에 새 버전을 적습니다. 원본 보관 기간은 7일이며 사본을 만들어도 연장하지 않습니다. 원본이 없거나 검증하지 못하면 기존처럼 소스에서 빌드합니다. 수동 릴리스도 새로 빌드합니다.

npm 게시는 [Trusted Publishing](https://docs.npmjs.com/trusted-publishers)(OIDC)을 씁니다. 저장소에 npm 토큰을 두지 않습니다. 처음 한 번 npmjs.com의 `cuelo` 패키지 **Settings → Trusted Publisher**에 GitHub Actions, 저장소 `gim47656-ship-it/CUELO`, workflow `release.yml`을 등록해야 합니다.

같은 revision을 다시 게시하려면 수동 실행에 전체 SHA를 넣습니다.

```bash
gh workflow run release.yml --repo gim47656-ship-it/CUELO --ref main -f target_sha=<public-main-commit-sha>
```

## npm `cuelo` 준비 경계

GitHub의 소스 릴리스는 npm 설치형 패키지가 아닙니다. npm tarball에는 격리된 production 빌드의 `.next/BUILD_ID`, 서버·정적 산출물, `public/`, `bin/` 및 설치 시 쓰는 notices 원본이 들어가야 합니다. 개발용 `.next/dev`, 캐시, 소스맵과 개인 설정·인증 정보·작업 기록은 넣지 않습니다. production `.next/trace`와 `.next/diagnostics/`는 tarball에 포함될 수 있습니다.

서버는 **Bun 1.4.4 이상**이 필수입니다. `cuelo` 실행기는 Node 22.19.0 이상에서도 시작할 수 있지만 실제 Next 서버는 Bun으로 실행합니다. Bun이 설치되지 않았다면 먼저 설치해야 합니다. 소스 체크아웃은 README와 [설치 안내](installation.md)의 `node install.mjs setup` → `node install.mjs start` 경로를 따릅니다. 앱만 따로 실행할 때는 `bun bin/cuelo.js`를 사용할 수 있습니다. `bun run start`와 `bun run start:lan`도 같은 런처를 브라우저 자동 열기 없이 사용합니다.

npm global 설치에서는 SDK가 `cuelo` 패키지 **자체의** `node_modules/@oh-my-pi/` 아래에 놓여야 합니다. 설치 뒤 `postinstall`은 같은 패키지 내부의 `.next`를 확인하고, SDK가 `package.json`에 고정한 포크 빌드와 같은지 커밋과 파일 지문으로 검사한 뒤 notices를 적용합니다. 순정 npm 빌드이거나 지문이 다르면 설치를 실패시킵니다. 사용자 `~/.omp`, 다른 전역 `omp`, hoisted 또는 공유 SDK는 건드리지 않으며 그런 해석 구조라면 설치를 실패시킵니다. `--ignore-scripts`나 npm의 script 정책으로 이 준비가 생략됐다면 설치된 `cuelo` 디렉터리에서 `npm run prepare:runtime`을 명시적으로 실행해야 합니다. 준비되지 않은 npm 패키지의 서버 기동은 준비 검사에서 멈추고 안내합니다. 소스 체크아웃의 `bun install`은 이 준비를 자동으로 하지 않습니다.

`cuelo [options]`는 앱만 실행합니다. `cuelo setup [--home <dir>] [--model <provider/model>] [--role <name>=<provider/model[:effort]>]`은 사용자가 명시했을 때 공개 하네스를 자신의 프로필에 새 파일만 복사하며, 기존 설정·계정·스킬은 덮어쓰지 않습니다. npm 설치본은 이미 준비된 빌드와 SDK를 검사한 뒤 복사하고 소스 체크아웃은 빌드와 SDK 준비를 수행합니다. `cuelo start [--home <dir>] [--port-base <n>] [--hostname <address>]`는 앱을 전경에서 실행하고 Ctrl+C로 종료합니다. 사용량, 사이드채팅, Subagent 기록도 같은 프로세스가 제공합니다. `cuelo health [--port-base <n>]`는 localhost의 앱만 조회하며 provider를 호출하지 않습니다.

게시 전에 확인하려면 별도 production 빌드 트리에서 `node bin/prepare-runtime.js --source`와 `--check`로 SDK 지문과 notices를 확인하고 `npm pack --dry-run --json --ignore-scripts`로 포함 파일을 살핍니다. 실제 `npm pack --ignore-scripts` tarball을 격리된 global prefix에 `npm install --global --prefix <isolated-prefix> --omit=dev --foreground-scripts <tarball>`로 설치합니다. 설치된 `cuelo --help`, `cuelo --no-open -H 127.0.0.1 -p <unused-port>` 및 HTTP 응답을 확인하고, 설치된 OMP SDK의 지문과 모듈 해석도 검증합니다. npm registry에서 이름 조회의 404만으로 등록 가능 여부나 게시 권한을 확인했다고 주장하지 않습니다.

## 소개 페이지 게시

`site/`는 npm 패키지나 GitHub 소스 릴리스와 별도인 정적 소개 페이지입니다. 공개 저장소의 **Settings → Pages → Build and deployment → Source**를 **GitHub Actions**로 설정합니다. 새 버전의 GitHub 릴리스가 게시되면 `release.yml`이 같은 리비전으로 **Publish CUELO introduction** (`pages.yml`)을 이어서 실행하고, 버전을 올리지 않은 사이트 수정은 공개 `main`에서 이 워크플로를 수동 실행해 반영합니다. 준비한 주소는 https://gim47656-ship-it.github.io/CUELO/ (한국어: `/ko/`)입니다.

## 앱의 알림

앱은 공개 CUELO 저장소의 안정 릴리스만 확인합니다. 현재 앱보다 새 버전이 있을 때 사이드바에 변경 내용·릴리스 링크·「지금 업데이트」 버튼과 수동 업데이트 명령을 표시합니다. 알림만으로는 아무것도 설치하지 않으며, 버튼을 누르고 확인해야 새 릴리스를 설치하고 서버를 다시 시작합니다.
