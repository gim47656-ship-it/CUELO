/**
 * Linux 정본 저장소 → Windows VM 사본 단방향 소스 동기화.
 *
 * - commit: Linux 브랜치 HEAD 커밋을 VM 사본의 같은 브랜치에 fast-forward로 올린다. VM이 다른 브랜치에 있거나 Linux 브랜치가
 *   VM에 없으면(세션 worktree의 wt/<topic> 등), 또는 `revision`으로 커밋을 지정하면 VM 브랜치를 바꾸거나 만들지 않고 그 커밋을
 *   detached로 checkout한다(아래 스냅샷과 같은 표시 ref를 쓰므로 다음 같은-브랜치 commit 동기화가 브랜치로 되돌린다).
 * - snapshot: Linux 작업 트리(미커밋·무시되지 않는 untracked 포함)를 임시 커밋 객체로 만들어 VM에서 detached checkout한다.
 *   Linux의 index·ref·작업 트리는 바꾸지 않는다(인덱스 사본을 쓰고 객체만 더한다). VM에는 `refs/cuelo-vm/snapshot`을 남겨
 *   다음 동기화가 이 도구가 만든 detached 상태인지 알아본다.
 *
 * 전송은 VM에 없는 객체만 담은 thin pack(scp)과 VM `git index-pack --stdin --fix-thin`이다. VM에 GitHub 자격 증명이
 * 필요 없고 Linux 저장소에 임시 ref도 만들지 않는다. VM 쪽 갱신은 `merge --ff-only --no-overwrite-ignore`와
 * `checkout --no-overwrite-ignore`뿐이다. reset·clean·stash·force checkout·/MIR은 쓰지 않으므로 무시된 빌드 산출물은
 * 그대로 남고, Linux에서 지우거나 옮긴 추적 파일만 VM에서도 지워지거나 옮겨진다.
 * VM 사본이 dirty이거나 Linux에 없는 커밋을 갖고 있으면(이력 분기) 아무것도 바꾸지 않고 멈춘다.
 */
import { copyFile, mkdtemp, realpath, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Cancelled, lowPriority, runRemote, type RunResult, type Runner } from "./remote";

/** `ignoreDirty`: 저장소 기준 git glob 경로. VM에서 실행 중인 프로그램이 고치는 cfg처럼 VM에만 있는 변경을 dirty로 치지 않는다. */
export interface RepoMapping { linux: string; vm: string; ignoreDirty?: string[] }

/** `ignoreDirty`를 VM `git status`에서 뺄 pathspec으로 바꾼다. 그 파일을 바꾸는 반영은 git checkout이나 merge가 그대로 거절한다. */
export function excludePathspecs(mapping: RepoMapping): string[] {
  return (mapping.ignoreDirty ?? []).map((path) => `:(exclude,glob)${path}`);
}
export interface VmBuildConfig { host: string; repos: RepoMapping[] }
export type SyncMode = "commit" | "snapshot";

export class Blocked extends Error {}

export function blocked(reason: string): never {
  throw new Blocked(reason);
}

/** VM 사본에서 읽은 상태. 문자열이 비어 있으면 없음이다. */
export interface VmState {
  head: string;
  branch: string;
  branchTip: string;
  snapshotRef: string;
  /** `refs/cuelo-vm/snapshot`의 직전 값(reflog). ref를 옮긴 뒤 checkout 전에 끊겼어도 그 HEAD를 이 도구 것으로 알아본다. */
  snapshotPrev?: string;
  /** detached로 떠날 때 있던 VM 브랜치(`refs/cuelo-vm/branch`). 그 브랜치의 commit 동기화만 돌아간다. 옛 스냅샷은 비어 있다. */
  returnBranch: string;
  status: string;
  statusCode: number;
  has: string[];
  temp: string;
  localAppData: string;
}

/** VM 브랜치 끝과 Linux HEAD의 관계. Linux git으로 판정한다. */
export type Ancestry = "equal" | "ancestor" | "unknown-commit" | "diverged";

export type SyncDecision =
  | { kind: "blocked"; reason: string }
  | { kind: "current" }
  | { kind: "apply"; detach: boolean; leaveSnapshot: boolean; clearSnapshotRef: boolean; needPack: boolean };

