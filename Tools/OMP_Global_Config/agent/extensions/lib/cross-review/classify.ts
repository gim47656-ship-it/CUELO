// 바뀐 파일의 분류: 코드와 문서, 주석과 버전만 바뀐 수정의 증명, marker, 숨김 단서.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join } from "node:path";
import type { ChangedFile, ChangedLine, Exec } from "./common";

const DOC_FILE = /\.(?:md|txt)$/i;
// 이 저장소는 `core-x-test.ts`·`deploy-live-test.ps1`처럼 `-test` 접미 테스트도 쓴다.
const TEST_FILE = /[.\-_](?:test|spec)\.[^/]+$/i;
const TEST_DIR: Record<string, true> = { test: true, tests: true, __tests__: true };
// 잠금 파일과 기억 기록은 사람이 쓴 코드가 아니고 검토 뒤에 다시 만들어지므로 대상이 아니다.
export const GENERATED_FILE = /(?:^|\/)(?:package-lock\.json|bun\.lockb?|pnpm-lock\.yaml|yarn\.lock|memories\.jsonl)$/i;
// 하위 프로젝트의 작업 기록(`Tools/X/doc/history/…`)에 남긴 측정·판정 데이터는 코드가 아니다(사용자 결정, 2026-10-23).
// 같은 자리의 스크립트는 그대로 코드로 본다. 맨 위 `doc/`는 아래에서 통째로 빠진다.
const RECORD_DATA_FILE = /(?:^|\/)docs?\/history\/.+\.(?:jsonl|ndjson|json|csv|tsv|log)$/i;
// 작업 기록 폴더 아래 경로. 스크립트는 코드로 남지만(위 결정), 게이트가 거절할 때 증거 보존 관례(`.txt`)를 안내하는 데 쓴다.
export const RECORD_PATH = /(?:^|\/)docs?\/history\//i;
// 맨 위 문서 폴더 이름의 대소문자는 프로젝트마다 다르다(`Docs/`).
const TOP_DOC_DIR = /^docs?$/i;

/** 문서·테스트·생성물·작업 기록 데이터는 게이트 대상이 아니다. 나머지는 모두 코드로 본다. */
export function isCodeFile(path: string): boolean {
  const normalized = path.replaceAll("\\", "/");
  const segments = normalized.split("/");
  if (DOC_FILE.test(normalized) || TOP_DOC_DIR.test(segments[0]!)) return false;
  if (RECORD_DATA_FILE.test(normalized)) return false;
  if (TEST_FILE.test(normalized) || segments.slice(0, -1).some((segment) => Object.hasOwn(TEST_DIR, segment))) return false;
  return !GENERATED_FILE.test(normalized);
}

/** 게이트 대상이 아닌 까닭이 문서인 경로: 마크다운·txt, 저장소 맨 위 `doc/`·`docs/`, 작업 기록 데이터. 테스트·생성물은 문서가 아니다. */
export function isDocFile(path: string): boolean {
  const normalized = path.replaceAll("\\", "/");
  const segments = normalized.split("/");
  return DOC_FILE.test(normalized) || TOP_DOC_DIR.test(segments[0]!) || RECORD_DATA_FILE.test(normalized);
}

// git이 바이너리로 본 이 확장자의 파일은 사람이 읽는 실행 코드가 아니다(이미지·미디어·오피스·글꼴). 실행 파일·라이브러리는 그대로 코드다.
const BINARY_ASSET = /\.(?:png|jpe?g|gif|webp|bmp|ico|tiff?|psd|pdf|docx|xlsx|pptx|hwpx|odt|ods|odp|mp3|wav|ogg|flac|mp4|webm|mov|avi|woff2?|ttf|otf|eot)$/i;

/** 게이트가 보는 대상인가: 경로가 코드이고, 주석만 바뀐 TS/JS·버전 문자열만 바뀐 수정·커밋된 파일의 바이트 그대로인 사본으로 증명되지 않았고, 바이너리 자산이 아니다. */
export function isGateTarget(change: Pick<ChangedFile, "path" | "binary" | "commentOnly" | "versionOnly" | "copyOnly">): boolean {
  if (!isCodeFile(change.path) || change.commentOnly || change.versionOnly || change.copyOnly) return false;
  return !(change.binary && BINARY_ASSET.test(change.path.replaceAll("\\", "/")));
}

// 세 자리 semver 문자열(선택 v 접두·-prerelease·+build). 앞뒤가 숫자나 "점+숫자"로 이어지면(IP 주소·네 자리 어셈블리 버전) 버전으로 보지 않는다.
// 뒤에 점과 글자가 오는 것(`cuelo-0.10.87.tgz`의 확장자)은 버전이다.
const SEMVER = /(?<![\w.])v?\d+\.\d+\.\d+(?!\.?\d)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?/g;
export const SEMVER_PRESENT = new RegExp(SEMVER.source);

/**
 * before→after가 버전 문자열만 바꿨는가(2026-10-27 사용자 결정). 줄 수가 같고, 같은 자리의 줄끼리 semver 문자열을 같은 표지로 바꾸면 모두
 * 같으며, 실제로 바뀐 줄이 하나 이상이어야 한다. 줄 끝 형식(CRLF)·BOM·줄 추가/삭제·순서 바꿈은 버전 변경이 아니다.
 */
export function versionOnlyChange(before: string, after: string): boolean {
  if (before === after) return false;
  const old = before.split("\n");
  const now = after.split("\n");
  if (old.length !== now.length) return false;
  return old.every((line, index) => line === now[index] || line.replace(SEMVER, "\0v") === now[index]!.replace(SEMVER, "\0v"));
}

/** Whether a check configuration keeps every committed check exactly and in order, so it can only ask for more. */
export function checksOnlyAdded(before: string, after: string): boolean {
  try {
    const [old, now] = [before, after].map((text) => JSON.parse(text) as { version?: unknown; checks?: unknown });
    if (!Array.isArray(old!.checks) || !Array.isArray(now!.checks) || now!.checks.length <= old!.checks.length) return false;
    const kept = JSON.stringify({ ...now, checks: now!.checks.slice(0, old!.checks.length) });
    return kept === JSON.stringify(old);
  } catch { return false; }
}

const TS_SCRIPT_KIND: Record<string, "TS" | "TSX" | "JS" | "JSX"> = { ts: "TS", mts: "TS", cts: "TS", tsx: "TSX", js: "JS", mjs: "JS", cjs: "JS", jsx: "JSX" };

/** 이 파일이 쓰는 TypeScript 컴파일러 API의 일부. typescript 패키지를 정적 import하지 않으므로(설치본에 없을 수 있다) 필요한 모양만 적는다. */
export interface TsParser {
  ScriptTarget: { Latest: number };
  ScriptKind: Record<"TS" | "TSX" | "JS" | "JSX", number>;
  createSourceFile(fileName: string, text: string, target: number, setParentNodes: boolean, kind: number): object;
  createPrinter(options: { removeComments: boolean }): { printFile(file: object): string };
  getLeadingCommentRanges(text: string, pos: number): readonly { pos: number; end: number }[] | undefined;
  getTrailingCommentRanges(text: string, pos: number): readonly { pos: number; end: number }[] | undefined;
}
/** 구문 트리 노드에서 이 파일이 쓰는 부분(getChildren은 구두점 토큰까지 돌려준다). */
interface TsNode { pos: number; getChildren(file: object): readonly TsNode[] }

