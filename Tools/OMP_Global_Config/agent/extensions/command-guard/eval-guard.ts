/** eval 셀 가드: child 생성과 게이트 도구 호출(EvalGateGuard), ego lite PC의 `browser.open`(BrowserSpaceGuard). */
import { isUnavailable, type Exec } from "../../tools/ego-browser/index";

export type EvalCallInput = Record<string, unknown>;

// stateless `completion()`은 child가 아니라 도구도 세션도 없는 1회 질의이므로 막지 않는다.
// child를 만드는 나머지 경로(agent()/workpool()/tool.task())는 계속 막아 budget 우회를 차단한다.
const EVAL_MODEL_BRIDGE_PATTERNS = [
  /\bagent\s*\(/i,
  /\bworkpool\s*\(/i,
  /\btool\s*\.\s*task\s*\(/i,
  /\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:agent|workpool)\b/i,
  /^\s*[A-Za-z_]\w*\s*=\s*(?:agent|workpool)\b/im,
] as const;

// 2026-10-29 SJF bg_15: eval cell의 `tool.git_finalize()`가 eval 데드라인(300s)에 걸려 셀이 실패 처리되고
// 반환값(커밋 SHA)을 잃었다. 데드라인이 없거나(`timeout: 0`) 검토 한 라운드(600초)보다 넉넉한 셀은 결과를 잃지 않는다.
// 코드에 게이트 호출이 보이는 셀은 거절하지 않고 데드라인을 없애 실행한다(2026-12-29: 8일 거절 21건 중 17건이 이런 셀이었다).
// 앞 셀에서 만든 함수로 부르는 호출은 셀이 이미 시작된 뒤라 `matchBlockedEvalGateOrigin`이 거절한다.
const EVAL_GATE_SECONDS = 900;
const EVAL_GATE_TOOL_NAMES = "git_finalize|git_integrate|cross_review|slop_check|deploy_verify|cuelo_fork_release";
const EVAL_GATE_TOOL_NAME = new RegExp(`^(?:${EVAL_GATE_TOOL_NAMES})$`);
const EVAL_GATE_REASON =
  "[EvalGateGuard] 이 셀에는 시간 제한이 있어 git_finalize/git_integrate/cross_review/slop_check/deploy_verify/cuelo_fork_release의 " +
  "반환값(커밋 SHA·reviewId)을 잃을 수 있습니다. " +
  `셀에 timeout: 0(또는 ${EVAL_GATE_SECONDS} 이상)을 주고 다시 실행하거나 eval 밖에서 직접 호출하세요. 명령으로 제공되는 도구는 bash에서 실행하세요.`;

export function evalOutlastsGate(input: Record<string, unknown>): boolean {
  const { timeout } = input;
  return typeof timeout === "number" && (timeout === 0 || timeout >= EVAL_GATE_SECONDS);
}

/** The cell's own code calls a gate tool, and its deadline could end first. */
export function evalNeedsGateTime(input: EvalCallInput): boolean {
  return typeof input.code === "string" && !evalOutlastsGate(input) && callsEvalGateTool(input.code);
}

/**
 * OMP carries the enclosing tool's call ID through nested tool dispatch. Since 19.4.0 a Bash tool command (`git_integrate`
 * typed in bash) also carries its bash call ID, so only a parent that is an eval call counts: Bash has no cell deadline.
 */
export function matchBlockedEvalGateOrigin(event: { toolName: string; parentToolCallId?: string }, evalCallIds: ReadonlySet<string>): string | undefined {
  return event.parentToolCallId !== undefined && evalCallIds.has(event.parentToolCallId) && EVAL_GATE_TOOL_NAME.test(event.toolName) ? EVAL_GATE_REASON : undefined;
}
const GATE_MEMBER = `(?:\\.\\s*|\\[\\s*["'\`])(?:${EVAL_GATE_TOOL_NAMES})(?![\\w$])(?:["'\`]\\s*\\])?`;
const EVAL_GATE_TOOL_PATTERNS = [
  // tool.name(…) / tool["name"](…)
  new RegExp(`\\btool\\s*${GATE_MEMBER}\\s*\\(`, "i"),
  // (tool).name(…) — 함수 호출 인자 `f(tool).name(`과 구분하려고 여는 괄호 앞이 식별자·닫는 괄호가 아닐 때만 본다.
  new RegExp(`(?<![\\w$)\\]])\\(\\s*tool\\s*\\)\\s*${GATE_MEMBER}\\s*\\(`, "i"),
  // f = tool.name 같은 메서드 alias (괄호로 감싼 형태 포함)
  new RegExp(`=\\s*\\(*\\s*tool\\s*\\)*\\s*${GATE_MEMBER}`, "i"),
  // const { name: f } = tool 구조분해
  new RegExp(`\\{[^}]*\\b(?:${EVAL_GATE_TOOL_NAMES})\\b[^}]*\\}\\s*=\\s*tool\\b`, "i"),
  // getattr(tool, "name")
  new RegExp(`\\bgetattr\\s*\\(\\s*tool\\s*,\\s*["'\`](?:${EVAL_GATE_TOOL_NAMES})["'\`]`, "i"),
] as const;

function callsEvalGateTool(code: string): boolean {
  if (EVAL_GATE_TOOL_PATTERNS.some((pattern) => pattern.test(code))) return true;
  // t = tool 처럼 tool 객체를 alias한 경우, 그 alias의 게이트 도구 멤버 접근만 같은 호출로 본다.
  for (const match of code.matchAll(/([A-Za-z_$][\w$]*)\s*=\s*\(*\s*tool\s*\)*\s*(?:[;,]|$)/gim)) {
    if (new RegExp(`(?<![\\w$])${match[1].replace(/\$/g, "\\$")}\\s*${GATE_MEMBER}`, "i").test(code)) return true;
  }
  return false;
}

export function matchBlockedEvalModelBridge(input: EvalCallInput): string | undefined {
  const { code } = input;
  if (typeof code !== "string") return undefined;
  if (EVAL_MODEL_BRIDGE_PATTERNS.some((pattern) => pattern.test(code))) {
    return (
      "[SpawnGuard] eval의 agent()/workpool()/tool.task() child 실행은 금지합니다. " +
      "child는 Main의 task 경로로만 보내 TaskBudget/SideQuestGuard를 통과시키세요. " +
      "판정 상담용 stateless completion()은 허용합니다."
    );
  }
  return undefined;
}

// 2026-10-31 사용자 결정 「스페이스공간 따로 만들어서 그쪽에다 하는 건 기본으로 두자 하네스정책상」: ego lite PC에서는
// 브라우저 작업을 별도 ego TaskSpace(`ego_browser`)에서 한다. 당시 규칙이 10-21부터 그렇게 말했지만
// 7일 집계에서 eval `browser.open`이 relay 21회·headless 6회 나왔다(코어 relay 안내가 모든 세션에 relay를 기본으로 알린다).
// relay는 사용자가 지목한 이미 열린 탭(최상위 `target`)에만 쓴다. ego lite가 없는 PC는 막지 않는다.
// 패턴은 위 eval 가드처럼 원문에 맞춘다(문자열 안의 `browser.open(`도 호출로 본다).
// 옵션 전체가 변수·spread라 정적으로 못 보면 셀의 옵션 객체 직속 target을 확인한다.
const BROWSER_OPEN_CALLS = [
  /(?<![\w$.])browser\s*\.\s*open\s*\(/g,
  /(?<![\w$.])browser\s*\[\s*["'`]open["'`]\s*\]\s*\(/g,
  /\(\s*browser\s*\)\s*\.\s*open\s*\(/g,
] as const;
// 옵션 항목 `key: value`·`key=value`·`"key": value`
const OPTION_ENTRY = /^["'`]?([A-Za-z_$][\w$]*)["'`]?\s*(?::|=(?!=))\s*([\s\S]*)$/;
const EGO_PROBE_TIMEOUT_MS = 10_000;

export type EgoLiteProbe = () => Promise<boolean>;

/**
 * `ego-browser --version`으로 ego lite 설치를 확인한다. 있음(0)·없음(127·실행 파일 없음)은 프로세스 동안 기억하고,
 * 시간 초과·다른 실패는 막지 않는 쪽(false)으로 답하되 기억하지 않아 다음 호출이 다시 묻는다.
 */
export function createEgoLiteProbe(exec: Exec): EgoLiteProbe {
  let known: boolean | undefined;
  return async () => {
    if (known !== undefined) return known;
    try {
      const result = await exec(["--version"], "", { timeoutMs: EGO_PROBE_TIMEOUT_MS });
      if (result.killed) return false;
      if (result.code === 0 || result.code === 127) known = result.code === 0;
      return known ?? false;
    } catch (error) {
      if (isUnavailable(error)) known = false;
      return false;
    }
  };
}

/** 네이티브 Linux ego를 알아보는 데 쓰는 관찰값. 호스트 모듈은 설치, 나머지 둘은 지금 떠 있는지를 본다. */
export interface LinuxEgoSignals {
  hostInstalled: () => boolean;
  appPortFileExists: () => boolean;
  cdpListening: () => Promise<boolean>;
}

/**
 * 네이티브 Linux에서 PATH의 `ego-browser`는 WSL shim이라 `--version`이 늘 실패(1)해, 이 PC에서는 BrowserSpaceGuard가
 * 한 번도 걸리지 않았다(2026-11-08 사용자 지적: 시안 스크린샷을 headless로 엶). 대신 `ego_browser` 도구가 붙는 대상,
 * 곧 Linux 호스트 모듈과 떠 있는 ego(사용자 ego 앱의 포트 파일이나 ego Chromium CDP)를 본다. ego가 꺼져 있으면
 * 도구 안내대로 `browser.open`을 쓸 수 있게 false이고, 켜고 끄는 일이 잦아 기억하지 않는다.
 */
export function createLinuxEgoProbe(signals: LinuxEgoSignals): EgoLiteProbe {
  return async () => {
    try {
      if (!signals.hostInstalled()) return false;
      if (signals.appPortFileExists()) return true;
      return await signals.cdpListening();
    } catch {
      return false;
    }
  };
}

/** `(`(open) 다음부터 짝이 맞는 `)` 앞까지의 인자 원문. 따옴표 문자열은 건너뛰고, 짝이 없으면 끝까지다. */
function callArguments(code: string, open: number): string {
  let depth = 1;
  for (let index = open + 1; index < code.length; index++) {
    const char = code[index]!;
    if (char === '"' || char === "'" || char === "`") {
      for (index++; index < code.length && code[index] !== char; index++) {
        if (code[index] === "\\") index++;
      }
    } else if ("([{".includes(char)) depth++;
    else if (")]}".includes(char) && --depth === 0) return code.slice(open + 1, index);
  }
  return code.slice(open + 1);
}

function browserOpenArguments(code: string): { args: string; before: number }[] {
  const calls = BROWSER_OPEN_CALLS.flatMap((pattern) => [...code.matchAll(pattern)]);
  // b = browser 처럼 browser 객체를 alias한 경우 그 alias의 open 호출도 같은 호출로 본다.
  for (const match of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*=\s*\(*\s*browser\s*\)*\s*(?:[;,\n]|$)/g)) {
    const alias = match[1]!.replace(/\$/g, "\\$");
    calls.push(...code.matchAll(new RegExp(`(?<![\\w$.])${alias}\\s*\\.\\s*open\\s*\\(`, "g")));
  }
  return calls.map((match) => ({ args: callArguments(code, match.index! + match[0].length - 1), before: match.index! }));
}

/** 문자열은 그대로 두고 주석(js 줄·블록 주석, py `#`)만 공백 하나로 바꾼 원문. py의 `//`는 정수 나눗셈이다. */
function stripComments(text: string, py: boolean): string {
  let out = "";
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (char === '"' || char === "'" || char === "`") {
      const start = index;
      for (index++; index < text.length && text[index] !== char; index++) {
        if (text[index] === "\\") index++;
      }
      out += text.slice(start, index + 1);
    } else if (!py && char === "/" && text[index + 1] === "*") {
      const end = text.indexOf("*/", index + 2);
      index = end < 0 ? text.length : end + 1;
      out += " ";
    } else if (py ? char === "#" : char === "/" && text[index + 1] === "/") {
      const end = text.indexOf("\n", index);
      index = end < 0 ? text.length : end - 1;
      out += " ";
    } else out += char;
  }
  return out;
}

/** 따옴표·괄호 밖의 쉼표로 나눈 빈칸 아닌 조각. 주석은 먼저 stripComments로 지운다. */
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (char === '"' || char === "'" || char === "`") {
      for (index++; index < text.length && text[index] !== char; index++) {
        if (text[index] === "\\") index++;
      }
    } else if ("([{".includes(char)) depth++;
    else if (")]}".includes(char)) depth--;
    else if (char === "," && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

/** 감싼 괄호를 벗긴 값. 괄호 안 쉼표는 js에선 마지막 값이 실제 값인 쉼표 식이고, py에선 튜플이라 undefined다. */
function unwrapParens(text: string, py: boolean): string | undefined {
  let value = text.trim();
  while (value.startsWith("(")) {
    const inner = callArguments(value, 0);
    const items = splitTopLevel(inner);
    if (py && (items.length > 1 || /,\s*$/.test(inner))) return undefined;
    value = items.at(-1) ?? "";
  }
  return value;
}

/** 옵션 객체가 `{…}`·`dict(…)`이면 직속 target이 있는지 읽는다. 중첩 metadata는 target이 아니다. */
function optionsValueHasTarget(value: string, py: boolean): boolean {
  const text = unwrapParens(value, py);
  if (text === undefined) return false;
  const open = /^(?:dict\s*\(|\{)/.exec(text);
  if (!open) return false;
  return splitTopLevel(callArguments(text, open[0].length - 1)).some(
    (entry) => entry === "target" || OPTION_ENTRY.exec(entry)?.[1] === "target",
  );
}

type OpenOptions = { target: boolean; references: string[] };

/** Direct target keys and option variables that need their own definition checked. */
function openOptions(args: string, py: boolean): OpenOptions {
  const options: OpenOptions = { target: false, references: [] };
  for (const raw of splitTopLevel(args)) {
    const part = unwrapParens(raw, py) ?? "";
    const object = /^(?:dict\s*\(|\{)/.exec(part);
    for (const entry of object ? splitTopLevel(callArguments(part, object[0].length - 1)) : [part]) {
      const match = OPTION_ENTRY.exec(entry);
      if (match) {
        if (match[1] === "target") options.target = true;
      } else if (object && entry === "target") options.target = true;
      else {
        const reference = (object ? /^(?:\.\.\.|\*\*)([A-Za-z_$][\w$]*)$/ : /^([A-Za-z_$][\w$]*)$/).exec(entry);
        if (reference) options.references.push(reference[1]!);
      }
    }
  }
  return options;
}

export async function matchRelayBrowserOpen(input: EvalCallInput, egoLiteAvailable: EgoLiteProbe): Promise<string | undefined> {
  if (typeof input.code !== "string") return undefined;
  const code = input.code;
  const py = input.language === "py";
  const untargeted = browserOpenArguments(code).some(({ args, before }) => {
    const options = openOptions(stripComments(args, py), py);
    if (options.target) return false;
    const beforeCall = stripComments(code.slice(0, before), py);
    const referencedTarget = options.references.some((name) => {
      const escaped = name.replace(/\$/g, "\\$");
      const definitions = [...beforeCall.matchAll(new RegExp(`(?:^|[;\\n])\\s*(?:(?:const|let|var)\\s+)?${escaped}\\s*=(?!=)\\s*`, "g"))];
      const definition = definitions.at(-1);
      return definition !== undefined && optionsValueHasTarget(beforeCall.slice(definition.index! + definition[0].length), py);
    });
    return !referencedTarget;
  });
  if (!untargeted || !(await egoLiteAvailable())) return undefined;
  return (
    "[BrowserSpaceGuard] 이 PC에는 ego lite가 있어 브라우저 작업은 `ego_browser` 도구의 별도 TaskSpace에서 합니다" +
    '(기본 profile "user", CUELO 화면 검증은 profile: "verify"이고 그 프로필이 없는 PC는 "user"; relay·headless 모두 해당). ' +
    "사용자가 지목한 이미 열린 탭에서 할 때만 `browser.open`에 그 탭의 URL·제목을 최상위 `target`으로 넘기세요."
  );
}

// 셸에서 직접 띄우는 headless 브라우저. 2026-12-27 집 PC 7일 집계에서 ego 약 1,000회, 직접 띄운 headless 43회였다.
const CHROME = String.raw`(?:[^\s;&|"'()=]*\/)?(?:chromium(?:-browser)?|google-chrome(?:-stable)?|microsoft-edge(?:-stable)?)`;
/** 명령 자리. 앞에 붙는 실행 도우미와 환경 변수까지 본다. */
const COMMAND_START = String.raw`(?:^|[\n;&|(])[ \t]*(?:(?:timeout|env|nohup|setsid|nice|time|exec|then|do|xvfb-run)\b[^\n;&|]*?[ \t]|\w+=\S*[ \t]+)*`;
const HEADLESS_COMMAND = new RegExp(String.raw`${COMMAND_START}${CHROME}[ \t](?:[^\n;&|]|\\\n)*--headless`);
const RUNS_SCRIPT = new RegExp(String.raw`${COMMAND_START}(?:[^\s;&|"'()=]*\/)?(?:bunx?|node|npx|tsx|python[\d.]*)[ \t]`);
const SCRIPT_LAUNCH = new RegExp(String.raw`\b(?:chromium|puppeteer)\s*\.\s*launch(?:PersistentContext)?\s*\(|["']${CHROME}["']\s*,\s*\[?\s*["']--`);

/**
 * bash에서 headless 브라우저를 직접 띄우는 명령. 이미 있는 스크립트 파일이 띄우는 것은 보지 못한다.
 * 해당하지 않으면 Promise 없이 바로 undefined를 준다. 호출자가 모든 bash에서 기다리면 그사이 바뀐 명령을 뒤의 git 판정이 놓친다.
 */
export function matchHeadlessBash(command: string, egoLiteAvailable: EgoLiteProbe): Promise<string | undefined> | undefined {
  // PDF 인쇄 차단은 2026-11-03 사용자 결정으로 보류 중이다.
  if (/\bCUELO_HEADLESS_REASON=["']?[^\s"']/.test(command) || /--print-to-pdf\b/.test(command)) return undefined;
  // 공백이 든 따옴표 글은 검색어나 데이터로 본다.
  const bare = command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, (text) => (/\s/.test(text) ? "''" : text));
  if (!HEADLESS_COMMAND.test(bare) && !(RUNS_SCRIPT.test(command) && SCRIPT_LAUNCH.test(command))) return undefined;
  return egoLiteAvailable().then((available) => available
    ? "[BrowserSpaceGuard] 이 PC에는 ego lite가 있어 페이지 열기, 렌더, 스크린샷은 `ego_browser`의 별도 TaskSpace에서 합니다(로컬 HTML은 로컬 서버 주소나 file://). " +
      "ego로 할 수 없는 시험(가짜 마이크·카메라, 확장 로드처럼 브라우저 실행 옵션이 필요한 일)이면 명령 앞에 `CUELO_HEADLESS_REASON=<이유>`를 붙이세요."
    : undefined);
}
