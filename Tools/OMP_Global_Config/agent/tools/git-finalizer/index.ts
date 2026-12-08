import type { CustomTool, CustomToolFactory } from "@oh-my-pi/pi-coding-agent";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { collectSessionRuns } from "../../extensions/cross-review";
import { CrossReviewRefusal, currentBlobs, ledgerPath, resolveRepoTargets, runGate, spawnExec } from "../../extensions/lib/cross-review";
import { FinalizeChecksRefusal, finalizeChecksNote, runFinalizeChecks, type FinalizeChecksResult } from "../../extensions/lib/finalize-checks";
import { SlopGateRefusal, mergeGateBlobs, runSlopGate, slopLedgerPath } from "../../extensions/lib/slop-gate";
import { vmAfterPublishJob, type StartVmJob } from "../vm-build/hint";
import { vmHandoffNote } from "./vm-handoff-note";
import { integrateTool, reattachRetiredBranch } from "./integrate";
import { PublicationRefusal, publicationRefusalResult } from "./refusal";
import { syncBehindUpstream } from "./sync-upstream";
import { hasPosixGitdirWorktree, isWindowsDrivePath, selectGitExecutor, usesWindowsDriveRepo, windowsPathToPosix } from "./wsl-git";
import { acceptWaiver, type AuthorizeWaiver } from "./waiver-origin";

export { hasPosixGitdirWorktree };
/** 도구 로더가 넘기는 API. 한 factory가 git_finalize와 git_integrate를 함께 등록한다. */
export type ToolApi = Parameters<CustomToolFactory>[0];
type ProtectPublication = (reason: string) => Promise<void>;
type StartBackgroundJob = (label: string, run: (signal: AbortSignal, protect: ProtectPublication) => Promise<{ text: string; details: unknown }>) => string;
const runningFinalizes = new Map<string, string>();
function refuseRunningFinalize(root: string, tool = "git_finalize") {
  const id = runningFinalizes.get(pathKey(resolve(root)));
  if (id) throw new PublicationRefusal("lock", `${tool} failed at lock: ${root} already has a running git_finalize job (${id}). Wait for its result.`);
}

interface FinalizerResult {
  ok: boolean;
  stage: string;
  error?: string;
  refusedBy?: string;
  commitSha?: string;
  remote?: string;
  upstreamRef?: string;
  resumedPush?: boolean;
  outsideCwdReason?: string;
  leftoverScope?: string;
  leftoverTotal?: number;
  leftoverFiles?: string[];
  repositoryRoot?: string;
  repositoryFiles?: string[];
  target?: { branch: string; remote: string; upstreamRef: string; commonDir: string };
}

/**
 * A session branch (`wt/<topic>`) pushed to its own remote name is not published: git_integrate runs the
 * repository checks on the rebased range before anything reaches the target branch (2026-11-29 user decision,
 * to stop running the same heavy checks twice per change on the PC). Any other target keeps the checks here.
 */
export function checksDeferredToIntegrate(target: FinalizerResult["target"]): boolean {
  return Boolean(target && target.branch.startsWith("wt/") && target.upstreamRef === `refs/heads/${target.branch}`);
}

/**
 * Paths the push carries in already-committed history: the tree difference from the target's remote-tracking ref,
 * or every tracked path when the target has none yet. Deferred session commits are therefore checked by whichever
 * later git_finalize publishes them, not only by the files of that last call.
 */
