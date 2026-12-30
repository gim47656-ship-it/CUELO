/**
 * Remote candidate verification for configured finalize checks.
 *
 * A repository opts in with `.finalize-remote.json` on its published target branch. Only the copy on the
 * trusted target tip counts: the publication candidate itself can neither enable, widen nor weaken this
 * path, and a candidate that changes the policy file, the workflow it names or a delegated check definition
 * is checked locally instead. The candidate commit is pushed to `refs/cuelo-candidates/<commit>` in the same
 * (private) remote and the workflow is dispatched on the target branch, so the published workflow
 * definition runs the candidate's own checks. Evidence is a completed run of that workflow whose blob at the
 * run's head_sha equals the trusted blob, whose title names the candidate tree and job set, and whose every
 * requested job succeeded. Nothing here turns an unreachable service, a refused push or a missing permission
 * into a pass: before anything is dispatched, when GitHub's billing refused the run before any job started, or when
 * GitHub assigns no runner to the waiting jobs for RUNNER_WAIT_MS, the caller falls back to running the checks
 * locally; otherwise only a verified successful run passes.
 */
import { createHash, randomBytes } from "node:crypto";
import { availableParallelism } from "node:os";
import type { Exec } from "./cross-review";

export const FINALIZE_REMOTE_CONFIG = ".finalize-remote.json";
export const CANDIDATE_REF_PREFIX = "refs/cuelo-candidates/";
const RUN_MAX_AGE_MS = 7 * 24 * 3_600_000;
const DISPATCH_FIND_MS = 120_000;
/** A normal run gets its runners within seconds; on 2026-12-30 four runs stayed queued for 31 to 60 minutes each. */
const RUNNER_WAIT_MS = 10 * 60_000;
const LOG_TAIL_LINES = 50;
const ACTIVE = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);

type ReadGit = (args: string[]) => ReturnType<Exec>;
export type CheckDefinition = { name: string; paths: string[]; command: string[]; timeoutSeconds: number };
export type RemoteConfig = { version: 1; workflow: string; ref: string; checks: Record<string, number> };
export type RemotePlan = {
  remote: string;
  /** The remote's single effective push URL; the candidate is pushed here and nowhere else. */
  pushUrl: string;
  slug: string;
  workflow: string;
  workflowPath: string;
  ref: string;
  trustedBase: string;
  workflowBlob: string;
  configBlob: string;
  /** `definition` is the trusted check JSON; only a selected check with exactly that definition is delegated. */
  checks: { name: string; shards: number; definition: string }[];
};
export type RemoteRun = { runId: number; url: string; reused: boolean; seconds: number; jobs: string[] };
export type RemoteHandle = { reused: boolean; runId?: number; wait: () => Promise<RemoteRun>; cancel: () => Promise<void> };

/** The delegated checks have no remote verdict; the caller may run all of them locally. */
export class RemoteUnavailable extends Error {}
/** A verified run of the trusted workflow failed a required job of this candidate. */
export class RemoteChecksFailed extends Error {}

export type RemoteOptions = {
  exec: Exec;
  /** Git executable used for this repository. */
  git: string;
  root: string;
  signal?: AbortSignal;
  pollMs?: number;
  waitMs?: number;
  /** How long the waiting jobs may go without a runner before the checks move to this machine. */
  runnerWaitMs?: number;
  onProgress?: (text: string) => void;
  now?: () => number;
};

function hasOnlyKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every((key) => keys.includes(key)) && keys.every((key) => Object.hasOwn(value, key));
}

export function parseRemoteConfig(source: string): RemoteConfig {
  const value: unknown = JSON.parse(source);
  if (!hasOnlyKeys(value, ["version", "workflow", "ref", "checks"]) || value.version !== 1) throw new Error("expected exactly version 1, workflow, ref and checks");
  const { workflow, ref, checks } = value;
  if (typeof workflow !== "string" || !/^[\w.-]+\.ya?ml$/.test(workflow)) throw new Error("workflow must be a file name in .github/workflows");
  if (typeof ref !== "string" || !/^[\w][\w./-]*$/.test(ref) || ref.includes("..") || ref.endsWith("/") || ref.endsWith(".lock")) throw new Error("ref must be a branch name");
  if (checks === null || typeof checks !== "object" || Array.isArray(checks)) throw new Error("checks must map check names to shard counts");
  const entries = Object.entries(checks);
  if (entries.length === 0 || entries.length > 8) throw new Error("checks must name 1..8 checks");
  for (const [name, shards] of entries) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error(`invalid check name ${JSON.stringify(name)}`);
    if (typeof shards !== "number" || !Number.isInteger(shards) || shards < 1 || shards > 9) throw new Error(`check ${name}: shards must be 1..9`);
  }
  return { version: 1, workflow, ref, checks: Object.fromEntries(entries) as Record<string, number> };
}