let tsParser: TsParser | null | undefined;

/**
 * typescript 컴파일러를 이 모듈 파일, 실행 진입점(Bun.main), argv[1] 순서로 찾는다. 저장소·테스트는 저장소의 node_modules에서,
 * CUELO 실행본(~/.omp/agent/extensions, 위로 node_modules 없음)은 host 진입점 ~/cuelo-run/node_modules/next/... 에서 찾는다.
 * 어디서도 못 찾거나(npm 설치본·standalone omp는 typescript가 devDependency라 없다) 모양이 다르면 null이고, 그때 주석 증명은 늘 실패한다.
 * 한 번 정한 결과를 프로세스 동안 쓴다.
 */
export function loadTypeScript(): TsParser | null {
  if (tsParser === undefined) {
    const anchors = [import.meta.path, typeof Bun !== "undefined" ? Bun.main : undefined, process.argv[1]];
    tsParser = typeScriptFrom(anchors.filter((anchor): anchor is string => typeof anchor === "string" && isAbsolute(anchor) && !anchor.includes("$bunfs")));
  }
  return tsParser;
}

/**
 * 각 기준 경로 위로 가장 가까운 node_modules/typescript만 절대 경로로 읽는다. 이름("typescript")으로 require하면 node_modules가
 * 없는 위치에서 Bun 자동 설치가 전역 캐시나 네트워크의 최신판을 가져온다. 2026-12-21 집 PC 실행 프로필 위치에서 API가 다른
 * TypeScript 7.1.2가 그렇게 잡혔다.
 */
export function typeScriptFrom(anchors: readonly string[]): TsParser | null {
  for (const anchor of anchors) {
    for (let dir = dirname(anchor); ; dir = dirname(dir)) {
      const candidate = join(dir, "node_modules", "typescript");
      if (existsSync(join(candidate, "package.json"))) {
        try {
          const loaded = createRequire(anchor)(candidate) as Partial<TsParser>;
          if (typeof loaded?.createSourceFile === "function" && typeof loaded.createPrinter === "function" && typeof loaded.getLeadingCommentRanges === "function" && typeof loaded.getTrailingCommentRanges === "function" && loaded.ScriptTarget && loaded.ScriptKind) {
            return loaded as TsParser;
          }
        } catch { /* 다음 기준 경로에서 찾는다. */ }
        break;
      }
      if (dirname(dir) === dir) break;
    }
  }
  return null;
}