/** VM 상태와 Linux 쪽 사실로 무엇을 할지 정한다. 아무것도 바꾸지 않는 순수 판정이다. */
export function decideSync(input: {
  branch: string;
  commit: string;
  snapshot?: string;
  vm: VmState;
  ancestry?: Ancestry;
  /** 브랜치와 상관없이 커밋을 detached로 올린다(`revision` 지정). */
  detach?: boolean;
  /** 표시(`refs/cuelo-vm/branch`)가 없는 옛 스냅샷이면, Linux가 아는 그 스냅샷 커밋 제목에서 읽은 원래 브랜치. */
  legacyReturnBranch?: string;
  /** 붙어 있는 VM 브랜치의 끝 커밋을 Linux가 아는지. false면 VM에만 있는 커밋이 있다. */
  vmHeadKnown?: boolean;
  /** 대상 브랜치를 명시했다(`branch`+`revision`). VM이 그 브랜치(또는 그 브랜치에서 떠난 이 도구의 스냅샷)에 있지 않으면 detached로 대신 올리지 않고 멈춘다. */
  requireBranch?: boolean;
}): SyncDecision {
  const { branch, commit, snapshot, vm } = input;
  if (vm.statusCode !== 0) return { kind: "blocked", reason: `VM 사본의 git status가 실패했다(exit ${vm.statusCode}): ${vm.status}` };
  if (vm.status) return { kind: "blocked", reason: `VM 사본에 Linux에 없는 변경이 있어 건드리지 않는다:\n${vm.status}` };
  if (!vm.branch && (!vm.snapshotRef || (vm.head !== vm.snapshotRef && vm.head !== vm.snapshotPrev))) {
    return { kind: "blocked", reason: `VM 사본이 detached HEAD(${vm.head || "없음"})이고 이 도구가 만든 스냅샷이 아니다` };
  }
  const tip = snapshot ?? commit;
  // detached 사본은 떠나 온 브랜치로만 돌아간다. 그 브랜치를 알 수 없으면 돌아가지 않고 detached로 둔다.
  const leftBranch = vm.returnBranch || input.legacyReturnBranch || "";
  const returnsHere = !vm.branch && Boolean(vm.branchTip) && leftBranch === branch;
  if (input.requireBranch && (vm.branch ? vm.branch !== branch : !returnsHere)) {
    return { kind: "blocked", reason: `VM이 ${branch} 브랜치에 있지 않다(${vm.branch ? `브랜치 ${vm.branch}` : `detached ${vm.head}`}). 지정한 브랜치를 fast-forward할 수 없어 아무것도 바꾸지 않는다` };
  }
  // 다른 브랜치의 커밋은 VM 브랜치를 옮기거나 만들지 않고 detached로만 올린다. VM 브랜치와 그 커밋은 그대로 남는다.
  if (input.detach || (vm.branch ? vm.branch !== branch : !returnsHere)) {
    if (vm.head === tip) return { kind: "current" };
    if (vm.branch && input.vmHeadKnown === false) {
      return { kind: "blocked", reason: `VM ${vm.branch}(${vm.head})에 Linux에 없는 커밋이 있다. 그 브랜치를 떠나지 않는다` };
    }
    return { kind: "apply", detach: true, leaveSnapshot: false, clearSnapshotRef: false, needPack: !vm.has.includes(tip) };
  }
  if (input.ancestry === "unknown-commit") {
    return { kind: "blocked", reason: `VM ${branch}(${vm.branchTip})에 Linux에 없는 커밋이 있다(이력 분기). 건드리지 않는다` };
  }
  if (input.ancestry === "diverged") {
    return { kind: "blocked", reason: `VM ${branch}(${vm.branchTip})가 Linux HEAD(${commit})의 조상이 아니다(앞섰거나 갈라짐). 건드리지 않는다` };
  }
  const onTarget = snapshot ? !vm.branch && vm.head === snapshot : vm.branch === branch && vm.head === commit;
  if (onTarget) return { kind: "current" };
  return { kind: "apply", detach: false, leaveSnapshot: !vm.branch, clearSnapshotRef: !snapshot && Boolean(vm.snapshotRef), needPack: !vm.has.includes(tip) };
}

export interface SyncDeps {
  /** 취소 신호가 붙은 runner(`cancellable`). 로컬 git·scp·ssh가 모두 이것으로 돈다. */
  run: Runner;
  host: string;
  now: () => number;
}

export interface SyncResult {
  status: "synced" | "already-current";
  mode: SyncMode;
  repo: string;
  vmPath: string;
  /** Linux 브랜치. `revision`으로 detached 체크아웃에서 부르면 빈 문자열일 수 있다. */
  branch: string;
  commit: string;
  /** snapshot 모드에서 Linux 작업 트리에 변경이 있을 때만 있다. */
  snapshot?: string;
  /** VM 브랜치를 그대로 두고 detached로 올렸다(다른 브랜치·없는 브랜치·`revision`). */
  detached: boolean;
  /** VM에 반영된 HEAD. */
  vmHead: string;
  previous: string;
  /** 커밋에 들어가지 않은 Linux 변경(commit 모드) 또는 스냅샷에 담긴 변경(snapshot 모드). `git status --porcelain` 줄. */
  linuxChanges: string[];
  packBytes: number;
  steps: string[];
  localAppData: string;
}