export function githubSlug(url: string): string | undefined {
  const match = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url.trim());
  return match ? `${match[1]}/${match[2]}` : undefined;
}

/** `candidate <suite> <index>/<count>`: the trusted workflow's job names, one per shard. */
export function requiredJobs(plan: Pick<RemotePlan, "checks">): { suite: string; shard: string }[] {
  return plan.checks.flatMap(({ name, shards }) => Array.from({ length: shards }, (_, index) => ({ suite: name, shard: `${index + 1}/${shards}` })));
}

export function remoteSpec(plan: Pick<RemotePlan, "checks" | "workflowBlob">): string {
  return createHash("sha256").update(JSON.stringify([plan.workflowBlob, requiredJobs(plan)])).digest("hex").slice(0, 16);
}

const titlePrefix = (tree: string, spec: string) => `finalize-candidate ${tree} ${spec} `;

async function gitText(git: ReadGit, args: string[]): Promise<string | undefined> {
  const result = await git(args);
  return result.code === 0 ? result.stdout.trim() : undefined;
}

async function blobAt(git: ReadGit, commitish: string, path: string): Promise<string | undefined> {
  const entry = await gitText(git, ["ls-tree", "--full-tree", commitish, "--", path]);
  const match = entry ? /^100(?:644|755) blob ([0-9a-f]{40,64})\t/.exec(entry) : null;
  return match?.[1];
}

/** Local checks finish sooner than a remote run on a PC with at least this many cores. */
export const LOCAL_CHECK_CORES = 8;

/**
 * Which selected checks the trusted target tip delegates. Returns undefined when the target has no policy (every
 * other repository keeps its local checks unchanged) and a note when a policy exists but cannot be used.
 */
