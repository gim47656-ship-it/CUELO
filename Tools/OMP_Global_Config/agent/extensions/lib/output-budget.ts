import { FAILURE_SIGNAL, HASHLINE_HEADER, hasSensitiveAssignment, sensitiveSpans } from "./compact-tool-output";

// 2026-12-25: 병렬 호출은 결과마다 상한(50KB) 아래라도 한꺼번에 돌아오면 컨텍스트를 크게 쓴다. 최근 7일의 2만 자 이상 묶음
// 978개에서 글자의 약 60%가 `bash`로 쏟아 낸 파일 본문이었다. 한 응답이 부른 도구 결과의 합이 TURN_BUDGET을 넘으면 그 뒤의
// `bash` 파일 본문·검색 출력만 줄이고 원문은 세션 spill에 둔다. `read`는 범위를 고른 읽기이자 편집의 근거라 줄이지 않는다.
export const TURN_BUDGET = 20_000;
/** 이보다 짧은 결과는 줄여도 다시 읽는 왕복이 더 비싸다. */
export const MIN_SHORTEN = 512;
/** 큰 결과는 예산이 다 차도 앞 2천 자를 남긴다. 작은 조각은 앞 1/4만 남겨 안내를 포함해 절반 이상 줄인다. */
const MIN_HEAD = 2_000;
const MAX_OUTLINE = 2_000;
const NOT_STORED = "[line kept in the tool result, not stored here]";

const READERS = new Set(["cat", "bat", "batcat", "nl", "tac", "head", "tail", "sed", "awk", "rg", "grep", "egrep", "fgrep", "find", "fd", "ls", "tree",
  "wc", "sort", "uniq", "cut", "tr", "column", "jq", "echo", "printf", "diff", "stat", "file", "basename", "dirname", "cd", "set", "true", "false", ":", "xargs",
  "for", "while", "done", "fi", "read", "hostname", "pwd", "date"]);
