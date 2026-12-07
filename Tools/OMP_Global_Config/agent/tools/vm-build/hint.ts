import { readFile, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { configPath, defaultDeps, parseConfig, runVmBuild } from "./index";
import { cancellable, runProcess, runRemote, type Runner } from "./remote";
import { findMapping, type RepoMapping, type VmBuildConfig } from "./sync";

/**
 * git_finalize / git_integrate가 게시한 저장소가 vm-build.json에 매핑돼 있으면, 어느 VM 사본이 어느 리비전에 있고
 * 무슨 명령으로 맞추는지 결과 한 줄로 알려 준다. 안내일 뿐이므로 설정 없음·매핑 없음·VM 응답 없음은 모두 조용히
 * 처리하고 게시 성공을 막지 않는다(ssh는 짧은 시간 제한을 둔다). 설정을 읽는 길과 매핑 판정은 vm_build 것을 쓴다.
 */

const VM_HEAD = String.raw`
if (-not (Test-Path -LiteralPath (Join-Path $P.repo '.git'))) { Emit @{ fatal = "not a git repository" } }
$h = G @('rev-parse','--verify','-q','HEAD')
$s = G @('rev-parse','--verify','-q','refs/cuelo-vm/snapshot')
Emit @{ head = $h.out; snapshot = $(if ($s.code -eq 0) { $s.out } else { '' }) }
`;

const VM_PROBE_TIMEOUT_MS = 12_000;
const vmBuildCli = fileURLToPath(new URL("./index.ts", import.meta.url));

export interface VmHintDeps {
  run?: Runner;
  readConfig?: () => Promise<VmBuildConfig>;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** 게시한 대상 브랜치. 있으면 안내 명령이 `--branch <b> --revision <sha>` 형태가 된다. */
  branch?: string;
}

export interface VmAutoSyncDeps extends VmHintDeps {
  /** 자동 동기화 전체 제한 시간. */
  syncTimeoutMs?: number;
  lockDir?: string;
}

const AUTO_SYNC_TIMEOUT_MS = 3 * 60 * 1000;

const GIT_RUN_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0" };

async function defaultReadConfig(): Promise<VmBuildConfig> {
  return parseConfig(await readFile(configPath(), "utf8"), configPath());
}

async function mapped(config: VmBuildConfig, roots: string[]): Promise<{ mapping: RepoMapping; root: string } | undefined> {
  for (const candidate of roots) {
    const root = await realpath(candidate).catch(() => undefined);
    if (!root) continue;
    const mapping = await findMapping(config, root).catch(() => undefined);
    if (mapping) return { mapping, root };
  }
  return undefined;
}

/** 브랜치와 리비전을 명시하므로 이 명령은 매핑된 체크아웃의 HEAD와 무관하게 게시한 커밋을 보낸다. */
export function vmSyncCommand(root: string, commit: string, branch?: string): string {
  const quoted = `'${root.replace(/'/g, "'\\''")}'`;
  const args = `--repo ${quoted}${branch ? ` --branch ${branch}` : ""} --revision ${commit}`;
  return `vm_build ${args} (CLI: bun '${vmBuildCli.replace(/'/g, "'\\''")}' ${args})`;
}

/** 게시한 커밋 `commit`에 대한 VM 사본 안내 한 줄. 매핑이 없거나 설정을 못 읽으면 undefined다. */
export async function vmCopyHint(roots: string[], commit: string, deps: VmHintDeps = {}): Promise<string | undefined> {
  if (process.platform === "win32") return undefined;
  try {
    const config = await (deps.readConfig ?? defaultReadConfig)();
    const found = await mapped(config, roots);
    if (!found) return undefined;
    const { mapping, root } = found;
    const run = cancellable(deps.run ?? runProcess, deps.signal);
    const command = vmSyncCommand(root, commit, deps.branch);
    const state = await runRemote<{ head?: unknown; snapshot?: unknown; fatal?: unknown }>(
      run, config.host, VM_HEAD, { repo: mapping.vm, safe: mapping.vm.replace(/\\/g, "/") }, deps.timeoutMs ?? VM_PROBE_TIMEOUT_MS,
    ).catch(() => undefined);
    const head = !state?.fatal && typeof state?.head === "string" && /^[0-9a-f]{40,64}$/.test(state.head.trim()) ? state.head.trim() : undefined;
    const prefix = `VM 사본 ${mapping.vm}(${config.host})`;
    if (!head) return `${prefix}의 현재 리비전을 읽지 못했다(알 수 없음). 게시한 ${commit}에 맞추려면: ${command}`;
    if (head === commit) return `${prefix}가 이미 게시한 ${commit}과 같다.`;
    const known = await run("git", ["cat-file", "-e", `${head}^{commit}`], { cwd: root, env: GIT_RUN_ENV });
    const ancestry = known.code === 0 ? (await run("git", ["merge-base", "--is-ancestor", head, commit], { cwd: root, env: GIT_RUN_ENV })).code : -1;
    const relation = ancestry === 0 ? "게시한 커밋보다 뒤처졌다" : ancestry === 1 ? "게시한 커밋의 조상이 아니다" : "게시한 커밋과의 관계를 판정하지 못했다";
    const snapshot = state?.snapshot === head ? " (임시 스냅샷)" : "";
    return `${prefix}가 아직 ${head}${snapshot}이다 — ${relation}(게시: ${commit}). 맞추려면: ${command}`;
  } catch {
    return undefined;
  }
}

/**
 * 게시 직후 호출한다. 게시한 브랜치와 커밋을 VM 사본 브랜치에 fast-forward로 맞추고 결과를 한 줄로 돌려 준다.
 * 설정·매핑이 없으면 undefined(조용히 건너뜀). 브랜치를 모르거나 검사가 다음 게시로 미뤄진 경우(`deferred`)는 동기화하지 않고
 * 안내만 한다. 잠금이 잡혀 있으면 기다리지 않고 건너뛴다. 어떤 실패도 던지지 않아 게시 결과를 바꾸지 않는다.
 */
export async function vmAfterPublish(roots: string[], commit: string, options: { branch?: string; deferred?: boolean }, deps: VmAutoSyncDeps = {}): Promise<string | undefined> {
  if (process.platform === "win32") return undefined;
  if (!options.branch || options.deferred) return vmCopyHint(roots, commit, { ...deps, branch: options.branch });
  try {
    const config = await (deps.readConfig ?? defaultReadConfig)();
    const found = await mapped(config, roots);
    if (!found) return undefined;
    const signals = [AbortSignal.timeout(deps.syncTimeoutMs ?? AUTO_SYNC_TIMEOUT_MS), ...(deps.signal ? [deps.signal] : [])];
    const base = defaultDeps(found.root, deps.run ?? runProcess, AbortSignal.any(signals));
    const result = await runVmBuild({ repo: found.root, mode: "commit", revision: commit, branch: options.branch }, {
      ...base, readConfig: async () => config, ...(deps.lockDir ? { lockDir: deps.lockDir } : {}),
    });
    const prefix = `VM 사본 ${found.mapping.vm}(${config.host})`;
    if (result.ok && result.status === "synced") return `${prefix}를 ${options.branch}의 ${commit}로 fast-forward했다.`;
    if (result.ok && result.status === "already-current") return `${prefix}가 이미 ${options.branch}의 ${commit}이다.`;
    const reason = (result.reason ?? result.status).replace(/\s*\n\s*/g, " ").trim();
    return `VM 자동 동기화를 건너뛰었다: ${reason}. 직접 맞추려면: ${vmSyncCommand(found.root, commit, options.branch)}`;
  } catch {
    return undefined;
  }
}

/** 코어의 background job 등록 함수(git_finalize가 쓰는 `startBackgroundJob`과 같은 모양). */
export type StartVmJob = (label: string, run: (signal: AbortSignal) => Promise<{ text: string; details: unknown }>) => string;

/**
 * 게시 결과가 VM 동기화를 기다리지 않게 한다(2026-12-07 사용자 요청: 게시 성공과 VM 동기화 상태를 분리). 매핑된 저장소면
 * vmAfterPublish를 별도 background job으로 돌리고, job id와 「아직 완료되지 않음」을 적은 줄을 바로 돌려 준다. 동기화·이미 같음·
 * 건너뜀과 그 사유는 job 결과로 따로 도착한다. job을 쓸 수 없으면(함수가 없거나 등록이 실패하면) 지금처럼 기다려 결과 줄을 돌려 준다.
 */
export async function vmAfterPublishJob(roots: string[], commit: string, options: { branch?: string; deferred?: boolean },
  startJob: StartVmJob | undefined, deps: VmAutoSyncDeps = {}): Promise<string | undefined> {
  if (process.platform === "win32") return undefined;
  // A deferred session-branch push, or one without a target branch, never syncs; its guidance line stays in the result.
  if (!startJob || !options.branch || options.deferred) return vmAfterPublish(roots, commit, options, deps);
  const config = await (deps.readConfig ?? defaultReadConfig)().catch(() => undefined);
  const found = config && await mapped(config, roots);
  if (!config || !found) return undefined;
  const target = `VM 사본 ${found.mapping.vm}(${config.host})`;
  let id: string;
  try {
    // The job outlives the publication call, so only its own signal (cancel) and vmAfterPublish's time limit stop it.
    id = startJob(`vm_sync ${found.mapping.vm}: ${commit.slice(0, 12)}`, async (signal) => {
      const line = await vmAfterPublish(roots, commit, options, { ...deps, readConfig: async () => config, signal });
      return { text: line ?? `${target} 동기화 결과를 얻지 못했다. 직접 맞추려면: ${vmSyncCommand(found.root, commit, options.branch)}`,
        details: { vm: found.mapping.vm, commit, branch: options.branch ?? null } };
    });
  } catch {
    return vmAfterPublish(roots, commit, options, deps);
  }
  return `${target} 동기화는 게시와 별도로 job ${id}에서 진행 중이다(아직 완료되지 않았다). VM에서 빌드·실행·확인할 작업이면 그 job 결과가 도착한 뒤 진행한다.`;
}