export async function planRemoteChecks(options: {
  git: ReadGit;
  remote: string;
  branch: string;
  trustedBase?: string;
  selected: readonly CheckDefinition[];
  trustedChecks: (base: string) => Promise<readonly CheckDefinition[]>;
  env?: NodeJS.ProcessEnv;
  /** Defaults to os.availableParallelism(). */
  cores?: number;
}): Promise<{ plan?: RemotePlan; note?: string } | undefined> {
  const { git, remote, branch } = options;
  const base = options.trustedBase ?? await gitText(git, ["rev-parse", "--verify", "-q", `refs/remotes/${remote}/${branch}^{commit}`]);
  if (!base) return undefined;
  const configBlob = await blobAt(git, base, FINALIZE_REMOTE_CONFIG);
  if (!configBlob) return undefined;
  const mode = (options.env ?? process.env).CUELO_FINALIZE_REMOTE;
  if (mode === "off") return { note: "Remote candidate checks are off (CUELO_FINALIZE_REMOTE=off); the checks ran locally." };
  // 2026-12-06 measured: remote publications took p50 388s (n=8) against 213s (n=42) for the same checks run locally before
  // delegation, because a 2-core runner shard takes 6 minutes. A PC with LOCAL_CHECK_CORES or more runs them locally (user
  // decision); smaller PCs and cloud hosts keep delegating. CUELO_FINALIZE_REMOTE=on forces delegation.
  const cores = options.cores ?? availableParallelism();
  if (mode !== "on" && cores >= LOCAL_CHECK_CORES) return { note: `This PC has ${cores} cores, so the checks ran locally (remote delegation is for fewer than ${LOCAL_CHECK_CORES}; CUELO_FINALIZE_REMOTE=on forces it).` };
  let config: RemoteConfig;
  try {
    config = parseRemoteConfig((await git(["cat-file", "blob", configBlob])).stdout);
  } catch (error) {
    return { note: `The trusted ${FINALIZE_REMOTE_CONFIG} is invalid (${error instanceof Error ? error.message : String(error)}); the checks ran locally.` };
  }
  if (config.ref !== branch) return undefined;
  const trusted = new Map((await options.trustedChecks(base)).map((check) => [check.name, JSON.stringify(check)]));
  const checks = options.selected
    .filter((check) => Object.hasOwn(config.checks, check.name) && trusted.get(check.name) === JSON.stringify(check)
      && JSON.stringify(check.command) === JSON.stringify(["node", "bin/ci-local.mjs", check.name]))
    .map((check) => ({ name: check.name, shards: config.checks[check.name], definition: JSON.stringify(check) }));
  if (!checks.length) return undefined;
  const changed = options.selected.filter((check) => Object.hasOwn(config.checks, check.name) && trusted.get(check.name) !== JSON.stringify(check));
  // The one effective push URL (after insteadOf/pushInsteadOf) names both where the candidate goes and whose API is asked.
  // Several push URLs, or one that names another repository than the fetch URL behind the trusted tip, would send the
  // candidate somewhere this check never consults, so they keep the checks local.
  const urls = (await gitText(git, ["remote", "get-url", "--push", "--all", remote]))?.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) ?? [];
  if (urls.length !== 1) return { note: `${remote} has ${urls.length} push URLs; the checks ran locally.` };
  const slug = githubSlug(urls[0]);
  if (!slug) return { note: `${remote} does not push to GitHub; the checks ran locally.` };
  const fetchSlug = githubSlug(await gitText(git, ["remote", "get-url", remote]) ?? "");
  if (fetchSlug?.toLowerCase() !== slug.toLowerCase()) return { note: `${remote} pushes to ${slug} but fetches from ${fetchSlug ?? "a non-GitHub URL"}; the checks ran locally.` };
  const workflowPath = `.github/workflows/${config.workflow}`;
  const workflowBlob = await blobAt(git, base, workflowPath);
  if (!workflowBlob) return { note: `The trusted target has no ${workflowPath}; the checks ran locally.` };
  return {
    plan: { remote, pushUrl: urls[0], slug, workflow: config.workflow, workflowPath, ref: config.ref, trustedBase: base, workflowBlob, configBlob, checks },
    note: changed.length ? `Changed check definitions ran locally: ${changed.map((check) => check.name).join(", ")}.` : undefined,
  };
}

/** A candidate that edits the remote policy or its workflow is verified locally; the trusted copies decide nothing about it. */
export async function candidatePolicyChange(git: ReadGit, plan: RemotePlan, tree: string): Promise<string | undefined> {
  const [config, workflow] = await Promise.all([blobAt(git, tree, FINALIZE_REMOTE_CONFIG), blobAt(git, tree, plan.workflowPath)]);
  const changed = [config !== plan.configBlob && FINALIZE_REMOTE_CONFIG, workflow !== plan.workflowBlob && plan.workflowPath].filter(Boolean);
  return changed.length ? `The candidate changes ${changed.join(" and ")}, so its checks ran locally.` : undefined;
}

/** Deterministic commit for a finalize candidate tree: the same tree on the same parent always gives the same candidate. */
export async function candidateCommit(exec: Exec, git: string, root: string, tree: string, parent: string): Promise<string> {
  const body = `tree ${tree}\nparent ${parent}\nauthor CUELO finalize <finalize@cuelo.invalid> 0 +0000\ncommitter CUELO finalize <finalize@cuelo.invalid> 0 +0000\n\nfinalize candidate\n`;
  const result = await exec(git, ["hash-object", "-t", "commit", "-w", "--stdin"], { cwd: root, stdin: Buffer.from(body) });
  const commit = result.stdout.trim();
  if (result.code !== 0 || !/^[0-9a-f]{40,64}$/.test(commit)) throw new Error(`git hash-object -t commit: ${(result.stderr || result.stdout).trim() || `exit ${result.code}`}`);
  return commit;
}

type Run = { id: number; html_url: string; display_title: string; path: string; event: string; head_branch: string; head_sha: string;
  status: string; conclusion: string | null; created_at: string; run_started_at?: string; updated_at: string };
type Job = { id: number; name: string; status: string; conclusion: string | null; steps?: unknown[]; runner_id?: number | null };

