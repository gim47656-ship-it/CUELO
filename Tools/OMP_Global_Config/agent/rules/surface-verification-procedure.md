---
description: Browser, image, bulk classification, long jobs.
---

- **브라우저 경로는 실행 환경 지침이 정한다.** ego lite PC(`ego_browser` 도구가 도는 PC)에서는 브라우저를 여는
  작업(로그인 작업·화면 검증·headless 확인 포함)을 모두 별도 ego TaskSpace에서 하고, relay(`browser.open`)는 사용자가
  지목한 이미 열린 탭을 최상위 `target`으로 넘길 때만 쓴다(2026-10-31 사용자 결정, 다른 eval `browser.open`은
  command-guard가 막는다). `web_search`와 URL을 그냥 `read`하는 일은 브라우저를 열지 않으므로 그대로 쓰고, 찾은
  페이지를 열거나 렌더해야 하면(JS 렌더 페이지·로그인·스크린샷·조작) 그때 ego TaskSpace로 옮긴다. CUELO 화면 검증은
  검증 프로필(`profile: "verify"`)에서 하고, 검증 프로필(ego 프로필 `CUELO 검증`)이 없는 ego PC(2026-12-21 기준 공식판을 포함한 Linux 두 PC)에서는 기본 프로필 TaskSpace에서 하며
  로그아웃 상태가 필요한 확인만 미확인으로 남긴다(2026-11-08 사용자 지적). headless(`browser.open`에
  `app: "chromium"`)는 ego lite가 없는 PC나 ego 브라우저가 꺼진 때만 쓴다. bash의 `chromium --headless`와 Playwright·Puppeteer 실행도 같다(2026-12-27, command-guard가 막는다). 가짜 마이크나 확장 로드처럼 ego로 할 수 없는 시험만 명령 앞에 `CUELO_HEADLESS_REASON=<이유>`를 붙인다. `app: "chromium"`을 빼면 relay가 기본이라 **사용자의 실제
  브라우저**에 탭이 열린다. relay 탭을 닫을 때는 `browser.close({ name })`로 자기 탭만
  닫고 `all`·`kill`이나 실행 파일 경로 `app`은 쓰지 않는다 — 사용자 창까지 닫히거나 기존 프로세스에 붙는다.
  빌드가 깨진 화면을 사용자에게 띄우지 않는다. HTML·웹 페이지를 PDF로 인쇄하는 것도 브라우저 작업이라 같은 경로를
  따른다: 공식 ego lite PC(Windows, Linux .deb)에서는 TaskSpace에서 `page.cdp("Page.printToPDF")`로 받고, Edge·Chrome `--print-to-pdf`를 따로
  띄우지 않는다(2026-10-26 사용자 지적, Linux 공식판은 2026-12-21 실측). 자체 빌드 Linux ego 앱(Electron)에는 `Page.printToPDF`가 없으니 실행 환경 지침을 따른다
  (2026-11-11 실측). 실제 DOM 렌더가 필요할 때만 브라우저를 연다. 이미지는 직접 읽어도 되고, 글자·숫자·표 전사는
  `경로?ocr=<질문>`(`ocr` 역할 모델), 모양 판단은 `경로?q=<질문>`(`vision` 역할 모델)에 물을 수도 있다.
- **ego lite의 출력 생략은 성공 증거가 아니다.** `ego_browser` 출력이 잘렸거나 관찰 범위에 성공 증거가 없으면
  종료 코드 0만으로 목표 달성을 판단하지 않는다. 클릭·저장을 반복하지 말고, 같은 TaskSpace가 남아 있으면
  결과 값·오류 영역만 좁혀 다시 읽는다. 당시 결과를 재확인할 수 없으면 미확인으로 남긴다.
- **화면 확인은 모델 턴을 줄이는 순서로 한다(Main·Maker 공통).** 웹은 `browser`(ego lite PC는 `ego_browser`), 네이티브 데스크톱
  창(WinForms·WPF·VB6 등)은 `computer`를 쓰고, 로직·API는 테스트와 실제 실행으로 확인한다. 조작·대기·
  확인 여러 단계를 한 `eval` 셀에 묶고, 확인은 DOM 텍스트·AX 트리의 문자열 비교를 먼저 쓴다. 문자열로
  가를 수 없고 모양을 봐야 할 때만 스크린샷을 찍는다.
  `computer`는 사용자의 실제 데스크톱을 조작하므로 자기가 띄운 창과 아래 사용자 지정 작업 창만 다루고, 삭제·전송·결제처럼 되돌릴 수
  없는 버튼은 누르지 않는다. 2026-10-30 사용자 결정: Main이 computer로 직접 조작하고 별도 computer_task는 쓰지 않는다.
  중요한 결과는 AX나 windows_control로 읽어 확인하고 자기 PID의 창만 닫는다. 이 절차는 권고이며 승인 경계를 낮추지 않는다.
- **사용자가 지목한 작업 창은 직접 포커싱해 조작한다.** 사용자가 작업을 요청한 세션에서 지목한 작업 창(AnyDesk, WinBoat, 테스트 앱
  등)에서는 에이전트가 직접 포커싱(`xdotool windowactivate`, `raise()`, `takeover`)해 조작한 뒤 원래 창과 포인터를 복원하는 것을
  상시 허용한다. 사용자에게 `Alt+Tab` 전환이나 60초 전면 유지 대기를 요구하지 않는다. 명시적 `refuse` 설정, 물리적
  개입(`UserIntervened`), 하드 안전 경계는 우회하지 않는다.
- **요청 세션의 이미 열린 창은 매번 사전 확인하지 않는다.** 사용자가 작업을 요청한 세션에서는 이미 열려 있는 AnyDesk·VM·테스트
  창에서의 읽기·탐색·무해 입력·테스트를 매번 사전 확인 폼 없이 바로 실행한다. 다만 사용자 데이터의 비가역 삭제, 운영 서버 정지·재시작,
  결제, 비밀이나 민감 화면의 외부 전송은 실행 전 반드시 확인한다.
  **테스트·검증은 사용자 화면 밖에서 돌린다(2026-10-26 사용자 결정).** 웹 테스트는 사용자 탭과 떨어진 독립
  공간(ego lite PC는 TaskSpace, 검증 프로필이 있으면 그 프로필, ego가 없으면 headless)에서만 한다. 앱·Windows 프로그램 테스트는 사용자가
  보는 데스크톱에 창을 띄우지 않고 백그라운드에서 돌린다: 숨은 Windows 데스크톱(별도 desktop 객체), 화면 밖
  위치나 표시 없는 하네스, 장비 없는 로직 테스트 중 대상에 맞는 것을 쓴다. 이 방식으로 확인할 수 없는 항목(실제
  GPU·표시 장치가 필요한 렌더 등)은 미확인으로 남기고, 사용자 화면에 띄우는 건 사용자가 요청하거나 승인했을
  때만이다. 띄운 프로세스는 자기 PID로만 끝낸다.
  여러 문서·기록·로그를 분류할 때도 헤더와 정해진 문구로 먼저 거르고 남은 것만 읽는다. 배포·빌드·긴 테스트는
  종료 문구를 문자열로 잡는다. `judge()`와 `judge_batch`는 필요할 때 쓰는 선택 도구다.