// 컴파일러·린터·포매터·번들러·커버리지 도구가 읽는 지시 주석. 이런 주석이 바뀐 줄에 있으면 주석이어도 동작을 바꿀 수 있어 증명하지 않는다.
const DIRECTIVE_COMMENT = /@ts-|eslint-|biome-ignore|prettier-ignore|oxlint-|deno-lint|dprint-ignore|\/\*!|@license|@preserve|[#@]__PURE__|[#@]__NO_SIDE_EFFECTS__|@jsx|webpack[A-Z]|@vite-ignore|^\s*\/\/\/|^\s*\/\/[#@]\s*source(?:Mapping)?URL|(?:istanbul|c8|v8)\s+ignore|@flow|@internal/;
// JS 파일에서 TypeScript(checkJs)가 타입으로 읽는 JSDoc 표현.
const JSDOC_TYPE = /@(?:type|typedef|template|satisfies|enum|callback|import|overload|this|extends|augments|implements)\b|@(?:param|returns?|property|prop|arg|argument|throws)\s*\{/;

/**
 * TS/JS 수정이 주석·공백만 바꿨음을 TypeScript 파서로 증명한다. HEAD와 지금 내용을 각각 파싱해 구문 진단이 없고, 주석을 지우고 다시 찍은
 * 프로그램이 같아야 한다. 바뀐 줄(추가·삭제)에 지시 주석이 있거나 JS 파일의 JSDoc 타입 표현이 있으면, 지시·JSDoc 타입을 담은 주석이 글자 그대로
 * 같지 않으면, BOM 유무가 바뀌었으면, 지원하지 않는 확장자이거나 파서를 쓸 수 없거나(parser null) 파싱이 실패하면 증명하지 않는다(코드로 남는다).
 * parser는 시험용 주입이며 기본은 loadTypeScript()다.
 */
export function commentOnlyEdit(path: string, before: string, after: string, lines: readonly ChangedLine[], parser: TsParser | null = loadTypeScript()): boolean {
  const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  const kind = TS_SCRIPT_KIND[extension];
  if (!kind || !parser || lines.length === 0) return false;
  if (before.startsWith("\uFEFF") !== after.startsWith("\uFEFF")) return false;
  const javascript = kind === "JS" || kind === "JSX";
  if (lines.some(({ text }) => DIRECTIVE_COMMENT.test(text) || (javascript && JSDOC_TYPE.test(text)))) return false;
  try {
    const printer = parser.createPrinter({ removeComments: true });
    // 여러 줄 블록 주석은 바뀐 줄에 지시·타입 표지가 없어도 그 블록이 지시 주석이거나 JS의 JSDoc 타입일 수 있다(예: `@type {{` 아래 가운데 줄).
    // 그런 주석은 앞뒤가 글자 그대로 같아야 한다. 주석은 파서가 만든 모든 토큰 앞 trivia에서 모은다(같은 줄의 주석은 trailing, 줄바꿈 뒤는 leading
    // 범위로 나온다). 문자열·템플릿 안의 `/*`는 주석이 아니다.
    const guardedComments = (file: object, text: string): string => {
      const found = new Map<number, string>();
      const visit = (node: TsNode): void => {
        for (const range of [...(parser.getTrailingCommentRanges(text, node.pos) ?? []), ...(parser.getLeadingCommentRanges(text, node.pos) ?? [])]) found.set(range.pos, text.slice(range.pos, range.end));
        for (const child of node.getChildren(file)) visit(child);
      };
      visit(file as TsNode);
      return [...found.entries()].sort(([a], [b]) => a - b).map(([, comment]) => comment)
        .filter((comment) => DIRECTIVE_COMMENT.test(comment) || (javascript && JSDOC_TYPE.test(comment))).join("\0");
    };
    const read = (text: string): { printed: string; guarded: string } | undefined => {
      const file = parser.createSourceFile(`x.${extension}`, text, parser.ScriptTarget.Latest, true, parser.ScriptKind[kind]) as { parseDiagnostics?: unknown[] };
      // 구문 진단을 확인할 수 없거나 하나라도 있으면 증명하지 않는다(오류 복구로 만든 트리는 원문과 다를 수 있다).
      if (!Array.isArray(file.parseDiagnostics) || file.parseDiagnostics.length > 0) return undefined;
      return { printed: printer.printFile(file), guarded: guardedComments(file, text) };
    };
    const old = read(before);
    const now = old && read(after);
    return old !== undefined && now !== undefined && old.printed === now.printed && old.guarded === now.guarded;
  } catch {
    return false;
  }
}

export type TriggerId = "process-termination" | "deletion" | "destructive-sql" | "deploy-release-migration" | "credentials-auth" | "encoding" | "device-io";

// marker는 바뀐 줄에서만 맞는다. 경로 이름만으로는 걸지 않는다(2026-10-28 사용자 결정: `agent/tools/deploy-verify/index.ts`의 설명 문자열 한 줄 수정이 경로의 deploy만으로 걸렸다).
interface Marker { id: TriggerId; line: RegExp }

// device-io 중 실제 연결을 여는 호출 모양. 브라우저 HTML에서는 이것만 센다(아래 BROWSER_MARKUP_FILE).
const DEVICE_IO_CALL_SOURCE = String.raw`\bnet\.(?:Socket|connect|createServer)\b|\bnew\s+(?:WebSocket|WebSocketServer|Socket)\s*\(|\bBun\.(?:listen|connect)\s*\(|\.createConnection\s*\(|\bsocket\.(?:write|send|connect|bind)\s*\(`;
// "token" 단독은 일부러 뺐다: 이 저장소에는 LLM 토큰이 어디에나 있다. 인증 token은 접두(access/refresh/id/auth/bearer)가 붙을 때만 본다.
export const MARKERS: readonly Marker[] = [
  { id: "process-termination", line: /\b(?:taskkill|Stop-Process|pkill|killall|killpg|SIGKILL|TerminateProcess)\b|\bkill\s+-\d|\bprocess\.kill\s*\(|\.kill\s*\(|\bos\.kill\s*\(|Process\.Kill\b/ },
  { id: "deletion", line: /\brm\s+-[a-zA-Z]*[rf]|\brm(?:Sync)?\s*\(|\bunlink(?:Sync)?\s*\(|\brmdir(?:Sync)?\s*\(|\bshutil\.rmtree\b|\bRemove-Item\b|\bos\.remove\s*\(|\b(?:File|Directory)\.Delete\b|\bgit\s+clean\b|\bgit\s+reset\s+--hard\b|\bgit\s+branch\s+-D\b|\bdel\s+\/[a-z]|\bKill\s+"/i },
  { id: "destructive-sql", line: /\bDROP\s+(?:TABLE|DATABASE|SCHEMA|INDEX|COLUMN|VIEW|CONSTRAINT)\b|\bTRUNCATE\s+TABLE\b|\bDELETE\s+FROM\b|\bALTER\s+TABLE\s+\S+\s+DROP\b/i },
  {
    id: "deploy-release-migration",
    line: /\b(?:wrangler\s+(?:deploy|publish)|npm\s+publish|gh\s+release|kubectl\s+(?:apply|delete)|terraform\s+apply|alembic\s+(?:upgrade|downgrade)|systemd-run|deploy-live|docker\s+push)\b/i,
  },
  {
    id: "credentials-auth",
    line: /\b(?:password|passwd|api[_-]?key|private[_-]?key|oauth|bearer|(?:access|refresh|id|auth|session)[_-]?token|auth\.json|agent\.db|\.netrc)\b/i,
  },
  { id: "encoding", line: /\bBOM\b|\\uFEFF|\bEF\s?BB\s?BF\b|\bcp\d{3,4}\b|\bcode\s?page\b|\bcodepage\b|\beuc-?kr\b|Encoding\.(?:Default|GetEncoding)|\biconv\b|\blatin1\b|\butf-?16\b|\bchcp\b|\bTextDecoder\s*\(\s*["'](?!utf-?8)/i },
  { id: "device-io", line: new RegExp(String.raw`\b(?:SerialPort|serialport|MSComm|Winsock|modbus|NI-?DAQ|dgram)\b|\bPLC\b|\bCOM\d{1,2}\b|\/dev\/tty|` + DEVICE_IO_CALL_SOURCE) },
];

const COMMENT_LINE = /^\s*(?:\/\/|#|\*|\/\*|<!--|--|;)/;
// VB 계열(VB.NET·VB6·VBScript)의 줄 전체 주석: `'`로 시작하거나 REM 문(2026-10-27 사용자 결정). marker 판정에서만 뺀다.
const VB_FILE = /\.(?:vb|bas|frm|cls|ctl|vbs)$/i;
const VB_COMMENT_LINE = /^\s*(?:'|rem(?:\s|$))/i;
// `Code()  ' note`: the note is not code. Quotes in the note leave the line whole, because this line may sit inside a multi-line string.
// A VB.NET XML literal may quote an attribute with `'` and embed code as `<%= … %>`: such an apostrophe is not a comment either.
const VB_TRAILING_COMMENT = /^((?:[^"']|"(?:[^"]|"")*")*)(?<!=\s*)'(?![^"]*(?:<%|%>))[^"]*$/;
// 브라우저 HTML(덱·보고서 페이지)의 JS는 PLC·COM 포트를 직접 열 수 없고, 닫는 태그의 `/` 때문에 문자열 제거가 줄 끝까지 코드로 남는다.
// 그래서 이 파일들의 device-io는 단어가 아니라 실제 연결을 여는 호출 모양만 센다(2026-10-27 사용자 지적). 서버 코드가 섞이는 .cshtml 등은 그대로다.
const BROWSER_MARKUP_FILE = /\.(?:html?|xhtml)$/i;
const DEVICE_IO_CALL = new RegExp(DEVICE_IO_CALL_SOURCE);
// credentials-auth도 화면 이름만으로는 인증 처리가 아니다(2026-11-30 사용자 지적: 목업 HTML의 `.password-note` 선택자, WinForms 디자이너의
// `"PassWord 입력"` 라벨이 걸렸다). 브라우저 HTML에서는 앞 속성들이 모두 제 모양으로 끝난 태그 안의 UI 속성 값(여러 줄 태그는 `>`로 끝나는 속성만의 줄),
// 그리고 `{`와 CSS 선언으로 이어지는 하이픈 붙은 CSS 선택자를, 디자이너 파일에서는 문자열 문구를 빼고 다시 맞춘다. 이벤트 속성 값 안의 스크립트,
// 스크립트의 속성 접근(`form.password`)과 `querySelector(".password-input")` 같은 호출은 그대로 센다.
const DESIGNER_FILE = /\.designer\.(?:vb|cs)$/i;
const HTML_ATTR = String.raw`[\w:-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>\x60]+))?`;
const UI_ATTR = String.raw`(?:class|id|for|name|type|autocomplete|placeholder|title|aria-[\w-]+)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>\x60]+)`;
const UI_ATTRIBUTE = new RegExp(String.raw`(?<=<[A-Za-z][\w-]*(?:\s+${HTML_ATTR})*\s+)${UI_ATTR}`, "gi");
const TAG_TAIL = new RegExp(String.raw`^\s*(?:${HTML_ATTR}\s+)*${HTML_ATTR}\s*\/?>`);
const TAG_TAIL_UI = new RegExp(String.raw`(?<![\w:-])${UI_ATTR}`, "gi");
const CSS_HYPHEN_NAME = /[.#]\w*(?:-\w+)+(?=(?:[^"'(){};?:=]|:{1,2}[\w-]+)*\{\s*(?:[\w-]+\s*:|\}|$))/g;

function credentialText(path: string, text: string, vb: boolean): string {
  if (DESIGNER_FILE.test(path)) return stripStringLiterals(text, vb);
  if (!BROWSER_MARKUP_FILE.test(path)) return text;
  const tail = TAG_TAIL.exec(text)?.[0] ?? "";
  return (tail.replace(TAG_TAIL_UI, "") + text.slice(tail.length)).replace(UI_ATTRIBUTE, "").replace(CSS_HYPHEN_NAME, "");
}

// 보간 문자열(Python f-string, C#·VB `$"`)의 `{…}` 안은 문자열이 아니라 실행식이다(공개 이슈 #53). 접두사는 따옴표 바로 앞에서 읽는다.
const PY_FSTRING_PREFIX = /(?<![\w$])(?:[fF][rR]?|[rR][fF])$/;
const CS_INTERPOLATED_PREFIX = /(?<![\w$@])(?:\$+@?|@\$+)$/;
const VB_INTERPOLATED_PREFIX = /(?<![\w$])\$$/;

/**
 * 보간 문자열 하나를 지운다: 글자 부분은 비우고 `{…}` 식은 닫는 `}`까지(중괄호 깊이를 세고 안의 "…"·'…'는 건너뛴다) 남긴다. `{{`는 글자 `{`다.
 * 줄 안에서 문자열이나 식이 안 닫히거나 식 안에 `/`(나눗셈·주석)가 있으면 경계를 믿을 수 없으므로 undefined를 돌려주고, 부르는 쪽이 줄 끝까지 코드로 둔다.
 * escape: backslash는 `\"`·`\\`만 두 글자로 건너뛰는 문법(Python·C# 일반; `\{`의 `{`는 여전히 보간을 연다), double은 `""`가 따옴표 하나인 문법(VB·C# 축자).
 */
function stripInterpolated(text: string, start: number, escape: "backslash" | "double"): { kept: string; next: number } | undefined {
  const quote = text[start]!;
  let kept = quote;
  let cursor = start + 1;
  while (cursor < text.length) {
    const char = text[cursor]!;
    if (escape === "backslash" && char === "\\") { cursor += text[cursor + 1] === "\\" || text[cursor + 1] === quote ? 2 : 1; continue; }
    if (char === quote) {
      if (escape === "double" && text[cursor + 1] === quote) { cursor += 2; continue; }
      return { kept: kept + quote, next: cursor + 1 };
    }
    if (char !== "{") { cursor += 1; continue; }
    if (text[cursor + 1] === "{") { cursor += 2; continue; }
    let depth = 1;
    let end = cursor + 1;
    while (end < text.length && depth > 0) {
      const inner = text[end]!;
      if (inner === "/") return undefined;
      if (inner === "\"" || inner === "'") {
        end += 1;
        while (end < text.length && text[end] !== inner) end += text[end] === "\\" ? 2 : 1;
        if (end >= text.length) return undefined;
      } else if (inner === "{") depth += 1;
      else if (inner === "}") depth -= 1;
      end += 1;
    }
    if (depth > 0) return undefined;
    kept += text.slice(cursor, end);
    cursor = end;
  }
  return undefined;
}

/** index의 따옴표가 보간 문자열의 시작이면 그 escape 문법을, 삼중 따옴표라 경계를 믿을 수 없으면 "triple"을, 아니면 undefined를 돌려준다. */
function interpolatedStart(text: string, index: number, quote: string, vb: boolean): "backslash" | "double" | "triple" | undefined {
  if (quote !== "\"" && (vb || quote !== "'")) return undefined;
  const before = text.slice(0, index);
  let escape: "backslash" | "double" | undefined;
  if (vb) escape = VB_INTERPOLATED_PREFIX.test(before) ? "double" : undefined;
  else if (PY_FSTRING_PREFIX.test(before)) escape = "backslash";
  else if (quote === "\"") {
    const cs = CS_INTERPOLATED_PREFIX.exec(before);
    if (cs) escape = cs[0].includes("@") ? "double" : "backslash";
  }
  if (!escape) return undefined;
  return !vb && text.startsWith(quote.repeat(3), index) ? "triple" : escape;
}

/**
 * 한 줄에서 문자열 리터럴의 내용을 지운다(따옴표는 남긴다). VB는 큰따옴표만 문자열이고 `""`가 따옴표 하나다. 그 밖의 언어는 `"`·`'`·`` ` ``를
 * 보고 역슬래시 이스케이프를 따르며, 템플릿은 글자 부분만 지우고 `${…}` 보간 식은 코드로 남긴다. 문자열 밖의 VB `'`, 그 밖 언어의 `/`(주석·정규식·
 * 나눗셈)부터는 줄 끝까지 그대로 둔다(틀려도 코드로 남는 쪽). 줄 안에서 닫히지 않은 따옴표(여러 줄 문자열의 일부)는 문자열로 보지 않는다.
 */
export function stripStringLiterals(text: string, vb: boolean): string {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    // VB 밖에서 문자열 밖의 `/`는 줄 끝 주석·블록 주석·정규식·나눗셈 중 무엇인지 한 줄만으로 가릴 수 없다: 그 뒤 따옴표를 믿으면 실제 코드를
    // 문자열로 지울 수 있으므로, 그 자리부터 줄 끝까지 코드로 둔다(줄 끝 주석도 지금처럼 코드 줄의 일부다).
    if (vb ? char === "'" : char === "/") return out + text.slice(index);
    if (!vb && char === "`") {
      let end = index + 1;
      let kept = "`";
      let closed = -1;
      while (end < text.length) {
        const next = text[end]!;
        if (next === "\\") { end += 2; continue; }
        if (next === "`") { closed = end; break; }
        if (next === "$" && text[end + 1] === "{") {
          // 보간 식은 닫는 `}`까지(중괄호 깊이를 세고, 안의 "…"·'…' 문자열은 건너뛴다) 코드로 남긴다. 줄 안에서 안 닫히면 줄 끝까지 코드다.
          // 식 안에 `/`(주석·정규식·나눗셈)나 중첩 템플릿이 있으면 따옴표·중괄호를 믿고 셀 수 없으므로 이 템플릿부터 줄 끝까지 코드로 둔다.
          let depth = 1;
          let cursor = end + 2;
          while (cursor < text.length && depth > 0) {
            const inner = text[cursor]!;
            if (inner === "/" || inner === "`") return out + text.slice(index);
            if (inner === "\"" || inner === "'") {
              cursor += 1;
              while (cursor < text.length && text[cursor] !== inner) cursor += text[cursor] === "\\" ? 2 : 1;
            } else if (inner === "{") depth += 1;
            else if (inner === "}") depth -= 1;
            cursor += 1;
          }
          kept += text.slice(end, cursor);
          end = cursor;
          continue;
        }
        end += 1;
      }
      if (closed < 0) { out += char; index += 1; continue; }
      out += `${kept}\``;
      index = closed + 1;
      continue;
    }
    const quote = vb ? char === "\"" : char === "\"" || char === "'";
    const interpolation = interpolatedStart(text, index, char, vb);
    if (interpolation) {
      const stripped = interpolation === "triple" ? undefined : stripInterpolated(text, index, interpolation);
      if (!stripped) return out + text.slice(index);
      out += stripped.kept;
      index = stripped.next;
      continue;
    }
    if (!quote) { out += char; index += 1; continue; }
    let end = index + 1;
    let closed = -1;
    while (end < text.length) {
      const next = text[end]!;
      if (vb && next === "\"" && text[end + 1] === "\"") { end += 2; continue; }
      if (!vb && next === "\\") { end += 2; continue; }
      if (next === char) { closed = end; break; }
      end += 1;
    }
    if (closed < 0) { out += char; index += 1; continue; }
    out += char + char;
    index = closed + 1;
  }
  return out;
}
export interface MarkerHit { trigger: TriggerId; line?: number; text: string; removed?: boolean }

/**
 * 변경 줄(추가·삭제 모두)에서 marker를 찾는다. 경로 이름은 보지 않는다. 주석만 있는 줄(VB 계열은 `'`·REM 줄도)과 VB 줄 끝 주석은 코드가 아니므로 보지 않는다.
 * device-io는 문자열 리터럴 내용을 지운 줄에서 다시 맞아야 센다: 화면 문구("PLC Communication")만으로는 장치 입출력이 아니다.
 */
export function detectMarkers(path: string, lines: readonly ChangedLine[]): MarkerHit[] {
  const hits: MarkerHit[] = [];
  const normalized = path.replaceAll("\\", "/");
  const vb = VB_FILE.test(normalized);
  for (const { line, text, removed, comment } of lines) {
    if (comment || COMMENT_LINE.test(text) || (vb && VB_COMMENT_LINE.test(text))) continue;
    const code = vb ? VB_TRAILING_COMMENT.exec(text)?.[1] ?? text : text;
    for (const marker of MARKERS) {
      if (!marker.line.test(code)) continue;
      if (marker.id === "device-io" && !(BROWSER_MARKUP_FILE.test(normalized) ? DEVICE_IO_CALL : marker.line).test(stripStringLiterals(code, vb))) continue;
      if (marker.id === "credentials-auth" && !marker.line.test(credentialText(normalized, code, vb))) continue;
      hits.push({ trigger: marker.id, line, removed, text: text.trim().slice(0, 100) });
    }
  }
  return hits;
}

// 블록 주석 안의 산문 줄은 줄 하나만 보면 코드와 구별되지 않는다(2026-10-29 SJF: `/* … */` 설명 안의 "PLC MAP"·"UTF-8 BOM"이 device-io·encoding으로 걸려 25분 검토).
// 그래서 파일 전체를 훑어 줄마다 주석 안인지 알아낸다. 코드를 가리는 쪽(fail-open)이 가장 나쁜 오류라서 틀릴 때는 늘 "코드"로 남게 한다:
// 여는 표시가 줄 맨 앞에 있을 때만 주석으로 믿고, 줄을 넘는 문자열(템플릿·SQL 따옴표·here-string·삼중 따옴표) 안의 표시는 주석이 아니며,
// 닫는 표시 뒤에 코드가 있는 줄·정규식 같이 읽을 수 없는 모양은 코드로 둔다. 열린 채 끝나는 문자열은 파일 끝까지 문자열이라 주석 판정을 멈춘다.

const C_BLOCK_FILE = /\.(?:sql|c|h|cc|cpp|cxx|hpp|hxx|cs|java|[cm]?[jt]sx?|css|scss|less|go|rs|php|swift|kts?|scala|dart|groovy|gradle)$/i;
const MARKUP_BLOCK_FILE = /\.(?:html?|xhtml|xml|xaml|svg|cshtml|razor|csproj|vbproj|props|targets|config)$/i;
const POWERSHELL_FILE = /\.(?:ps1|psm1|psd1)$/i;
const PYTHON_FILE = /\.pyi?$/i;
const PY_TRIPLE_OPEN = /^\s*[rRuUbB]{0,2}("""|''')/;
const PY_DEF_LINE = /^\s*(?:async\s+)?(?:def|class)\b/;

/** 줄 훑기 설정: 블록 주석 표시, 줄 주석 표시, 줄을 넘을 수 있는 따옴표, 삼중 따옴표 여부, 이스케이프 방식. */
interface ScanConfig {
  open: string;
  close: string;
  lineComment: readonly string[];
  multi: string;
  triples: readonly string[];
  escape: "backslash" | "backtick" | "none";
  doubled: boolean;
  verbatimAt: boolean;
  hereString: boolean;
}
type BlockEngine = { kind: "scan"; config: ScanConfig } | { kind: "markup" } | { kind: "python" };

export function blockEngineOf(path: string): BlockEngine | undefined {
  const normalized = path.replaceAll("\\", "/");
  if (POWERSHELL_FILE.test(normalized)) return { kind: "scan", config: { open: "<#", close: "#>", lineComment: ["#"], multi: "'\"", triples: [], escape: "backtick", doubled: true, verbatimAt: false, hereString: true } };
  if (MARKUP_BLOCK_FILE.test(normalized)) return { kind: "markup" };
  if (PYTHON_FILE.test(normalized)) return { kind: "python" };
  if (!C_BLOCK_FILE.test(normalized)) return undefined;
  const extension = normalized.slice(normalized.lastIndexOf(".") + 1).toLowerCase();
  const base = { open: "/*", close: "*/", lineComment: ["//"], multi: "`", triples: ["\"\"\""], escape: "backslash" as const, doubled: false, verbatimAt: extension === "cs", hereString: false };
  if (extension === "sql") return { kind: "scan", config: { ...base, lineComment: ["--"], multi: "'\"", triples: [], escape: "none", doubled: true } };
  if (extension === "rs") return { kind: "scan", config: { ...base, multi: "`\"" } };
  if (extension === "php") return { kind: "scan", config: { ...base, lineComment: ["//", "#"], multi: "`'\"" } };
  if (extension === "groovy" || extension === "gradle" || extension === "dart") return { kind: "scan", config: { ...base, triples: ["\"\"\"", "'''"] } };
  return { kind: "scan", config: base };
}

// C 계열 언어와 PowerShell: 문자열·줄 주석을 따라가며 줄마다 "전부 블록 주석 안(맨 앞에서 연 것)"인지 본다.
function scanBlockCommentLines(lines: readonly string[], config: ScanConfig): Set<number> {
  const out = new Set<number>();
  let block: { maskable: boolean } | undefined;
  let string: { quote: string; multi: boolean; verbatim: boolean } | undefined;
  let here: string | undefined;
  for (const [index, text] of lines.entries()) {
    if (here) {
      if (text.startsWith(here)) here = undefined;
      continue;
    }
    let code = false;
    let comment = false;
    let i = 0;
    while (i < text.length) {
      if (block) {
        const at = text.indexOf(config.close, i);
        const end = at < 0 ? text.length : at + config.close.length;
        if (block.maskable) comment = true;
        else if (text.slice(i, end).trim() !== "") code = true;
        i = end;
        if (at >= 0) block = undefined;
        continue;
      }
      if (string) {
        code = true;
        const closer = string.quote;
        let j = i;
        let closed = false;
        while (j < text.length) {
          if (!string.verbatim && config.escape === "backslash" && text[j] === "\\") { j += 2; continue; }
          if (!string.verbatim && config.escape === "backtick" && text[j] === "`") { j += 2; continue; }
          if (text.startsWith(closer, j)) {
            if ((config.doubled || string.verbatim) && closer.length === 1 && text[j + 1] === closer) { j += 2; continue; }
            j += closer.length;
            closed = true;
            break;
          }
          j += 1;
        }
        i = Math.min(j, text.length);
        if (closed) string = undefined;
        continue;
      }
      const ch = text[i]!;
      if (/\s/.test(ch)) { i += 1; continue; }
      if (text.startsWith(config.open, i)) {
        block = { maskable: !code };
        if (!code) comment = true;
        i += config.open.length;
        continue;
      }
      if (config.lineComment.some((token) => text.startsWith(token, i))) { comment = true; break; }
      if (ch === "\"" || ch === "'" || ch === "`") {
        code = true;
        if (config.hereString && text[i - 1] === "@" && text.slice(i + 1).trim() === "") { here = `${ch}@`; break; }
        const triple = config.triples.find((delimiter) => text.startsWith(delimiter, i));
        const verbatim = config.verbatimAt && ch === "\"" && (text[i - 1] === "@" || (text[i - 1] === "$" && text[i - 2] === "@") || text.slice(Math.max(0, i - 2), i) === "$@");
        string = { quote: triple ?? ch, multi: triple !== undefined || verbatim || config.multi.includes(ch), verbatim };
        i += string.quote.length;
        continue;
      }
      code = true;
      i += 1;
    }
    // 줄을 넘을 수 없는 따옴표는 줄 끝(역슬래시 이어짐 제외)에서 닫힌 것으로 본다.
    if (string && !string.multi && !(config.escape === "backslash" && text.endsWith("\\"))) string = undefined;
    if (!code && comment) out.add(index + 1);
  }
  return out;
}

/** HTML·XML류: 줄 맨 앞의 `<!--`부터 `-->`까지. 문자열 상태는 따지지 않는다(마크업 본문에는 문자열 구분이 없다). */
function markupBlockCommentLines(lines: readonly string[]): Set<number> {
  const out = new Set<number>();
  let open = false;
  for (const [index, text] of lines.entries()) {
    const from = open ? 0 : (text.trimStart().startsWith("<!--") ? text.indexOf("<!--") + 4 : -1);
    if (from < 0) continue;
    const at = text.indexOf("-->", from);
    open = at < 0;
    if (at < 0 || text.slice(at + 3).trim() === "") out.add(index + 1);
  }
  return out;
}

/** from부터 처음 나오는 delimiter의 위치. 역슬래시로 이스케이프한 곳은 건너뛴다(없으면 -1). */
function indexOfUnescaped(text: string, delimiter: string, from: number): number {
  for (let i = from; i < text.length; i += 1) {
    if (text[i] === "\\") { i += 1; continue; }
    if (text.startsWith(delimiter, i)) return i;
  }
  return -1;
}

/**
 * Python: `def`·`class` 머리(여러 줄 머리 포함) 바로 아래 또는 파일 맨 앞의 삼중 따옴표 문자열만 주석(docstring)이다. 그 밖의 삼중 따옴표 문자열은
 * 코드(`execute("""DELETE …""")`의 SQL 본문, 딕셔너리 값)이며, 그 안의 줄은 머리나 docstring으로 읽지 않는다.
 */
function pythonDocstringLines(lines: readonly string[]): Set<number> {
  const out = new Set<number>();
  let string: { delimiter: string; docstring: boolean } | undefined;
  let suite = true;
  let header = false;
  let depth = 0;
  let last = "";
  for (const [index, text] of lines.entries()) {
    const number = index + 1;
    if (string) {
      const at = indexOfUnescaped(text, string.delimiter, 0);
      if (at < 0) { if (string.docstring) out.add(number); continue; }
      if (string.docstring && text.slice(at + 3).trim() === "") out.add(number);
      string = undefined;
      continue;
    }
    const trimmed = text.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (suite && !header) {
      const open = PY_TRIPLE_OPEN.exec(text);
      if (open) {
        const at = indexOfUnescaped(text, open[1]!, open[0].length);
        if (at < 0) { string = { delimiter: open[1]!, docstring: true }; out.add(number); }
        else if (text.slice(at + 3).trim() === "") out.add(number);
        suite = false;
        continue;
      }
    }
    if (!header && PY_DEF_LINE.test(text)) { header = true; depth = 0; }
    if (!header) suite = false;
    last = "";
    for (let i = 0; i < text.length;) {
      const ch = text[i]!;
      if (ch === "#") break;
      if (ch === "\"" || ch === "'") {
        const triple = ch.repeat(3);
        if (text.startsWith(triple, i)) {
          const at = indexOfUnescaped(text, triple, i + 3);
          if (at < 0) { string = { delimiter: triple, docstring: false }; last = ch; break; }
          i = at + 3;
        } else {
          let j = i + 1;
          while (j < text.length && text[j] !== ch) j += text[j] === "\\" ? 2 : 1;
          i = j + 1;
        }
        last = ch;
        continue;
      }
      if (!/\s/.test(ch)) {
        if ("([{".includes(ch)) depth += 1;
        else if (")]}".includes(ch)) depth -= 1;
        last = ch;
      }
      i += 1;
    }
    if (header && !string && depth <= 0) {
      header = false;
      suite = last === ":";
    }
  }
  return out;
}

/**
 * 내용에서 블록 주석 안에 통째로 든 줄 번호(1부터, `\n` 기준)를 모은다. 여는 줄과 닫는 줄도 그 뒤·앞에 코드가 없으면 든 줄이다.
 * 지원하지 않는 확장자는 빈 집합이다.
 */
export function blockCommentLines(path: string, content: string): Set<number> {
  const engine = blockEngineOf(path);
  if (!engine) return new Set();
  const lines = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
  if (engine.kind === "scan") return scanBlockCommentLines(lines, engine.config);
  return engine.kind === "markup" ? markupBlockCommentLines(lines) : pythonDocstringLines(lines);
}

/**
 * 바뀐 줄 중 블록 주석 안의 줄에 comment 표시를 붙인다. 추가·그대로인 줄은 after(새 내용), 삭제된 줄은 before(이전 내용)의 주석 상태를 따른다.
 * before를 모르면(null) 삭제된 줄은 줄 하나만 보고 판정한다(지금까지의 동작).
 */
export function markBlockComments(path: string, lines: ChangedLine[], after: string | null, before: string | null): ChangedLine[] {
  if (lines.length === 0 || !blockEngineOf(path)) return lines;
  const inAfter = after === null ? undefined : blockCommentLines(path, after);
  const inBefore = before === null ? undefined : blockCommentLines(path, before);
  if (!inAfter?.size && !inBefore?.size) return lines;
  return lines.map((item) => ((item.removed ? inBefore : inAfter)?.has(item.line) ? { ...item, comment: true as const } : item));
}

/**
 * markBlockComments에 이전 내용을 git에서 필요할 때만 가져다 준다: 삭제된 줄 중 marker 모양이 있을 때만 beforeRef(blob 또는 rev:path)를 읽는다.
 * 읽지 못하면 삭제된 줄은 지금까지처럼 줄 하나로 판정한다.
 */
export async function markComments(exec: Exec, git: string, root: string, path: string, lines: ChangedLine[], after: string | null, beforeRef: string | undefined): Promise<ChangedLine[]> {
  if (lines.length === 0 || !blockEngineOf(path)) return lines;
  let before: string | null = null;
  if (beforeRef && lines.some((item) => item.removed && MARKERS.some((marker) => marker.line.test(item.text)))) {
    const shown = await exec(git, ["cat-file", "blob", beforeRef], { cwd: root });
    if (shown.code === 0) before = shown.stdout;
  }
  return markBlockComments(path, lines, after, before);
}

// A lead requires review of its path; it is not a defect verdict.

export type HidingLeadKind = "test-file-deleted" | "tests-removed" | "assertions-removed" | "skip-added" | "suppression-added" | "empty-catch-added" | "threshold-lowered" | "stub-added";
export interface HidingLead { kind: HidingLeadKind; path: string; line?: number; text: string }

const TEST_CASE_CALL = /\b(?:test|it|describe)(?:\.\w+)*\s*\(/g;
const PY_TEST_DEF = /^\s*(?:async\s+)?def\s+test_\w*/;
const EXPECT_CALL = /\bexpect\s*\(/g;
const SKIP_ADDED = /\b(?:test|it|describe)(?:\.\w+)*\.(?:skip|todo|skipIf)\b|\.skipIf\s*\(|@(?:pytest\.mark|unittest)\.skip|\bx(?:it|describe)\s*\(/;
const SUPPRESSION_ADDED = /@ts-ignore|@ts-expect-error|eslint-disable|#\s*noqa|#\s*type:\s*ignore|\/\/\s*nolint|\b(?:istanbul|c8|v8)\s+ignore\b|\bStryker\s+disable\b|\bnosemgrep\b|\bgitleaks:allow\b|\bbiome-ignore\b|\bpylint:\s*disable\b|@SuppressWarnings\b|#\s*!?\s*\[\s*allow\s*\(/;
const EMPTY_CATCH = /\bcatch\s*(?:\(\s*[\w$]*\s*(?::\s*\w+)?\s*\))?\s*\{\s*\}/;
// 여는 괄호 줄과 닫는 괄호 줄이 따로 더해진 빈 catch.
const OPEN_CATCH = /\bcatch\s*(?:\(\s*[\w$]*\s*(?::\s*\w+)?\s*\))?\s*\{\s*$/;
// Consume quoted strings and comments before looking for executable inline stubs.
const STUB_TOKEN = /\/\/.*|\/\*.*?(?:\*\/|$)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|(\bthrow\s+new\s+Error\s*\(\s*(["'`])not implemented\2\s*\)|\braise\s+NotImplementedError\b|\b(?:todo|unimplemented)!\s*\()/gi;
const HASH_STUB_TOKEN = new RegExp(`${STUB_TOKEN.source}|#.*`, "gi");
const RUST_STUB_TOKEN = new RegExp(`'[A-Za-z_]\\w*\\b(?!')|${STUB_TOKEN.source}`, "gi");
const JS_STUB_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|html?|xhtml)$/i;

function hasStub(text: string, path: string): boolean {
  const tokens = /\.rs$/i.test(path) ? RUST_STUB_TOKEN : JS_STUB_FILE.test(path) ? STUB_TOKEN : HASH_STUB_TOKEN;
  for (const match of text.matchAll(tokens)) if (match[1]) return true;
  return false;
}

export type LeadSource = Pick<ChangedFile, "path" | "status" | "changedLines"> & { diff?: string };

/**
 * Compare only unique property replacements within one diff hunk and structural scope.
 * Missing enclosing context is a reason to skip coverage metrics or lint severities.
 */
function thresholdLeads(path: string, diff: string, changedLines: readonly ChangedLine[]): HidingLead[] {
  const leads: HidingLead[] = [];
  const lintConfig = /(?:^|\/)(?:\.eslintrc(?:\.[^/]+)?|eslint\.config\.[^/]+)$/i.test(path);
  const comments = { before: new Set<number>(), after: new Set<number>() };
  for (const item of changedLines) if (item.comment) comments[item.removed ? "before" : "after"].add(item.line);
  const scopes = { before: [] as { indent: number; key: string }[], after: [] as { indent: number; key: string }[] };
  type Value = { key: string; value: number; direction: "min" | "max" | "severity"; line: number; text: string };
  const pairs = new Map<string, { before: Value[]; after: Value[] }>();
  const flush = () => {
    for (const { before, after } of pairs.values()) {
      if (before.length !== 1 || after.length !== 1) continue;
      const old = before[0]!, added = after[0]!;
      if (old.direction !== added.direction) continue;
      if (added.direction === "max" ? added.value > old.value : added.value < old.value) {
        leads.push({ kind: "threshold-lowered", path, line: added.line, text: `${added.key}: ${old.value} -> ${added.value} (${added.direction}); ${added.text.trim()}` });
      }
    }
    pairs.clear();
    scopes.before.length = scopes.after.length = 0;
  };
  let oldLine = 0, newLine = 0, inHunk = false;
  for (const raw of diff.split("\n")) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (header) { flush(); oldLine = Number(header[1]); newLine = Number(header[2]); inHunk = true; continue; }
    if (!inHunk || !/^[ +\-]/.test(raw)) continue;
    const removed = raw.startsWith("-"), added = raw.startsWith("+");
    const text = raw.slice(1).replace(/\r$/, "");
    const line = removed ? oldLine : newLine;
    for (const side of removed ? ["before"] as const : added ? ["after"] as const : ["before", "after"] as const) {
      const scope = scopes[side];
      if (!text.trim() || COMMENT_LINE.test(text)) continue;
      const indent = text.length - text.trimStart().length;
      while (scope.length && scope.at(-1)!.indent >= indent) scope.pop();
      const context = scope.map((item) => item.key);
      const open = /^\s*["']?([\w@./-]+)["']?\s*:\s*(?:[{\[]|\[[^\]\n]*\{)?\s*$/.exec(text);
      if (open) { scope.push({ indent, key: open[1]! }); continue; }
      if (!removed && !added) continue;
      if (comments[side].has(line)) continue;
      const property = /^\s*(?:(?:export\s+)?(?:const|let|var)\s+)?["']?([\w@./-]+)["']?\s*[:=]\s*(\[?\s*)(?:(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)|["'](error|warn|off)["'])(.*)$/i.exec(text);
      if (!property) continue;
      const [, key, array, numeric, severity, tail] = property;
      const rule = lintConfig && context.at(-1) === "rules";
      if (array!.trim() && !rule) continue;
      if (!(array!.trim() ? /^\s*(?:,.*)?\]\s*[,;]?\s*$/ : /^\s*[,;]?\s*(?:(?:\/\/|#).*)?$/).test(tail!)) continue;
      let direction: Value["direction"] | undefined;
      const value = numeric === undefined ? ({ error: 2, warn: 1, off: 0 } as const)[severity!.toLowerCase() as "error" | "warn" | "off"] : Number(numeric);
      if (rule && value >= 0 && value <= 2 && Number.isInteger(value)) direction = "severity";
      else if (!severity && !array!.trim()) {
        if (key === "fail_under" || /^min(?:imum)?(?:$|[_-]|[A-Z])/.test(key!) || (/^(?:lines|branches|functions|statements)$/.test(key!) && context.some((part) => /^(?:coverage|coverageThreshold|thresholds)$/i.test(part)))) direction = "min";
        else if (/^max(?:imum)?(?:$|[_-]|[A-Z])/.test(key!) || /^(?:size|time|bundle|duration|latency)Budget$/i.test(key!) || (key === "budget" && context.some((part) => /^(?:size|time|bundle|duration|latency)$/i.test(part)))) direction = "max";
      }
      if (!direction || !Number.isFinite(value) || value < 0) continue;
      const id = JSON.stringify([...context, key]);
      const pair = pairs.get(id) ?? { before: [], after: [] };
      pair[side].push({ key: key!, value, direction, line, text });
      pairs.set(id, pair);
    }
    if (!added) oldLine += 1;
    if (!removed) newLine += 1;
  }
  flush();
  return leads;
}

export function isTestFile(path: string): boolean {
  const normalized = path.replaceAll("\\", "/");
  return TEST_FILE.test(normalized) || normalized.split("/").slice(0, -1).some((segment) => Object.hasOwn(TEST_DIR, segment));
}

const stemOf = (path: string): string => {
  const base = path.replaceAll("\\", "/").split("/").at(-1) ?? path;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
};

function countMatches(text: string, pattern: RegExp): number {
  return (text.match(pattern) ?? []).length;
}

/**
 * Collect advisory leads for deleted/weakened tests, skips, suppressions, empty catches and source stubs.
 * Threshold leads require a unique same-key replacement in the same diff hunk and scope with a known weakening direction.
 * The gate evaluates these leads per file, independently of code size.
 */
export function detectHidingLeads(changes: readonly LeadSource[]): HidingLead[] {
  const leads: HidingLead[] = [];
  const deletedStems = new Set(changes.filter((change) => change.status === "deleted" && !isTestFile(change.path)).map((change) => stemOf(change.path)));
  for (const change of changes) {
    const path = change.path.replaceAll("\\", "/");
    if (DOC_FILE.test(path) || GENERATED_FILE.test(path)) continue;
    const test = isTestFile(path);
    if (change.status === "deleted") {
      // 테스트 파일을 지운 것만 단서다. 그 테스트가 가리키던 원본(같은 이름)도 같이 지웠으면 기능을 접은 것이므로 단서가 아니다.
      const sourceStem = stemOf(path).replace(/[.\-_](?:test|spec)$/i, "");
      if (test && !deletedStems.has(sourceStem)) leads.push({ kind: "test-file-deleted", path, text: "test file deleted and its same-name source file is not deleted in this change" });
      continue;
    }
    if (change.diff) leads.push(...thresholdLeads(path, change.diff, change.changedLines));
    let casesBefore = 0, casesAfter = 0, expectsBefore = 0, expectsAfter = 0;
    for (const [index, { line, text, removed, comment: blockComment }] of change.changedLines.entries()) {
      const hashCode = (/\.rs$/i.test(path) && /^\s*#\s*!?\s*\[/.test(text)) || (JS_STUB_FILE.test(path) && /^\s*#[$A-Z_a-z]/.test(text));
      const comment = blockComment || (COMMENT_LINE.test(text) && !hashCode);
      if (test && !comment) {
        const cases = countMatches(text, TEST_CASE_CALL) + (PY_TEST_DEF.test(text) ? 1 : 0);
        const expects = countMatches(text, EXPECT_CALL);
        if (removed) { casesBefore += cases; expectsBefore += expects; } else { casesAfter += cases; expectsAfter += expects; }
      }
      if (removed) continue;
      const shown = text.trim();
      if (SUPPRESSION_ADDED.test(text)) leads.push({ kind: "suppression-added", path, line, text: shown });
      if (comment) continue;
      if (!test && hasStub(text, path)) leads.push({ kind: "stub-added", path, line, text: shown });
      if (SKIP_ADDED.test(text)) leads.push({ kind: "skip-added", path, line, text: shown });
      const next = change.changedLines[index + 1];
      if (EMPTY_CATCH.test(text) || (OPEN_CATCH.test(text) && next && !next.removed && next.line === line + 1 && next.text.trim() === "}")) leads.push({ kind: "empty-catch-added", path, line, text: shown });
    }
    if (casesBefore > casesAfter) leads.push({ kind: "tests-removed", path, text: `${casesBefore - casesAfter} more test/it/describe call(s) removed than added` });
    if (expectsBefore > expectsAfter) leads.push({ kind: "assertions-removed", path, text: `${expectsBefore - expectsAfter} more expect( call(s) removed than added` });
  }
  return leads;
}

/** 통합 diff에서 바뀐 줄과 줄 번호를 읽는다(추가는 새 파일 기준, 삭제는 이전 파일 기준). */
export function parseChangedLines(diff: string): ChangedLine[] {
  const out: ChangedLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  for (const raw of diff.split("\n")) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (header) { oldLine = Number(header[1]); newLine = Number(header[2]); inHunk = true; continue; }
    if (!inHunk || raw.startsWith("\\")) continue;
    const text = raw.slice(1).replace(/\r$/, "");
    if (raw.startsWith("+")) { out.push({ line: newLine, text }); newLine += 1; }
    else if (raw.startsWith("-")) { out.push({ line: oldLine, text, removed: true }); oldLine += 1; }
    else if (raw.startsWith(" ")) { oldLine += 1; newLine += 1; }
  }
  return out;
}
