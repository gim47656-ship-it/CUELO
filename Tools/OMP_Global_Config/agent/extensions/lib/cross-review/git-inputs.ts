// 검토 입력 수집: git 변경과 blob, 작업 파일 읽기, 검토 사본, 비밀 가림.
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import {
  type BigIntStats, closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync,
  readlinkSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { CrossReviewFile } from "../routing-ledger";
import { SECRET_CONTENT, SECRET_EXTENSION, SECRET_NAME } from "../../skim";
import {
  type ChangedFile, type ChangedLine, CrossReviewRefusal, DELETED_BLOB, type Exec, NON_BLOCK, NOT_REGULAR_BLOB, NO_FOLLOW, pathKey, realOf,
} from "./common";
import {
  MARKERS, SEMVER_PRESENT, blockEngineOf, checksOnlyAdded, commentOnlyEdit, isTestFile, markBlockComments, markComments, parseChangedLines,
  versionOnlyChange,
} from "./classify";

export interface RepoTargets { root: string; targets: { input: string; path: string }[] }
/**
 * 대상을 해석하지 못한 이유. invalid는 입력 모양 문제(절대 경로·줄바꿈·존재하는 부모 없음·저장소 밖·여러 저장소)라 최종 판정을
 * finalizer.ps1에 맡기고, git은 git 명령 자체가 실패해 저장소 상태를 알 수 없는 경우라 게이트가 열어 두지 않는다.
 */
export interface RepoTargetFailure { failure: "invalid" | "git"; detail: string }

/**
 * cwd 기준 파일 경로를 가장 가까운 기존 부모에서 시작해 저장소 루트와 저장소 상대 경로로 바꾼다(git_finalize 사전 검사와
 * 같은 규칙).
 */
export async function resolveRepoTargets(cwd: string, files: string[], exec: Exec): Promise<RepoTargets | RepoTargetFailure> {
  const found: { root: string; path: string; input: string }[] = [];
  // 한 번의 수집 안에서만 공유한다. 하위 폴더는 별도 저장소일 수 있어 상위 폴더의 결과를 물려주지 않는다.
  const roots = new Map<string, string>();
  for (const input of files) {
    if (isAbsolute(input) || /[\0\r\n]/.test(input)) return { failure: "invalid", detail: `unsupported path ${JSON.stringify(input)}` };
    const absolute = resolve(cwd, input);
    let directory = dirname(absolute);
    while (true) {
      try {
        if ((await stat(directory)).isDirectory()) break;
      } catch { /* 가장 가까운 기존 부모를 찾는다. */ }
      const parent = dirname(directory);
      if (parent === directory) return { failure: "invalid", detail: `no existing parent directory for ${input}` };
      directory = parent;
    }
    let root = roots.get(directory);
    if (root === undefined) {
      const result = await exec("git", ["-C", directory, "rev-parse", "--show-prefix"], { cwd });
      if (result.code !== 0) return { failure: "git", detail: `git rev-parse failed for ${input}: ${(result.stderr || result.stdout).trim()}` };
      const prefix = result.stdout.trim().split("/").filter(Boolean);
      root = resolve(directory, ...prefix.map(() => ".."));
      roots.set(directory, root);
    }
    const path = relative(root, absolute).split(sep).join("/");
    if (!path || path === ".." || path.startsWith("../")) return { failure: "invalid", detail: `${input} is outside its repository` };
    found.push({ root, path, input });
  }
  if (!found.length || found.some(({ root }) => pathKey(root) !== pathKey(found[0].root))) return { failure: "invalid", detail: "files do not belong to exactly one repository" };
  return { root: found[0].root, targets: found.map(({ input, path }) => ({ input, path })) };
}

export function numbered(content: string): string {
  return content.replace(/\r\n/g, "\n").split("\n").map((line, index) => `${index + 1}: ${line}`).join("\n");
}

// 2026-11-30 사용자 지적: 레거시 프로젝트 폴더를 복사해 새 버전 폴더를 만들면(G45 압입기, 코드 162파일 61,966줄) 실제로 고친 2파일 대신 복사본 전체가
// 새로 쓴 코드로 잡혀, 원래 있던 줄의 marker와 크기 기준으로 검토를 요구했다. 그래서 새 파일이 커밋된 파일의 사본이면 원본과 다른 줄만 변경으로 센다.
// 같은 바이트면 경로와 무관하게 사본이다. 고친 사본은 같은 파일 이름의 후보 중 원본과 다른 줄이 가장 적고, 새로 쓴 줄이 새 파일 줄의 절반 이하인 것이다.
// 바이트가 다르면 바뀐 줄이 없어 보여도(BOM·줄 끝만 다름) 게이트 대상으로 남는다.

export interface TreeIndex { byBlob: Map<string, string>; byPath: Map<string, string>; byName: Map<string, { path: string; blob: string }[]> }
const MAX_COPY_CANDIDATES = 20;

export async function treeIndex(exec: Exec, git: string, root: string, revision: string): Promise<TreeIndex> {
  const listed = await exec(git, ["ls-tree", "-r", "-z", "--full-tree", revision], { cwd: root });
  if (listed.code !== 0) throw new Error(`git ls-tree ${revision} failed: ${(listed.stderr || listed.stdout).trim()}`);
  const index: TreeIndex = { byBlob: new Map(), byPath: new Map(), byName: new Map() };
  for (const entry of listed.stdout.split("\0")) {
    const match = /^(?:100644|100755) blob ([0-9a-f]+)\t(.+)$/s.exec(entry);
    if (!match) continue;
    const blob = match[1]!;
    const path = match[2]!;
    if (!index.byBlob.has(blob)) index.byBlob.set(blob, path);
    index.byPath.set(path, blob);
    const name = path.split("/").at(-1)!;
    const same = index.byName.get(name);
    if (same) same.push({ path, blob }); else index.byName.set(name, [{ path, blob }]);
  }
  return index;
}

interface CopyOrigin { from: string; exact: boolean; changedLines: ChangedLine[] }

/** 두 경로가 앞쪽 폴더와 뒤쪽 폴더(파일 이름 제외)에서 겹치는 마디 수. 같은 이름 후보가 수백 개인 아카이브에서 형제 폴더의 원본을 먼저 본다. */
function pathCloseness(path: string, other: string): number {
  const a = path.split("/");
  const b = other.split("/");
  const limit = Math.min(a.length, b.length) - 1;
  let head = 0;
  while (head < limit && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < limit - head && a[a.length - 2 - tail] === b[b.length - 2 - tail]) tail++;
  return head + tail;
}

/**
 * 새 파일(BOM을 뗀 text; 바이너리는 null)이 index 트리에 있던 파일의 사본이면 그 원본과, 원본과 달라진 줄. exactBlob은 바이트가 그대로임을
 * 부르는 쪽이 확인한 blob이다(커밋된 객체, 또는 필터를 끈 해시가 같은 작업 트리 내용). 없으면 같은 바이트 판정을 하지 않는다.
 */
export async function copyOrigin(exec: Exec, git: string, root: string, index: TreeIndex, path: string, exactBlob: string | undefined, text: string | null): Promise<CopyOrigin | undefined> {
  const same = exactBlob === undefined ? undefined : index.byBlob.get(exactBlob);
  if (same !== undefined && same !== path) return { from: same, exact: true, changedLines: [] };
  if (text === null) return undefined;
  const seen = new Set<string>();
  const candidates = (index.byName.get(path.split("/").at(-1)!) ?? [])
    .filter((item) => item.path !== path)
    .map((item) => ({ ...item, score: pathCloseness(path, item.path) }))
    .sort((left, right) => right.score - left.score)
    .filter((item) => !seen.has(item.blob) && seen.add(item.blob))
    .slice(0, MAX_COPY_CANDIDATES);
  const lineCount = text.split("\n").length - Number(text.endsWith("\n"));
  let best: CopyOrigin | undefined;
  for (const candidate of candidates) {
    const shown = await exec(git, ["cat-file", "blob", candidate.blob], { cwd: root });
    if (shown.code !== 0) continue;
    const before = shown.stdout.replace(/^\uFEFF/, "");
    const lines = changedLinesBetween(before, text);
    if (lines.filter((line) => !line.removed).length * 2 > lineCount || (best && lines.length >= best.changedLines.length)) continue;
    best = { from: candidate.path, exact: false, changedLines: markBlockComments(path, lines, text, before) };
  }
  return best;
}

/**
 * 이 변경에서 옮긴 파일: 새 파일이 지운 원본을 원본으로 삼았거나(copiedFrom), 바이트 그대로인 새 파일(또는 심사에서 빠지는 경로에 더해진 커밋 blob,
 * extraAdded)이 지운 원본의 blob을 이어받았으면 지운 쪽은 사본으로 본다. 새 파일 하나는 지운 파일 하나만 이어받는다. 고친 내용은 새 파일 쪽에 남는다.
 */
export function markMoves(changes: ChangedFile[], deletedBlob: (path: string) => string | undefined, extraAdded: readonly string[] = []): void {
  const deleted = new Map(changes.filter((change) => change.status === "deleted").map((change) => [change.path, change] as const));
  if (deleted.size === 0) return;
  const claim = (change: ChangedFile) => {
    deleted.delete(change.path);
    change.copyOnly = true;
    change.changedLines = [];
    change.changedLineCount = 0;
  };
  const pool = new Map<string, number>();
  const offer = (blob: string) => pool.set(blob, (pool.get(blob) ?? 0) + 1);
  for (const change of changes) {
    if (change.status !== "added" || !change.copiedFrom) continue;
    const source = deleted.get(change.copiedFrom);
    if (source) claim(source); else if (change.copyOnly) offer(change.blob);
  }
  for (const blob of extraAdded) offer(blob);
  for (const change of [...deleted.values()]) {
    const blob = deletedBlob(change.path);
    const left = blob === undefined ? 0 : pool.get(blob) ?? 0;
    if (left === 0) continue;
    pool.set(blob!, left - 1);
    claim(change);
  }
}

export async function collectStatus(exec: Exec, git: string, root: string, paths?: readonly string[]): Promise<Map<string, string>> {
  const status = await exec(git, ["--literal-pathspecs", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", ...(paths ? ["--", ...paths] : [])], { cwd: root });
  if (status.code !== 0) throw new Error(`git status failed: ${(status.stderr || status.stdout).trim()}`);
  const states = new Map<string, string>();
  for (const entry of status.stdout.split("\0")) if (entry.length > 3) states.set(entry.slice(3), entry.slice(0, 2));
  return states;
}

/**
 * 지정 파일 중 HEAD 대비 바뀐 것을 모은다. 안 바뀐 파일은 unchanged로 따로 돌려준다(이미 커밋된 파일을 다시 보내는
 * resume-push 경로가 게이트에 걸리지 않게 하는 근거다). 경로는 literal로 다룬다.
 */
export async function collectChanges(exec: Exec, git: string, root: string, paths: string[], knownStatus?: ReadonlyMap<string, string>, pinnedHead?: string): Promise<{ changed: ChangedFile[]; unchanged: string[] }> {
  const run = (args: string[]) => exec(git, ["--literal-pathspecs", ...args], { cwd: root });
  const states = knownStatus ?? await collectStatus(exec, git, root, paths);
  if (!paths.some((path) => states.has(path))) return { changed: [], unchanged: [...new Set(paths)] };
  const headRev = await exec(git, ["rev-parse", "--verify", "-q", "HEAD"], { cwd: root });
  const hasHead = headRev.code === 0;
  // Patches and the mode-only blob lookup name the same commit, even if HEAD moves meanwhile.
  const headRef = (hasHead && headRev.stdout.trim()) || "HEAD";
  // A caller that recorded the commit it diffs against needs the diff to use exactly that commit.
  if (pinnedHead !== undefined && headRef !== pinnedHead) throw new CrossReviewRefusal("HEAD moved while the change was being collected; run the review again once HEAD is stable.");
  let headTree: TreeIndex | undefined;
  const headIndex = async () => headTree ??= await treeIndex(exec, git, root, headRef);

  const unchanged: string[] = [];
  const pending: { path: string; kind: ChangedFile["status"] }[] = [];
  for (const path of new Set(paths)) {
    const state = states.get(path);
    if (!state) { unchanged.push(path); continue; }
    const deleted = state.includes("D");
    const added = !hasHead || state === "??" || (state[0] === "A" && !state.includes("D"));
    pending.push({ path, kind: deleted ? "deleted" : added ? "added" : "modified" });
  }

  const diffOptions = ["--no-color", "--no-ext-diff", "--no-renames", "--no-textconv"];
  const physicalRoot = realpathSync(root);
  const capture = async (path: string): Promise<{ content: Buffer; blob: string; symlink?: true }> => {
    const expected = resolve(physicalRoot, ...path.split("/"));
    const original = lstatSync(expected, { bigint: true });
    if (original.isSymbolicLink()) {
      const parent = dirname(expected);
      if (pathKey(realpathSync(parent)) !== pathKey(parent)) throw new CrossReviewRefusal(`${path} resolves outside its repository path.`);
      const content = readlinkSync(expected, { encoding: "buffer" });
      const after = lstatSync(expected, { bigint: true });
      if (!after.isSymbolicLink() || after.dev !== original.dev || after.ino !== original.ino || after.ctimeNs !== original.ctimeNs ||
          pathKey(realpathSync(parent)) !== pathKey(parent)) throw new CrossReviewRefusal(`${path} changed while its link was being read.`);
      // Git stores a symlink's own target bytes, without clean filters.
      const hash = await exec(git, ["hash-object", "--no-filters", "--stdin"], { cwd: root, stdin: content });
      const blob = hash.stdout.trim();
      if (hash.code !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(blob)) throw new CrossReviewRefusal(`Unable to hash symlink ${path}.`);
      return { content, blob, symlink: true };
    }
    // Only Linux can bind the opened descriptor to its path (/proc/self/fd); elsewhere a regular file is refused, not read
    // (2026-12-04 user decision, as in the slop gate).
    if (process.platform !== "linux") throw new CrossReviewRefusal(`${path}: on ${process.platform} the review collector cannot verify that the opened file is the one at its repository path (no /proc/self/fd), so it refuses to read changed files. Run the review on Linux (WSL included).`);
    const content = readRoundEntry(physicalRoot, path, false);
    if (content === null) throw new CrossReviewRefusal(`${path} disappeared during review; run it again once the file is stable.`);
    return { content, blob: await hashBytes(exec, git, root, path, content) };
  };
  const patchFor = async (path: string, fullIndex: boolean) => {
    const diff = await run(["diff", headRef, ...(fullIndex ? ["--full-index"] : []), ...diffOptions, "-U12", "--", path]);
    if (diff.code !== 0) throw new Error(`git diff failed for ${path}: ${(diff.stderr || diff.stdout).trim()}`);
    return diff.stdout;
  };
  const driverBinary = new Map<string, boolean | undefined>();
  const forcedBinary = async (attr: string): Promise<boolean | undefined> => {
    if (attr === "set") return false;
    if (attr === "unset") return true;
    if (attr === "unspecified") return undefined;
    if (!driverBinary.has(attr)) {
      const driver = await exec(git, ["config", "--type=bool", "--get", `diff.${attr}.binary`], { cwd: root });
      if (driver.code !== 0 && driver.code !== 1) throw new Error(`git config diff.${attr}.binary failed: ${(driver.stderr || driver.stdout).trim()}`);
      driverBinary.set(attr, driver.code === 0 ? driver.stdout.trim() === "true" : undefined);
    }
    return driverBinary.get(attr);
  };

  const changed: ChangedFile[] = [];
  for (const { path, kind } of pending) {
    if (kind === "deleted") {
      const patch = await patchFor(path, false);
      const binary = /^Binary files /m.test(patch);
      changed.push({ path, status: kind, blob: DELETED_BLOB, binary, changedLines: binary ? [] : await markComments(exec, git, root, path, parseChangedLines(patch), null, `${headRef}:${path}`), text: patch, content: null });
      continue;
    }
    const { content, blob, symlink } = await capture(path);
    if (kind === "added") {
      // 바이너리 판정은 수정·삭제처럼 git 규칙을 따르되 이미 읽은 바이트로 한다(다시 읽으면 그 사이에 바뀐 내용을 볼 수 있다).
      // git 규칙: diff 속성이 꺼져 있으면(-diff·binary) 바이너리, 켜져 있으면 텍스트, 드라이버 이름이면 diff.<이름>.binary 설정을 따르고,
      // 그 설정도 속성도 없으면 앞 8000바이트에 NUL이 있을 때 바이너리다.
      const attr = await run(["check-attr", "-z", "diff", "--", path]);
      if (attr.code !== 0) throw new Error(`git check-attr failed for ${path}: ${(attr.stderr || attr.stdout).trim()}`);
      const binaryOverride = await forcedBinary(attr.stdout.split("\0")[2] ?? "unspecified");
      const binary = binaryOverride ?? content.subarray(0, 8000).includes(0);
      let changedLines: ChangedLine[] = [];
      let text = "";
      if (!binary) {
        text = content.toString("utf8").replace(/^\uFEFF/, "");
        const lines = text.length === 0 ? [] : text.replace(/\r\n/g, "\n").split("\n");
        if (text.endsWith("\n")) lines.pop();
        changedLines = markBlockComments(path, lines.map((line, index) => ({ line: index + 1, text: line })), text, null);
      }
      // 같은 바이트 판정은 필터(줄 끝 정규화·clean)를 끈 해시가 blob과 같을 때만 한다: 필터가 지운 차이가 있으면 작업 트리 바이트는 원본과 다르다.
      const index = hasHead && !symlink ? await headIndex() : undefined;
      const raw = index?.byBlob.has(blob) ? await exec(git, ["hash-object", "--no-filters", "--stdin"], { cwd: root, stdin: content }) : undefined;
      const origin = index ? await copyOrigin(exec, git, root, index, path, raw?.code === 0 && raw.stdout.trim() === blob ? blob : undefined, binary ? null : text) : undefined;
      if (origin) changedLines = origin.changedLines;
      changed.push({ path, status: kind, blob, binary, symlink, ...(origin?.exact ? { copyOnly: true as const } : {}), ...(origin ? { copiedFrom: origin.from } : {}), changedLines, changedLineCount: changedLines.length, text: binary ? "" : numbered(text), content });
      continue;
    }
    const patch = await patchFor(path, true);
    const stale = () => new Error(`${path} changed while it was being read for the review; run it again once the file is stable.`);
    // An empty or mode-only patch has no index line; the worktree then holds the diffed commit's blob.
    const headEntry = async () => /^(\d{6}) blob ([0-9a-f]+)\t/.exec((await run(["ls-tree", "-z", headRef, "--", path])).stdout);
    if (!patch) {
      const entry = await headEntry();
      if (!entry || entry[2] !== blob || (entry[1] === "120000") !== !!symlink) throw stale();
      unchanged.push(path);
      continue;
    }
    // Git represents a type change as separate deletion and addition headers.
    const diffBlobs = /^index ([0-9a-f]+)\.\.([0-9a-f]+)(?: ([0-7]+))?$/m.exec(patch);
    const removedType = diffBlobs && /^0+$/.test(diffBlobs[2]!);
    const addedType = removedType
      ? /^diff --git .*\nnew file mode ([0-7]+)\nindex 0+\.\.([0-9a-f]+)$/m.exec(patch)
      : null;
    const modes = /^old mode ([0-7]+)\nnew mode ([0-7]+)$/m.exec(patch);
    const headBlob = !diffBlobs && modes ? (await headEntry())?.[2] : undefined;
    const diffBlob = addedType?.[2] ?? diffBlobs?.[2] ?? headBlob;
    const diffMode = addedType?.[1] ?? diffBlobs?.[3] ?? modes?.[2];
    if (diffBlob !== blob || !diffMode || (diffMode === "120000") !== !!symlink) throw stale();
    const isBinary = /^Binary files /m.test(patch);
    const lines = parseChangedLines(patch);
    const beforeRef = diffBlobs?.[1];
    let previous: Awaited<ReturnType<Exec>> | undefined;
    const readBefore = () => exec(git, ["cat-file", "blob", beforeRef!], { cwd: root });
    if (beforeRef && blockEngineOf(path) && lines.some((item) => item.removed && MARKERS.some((marker) => marker.line.test(item.text)))) previous = await readBefore();
    const now = isBinary ? null : content.toString("utf8");
    const changedLines = markBlockComments(path, lines, now, previous?.code === 0 ? previous.stdout : null);
    // 주석만 바뀐 TS/JS인지, 버전 문자열만 바뀌었는지는 HEAD blob(diff index 줄의 이전 blob)과 지금 바이트로 증명한다. 읽지 못하면 코드로 남는다.
    // 버전 비교는 바뀐 줄이 모두 semver 문자열을 품을 때만 HEAD 내용을 읽는다.
    let commentOnly = false;
    let versionOnly = false;
    const script = /\.[cm]?[jt]sx?$/i.test(path);
    const checkConfig = path === ".finalize-checks.json";
    let addedChecks = false;
    const versionCandidate = lines.length > 0 && lines.every(({ text }) => SEMVER_PRESENT.test(text));
    if (!symlink && now !== null && beforeRef && (script || versionCandidate || checkConfig)) {
      const head = previous ?? await readBefore();
      commentOnly = head.code === 0 && script && commentOnlyEdit(path, head.stdout, now, changedLines);
      versionOnly = head.code === 0 && !commentOnly && versionCandidate && versionOnlyChange(head.stdout, now);
      addedChecks = head.code === 0 && checkConfig && checksOnlyAdded(head.stdout, now);
    }
    changed.push({ path, status: kind, blob, binary: isBinary, symlink, ...(commentOnly ? { commentOnly: true as const } : {}), ...(versionOnly ? { versionOnly: true as const } : {}), ...(addedChecks ? { checksOnlyAdded: true as const } : {}), changedLines, changedLineCount: lines.length, text: patch, content });
  }
  if (hasHead && changed.some((change) => change.status === "deleted") && changed.some((change) => change.status === "added")) {
    const index = await headIndex();
    markMoves(changed, (path) => index.byPath.get(path));
  }
  return { changed, unchanged };
}

/**
 * HEAD blobs of the given paths, read before status so an "unchanged" path seals this HEAD's bytes, never
 * worktree bytes or a commit that appeared after status. A path HEAD does not hold is "deleted".
 */
export async function headBlobs(exec: Exec, git: string, root: string, paths: readonly string[]): Promise<Map<string, string>> {
  const blobs = new Map(paths.map((path) => [path, DELETED_BLOB]));
  const tree = await exec(git, ["--literal-pathspecs", "ls-tree", "-z", "-t", "HEAD", "--", ...paths], { cwd: root });
  if (tree.code === 0) {
    for (const row of tree.stdout.split("\0")) {
      const match = /^\d{6} blob ([0-9a-f]+)\t(.+)$/s.exec(row);
      if (match && blobs.has(match[2]!)) blobs.set(match[2]!, match[1]!);
    }
  } else {
    const head = await exec(git, ["rev-parse", "--verify", "-q", "HEAD"], { cwd: root });
    if (head.code !== 1 || head.stderr?.trim()) throw new CrossReviewRefusal("Could not bind unchanged paths to HEAD.");
  }
  return blobs;
}

/** Bind both directory and file before reading. A link contributes its link text, never its referent. */
export function readRoundEntry(root: string, path: string, link: boolean): Buffer | null {
  if (process.platform !== "linux") throw new CrossReviewRefusal(`Cannot verify ${path} off Linux; start a new chain on Linux.`);
  const expected = resolve(root, path);
  const parent = dirname(expected);
  let dir: number;
  try { dir = openSync(parent, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | NO_FOLLOW); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return missingRoundEntry(root, path);
    throw error;
  }
  try {
    const handle = `/proc/self/fd/${dir}`;
    const verifyParent = () => {
      if (readlinkSync(handle) !== parent) throw new CrossReviewRefusal(`Cannot verify the parent of ${path}; start a new chain.`);
    };
    verifyParent();
    const anchored = join(handle, expected.slice(parent.length + 1));
    const entry = lstatSync(anchored, { throwIfNoEntry: false });
    if (!entry) { verifyParent(); return missingRoundEntry(root, path); }
    if (entry.isSymbolicLink() !== link || (!link && !entry.isFile())) throw new CrossReviewRefusal(`Entry kind changed for ${path}; start a new chain.`);
    if (link) return readlinkSync(anchored, { encoding: "buffer" });
    const fd = openSync(anchored, fsConstants.O_RDONLY | NO_FOLLOW | NON_BLOCK);
    try {
      if (!fstatSync(fd).isFile() || readlinkSync(`/proc/self/fd/${fd}`) !== expected) throw new CrossReviewRefusal(`Cannot verify ${path}; start a new chain.`);
      return readFileSync(fd);
    } finally { closeSync(fd); }
  } finally { closeSync(dir); }
}

/** Deletion holds only when the first missing component sits under verified directories; a link on the way is unverifiable. */
function missingRoundEntry(root: string, path: string): null {
  const unverifiable = () => new CrossReviewRefusal(`Cannot verify the parent of ${path}; start a new chain.`);
  const parts = path.split("/");
  if (process.platform !== "linux") {
    let prefix = root;
    for (const [index, component] of parts.entries()) {
      prefix = join(prefix, component);
      const entry = lstatSync(prefix, { throwIfNoEntry: false });
      if (!entry) return null;
      if (entry.isSymbolicLink()) throw unverifiable();
      if (!entry.isDirectory() && index < parts.length - 1) return null;
    }
  } else {
    // Each lookup is anchored to the directory descriptor that passed the previous check, so a swapped parent cannot answer.
    let dir = openSync(root, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
    try {
      for (const [index, component] of parts.entries()) {
        const anchored = `/proc/self/fd/${dir}/${component}`;
        const entry = lstatSync(anchored, { throwIfNoEntry: false });
        if (!entry) return null;
        if (entry.isSymbolicLink()) throw unverifiable();
        if (index === parts.length - 1) break;
        if (!entry.isDirectory()) return null;
        let next: number;
        try { next = openSync(anchored, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | NO_FOLLOW); } catch { throw unverifiable(); }
        closeSync(dir);
        dir = next;
      }
    } finally { closeSync(dir); }
  }
  throw new CrossReviewRefusal(`${path} changed during the deletion check; start a new chain.`);
}

/**
 * 지금 작업 트리 내용의 git blob. 파일이 없으면 "deleted"(없음 이외의 읽기 오류는 오류다). 심볼릭 링크는 Git처럼 링크 자체의 대상 문자열을
 * 해시한다(가리키는 파일이 아니다). 일반 파일은 열린 fd 하나에서 읽은 바이트를 hashBytes로 해시하고, 그 fd가 저장소 경로의 일반 파일인지
 * /proc/self/fd로 확인한다. 이름으로 다시 여는 git hash-object는 그 사이 바뀐 항목을 해시할 수 있다. Linux 밖에서는 이 확인을 할 수 없어
 * 일반 파일을 읽지 않고 거절한다(2026-12-04 사용자 결정, 수집기와 같다).
 */
export async function currentBlobs(exec: Exec, git: string, root: string, paths: string[], kinds?: Map<string, "file" | "link">): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let physicalRoot: string | undefined;
  for (const path of paths) {
    const full = join(root, ...path.split("/"));
    let entry: BigIntStats;
    try { entry = lstatSync(full, { bigint: true }); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        missingRoundEntry(root, path);
        out.set(path, DELETED_BLOB);
        continue;
      }
      throw error;
    }
    if (entry.isSymbolicLink()) {
      physicalRoot ??= realpathSync(root);
      const expected = resolve(physicalRoot, path);
      const parent = dirname(expected);
      let target: Buffer | null;
      if (process.platform === "linux") target = readRoundEntry(physicalRoot, path, true);
      else {
        if (pathKey(realpathSync(parent)) !== pathKey(parent)) throw new CrossReviewRefusal(`Cannot verify the parent of ${path}.`);
        target = readlinkSync(expected, { encoding: "buffer" });
        const after = lstatSync(expected, { bigint: true });
        if (after.ino !== entry.ino || after.dev !== entry.dev || after.ctimeNs !== entry.ctimeNs || !after.isSymbolicLink() ||
            pathKey(realpathSync(parent)) !== pathKey(parent)) throw new CrossReviewRefusal(`Cannot verify the link at ${path}.`);
      }
      if (target === null) throw new CrossReviewRefusal(`${path} disappeared while its link was being verified.`);
      const hashed = await exec(git, ["hash-object", "--no-filters", "--stdin"], { cwd: root, stdin: target });
      const blob = hashed.stdout.trim();
      if (hashed.code !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(blob)) throw new Error(`git hash-object failed for symlink ${path}: ${(hashed.stderr || hashed.stdout).trim()}`);
      out.set(path, blob);
      kinds?.set(path, "link");
      continue;
    }
    if (process.platform !== "linux") throw new CrossReviewRefusal(`${path}: on ${process.platform} the opened file cannot be verified to be the one at its repository path (no /proc/self/fd), so it is not read. Run on Linux (WSL included).`);
    physicalRoot ??= realpathSync(root);
    const expected = resolve(physicalRoot, ...path.split("/"));
    const fd = openSync(expected, fsConstants.O_RDONLY | NO_FOLLOW | NON_BLOCK);
    let bytes: Buffer;
    try {
      if (!fstatSync(fd).isFile() || readlinkSync(`/proc/self/fd/${fd}`) !== expected) throw new CrossReviewRefusal(`${path} is not a regular file at its repository path.`);
      bytes = readFileSync(fd);
    } finally { closeSync(fd); }
    out.set(path, await hashBytes(exec, git, root, path, bytes));
    kinds?.set(path, "file");
  }
  return out;
}

/** Git blob id of bytes stored as they are, without filters or eol conversion (sha1 or sha256, matching the length of `like`). */
export function rawBlobId(bytes: Buffer, like: string): string {
  return createHash(like.length === 64 ? "sha256" : "sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

/**
 * 이미 읽은 바이트의 git blob. 작업 트리를 다시 읽지 않고 stdin으로 `git hash-object --stdin --path=<경로>`를 돌려, 그 경로의
 * clean 필터·eol 규칙을 `git add`와 같게 적용한다. 그래서 blob·검토 본문·사본이 한 번 읽은 같은 바이트에서 나온다.
 */
export async function hashBytes(exec: Exec, git: string, root: string, path: string, bytes: Buffer): Promise<string> {
  const result = await exec(git, ["hash-object", "--stdin", `--path=${path}`], { cwd: root, stdin: bytes });
  const blob = result.stdout.trim();
  if (result.code !== 0 || !/^[0-9a-f]{40,64}$/.test(blob)) throw new Error(`git hash-object failed for ${path}: ${(result.stderr || result.stdout).trim()}`);
  return blob;
}

/** base 심사의 커밋 범위. 둘 다 전체 sha이며, headSha는 호출 시점의 HEAD를 한 번 고정한 값이다(수집 도중 HEAD가 옮겨져도 이 값만 쓴다). */
export interface BaseRange { baseSha: string; headSha: string }

/**
 * 이미 커밋된 변경을 심사하려는 1회차용 기준 revision. HEAD 또는 HEAD의 조상 커밋만 받는다. 값은 다듬지 않고 검사한다(앞뒤 공백도 거절).
 * 옵션처럼 읽히는 값·커밋이 아닌 값·조상이 아닌 값은 reviewer를 부르기 전에 거절한다. 조상 확인과 이후 수집이 같은 HEAD를 쓰도록 HEAD를 sha로 고정해 돌려준다.
 */
export async function resolveBaseRevision(exec: Exec, git: string, root: string, base: string): Promise<BaseRange> {
  if (!base || base.startsWith("-") || /[\s\0]/.test(base)) throw new Error(`base ${JSON.stringify(base)} is not a usable git revision (no whitespace, must not start with "-").`);
  const [baseParsed, headParsed] = await Promise.all([`${base}^{commit}`, "HEAD^{commit}"].map((revision) => exec(git, ["rev-parse", "--verify", "--quiet", revision], { cwd: root })));
  const baseSha = baseParsed.stdout.trim();
  const headSha = headParsed.stdout.trim();
  if (baseParsed.code !== 0 || !/^[0-9a-f]{40,64}$/.test(baseSha)) throw new Error(`base ${base} is not a commit in ${root}.`);
  if (headParsed.code !== 0 || !/^[0-9a-f]{40,64}$/.test(headSha)) throw new Error(`HEAD is not a commit in ${root}.`);
  const ancestor = await exec(git, ["merge-base", "--is-ancestor", baseSha, headSha], { cwd: root });
  if (ancestor.code === 1) throw new Error(`base ${base} is not HEAD or one of its ancestors; a base must be an earlier commit of the checked-out history.`);
  if (ancestor.code !== 0) throw new Error(`could not check that base ${base} is an ancestor of HEAD: ${(ancestor.stderr || ancestor.stdout).trim()}`);
  return { baseSha, headSha };
}

/**
 * 커밋된 변경(baseSha→headSha)을 collectChanges와 같은 모양으로 모은다. 작업 트리가 headSha와 같은 파일만 받는다: 그래야 reviewer가 보는 diff가
 * 기록하는 blob(작업 트리 내용)의 HEAD 기준 변경 전부이고, 기준을 골라 변경 일부(예: HEAD의 수정을 기준 값으로 되돌린 부분)를 가리지 못한다.
 * 작업 트리가 HEAD와 다르면(수정·삭제·추적 안 한 새 파일) 거절한다. git이 무시하는 새 파일은 collectChanges처럼 변경으로 보지 않는다.
 * reviewer가 보는 본문은 모두 고정한 커밋의 git 객체에서 만들고(수정·삭제는 객체끼리의 diff, 새 파일은 객체 내용), 작업 트리 내용은 한 번만 읽어
 * 그 blob이 headSha의 blob과 같을 때만 사본·기록에 쓴다. 게이트(collectChanges·decideGate)는 건드리지 않는다.
 */
export async function collectChangesSince(exec: Exec, git: string, root: string, paths: string[], range: BaseRange): Promise<{ changed: ChangedFile[]; unchanged: string[] }> {
  const { baseSha, headSha } = range;
  const changed: ChangedFile[] = [];
  const unchanged: string[] = [];
  const physicalRoot = realpathSync(root);
  for (const path of paths) {
    const [head, base] = await Promise.all([headSha, baseSha].map(async (revision) => {
      const result = await exec(git, ["--literal-pathspecs", "ls-tree", "-z", revision, "--", path], { cwd: root });
      if (result.code !== 0) throw new CrossReviewRefusal(`Cannot read the committed entry for ${path}.`);
      const row = /^(100644|100755|120000) blob ([0-9a-f]+)\t/.exec(result.stdout);
      if (result.stdout && !row) throw new CrossReviewRefusal(`${path} is not a regular file or symlink in the reviewed commit.`);
      return row;
    }));
    const inHead = head?.[2], inBase = base?.[2];
    const symlink = head?.[1] === "120000" ? true : undefined;
    const ignored = !inHead && (await exec(git, ["check-ignore", "-q", "--", path], { cwd: root })).code === 0;
    // An ignored worktree entry is not a committed change, but the base-to-HEAD deletion still is.
    const content = ignored ? null : readRoundEntry(physicalRoot, path, !!symlink);
    const blob = content === null ? DELETED_BLOB : symlink ? rawBlobId(content, inHead!) : await hashBytes(exec, git, root, path, content);
    if (blob !== (inHead ?? DELETED_BLOB)) throw new Error(`${path} has uncommitted or untracked content (the working tree differs from HEAD); a base review covers committed content only. Commit it first, or review without base.`);
    if (inHead === inBase && head?.[1] === base?.[1]) { unchanged.push(path); continue; }
    const kind: ChangedFile["status"] = !inHead ? "deleted" : !inBase ? "added" : "modified";
    if (content && kind === "added") {
      const shown = await exec(git, ["cat-file", "blob", inHead], { cwd: root });
      if (shown.code !== 0) throw new Error(`git cat-file blob ${inHead} failed for ${path}: ${(shown.stderr || shown.stdout).trim()}`);
      const numstat = await exec(git, ["--literal-pathspecs", "diff", "--numstat", baseSha, headSha, "--", path], { cwd: root });
      if (numstat.code !== 0) throw new Error(`git diff --numstat failed for ${path}: ${(numstat.stderr || numstat.stdout).trim()}`);
      const binary = numstat.stdout.startsWith("-\t-\t");
      const text = binary ? "" : shown.stdout.replace(/^\uFEFF/, "");
      changed.push({ path, status: kind, blob, binary, symlink, changedLines: binary ? [] : markBlockComments(path, text.replace(/\r\n/g, "\n").split("\n").map((line, index) => ({ line: index + 1, text: line })), text, null), text: binary ? "" : numbered(text), content });
      continue;
    }
    const diff = await exec(git, ["--literal-pathspecs", "diff", baseSha, headSha, "--full-index", "--no-color", "--no-ext-diff", "--no-renames", "--no-textconv", "-U12", "--", path], { cwd: root });
    if (diff.code !== 0) throw new Error(`git diff ${baseSha.slice(0, 12)} ${headSha.slice(0, 12)} failed for ${path}: ${(diff.stderr || diff.stdout).trim()}`);
    const binaryDiff = /^Binary files /m.test(diff.stdout);
    changed.push({ path, status: kind, blob, binary: binaryDiff, symlink, changedLines: binaryDiff ? parseChangedLines(diff.stdout) : await markComments(exec, git, root, path, parseChangedLines(diff.stdout), content === null ? null : content.toString("utf8"), inBase ? `${baseSha}:${path}` : undefined), text: diff.stdout, content });
  }
  return { changed, unchanged };
}

/** 통과가 묶은 입력 중 지금 blob이 기록과 다른 것. 지워졌거나 일반 파일이 아니거나 확인하지 못한 입력도 바뀐 것이다. */
export function changedInputs(inputs: readonly CrossReviewFile[], now: ReadonlyMap<string, string>): { path: string; state: string }[] {
  return inputs.filter(({ path, blob }) => now.get(path) !== blob).map(({ path }) => {
    const current = now.get(path);
    return { path, state: current === DELETED_BLOB ? "deleted" : current === NOT_REGULAR_BLOB ? "no longer a regular file" : current === undefined ? "not checked" : "changed" };
  });
}

/**
 * 의존 입력의 지금 blob. 입력 하나를 열린 handle 하나에 묶어 읽는다: 열 때 O_NOFOLLOW(링크면 거절)·O_NONBLOCK(FIFO가 막지 않게)를 쓰고, 일반
 * 파일인지는 그 fd의 fstat로 보며, blob은 그 fd에서 읽은 바이트를 검토 때와 같은 hashBytes로 낸다. 그래서 확인과 해시 사이에 이름이 링크나
 * 다른 파일로 바뀌어도 바이트를 다시 읽지 않는다. 없으면 "deleted", 링크·디렉터리·읽을 수 없음은 NOT_REGULAR_BLOB이다. 검토 때는 MAX_REFERENCE_FILE_BYTES
 * 이하 일반 파일만 입력으로 묶이므로 그보다 큰 파일은 읽지 않고 기록과 다른 blob("oversize")으로 둔다. 모두 기록한 blob과 다른, 곧 바뀐 입력이다.
 */
export async function currentInputBlobs(exec: Exec, git: string, root: string, paths: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const path of paths) {
    let bytes: Buffer | undefined;
    let fd: number | undefined;
    try {
      fd = openSync(join(root, ...path.split("/")), fsConstants.O_RDONLY | NO_FOLLOW | NON_BLOCK);
      const opened = fstatSync(fd);
      const expected = resolve(root, ...path.split("/"));
      if (!opened.isFile() || (process.platform === "linux" && readlinkSync(`/proc/self/fd/${fd}`) !== expected)) out.set(path, NOT_REGULAR_BLOB);
      else if (opened.size > MAX_REFERENCE_FILE_BYTES) out.set(path, "oversize");
      else bytes = readFileSync(fd);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      out.set(path, code === "ENOENT" || code === "ENOTDIR" ? DELETED_BLOB : NOT_REGULAR_BLOB);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    if (bytes) out.set(path, bytes.length > MAX_REFERENCE_FILE_BYTES ? "oversize"
      : bytes.includes(0) || (isTestFile(path) && !isUtf8(bytes)) || PRIVATE_KEY_BLOCK.test(bytes.toString("utf8")) ? NOT_REGULAR_BLOB
      : await hashBytes(exec, git, root, path, bytes));
  }
  return out;
}

/**
 * 두 내용에서 글자가 달라진 줄(줄 다중집합의 차이). 순서만 바뀐 줄은 나오지 않는다. 통과한 옛 내용과 지금 내용을 비교할 때 commentOnlyEdit이
 * 지시 주석 줄을 찾는 데 쓴다. 옛 내용 쪽 줄은 removed다.
 */
export function changedLinesBetween(before: string, after: string): ChangedLine[] {
  const side = (from: readonly string[], against: readonly string[], removed: boolean): ChangedLine[] => {
    const left = new Map<string, number>();
    for (const text of against) left.set(text, (left.get(text) ?? 0) + 1);
    return from.flatMap((text, index) => {
      const count = left.get(text) ?? 0;
      if (count > 0) { left.set(text, count - 1); return []; }
      return [{ line: index + 1, text: text.replace(/\r$/, ""), ...(removed ? { removed: true } : {}) }];
    });
  };
  const old = before.split("\n");
  const now = after.split("\n");
  return [...side(old, now, true), ...side(now, old, false)];
}

// Missing Git identity never proves publication from a different checkout.
export async function repositoryId(exec: Exec, git: string, root: string): Promise<string | undefined> {
  try {
    const result = await exec(git, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: root });
    const path = result.stdout.trim();
    return result.code === 0 && isAbsolute(path) ? realOf(path) : undefined;
  } catch { return undefined; }
}

/** 넓은 비밀 이름 검사. 경로 어느 조각이든 SECRET_NAME·SECRET_EXTENSION에 걸리거나 ~/.omp/agent 아래면 참이다.
 *  이제 파일 전체에서 개인키 블록을 한 번 더 찾는 안전 검사(holdsKeyBlock)에만 쓴다: 걸려도 키 블록이 없으면 빼지 않으므로 폴더 이름까지 넓게 본다. */
export function secretPath(path: string): boolean {
  const parts = path.replaceAll("\\", "/").toLowerCase().split("/");
  if (parts.some((part) => SECRET_NAME.test(part) || SECRET_EXTENSION.test(part))) return true;
  return parts.some((part, index) => part === ".omp" && parts[index + 1] === "agent");
}

// cross_review가 내용을 절대 보내지 않는 이름: 비밀을 담는 파일 형식·위치(.env*, 키·인증서·상태 파일, id_*, agent.db, 자격 증명 설정, ~/.omp/agent)와
// 값만 가릴 수 없는 자격 증명 저장소(.aws/·.ssh/·.gnupg/·.kube/·.azure/ 아래, 확장자 없는 `credentials`, .pgpass·.htpasswd 같은 저장 파일, .docker/config.json).
// secretPath가 잡는 나머지 이름(credential·secret·password·api-key를 품은 이름, 단독 auth·token)은 이름일 뿐이라 내용을 redactSecrets로 가린 채 심사한다.
const HARD_SECRET_NAME = /^(?:\.env.*|id_[^/\\]*|agent\.db|\.npmrc|\.netrc|\.pypirc|\.git-credentials)$/i;
// 비밀 이름·확장자와 저장 파일 이름은 마지막 경로 조각(파일 이름)에서만 본다: `tools/id_mapping/index.ts`나 `src/credentials/provider.ts`처럼
// 이름만 닮은 폴더 아래 구현 파일은 제외하지 않는다(2026-10-30 사용자 결정). 자격 증명 폴더와 ~/.omp/agent는 위치로 막는다.
const HARD_SECRET_FILE = /^(?:credentials|kubeconfig|\.pgpass|\.htpasswd|\.dockercfg|\.s3cfg|\.boto|\.vault-token)$/i;
const HARD_SECRET_DIR: Record<string, true> = { ".aws": true, ".ssh": true, ".gnupg": true, ".kube": true, ".azure": true };

/** 정책상 심사할 수 없는 경로인가: 어떤 심사 라운드도 이 파일에 통과를 줄 수 없다. */
export function hardSecretPath(path: string): boolean {
  const parts = path.replaceAll("\\", "/").toLowerCase().split("/");
  const name = parts[parts.length - 1];
  if (HARD_SECRET_NAME.test(name) || SECRET_EXTENSION.test(name) || HARD_SECRET_FILE.test(name) || parts.some((part) => Object.hasOwn(HARD_SECRET_DIR, part))) return true;
  return parts.some((part, index) => (part === ".omp" && parts[index + 1] === "agent") || (part === ".docker" && parts[index + 1] === "config.json"));
}

export const POLICY_SKIP_REASON = "cannot be reviewed by policy (secret-bearing file name, type or location); it is never sent and is NOT covered by any pass";

/** 정책상 심사할 수 없는 파일을 알리는 다음 단계 안내. 같은 파일에 심사 라운드를 더 돌려도 통과가 나오지 않는다는 점을 먼저 말한다. */
export function policyGuidance(paths: readonly string[]): string {
  return `${paths.join(", ")} cannot be reviewed by policy: files named .env*, id_*, agent.db, .npmrc/.netrc/.pypirc/.git-credentials, credential stores (.aws/, .ssh/, .gnupg/, .kube/, .azure/, a bare "credentials" file, .pgpass, .htpasswd), key/certificate types (.pem .key .p12 ...) and anything under ~/.omp/agent are never sent to a reviewer, so no review round can give them a pass. Do not run more rounds for them: rename or move the file out of that name or location, leave it out of the commit, or use a waiver only on the user's explicit instruction (git_finalize crossReviewWaiver).`;
}

// skim의 SECRET_CONTENT는 이름 뒤에 값이 바로 오는 `apiKey: x`·`password = x` 모양만 잡는다. JSON처럼 이름에 따옴표가 붙은
// `"password": "x"`는 놓치므로 그 모양을 더한다. 값만 지우고 파일은 계속 심사한다: `apiKey: ctx.resolver(..)` 같은 평범한 코드가
// 걸렸다고 파일 전체를 빼면 그 파일은 통과를 받을 수 없어 게이트가 영영 막힌다(실제 심사 중 확인).
const SECRET_REDACT = new RegExp(SECRET_CONTENT.source, "gi");
// 이름 뒤에 식별자 문자가 더 붙은 변수(`password2`, `apiKeyOld`)도 잡는다. 과하게 가리는 쪽은 심사 품질만 조금 떨어뜨리고 누출은 아니다.
// 따옴표 값은 이스케이프된 따옴표(`"a\"b"`)까지 한 값으로 본다: 첫 `\"`에서 끊으면 값의 뒷부분이 그대로 남는다.
const STRING_VALUE = String.raw`"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'`;
const QUOTED_SECRET = new RegExp(String.raw`(["']?)(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|private[_-]?key)\w*\1\s*[:=]\s*(?:${STRING_VALUE}|[^"'\s,}]+)`, "gi");
// 단독 token·secret으로 끝나는 키(`token`, `authToken`, `aws_session_token`, `secret`, `aws_secret_access_key`, `secretKey`)는 평범한 코드에도 많아
// 값이 문자열 리터럴일 때(JSON·YAML·따옴표 값)와, 줄 머리의 `key = value`/`key: value` 한 단어가 줄 끝까지 이어질 때(INI·YAML·.env 모양)만 가린다.
// `const token = await login()`·`token: string;` 같은 코드는 남긴다(줄 끝 `;`가 없는 `token: string`도 타입 이름이면 남긴다). 키 앞부분은 길이를 제한해 긴 단어에서 정규식이 느려지지 않게 한다.
const TOKEN_KEY = String.raw`[\w.-]{0,40}?(?:token|secret(?:[_-]?(?:access[_-]?)?key)?)`;
const QUOTED_TOKEN = new RegExp(String.raw`(["']?)${TOKEN_KEY}\1\s*[:=]\s*(?:${STRING_VALUE})`, "gi");
// 줄 머리 앞에는 심사 본문이 붙이는 `12: `(전체 파일)와 diff 표식(`+`·`-`)이 올 수 있다. 공백 반복이 겹치지 않게 표식 뒤 공백은 표식과 묶는다.
const TYPE_WORD = String.raw`(?:string|number|bigint|symbol|boolean|any|unknown|never|object|void|null|undefined|true|false)`;
const LINE_TOKEN = new RegExp(String.raw`^((?:\d+:)?[ \t]*(?:[+\-][ \t]*)?)(?:export[ \t]+)?["']?${TOKEN_KEY}["']?[ \t]*[:=][ \t]*(?!${TYPE_WORD}[ \t]*,?[ \t]*$)[^\s"',;]+(?=[ \t]*,?[ \t]*$)`, "gim");
const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;

/** 비밀로 보이는 값을 `[REDACTED]`로 바꾼다. 개인키 블록은 값만 가릴 수 없어 blocked로 돌려주며 호출자가 그 파일을 뺀다. */
export function redactSecrets(text: string): { text: string; count: number; blocked: boolean } {
  if (PRIVATE_KEY_BLOCK.test(text)) return { text: "", count: 0, blocked: true };
  let count = 0;
  const swap = () => { count += 1; return "[REDACTED]"; };
  // 따옴표로 감싼 값은 공백이 있어도 통째로 지워야 하므로 skim 패턴(공백 앞까지만 지운다)보다 먼저 적용한다.
  return { text: text.replace(QUOTED_SECRET, swap).replace(QUOTED_TOKEN, swap).replace(LINE_TOKEN, (_match: string, prefix: string) => { count += 1; return `${prefix}[REDACTED]`; }).replace(SECRET_REDACT, swap), count, blocked: false };
}
/**
 * 한 라운드의 의존 입력과 참고를 합친 맥락 예산(UTF-8 바이트, 2026-11-03). 예전 상한(입력 100 KiB + 참고 100 KiB)과 같은 합계라 나눈 호출마다 싣는 공통 부분의
 * 최대 크기는 그대로다. 입력(통과에 묶이는 계약)을 먼저 싣고 참고가 남은 예산을 쓴다. 한 파일도 이 예산까지 실을 수 있다: 예전 파일당 64 KiB 상한은
 * 합계보다 작아 자리가 남아도 90~250 KB 호출부·계약 파일을 뺐다(세션 기록 26건).
 */
export const MAX_CONTEXT_TOTAL_BYTES = 200 * 1024;
export const MAX_REFERENCE_FILE_BYTES = MAX_CONTEXT_TOTAL_BYTES;

export interface ReferenceEntry { path: string; blob: string; bytes: number; redacted?: number; text: string; content: Buffer }
export const PRECHECK_READ_LIMIT = 4 * 1024 * 1024;

interface SnapshotEntry { path: string; blob: string; file: string | null }

export function writeSnapshot(dir: string, entries: { path: string; blob: string; content: Buffer | null }[]): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const manifest: SnapshotEntry[] = entries.map((entry, index) => {
    if (entry.content === null) return { path: entry.path, blob: entry.blob, file: null };
    writeFileSync(join(dir, `f${index}`), entry.content, { mode: 0o600 });
    return { path: entry.path, blob: entry.blob, file: `f${index}` };
  });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest), { mode: 0o600 });
}