async function unpublishedPaths(exec: Exec, git: string, root: string, target: NonNullable<FinalizerResult["target"]>): Promise<string[]> {
  const tracking = `refs/remotes/${target.remote}/${target.upstreamRef.slice("refs/heads/".length)}`;
  const known = (await exec(git, ["rev-parse", "--verify", "-q", `${tracking}^{commit}`], { cwd: root })).code === 0;
  const args = known ? ["diff", "--name-only", "-z", "--no-renames", tracking, "HEAD", "--"] : ["ls-files", "-z"];
  const result = await exec(git, args, { cwd: root });
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr?.trim() || `exit ${result.code}`}`);
  return result.stdout.split("\0").filter(Boolean);
}

const scriptPath = fileURLToPath(new URL("./finalizer.ps1", import.meta.url));
const syncCheckoutPath = fileURLToPath(new URL("./sync-checkout.ts", import.meta.url));
const memorySyncScript = "Tools/OMP_Global_Config/memory-sync/sync.ts";
const memoryTransport = "Tools/OMP_Global_Config/memory-sync/memories.jsonl";
const pathKey = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
const shellArg = (value: string) => /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

type Exec = (command: string, args: string[], options: { cwd: string }) => Promise<{ code: number; stdout: string; stderr?: string }>;

/**
 * 기억 PC 간 동기화의 export를 커밋 경로에 붙인다. 원래 hook은 손으로 돌리는 export.ps1 끝뿐이라
 * 평소 커밋·배포로는 한 번도 내보내지지 않았다(2026-10-02). 같은 저장소 커밋이면 먼저 export하고,
 * 바뀐 transport 파일을 커밋 목록에 더한다. 실패는 커밋을 막지 않고 결과 문구로 알린다.
 */
async function exportMemories(cwd: string, files: string[], exec: Exec): Promise<{ file?: string; note?: string }> {
  const top = await exec("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { cwd });
  if (top.code !== 0) return {};
  const root = resolve(top.stdout.trim());
  try {
    await access(join(root, ...memorySyncScript.split("/")));
  } catch {
    return {};
  }
  const inRoot = (path: string) => {
    const rel = relative(root, resolve(cwd, path));
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  };
  if (!files.every(inRoot)) return {};
  const transport = relative(cwd, join(root, ...memoryTransport.split("/"))).split(sep).join("/");
  if (transport.startsWith("../")) return { note: "기억 export 생략: 현재 cwd 밖의 파일이라 이 커밋에 넣을 수 없다." };
  if (files.some((file) => pathKey(file.replace(/\\/g, "/")) === pathKey(transport))) return {};
  // sync.ts reaches the mnemopi package through <checkout>/node_modules, which a new linked worktree lacks; the main
  // checkout's copy resolves it. The export argument stays root, so the transport lands in this worktree's commit.
  let scriptRoot = root;
  if (!(await exists(join(root, "node_modules")))) {
    const common = await exec("git", ["-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: root });
    const commonDir = common.code === 0 ? resolve(root, common.stdout.trim()) : "";
    const mainRoot = dirname(commonDir);
    if (basename(commonDir) === ".git" && await exists(join(mainRoot, "node_modules")) && await exists(join(mainRoot, ...memorySyncScript.split("/")))) {
      scriptRoot = mainRoot;
    }
  }
  const exported = await exec("bun", [join(scriptRoot, ...memorySyncScript.split("/")), "export", root], { cwd: root });
  if (exported.code !== 0) {
    // Bun ends a crash with a blank line and its version banner; the cause is the `error: …` (or `…Error: …`) line.
    const lines = (exported.stderr || exported.stdout).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const reason = lines.find((line) => /^(?:error|[A-Za-z]*Error)\b/.test(line))
      ?? lines.findLast((line) => !/^Bun v\d/.test(line)) ?? `exit ${exported.code}`;
    return { note: `기억 export 실패(커밋은 진행): ${reason}` };
  }
  const status = await exec("git", ["-C", root, "status", "--porcelain", "--", memoryTransport], { cwd: root });
  return status.code === 0 && status.stdout.trim() ? { file: transport } : {};
}

// 문서·그림은 HANDOFF 의무의 대상인 소스·설정 변경이 아니다. 목록 밖의 자산(예: 오디오)은 소스로 보고 알림이 날 수 있다(advisory).
const nonSourceFile = /\.(md|markdown|rst|adoc|txt|rtf|pdf|docx?|xlsx?|pptx?|odt|ods|odp|hwpx?|png|jpe?g|gif|svg|webp|ico|bmp|tiff?|avif|heic)$/i;

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * 공개 미러(`.publicignore`와 `.github/workflows/publish-public.yml`)가 있는 저장소에서, 방금 push한 커밋이 미러에 닿는지와
 * 무엇을 기다려야 하는지 알려 준다. 2026-11-03: Main이 비공개 무결성 목록만 바꾼 커밋의 게시 실행을 10분 기다렸고(그런 커밋은
 * 게시·공개 CI가 생기지 않는다) 같은 내용의 10-21 기억이 있었지만 회상되지 않았다. 게시 워크플로처럼
 * `git ls-files -ci --exclude-from=.publicignore`로 비공개 파일을 가르되, 규칙과 경로는 작업 폴더가 아니라 push한
 * 커밋에서 읽는다: 그 커밋의 `.publicignore`, 그 커밋과 부모 커밋 트리(`--with-tree`, 지운 파일은 부모에만 있다). 게시 기준 파일
 * 자체는 워크플로가 건너뛰지 않으므로 늘 공개로 센다. 어느 조회든 실패하면 안내를 빼고 성공 응답은 그대로 둔다.
 */
export async function publicationNote(root: string, commitSha: string, resumedPush: boolean, exec: Exec): Promise<string | undefined> {
  const git = (args: string[]) => exec("git", ["-C", root, ...args], { cwd: root });
  if ((await git(["cat-file", "-e", `${commitSha}:.github/workflows/publish-public.yml`])).code !== 0) return undefined;
  const rules = await git(["show", `${commitSha}:.publicignore`]);
  if (rules.code !== 0) return undefined;
  // 2026-12-01 사용자: 게시 실행이 CHANGELOG의 모델명으로 실패했는데(`CHANGELOG.md:5: model name`) 안내가 게시 실행을 기다리지 말라고 해서
  // 공개 CI만 기다리다 실패를 놓쳤다(「실패했는디?」 「또감지를 못하네」). 공개 CI는 게시가 성공해야 생기므로 비공개 게시 실행을 먼저 본다.
  const origin = await git(["remote", "get-url", "--push", "origin"]);
  const slug = origin.code === 0 ? /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\s*$/.exec(origin.stdout)?.[1] : undefined;
  const repoFlag = slug ? `-R ${slug} ` : "";
  // 2026-12-07 사무실: 공개 CI를 커밋 제목으로 찾던 감시가 끝내 맞추지 못해 공개 CI 실패를 놓쳤다. 공개 제목은 잘리거나
  // 「Sync from private workspace」로 바뀌므로, 게시 실행이 로그에 남기는 공개 커밋(`PUBLIC_COMMIT=`)으로 찾는다.
  const watchOrder = `먼저 비공개 저장소의 'Publish public mirror' 실행을 이 커밋으로 찾아 끝까지 기다린다(\`gh run list ${repoFlag}-w "Publish public mirror" --commit ${commitSha} --json databaseId,status,conclusion\`, 이어서 \`gh run watch <id> ${repoFlag}--exit-status\`). 실패하면 공개 CI를 기다리지 말고 즉시 \`gh run view <id> ${repoFlag}--log-failed\`로 원인을 보고한다. 성공한 뒤에만 공개 미러 CI를 run id로 찾는다. 커밋 제목으로 찾지 말고 게시 실행 로그에서 공개 커밋을 읽는다(\`gh run view <id> ${repoFlag}--log | grep -m1 -oE 'PUBLIC_COMMIT=[^[:space:]]+'\`, 값은 \`<공개 owner/repo>@<sha>\`이고 \`none\`이면 공개 트리가 같아 공개 CI가 생기지 않는다). 이어서 \`gh run list -R <공개 owner/repo> --workflow CI --commit <sha> --json databaseId,status,conclusion\`으로 run id를 얻어 그 Linux 잡만 기다리고(run 전체 완료를 기다리지 않는다), 웹 릴리스는 기다리지 않는다. 배포 판단은 비공개 CI와 공개 CI의 Linux 잡만 본다. macOS(darwin) 잡이 대기·취소·생략돼도 Linux 배포를 막지 않고, 실행된 뒤 실패한 darwin 잡은 보고한다. 게시 실행이 생기지 않으면(경로 필터) deploy-ops 규칙의 「CI 없음」 판정을 따른다.`;
  if (resumedPush) return `공개 미러: 미전송 커밋을 함께 보내 이 커밋만으로는 판정하지 않았다. 공개 파일이 포함됐을 수 있으니 ${watchOrder}`;
  const changed = await git(["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "--root", commitSha]);
  if (changed.code !== 0) return undefined;
  const files = changed.stdout.split("\0").filter(Boolean);
  if (files.length === 0) return undefined;
  // `rev-list --parents`는 커밋과 부모들을 한 줄로 낸다. 조회 실패와 첫 커밋(부모 없음)을 구분한다.
  const lineage = await git(["rev-list", "--parents", "-n", "1", commitSha]);
  if (lineage.code !== 0) return undefined;
  const trees = [commitSha, ...lineage.stdout.trim().split(/\s+/).slice(1, 2)];
  const dir = await mkdtemp(join(tmpdir(), "omp-publication-note-"));
  try {
    const rulesPath = join(dir, "publicignore");
    await writeFile(rulesPath, rules.stdout, "utf8");
    const privateFiles = new Set<string>();
    for (const tree of trees) {
      const ignored = await git(["ls-files", "-z", "-ci", `--exclude-from=${rulesPath}`, `--with-tree=${tree}`, "--", ...files]);
      if (ignored.code !== 0) return undefined;
      for (const file of ignored.stdout.split("\0")) if (file) privateFiles.add(file);
    }
    const publicationInputs = [".publicignore", ".publicdeny", ".github/workflows/publish-public.yml"];
    const publicFiles = files.filter((file) => publicationInputs.includes(file) || !privateFiles.has(file));
    if (publicFiles.length === 0) {
      return "공개 미러: 이 커밋은 비공개 파일만 바꿨다. 게시·공개 CI 실행이 생기지 않으니 기다리지 않는다(배포가 필요하면 앞 커밋의 공개 CI 결과를 그대로 쓴다).";
    }
    return `공개 미러: 공개 파일 ${publicFiles.length}개가 바뀌어 게시 실행이 돌고, 성공하면 공개 미러 CI가 돈다. ${watchOrder}`;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * 프로젝트가 여럿인 저장소에서, HANDOFF가 없던 프로젝트의 첫 코드 커밋이 기록 없이 올라간 일이 두 번 있었다(2026-10-13 확인, rule://docs-handoff).
 * 바꾼 코드 파일에서 저장소 루트(`.git`이 있는 폴더)까지 `HANDOFF.md`가 하나도 없을 때만 결과 문구로 알린다. 커밋은 막지 않는다.
 */
async function missingHandoffNote(cwd: string, files: string[]): Promise<string | undefined> {
  // 폴더 → 그 폴더의 저장소 루트(`.git`이 있는 폴더)와, 그 폴더에서 루트까지 HANDOFF.md가 있는지. 저장소 밖이면 undefined.
  const memo = new Map<string, Promise<{ root: string; handoff: boolean } | undefined>>();
  const scan = (dir: string): Promise<{ root: string; handoff: boolean } | undefined> => {
    let found = memo.get(dir);
    if (!found) {
      found = (async () => {
        const handoff = await exists(join(dir, "HANDOFF.md"));
        if (await exists(join(dir, ".git"))) return { root: dir, handoff };
        const parent = dirname(dir);
        if (parent === dir) return undefined;
        const above = await scan(parent);
        return above && { root: above.root, handoff: handoff || above.handoff };
      })();
      memo.set(dir, found);
    }
    return found;
  };
  const folders = new Set<string>();
  for (const file of files) {
    const path = resolve(cwd, file);
    if (nonSourceFile.test(path)) continue;
    const repo = await scan(dirname(path));
    // `doc/`는 cwd나 요청 문자열이 아니라 대상 저장소 루트 기준 경로로 가린다.
    if (!repo || repo.handoff || relative(repo.root, path).split(sep).includes("doc")) continue;
    folders.add(relative(cwd, dirname(path)).split(sep).join("/") || ".");
  }
  if (folders.size === 0) return undefined;
  const shown = [...folders].slice(0, 3).map((folder) => `\`${folder}\``).join(", ");
  const more = folders.size > 3 ? ` 외 ${folders.size - 3}곳` : "";
  return `HANDOFF 확인: ${shown}${more}에서 저장소 루트까지 HANDOFF.md가 없다. 같은 저장소의 다른 프로젝트가 HANDOFF.md와 doc/history를 쓰고 있고 바꿀 경로가 제한되지 않았으면 rule://docs-handoff대로 작업한 프로젝트 폴더에 HANDOFF.md·doc/README.md·doc/history 기록을 만들어 이어서 커밋한다. 그 관례가 없거나 경로가 정해진 과제면 새로 만들지 않는다(이번 커밋은 그대로 진행됐다).`;
}

function parseResult(stdout: string): FinalizerResult | undefined {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const value = JSON.parse(lines[index]) as FinalizerResult;
      if (value && typeof value.ok === "boolean" && typeof value.stage === "string") return value;
    } catch {
      // PowerShell or Git may emit a non-JSON diagnostic before the final result.
    }
  }
  return undefined;
}

/**
 * WSL에서 Windows 드라이브(`/mnt/<드라이브>/`) 위 저장소는 Linux git이 9p로 파일마다 stat해 매우 느리다.
 * 2026-10-08 V: 아카이브(추적 파일 21만여 개)에서 Linux `git status`는 300초를 넘겼고 finalizer 제한 시간(180초)에
 * 걸려 `exit -1`로 끊겼다. 같은 저장소의 Windows `git.exe status`는 2.5초다. 그런 저장소는 Windows PowerShell과
 * Windows git으로 같은 finalizer를 돌리고, 넘기는 경로는 `wslpath -w`로 바꾼다. 해당하지 않으면 undefined다.
 * 판정(`usesWindowsDriveRepo`: `/mnt/<드라이브>/` + POSIX gitdir worktree 제외)은 command-guard·앱의 git 실행기와 같다.
 * 단 cwd만 보지 않고 대상 파일 위치도 본다. cwd가 드라이브 위여도 대상이 ext4(`~/src/...`) 같은 드라이브 밖이면 Windows git은
 * 그 저장소를 열지 못한다. 2026-10-13 cwd `/mnt/f/CUELO`에서 `~/src/CUELO-private` 파일을 넘기자 `fatal: not a git repository`로 끝났다.
 */
export async function windowsDrivePaths(cwd: string, files: string[], paths: string[], exec: Exec): Promise<string[] | undefined> {
  if (!files.every((file) => isWindowsDrivePath(resolve(cwd, file)))) return undefined;
  if (!(await usesWindowsDriveRepo(cwd, files))) return undefined;
  const converted: string[] = [];
  for (const path of paths) {
    const result = await exec("wslpath", ["-w", path], { cwd });
    if (result.code !== 0 || !result.stdout.trim()) throw new Error(`git_finalize: wslpath -w ${path} 변환 실패: ${(result.stderr || result.stdout).trim()}`);
    converted.push(result.stdout.trim());
  }
  return converted;
}

export const finalizeTool = (pi: ToolApi): CustomTool<any, any> => ({
  name: "git_finalize",
  label: "Git Finalize",
  loadMode: "essential",
  description:
    "Returns a background job id after gates; checks can be cancelled before the commit/push transaction. Its result arrives later. Without background-job support the final result is returned synchronously. An overlapping finalize/integrate for this checkout in this process is refused with the running job id; transactions on the same upstream ref still share the repository lock. " +
    "Main-only commit/push. Before calling: give exact cwd-relative files in one repo (no globs/directories) and message; crossReviewHighRisk uses paths from files. Resolve cross_review for gated code and slop_check for gated visible files at current content. Fix known .finalize-checks.json failures; matching checks run after review/slop before publication." +
    " crossReviewWaiver, slopGateWaiver and finalizeChecksWaiver pass with their stated reason, recorded in the ledger; there is no confirmation dialog. outsideCwdReason: user's explicit instruction for files outside session cwd, except in its own linked worktree or for direct children of the cwd repo root. Result lists leftover files under the committed folder (advisory). Behind-only copies fast-forward/merge before gates; divergence/conflict stops. Never bypass locks/ancestry.",
  parameters: pi.zod.object({
    files: pi.zod.array(pi.zod.string()),
    message: pi.zod.string(),
    crossReviewHighRisk: pi.zod.array(pi.zod.string()).optional(),
    crossReviewWaiver: pi.zod.string().optional(),
    slopGateWaiver: pi.zod.string().optional(),
    finalizeChecksWaiver: pi.zod.string().optional(),
    outsideCwdReason: pi.zod.string().optional(),
  }),

  execute: (...args) => executeFinalize(pi, ...args).catch((error: unknown) => {
    if (args[4]?.aborted && error instanceof PublicationRefusal) args[4].throwIfAborted();
    return publicationRefusalResult(error);
  }),
});

async function executeFinalize(pi: ToolApi, ...[_toolCallId, params, onUpdate, ctx, signal]: Parameters<CustomTool<any, any>["execute"]>) {
    signal?.throwIfAborted();
    const requested: string[] = params.files.map((value: string) => value.trim()).filter(Boolean);
    const message = params.message.trim();
    if (requested.length === 0) {
      throw new PublicationRefusal("repository", "git_finalize requires at least one exact file path." + (message ? "" : "\ngit_finalize requires a non-empty commit message."));
    }
    if (!message) throw new PublicationRefusal("repository", "git_finalize requires a non-empty commit message.");

    const exec: Exec = (command, args, options) => pi.exec(command, args, { ...options, signal });
    const prepareFinalizer = async (tempDir: string, files: string[]) => {
      const requestPath = join(tempDir, "request.json");
      const windows = await windowsDrivePaths(pi.cwd, files, [pi.cwd, scriptPath, requestPath], exec);
      const shell = process.platform === "win32" || windows ? "powershell.exe" : "pwsh";
      const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", windows?.[1] ?? scriptPath, "-Request", windows?.[2] ?? requestPath];
      const options = { cwd: pi.cwd, signal, timeout: 180_000 };
      const outsideCwdReason = params.outsideCwdReason?.trim();
      const request = { cwd: windows?.[0] ?? pi.cwd, files, message, outsideCwdReason };
      return {
        requestPath, request, windows, shell, args, options,
        async checkPaths(pin = false) {
          await writeFile(requestPath, JSON.stringify(request), "utf8");
          const result = await pi.exec(shell, [...args, "-PreflightOnly", ...(pin ? ["-PinPublicationTarget"] : [])], options);
          const parsed = parseResult(result.stdout);
          if (result.code !== 0 || !parsed?.ok || !parsed.repositoryRoot || !parsed.repositoryFiles?.length) {
            const detail = `git_finalize failed at ${parsed?.stage ?? "preflight"}: ${parsed?.error || result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`}`;
            if (result.code === 1 && parsed?.ok === false && parsed.refusedBy) throw new PublicationRefusal(parsed.refusedBy, detail, parsed.stage);
            throw new Error(detail);
          }
          const root = windows ? windowsPathToPosix(parsed.repositoryRoot) : parsed.repositoryRoot;
          if (pin && !parsed.target) throw new Error("git_finalize failed at preflight: missing publication target.");
          return { root, paths: parsed.repositoryFiles, target: parsed.target };
        },
      };
    };
    let approvedTarget: FinalizerResult["target"];
    let approvedHead: string | undefined;
    const authorizeWaiver: AuthorizeWaiver = async scope => {
      const dir = await mkdtemp(join(tmpdir(), "omp-waiver-target-"));
      try {
        const preflight = await (await prepareFinalizer(dir, requested)).checkPaths(true);
        if (!preflight.target || pathKey(resolve(preflight.root)) !== pathKey(resolve(scope.root))) return false;
        const head = await exec((await selectGitExecutor(scope.root)).command, ["rev-parse", "--verify", "HEAD"], { cwd: scope.root });
        if (head.code !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head.stdout.trim())) return false;
        const target = preflight.target;
        if (approvedTarget && (approvedTarget.branch !== target.branch || approvedTarget.remote !== target.remote ||
          approvedTarget.commonDir !== target.commonDir || approvedTarget.upstreamRef !== target.upstreamRef || approvedHead !== head.stdout.trim())) return false;
        const confirmed = await acceptWaiver(signal)(scope);
        if (confirmed) { approvedTarget = target; approvedHead = head.stdout.trim(); }
        return confirmed;
      } finally { await rm(dir, { recursive: true, force: true }); }
    };
    const preconditionError = async (error: unknown, stage?: "cross-review" | "slop-gate") => {
      const primary = (stage ? `git_finalize failed at ${stage}: ` : "") + (error instanceof Error ? error.message : String(error));
      let pathNote = "";
      let failedDiagnostic = false;
      let dir: string | undefined;
      try {
        // Diagnose paths only on rejection. This stops before fetch, staging, or project commands.
        if (!signal?.aborted) {
          dir = await mkdtemp(join(tmpdir(), "omp-git-finalize-"));
          const prepared = await prepareFinalizer(dir, requested);
          await prepared.checkPaths();
        }
      } catch (pathError) {
        const detail = pathError instanceof Error ? pathError.message : String(pathError);
        pathNote = pathError instanceof PublicationRefusal && pathError.by === "repository"
          ? `\nExact file-list preflight: ${detail}\nCorrect the reported path or repository issue before retrying.`
          : `\nCould not verify the exact file list: ${detail}\nResolve the preflight error before retrying.`;
        failedDiagnostic = !(pathError instanceof PublicationRefusal);
      } finally {
        if (dir) {
          await rm(dir, { recursive: true, force: true }).catch((cleanupError: Error) => {
            failedDiagnostic = true;
            pathNote += `\nCould not remove the temporary preflight request: ${cleanupError.message}`;
          });
        }
      }
      const next = [
        !stage && "a current cross_review pass for gated code",
        stage !== "slop-gate" && "no added middle dot (U+00B7) in changed visible artifacts (slop_check is advisory)",
        "passing matching .finalize-checks.json checks (git_finalize runs them after preflight)",
      ].filter(Boolean).join("; ");
      const detail = `${primary}${pathNote}\nAfter fixing the above, this call also requires, where applicable: ${next}.`;
      if (failedDiagnostic || signal?.aborted) return new Error(detail);
      if (error instanceof CrossReviewRefusal) return new PublicationRefusal("cross-review", detail);
      if (error instanceof SlopGateRefusal) return new PublicationRefusal("slop-gate", detail);
      return new Error(detail);
    };
    // 뒤처지기만 한 작업 사본은 원격 커밋을 먼저 받는다(사용자 결정 2026-11-05). 게이트가 받은 뒤의 내용(합친 파일 포함)을 보도록 맨 앞에서 한다.
  let upstreamNote = "";
  let checkoutChange: string | undefined;
  const failedPublication = (error: unknown) => {
    if (!checkoutChange) return error;
    return new Error([error instanceof Error ? error.message : String(error), checkoutChange].join("\n"), { cause: error });
  };
  try {
    const repo = await resolveRepoTargets(pi.cwd, requested, exec).catch(() => undefined);
    if (repo && !("failure" in repo)) {
      refuseRunningFinalize(repo.root);
      // git_integrate가 게시 뒤 로컬 세션 브랜치를 지운 worktree(분리된 HEAD)에서 다시 커밋하면 같은 이름의 브랜치를 먼저 다시 붙인다.
      const reattached = isWindowsDrivePath(repo.root) ? { status: "none" as const } : await reattachRetiredBranch(repo.root, { signal });
      if (reattached.status === "attached") checkoutChange = reattached.note;
      if (reattached.note) onUpdate?.({ content: [{ type: "text", text: reattached.note }], details: { phase: "branch-reattach" } });
      try {
        // 작업 사본을 바꾸는 단계는 취소 신호 없이 끝까지 돌려 반쯤 바뀐 채 남지 않게 한다(조회·fetch만 취소된다).
        const synced = await syncBehindUpstream(spawnExec(signal), (await selectGitExecutor(repo.root)).command, repo.root, spawnExec());
        upstreamNote = synced.note ?? "";
        if (synced.pulled > 0) checkoutChange = [checkoutChange, upstreamNote || `The checkout fast-forwarded by ${synced.pulled} commit(s).`].filter(Boolean).join(" ");
      } catch (error) {
        throw new Error(`git_finalize failed at upstream-sync: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (upstreamNote) onUpdate?.({ content: [{ type: "text", text: upstreamNote }], details: { phase: "upstream-sync" } });
      if (reattached.note) upstreamNote = [reattached.note, upstreamNote].filter(Boolean).join(" ");
    }
    // Review requirements come from lib/cross-review.ts; size is advisory only.
    let gateBlobs: Record<string, string> | undefined;
    let reviewSizeNote: string | undefined;
    try {
      const gate = await runGate({
        cwd: pi.cwd, files: requested, highRisk: params.crossReviewHighRisk, waiver: params.crossReviewWaiver, authorizeWaiver,
        ledgerPath: ledgerPath(), exec: spawnExec(signal), gitFor: async (root) => (await selectGitExecutor(root)).command,
        sessionRuns: collectSessionRuns(ctx?.sessionManager?.getBranch?.() ?? []),
      });
      gateBlobs = gate.gateBlobs;
      if (gate.reviewSize) reviewSizeNote = `Review size (advisory): ${gate.reviewSize.files} gated code file(s), ${gate.reviewSize.lines} changed line(s).`;
    } catch (error) {
      // 게이트가 판정하지 못한 오류(git 실패 등)도 열어 두지 않는다: 확인하지 못한 채 커밋하지 않는다.
      throw await preconditionError(error, "cross-review");
    }
    // AI 슬롭 게이트(2026-11-30 경고 전용): 모델 통과는 요구하지 않고, 보이는 산출물(문서·html·Office·pdf·보고 csv·UI 문구, .slop-gate.json이 더한 것)의 추가 줄이 결정론 규칙(가운뎃점)을 어길 때만 막는다.
    // 게이트가 맞춘 바이트의 blob을 gateBlobs에 합쳐, 게이트 뒤에 파일이 바뀌면 finalizer가 잠금 안에서 거절한다.
    let rawDataNote = "";
    try {
      const slop = await runSlopGate({
        cwd: pi.cwd, files: requested, waiver: params.slopGateWaiver, authorizeWaiver, ledgerPath: slopLedgerPath(),
        exec: spawnExec(signal), gitFor: async (root) => (await selectGitExecutor(root)).command,
      });
      gateBlobs = mergeGateBlobs(gateBlobs, slop);
      // 원자료 csv로 보고 통과를 요구하지 않은 파일도 결과에 남긴다(조용히 빠지지 않게).
      if (slop.rawData?.length) rawDataNote = `slop-gate가 원자료 csv로 보고 심사를 요구하지 않은 파일: ${slop.rawData.map((file) => `${file.path} (${file.reason})`).join("; ")}.`;
    } catch (error) {
      throw await preconditionError(error, "slop-gate");
    }
    const memory = await exportMemories(pi.cwd, requested, exec);
    if (memory.file) checkoutChange = [checkoutChange, `Generated memory transport: ${memory.file}.`].filter(Boolean).join(" ");
    const files = memory.file ? [...requested, memory.file] : requested;
    // 성공 문구 끝에 붙는 안내(HANDOFF 누락, 원자료 csv). 성공 문구 조립부는 그대로 두고 이 값에 합친다.
    const handoffNote = [await missingHandoffNote(pi.cwd, requested), rawDataNote].filter(Boolean).join(" ");
    if (gateBlobs && memory.file) {
      // 기억 transport는 게이트 뒤에 방금 만든 생성물(검토 대상 아님)이라 finalizer가 같은 기준으로 비교하도록 지금 blob을 넣는다.
      const transport = await resolveRepoTargets(pi.cwd, [memory.file], exec);
      if (!("failure" in transport)) {
        const blobs = await currentBlobs(spawnExec(signal), (await selectGitExecutor(transport.root)).command, transport.root, transport.targets.map((target) => target.path));
        for (const [path, blob] of blobs) gateBlobs[path] = blob;
      }
    }

    const tempDir = await mkdtemp(join(tmpdir(), "omp-git-finalize-"));
    let transferred = false;
    try {
      const prepared = await prepareFinalizer(tempDir, files);
      const { requestPath, request, windows, shell, args, options } = prepared;
      let finalizeChecks: FinalizeChecksResult | undefined;
      const run = spawnExec(signal);
      // Interactive waiver decisions must stay in the invocation that requested them.
      const startJob = params.finalizeChecksWaiver?.trim() ? undefined : (pi as ToolApi & { startBackgroundJob?: StartBackgroundJob }).startBackgroundJob;
      let pathPreflight: { root: string; paths: string[]; target?: FinalizerResult["target"] } | undefined;
      // Pinned: the deferral decision below and the commit transaction must see the same branch and upstream.
      const verifyPaths = async () => pathPreflight ??= await prepared.checkPaths(true);
      const portableFiles = files.map((file) => file.replaceAll("\\", "/"));
      const targets = repo && !("failure" in repo) && files.length === repo.targets.length && portableFiles.every((file, index) => file === repo.targets[index].input)
        ? repo : await resolveRepoTargets(pi.cwd, portableFiles, run);
      const { root, paths } = "failure" in targets
        ? await verifyPaths()
        : { root: targets.root, paths: targets.targets.map((target) => target.path) };
      const git = (await selectGitExecutor(root)).command;
      const authorize = async () => {
        const authoritative = await verifyPaths();
        if (pathKey(resolve(authoritative.root)) !== pathKey(resolve(root)) ||
          authoritative.paths.length !== paths.length ||
          authoritative.paths.some((path, index) => pathKey(path) !== pathKey(paths[index]))) {
          throw new PublicationRefusal("repository", "The publication paths changed during path preflight.");
        }
        const missing = paths.filter((path) => !gateBlobs || !Object.hasOwn(gateBlobs, path));
        if (missing.length) gateBlobs = { ...Object.fromEntries(await currentBlobs(run, git, root, missing)), ...gateBlobs };
      };
      const finish = async (tailSignal: AbortSignal | undefined, update: typeof onUpdate, protect?: ProtectPublication) => {
      const { target } = await verifyPaths();
      const deferred = checksDeferredToIntegrate(target);
      try {
        if (deferred) {
          if (!startJob) await authorize(); // Gate blobs still bind the committed bytes.
        } else finalizeChecks = await runFinalizeChecks({
          root, files: paths, git, exec: spawnExec(tailSignal), signal: tailSignal, waiver: params.finalizeChecksWaiver, authorizeWaiver,
          sessionManager: ctx?.sessionManager, publicationCandidate: true,
          selectionPaths: target ? await unpublishedPaths(spawnExec(tailSignal), git, root, target) : undefined,
          // The pinned target's published tip decides whether configured checks may run remotely on the exact candidate.
          remoteTarget: target?.upstreamRef.startsWith("refs/heads/") ? { remote: target.remote, branch: target.upstreamRef.slice("refs/heads/".length) } : undefined,
          onProgress: (text) => update?.({ content: [{ type: "text", text }], details: { phase: "finalize-checks" } }),
          authorize: async () => {
            // Project commands may only run after the finalizer approves the same target/paths.
            if (!startJob) await authorize(); // The background path authorized and bound these bytes before registration.
            update?.({ content: [{ type: "text", text: "Checking the repository's publication candidate." }], details: { phase: "finalize-checks" } });
          },
        });
      } catch (error) {
        const detail = `git_finalize failed at finalize-checks: ${error instanceof Error ? error.message : String(error)}`;
        if (!tailSignal?.aborted) {
          if (error instanceof FinalizeChecksRefusal) throw new PublicationRefusal("finalize-checks", detail);
          if (error instanceof PublicationRefusal) throw new PublicationRefusal(error.by, detail, error.stage);
        }
        throw new Error(detail, { cause: error });
      }
      update?.({
        content: [{ type: "text", text: "Repository finalizer lock을 획득하고 변경 경계를 확인하는 중입니다." }],
        details: { phase: "preflight", files },
      });
      // Gate blobs and HEAD bind the checked publication to the commit transaction under the lock.
      if (approvedHead && finalizeChecks?.publicationHead && approvedHead !== finalizeChecks.publicationHead) throw new Error("HEAD changed after waiver confirmation. Call git_finalize again.");
      await writeFile(requestPath, JSON.stringify({
        ...request, target: approvedTarget ?? pathPreflight?.target, finalizeChecksHead: approvedHead ?? finalizeChecks?.publicationHead, finalizeChecksTree: finalizeChecks?.candidateTree,
        gateBlobs: gateBlobs && Object.keys(gateBlobs).length ? gateBlobs : undefined,
      }), "utf8");
      await protect?.("git_finalize is committing/pushing; cannot cancel. The result will be delivered.");
      tailSignal?.throwIfAborted();
      const result = await pi.exec(shell, args, { ...options, signal: protect ? undefined : tailSignal });
      const parsed = parseResult(result.stdout);
      if (result.code !== 0 || !parsed?.ok) {
        tailSignal?.throwIfAborted();
        const detail = parsed?.error || result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`;
        const text = `git_finalize failed${parsed?.stage ? ` at ${parsed.stage}` : ""}: ${detail}${upstreamNote ? ` (${upstreamNote})` : ""}${parsed?.stage === "push" ? " The local commit remains; after fixing the push failure, call git_finalize again with the same files to push it without a new commit." : ""}`;
        if (result.code === 1 && parsed?.ok === false && !parsed.commitSha && parsed.refusedBy) {
          throw new PublicationRefusal(parsed.refusedBy, text, parsed.stage);
        }
        throw new Error(text);
      }
      // 게시 뒤 Windows 대응 사본 반영(deploy-ops)에 붙여 넣을 명령: 손으로 40자 리비전을 옮기던 일을 덜어 준다(10-25~27 54회).
      // 대응 사본은 PC·저장소마다 달라 정본이 없으므로 대상만 자리표시로 두고, 짝이 있는지는 Main이 운영 문서로 정한다.
      // Windows 드라이브 저장소는 그 자체가 Windows 사본이라 반영할 짝이 없다.
      // 커밋·push는 이미 끝났으므로 저장소 조회가 실패해도 힌트만 빼고 성공 응답은 그대로 둔다.
      let syncHint = "";
      let publication: string | undefined;
      let vmHint: string | undefined;
      let vmWorkNote: string | undefined;
      if (parsed.commitSha) {
        const postExec: Exec = (command, args, options) => pi.exec(command, args, { ...options, signal: tailSignal });
        const repo = await resolveRepoTargets(pi.cwd, requested, postExec).catch(() => undefined);
        if (repo && !("failure" in repo)) {
          // 기다릴 대상 안내는 Windows 저장소에도 붙인다. 대응 사본 명령만 WSL·Linux 저장소 전용이다.
          publication = await publicationNote(repo.root, parsed.commitSha, Boolean(parsed.resumedPush), postExec).catch(() => undefined);
          if (!windows && process.platform !== "win32") {
            syncHint = `\nWindows 대응 사본이 있으면: bun ${shellArg(syncCheckoutPath)} --source ${shellArg(repo.root)}`
              + ` --target ${shellArg("<대응 Windows 사본의 /mnt 경로>")} --revision ${parsed.commitSha}`;
          }
          // 이 PC의 vm-build.json에 매핑된 저장소면 게시한 브랜치·커밋을 VM 사본에 fast-forward한다. 게시 결과는 그 동기화를 기다리지 않고
          // 별도 job id를 적는다(job을 못 쓰면 기다려 결과 줄을 적는다). 못 읽으면 줄만 빠진다.
          if (!windows) [vmHint, vmWorkNote] = await Promise.all([
            vmAfterPublishJob([repo.root], parsed.commitSha, {
              // wt/<topic> 세션 브랜치만 올린 게시(검사는 git_integrate로 미룸)는 대상 브랜치에 닿지 않았으므로 동기화하지 않고 안내만 한다.
              branch: target?.upstreamRef.startsWith("refs/heads/") ? target.upstreamRef.slice("refs/heads/".length) : undefined, deferred,
            }, (pi as ToolApi & { startBackgroundJob?: StartVmJob }).startBackgroundJob, { signal: tailSignal }),
            vmHandoffNote(repo.root, parsed.commitSha, repo.targets.map((target) => target.path),
              (args, signal) => pi.exec("git", ["-C", repo.root, ...args], { signal }), { signal: tailSignal }).catch(() => undefined),
          ]);
        }
      }
      const checksNote = deferred ? "Finalize checks deferred: this session branch is not published; git_integrate runs them before the target branch." : finalizeChecksNote(finalizeChecks);
      return {
        content: [
          {
            type: "text" as const,
            text: `Committed and pushed ${parsed.commitSha} to ${parsed.remote} ${parsed.upstreamRef}.`
              + (upstreamNote ? ` ${upstreamNote}` : "")
              + (parsed.resumedPush ? " 이미 커밋돼 있던 미전송 커밋을 함께 다시 보냈다." : "")
              + (memory.file ? ` 기억 transport(${memory.file})를 함께 커밋했다.` : "")
              + (memory.note ? ` ${memory.note}` : "")
              + (handoffNote ? ` ${handoffNote}` : "")
              + (reviewSizeNote ? `\n${reviewSizeNote}` : "")
              + (checksNote ? `\n${checksNote}` : "")
              + (parsed.outsideCwdReason ? `\n세션 cwd 밖 경로를 사용자 지시(outsideCwdReason)로 커밋했다: ${parsed.outsideCwdReason}` : "")
              + (parsed.leftoverTotal && parsed.leftoverFiles?.length
                ? `\n커밋하지 않고 남은 파일(${parsed.leftoverScope}/ 아래 ${parsed.leftoverTotal}개, 이번 커밋에 포함되지 않음):\n${parsed.leftoverFiles.join("\n")}`
                  + (parsed.leftoverTotal > parsed.leftoverFiles.length ? `\n... 외 ${parsed.leftoverTotal - parsed.leftoverFiles.length}개` : "")
                : "")
              + (publication ? `\n${publication}` : "")
              + syncHint
              + (vmHint ? `\n${vmHint}` : "")
              + (vmWorkNote ? `\n${vmWorkNote}` : "")
          },
        ],
        details: checksNote ? { ...parsed, finalizeChecks } : parsed,
      };
      };
      if (!startJob) return await finish(signal, onUpdate);
      // Capture even ungated files before releasing the exclusive call to later edits.
      await authorize();
      signal?.throwIfAborted();
      refuseRunningFinalize(root);
      const key = pathKey(resolve(root));
      const id = startJob(`git_finalize ${root}: ${message.split(/\r?\n/, 1)[0]}`, async (jobSignal, protect) => {
        try {
          const result = await finish(jobSignal, undefined, protect).catch((error: unknown) => {
            const failure = failedPublication(error);
            if (jobSignal.aborted) throw failure;
            return publicationRefusalResult(failure);
          });
          return { text: result.content[0].text, details: result.details };
        } finally {
          runningFinalizes.delete(key);
          await rm(tempDir, { recursive: true, force: true });
        }
      });
      runningFinalizes.set(key, id);
      transferred = true;
      return { content: [{ type: "text" as const, text: `git_finalize job ${id} started; the commit/push result will be delivered here.` }], details: { stage: "pending", jobId: id } };
    } finally {
      if (!transferred) await rm(tempDir, { recursive: true, force: true });
    }
  } catch (error) {
    throw failedPublication(error);
  }
}

/**
 * 두 도구는 커밋·rebase·push를 한다. agent loop는 `concurrency`를 선언하지 않은 도구를 "shared"로 보고 같은 응답의
 * 다른 shared 호출(`bash`로 기록 덧붙이기 등)과 동시에 돌린다(2026-10-20·10-29에 실제로 겹쳤다).
 * "exclusive"는 앞선 호출이 모두 끝난 뒤 시작하고 뒤 호출을 붙잡는다. `CustomTool` 타입에는 이 필드가 없지만
 * `CustomToolAdapter`가 도구 객체의 자체 키를 그대로 넘기므로 스케줄러가 여기서 읽는다.
 */
const runAlone = (tool: CustomTool<any, any>): CustomTool<any, any> => Object.assign(tool, { concurrency: "exclusive" as const });

const factory: CustomToolFactory = (pi) => {
  const integrate = integrateTool(pi);
  const execute = integrate.execute;
  integrate.execute = async (...args) => {
    args[4]?.throwIfAborted();
    if (runningFinalizes.size) {
      const top = await pi.exec("git", ["rev-parse", "--show-toplevel"], { cwd: pi.cwd, signal: args[4] });
      if (top.code === 0) {
        args[4]?.throwIfAborted();
        try { refuseRunningFinalize(top.stdout.trim(), "git_integrate"); } catch (error) { return publicationRefusalResult(error); }
      }
    }
    return execute(...args);
  };
  return [runAlone(finalizeTool(pi)), runAlone(integrate)];
};

export default factory;
