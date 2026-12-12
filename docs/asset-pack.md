# 음성과 스티커 에셋팩

캐릭터 알림 음성(`public/audio`, 109개 파일)과 스티커(`public/stickers`, 78개 파일)는 npm 패키지에 들어 있지 않습니다. GitHub Release마다 `cuelo-assets-v<버전>.tar.gz`와 그 SHA-256 파일 `cuelo-assets-v<버전>.tar.gz.sha256`이 따로 올라갑니다.

## 누가 설치해야 하나

| 설치 방식 | 에셋팩 |
| --- | --- |
| `npm install -g cuelo` | 없습니다. 원하면 아래 순서로 설치합니다. |
| 저장소를 받아 `node install.mjs setup`으로 빌드한 소스 체크아웃 | 저장소의 `public/`에 파일이 있어 따로 설치할 것이 없습니다. |
| `Dockerfile`로 만든 이미지 | 빌드할 때 `public/`을 복사하므로 따로 설치할 것이 없습니다. |

## 에셋팩이 없을 때 달라지는 것

에셋팩을 설치하지 않은 npm 설치에서는 다음이 나오지 않습니다.

- 기본 캐릭터(RIN, MIO, YUKI, ISANA, MITSU, HIKARI, SHIORI)의 완료, 실패, 승인 요청, 선택 요청, 막힘, 착수 알림 음성. 음성이 없다고 그 자리에 2음 알림음을 대신 내지도 않으므로 이 알림은 소리 없이 지나갑니다.
- 그 알림의 말풍선(스티커와 대사). 말풍선 자체가 뜨지 않습니다.
- 대화와 사이드 챗에서 완료하거나 실패한 답변 옆의 캐릭터 스티커.
- 에셋팩이 있던 때 저장된 알림 말풍선의 스티커. 대사가 저장돼 있으면 대사만 남습니다.

다음은 에셋팩과 관계없이 그대로입니다.

- 캐릭터가 정해지지 않은 계정의 턴 종료 알림음, 결과를 단정할 수 없는 턴 종료의 중립 알림음(2음).
- 사무실 모드의 배경화면, 음성, 스티커. 이 PC의 `~/.omp/agent/characters-office/`에서 읽습니다. `wallpaper.webp`가 없으면 운하 풍경을 표시합니다.
- 소리를 켜고 끄는 버튼과 브라우저 알림.

## 설치

설치된 CUELO와 같은 버전의 에셋팩을 `~/.cuelo/asset-pack`에 풉니다. 이 폴더는 npm 패키지 밖에 있어 CUELO를 업데이트해도 지워지지 않습니다.

```sh
VERSION=$(node -p "require('$(npm root -g)/cuelo/package.json').version")
mkdir -p ~/.cuelo/asset-pack
cd ~/.cuelo/asset-pack
curl -fLO "https://github.com/gim47656-ship-it/CUELO/releases/download/v$VERSION/cuelo-assets-v$VERSION.tar.gz"
curl -fLO "https://github.com/gim47656-ship-it/CUELO/releases/download/v$VERSION/cuelo-assets-v$VERSION.tar.gz.sha256"
sha256sum -c "cuelo-assets-v$VERSION.tar.gz.sha256" && tar -xzf "cuelo-assets-v$VERSION.tar.gz"
rm "cuelo-assets-v$VERSION.tar.gz" "cuelo-assets-v$VERSION.tar.gz.sha256"
```

`sha256sum -c`가 `OK`를 출력하지 않으면 압축을 풀지 않습니다. 그때는 다시 받습니다. 풀고 나면 `~/.cuelo/asset-pack/audio/completion/voices.json`과 `~/.cuelo/asset-pack/stickers/` 아래 캐릭터 폴더가 생깁니다. 서버는 다시 시작할 필요가 없고, 열려 있는 브라우저 탭을 새로고침하면 알림 음성과 스티커가 나옵니다.

에셋팩은 이 방식이 도입된 버전부터 릴리스에 붙습니다. 그 전 버전의 릴리스에는 없습니다.

## 업데이트와 제거

새 버전에서 음성이나 스티커가 바뀌었으면 기존 파일을 지운 뒤 같은 순서로 다시 풉니다.

```sh
rm -rf ~/.cuelo/asset-pack/audio ~/.cuelo/asset-pack/stickers
```

에셋팩을 지우려면 `~/.cuelo/asset-pack` 폴더를 지우고 브라우저 탭을 새로고침합니다. 위의 「에셋팩이 없을 때」 상태로 돌아갑니다.

## 서버가 내보내는 범위

`/audio/...`와 `/stickers/...` 요청은 `public/`에 같은 파일이 있으면 그 파일로, 없을 때만 `~/.cuelo/asset-pack`에서 답합니다. 이 폴더에서는 `audio`와 `stickers` 아래의 `.wav`, `.webp`, `.png`, `.json` 일반 파일만 내보내고, `..`가 든 경로, 숨김 파일, 폴더 밖을 가리키는 심볼릭 링크는 거절합니다. 폴더 안을 가리키는 심볼릭 링크도 닿은 파일이 같은 규칙을 지킬 때만 내보냅니다. 에셋팩이 없으면 음성 목록(`voices.json`) 요청에는 빈 응답(204)을, 그 밖의 파일 요청에는 404를 돌려줍니다. 에셋팩 파일이 있는데 서버가 읽지 못하면(권한 등) 오류(500)로 답하고, 그때 화면은 에셋팩이 없는 것으로 보지 않고 2음 알림음으로 알립니다.
