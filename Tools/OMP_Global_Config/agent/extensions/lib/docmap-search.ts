// 프로젝트 문서 지도(doc/README.md)·하위 지도와 작업 기록의 `RECORD:` 헤더를 읽어 기록 단위 목록을 만든다.
// 지도 진단(docmap-lint)이 쓴다. 상시 색인·캐시·LLM 호출은 두지 않는다.
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

const HEAD_BYTES = 8192;

export interface DocmapUnit {
  /** 대표 파일 절대 경로(main.md, 없으면 그 폴더의 다른 기록, 또는 월별 스냅샷 파일). */
  readonly file: string;
  /** 단위에 속한 기록 파일. 폴더 단위면 그 폴더 바로 아래 .md, 스냅샷이면 자기 자신. */
  readonly files: readonly string[];
  readonly key: string;
  readonly title: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly mapLines: string[];
  /** 대표 파일 앞 8KB를 소문자로. 지도 진단이 낱말이 나온 기록 수를 셀 때 쓴다. */
  readonly body: string;
  /** RECORD `DATE:`, 없으면 경로의 YYYY/MM/DD. `YYYY-MM-DD` 또는 빈 문자열. */
  readonly date: string;
}

export interface DocmapCorpus {
  readonly root: string;
  readonly maps: readonly string[];
  readonly units: readonly DocmapUnit[];
}

/**
 * 소문자 ASCII 낱말(2자 이상), 점으로 이은 숫자열(`18.12.6`, `0.10.7`), 한글 연속 구간의 2글자 조각.
 * 점으로 이은 숫자열은 통째로도 낱말이다. 한 글자 낱말을 버리면 마지막 자리만 다른 버전이 구분되지 않는다.
 */
export function docmapTokens(text: string): string[] {
  const lower = text.toLowerCase();
  const out: string[] = lower.match(/[a-z0-9_]{2,}/g) ?? [];
  out.push(...(lower.match(/\d+(?:\.\d+)+/g) ?? []));
  for (const run of lower.match(/[가-힣]+/g) ?? []) {
    if (run.length === 1) { out.push(run); continue; }
    for (let i = 0; i < run.length - 1; i++) out.push(run.slice(i, i + 2));
  }
  return out;
}

function isFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