const GIT_READERS = new Set(["show", "diff", "log", "status", "grep", "ls-files", "ls-tree", "blame", "branch", "worktree", "rev-parse", "cat-file", "rev-list"]);
/** 지침과 복구 읽기. 줄이면 따라야 할 규칙이나 이미 줄인 원문을 다시 잃는다. */
const NEVER = /\b(?:skill|rule|local|agent|history|session|memory|help|proc|issue|pr):\/\/|\b(?:SKILL|AGENTS|RULES|CLAUDE)\.md\b|(?:^|[\s/'"])(?:rules|skills|sop)\/(?![^\s'"{;]*\.(?:[cm]?[jt]sx?|css|py|json)(?![\w.]))|review[^\s/]*\.jsonl?\b/;
/** `git log`의 log는 기록 파일 이름이 아니다. */
const GIT_LOG = /\bgit(?:\s+-[Cc]\s+\S+|\s+--?[\w-]+)*\s+log\b/g;
const LOG_SOURCE = /\.(?:log|out|err|txt|xml|tap)\b|\/tmp\/|\b(?:reports?|results?|logs?)\b/i;
/**
 * 테스트나 컴파일러가 남긴 실패 줄. 파일 이름이 무엇이든 이런 줄이 있으면 기록을 읽는 것이므로 통째로 둔다.
 * 들여 쓴 `error: string;`처럼 구분자로 끝나는 줄은 소스의 속성인지 실패 문구인지 가릴 수 없어 INDENTED_ERROR로 따로 다룬다.
 */
const RUN_OUTPUT = /^[^\S\n]*(?:\(fail\)|FAIL(?:ED|URES?)?\b|[✗✕✖] |not ok \d|--- FAIL|E {3}\S|error TS\d+|Traceback \(|thread '.*panicked|npm ERR!|[1-9]\d* (?:fail(?:ed|ures?|ing)?|errors?)\b)|: error(?: [A-Z]+\d+)?: |^(?:error(?:\[\w+\])?|\w*(?:Error|Exception)): |^[ \t]+(?:error(?:\[\w+\])?|\w*(?:Error|Exception)): (?!.*[,;{([][ \t]*(?:\/[/*].*)?$)/m;
/** 들여 쓴 오류 꼴의 줄. 코드 파일을 읽은 명령에서만 줄이기를 허용하고, 그때도 이 줄은 결과에 남긴다. */
const INDENTED_ERROR = /^[ \t]+(?:error(?:\[\w+\])?|\w*(?:Error|Exception)): /m;
const CODE_FILE = /\.(?:[cm]?[jt]sx?|css|py|rs|go|java|kt|swift|cs|cpp|[ch])\b/;
/** 성공한 명령 안에서 일부만 실패했을 때 나오는 줄 */
const ERROR_LINE = /^(?:fatal|error|warning): |^(?:[\w./-]+: ){1,3}.*(?:No such file or directory|Permission denied|Is a directory|cannot |[Ii]nvalid |[Uu]nknown |not found)/;
const OUTLINE = /^\s{0,2}(?:export\b|import type\b|(?:async )?function\b|class\b|interface\b|type \w+|(?:const|let) \w+ = (?:async )?(?:\(|new\b|function\b)|(?:async )?def\b|(?:pub )?(?:fn|struct|impl|enum)\b|#{1,4} |(?:test|describe|it)\(|={3,}|-{3} |diff --git |commit [0-9a-f]{7})/;
const EXIT_NOTICE = /^Command exited with code 0\n*$/;
const ELISION = /^\[…\d+ln elided…\]$/;

// 작은 출력까지 범위를 넓히는 것은 단순 조회만. 실행 가능한 필터, 실패나 기밀로 보이는 조각은 통째로 둔다.
const SIMPLE_READ = /^\s*(?:cat|head|tail|nl|grep|rg)\s+[^|;&<>`$\n]+$/;
const PRINT_RANGE = /^\s*sed\s+-n\s+['"]?\d+(?:,(?:\+?\d+|\$))?p['"]?\s+(?:--\s+)?['"]?(?!-)[^'"\s|;&<>`$]+['"]?\s*$/;
const DIAGNOSTIC = /\b(?:fail(?:ed|ure|ing)?|errors?|fatal|warnings?|panic|exception|denied|not found|no such file)\b/i;
// Accept only simple lookups. A quoted search expression may itself contain pipes, not shell stages.
const ASIDE = /^\s*(?:cd|echo|printf|ls|wc)(?:\s+[^|;&<>`$\n]*)?$/;
const STDERR = /\s2>(?:\/dev\/null|&1)(?=\s|;|&&|\||$)/g;
const READ_TAIL = /(?<!\|)\|\s*(?:cat|(?:head|tail)(?:\s+-(?:n\s*)?\d+)?)\s*$/;

function simpleReads(command: string): boolean {
  let reads = false;
  const plain = command.replace(/'[^';\n]*'/g, quoted => quoted.replaceAll("|", "_"));
  for (const part of plain.replace(STDERR, "").split(/&&|;|\n/)) {
    if (!part.trim()) continue;
    const stage = part.replace(READ_TAIL, "");
    if (SIMPLE_READ.test(stage) || PRINT_RANGE.test(stage)) reads = true;
    else if (!ASIDE.test(stage)) return false;
  }
  return reads;
}

/** 셸이 출력 뒤에 붙인 안내(걸린 시간, 다음 호출의 cwd, 종료 코드)가 시작하는 자리. */
function noticeStart(text: string): number {
  let at = text.trimEnd().lastIndexOf("\n") + 1;
  if (!EXIT_NOTICE.test(text.slice(at))) return text.length;
  for (;;) {
    while (at > 0 && text[at - 1] === "\n") at--;
    const line = text.lastIndexOf("\n", at - 1);
    if (line < 0 || text[line + 1] !== "[" || text[at - 1] !== "]") return at;
    at = line;
  }
}

/** 파일 본문이나 검색 결과만 내는 명령인지. 빌드·테스트가 하나라도 섞이거나 확신할 수 없으면 false. */
export function readsSourceOnly(command: string): boolean {
  if (NEVER.test(command) || command.includes("<<")) return false;
  let bare = command.replace(/'[^']*'/g, "Q");
  // 읽기만 하는 `$(rg -l …)`는 인자로 본다. 명령 자리에 오면 아래에서 모르는 명령 Q로 걸린다.
  for (let before = ""; before !== bare;) {
    before = bare;
    bare = bare.replace(/\$\(([^()`]*)\)/g, (whole, inner: string) => readsSourceOnly(inner) ? "Q" : whole);
  }
  if (/[`]|\$\(|<\(|>\(/.test(bare)) return false;
  const plain = bare.replace(/"(?:\\.|[^"\\])*"/g, "Q").replace(/\\\n/g, " ").replace(/\d?>&\d|&>\s*\S+|\d?>>?\s*\S+/g, " ");
  if (/["']/.test(plain) || /(?<!&)&(?!&)/.test(plain)) return false;
  let reads = false;
  for (const stage of plain.split(/&&|\|\||[;|\n]/)) {
    const words = stage.trim().split(/\s+/).filter((word) => word && !/^[A-Za-z_]\w*=/.test(word));
    while (words[0] === "do" || words[0] === "then" || words[0] === "else") words.shift();
    if (!words.length || words[0]!.startsWith("#")) continue;
    if (words[0] === "command" && words.length > 1) words.shift();
    const name = words[0]!.slice(words[0]!.lastIndexOf("/") + 1).replace(/^\\/, "");
    if (name === "git") {
      const at = words.findIndex((word, i) => i > 0 && !word.startsWith("-") && words[i - 1] !== "-C" && words[i - 1] !== "-c");
      if (!GIT_READERS.has(words[at] ?? "")) return false;
    } else if (!READERS.has(name)) return false;
    else if (name === "xargs" && !words.slice(1).some((word) => READERS.has(word))) return false;
    if (name === "find" && words.some((word) => /^-(?:exec|execdir|ok|okdir|delete)$/.test(word))) return false;
    reads = true;
  }
  return reads;
}

/** 코어가 이미 원문을 저장한 결과. `text`는 안내를 뗀 본문이고, 가운데가 빠졌으면 뒤쪽 줄 번호를 `tail`로 맞춘다. */
export type CoreSpill = { text: string; url: string; columnNotice: string; middle?: { head: number; tail: number; total: number } };

export type Shortened = { render(url: string): string; stored: string };

/**
 * 앞부분 `room`자, 버린 구간의 오류 줄·자격 증명처럼 보이는 줄, 선언 개요를 남기는 축약안. 줄이지 않을 것이면 undefined.
 * 자격 증명처럼 보이는 줄은 저장본에서 빼고 결과에 그대로 두므로, 저장본과 결과를 합치면 원문이 된다.
 * `spill`이 있으면 코어의 저장본이 원문이라 새로 저장하지 않고, 줄 번호도 그 저장본의 것을 쓴다.
 */
export function shortenSource(text: string, command: string, room: number, spill?: CoreSpill): Shortened | undefined {
  if (text.length < MIN_SHORTEN || HASHLINE_HEADER.test(text) || !readsSourceOnly(command)) return;
  const small = text.length < MIN_HEAD * 2;
  if (RUN_OUTPUT.test(text) || ((small || LOG_SOURCE.test(command.replace(GIT_LOG, "git"))) && FAILURE_SIGNAL.test(text))) return;
  if (INDENTED_ERROR.test(text) && !CODE_FILE.test(command)) return;
  if (small && (spill || !simpleReads(command) || command.includes("--pre") ||
      DIAGNOSTIC.test(text) || hasSensitiveAssignment(command) || hasSensitiveAssignment(text))) return;
  const notice = text.slice(noticeStart(text));
  const lines = text.slice(0, text.length - notice.length).split("\n");
  const middle = spill?.middle;
  if (middle && !ELISION.test(lines[middle.head] ?? "")) return;
  const lineNumber = (i: number) => middle && i > middle.head ? i - middle.head - 1 + middle.tail : i + 1;
  const total = middle?.total ?? lines.length;
  const headRoom = Math.max(small ? text.length / 4 : MIN_HEAD, room);
  let cut = 0;
  for (let size = 0; cut < lines.length; cut++) {
    size += lines[cut]!.length + 1;
    if (size > headRoom) break;
  }
  if (cut === 0 || cut >= lines.length) return;

  const sensitive = new Set<number>();
  if (!small && !spill) {
    const starts: number[] = [];
    for (let i = 0, offset = 0; i < lines.length; i++) { starts.push(offset); offset += lines[i]!.length + 1; }
    let line = 0;
    for (const [from, to] of sensitiveSpans(text)) {
      while (line + 1 < starts.length && starts[line + 1]! <= from) line++;
      for (let i = line; i < lines.length && starts[i]! <= to; i++) sensitive.add(i);
    }
  }

  const kept: string[] = [], outline: string[] = [];
  let outlineSize = 0;
  const files = new Map<string, number>();
  for (let i = cut; i < lines.length; i++) {
    const row = lines[i]!;
    const file = /^((?:[^\s:]*[/.])[^\s:]*):\d+[:-]/.exec(row)?.[1];
    if (file) files.set(file, (files.get(file) ?? 0) + 1);
    if (sensitive.has(i) || ERROR_LINE.test(row) || INDENTED_ERROR.test(row)) {
      if (small) return;
      kept.push(`${lineNumber(i)}: ${row}`);
    } else if (outlineSize < MAX_OUTLINE && OUTLINE.test(row)) {
      const short = `${lineNumber(i)}: ${row.slice(0, 120)}`;
      outline.push(short);
      outlineSize += short.length + 1;
    }
  }
  const next = lineNumber(cut);
  const range = (url: string) => `${url}:${next}-${Math.min(total, next + 199)}`;
  const hits = [...files].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([file, n]) => `${String(n).padStart(6)}  ${file}`);
  const render = (url: string) => [
    ...lines.slice(0, cut),
    `[compact-tool-output: lines ${next}-${total} omitted. Read ${range(url)}]`,
    ...(kept.length ? ["Kept lines:", ...kept] : []),
    ...(hits.length ? ["Hidden matches per file:", ...hits] : []),
    ...(outline.length ? ["Outline:", ...outline] : []),
  ].join("\n") + notice + (spill?.columnNotice ?? "");
  return { render, stored: sensitive.size ? lines.map((row, i) => sensitive.has(i) ? NOT_STORED : row).join("\n") + notice : text };
}