/** Platform refusals GitHub reports only as a check-run annotation; the text shown is ours, never the remote one. */
const STARTUP_BLOCKS: [RegExp, string][] = [
  [/^The job was not started because recent account payments have failed or your spending limit needs to be increased\b/,
    "recent account payments have failed or the spending limit needs to be increased (GitHub Billing & plans)"],
  [/^The job was not started because an Actions budget is preventing further use\b/, "an Actions budget is preventing further use (GitHub billing budgets)"],
];
/** A failed job that no runner picked up and that ran no step: it has no log to quote. */
const neverStarted = (job: Job) => job.conclusion === "failure" && Array.isArray(job.steps) && job.steps.length === 0 && !job.runner_id;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, ms);
    const stop = () => { clearTimeout(timer); reject(signal!.reason); };
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/**
 * Finds a reusable or running verification of this exact tree and job set, or pushes the candidate and dispatches one.
 * Throws RemoteUnavailable only while nothing has been dispatched. The handle's wait throws it only when a trusted run was
 * refused for billing before any job started, or when its jobs only waited for a runner for `runnerWaitMs`; every other
 * later failure is an error, never a pass.
 */
export async function startRemoteVerification(plan: RemotePlan, candidate: { commit: string; tree: string }, options: RemoteOptions): Promise<RemoteHandle> {
  const { exec, root, signal } = options;
  const now = options.now ?? Date.now;
  const ghRaw = async (args: string[]) => {
    const result = await exec("gh", ["api", ...args], { cwd: root });
    signal?.throwIfAborted();
    if (result.code !== 0) throw new Error(`gh api ${args.filter((arg) => !arg.startsWith("inputs[")).join(" ")}: ${(result.stderr || result.stdout).trim().split("\n").at(-1) || `exit ${result.code}`}`);
    return result.stdout;
  };
  const gh = async (args: string[]): Promise<unknown> => {
    const text = await ghRaw(args);
    return text.trim() ? JSON.parse(text) : undefined;
  };
  const git: ReadGit = (args) => exec(options.git, args, { cwd: root });
  const jobs = requiredJobs(plan);
  const names = jobs.map(({ suite, shard }) => `candidate ${suite} ${shard}`);
  const spec = remoteSpec(plan);
  const prefix = titlePrefix(candidate.tree, spec);
  /** Dispatches of this workflow in the reuse window, newest first (at most ten pages). */
  const listRuns = async () => {
    const since = new Date(now() - RUN_MAX_AGE_MS).toISOString().slice(0, 19);
    const found: Run[] = [];
    for (let page = 1; page <= 10; page++) {
      const listed = ((await gh([`repos/${plan.slug}/actions/workflows/${plan.workflow}/runs?event=workflow_dispatch&branch=${encodeURIComponent(plan.ref)}`
        + `&created=${encodeURIComponent(`>=${since}`)}&per_page=100&page=${page}`])) as { workflow_runs?: Run[] })?.workflow_runs ?? [];
      found.push(...listed);
      if (listed.length < 100) break;
    }
    return found;
  };
  const blobVerified = new Map<string, boolean>();
  const trustedDefinition = async (sha: string) => {
    let known = blobVerified.get(sha);
    if (known === undefined) {
      let blob = await blobAt(git, sha, plan.workflowPath);
      if (!blob) blob = ((await gh([`repos/${plan.slug}/contents/${plan.workflowPath}?ref=${sha}`]).catch(() => undefined)) as { sha?: string } | undefined)?.sha;
      known = blob === plan.workflowBlob;
      blobVerified.set(sha, known);
    }
    return known;
  };
  // Evidence older than the reuse window is not reused: runner images and toolchains move under an unchanged workflow file.
  const shapeOk = (run: Run) => run.path === plan.workflowPath && run.event === "workflow_dispatch" && run.head_branch === plan.ref
    && run.display_title.startsWith(prefix) && now() - Date.parse(run.created_at) < RUN_MAX_AGE_MS;
  /** success: every required job of a trusted, successful run passed. Otherwise the failing jobs (empty when the run itself is unusable). */
  const verify = async (run: Run): Promise<{ ok: true } | { ok: false; failed: Job[]; reason: string; unstarted?: Job[] }> => {
    if (!shapeOk(run)) return { ok: false, failed: [], reason: `run ${run.id} is not a dispatch of ${plan.workflowPath} on ${plan.ref} for tree ${candidate.tree}` };
    if (!await trustedDefinition(run.head_sha)) return { ok: false, failed: [], reason: `run ${run.id} used a ${plan.workflowPath} that differs from the trusted ${plan.ref} copy` };
    const listed = ((await gh([`repos/${plan.slug}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`])) as { jobs?: Job[] })?.jobs ?? [];
    const failed: Job[] = [];
    for (const name of names) {
      const matching = listed.filter((job) => job.name === name);
      if (matching.length !== 1 || matching[0].conclusion !== "success") failed.push(matching[0] ?? { id: 0, name, status: "missing", conclusion: null });
    }
    if (run.status === "completed" && run.conclusion === "success" && !failed.length) return { ok: true };
    return { ok: false, failed, reason: `run ${run.id} concluded ${run.conclusion ?? run.status}`, unstarted: listed.filter(neverStarted) };
  };
  /** No job of any attempt ran. A job list that does not fit one page proves nothing. */
  const noneRan = async (run: Run) => {
    const all = (await gh([`repos/${plan.slug}/actions/runs/${run.id}/jobs?filter=all&per_page=100`])) as { total_count?: number; jobs?: Job[] } | undefined;
    const jobs = all?.jobs ?? [];
    return run.conclusion === "failure" && all?.total_count === jobs.length && jobs.every((job) => neverStarted(job) || job.conclusion === "skipped");
  };
  /** Why a never-started job of a trusted run was refused. An unreadable or unknown reason is said so; the run stays failed. */
  const startupBlock = async (job: Job) => {
    let why: string;
    let known: string | undefined;
    try {
      const notes = (await gh([`repos/${plan.slug}/check-runs/${job.id}/annotations`])) as { annotation_level?: unknown; message?: unknown }[];
      const messages = notes.filter((note) => note.annotation_level === "failure").map((note) => String(note.message));
      known = STARTUP_BLOCKS.find(([pattern]) => messages.some((message) => pattern.test(message)))?.[1];
      why = known ?? "GitHub gave no recognized reason";
    } catch {
      why = "the reason could not be read from GitHub";
    }
    return { known: known !== undefined, text: `${job.name} was not started (no step ran): ${why}.` };
  };
  const seconds = (run: Run) => Math.max(0, Math.round((Date.parse(run.updated_at) - Date.parse(run.run_started_at ?? run.created_at)) / 1000));
  const unavailable = (error: unknown, what: string) => {
    if (signal?.aborted) return error;
    return new RemoteUnavailable(`${what}: ${error instanceof Error ? error.message : String(error)}`);
  };

  // Nothing is dispatched until the push below, so any failure up to there leaves the checks to run locally.
  let joined: number | undefined;
  try {
    const runs = (await listRuns()).filter(shapeOk).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    for (const run of runs.filter((item) => item.status === "completed" && item.conclusion === "success")) {
      if ((await verify(run)).ok) {
        const result: RemoteRun = { runId: run.id, url: run.html_url, reused: true, seconds: seconds(run), jobs: names };
        return { reused: true, runId: run.id, wait: async () => result, cancel: async () => {} };
      }
    }
    joined = runs.find((run) => ACTIVE.has(run.status))?.id;
  } catch (error) {
    throw unavailable(error, "GitHub Actions is not reachable");
  }
  // Each dispatch owns its candidate ref, so a concurrent identical dispatch can never delete another one's checkout input.
  const nonce = randomBytes(8).toString("hex");
  const pushRef = `${CANDIDATE_REF_PREFIX}${candidate.commit}/${nonce}`;
  let pushed = false;
  let runId = joined;
  let ours = joined === undefined;
  // `pushed` stays set until the deletion succeeds, so a failed delete is retried by the next cleanup (after the wait).
  const cleanup = async () => {
    if (!pushed) return;
    const result = await exec(options.git, ["push", "--no-verify", plan.pushUrl, `:${pushRef}`], { cwd: root }).catch(() => undefined);
    if (result?.code === 0) pushed = false;
  };
  const cancelRun = async (id: number) => {
    await exec("gh", ["api", "-X", "POST", `repos/${plan.slug}/actions/runs/${id}/cancel`], { cwd: root }).catch(() => undefined);
  };
  const cancel = async () => {
    if (ours && runId !== undefined) await cancelRun(runId);
    await cleanup();
  };
  /** The run of this dispatch's nonce; `lookupFailed` tells an unreachable list from an empty one. */
  const findByNonce = async (ms: number) => {
    const deadline = now() + ms;
    let lookupFailed = false;
    for (;;) {
      const listed = await listRuns().catch(() => {
        lookupFailed = true;
        return [] as Run[];
      });
      const found = listed.find((run) => run.display_title === `${prefix}${nonce}`)?.id;
      if (found !== undefined || now() > deadline) return { found, lookupFailed };
      await sleep(Math.min(3_000, options.pollMs ?? 3_000), signal);
    }
  };
  let dispatchAttempted = false;
  if (ours) {
    try {
      const result = await exec(options.git, ["push", "--no-verify", "--porcelain", plan.pushUrl, `+${candidate.commit}:${pushRef}`], { cwd: root });
      pushed = result.code === 0;
      signal?.throwIfAborted();
      if (!pushed) throw new RemoteUnavailable(`could not push the candidate to ${plan.pushUrl} ${pushRef}: ${(result.stderr || result.stdout).trim().split("\n").at(-1)}`);
      // Called without the abort check so an accepted dispatch's run ID is kept and can be cancelled below.
      dispatchAttempted = true;
      const dispatched = await exec("gh", ["api", "-X", "POST", `repos/${plan.slug}/actions/workflows/${plan.workflow}/dispatches`, "-f", `ref=${plan.ref}`,
        "-f", `inputs[ref]=${pushRef}`, "-f", `inputs[commit]=${candidate.commit}`, "-f", `inputs[tree]=${candidate.tree}`,
        "-f", `inputs[jobs]=${JSON.stringify(jobs)}`, "-f", `inputs[spec]=${spec}`, "-f", `inputs[nonce]=${nonce}`, "-F", "return_run_details=true"], { cwd: root });
      let reported: unknown;
      if (dispatched.code === 0) {
        try { reported = dispatched.stdout.trim() ? (JSON.parse(dispatched.stdout) as { workflow_run_id?: unknown }).workflow_run_id : undefined; } catch { /* look the run up by its nonce */ }
      }
      if (typeof reported === "number") runId = reported;
      signal?.throwIfAborted();
      if (runId === undefined) {
        // A failed request may still have been accepted (lost response): look for its run before treating it as never dispatched.
        const failed = dispatched.code !== 0;
        const lookup = await findByNonce(failed ? 30_000 : DISPATCH_FIND_MS);
        runId = lookup.found;
        if (runId === undefined) {
          const detail = (dispatched.stderr || dispatched.stdout).trim().split("\n").at(-1) || `exit ${dispatched.code}`;
          // Only a rejected request seen against a readable run list proves nothing was dispatched.
          if (failed && !lookup.lookupFailed) throw new RemoteUnavailable(`could not dispatch ${plan.workflowPath}: ${detail}`);
          throw new Error(`dispatched ${plan.workflowPath} for ${candidate.commit} (${failed ? detail : "accepted"}), but its run could not be found; nothing passed. Call the publication tool again.`);
        }
      }
      // Two callers can list before either dispatches. The older run wins: a newer duplicate cancels itself and joins it.
      const older = (await listRuns().catch(() => [] as Run[])).filter((run) => shapeOk(run) && run.id < runId! && ACTIVE.has(run.status))
        .sort((a, b) => a.id - b.id)[0];
      if (older) {
        await cancel();
        ours = false;
        runId = older.id;
      }
    } catch (error) {
      if (runId === undefined && dispatchAttempted) {
        // An accepted dispatch whose ID never arrived (aborted, or not yet listed): one last lookup, without the abort
        // check, so its run can still be cancelled.
        const listed = await exec("gh", ["api", `repos/${plan.slug}/actions/workflows/${plan.workflow}/runs?event=workflow_dispatch&branch=${encodeURIComponent(plan.ref)}&per_page=30`], { cwd: root })
          .catch(() => undefined);
        try {
          runId = ((JSON.parse(listed?.code === 0 ? listed.stdout : "{}") as { workflow_runs?: Run[] }).workflow_runs ?? []).find((run) => run.display_title === `${prefix}${nonce}`)?.id;
        } catch { /* nothing to cancel that can be named */ }
      }
      await cancel();
      throw error;
    }
  }
  const id = runId!;
  const wait = async (): Promise<RemoteRun> => {
    const pollMs = options.pollMs ?? 15_000;
    const deadline = now() + (options.waitMs ?? 60 * 60_000);
    let announced = false;
    const runnerWaitMs = options.runnerWaitMs ?? RUNNER_WAIT_MS;
    let waitingSince: number | undefined;
    let finished = -1;
    /** Some job waits for a runner, none runs and none failed. An unreadable, partial or empty job list proves nothing. */
    const onlyWaiting = async () => {
      const listed = (await gh([`repos/${plan.slug}/actions/runs/${id}/jobs?filter=latest&per_page=100`]).catch(() => undefined)) as { total_count?: number; jobs?: Job[] } | undefined;
      const jobs = listed?.jobs;
      if (!Array.isArray(jobs) || listed?.total_count !== jobs.length || !jobs.every(Boolean)) return false;
      const done = jobs.filter((job) => job.status === "completed");
      const progressed = done.length !== finished;
      finished = done.length;
      return !progressed && done.length < jobs.length
        && jobs.every((job) => job.status === "completed" ? job.conclusion === "success" || job.conclusion === "skipped" : job.status === "queued" && !job.runner_id);
    };
    try {
      for (;;) {
        const run = (await gh([`repos/${plan.slug}/actions/runs/${id}`])) as Run;
        if (!announced) {
          options.onProgress?.(`Remote candidate checks${ours ? "" : " (joined a running verification)"}: ${run.html_url}`);
          announced = true;
        }
        if (run.status === "completed") {
          const verdict = await verify(run);
          if (verdict.ok) return { runId: id, url: run.html_url, reused: !ours, seconds: seconds(run), jobs: names };
          const failures = verdict.failed.filter((job) => job.conclusion === "failure");
          const trusted = shapeOk(run) && await trustedDefinition(run.head_sha);
          if (trusted && verdict.unstarted?.length && await noneRan(run)) {
            const blocks = await Promise.all(verdict.unstarted.map(startupBlock));
            if (blocks.every((block) => block.known)) throw new RemoteUnavailable(`${blocks[0].text} ${run.html_url}`);
          }
          if (!failures.length || !trusted) {
            const blocked = trusted ? await Promise.all((verdict.unstarted ?? []).slice(0, 3).map(startupBlock)) : [];
            throw new Error(`Remote candidate checks did not pass: ${verdict.reason}${verdict.failed.length ? ` (${verdict.failed.map((job) => `${job.name}: ${job.conclusion ?? job.status}`).join(", ")})` : ""}. ${blocked.map((block) => `${block.text} `).join("")}${run.html_url}`);
          }
          const tails = await Promise.all(failures.slice(0, 3).map(async (job) => {
            if (neverStarted(job)) return `--- ${job.name} ---\n${(await startupBlock(job)).text}`;
            const log = await exec("gh", ["api", `repos/${plan.slug}/actions/jobs/${job.id}/logs`], { cwd: root });
            const lines = log.code === 0 ? log.stdout.split(/\r?\n/).map((line) => line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "")).filter((line) => line.trim() && !line.startsWith("##[")) : [];
            return `--- ${job.name} ---\n${lines.slice(-LOG_TAIL_LINES).join("\n").slice(-6_000) || "(log unavailable)"}`;
          }));
          throw new RemoteChecksFailed(`Remote candidate checks failed: ${failures.map((job) => job.name).join(", ")} (${run.html_url}).\n${tails.join("\n")}`);
        }
        waitingSince = await onlyWaiting() ? waitingSince ?? now() : undefined;
        signal?.throwIfAborted();
        if (waitingSince !== undefined && now() - waitingSince >= runnerWaitMs) {
          await cancel();
          throw new RemoteUnavailable(`GitHub assigned no runner to the waiting jobs for ${Math.round(runnerWaitMs / 60_000)} minutes. ${run.html_url}`);
        }
        if (now() > deadline) throw new Error(`Remote candidate run ${run.html_url} did not finish within ${Math.round((options.waitMs ?? 3_600_000) / 60_000)} minutes; nothing passed.`);
        await sleep(pollMs, signal);
      }
    } catch (error) {
      if (signal?.aborted) await cancel();
      throw error;
    } finally {
      await cleanup();
    }
  };
  return { reused: false, runId: id, wait, cancel };
}
