import { execFile } from "child_process";
import fs from "fs";
import path from "path";
import { promisify } from "util";
import { TEXT_PREVIEW_MAX_BYTES } from "./file-types";
import { fileVersion } from "./file-version";
import type {
  GitFileDiffResponse,
  GitFileStatus,
  GitStatusResponse,
} from "./git-types";
import {
  classifyGitStatus,
  parseGitPorcelainV1,
  type GitPorcelainEntry,
} from "./git-status";
import { selectGitExecutor, type GitExecutor } from "./wsl-git";

const UNTRACKED_READ_CONCURRENCY = 8;
const MAX_LINE_COUNTS = 4096;
// Never retain file contents. Git still enumerates changes and every lookup stats the path.
const untrackedCounts = new Map<string, { version: string; lines: number }>();
/** git이 바이너리를 판정할 때 보는 앞부분 크기(바이트). */
const BINARY_PROBE_BYTES = 8000;
const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 10_000;
const GIT_STATUS_MAX_BUFFER = 8 * 1024 * 1024;

async function git(
  executor: GitExecutor,
  cwd: string,
  args: string[],
  maxBuffer = GIT_STATUS_MAX_BUFFER,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const { stdout } = await execFileAsync(executor.command, args, {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer,
    env: { ...process.env, LC_ALL: "C" },
    signal,
  });
  return stdout;
}

async function findRepositoryRoot(executor: GitExecutor, cwd: string, signal?: AbortSignal): Promise<string | null> {
  try {
    // Windows git은 `D:/repo`를 돌려준다. 호출자가 비교하는 POSIX 경로로 되돌린다.
    const output = await git(executor, cwd, ["rev-parse", "--show-toplevel"], undefined, signal);
    return executor.toPosix(output.trim()) || null;
  } catch {
    // 취소는 "저장소 아님"이 아니다.
    signal?.throwIfAborted();
    return null;
  }
}

/** 첫 커밋 전에만 참이다. 다른 Git 실패(exit 128, timeout 등)는 첫 커밋 사례가 아니다. */
async function isUnbornHead(executor: GitExecutor, repositoryRoot: string, signal?: AbortSignal): Promise<boolean> {
  try {
    await git(executor, repositoryRoot, ["rev-parse", "--verify", "--quiet", "HEAD"], undefined, signal);
    return false;
  } catch (error) {
    signal?.throwIfAborted();
    return (error as { code?: unknown }).code === 1;
  }
}

/** HEAD와의 diff. 첫 커밋 전에는 빈 tree가 그 자리를 대신한다. HEAD가 있으면 git 호출은 한 번이다. */
async function diffAgainstHead(
  executor: GitExecutor,
  repositoryRoot: string,
  args: (base: string) => string[],
  maxBuffer?: number,
  signal?: AbortSignal,
): Promise<string> {
  try {
    return await git(executor, repositoryRoot, args("HEAD"), maxBuffer, signal);
  } catch (error) {
    if (!await isUnbornHead(executor, repositoryRoot, signal)) throw error;
    // hash 계산만 하고 object는 쓰지 않는다. SHA-1과 SHA-256 저장소의 값이 다르다.
    const emptyTree = (await git(executor, repositoryRoot, ["hash-object", "-t", "tree", "/dev/null"], undefined, signal)).trim();
    return git(executor, repositoryRoot, args(emptyTree), maxBuffer, signal);
  }
}

