# 외부 앱 접속 API

브라우저 밖의 앱(데스크톱, Android)이 CUELO 서버에 접속할 때 쓰는 API입니다. 웹 화면은 전과 같이 [비밀번호 잠금](authentication.md)을 씁니다.

## 장치 연결

1. 이미 로그인한 쪽이 `POST /api/auth/pair`를 호출해 일회용 코드를 받습니다. 응답은 `{ code, expiresAt, hostHint, version }`입니다. 코드는 2분 동안 한 번만 쓸 수 있고, 여섯 번째 코드를 만들면 가장 오래된 코드가 무효가 됩니다. `hostHint`는 이 요청이 들어온 주소이므로, `127.0.0.1`로 접속해 만든 코드를 폰에 보여 줄 때는 폰에서 열 수 있는 주소로 바꿔야 합니다.
2. 앱이 `POST /api/auth/pair/redeem`에 `{ code, deviceName, platform }`을 보냅니다. `platform`은 `desktop`, `android`, `other` 중 하나입니다. 응답의 `token`은 이때 한 번만 볼 수 있습니다.
3. 이후 모든 요청에 `Authorization: Bearer <token>`을 붙입니다.

틀린 코드가 5분 안에 5번 쌓이면 맞는 코드도 `Retry-After`만큼 `429`로 거절합니다. `redeem`에는 예전 토큰을 붙이지 마세요. 폐기된 토큰이 붙어 있으면 `401`입니다. 다른 사이트의 웹 페이지에서는 호출할 수 없으므로 Electron에서는 Main 프로세스가 호출해야 합니다.

`GET /api/auth/devices`는 연결된 장치 목록을, `DELETE /api/auth/devices/<id>`는 장치 폐기를 처리합니다. 폐기하면 토큰이 바로 무효가 되고 그 장치가 열어 둔 실시간 연결도 끊깁니다. 비밀번호를 바꾸거나 지워도 장치 토큰은 남으니, 잃어버린 장치는 따로 폐기하세요.

비밀번호 잠금이 꺼진 서버에서는 접속할 수 있는 누구나 장치를 연결할 수 있습니다. 나중에 잠금을 켜도 그 장치는 계속 접속되므로, 잠금을 켤 때 장치 목록을 확인하세요.