function isDir(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

function readHead(path: string, bytes: number): string {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** cwd에서 위로 올라가 저장소 루트(.git)와 가장 가까운 HANDOFF.md 폴더를 찾는다. */
export function findDocmapProject(cwd: string): { root: string; project: string } | undefined {
  let dir = resolve(cwd);
  let project: string | undefined;
  for (;;) {
    if (!project && isFile(join(dir, "HANDOFF.md"))) project = dir;
    if (existsSync(join(dir, ".git"))) return { root: dir, project: project ?? dir };
    const parent = dirname(dir);
    if (parent === dir) return project ? { root: project, project } : undefined;
    dir = parent;
  }
}

function mapLinks(line: string, base: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(/\]\(([^)#\s]+)/g)) {
    const href = m[1]!;
    if (/^[a-z]+:/i.test(href)) continue;
    out.push(resolve(base, decodeURI(href)));
  }
  return out;
}

/**
 * 지도 줄에 코드 표기로 적은 기록 경로(`` `Docs/history/2026/10/19-x/main.md` ``). 링크 대신 이렇게 기록 목록을 쓰는 프로젝트가
 * 있다(2026-11-05 한세ERP: 37건 전부 이 형식이라 "지도에 없음"으로 잡혔다). 지도 폴더 또는 그 위(프로젝트) 기준으로 풀어
 * 그 지도의 history 안에 실제로 있는 것만 돌려준다. 소스 경로 같은 다른 코드 표기는 기록이 아니므로 버린다.
 */
export function mapCodeRecords(line: string, base: string): string[] {
  const history = join(base, "history") + sep;
  const out: string[] = [];
  for (const m of line.matchAll(/`([^`\s]+)`/g)) {
    const hit = [resolve(base, m[1]!), resolve(dirname(base), m[1]!)].find((path) => path.startsWith(history) && existsSync(path));
    if (hit) out.push(hit);
  }
  return out;
}

const DOC_DIR = /^docs?$/i;

/**
 * 프로젝트 문서 루트(지도 README.md와 history/가 있는 폴더). 정확한 `doc`이 있으면 그것을 쓴다. 없으면 이름이 대소문자를
 * 무시하고 `doc`·`docs`이면서 `history` 폴더를 가진 곳(예: `Docs/`), 그다음 대소문자만 다른 `doc`(예: `Doc/`)을 쓴다.
 * 대소문자를 구분하는 드라이브에서 `Docs/`를 쓰는 프로젝트를 "기록 0건"으로 오판하지 않기 위함이다(2026-11-05).
 * history 없는 `docs/`는 공개 문서일 수 있어 문서 루트로 보지 않는다.
 */
export function findDocRoot(project: string): string | undefined {
  if (isDir(join(project, "doc"))) return join(project, "doc");
  let names: string[];
  try { names = readdirSync(project, { withFileTypes: true }).filter((e) => e.isDirectory() && DOC_DIR.test(e.name)).map((e) => e.name).sort(); }
  catch { return undefined; }
  const withHistory = names.find((n) => isDir(join(project, n, "history")));
  if (withHistory) return join(project, withHistory);
  const variant = names.find((n) => n.toLowerCase() === "doc");
  return variant ? join(project, variant) : undefined;
}

/** 루트·프로젝트 지도, 그 지도가 링크한 하위 지도, 루트 아래 1~2단 문서 루트의 README.md(옆에 history가 있는 것). */
export function findDocmapMaps(root: string, project: string): string[] {
  const maps = new Set<string>();
  const add = (path: string) => { if (isFile(path)) maps.add(path); };
  for (const dir of [root, project]) {
    const docRoot = findDocRoot(dir);
    if (docRoot) add(join(docRoot, "README.md"));
  }
  for (const map of [...maps]) {
    for (const line of readFileSync(map, "utf8").split("\n")) {
      for (const target of mapLinks(line, dirname(map))) {
        // 링크된 하위 지도: 정확한 `doc`은 예전처럼 받고, 다른 표기(`Docs`·`docs`)는 옆에 history가 있을 때만(공개 docs/README.md 제외).
        const folder = dirname(target);
        const isMap = basename(target) === "README.md" && (basename(folder) === "doc" || (DOC_DIR.test(basename(folder)) && isDir(join(folder, "history"))));
        if (isMap && target.startsWith(root + sep)) add(target);
      }
    }
  }
  const skip = (name: string) => name.startsWith(".") || name === "node_modules";
  const addWithHistory = (dir: string) => {
    const docRoot = findDocRoot(dir);
    if (docRoot && isDir(join(docRoot, "history"))) add(join(docRoot, "README.md"));
  };
  for (const a of readdirSync(root, { withFileTypes: true })) {
    if (!a.isDirectory() || skip(a.name)) continue;
    const first = join(root, a.name);
    addWithHistory(first);
    for (const b of readdirSync(first, { withFileTypes: true })) {
      if (!b.isDirectory() || skip(b.name)) continue;
      addWithHistory(join(first, b.name));
    }
  }
  return [...maps];
}

function parseHead(text: string): { title: string; fields: Record<string, string> } {
  const head = text.split(/\n## /, 1)[0]!;
  const title = /^#\s+(.+)$/m.exec(head)?.[1]?.trim() ?? "";
  const fields: Record<string, string> = {};
  for (const line of head.split("\n")) {
    const m = /^(SCOPE|PATHS|DATE|STATUS):\s*(.*)$/.exec(line.trim());
    if (m && !(m[1]! in fields)) fields[m[1]!] = m[2]!.trim();
  }
  return { title, fields };
}

function representative(files: string[]): string {
  const names = files.map((f) => f.slice(f.lastIndexOf(sep) + 1));
  const pick = names.indexOf("main.md") >= 0 ? names.indexOf("main.md") : names.findIndex((n) => n.startsWith("main"));
  return files[pick >= 0 ? pick : 0]!;
}

function collectUnits(historyDir: string): DocmapUnit[] {
  const units: DocmapUnit[] = [];
  for (const year of readdirSync(historyDir)) {
    if (!/^\d{4}$/.test(year)) continue;
    const yearDir = join(historyDir, year);
    if (!isDir(yearDir)) continue;
    for (const month of readdirSync(yearDir)) {
      if (!/^\d{2}$/.test(month)) continue;
      const monthDir = join(yearDir, month);
      if (!isDir(monthDir)) continue;
      for (const entry of readdirSync(monthDir, { withFileTypes: true })) {
        if (!/^\d{2}-/.test(entry.name)) continue;
        const path = join(monthDir, entry.name);
        let files: string[];
        if (entry.isDirectory()) {
          files = readdirSync(path, { withFileTypes: true })
            .filter((f) => f.isFile() && f.name.endsWith(".md"))
            .map((f) => join(path, f.name))
            .sort();
        } else if (entry.isFile() && entry.name.endsWith(".md")) {
          files = [path];
        } else continue;
        if (files.length === 0) continue;
        const file = representative(files);
        // 같은 폴더의 maker 기록 제목·헤더까지 넣으면 hit@3이 36/45에서 33/45로 떨어졌다(2026-10-16 보정 세트).
        const head = readHead(file, HEAD_BYTES);
        const { title, fields } = parseHead(head);
        const date = /^\d{4}-\d{2}-\d{2}/.exec(fields.DATE ?? "")?.[0] ?? `${year}-${month}-${entry.name.slice(0, 2)}`;
        units.push({ file, files, key: path, title, fields, mapLines: [], body: head.toLowerCase(), date });
      }
    }
  }
  return units;
}

/** 저장소 안에 있고 history 밖이며 지도 자신이 아닌 실제 .md 파일. */
function isCanonicalTarget(root: string, target: string, maps: ReadonlySet<string>): boolean {
  return target.endsWith(".md") && target.startsWith(root + sep) && !target.includes(`${sep}history${sep}`) && !maps.has(target) && isFile(target);
}

function canonicalUnit(file: string): DocmapUnit {
  const head = readHead(file, HEAD_BYTES);
  const { title, fields } = parseHead(head);
  return { file, files: [file], key: file, title, fields, mapLines: [], body: head.toLowerCase(), date: "" };
}

export function buildDocmapCorpus(root: string, maps: readonly string[]): DocmapCorpus {
  const units: DocmapUnit[] = [];
  const seen = new Set<string>();
  for (const map of maps) {
    const historyDir = join(dirname(map), "history");
    if (seen.has(historyDir) || !isDir(historyDir)) continue;
    seen.add(historyDir);
    units.push(...collectUnits(historyDir));
  }
  const byKey = new Map(units.map((u) => [u.key, u] as const));
  const mapSet = new Set(maps);
  for (const map of maps) {
    const base = dirname(map);
    for (const line of readFileSync(map, "utf8").split("\n")) {
      for (const target of [...mapLinks(line, base), ...mapCodeRecords(line, base)]) {
        let unit = byKey.get(target) ?? byKey.get(dirname(target));
        // 지도 줄이 가리키는 history 밖의 정본 문서(HANDOFF·규칙·운영 문서)도 그 줄의 글로 찾을 수 있게 단위로 둔다.
        if (!unit && isCanonicalTarget(root, target, mapSet)) {
          unit = canonicalUnit(target);
          byKey.set(target, unit);
          units.push(unit);
        }
        if (unit && !unit.mapLines.includes(line)) unit.mapLines.push(line);
      }
    }
  }
  return { root, maps, units };
}
