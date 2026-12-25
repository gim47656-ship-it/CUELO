export interface ParsedCompactionSummary {
  body: string;
  readFiles: string[];
  modifiedFiles: string[];
}

const FILE_SECTION_RE = /<(read-files|modified-files)>\s*([\s\S]*?)\s*<\/\1>/g;
const TRAILING_FILE_SECTIONS_RE = /(?:\r?\n){2,}((?:[ \t]*<(?:read-files|modified-files)>[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*<\/(?:read-files|modified-files)>[ \t]*(?:\r?\n)?)+)\s*$/;

// 현행 코어(snapcompact `upsertFileOperations`)는 요약 끝에 접두 폴더를 `#` 제목으로 접은 `<files>` 한 묶음을 붙인다.
// 아래 두 태그는 그전에 저장된 세션의 모양이다.
const FILE_LINE_RE = /^(.+) \((Read|Write|RW)\)$/;
const DIR_LINE_RE = /^(#+) (.+\/)$/;
const ELIDED_LINE_RE = /^\[…\d+ files elided…\]$/;

/** 요약 끝의 `<files>` 트리를 읽는다. 모르는 줄이 하나라도 있으면 본문의 일부로 보고 undefined. */
function parseFileTree(summary: string): ParsedCompactionSummary | undefined {
  const trimmed = summary.trimEnd();
  if (!trimmed.endsWith("</files>")) return undefined;
  const start = trimmed.lastIndexOf("<files>");
  if (start < 0 || (start > 0 && trimmed[start - 1] !== "\n")) return undefined;
  const readFiles: string[] = [];
  const modifiedFiles: string[] = [];
  const dirs: string[] = [];
  let elided = "";
  for (const line of trimmed.slice(start + "<files>".length, -"</files>".length).split(/\r?\n/)) {
    if (!line) continue;
    const dir = DIR_LINE_RE.exec(line);
    const file = dir ? null : FILE_LINE_RE.exec(line);
    if (dir) {
      dirs.length = dir[1].length - 1;
      dirs.push(dir[2]);
    } else if (file) {
      (file[2] === "Read" ? readFiles : modifiedFiles).push(dirs.join("") + file[1]);
    } else if (ELIDED_LINE_RE.test(line)) {
      elided = line;
    } else {
      return undefined;
    }
  }
  // 생략된 파일이 있다는 표시는 목록 수가 전부인 것처럼 보이지 않게 본문에 남긴다.
  return { body: [trimmed.slice(0, start).trim(), elided].filter(Boolean).join("\n\n"), readFiles, modifiedFiles };
}

export function parseCompactionSummary(summary: string): ParsedCompactionSummary {
  const tree = parseFileTree(summary);
  if (tree) return tree;
  const readFiles: string[] = [];
  const modifiedFiles: string[] = [];
  const metadataMatch = summary.match(TRAILING_FILE_SECTIONS_RE);
  const metadataBlock = metadataMatch?.[1] ?? "";
  const body = metadataMatch?.index === undefined ? summary : summary.slice(0, metadataMatch.index);

  metadataBlock.replace(FILE_SECTION_RE, (_match, section: string, content: string) => {
    const files = content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    if (section === "read-files") readFiles.push(...files);
    else modifiedFiles.push(...files);

    return "";
  });

  return {
    body: body.trim(),
    readFiles,
    modifiedFiles,
  };
}