const GIT_ENV = { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };

export async function linuxGit(run: Runner, root: string, args: string[], what: string, options: { low?: boolean; env?: NodeJS.ProcessEnv; input?: string; stdoutFile?: string } = {}): Promise<string> {
  const [command, argv] = options.low ? lowPriority("git", args) : ["git", args];
  const out: RunResult = await run(command, argv, {
    cwd: root, env: { ...process.env, ...GIT_ENV, ...options.env }, input: options.input, stdoutFile: options.stdoutFile, timeoutMs: 30 * 60 * 1000,
  });
  if (out.code !== 0) blocked(`${what} 실패(git ${args[0]}, exit ${out.code}): ${out.stderr.trim() || out.stdout.trim()}`);
  return out.stdout.trim();
}

/** `C:\a\b`를 scp 대상 `C:/a/b`로 바꾼다. 공백·따옴표처럼 scp 원격 경로에서 해석될 문자가 있으면 거부한다. */
export function scpRemotePath(windowsPath: string): string {
  if (!/^[A-Za-z]:\\[\w.\\-]+$/.test(windowsPath)) blocked(`VM 임시 폴더 경로를 scp로 쓸 수 없다: ${windowsPath}`);
  return windowsPath.replace(/\\/g, "/");
}

export function vmSafeDirectory(vmPath: string): string {
  return vmPath.replace(/\\/g, "/");
}

const INSPECT = String.raw`
if (-not (Test-Path -LiteralPath (Join-Path $P.repo '.git'))) { Emit @{ fatal = "VM path is not a git repository: $($P.repo)" } }
$r = @{ temp = $env:TEMP; localAppData = $env:LOCALAPPDATA; has = @() }
$r.head = (G @('rev-parse','--verify','-q','HEAD')).out
$b = G @('symbolic-ref','-q','HEAD'); $r.branch = if ($b.code -eq 0) { $b.out -replace '^refs/heads/','' } else { '' }
$t = G @('rev-parse','--verify','-q',"refs/heads/$($P.branch)"); $r.branchTip = if ($t.code -eq 0) { $t.out } else { '' }
$s = G @('rev-parse','--verify','-q','refs/cuelo-vm/snapshot'); $r.snapshotRef = if ($s.code -eq 0) { $s.out } else { '' }
$sp = G @('rev-parse','--verify','-q','refs/cuelo-vm/snapshot@{1}'); $r.snapshotPrev = if ($sp.code -eq 0) { $sp.out } else { '' }
$rb = G @('symbolic-ref','-q','refs/cuelo-vm/branch'); $r.returnBranch = if ($rb.code -eq 0) { $rb.out -replace '^refs/heads/','' } else { '' }
$st = St; $r.statusCode = $st.code; $r.status = $st.out
foreach ($c in @($P.want)) { if ($c -and (G @('cat-file','-e',"$c^{commit}")).code -eq 0) { $r.has += $c } }
Emit $r
`;

