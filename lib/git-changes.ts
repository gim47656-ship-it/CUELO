import { execFile } from "child_process";
import fs from "fs";
import path from "path";
import { promisify } from "util";
import { TEXT_PREVIEW_MAX_BYTES } from "./file-types";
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
const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 10_000;
const GIT_STATUS_MAX_BUFFER = 8 * 1024 * 1024;

async function git(
  executor: GitExecutor,
  cwd: string,
  args: string[],
  maxBuffer = GIT_STATUS_MAX_BUFFER,
): Promise<string> {
  const { stdout } = await execFileAsync(executor.command, args, {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer,
    env: { ...process.env, LC_ALL: "C" },
  });
  return stdout;
}

async function findRepositoryRoot(executor: GitExecutor, cwd: string): Promise<string | null> {
  try {
    // Windows git은 `D:/repo`를 돌려준다. 호출자가 비교하는 POSIX 경로로 되돌린다.
    const root = executor.toPosix((await git(executor, cwd, ["rev-parse", "--show-toplevel"])).trim());
    return root || null;
  } catch {
    return null;
  }
}

/** 첫 커밋 전에만 참이다. 다른 Git 실패(exit 128, timeout 등)는 첫 커밋 사례가 아니다. */
async function isUnbornHead(executor: GitExecutor, repositoryRoot: string): Promise<boolean> {
  try {
    await git(executor, repositoryRoot, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    return false;
  } catch (error) {
    return (error as { code?: unknown }).code === 1;
  }
}

/** HEAD와의 diff. 첫 커밋 전에는 빈 tree가 그 자리를 대신한다. HEAD가 있으면 git 호출은 한 번이다. */
async function diffAgainstHead(
  executor: GitExecutor,
  repositoryRoot: string,
  args: (base: string) => string[],
  maxBuffer?: number,
): Promise<string> {
  try {
    return await git(executor, repositoryRoot, args("HEAD"), maxBuffer);
  } catch (error) {
    if (!await isUnbornHead(executor, repositoryRoot)) throw error;
    // hash 계산만 하고 object는 쓰지 않는다. SHA-1과 SHA-256 저장소의 값이 다르다.
    const emptyTree = (await git(executor, repositoryRoot, ["hash-object", "-t", "tree", "/dev/null"])).trim();
    return git(executor, repositoryRoot, args(emptyTree), maxBuffer);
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
): Promise<GitPorcelainEntry[]> {
  const output = await git(executor, repositoryRoot, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    ...(pathspec && pathspec !== "." ? ["--", pathspec] : []),
  ]);
  return parseGitPorcelainV1(output);
}

async function readTrackedLineStats(
  executor: GitExecutor,
  repositoryRoot: string,
  pathspec: string | undefined,
): Promise<{ additions: number; deletions: number }> {
  if (!pathspec) return { additions: 0, deletions: 0 };
  try {
    const output = await diffAgainstHead(executor, repositoryRoot, (base) => [
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--numstat",
      base,
      "--",
      pathspec,
    ]);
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
    return { additions: 0, deletions: 0 };
  }
}

async function countUntrackedTextLines(filePath: string): Promise<number> {
  try {
    const stat = await fs.promises.lstat(filePath);
    if (!stat.isFile() || stat.size > TEXT_PREVIEW_MAX_BYTES) return 0;
    const content = await fs.promises.readFile(filePath);
    if (hasNullByte(content) || content.length === 0) return 0;
    // LF is a single byte in UTF-8. Count the final unterminated line as well.
    let lines = content[content.length - 1] === 10 ? 0 : 1;
    for (let i = 0; i < content.length; i++) if (content[i] === 10) lines++;
    return lines;
  } catch {
    return 0;
  }
}

/** 파일을 몇 개씩만 비동기로 읽어, 새 파일이 많아도 다른 요청이 사이에 처리되게 한다. */
async function countUntrackedLines(files: GitFileStatus[]): Promise<number> {
  const pending = files.filter((file) => file.status === "untracked").values();
  let total = 0;
  // worker들이 iterator 하나를 나눠 가져 동시에 여는 파일 수가 worker 수를 넘지 않는다.
  await Promise.all(Array.from({ length: UNTRACKED_READ_CONCURRENCY }, async () => {
    for (const file of pending) {
      const lines = await countUntrackedTextLines(file.filePath);
      total += lines;
    }
  }));
  return total;
}

export async function getGitStatus(cwd: string): Promise<GitStatusResponse> {
  const executor = await selectGitExecutor(cwd);
  const repositoryRoot = await findRepositoryRoot(executor, cwd);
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
  const [entries, trackedLineStats] = await Promise.all([
    readStatusEntries(executor, repositoryRoot, pathspec),
    readTrackedLineStats(executor, repositoryRoot, pathspec),
  ]);
  const files = entries.flatMap((entry): GitFileStatus[] => {
    const filePath = path.resolve(repositoryRoot, entry.path);
    if (!isWithinPath(cwd, filePath)) return [];
    const classified = classifyGitStatus(entry);
    return [{
      filePath,
      ...classified,
      indexStatus: entry.indexStatus,
      worktreeStatus: entry.worktreeStatus,
    }];
  });
  const untrackedAdditions = await countUntrackedLines(files);

  return {
    isGitRepository: true,
    repositoryRoot,
    files,
    additions: trackedLineStats.additions + untrackedAdditions,
    deletions: trackedLineStats.deletions,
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
    ], TEXT_PREVIEW_MAX_BYTES * 4);
  } catch {
    return null;
  }
}

export async function getGitFileDiff(cwd: string, filePath: string): Promise<GitFileDiffResponse> {
  const executor = await selectGitExecutor(cwd);
  const repositoryRoot = await findRepositoryRoot(executor, cwd);
  if (!repositoryRoot || !isWithinPath(repositoryRoot, filePath)) return { supported: false };

  const resolvedFilePath = path.resolve(filePath);
  const relativePath = toGitPath(path.relative(repositoryRoot, resolvedFilePath));
  // cwd 밖 파일은 cwd pathspec에 걸리지 않으므로 그때만 저장소 전체를 본다.
  const pathspec = isWithinPath(cwd, resolvedFilePath) ? cwdPathspec(repositoryRoot, cwd) : undefined;
  const entries = await readStatusEntries(executor, repositoryRoot, pathspec);
  const entry = entries.find((candidate) => candidate.path === relativePath);
  if (!entry) return { supported: false };

  const { status } = classifyGitStatus(entry);
  if (status === "deleted") {
    const patch = await createTrackedFilePatch(executor, repositoryRoot, relativePath, entry.originalPath);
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
    patch = await createTrackedFilePatch(executor, repositoryRoot, relativePath, entry.originalPath);
  }

  if (!patch?.includes("\n@@ ")) return { supported: false };
  return { supported: true, status, patch };
}