장치 정보는 `cuelo-auth.json`과 같은 폴더의 `device-tokens.json`에 저장합니다. 이 파일은 서버를 실행하는 사용자만 읽을 수 있습니다. 장치 토큰은 SHA-256 해시만 저장하고, [푸시 토큰](#휴대폰-깨우기)은 보낼 때 필요하므로 그대로 저장합니다.

| 상태 | 뜻 | 앱이 할 일 |
|---|---|---|
| `401` | 없거나 폐기된 토큰 | 다시 연결합니다 |
| `429` | 틀린 토큰이 1분에 10번 쌓임. 유효한 토큰은 영향받지 않습니다 | `Retry-After`만큼 기다립니다 |
| `503` | 서버가 토큰 파일을 읽지 못함 | 토큰을 지우지 말고 나중에 다시 시도합니다 |

유효한 토큰을 붙인 요청은 다른 origin에서도 받습니다. `Access-Control-Allow-Credentials`는 보내지 않으므로 쿠키나 저장된 비밀번호로는 다른 origin에서 읽을 수 없습니다.

## 버전과 기능

`GET /api/client-contract`는 `protocolVersion`, `minClientProtocol`, `serverVersion`, `coreVersion`, `capabilities`, `update`를 돌려줍니다. 서버마다 버전이 다를 수 있으니 앱은 `serverVersion`이 아니라 `capabilities`로 기능을 확인하세요. 같은 `protocolVersion`에서는 필드를 없애거나 타입을 바꾸지 않고 추가만 합니다. 모르는 필드와 이벤트는 무시하세요.

`serverVersion`은 실행 중인 CUELO 버전이고 `coreVersion`은 웹 화면에 표시하는 내장 OMP 코어 버전입니다. `/api/inbox`의 `host`에서도 두 값을 읽을 수 있습니다. 이전 서버는 `coreVersion`을 보내지 않으며, 코어 버전을 확인하지 못한 서버는 `"unknown"`으로 응답합니다.

`update.latestRelease`와 `update.updateAvailable`은 서버가 릴리스를 확인한 뒤에만 있습니다. `update.phase`는 업데이트를 설치하는 동안에만 있습니다.

## 현황과 실시간 이벤트

`GET /api/inbox?limit=20`은 `host`, `running`, `waiting`, `recent`를 한 번에 돌려줍니다. `limit`은 `recent`의 개수이고 최대 50입니다. 실행 중에 답을 기다리는 세션은 `running`과 `waiting`에 모두 있고, `recent`에는 그 두 목록에 없는 세션만 있습니다. 보관한 세션은 빠집니다. 새 세션은 제목이 지어질 때까지 `name`이 `null`이므로 그동안 `firstMessage`를 제목으로 쓰세요. 메시지가 없는 세션의 `firstMessage`는 `(no messages)`입니다.

`GET /api/sessions/<id>`는 서버에서 열어 둔 대화와 닫힌 대화 모두에 `ETag`를 보냅니다. 같은 세션과 같은 본문 옵션으로 받은 내용을 메모리에 보관 중이라면 해당 값을 `If-None-Match`로 보내세요. 내용이 같으면 본문 없이 `304`가 옵니다. 새 본문을 받으면 이전 내용과 `ETag`를 함께 교체하세요. `Cache-Control: no-store`를 따르고 대화 내용을 디스크 캐시에 저장하지 마세요.

`GET /api/events/global`은 SSE 스트림입니다. 시각은 모두 epoch 밀리초입니다.

| 이벤트 | 내용 |
|---|---|
| `snapshot` | 연결 직후 한 번. `protocolVersion`, `serverVersion`, `host`, `maintenance`, `runningSessionIds`, `waitingSessionIds`, `waitingCount`, `ts` |
| `session_changed` | `sessionId`, `kind`, `running`, `waiting`, `pendingUiCount`와 최신 ID 목록. `kind`는 `started`, `stopped`, `waiting`, `waiting_cleared`, `error` 중 하나 |
| `maintenance` | `active`, `phase`, `ts`. `phase`는 `DRAINING`, `QUIESCENT`, `CUTOVER`, `RESTARTING` 중 하나이고 끝나면 `null` |

`RESTARTING`은 서버가 정상 종료하면서 연결을 닫기 직전에 보냅니다. 앱은 `maintenance.active`가 `true`인 동안 끊긴 연결을 오류로 보이지 말고 다시 연결하세요. 끊긴 동안의 이벤트는 다시 보내지 않습니다. 새 `snapshot`이 현재 상태 전체이므로 그것으로 바꾸고, 목록이 필요하면 `GET /api/inbox`를 다시 부르세요.

## 보안점검

`capabilities`에 `security-audit-v1`이 있으면 웹 화면의 「보안점검」과 같은 기능을 쓸 수 있습니다. 화면에 보일 이름과 설명을 서버가 함께 보내므로 앱에 따로 적어 둘 필요가 없습니다. `cwd`는 CUELO에서 연 적이 있는 프로젝트 폴더의 절대 경로입니다.

| 요청 | 보내는 값 | 돌려주는 값 |
|---|---|---|
| `GET /api/security/guide` | 없음 | `recommendedMode`, `modes[]`, `risks[]`, `levels[]`, `checks[]`. 모두 `id`와 `label`이 있고 `modes[]`에는 `summary`, `detail`, `needsApproval`, `recommended`도 있습니다 |
| `GET /api/security/targets` | `?cwd=` | `candidates[]`: `url`, `kind`(`local`, `public`), `source`, `label`. 실행 중인 개발 서버가 앞에 옵니다. 찾기까지 몇 초 걸릴 수 있습니다 |
| `GET /api/security/scope` | `?cwd=` | `exists`, `revision`, `scope`, 파일이 잘못됐으면 `error`. 저장한 설정이 없으면 초안을 줍니다 |
| `PUT /api/security/scope` | `{ cwd, scope, revision, attested }` | 저장한 결과. `revision`은 `GET`에서 받은 값입니다 |
| `GET /api/security/audits` | `?cwd=` | `audits[]`: 최근 30건의 `id`, `mode`, `status`, `startedAt`, `finishedAt`, `counts`, `unfinished`, `overview` |
| `POST /api/security/audits` | `{ cwd, mode, revision?, approved?, accessControl?, rerunOf? }` | `202`와 `{ audit }`. 저장한 설정으로 점검을 시작합니다 |
| `GET /api/security/audits/<id>` | `?cwd=` | `{ audit, report }`. `report`는 끝난 뒤의 마크다운 보고서이고 그 전에는 `null`입니다 |
| `DELETE /api/security/audits/<id>` | `?cwd=` | `{ ok: true }`. 진행 중인 점검을 멈춥니다 |
| `GET /api/security/audits/<id>/fix-prompt` | `?cwd=&finding=<id>` | `cwd`, `auditId`, `findingIds`, `prompt`. `finding`은 20개까지 되풀이할 수 있고, 없으면 가장 급한 묶음입니다 |

점검은 다음 순서로 합니다.

1. `targets`에서 고른 주소를 `scope.targets`에 넣고 저장합니다. 이 서버의 개발 서버만 점검하면 `scope.authorization.method`를 `local_workspace`로, `scope.allow_private`를 `true`로 둡니다. 다른 사이트는 `manual`로 두고, 사용자가 자기 사이트라고 직접 표시했을 때만 `attested: true`를 보냅니다.
2. `mode`를 고르고 저장 응답의 `revision`을 함께 보냅니다. 그사이 파일이 바뀌었다면 `409 scope_conflict`를 받습니다. `active`는 이번 요청을 사용자가 승인한 뒤에만 `approved: true`를 보냅니다. `access_control`을 선택한 경우에만 `accessControl: { headerA, headerB, urls, walkSignedIn? }`를 추가합니다. `walkSignedIn: true`는 A 계정으로 로그인한 화면을 링크를 따라 최대 20개 읽으므로 이 요청도 승인받은 뒤에 보냅니다. 이때는 점검 주소가 하나여야 하고, 계정이 하나뿐이면 `headerB`를 빈 문자열로, `urls`를 빈 배열로 둡니다. 로그인 헤더는 서버가 저장하지 않습니다.
3. `audit.status`가 `running`인 동안 1초 간격으로 다시 읽습니다. 끝나면 `completed`, `failed`, `cancelled`, `interrupted` 중 하나입니다.
4. 같은 설정으로 되풀이할 때는 `rerunOf`에 이전 점검의 `id`를 넣습니다. 그사이 설정이 바뀌었으면 거절합니다.
5. 고치기를 맡길 때는 `prompt`를 사용자에게 보여 준 뒤 새 세션에 보냅니다. 이 요청만으로 세션이 시작되지는 않습니다.

`audit.overview`는 결과 요약입니다.

| 필드 | 뜻 |
|---|---|
| `level`, `levelLabel` | `danger`(위험), `caution`(주의), `safe`(양호), `unknown`(판단 보류), `running`(점검 중) |
| `headline`, `nextStep`, `topFindingId` | 한 줄 결론, 가장 먼저 할 일, 그 문제의 `id` |
| `counts` | `fixNow`와 `later`는 문제 수입니다. `safe`는 끝낸 항목 중 문제가 없었던 수, `unfinished`는 오류·건너뜀·중단으로 확인하지 못한 항목 수입니다. 하나라도 미확인이면 양호로 표시하지 않습니다. |
| `changes` | `previousId`, `resolved`, `added`, `unchanged`, `notCompared`. 비교할 점검이 없으면 `null`입니다 |
| `notices[]` | `id`, `text`. 결과가 어디까지 확인한 것인지 알려 주므로 모두 보여 주세요. `unlinked`(폴더와 사이트가 서로 다른 서비스일 수 있음, 경고로 표시), `sign_in`(로그인해야 보이는 화면을 보지 못함), `reach`(읽은 화면 수), `source`(사이트와 파일에서 찾은 문제 수) |

`audit.findings[].guide`에는 `risk`(`fix_now`, `review`, `note`), `riskLabel`, `title`, `why`, `fix`, `foundIn`(`site`, `project`), `foundInLabel`이 있습니다. 같은 문제의 `severity`, `title`, `target`, `evidence`, `remediation`, `ruleId`, `cwe`는 기술 정보이므로 접어 두는 편이 좋습니다. 해결된 문제는 `audit.comparison.resolved[]`에 있고 `easyTitle`이 쉬운 제목입니다. 이 설명은 읽을 때 붙이므로 예전 점검 기록에도 나옵니다.

오류 응답의 `error`는 사용자에게 보일 문장입니다. 이 경로의 오류에는 대부분 `code`도 있습니다: `invalid_request`, `invalid_scope`, `approval_required`(이상 `400`), `access_denied`(`403`), `project_not_found`, `audit_not_found`, `finding_not_found`(이상 `404`), `scope_conflict`, `audit_busy`, `audit_not_running`(이상 `409`), `internal`(`500`).

## 회사 모드

`capabilities`에 `company-mode-v1`이 있으면 외부 모델로 보내는 회사 정보를 가리는 설정을 쓸 수 있습니다.

| 요청 | 내용 |
|---|---|
| `GET /api/company-mode` | `{ enabled, words }`를 돌려줍니다. `words`는 가릴 회사와 고객사 이름입니다 |
| `PATCH /api/company-mode` | `enabled`와 `words` 중 바꿀 것만 보냅니다. 이름은 2~60자, 최대 100개입니다 |
| `POST /api/company-mode/image` | `{ data, mimeType }`(base64)을 보내면 가린 그림과 `masked`(가린 곳 수), `review`를 돌려줍니다 |

켜져 있을 때는 붙인 이미지를 `image`로 먼저 보내고, 받은 그림을 보여 준 뒤 그것을 메시지에 넣으세요. `review`가 `true`면 회사 정보가 남았을 수 있으니 그 그림에 확인 안내를 붙입니다. 가리지 않은 그림을 메시지에 넣어도 서버가 보내기 전에 가립니다. 그때 그림을 확인하지 못하면 첫 전송은 실패하고, 다시 보내면 그대로 전송됩니다.

## 계정별 로그아웃

`capabilities`에 `account-logout-v1`이 있으면 한 공급자에 로그인한 여러 계정 가운데 하나만 로그아웃할 수 있습니다.

| 요청 | 내용 |
|---|---|
| `GET /api/auth/accounts/<provider>` | `{ accounts: [{ credentialId, label }] }`를 돌려줍니다. `label`은 이메일이나 계정 ID입니다 |
| `DELETE /api/auth/accounts/<provider>/<credentialId>` | 그 계정만 로그아웃하고 `{ "ok": true }`를 돌려줍니다. 이미 없는 계정은 `404`입니다 |

응답에 `signOutFailed: true`가 있으면 서버에서는 계정을 지웠지만 공급자 쪽 로그아웃은 실패한 것입니다. `POST /api/auth/logout/<provider>`는 지금처럼 그 공급자의 모든 계정을 로그아웃합니다.

## 휴대폰 깨우기

`capabilities`에 `fcm-wake-v1`이 있으면 연결이 끊긴 Android 앱을 FCM(Firebase Cloud Messaging)으로 깨울 수 있습니다.

| 요청 | 내용 |
|---|---|
| `PUT /api/auth/devices/<id>/push` | `{ "provider": "fcm", "token": "…", "hostId": "…" }`를 저장합니다. 다시 보내면 바뀝니다 |
| `DELETE /api/auth/devices/<id>/push` | 저장한 토큰을 지웁니다. 저장한 토큰이 없어도 성공합니다 |

둘 다 성공하면 `{ "ok": true }`를 돌려줍니다. 장치 토큰으로는 자기 장치만 바꿀 수 있고 다른 장치는 `403`입니다. 로그인한 웹 화면은 모든 장치를 바꿀 수 있습니다. 없는 장치는 `404`, 잘못된 값은 `400`입니다. 장치를 폐기하면 푸시 토큰도 함께 지워집니다.

서버는 다음 데이터만 우선순위 `HIGH`로 보냅니다. 대화 내용과 세션 이름은 넣지 않으므로 앱이 신호를 받은 뒤 `GET /api/inbox`로 확인해야 합니다. `hostId`는 앱이 등록한 값 그대로입니다.

```json
{ "type": "cuelo_wake", "hostId": "…", "sessionId": "…", "kind": "waiting" }
```

`kind`는 `waiting`(답변 대기), `finished`(작업 끝), `error`(오류) 중 하나입니다. 상태가 2초 동안 유지될 때만 보내고, 같은 세션의 신호는 15초 이상 간격을 둡니다. 그사이 상태가 바뀌면 마지막 상태만 알립니다. 이미 알린 질문이 열린 채로 남아 있으면 다시 알리지 않습니다. 새 질문이 생기면 알림 대상이 됩니다. 사용자가 중지한 작업과 업데이트를 위해 멈춘 작업은 `finished`로 알리지 않습니다. FCM이 더는 쓸 수 없다고 답한 토큰은 서버가 지웁니다.

진행 중인 작업에 지시를 덧붙이거나 질문에 답할 때 그 입력만 실패하면 `prompt_error`에 `runContinues: true`가 붙습니다. 입력 오류는 표시하되 작업의 최종 결과를 실패로 바꾸지 마세요. 이때는 `error` 깨우기 신호를 보내지 않습니다.

### 서버 준비

Firebase 콘솔의 **프로젝트 설정 → 서비스 계정**에서 비공개 키를 만들어 `<agentDir>/cuelo-fcm-service-account.json`(기본 `~/.omp/agent`)에 두고 권한을 `0600`으로 바꾸세요. 앱의 `google-services.json`과 같은 Firebase 프로젝트의 키여야 합니다. 다른 위치에 두려면 `CUELO_FCM_SERVICE_ACCOUNT`에 경로를 넣습니다. 파일을 넣거나 바꾼 뒤 서버를 다시 시작할 필요는 없습니다. 파일이 없으면 등록은 받지만 신호는 보내지 않습니다.