function isWithinPath(parent: string, target: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(target));
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function toGitPath(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

/**
 * 세션 cwd로 좁히는 pathspec. cwd가 저장소 root이면 ".", 하위 디렉터리이면 literal 상대경로다.
 * cwd가 root 밖으로 풀리면(symlink·대소문자 차이) undefined다. 하위 디렉터리 세션이 저장소 전체를
 * 훑지 않게 하려는 것이다. 9p 위 큰 저장소에서는 이 차이가 곧 응답 시간이다.
 */
function cwdPathspec(repositoryRoot: string, cwd: string): string | undefined {
  const relative = toGitPath(path.relative(repositoryRoot, cwd));
  if (relative === "") return ".";
  if (relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) return undefined;
  return `:(literal)${relative}`;
}

async function readStatusEntries(
  executor: GitExecutor,
  repositoryRoot: string,
  pathspec?: string,
  signal?: AbortSignal,
  untrackedFiles: "all" | "no" = "all",
): Promise<GitPorcelainEntry[]> {
  const output = await git(executor, repositoryRoot, [
    "status",
    "--porcelain=v1",
    "-z",
    `--untracked-files=${untrackedFiles}`,
    ...(pathspec && pathspec !== "." ? ["--", pathspec] : []),
  ], undefined, signal);
  return parseGitPorcelainV1(output);
}

/** 추적 파일의 줄 수. 셀 수 없으면 null이다. numstat이 `-`로 주는 바이너리는 셀 대상이 아니다. */
async function readTrackedLineStats(
  executor: GitExecutor,
  repositoryRoot: string,
  pathspec: string | undefined,
  signal?: AbortSignal,
): Promise<{ additions: number; deletions: number } | null> {
  if (!pathspec) return null;
  try {
    const output = await diffAgainstHead(executor, repositoryRoot, (base) => [
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--numstat",
      base,
      "--",
      pathspec,
    ], undefined, signal);
    let additions = 0;
    let deletions = 0;
    for (const line of output.split(/\r?\n/)) {
      if (!line) continue;
      const [added, deleted] = line.split("\t", 2);
      const addedCount = Number(added);
      const deletedCount = Number(deleted);
      if (Number.isInteger(addedCount)) additions += addedCount;
      if (Number.isInteger(deletedCount)) deletions += deletedCount;
    }
    return { additions, deletions };
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

async function startsWithBinaryContent(filePath: string): Promise<boolean> {
  const handle = await fs.promises.open(filePath, "r");
  try {
    const head = Buffer.alloc(BINARY_PROBE_BYTES);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    return hasNullByte(head.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

function countTextLines(content: Buffer): number {
  if (hasNullByte(content) || content.length === 0) return 0;
  // LF is a single byte in UTF-8. Count the final unterminated line as well.
  let lines = content[content.length - 1] === 10 ? 0 : 1;
  for (let i = 0; i < content.length; i++) if (content[i] === 10) lines++;
  return lines;
}

/**
 * 새 파일의 텍스트 줄 수. 바이너리와 symlink는 셀 대상이 아니라 0이다.
 * byte cap을 넘는 텍스트, 읽지 못한 파일, 디렉터리 항목(중첩 저장소)은 셀 수 없어 null이다.
 */
async function countUntrackedTextLines(filePath: string, signal?: AbortSignal): Promise<number | null> {
  try {
    const stat = await fs.promises.lstat(filePath);
    signal?.throwIfAborted();
    if (stat.isSymbolicLink()) return 0;
    if (!stat.isFile()) return null;
    const version = fileVersion(stat);
    const cached = untrackedCounts.get(filePath);
    if (cached?.version === version) return cached.lines;
    // Keep an incomplete count out of the cache so the next read can recover.
    if (stat.size > TEXT_PREVIEW_MAX_BYTES) return await startsWithBinaryContent(filePath) ? 0 : null;
    const content = await fs.promises.readFile(filePath, { signal });
    signal?.throwIfAborted();
    const lines = countTextLines(content);
    if (content.length === stat.size) {
      untrackedCounts.set(filePath, { version, lines });
      if (untrackedCounts.size > MAX_LINE_COUNTS) untrackedCounts.delete(untrackedCounts.keys().next().value!);
    }
    return lines;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

/** 파일을 몇 개씩만 비동기로 읽어, 새 파일이 많아도 다른 요청이 사이에 처리되게 한다. */
async function countUntrackedLines(
  files: GitFileStatus[],
  signal?: AbortSignal,
): Promise<{ additions: number; incomplete: boolean }> {
  const pending = files.filter((file) => file.status === "untracked").values();
  let additions = 0;
  let incomplete = false;
  // worker들이 iterator 하나를 나눠 가져 동시에 여는 파일 수가 worker 수를 넘지 않는다.
  await Promise.all(Array.from({ length: UNTRACKED_READ_CONCURRENCY }, async () => {
    for (const file of pending) {
      signal?.throwIfAborted();
      const lines = await countUntrackedTextLines(file.filePath, signal);
      if (lines === null) incomplete = true;
      else additions += lines;
    }
  }));
  return { additions, incomplete };
}

/** `signal`이 취소되면 git 자식과 남은 파일 읽기를 멈추고 reject한다. */
export async function getGitStatus(cwd: string, signal?: AbortSignal): Promise<GitStatusResponse> {
  signal?.throwIfAborted();
  const executor = await selectGitExecutor(cwd);
  const repositoryRoot = await findRepositoryRoot(executor, cwd, signal);
  if (!repositoryRoot) {
    return {
      isGitRepository: false,
      repositoryRoot: null,
      files: [],
      additions: 0,
      deletions: 0,
    };
  }

  const pathspec = cwdPathspec(repositoryRoot, cwd);
  const [entries, tracked] = await Promise.all([
    readStatusEntries(executor, repositoryRoot, pathspec, signal),
    readTrackedLineStats(executor, repositoryRoot, pathspec, signal),
  ]);
  const files = entries.flatMap((entry): GitFileStatus[] => {
    const filePath = path.resolve(repositoryRoot, entry.path);
    if (!isWithinPath(cwd, filePath)) return [];
    const classified = classifyGitStatus(entry);
    const original = entry.originalPath && path.resolve(repositoryRoot, entry.originalPath);
    return [{
      filePath,
      ...(original && isWithinPath(cwd, original) && { originalFilePath: original }),
      ...classified,
      indexStatus: entry.indexStatus,
      worktreeStatus: entry.worktreeStatus,
    }];
  });
  const untracked = await countUntrackedLines(files, signal);
  signal?.throwIfAborted();

  return {
    isGitRepository: true,
    repositoryRoot,
    files,
    additions: (tracked?.additions ?? 0) + untracked.additions,
    deletions: tracked?.deletions ?? 0,
    ...((!tracked || untracked.incomplete) && { lineStatsIncomplete: true }),
  };
}

function hasNullByte(content: Buffer): boolean {
  return content.includes(0);
}

function createAddedFilePatch(gitPath: string, content: string): string {
  const hasTrailingNewline = content.endsWith("\n");
  const lines = content.split("\n");
  if (hasTrailingNewline) lines.pop();
  const body = lines.map((line) => `+${line}`).join("\n");
  const noNewlineMarker = !hasTrailingNewline && lines.length > 0
    ? "\n\\ No newline at end of file"
    : "";
  return [
    `diff --git a/${gitPath} b/${gitPath}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${gitPath}`,
    `@@ -0,0 +1,${lines.length} @@`,
    `${body}${noNewlineMarker}`,
  ].join("\n");
}

async function createTrackedFilePatch(
  executor: GitExecutor,
  repositoryRoot: string,
  relativePath: string,
  originalPath?: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const paths = originalPath && originalPath !== relativePath
    ? [originalPath, relativePath]
    : [relativePath];
  try {
    return await diffAgainstHead(executor, repositoryRoot, (base) => [
      // Both paths came from status. A route such as [id] must not match its sibling i.
      "--literal-pathspecs",
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--unified=3",
      base,
      "--",
      ...paths,
    ], TEXT_PREVIEW_MAX_BYTES * 4, signal);
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

type DiffView = "status" | "worktree";

/**
 * 파일 하나의 status. 먼저 그 경로만 묻는다. 경로를 좁히면 Git은 rename의 양쪽을 짝짓지 못해
 * 대상은 추가, 원본은 삭제로 보고한다. 그런 상태일 때만 cwd 범위의 추적 파일을 다시 본다.
 * rename 판정에는 untracked 파일이 쓰이지 않으므로 무관한 새 파일은 훑지 않는다.
 */
async function findStatusEntry(
  executor: GitExecutor,
  repositoryRoot: string,
  cwd: string,
  relativePath: string,
  view: DiffView,
  signal?: AbortSignal,
): Promise<GitPorcelainEntry | undefined> {
  if (!relativePath) return undefined;
  const own = (await readStatusEntries(executor, repositoryRoot, `:(literal)${relativePath}`, signal))
    .filter((candidate) => candidate.path === relativePath);
  // After a staged deletion Git may also report a new file at the same path.
  // A file viewer reads that new copy; the deletion row still compares against HEAD.
  const untracked = own.find((candidate) => candidate.indexStatus === "?");
  if (view === "worktree" && untracked) return untracked;
  if (!own.some((candidate) => /[ADRC]/.test(candidate.indexStatus + candidate.worktreeStatus))) return own[0];

  // cwd 밖 파일은 cwd pathspec에 걸리지 않으므로 그때만 저장소 전체를 본다.
  const scope = isWithinPath(cwd, path.resolve(repositoryRoot, relativePath)) ? cwdPathspec(repositoryRoot, cwd) : undefined;
  const tracked = await readStatusEntries(executor, repositoryRoot, scope, signal, "no");
  // rename 원본 자리에 다시 생긴 파일은 추적 목록에 없고 untracked로만 남는다.
  return tracked.find((candidate) => candidate.path === relativePath) ?? untracked;
}

export async function getGitFileDiff(cwd: string, filePath: string, signal?: AbortSignal, view: DiffView = "status"): Promise<GitFileDiffResponse> {
  signal?.throwIfAborted();
  const executor = await selectGitExecutor(cwd);
  const repositoryRoot = await findRepositoryRoot(executor, cwd, signal);
  if (!repositoryRoot || !isWithinPath(repositoryRoot, filePath)) return { supported: false };

  const resolvedFilePath = path.resolve(filePath);
  const relativePath = toGitPath(path.relative(repositoryRoot, resolvedFilePath));
  const entry = await findStatusEntry(executor, repositoryRoot, cwd, relativePath, view, signal);
  signal?.throwIfAborted();
  if (!entry) return { supported: false };

  const { status } = classifyGitStatus(entry);
  if (status === "deleted") {
    const patch = await createTrackedFilePatch(executor, repositoryRoot, relativePath, entry.originalPath, signal);
    if (!patch?.includes("\n@@ ")) return { supported: false };
    return { supported: true, status, patch };
  }

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolvedFilePath);
  } catch {
    return { supported: false };
  }
  if (!stat.isFile() || stat.size > TEXT_PREVIEW_MAX_BYTES) return { supported: false };

  const currentBuffer = fs.readFileSync(resolvedFilePath);
  if (hasNullByte(currentBuffer)) return { supported: false };
  const newContent = currentBuffer.toString("utf8");

  let patch: string | null;
  if (status === "untracked") {
    // 빈 파일은 text hunk가 없다. tracked 빈 파일의 git diff와 같게 처리한다.
    patch = newContent ? createAddedFilePatch(relativePath, newContent) : null;
  } else {
    patch = await createTrackedFilePatch(executor, repositoryRoot, relativePath, entry.originalPath, signal);
  }

  if (!patch?.includes("\n@@ ")) return { supported: false };
  return { supported: true, status, patch };
}
