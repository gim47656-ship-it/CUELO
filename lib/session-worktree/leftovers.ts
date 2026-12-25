/**
 * 남은 worktree의 커밋하지 않은 파일이 이미 게시됐는지 내용으로 가른다. 읽기 전용이며 아무것도 지우지 않는다.
 * 확인하지 못한 파일은 게시됐다고 보지 않는다.
 */
import { spawn } from "node:child_process";
import { lstat } from "node:fs/promises";
import { join } from "node:path";

/** `published` 모든 변경이 게시본에 있음, `unpublished` 게시되지 않은 변경이나 커밋이 있음, `archive` 게시되지 않은 것이 시안·검증 자료임 */
export type LeftoverKind = "published" | "unpublished" | "archive";
export type LeftoverReview = {
  kind: LeftoverKind;
  /** 파일 수: 게시본과 같은 것, 게시되지 않은 코드·문서, 게시되지 않은 시안·검증 자료 */
  published: number;
  unpublished: number;
  archive: number;
  unmergedCommits: number;
  /** 게시본에 없는 파일(보관 자료 포함) 앞 5개 */
  examples: string[];
};

const ARTIFACT = /\.(?:png|jpe?g|gif|webp|avif|bmp|svg|html?|pdf|mp4|webm|mov|mp3|wav|fig|psd|pptx?|docx?|xlsx?|zip)$|(?:^|\/)(?:mock-?ups?|screenshots?|shots|시안)\//i;
const PATHS_PER_CALL = 200;

function git(cwd: string, args: string[], input?: string): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const child = spawn("git", args, { cwd, timeout: 20_000, stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" } });
  const out: Buffer[] = [], err: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
  child.on("error", reject);
  child.stdin.on("error", () => { /* 종료 코드가 원인을 말한다 */ });
  child.on("close", (code) => code === 0 ? resolve(Buffer.concat(out).toString("utf8"))
    : reject(new Error(`git ${args[0]} exited ${code}: ${Buffer.concat(err).toString("utf8").trim()}`)));
  child.stdin.end(input ?? "");
  return promise;
}

/** `:<옛 모드> <새 모드> <옛 blob> <새 blob> <상태>\0<경로>\0` 기록에서 경로별 게시 내용(`모드 blob`, 삭제는 `deleted`)을 모은다. */
function addRaw(raw: string, seen: Map<string, Set<string>>): void {
  const fields = raw.split("\0");
  for (let i = 0; i + 1 < fields.length; i++) {
    const match = /:\d{6} (\d{6}) [0-9a-f]+ ([0-9a-f]+) ([A-Z])$/.exec(fields[i]!);
    if (!match) continue;
    const path = fields[++i]!;
    let states = seen.get(path);
    if (!states) seen.set(path, (states = new Set()));
    states.add(match[3] === "D" ? "deleted" : `${match[1]} ${match[2]}`);
  }
}

/** 지금 worktree 파일의 상태를 게시 기록과 같은 꼴로 적는다. 일반 파일이 아니면(링크, 안긴 저장소) 견주지 않는다. */
async function currentStates(tree: string, paths: readonly string[]): Promise<Map<string, string>> {
  const states = new Map<string, string>();
  const files: { path: string; mode: string }[] = [];
  for (const path of paths) {
    try {
      const info = await lstat(join(tree, path));
      // 줄 단위 입력이라 줄바꿈이 든 이름은 견주지 못한다.
      if (info.isFile() && !path.includes("\n")) files.push({ path, mode: info.mode & 0o100 ? "100755" : "100644" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      states.set(path, "deleted");
    }
  }
  if (files.length) {
    const hashes = (await git(tree, ["hash-object", "--stdin-paths"], files.map((f) => `${f.path}\n`).join(""))).trim().split("\n");
    files.forEach((f, i) => states.set(f.path, `${f.mode} ${hashes[i]}`));
  }
  return states;
}

/**
 * `target`(예: `refs/remotes/origin/main`)은 받아 둔 게시본이다. fetch하지 않는다. 게시본의 지금 내용과 같거나, 이 worktree가 갈라진
 * 뒤 게시된 적이 있는 내용이면 게시된 것으로 본다(다른 worktree에서 가져가 게시한 뒤 main이 더 나아간 경우).
 */
export async function reviewLeftovers(tree: string, target: string): Promise<LeftoverReview> {
  // 스테이징해 지우고 다시 만든 파일은 두 줄로 나온다.
  const paths = [...new Set((await git(tree, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]))
    .split("\0").filter(Boolean).map((record) => record.slice(3)))];
  const base = (await git(tree, ["merge-base", "HEAD", target])).trim();
  const unmergedCommits = Number((await git(tree, ["rev-list", "--count", `${target}..HEAD`])).trim());
  const seen = new Map<string, Set<string>>();
  for (let at = 0; at < paths.length; at += PATHS_PER_CALL) {
    const some = paths.slice(at, at + PATHS_PER_CALL);
    addRaw(await git(tree, ["--literal-pathspecs", "log", "--format=", "--raw", "--no-abbrev", "--no-renames", "-m", "-z", `${base}..${target}`, "--", ...some]), seen);
    // 갈라지기 전 그대로인 파일도 게시본의 지금 내용이면 같다.
    for (const row of (await git(tree, ["--literal-pathspecs", "ls-tree", "-r", "-z", target, "--", ...some])).split("\0")) {
      const match = /^(\d{6}) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(row);
      if (!match) continue;
      const states = seen.get(match[3]!);
      const state = `${match[1]} ${match[2]}`;
      if (states) states.add(state);
      else seen.set(match[3]!, new Set([state]));
    }
  }
  const current = await currentStates(tree, paths);
  // 스테이징한 내용은 작업 파일과 다를 수 있다. 되돌리면 잃는 것은 둘 다이므로 색인에 든 내용도 게시됐는지 본다.
  const staged = new Map<string, Set<string>>();
  addRaw(await git(tree, ["diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "-z"]), staged);
  const missing: string[] = [];
  for (const path of paths) {
    // 게시본에도 기록에도 없는 경로를 지운 것은 잃을 내용이 없다.
    const landed = (state: string | undefined) => state !== undefined && (seen.get(path)?.has(state) ?? state === "deleted");
    if (!landed(current.get(path)) || ![...staged.get(path) ?? []].every(landed)) missing.push(path);
  }
  const archive = missing.filter((path) => ARTIFACT.test(path)).length;
  const unpublished = missing.length - archive;
  return {
    // 시안 묶음에는 설명·생성 스크립트가 몇 개 섞이므로 많은 쪽으로 정하고, 두 수를 함께 보인다.
    kind: unmergedCommits > 0 || unpublished > archive ? "unpublished" : archive > 0 ? "archive" : "published",
    published: paths.length - missing.length, unpublished, archive, unmergedCommits, examples: missing.slice(0, 5),
  };
}
