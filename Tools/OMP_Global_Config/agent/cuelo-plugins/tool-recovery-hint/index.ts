import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { posix } from "node:path";
import { didNotSucceed } from "../../extensions/lib/tool-outcome";

// 2026-11-09 점검(최근 7일 오류 1339건): 다음 실패들이 원래 오류 문구만으로는 다음 호출을 고칠 단서가 없었다.
// - `proc://<id>`가 끝난 뒤 정리된 job·재시작으로 사라진 Maker를 가리켜 `Background job or service not found` 5건
//   (read 4, eval 1). 결과는 `agent://<id>`·`history://<id>`에 남아 있다.
// - eval에서 큰 git 출력을 `execFileSync`로 받다 `ENOBUFS` 1건.
// - eval에서 `tool.read()` 결과 텍스트를 그대로 `JSON.parse`하다 `Unexpected identifier "Showing"` 1건(read는 머리말·꼬리말을 붙인다).
// 2026-12-24 점검(사무실 최근 7일): Linux에서 `computer.apps.open(<폴더나 파일>)`이 두 문구로 7건 넘게 실패했다. 코어는 Linux에서
//   앱만 열고, 오류문은 폴더를 여는 방법을 말하지 않는다.
// 2026-12-30 점검(집 최근 14일): 폴더 단위로 격리된 Maker의 bash는 전용 /tmp에 파일을 만들지만 read와 맨 앞의 `cd /tmp/… &&`는
//   호스트의 /tmp에서 찾는다. 오류문은 이 차이를 말하지 않아 같은 호출을 되풀이했다.
// 2026-12-31 점검(집 최근 14일): 실행 파일 경로를 넘긴 두 건에도 폴더 여는 법만 붙었다. 앱 id를 찾는 방법을 함께 적는다.
// 오류 여부·종류는 바꾸지 않고, 원래 문구 뒤에 바로 쓸 수 있는 다음 행동 한 줄만 덧붙인다.

const JOB_MISSING = /Background job or service not found: ([^\s()]+)/;
const ENOBUFS = /\bENOBUFS\b/;
const READ_TEXT_JSON = /JSON Parse error: Unexpected identifier "Showing"/;
const LINUX_OPEN = /Linux application paths must be absolute \.desktop files|apps\.open opens files, folders and URLs \(app, reveal\) on macOS only/;
const MISSING_PATH = /^(?:Path '(\/[^\n]*?)' not found|Working directory does not exist: (\/[^\n]*))/;

export function jobMissingHint(id: string): string {
  return `[다시 찾는 법] 끝난 job은 잠시 뒤 목록에서 빠지고, 서버 재시작 뒤에는 이전 job id가 남지 않는다. task 결과는 agent://${id}(완료 출력)·history://${id}(대화 기록)로 읽고, 지금 도는 job·service 목록은 read proc:// 로 본다. bash job의 출력이 필요하면 그 호출 결과의 artifact:// 를 읽는다.`;
}

export const ENOBUFS_HINT = "[다시 하는 법] 자식 프로세스 출력이 버퍼 한도를 넘었다. 큰 git·검색 출력은 eval 대신 bash로 실행해 artifact로 읽거나, 출력이 꼭 필요하면 execFileSync에 maxBuffer를 키워 주거나 --name-only·-z처럼 필요한 부분만 받는다.";

export const READ_TEXT_JSON_HINT = "[다시 하는 법] tool.read() 결과 텍스트에는 읽기 머리말과 'Showing lines …' 같은 꼬리말이 붙어 JSON이 아니다. JSON 파일은 Bun.file(path).json() 이나 read 의 ?q=<jq>&raw=true 로 값만 받는다.";

export const LINUX_OPEN_HINT = "[다시 하는 법] Linux에서 computer.apps.open은 설치된 앱만 연다. 앱을 켤 때는 실행 파일 경로 대신 computer.apps.list({ query: \"<앱 이름>\" })가 돌려준 id를 넘긴다. 폴더나 파일은 bash에서 경로를 변수 없이 적어 `setsid xdg-open \"<절대 경로>\" >/dev/null 2>&1 &`로 연다. 파일이 있는 곳을 보여 달라는 요청이면 그 파일이 든 폴더를 연다. 창이 떴는지는 computer.windows()로 확인한다.";

export const PRIVATE_TMP_HINT = "[다시 하는 법] 이 세션의 bash는 전용 /tmp에서 돈다. 거기서 만든 파일은 read와 맨 앞의 `cd /tmp/… &&`에서 보이지 않는다. 이 경로를 bash로 만들었다면 이미지는 맡은 폴더로 복사해 read로 열고 다 본 뒤 지운다. 글은 bash에서 cat으로 읽는다. 폴더로 들어갈 때는 `: && cd /tmp/… && …`로 쓴다.";

/** 오류가 가리킨 경로가 `..`를 푼 뒤에도 /tmp 안인지. */
function isMissingTmpPath(text: string): boolean {
  const match = MISSING_PATH.exec(text);
  return match !== null && posix.normalize(match[1] ?? match[2]!).startsWith("/tmp/");
}

/** 폴더 단위로 격리된 Maker 세션인지. 표식은 Linux 실행기(scope-runtime.mjs)만 등록한다. */
function hasPrivateTmp(sessionId: string | undefined): boolean {
  return sessionId !== undefined && Reflect.get(globalThis, Symbol.for("@cuelo/scope-worker/directory-session"))?.(sessionId) === true;
}

export function recoveryHint(toolName: string, text: string, platform: string = process.platform, sessionId?: string): string | undefined {
  const job = JOB_MISSING.exec(text);
  if (job && (toolName === "read" || toolName === "eval" || toolName === "write")) return jobMissingHint(job[1]!);
  if ((toolName === "read" || toolName === "bash") && isMissingTmpPath(text) && hasPrivateTmp(sessionId)) return PRIVATE_TMP_HINT;
  if (toolName !== "eval") return undefined;
  if (ENOBUFS.test(text)) return ENOBUFS_HINT;
  if (READ_TEXT_JSON.test(text)) return READ_TEXT_JSON_HINT;
  if (platform === "linux" && LINUX_OPEN.test(text)) return LINUX_OPEN_HINT;
  return undefined;
}

export default function toolRecoveryHint(pi: ExtensionAPI): void {
  pi.on("tool_result", (event, ctx) => {
    if (!didNotSucceed(event)) return;
    const textPart = event.content.find((part) => part.type === "text");
    if (!textPart || textPart.type !== "text") return;
    const hint = recoveryHint(event.toolName, textPart.text, process.platform, ctx?.sessionManager?.getSessionId?.());
    if (!hint || textPart.text.includes(hint)) return;
    return { content: event.content.map((part) => (part === textPart ? { ...part, text: `${part.text}\n\n${hint}` } : part)) };
  });
}