const APPLY = String.raw`
$h = G @('rev-parse','--verify','-q','HEAD'); $st = St
$hb = G @('symbolic-ref','-q','HEAD'); $nowBranch = if ($hb.code -eq 0) { $hb.out -replace '^refs/heads/','' } else { '' }
$hs = G @('rev-parse','--verify','-q','refs/cuelo-vm/snapshot'); $nowSnap = if ($hs.code -eq 0) { $hs.out } else { '' }
$hr = G @('symbolic-ref','-q','refs/cuelo-vm/branch'); $nowReturn = if ($hr.code -eq 0) { $hr.out -replace '^refs/heads/','' } else { '' }
# -cne: PowerShell -ne ignores case, and a branch renamed main -> MAIN is a different branch.
$changed = $h.out -cne $P.expectHead -or $st.code -ne 0 -or $st.out -or $nowBranch -cne $P.expectBranch -or $nowSnap -cne $P.expectSnapshotRef -or $nowReturn -cne $P.expectReturnBranch
if ($changed) {
  if ($P.pack) { Remove-Item -LiteralPath $P.pack -Force -ErrorAction SilentlyContinue }
  Emit @{ blocked = "VM copy changed after inspection; nothing applied (HEAD $($h.out), branch '$nowBranch')"; head = $h.out; status = $st.out }
}
$steps = @()
if ($P.pack) {
  try {
    $o = & cmd.exe /d /c "git -c ""safe.directory=$($P.safe)"" -C ""$($P.repo)"" index-pack --stdin --fix-thin < ""$($P.pack)"" 2>&1" | ForEach-Object { "$_" }
    $code = $LASTEXITCODE
  } finally { Remove-Item -LiteralPath $P.pack -Force -ErrorAction SilentlyContinue }
  if ($code -ne 0) { Emit @{ failed = "index-pack failed (exit $code): " + (@($o) -join "` + "`n" + String.raw`") } }
  $steps += 'index-pack'
}
foreach ($c in @($P.commit, $P.snapshot)) { if ($c -and (G @('cat-file','-e',"$c^{commit}")).code -ne 0) { Emit @{ failed = "commit $c is still missing in the VM after transfer"; steps = $steps } } }
if (-not $P.detach) {
  if ($P.leaveSnapshot) {
    $x = G @('checkout','-q','--no-overwrite-ignore',$P.branch)
    if ($x.code -ne 0) { Emit @{ failed = "could not return from the snapshot to $($P.branch): $($x.out)"; steps = $steps } }
    $steps += "checkout $($P.branch)"
  }
  if ((G @('rev-parse','HEAD')).out -cne $P.commit) {
    $x = G @('merge','-q','--ff-only','--no-overwrite-ignore',$P.commit)
    if ($x.code -ne 0) { Emit @{ failed = "fast-forward failed: $($x.out)"; steps = $steps } }
    $steps += "merge --ff-only $($P.commit)"
  }
}
if ($P.snapshot) {
  # Record the branch being left (full ref name) and the snapshot ref before detaching; undo the snapshot ref if the checkout fails.
  $cur = G @('symbolic-ref','-q','HEAD')
  if ($cur.code -eq 0) {
    $x = G @('symbolic-ref','-m','cuelo vm_build return branch','refs/cuelo-vm/branch',$cur.out)
    if ($x.code -ne 0) { Emit @{ failed = "could not record refs/cuelo-vm/branch before detaching: $($x.out)"; steps = $steps } }
  }
  $before = G @('rev-parse','--verify','-q','refs/cuelo-vm/snapshot')
  # --no-deref: never write through a symbolic ref into a branch. --create-reflog keeps the previous value as refs/cuelo-vm/snapshot@{1}.
  $x = G @('update-ref','--no-deref','--create-reflog','-m','cuelo vm_build snapshot','refs/cuelo-vm/snapshot',$P.snapshot)
  if ($x.code -ne 0) { Emit @{ failed = "could not record refs/cuelo-vm/snapshot before detaching: $($x.out)"; steps = $steps } }
  $x = G @('checkout','-q','--no-overwrite-ignore','--detach',$P.snapshot)
  if ($x.code -ne 0) {
    $u = if ($before.code -eq 0) { G @('update-ref','--no-deref','refs/cuelo-vm/snapshot',$before.out) } else { G @('update-ref','-d','--no-deref','refs/cuelo-vm/snapshot') }
    Emit @{ failed = "snapshot checkout failed: $($x.out)" + $(if ($u.code -ne 0) { " (restoring refs/cuelo-vm/snapshot also failed: $($u.out))" } else { '' }); steps = $steps }
  }
  $steps += "checkout --detach $($P.snapshot)"
} elseif ($P.clearSnapshotRef) {
  $x = G @('update-ref','-d','--no-deref','refs/cuelo-vm/snapshot')
  if ($x.code -ne 0) { Emit @{ failed = "could not delete refs/cuelo-vm/snapshot: $($x.out)"; steps = $steps } }
  $steps += 'update-ref -d refs/cuelo-vm/snapshot'
  if ((G @('symbolic-ref','-q','refs/cuelo-vm/branch')).code -eq 0) {
    $x = G @('update-ref','-d','--no-deref','refs/cuelo-vm/branch')
    if ($x.code -ne 0) { Emit @{ failed = "could not delete refs/cuelo-vm/branch: $($x.out)"; steps = $steps } }
  }
}
$b = G @('symbolic-ref','-q','HEAD')
Emit @{ head = (G @('rev-parse','HEAD')).out; branch = $(if ($b.code -eq 0) { $b.out -replace '^refs/heads/','' } else { '' }); status = (St).out; steps = $steps }
`;

interface ApplyResult { head?: string; branch?: string; status?: string; steps?: string[]; blocked?: string; failed?: string; fatal?: string }

