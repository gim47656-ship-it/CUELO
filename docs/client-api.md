# 외부 앱 접속 API

브라우저 밖의 앱(데스크톱, Android)이 CUELO 서버에 접속할 때 쓰는 API입니다. 웹 화면은 전과 같이 [비밀번호 잠금](authentication.md)을 씁니다.

## 장치 연결

1. 이미 로그인한 쪽이 `POST /api/auth/pair`를 호출해 일회용 코드를 받습니다. 응답은 `{ code, expiresAt, hostHint, version }`입니다. 코드는 2분 동안 한 번만 쓸 수 있고, 여섯 번째 코드를 만들면 가장 오래된 코드가 무효가 됩니다. `hostHint`는 이 요청이 들어온 주소이므로, `127.0.0.1`로 접속해 만든 코드를 폰에 보여 줄 때는 폰에서 열 수 있는 주소로 바꿔야 합니다.
2. 앱이 `POST /api/auth/pair/redeem`에 `{ code, deviceName, platform }`을 보냅니다. `platform`은 `desktop`, `android`, `other` 중 하나입니다. 응답의 `token`은 이때 한 번만 볼 수 있습니다.
3. 이후 모든 요청에 `Authorization: Bearer <token>`을 붙입니다.

틀린 코드가 5분 안에 5번 쌓이면 맞는 코드도 `Retry-After`만큼 `429`로 거절합니다. `redeem`에는 예전 토큰을 붙이지 마세요. 폐기된 토큰이 붙어 있으면 `401`입니다. 다른 사이트의 웹 페이지에서는 호출할 수 없으므로 Electron에서는 Main 프로세스가 호출해야 합니다.

`GET /api/auth/devices`는 연결된 장치 목록을, `DELETE /api/auth/devices/<id>`는 장치 폐기를 처리합니다. 폐기하면 토큰이 바로 무효가 되고 그 장치가 열어 둔 실시간 연결도 끊깁니다. 비밀번호를 바꾸거나 지워도 장치 토큰은 남으니, 잃어버린 장치는 따로 폐기하세요.

비밀번호 잠금이 꺼진 서버에서는 접속할 수 있는 누구나 장치를 연결할 수 있습니다. 나중에 잠금을 켜도 그 장치는 계속 접속되므로, 잠금을 켤 때 장치 목록을 확인하세요.

장치 정보는 `cuelo-auth.json`과 같은 폴더의 `device-tokens.json`에 저장합니다. 파일에는 토큰의 SHA-256 해시만 있습니다.

| 상태 | 뜻 | 앱이 할 일 |
|---|---|---|
| `401` | 없거나 폐기된 토큰 | 다시 연결합니다 |
| `429` | 틀린 토큰이 1분에 10번 쌓임. 유효한 토큰은 영향받지 않습니다 | `Retry-After`만큼 기다립니다 |
| `503` | 서버가 토큰 파일을 읽지 못함 | 토큰을 지우지 말고 나중에 다시 시도합니다 |

유효한 토큰을 붙인 요청은 다른 origin에서도 받습니다. `Access-Control-Allow-Credentials`는 보내지 않으므로 쿠키나 저장된 비밀번호로는 다른 origin에서 읽을 수 없습니다.

## 버전과 기능

`GET /api/client-contract`는 `protocolVersion`, `minClientProtocol`, `serverVersion`, `capabilities`, `update`를 돌려줍니다. 서버마다 버전이 다를 수 있으니 앱은 `serverVersion`이 아니라 `capabilities`로 기능을 확인하세요. 같은 `protocolVersion`에서는 필드를 없애거나 타입을 바꾸지 않고 추가만 합니다. 모르는 필드와 이벤트는 무시하세요.

`update.latestRelease`와 `update.updateAvailable`은 서버가 릴리스를 확인한 뒤에만 있습니다. `update.phase`는 업데이트를 설치하는 동안에만 있습니다.

## 현황과 실시간 이벤트

`GET /api/inbox?limit=20`은 `host`, `running`, `waiting`, `recent`를 한 번에 돌려줍니다. `limit`은 `recent`의 개수이고 최대 50입니다. 실행 중에 답을 기다리는 세션은 `running`과 `waiting`에 모두 있고, `recent`에는 그 두 목록에 없는 세션만 있습니다. 보관한 세션은 빠집니다.

`GET /api/events/global`은 SSE 스트림입니다. 시각은 모두 epoch 밀리초입니다.

| 이벤트 | 내용 |
|---|---|
| `snapshot` | 연결 직후 한 번. `protocolVersion`, `serverVersion`, `host`, `maintenance`, `runningSessionIds`, `waitingSessionIds`, `waitingCount`, `ts` |
| `session_changed` | `sessionId`, `kind`, `running`, `waiting`, `pendingUiCount`와 최신 ID 목록. `kind`는 `started`, `stopped`, `waiting`, `waiting_cleared`, `error` 중 하나 |
| `maintenance` | `active`, `phase`, `ts`. `phase`는 `DRAINING`, `QUIESCENT`, `CUTOVER`, `RESTARTING` 중 하나이고 끝나면 `null` |

`RESTARTING`은 서버가 정상 종료하면서 연결을 닫기 직전에 보냅니다. 앱은 `maintenance.active`가 `true`인 동안 끊긴 연결을 오류로 보이지 말고 다시 연결하세요. 끊긴 동안의 이벤트는 다시 보내지 않습니다. 새 `snapshot`이 현재 상태 전체이므로 그것으로 바꾸고, 목록이 필요하면 `GET /api/inbox`를 다시 부르세요.