export function readSnapshot(dir: string): Map<string, { blob: string; file: string | null }> {
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as SnapshotEntry[];
  return new Map(manifest.map((entry) => [entry.path, { blob: entry.blob, file: entry.file ? join(dir, entry.file) : null }]));
}

/** 이어지는 라운드용: 직전 라운드 사본과 지금 내용(이미 읽은 바이트, stdin)의 통합 diff. 머리말은 읽을 수 있는 경로로 바꾼다. */
export async function deltaDiff(exec: Exec, git: string, root: string, path: string, before: Buffer, current: Buffer, label = "previous-round snapshot"): Promise<string> {
  const scratch = mkdtempSync(join(tmpdir(), "cross-review-delta-"));
  try {
    const copy = join(scratch, "before");
    writeFileSync(copy, before, { mode: 0o600 });
    const result = await exec(git, ["diff", "--no-index", "--no-color", "--no-ext-diff", "-U12", "--", copy, "-"], { cwd: root, stdin: current });
    if (result.code !== 0 && result.code !== 1) throw new Error(`git diff --no-index failed for ${path}: ${(result.stderr || "").trim()}`);
    const body = result.stdout.slice(Math.max(0, result.stdout.indexOf("\n@@")) + 1);
    return `--- a/${path} (${label})\n+++ b/${path} (current)\n${body}`;
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

/** Files shorter than this (lines of the previously reviewed version) are exempt from the rewrite guard. */
export const REWRITE_MIN_LINES = 40;

/**
 * 2026-12-09 M2 measure: the lines of the previously reviewed version a later round changed or removed, counted as the "-"
 * lines of the line diff from that round's snapshot to the current content, against that version's line count. Undefined
 * for a version under REWRITE_MIN_LINES lines.
 */
export async function rewrittenShare(exec: Exec, git: string, root: string, path: string, before: Buffer, current: Buffer): Promise<{ removed: number; lines: number } | undefined> {
  const text = before.toString("utf8");
  const lines = text ? text.split("\n").length - (text.endsWith("\n") ? 1 : 0) : 0;
  if (lines < REWRITE_MIN_LINES) return undefined;
  // The first two lines are the file headers deltaDiff writes; every later "-" line is a removed or changed old line.
  const removed = (await deltaDiff(exec, git, root, path, before, current)).split("\n").slice(2).filter((line) => line.startsWith("-")).length;
  return { removed, lines };
}
export const tooLarge = (noun: string) => `above the per-file ${noun} limit (${noun === "precheck" ? PRECHECK_READ_LIMIT : MAX_REFERENCE_FILE_BYTES} bytes)`;

/** readReferenceFile 결과: 검증된 바이트 또는 싣지 않는 이유. */
export type ReferenceRead = { content: Buffer } | { skip: string };

/**
 * 참고 파일 한 개를 열린 handle 하나에 묶어 읽는다. 열 때 POSIX O_NOFOLLOW(마지막 성분이 링크면 거절)·O_NONBLOCK(FIFO가 읽기를
 * 막지 않게)를 쓰고, 읽은 바이트를 받기 전에 커널이 그 fd에 대해 알려 주는 경로(/proc/self/fd/<fd>)가 고정한 정식 루트 + 요청
 * 경로와 정확히 같은지 본다. 이름을 다시 풀어 비교하는 방식이 아니므로 열기 전후에 상위 디렉터리·루트·파일을 바꿔치기해도
 * (되돌리는 ABA 포함) fd가 실제로 가리키는 경로는 속일 수 없고, 다르거나 "(deleted)"면 바이트를 버린다. Node·Bun에는 Windows/macOS의
 * fd 최종 경로 API가 없어 Linux(WSL 포함) 밖에서는 참고 파일을 읽지 않고 이유를 돌려준다(이름 재검사로 약화하지 않는다).
 * afterRead는 읽은 직후·확인 직전을 가리키는 결정적 경쟁 재현용 시험 훅이다.
 */
export function readReferenceFile(pinnedRoot: string, path: string, afterRead?: () => void, noun: "reference" | "input" | "precheck" = "reference"): ReferenceRead {
  const limit = noun === "precheck" ? PRECHECK_READ_LIMIT : MAX_REFERENCE_FILE_BYTES;
  if (process.platform !== "linux") return { skip: `${noun}s are unsupported on ${process.platform}: race-safe reads need the Linux /proc/self/fd handle path (no Windows/macOS equivalent in Node/Bun); the changed files were still reviewed` };
  const expected = resolve(pinnedRoot, ...path.split("/"));
  let fd: number;
  try {
    fd = openSync(expected, fsConstants.O_RDONLY | NO_FOLLOW | NON_BLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { skip: code === "ELOOP" || code === "EMLINK" ? "symlink (not followed)" : "could not be read" };
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile()) return { skip: "not a regular file (symlinks and directories are excluded)" };
    if (opened.size > BigInt(limit)) return { skip: tooLarge(noun) };
    const buffer = Buffer.allocUnsafe(Number(opened.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > Number(opened.size)) return { skip: "changed while being read (size differs); not sent" };
    afterRead?.();
    let kernelPath: string;
    try { kernelPath = readlinkSync(`/proc/self/fd/${fd}`); } catch { return { skip: "could not verify the opened file's path; not sent" }; }
    if (kernelPath !== expected) return { skip: "opened file is not at the pinned location (symlink, swapped directory or root, or replaced file); not sent" };
    if (fstatSync(fd, { bigint: true }).size !== BigInt(length)) return { skip: "changed while being read (size differs); not sent" };
    return { content: Buffer.from(buffer.subarray(0, length)) };
  } finally {
    closeSync(fd);
  }
}