/** Linux 작업 트리를 인덱스 사본으로 묶어 HEAD를 부모로 하는 커밋 객체를 만든다. 트리가 HEAD와 같으면 undefined. */
async function createSnapshot(run: Runner, root: string, head: string, branch: string): Promise<string | undefined> {
  const dir = await mkdtemp(join(tmpdir(), "cuelo-vm-snapshot-"));
  try {
    const realIndex = resolve(root, await linuxGit(run, root, ["rev-parse", "--git-path", "index"], "인덱스 경로 확인"));
    const index = join(dir, "index");
    // git은 인덱스 파일의 mtime보다 이르지 않은 항목만 내용을 다시 비교한다. 새 시각의 사본은 커밋 직후 같은 초에 크기가 같게
    // 고친 파일을 안 바뀐 것으로 보고 스냅샷에서 빠뜨린다. 원본 시각을 초 단위로 내려 옮긴다(이르면 더 비교할 뿐이다).
    const stamped = await stat(realIndex).catch(() => undefined);
    if (stamped) {
      await copyFile(realIndex, index);
      const seconds = Math.floor(stamped.mtimeMs / 1000);
      await utimes(index, seconds, seconds);
    }
    const env = { GIT_INDEX_FILE: index };
    await linuxGit(run, root, ["add", "-A"], "스냅샷 인덱스 작성", { low: true, env });
    const tree = await linuxGit(run, root, ["write-tree"], "스냅샷 트리 작성", { env });
    const [headTree, headTime] = (await linuxGit(run, root, ["log", "--no-show-signature", "-1", "--format=%T %ct", head], "HEAD 트리 확인")).split(" ");
    if (tree === headTree) return undefined;
    // 시각을 HEAD에서 가져와 같은 변경은 같은 스냅샷 커밋이 된다. VM이 이미 그 커밋이면 다시 보내거나 반영하지 않는다.
    const stamp = `${headTime} +0000`;
    // 새 스냅샷은 "(marked)"를 붙여, 표시 ref가 없을 때 쓰는 옛 스냅샷 제목 해석에 걸리지 않게 한다.
    return await linuxGit(run, root, ["commit-tree", tree, "-p", head, "-m", `CUELO vm_build snapshot (marked) of ${branch}@${head}`], "스냅샷 커밋 작성", {
      env: {
        GIT_AUTHOR_NAME: "CUELO vm_build", GIT_AUTHOR_EMAIL: "vm-build@cuelo.invalid", GIT_AUTHOR_DATE: stamp,
        GIT_COMMITTER_NAME: "CUELO vm_build", GIT_COMMITTER_EMAIL: "vm-build@cuelo.invalid", GIT_COMMITTER_DATE: stamp,
      },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function ancestryOf(run: Runner, root: string, vmTip: string, head: string): Promise<Ancestry> {
  if (vmTip === head) return "equal";
  const known = await run("git", ["cat-file", "-e", `${vmTip}^{commit}`], { cwd: root, env: { ...process.env, ...GIT_ENV } });
  if (known.code !== 0) return "unknown-commit";
  const ancestor = await run("git", ["merge-base", "--is-ancestor", vmTip, head], { cwd: root, env: { ...process.env, ...GIT_ENV } });
  return ancestor.code === 0 ? "ancestor" : "diverged";
}

export async function resolveLinuxRoot(run: Runner, repo: string): Promise<string> {
  const start = await realpath(resolve(repo)).catch(() => blocked(`Linux 저장소 경로가 없다: ${repo}`));
  const top = await linuxGit(run, start, ["rev-parse", "--show-toplevel"], "Linux 저장소 루트 확인");
  return realpath(top);
}

/**
 * 설정 repos에서 Linux 루트의 매핑을 찾는다. 루트가 정확히 맞는 항목이 먼저다. 없으면 linked worktree로 보고, 같은 git common
 * dir을 쓰는(같은 저장소인) 매핑을 쓴다. 그런 매핑이 여럿이면 main 체크아웃(git dir이 common dir인 것)을 고른다.
 */
export async function findMapping(config: VmBuildConfig, root: string, run?: Runner): Promise<RepoMapping> {
  const roots = await Promise.all(config.repos.map((item) => realpath(item.linux).catch(() => "")));
  const exact = config.repos.find((_item, index) => roots[index] === root);
  if (exact) return exact;
  if (run) {
    const dirOf = async (cwd: string, flag: string[]) => {
      const out = await linuxGit(run, cwd, ["rev-parse", ...flag], "git 저장소 확인").catch(() => "");
      return out ? await realpath(out).catch(() => "") : "";
    };
    const common = await dirOf(root, ["--path-format=absolute", "--git-common-dir"]);
    const same: { item: RepoMapping; main: boolean }[] = [];
    for (const [index, item] of config.repos.entries()) {
      if (!common || !roots[index]) continue;
      // 매핑은 작업 트리 루트여야 한다(git dir 자체나 하위 폴더는 체크아웃이 아니다).
      if (await dirOf(roots[index], ["--show-toplevel"]) !== roots[index]) continue;
      if (await dirOf(roots[index], ["--path-format=absolute", "--git-common-dir"]) !== common) continue;
      same.push({ item, main: await dirOf(roots[index], ["--absolute-git-dir"]) === common });
    }
    const found = same.find((entry) => entry.main) ?? same[0];
    if (found) return found.item;
  }
  return blocked(`VM 사본 매핑이 없는 저장소다: ${root}. 설정 파일 repos에 {linux, vm}을 더해야 한다`);
}

/** Linux 정본을 VM 사본에 한 방향으로 반영한다. 막히면 Blocked를 던진다. */
export async function syncToVm(deps: SyncDeps, root: string, mapping: RepoMapping, mode: SyncMode, revision?: string, targetBranch?: string): Promise<SyncResult> {
  const { run, host } = deps;
  if (revision !== undefined && mode !== "commit") blocked("revision은 commit 모드에서만 쓴다");
  if (targetBranch !== undefined) {
    if (revision === undefined) blocked("branch는 revision과 함께만 쓴다");
    if (!/^\w[\w./-]*$/.test(targetBranch) || targetBranch.includes("..") || targetBranch.endsWith("/") || targetBranch.endsWith(".lock")) blocked(`branch 형식이 올바르지 않다: ${targetBranch}`);
  }
  // `--short`는 같은 이름의 태그가 있으면 heads/<이름>으로 바뀐다. 전체 ref에서 refs/heads/만 떼어 VM 쪽과 같은 방식으로 맞춘다.
  const branch = targetBranch ?? await linuxGit(run, root, ["symbolic-ref", "-q", "HEAD"], "Linux 브랜치 확인").then((ref) => ref.replace(/^refs\/heads\//, "")).catch((error) => {
    if (!(error instanceof Blocked)) throw error;
    return revision !== undefined ? "" : blocked("Linux 저장소가 detached HEAD다");
  });
  const commit = revision !== undefined ? await resolveRevision(run, root, revision) : await linuxGit(run, root, ["rev-parse", "HEAD"], "Linux HEAD 확인");
  if (targetBranch !== undefined) await requireReachable(run, root, commit, targetBranch);
  const statusText = revision !== undefined ? "" : await linuxGit(run, root, ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=normal"], "Linux 상태 확인", { low: true });
  const linuxChanges = statusText.split("\n").filter((line) => line.trim());
  const snapshot = mode === "snapshot" && linuxChanges.length > 0 ? await createSnapshot(run, root, commit, branch) : undefined;

  const base = { repo: mapping.vm, safe: vmSafeDirectory(mapping.vm), exclude: excludePathspecs(mapping) };
  const vm = await runRemote<VmState & { fatal?: string }>(run, host, INSPECT, { ...base, branch, want: [commit, snapshot].filter(Boolean) }, 5 * 60 * 1000);
  if (vm.fatal) blocked(`VM 상태 확인 실패: ${vm.fatal}`);
  vm.has = Array.isArray(vm.has) ? vm.has : vm.has ? [String(vm.has)] : [];
  const detachOnly = revision !== undefined && targetBranch === undefined;
  const ancestry = vm.branchTip && !detachOnly ? await ancestryOf(run, root, vm.branchTip, commit) : undefined;
  const knows = async (sha: string) => (await run("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: root, env: { ...process.env, ...GIT_ENV } })).code === 0;
  const vmHeadKnown = vm.branch && vm.head ? await knows(vm.head) : undefined;
  const legacyReturnBranch = !vm.branch && !vm.returnBranch && vm.snapshotRef && await knows(vm.snapshotRef)
    ? /^CUELO vm_build snapshot of (.+)@[0-9a-f]{40,64}$/.exec(await linuxGit(run, root, ["log", "-1", "--format=%s", vm.snapshotRef], "옛 스냅샷 출처 확인").catch(() => ""))?.[1]
    : undefined;
  const decision = decideSync({ branch, commit, snapshot, vm, ancestry, detach: detachOnly, vmHeadKnown, legacyReturnBranch, requireBranch: targetBranch !== undefined });
  const common = { mode, repo: root, vmPath: mapping.vm, branch, commit, ...(snapshot ? { snapshot } : {}), previous: vm.head, linuxChanges, localAppData: vm.localAppData };
  if (decision.kind === "blocked") blocked(decision.reason);
  if (decision.kind === "current") return { status: "already-current", ...common, detached: !vm.branch, vmHead: vm.head, packBytes: 0, steps: [] };
  const target = snapshot ?? commit;

  let packBytes = 0;
  let remotePack: string | undefined;
  if (decision.needPack) {
    const dir = await mkdtemp(join(tmpdir(), "cuelo-vm-pack-"));
    try {
      const local = join(dir, "sync.pack");
      // VM이 이미 가진 커밋 가운데 Linux도 아는 것만 경계로 쓴다(thin pack의 기준 객체).
      const known: string[] = [];
      for (const have of new Set([vm.branchTip, vm.head].filter(Boolean))) {
        if ((await run("git", ["cat-file", "-e", `${have}^{commit}`], { cwd: root, env: { ...process.env, ...GIT_ENV } })).code === 0) known.push(have);
      }
      // Sibling snapshots share a parent, not an ancestry path. Exclude the VM's tree explicitly so Git
      // also omits uncommitted assets that were already transferred with the previous snapshot.
      const revs = `${target}\n${known.map(have =>
        !vm.branch && have === vm.head ? `^${have}\n^${have}^{tree}\n` : `^${have}\n`).join("")}`;
      await linuxGit(run, root, ["pack-objects", "--revs", "--thin", "--stdout", "-q"], "pack 작성", { low: true, input: revs, stdoutFile: local });
      packBytes = (await stat(local)).size;
      const name = `cuelo-vm-${deps.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.pack`;
      remotePack = `${vm.temp.replace(/\\+$/, "")}\\${name}`;
      const [command, argv] = lowPriority("scp", ["-q", "-o", "BatchMode=yes", local, `${host}:${scpRemotePath(remotePack)}`]);
      const copied = await run(command, argv, { timeoutMs: 30 * 60 * 1000 });
      if (copied.code !== 0) blocked(`pack 전송 실패(scp exit ${copied.code}): ${copied.stderr.trim()}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  const applied = await runRemote<ApplyResult>(run, host, APPLY, {
    ...base, branch, expectHead: vm.head, expectBranch: vm.branch, expectSnapshotRef: vm.snapshotRef, commit,
    snapshot: decision.detach ? target : snapshot ?? "", pack: remotePack ?? "",
    // APPLY가 detached로 떠날 때 그 브랜치를 `refs/cuelo-vm/branch`에 남긴다. 검사 뒤 그 표시가 바뀌었으면 멈춘다.
    expectReturnBranch: vm.returnBranch ?? "",
    detach: decision.detach, leaveSnapshot: decision.leaveSnapshot, clearSnapshotRef: decision.clearSnapshotRef,
  }, 30 * 60 * 1000).catch((error) => {
    if (error instanceof Cancelled && error.started) throw new Cancelled(true, true);
    throw error;
  });
  const steps = Array.isArray(applied.steps) ? applied.steps : applied.steps ? [String(applied.steps)] : [];
  if (applied.fatal || applied.failed || applied.blocked) {
    blocked(`VM 반영 중단: ${applied.blocked ?? applied.failed ?? applied.fatal}${steps.length ? ` (끝낸 단계: ${steps.join(", ")})` : ""}`);
  }
  if (applied.head !== target) blocked(`반영 후 VM HEAD(${applied.head})가 기대값(${target})과 다르다`);
  const expectedBranch = snapshot || decision.detach ? "" : branch;
  if ((applied.branch ?? "") !== expectedBranch) blocked(`반영 후 VM 브랜치('${applied.branch ?? ""}')가 기대값('${expectedBranch}')과 다르다`);
  if (applied.status) blocked(`반영 후 VM 사본이 깨끗하지 않다:\n${applied.status}`);
  return { status: "synced", ...common, detached: decision.detach, vmHead: applied.head, packBytes, steps };
}

/** `revision`을 이 저장소(같은 git common dir)의 ref에서 닿는 커밋으로만 받는다. 모르는 sha나 어떤 ref에서도 닿지 않는 커밋은 거부한다. */
async function resolveRevision(run: Runner, root: string, revision: string): Promise<string> {
  if (!/^[\w./@{}^~-]+$/.test(revision) || revision.startsWith("-")) blocked(`revision 형식이 올바르지 않다: ${revision}`);
  const commit = await linuxGit(run, root, ["rev-parse", "--verify", "-q", `${revision}^{commit}`], `revision ${revision} 확인`)
    .catch((error) => error instanceof Blocked ? blocked(`이 저장소에 없는 revision이다: ${revision}`) : Promise.reject(error));
  const holder = await linuxGit(run, root, ["for-each-ref", "--count=1", "--contains", commit, "--format=%(refname)"], `revision ${revision} 도달 확인`);
  if (!holder) blocked(`revision ${commit}은 이 저장소의 어떤 ref에서도 닿지 않는다`);
  return commit;
}

/** 대상 브랜치 요청은 revision이 Linux `refs/heads/<branch>` 또는 `refs/remotes/origin/<branch>`에서 닿을 때만 받는다. */
async function requireReachable(run: Runner, root: string, commit: string, branch: string): Promise<void> {
  for (const ref of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
    const tip = await run("git", ["rev-parse", "--verify", "-q", `${ref}^{commit}`], { cwd: root, env: { ...process.env, ...GIT_ENV } });
    if (tip.code !== 0) continue;
    const reach = await run("git", ["merge-base", "--is-ancestor", commit, tip.stdout.trim()], { cwd: root, env: { ...process.env, ...GIT_ENV } });
    if (reach.code === 0) return;
  }
  blocked(`revision ${commit}이 Linux ${branch}(refs/heads, refs/remotes/origin)에서 닿지 않는다. 그 브랜치에 게시된 커밋만 fast-forward한다`);
}

/** VM 브랜치 끝과 Linux ref의 관계. unknown은 ref가 없거나 VM 끝을 Linux가 모르는 경우다. */
export type Relation = "equal" | "behind" | "ahead" | "diverged" | "unknown";

export interface VmStatus {
  repo: string;
  vmPath: string;
  /** 비교한 브랜치. Linux가 detached이고 지정도 없으면 빈 문자열. */
  branch: string;
  vmHead: string;
  /** VM이 붙어 있는 브랜치. detached면 빈 문자열. */
  vmBranch: string;
  kind: "branch" | "own-snapshot" | "foreign-detached";
  returnBranch: string;
  vmBranchTip: string;
  dirty: string[];
  statusError?: string;
  linuxHead: string;
  originHead: string;
  vsLinux: Relation;
  vsOrigin: Relation;
}

async function relationOf(run: Runner, root: string, vmTip: string, ref: string): Promise<Relation> {
  if (!vmTip || !ref) return "unknown";
  const state = await ancestryOf(run, root, vmTip, ref);
  if (state === "equal") return "equal";
  if (state === "unknown-commit") return "unknown";
  if (state === "ancestor") return "behind";
  const ahead = await run("git", ["merge-base", "--is-ancestor", ref, vmTip], { cwd: root, env: { ...process.env, ...GIT_ENV } });
  return ahead.code === 0 ? "ahead" : "diverged";
}

/** VM 사본을 읽기만 해서 상태를 보고한다. 잠금·scp·APPLY 없이 INSPECT 한 번만 부른다. */
export async function vmStatus(deps: SyncDeps, root: string, mapping: RepoMapping, branchParam?: string): Promise<VmStatus> {
  const { run, host } = deps;
  const branch = branchParam ?? await linuxGit(run, root, ["symbolic-ref", "-q", "HEAD"], "Linux 브랜치 확인").then((ref) => ref.replace(/^refs\/heads\//, "")).catch((error) => {
    if (!(error instanceof Blocked)) throw error;
    return "";
  });
  if (branch && (!/^\w[\w./-]*$/.test(branch) || branch.includes(".."))) blocked(`branch 형식이 올바르지 않다: ${branch}`);
  const vm = await runRemote<VmState & { fatal?: string }>(run, host, INSPECT, { repo: mapping.vm, safe: vmSafeDirectory(mapping.vm), exclude: excludePathspecs(mapping), branch, want: [] }, 5 * 60 * 1000);
  if (vm.fatal) blocked(`VM 상태 확인 실패: ${vm.fatal}`);
  const resolveRef = async (ref: string) => {
    if (!branch) return "";
    const out = await run("git", ["rev-parse", "--verify", "-q", `${ref}^{commit}`], { cwd: root, env: { ...process.env, ...GIT_ENV } });
    return out.code === 0 ? out.stdout.trim() : "";
  };
  const linuxHead = await resolveRef(`refs/heads/${branch}`);
  const originHead = await resolveRef(`refs/remotes/origin/${branch}`);
  const kind = vm.branch ? "branch" : vm.snapshotRef && (vm.head === vm.snapshotRef || vm.head === vm.snapshotPrev) ? "own-snapshot" : "foreign-detached";
  return {
    repo: root, vmPath: mapping.vm, branch, vmHead: vm.head, vmBranch: vm.branch, kind, returnBranch: vm.returnBranch ?? "", vmBranchTip: vm.branchTip,
    dirty: vm.statusCode === 0 ? String(vm.status ?? "").split("\n").filter((line) => line.trim()) : [],
    ...(vm.statusCode === 0 ? {} : { statusError: `git status 실패(exit ${vm.statusCode}): ${vm.status}` }),
    linuxHead, originHead,
    vsLinux: await relationOf(run, root, vm.branchTip, linuxHead),
    vsOrigin: await relationOf(run, root, vm.branchTip, originHead),
  };
}
