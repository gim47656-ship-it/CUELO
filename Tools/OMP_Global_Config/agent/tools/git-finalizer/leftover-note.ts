import { execFile, spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const PATHS_PER_CALL = 200;
const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };

function hash(cwd: string, paths: string[], signal: AbortSignal): Promise<string[]> {
  const { promise, resolve, reject } = Promise.withResolvers<string[]>();
  const child = spawn("git", ["hash-object", "--stdin-paths"], { cwd, env, signal, stdio: ["pipe", "pipe", "ignore"] });
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.on("error", reject);
  child.stdin.on("error", () => { /* the exit code reports it */ });
  child.on("close", (code) => code === 0 ? resolve(out.trim().split("\n")) : reject(new Error(`git hash-object exited ${code}`)));
  child.stdin.end(paths.map((path) => `${path}\n`).join(""));
  return promise;
}

/**
 * 방금 게시한 파일과 똑같은 내용을 커밋하지 않은 채 들고 있는 다른 worktree를 알린다. 다른 worktree의 작업을 가져와 게시하면
 * 원본에 이미 반영된 파일이 남아 「정리할 수 없는 변경」으로 쌓였다(2026-12-25 진단). 알리기만 하고 지우거나 되돌리지 않는다.
 * 게시는 이미 끝났으므로 확인하지 못하면 아무 말도 붙이지 않는다.
 */
export async function leftoverNote(root: string, commit: string, files: readonly string[], options: { signal?: AbortSignal } = {}): Promise<string | undefined> {
  const wanted = new Set(files.filter((path) => !path.includes("\n")));
  if (!wanted.size) return;
  const deadline = AbortSignal.timeout(5_000);
  const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
  const git = async (cwd: string, ...args: string[]) => (await exec("git", args, { cwd, env, signal, maxBuffer: 16 << 20 })).stdout;
  try {
    const own = await realpath(root);
    const trees = (await git(root, "worktree", "list", "--porcelain", "-z")).split("\0\0")
      .filter((record) => !/\0(?:bare|prunable)/.test(record))
      .flatMap((record) => /^worktree ([^\0]+)/.exec(record)?.[1] ?? []);
    const published = new Map<string, string>();
    // Only the published paths are listed, in batches: neither the argument list nor the output grows with the repository.
    const paths = [...wanted];
    for (let at = 0; at < paths.length; at += PATHS_PER_CALL) {
      for (const row of (await git(root, "--literal-pathspecs", "ls-tree", "-r", "-z", commit, "--", ...paths.slice(at, at + PATHS_PER_CALL))).split("\0")) {
        const match = /^(\d{6}) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(row);
        if (match) published.set(match[3]!, `${match[1]} ${match[2]}`);
      }
    }
    const rows = await Promise.all(trees.map(async (tree) => {
      if (await realpath(tree).catch(() => own) === own) return;
      const records = (await git(tree, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames")).split("\0").filter(Boolean);
      const changed = [...new Set(records.map((record) => record.slice(3)))];
      // A path staged with one content and holding another has work the file alone does not show.
      const split = new Set(records.filter((record) => /^[^ ?][^ ]/.test(record)).map((record) => record.slice(3)));
      const present: { path: string; mode: string }[] = [], same: string[] = [];
      for (const path of changed.filter((name) => wanted.has(name) && !split.has(name))) {
        const info = await lstat(join(tree, path)).catch((error) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (!info) { if (!published.has(path)) same.push(path); }
        else if (info.isFile()) present.push({ path, mode: info.mode & 0o100 ? "100755" : "100644" });
      }
      const blobs = present.length ? await hash(tree, present.map((file) => file.path), signal) : [];
      present.forEach((file, i) => { if (published.get(file.path) === `${file.mode} ${blobs[i]}`) same.push(file.path); });
      if (!same.length) return;
      const shown = same.slice(0, 3).join(", ") + (same.length > 3 ? ` 외 ${same.length - 3}개` : "");
      const rest = changed.length - same.length;
      return `- ${tree}: 게시한 내용과 같은 파일 ${same.length}개(${shown}), ${rest ? `그 밖의 변경 ${rest}개` : "그 밖의 변경 없음"}`;
    }));
    const notes = rows.filter((row) => row !== undefined);
    if (!notes.length) return;
    return `방금 게시한 내용이 커밋되지 않은 채 남은 worktree가 있다. 지우거나 되돌리지 않았다. 이 작업에서 가져온 원본이면 그 세션이 쓰지 않는지 확인하고 같은 파일만 정리한다. 다른 세션의 worktree면 건드리지 말고 보고한다.\n${notes.join("\n")}`;
  } catch {
    return;
  }
}
