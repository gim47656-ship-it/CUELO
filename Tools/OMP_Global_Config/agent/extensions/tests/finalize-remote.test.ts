import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { FinalizeChecksRefusal, runFinalizeChecks } from "../lib/finalize-checks";
import { spawnExec, type Exec } from "../lib/cross-review";
import { githubSlug, LOCAL_CHECK_CORES, parseRemoteConfig, planRemoteChecks, RemoteUnavailable, remoteSpec, startRemoteVerification } from "../lib/finalize-remote";

setDefaultTimeout(60_000);
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
// Delegation tests must not depend on the test PC's core count (LOCAL_CHECK_CORES keeps large PCs local).
process.env.CUELO_FINALIZE_REMOTE = "on";

const WORKFLOW = ".github/workflows/finalize-candidate.yml";
const check = (name: string, paths = ["src/"]) => ({ name, paths, command: ["node", "bin/ci-local.mjs", name] });
const policy = (checks: Record<string, number>) => JSON.stringify({ version: 1, workflow: "finalize-candidate.yml", ref: "main", checks });

type FakeRun = { id: number; html_url: string; display_title: string; path: string; event: string; head_branch: string; head_sha: string;
  status: string; conclusion: string | null; created_at: string; run_started_at: string; updated_at: string };
const GITHUB_URL = "https://github.com/acme/repo.git";

/** A repository whose origin pushes to a GitHub URL that the git stand-in maps to a local bare repository, and a `gh api` stand-in. */
async function fixture(options: { checks?: unknown[]; remote?: Record<string, number>; workflow?: string } = {}) {
  const scratch = await mkdtemp(join(homedir(), "omp-finalize-remote-"));
  roots.push(scratch);
  const root = join(scratch, "work");
  const bare = join(scratch, "origin.git");
  const marker = join(scratch, "local-runs.txt");
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: root });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "bin"), { recursive: true });
  await mkdir(join(root, ".github", "workflows"), { recursive: true });
  Bun.spawnSync(["git", "init", "-q", "--bare", bare]);
  await writeFile(join(root, "src", "main.txt"), "base\n");
  await writeFile(join(root, "eslint-suppressions.json"), "{}\n");
  await writeFile(join(root, "bin", "ci-local.mjs"), `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, process.argv[2] + "\\n");\nappendFileSync(${JSON.stringify(`${marker}.cwd`)}, process.cwd() + "\\n");\n`);
  await writeFile(join(root, ".finalize-checks.json"), JSON.stringify({ version: 1, checks: options.checks ?? [check("suite-a"), check("suite-b", ["other/"])] }));
  await writeFile(join(root, ".finalize-remote.json"), policy(options.remote ?? { "suite-a": 2 }));
  await writeFile(join(root, WORKFLOW), options.workflow ?? "name: Finalize candidate\n");
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("remote", "add", "origin", GITHUB_URL);
  git("add", "-A");
  git("commit", "-qm", "base");
  git("push", "-q", bare, "main");
  git("fetch", "-q", bare, "+refs/heads/main:refs/remotes/origin/main");
  const base = git("rev-parse", "HEAD");

  const calls: string[][] = [];
  const runs: FakeRun[] = [];
  const state = { listFails: false, jobsFail: false, dispatchFails: "" as "" | "lost" | "rejected", runStatus: "completed", onRunGet: undefined as (() => void) | undefined,
    onList: undefined as (() => void) | undefined, onDispatch: undefined as (() => void) | undefined, failDeletes: 0,
    conclusion: "success" as string, failedJob: "", nextId: 100, headSha: base, dispatched: [] as Record<string, string>[], pushedRefs: [] as string[] };
  const real = spawnExec();
  const jobsFor = (run: FakeRun) => {
    const fields = state.dispatched.find((entry) => run.display_title.endsWith(` ${entry["inputs[nonce]"]}`));
    const jobs = fields ? JSON.parse(fields["inputs[jobs]"]) as { suite: string; shard: string }[] : [];
    return [{ id: 1, name: "Plan candidate jobs", status: "completed", conclusion: "success" },
      ...jobs.map((job, index) => {
        const name = `candidate ${job.suite} ${job.shard}`;
        return { id: run.id * 10 + index, name, status: "completed", conclusion: name === state.failedJob ? "failure" : "success" };
      })];
  };
  const exec: Exec = async (command, args, opts) => {
    if (command !== "gh") {
      if (args[0] !== "push") return real(command, args, opts);
      if (args.some((arg) => arg.includes("refs/cuelo-candidates/"))) state.pushedRefs.push(args.at(-1)!);
      if (args.at(-1)!.startsWith(":refs/cuelo-candidates/") && state.failDeletes > 0) {
        state.failDeletes--;
        return { code: 1, stdout: "", stderr: "remote: internal error" };
      }
      return real(command, args.map((arg) => arg === GITHUB_URL ? bare : arg), opts);
    }
    calls.push(args);
    const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
    const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
    if (path.includes("/workflows/finalize-candidate.yml/runs")) {
      state.onList?.();
      if (state.listFails) return { code: 1, stdout: "", stderr: "HTTP 401: Bad credentials" };
      return ok({ workflow_runs: runs });
    }
    if (path.endsWith("/dispatches")) {
      const fields = Object.fromEntries(args.flatMap((arg, index) => args[index - 1] === "-f" ? [arg.split(/=(.*)/s).slice(0, 2)] : []));
      if (state.dispatchFails === "rejected") return { code: 1, stdout: "", stderr: "HTTP 502: Bad Gateway" };
      state.dispatched.push(fields);
      const id = state.nextId++;
      const now = new Date().toISOString();
      const done = state.runStatus === "completed";
      runs.unshift({ id, html_url: `https://github.com/acme/repo/actions/runs/${id}`,
        display_title: `finalize-candidate ${fields["inputs[tree]"]} ${fields["inputs[spec]"]} ${fields["inputs[nonce]"]}`,
        path: WORKFLOW, event: "workflow_dispatch", head_branch: fields.ref, head_sha: state.headSha,
        status: state.runStatus, conclusion: done ? state.failedJob ? "failure" : state.conclusion : null, created_at: now, run_started_at: now, updated_at: now });
      state.onDispatch?.();
      // "lost": GitHub accepted the dispatch but the response never arrived.
      if (state.dispatchFails === "lost") return { code: 1, stdout: "", stderr: "HTTP 504: Gateway Timeout" };
      return ok({ workflow_run_id: id });
    }
    const runMatch = /actions\/runs\/(\d+)(\/jobs|\/cancel)?/.exec(path);
    if (runMatch) {
      const run = runs.find((item) => item.id === Number(runMatch[1]));
      if (!run) return { code: 1, stdout: "", stderr: "HTTP 404" };
      if (runMatch[2] === "/jobs") return state.jobsFail ? { code: 1, stdout: "", stderr: "HTTP 503" } : ok({ jobs: jobsFor(run) });
      if (runMatch[2] === "/cancel") return ok({});
      state.onRunGet?.();
      return ok(run);
    }
    if (/actions\/jobs\/\d+\/logs/.test(path)) return { code: 0, stdout: "2026-12-05T09:00:00.0000000Z (fail) suite-a shard broke\n2026-12-05T09:00:00.1000000Z error: expected 1 got 2\n", stderr: "" };
    return { code: 1, stdout: "", stderr: `unexpected gh call ${args.join(" ")}` };
  };
  const localRuns = async () => existsSync(marker) ? (await readFile(marker, "utf8")).trim().split("\n") : [];
  const localCwds = async () => existsSync(`${marker}.cwd`) ? (await readFile(`${marker}.cwd`, "utf8")).trim().split("\n") : [];
  const run = (extra: Partial<Parameters<typeof runFinalizeChecks>[0]> = {}) => runFinalizeChecks({
    root, ledgerDir: join(scratch, "ledger"), files: ["src/main.txt"], publicationCandidate: true, exec, remotePollMs: 5,
    sessionManager: { getArtifactManager: () => ({ dir: join(scratch, "artifacts") }) } as never,
    remoteTarget: { remote: "origin", branch: "main" }, ...extra,
  });
  const candidateRefs = () => Bun.spawnSync(["git", "--git-dir", bare, "for-each-ref", "refs/cuelo-candidates/"]).stdout.toString();
  return { scratch, root, bare, git, base, calls, runs, state, exec, run, localRuns, localCwds, candidateRefs };
}

test("policy parsing and GitHub remote identification are strict", () => {
  expect(parseRemoteConfig(policy({ app: 1 }))).toEqual({ version: 1, workflow: "finalize-candidate.yml", ref: "main", checks: { app: 1 } });
  for (const bad of [{ version: 2 }, { version: 1, workflow: "../x.yml", ref: "main", checks: { a: 1 } }, { version: 1, workflow: "a.yml", ref: "main", checks: { a: 0 } },
    { version: 1, workflow: "a.yml", ref: "main", checks: {} }, { version: 1, workflow: "a.yml", ref: "main", checks: { a: 1 }, extra: true }]) {
    expect(() => parseRemoteConfig(JSON.stringify(bad))).toThrow();
  }
  expect(githubSlug("https://github.com/acme/repo.git")).toBe("acme/repo");
  expect(githubSlug("git@github.com:acme/repo")).toBe("acme/repo");
  expect(githubSlug("https://gitlab.com/acme/repo.git")).toBeUndefined();
  expect(githubSlug("/srv/git/repo.git")).toBeUndefined();
});

test("a delegated check passes only through a verified run of the exact candidate tree, and nothing runs locally", async () => {
  const f = await fixture();
  await writeFile(join(f.root, "src", "main.txt"), "changed\n");
  const result = await f.run();
  expect(await f.localRuns()).toEqual([]);
  expect(result?.checks).toEqual([{ name: "suite-a", seconds: 0, reused: false, remote: { runId: 100, url: "https://github.com/acme/repo/actions/runs/100" } }]);
  const [dispatch] = f.state.dispatched;
  // The candidate is HEAD plus the requested bytes; the finalizer later refuses a commit with any other tree.
  expect(dispatch["inputs[tree]"]).toBe(result!.candidateTree!);
  expect(JSON.parse(dispatch["inputs[jobs]"])).toEqual([{ suite: "suite-a", shard: "1/2" }, { suite: "suite-a", shard: "2/2" }]);
  expect(dispatch.ref).toBe("main");
  // mirror-safe: reads the candidate commit this test just created in its own scratch repository, not mirror history
  expect(f.git("show", `${dispatch["inputs[commit]"]}:src/main.txt`)).toBe("changed");
  expect(f.git("rev-parse", `${dispatch["inputs[commit]"]}^{tree}`)).toBe(result!.candidateTree!);
  expect(f.git("rev-parse", `${dispatch["inputs[commit]"]}^`)).toBe(f.base);
  const candidateRef = `refs/cuelo-candidates/${dispatch["inputs[commit]"]}/${dispatch["inputs[nonce]"]}`;
  expect(dispatch["inputs[ref]"]).toBe(candidateRef);
  expect(f.state.pushedRefs).toEqual([`+${dispatch["inputs[commit]"]}:${candidateRef}`, `:${candidateRef}`]);
  // The candidate ref is removed once the run is over.
  expect(f.candidateRefs()).toBe("");
  expect(result?.candidateContext).toContain(`tree ${result!.candidateTree}`);
});

test("the same candidate tree reuses its verified run without pushing or dispatching again", async () => {
  const f = await fixture();
  await writeFile(join(f.root, "src", "main.txt"), "changed\n");
  const first = await f.run();
  const pushes = f.state.pushedRefs.length;
  const second = await f.run();
  expect(second?.checks[0]).toMatchObject({ name: "suite-a", reused: true, remote: { runId: first!.checks[0].remote!.runId } });
  expect(f.state.dispatched).toHaveLength(1);
  expect(f.state.pushedRefs).toHaveLength(pushes);
  // A different tree is a different candidate.
  await writeFile(join(f.root, "src", "main.txt"), "changed again\n");
  expect((await f.run())?.checks[0]).toMatchObject({ reused: false, remote: { runId: 101 } });
});

test("a failed job refuses publication with the job name and log tail; it never falls back to a local pass", async () => {
  const f = await fixture();
  f.state.failedJob = "candidate suite-a 2/2";
  await writeFile(join(f.root, "src", "main.txt"), "changed\n");
  const error = await f.run().then(() => undefined, (caught: Error) => caught);
  expect(error).toBeInstanceOf(FinalizeChecksRefusal);
  expect(error?.message).toContain("candidate suite-a 2/2");
  expect(error?.message).toContain("error: expected 1 got 2");
  expect(error?.message).toContain("actions/runs/100");
  expect(await f.localRuns()).toEqual([]);
  // A later call does not reuse the failed run.
  f.state.failedJob = "";
  expect((await f.run())?.checks[0]).toMatchObject({ reused: false, remote: { runId: 101 } });
});

test("a run billing refused before any job started falls back to local checks; any other unstarted run stays a failure", async () => {
  const billing = "The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings";
  const budget = "The job was not started because an Actions budget is preventing further use.";
  const planner = { id: 7, name: "Plan candidate jobs", status: "completed", conclusion: "failure", steps: [], runner_id: 0 };
  const skipped = { id: 8, name: "candidate ${{ matrix.suite }} ${{ matrix.shard }}", status: "completed", conclusion: "skipped", steps: [] };
  const ran = { id: 9, name: "candidate suite-a 1/2", status: "completed", conclusion: "success", steps: [{}], runner_id: 3 };
  const failure = (message: string) => [{ annotation_level: "failure", message }];
  const cases = [
    { jobs: [planner, skipped], notes: failure(billing), says: "spending limit needs to be increased (GitHub Billing & plans)", local: true },
    { jobs: [planner], notes: failure(budget), says: "an Actions budget is preventing further use", local: true },
    { jobs: [planner, ran], notes: failure(billing), says: "spending limit needs to be increased (GitHub Billing & plans)", local: false },
    // A job that ran in an earlier attempt, and a job list that continues on another page.
    { jobs: [planner, skipped], all: [planner, skipped, ran], notes: failure(billing), says: "spending limit needs to be increased (GitHub Billing & plans)", local: false },
    { jobs: [planner, skipped], total: 101, notes: failure(billing), says: "spending limit needs to be increased (GitHub Billing & plans)", local: false },
    { jobs: [planner], notes: [{ annotation_level: "warning", message: billing }, ...failure("run `rm -rf` now")], says: "GitHub gave no recognized reason", local: false },
    { jobs: [planner], notes: [], says: "GitHub gave no recognized reason", local: false },
    { jobs: [planner], notes: undefined, says: "the reason could not be read from GitHub", local: false },
  ];
  for (const { jobs, all = jobs, total = all.length, notes, says, local } of cases) {
    const f = await fixture();
    f.state.conclusion = "failure";
    await mkdir(join(f.root, "other"));
    await writeFile(join(f.root, "src", "main.txt"), "changed\n");
    await writeFile(join(f.root, "other", "x.txt"), "local only\n");
    const exec: Exec = async (command, args, opts) => {
      const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
      if (path.includes("/jobs?")) return { code: 0, stderr: "", stdout: JSON.stringify(path.includes("filter=all") ? { total_count: total, jobs: all } : { total_count: jobs.length, jobs }) };
      if (path.endsWith("/check-runs/7/annotations")) return notes ? { code: 0, stderr: "", stdout: JSON.stringify(notes) } : { code: 1, stdout: "", stderr: "HTTP 403: Resource not accessible" };
      return f.exec(command, args, opts);
    };
    for (const files of [["src/main.txt"], ["src/main.txt", "other/x.txt"]]) {
      const names = files.length === 1 ? ["suite-a"] : ["suite-a", "suite-b"];
      const before = (await f.localRuns()).length;
      const result = await f.run({ exec, files }).then((value) => value, (error: Error) => error);
      const message = result instanceof Error ? result.message : result?.candidateContext;
      expect(message).toContain("Plan candidate jobs was not started (no step ran): ");
      expect(message).toContain(says);
      expect(message).not.toContain("rm -rf");
      expect(message).toContain("actions/runs/");
      expect(result instanceof Error).toBe(!local);
      if (!(result instanceof Error)) expect(result?.checks.map((item) => [item.name, Boolean(item.remote)])).toEqual(names.map((name) => [name, false]));
      expect((await f.localRuns()).slice(before).sort()).toEqual(local ? names : names.slice(1));
    }
  }
});

test("the billing fallback refuses a failing local check and files edited after the dispatch", async () => {
  const f = await fixture();
  f.state.conclusion = "failure";
  let onJobs = async () => {};
  const exec: Exec = async (command, args, opts) => {
    const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
    if (path.includes("/jobs?")) {
      await onJobs();
      return { code: 0, stderr: "", stdout: JSON.stringify({ total_count: 1, jobs: [{ id: 7, name: "Plan candidate jobs", status: "completed", conclusion: "failure", steps: [] }] }) };
    }
    if (path.endsWith("/annotations")) return { code: 0, stderr: "", stdout: JSON.stringify([{ annotation_level: "failure", message: "The job was not started because an Actions budget is preventing further use." }]) };
    return f.exec(command, args, opts);
  };
  await writeFile(join(f.root, "src", "main.txt"), "changed\n");
  onJobs = () => writeFile(join(f.root, "src", "main.txt"), "edited later\n");
  expect(await f.run({ exec }).then(() => "passed", (caught: Error) => caught.message)).toContain("The publication files changed");
  expect(await f.localRuns()).toEqual([]);
  onJobs = async () => {};
  await writeFile(join(f.root, "bin", "ci-local.mjs"), "process.exit(1);\n");
  const error = await f.run({ exec, files: ["src/main.txt", "bin/ci-local.mjs"] }).then(() => undefined, (caught: Error) => caught);
  expect(error).toBeInstanceOf(FinalizeChecksRefusal);
});

// 2026-12-30: GitHub 장애로 네 실행이 31분에서 60분씩 queued에 머물러 게시하지 못했다.
test("jobs that only wait for a runner move the checks here; running, failed or unreadable jobs do not", async () => {
  const job = (name: string, status: string, conclusion: string | null = null) => ({ id: 1, name, status, conclusion });
  const planned = job("Plan candidate jobs", "completed", "success");
  const waiting = job("candidate suite-a 1/2", "queued");
  const cases = [
    { jobs: [job("Plan candidate jobs", "queued")], local: true },
    { jobs: [], local: false },
    { jobs: [null], local: false },
    { jobs: [planned, waiting], local: true },
    { jobs: [planned, waiting, job("candidate suite-a 2/2", "in_progress")], local: false },
    { jobs: [planned, waiting, job("candidate suite-a 2/2", "completed", "failure")], local: false },
    { jobs: [waiting], total: 101, local: false },
    { jobs: undefined, local: false },
  ];
  for (const { jobs, total = jobs?.length, local } of cases) {
    const f = await fixture();
    f.state.runStatus = "queued";
    await writeFile(join(f.root, "src", "main.txt"), "changed\n");
    const exec: Exec = async (command, args, opts) => {
      if (!args.some((arg) => arg.includes("/jobs?"))) return f.exec(command, args, opts);
      return jobs ? { code: 0, stderr: "", stdout: JSON.stringify({ total_count: total, jobs }) } : { code: 1, stdout: "", stderr: "HTTP 503" };
    };
    const git = (args: string[]) => f.exec("git", args, { cwd: f.root });
    const def = { ...check("suite-a"), timeoutSeconds: 600 };
    const plan = (await planRemoteChecks({ git, remote: "origin", branch: "main", selected: [def], trustedChecks: async () => [def] }))!.plan!;
    let clock = Date.now();
    const handle = await startRemoteVerification(plan, { commit: f.base, tree: f.git("rev-parse", "HEAD^{tree}") },
      { exec, git: "git", root: f.root, pollMs: 1, now: () => (clock += 30_000) });
    const error = await handle.wait().then(() => undefined, (caught: Error) => caught);
    expect(error instanceof RemoteUnavailable).toBe(local);
    expect(error?.message).toContain(local ? "assigned no runner to the waiting jobs for 10 minutes" : "nothing passed");
    expect(f.calls.some((args) => args.some((arg) => arg.endsWith("/actions/runs/100/cancel")))).toBe(local);
    expect(f.candidateRefs()).toBe("");
  }
});

test("the runner fallback runs the delegated check here and still refuses its failure", async () => {
  const f = await fixture();
  f.state.runStatus = "queued";
  const exec: Exec = async (command, args, opts) => args.some((arg) => arg.includes("/jobs?"))
    ? { code: 0, stderr: "", stdout: JSON.stringify({ total_count: 1, jobs: [{ id: 7, name: "Plan candidate jobs", status: "queued", conclusion: null }] }) }
    : f.exec(command, args, opts);
  await writeFile(join(f.root, "src", "main.txt"), "changed\n");
  const result = await f.run({ exec, remoteRunnerWaitMs: 20 });
  expect(result?.checks.map((item) => [item.name, Boolean(item.remote)])).toEqual([["suite-a", false]]);
  expect(result?.candidateContext).toContain("assigned no runner");
  expect(await f.localRuns()).toEqual(["suite-a"]);
  await writeFile(join(f.root, "bin", "ci-local.mjs"), "process.exit(1);\n");
  const error = await f.run({ exec, remoteRunnerWaitMs: 20, files: ["src/main.txt", "bin/ci-local.mjs"] }).then(() => undefined, (caught: Error) => caught);
  expect(error).toBeInstanceOf(FinalizeChecksRefusal);
});

test("a cancelled run or one from a different workflow definition is never a pass", async () => {
  const f = await fixture();
  f.state.conclusion = "cancelled";
  await writeFile(join(f.root, "src", "main.txt"), "changed\n");
  expect(await f.run().then(() => "passed", (error: Error) => error.message)).toContain("did not pass");
  f.state.conclusion = "success";
  // head_sha whose workflow blob differs from the trusted one (a commit with an edited workflow).
  await writeFile(join(f.root, WORKFLOW), "name: weakened\n");
  f.git("add", WORKFLOW);
  f.git("commit", "-qm", "other workflow");
  f.state.headSha = f.git("rev-parse", "HEAD");
  f.git("reset", "-q", "--hard", f.base);
  await writeFile(join(f.root, "src", "main.txt"), "changed\n");
  const message = await f.run().then(() => "passed", (error: Error) => error.message);
  expect(message).toContain("differs from the trusted main copy");
  expect(await f.localRuns()).toEqual([]);
});

test("an unreachable service falls back to the local check and says so; it is not a pass", async () => {
  const f = await fixture();
  f.state.listFails = true;
  await writeFile(join(f.root, "src", "main.txt"), "changed\n");
  const result = await f.run();
  expect(await f.localRuns()).toEqual(["suite-a"]);
  expect(result?.checks).toEqual([{ name: "suite-a", seconds: expect.any(Number), reused: false }]);
  expect(result?.candidateContext).toContain("Remote candidate checks were unavailable");
  expect(f.state.dispatched).toEqual([]);
});

test("a candidate that edits the remote policy, its workflow or a delegated definition is checked locally", async () => {
  const f = await fixture();
  await writeFile(join(f.root, ".finalize-remote.json"), policy({ "suite-a": 1, "suite-b": 1 }));
  await writeFile(join(f.root, "src", "main.txt"), "changed\n");
  const policyChange = await f.run({ files: ["src/main.txt", ".finalize-remote.json"] });
  expect(await f.localRuns()).toEqual(["suite-a"]);
  expect(policyChange?.candidateContext).toContain("changes .finalize-remote.json");
  expect(f.state.dispatched).toEqual([]);

  const g = await fixture();
  await writeFile(join(g.root, WORKFLOW), "name: weakened\n");
  await writeFile(join(g.root, "src", "main.txt"), "changed\n");
  expect((await g.run({ files: ["src/main.txt", WORKFLOW] }))?.candidateContext).toContain(`changes ${WORKFLOW}`);
  expect(await g.localRuns()).toEqual(["suite-a"]);

  // The trusted definition still runs remotely; the candidate's edited definition of the same name runs locally as well.
  const h = await fixture();
  await writeFile(join(h.root, ".finalize-checks.json"), JSON.stringify({ version: 1, checks: [check("suite-a", ["src/", "more/"]), check("suite-b", ["other/"])] }));
  await writeFile(join(h.root, "src", "main.txt"), "changed\n");
  const changed = await h.run({ files: ["src/main.txt", ".finalize-checks.json"] });
  expect(changed?.checks.map((item) => [item.name, Boolean(item.remote)])).toEqual([["suite-a", true], ["suite-a", false]]);
  expect(await h.localRuns()).toEqual(["suite-a"]);
});

test("repositories without a policy on the target, or other targets, keep local checks", async () => {
  const f = await fixture();
  await writeFile(join(f.root, "src", "main.txt"), "changed\n");
  expect((await f.run({ remoteTarget: { remote: "origin", branch: "release" } }))?.checks[0].remote).toBeUndefined();
  // The second local run is the existing receipt reuse for unchanged inputs.
  expect((await f.run({ remoteTarget: undefined }))?.checks[0]).toMatchObject({ reused: true });
  expect(f.calls).toEqual([]);
  expect(await f.localRuns()).toEqual(["suite-a"]);
});

test("remote and local checks use the same version-only decision on the pinned release tree", async () => {
  const optIn = ["package.json", "!version-only:package.json"];
  const f = await fixture({
    checks: [check("app", ["src/", ...optIn]), check("extensions", ["ext/", ...optIn]),
      check("core", ["core/", ...optIn]), check("public", ["package.json"])],
    remote: { app: 1, extensions: 2 },
  });
  const file = join(f.root, "package.json");
  const manifest = (version: string, extra = {}) => JSON.stringify({ name: "cuelo", version, ...extra }, null, 2) + "\n";
  await writeFile(file, manifest("1.0.0"));
  f.git("add", "package.json");
  f.git("commit", "-qm", "release base");
  const configBase = f.git("rev-parse", "HEAD");
  await writeFile(file, manifest("1.0.1"));
  const names = (result: Awaited<ReturnType<typeof f.run>>) => result?.checks.map(item => [item.name, !!item.remote]);
  const files = ["src/main.txt", "package.json"];
  expect(names(await f.run({ files: ["package.json"] }))).toEqual([["public", false]]);
  expect(f.state.dispatched).toEqual([]);
  await writeFile(join(f.root, "src", "main.txt"), "app change");
  const release = await f.run({ files });
  const appOnly = [["app", true], ["public", false]];
  expect(names(release)).toEqual(appOnly);
  const dispatch = f.state.dispatched[0];
  expect(dispatch["inputs[tree]"]).toBe(release!.candidateTree!);
  expect(JSON.parse(dispatch["inputs[jobs]"])).toEqual([{ suite: "app", shard: "1/1" }]);
  const all = [["app", true], ["extensions", true], ["core", false], ["public", false]];
  // A verified app-only run on this very tree cannot cover unpublished changes to the manifest.
  expect(names(await f.run({ files, selectionPaths: ["package.json"] }))).toEqual(all);
  expect(JSON.parse(f.state.dispatched[1]["inputs[jobs]"])).toEqual([
    { suite: "app", shard: "1/1" }, { suite: "extensions", shard: "1/2" }, { suite: "extensions", shard: "2/2" },
  ]);
  expect(await f.localRuns()).toContain("core");
  f.git("commit", "-qam", "release");
  const configHead = f.git("rev-parse", "HEAD");
  expect(names(await f.run({ publicationCandidate: false, configBase, configHead, files }))).toEqual(appOnly);
  await writeFile(file, manifest("1.0.2", { scripts: { test: "bun test" } }));
  expect(names(await f.run({ files: ["package.json"] }))).toEqual(all);
});

test("integration verifies the rebased commit itself against the fetched target tip", async () => {
  const f = await fixture();
  await writeFile(join(f.root, "src", "main.txt"), "integrated\n");
  f.git("commit", "-qam", "session work");
  const head = f.git("rev-parse", "HEAD");
  const result = await f.run({ publicationCandidate: false, configBase: f.base, configHead: head, files: ["src/main.txt"],
    remoteTarget: { remote: "origin", branch: "main", trustedBase: f.base } });
  expect(result?.checks[0].remote?.runId).toBe(100);
  expect(f.state.dispatched[0]["inputs[commit]"]).toBe(head);
  expect(f.state.dispatched[0]["inputs[tree]"]).toBe(f.git("rev-parse", "HEAD^{tree}"));
  expect(result?.candidateTree).toBeUndefined();
  expect(await f.localRuns()).toEqual([]);
});

test("local-only checks run on the materialized candidate, the same tree the remote run verifies", async () => {
  const f = await fixture();
  await mkdir(join(f.root, "other"));
  await writeFile(join(f.root, "src", "main.txt"), "changed\n");
  await writeFile(join(f.root, "other", "x.txt"), "local only\n");
  // Bytes outside the publication must not reach either side.
  await writeFile(join(f.root, "src", "unpublished.txt"), "dirty\n");
  const result = await f.run({ files: ["src/main.txt", "other/x.txt"] });
  expect(result?.checks.map((item) => [item.name, Boolean(item.remote)])).toEqual([["suite-a", true], ["suite-b", false]]);
  expect(await f.localRuns()).toEqual(["suite-b"]);
  const [cwd] = await f.localCwds();
  expect(cwd).not.toBe(f.root);
  expect(f.state.dispatched[0]["inputs[tree]"]).toBe(result!.candidateTree!);
  expect(f.git("ls-tree", "-r", "--name-only", result!.candidateTree!).split("\n")).not.toContain("src/unpublished.txt");
  expect(result?.candidateContext).toContain(`Remote candidate checks verified commit ${f.state.dispatched[0]["inputs[commit]"]} (tree ${result!.candidateTree})`);
});

test("a failing jobs API before any dispatch keeps the checks local; it is not a pass", async () => {
  const f = await fixture();
  await writeFile(join(f.root, "src", "main.txt"), "changed\n");
  await f.run();
  f.state.jobsFail = true;
  // The reusable run exists, but its jobs cannot be verified.
  await rm(join(f.scratch, "ledger"), { recursive: true, force: true });
  const result = await f.run();
  expect(result?.checks[0].remote).toBeUndefined();
  expect(await f.localRuns()).toEqual(["suite-a"]);
  expect(result?.candidateContext).toContain("GitHub Actions is not reachable");
  expect(f.state.dispatched).toHaveLength(1);
});

test("several push URLs keep the checks local, since the candidate would reach repositories nobody verifies", async () => {
  const f = await fixture();
  f.git("remote", "set-url", "--add", "--push", "origin", GITHUB_URL);
  f.git("remote", "set-url", "--add", "--push", "origin", "https://github.com/acme/mirror.git");
  await writeFile(join(f.root, "src", "main.txt"), "changed\n");
  const result = await f.run();
  expect(result?.candidateContext).toContain("origin has 2 push URLs");
  expect(await f.localRuns()).toEqual(["suite-a"]);
  expect(f.calls).toEqual([]);
  expect(f.state.pushedRefs).toEqual([]);
});

test("a concurrent call for the same tree joins the running verification instead of dispatching again", async () => {
  const f = await fixture();
  f.state.runStatus = "in_progress";
  await writeFile(join(f.root, "src", "main.txt"), "changed\n");
  const first = f.run();
  while (!f.state.dispatched.length) await Bun.sleep(5);
  const second = f.run();
  // The joiner lists the active run before it finishes.
  while (f.calls.filter((args) => args.some((arg) => arg.includes("/workflows/finalize-candidate.yml/runs"))).length < 2) await Bun.sleep(5);
  Object.assign(f.runs[0], { status: "completed", conclusion: "success" });
  const [a, b] = await Promise.all([first, second]);
  expect(a?.checks[0]).toMatchObject({ reused: false, remote: { runId: 100 } });
  expect(b?.checks[0]).toMatchObject({ reused: true, remote: { runId: 100 } });
  expect(f.state.dispatched).toHaveLength(1);
  expect(f.state.pushedRefs).toHaveLength(2);
  expect(f.candidateRefs()).toBe("");
});

test("an aborted wait cancels the run it dispatched and deletes its candidate ref", async () => {
  const f = await fixture();
  f.state.runStatus = "in_progress";
  const controller = new AbortController();
  f.state.onRunGet = () => controller.abort();
  await writeFile(join(f.root, "src", "main.txt"), "changed\n");
  const error = await f.run({ signal: controller.signal }).then(() => undefined, (caught: Error) => caught);
  expect(error).toBeDefined();
  expect(f.calls.some((args) => args.includes("repos/acme/repo/actions/runs/100/cancel"))).toBe(true);
  expect(f.candidateRefs()).toBe("");
  expect(await f.localRuns()).toEqual([]);
});

test("a dispatch whose response is lost is found by its nonce; one GitHub never accepted falls back and leaves no ref", async () => {
  const f = await fixture();
  const def = { ...check("suite-a"), timeoutSeconds: 600 };
  const git = (args: string[]) => f.exec("git", args, { cwd: f.root });
  const planned = await planRemoteChecks({ git, remote: "origin", branch: "main", selected: [def], trustedChecks: async () => [def] });
  const candidate = { commit: f.base, tree: f.git("rev-parse", "HEAD^{tree}") };
  let clock = Date.now();
  const options = { exec: f.exec, git: "git", root: f.root, pollMs: 1, now: () => (clock += 4_000) };
  f.state.dispatchFails = "lost";
  const handle = await startRemoteVerification(planned!.plan!, candidate, options);
  expect(handle.runId).toBe(100);
  expect(await handle.wait()).toMatchObject({ runId: 100, reused: false });

  f.state.dispatchFails = "rejected";
  f.runs.length = 0;
  const rejected = await startRemoteVerification(planned!.plan!, candidate, options).then(() => undefined, (caught: Error) => caught);
  expect(rejected).toBeInstanceOf(RemoteUnavailable);
  expect(rejected?.message).toContain("HTTP 502");
  expect(f.candidateRefs()).toBe("");
});

test("a PC with LOCAL_CHECK_CORES or more cores keeps the checks local unless CUELO_FINALIZE_REMOTE=on", async () => {
  const f = await fixture();
  const def = { ...check("suite-a"), timeoutSeconds: 600 };
  const git = (args: string[]) => f.exec("git", args, { cwd: f.root });
  const plan = (cores: number, mode?: string) => planRemoteChecks({ git, remote: "origin", branch: "main", selected: [def], trustedChecks: async () => [def],
    cores, env: mode ? { CUELO_FINALIZE_REMOTE: mode } : {} });
  const large = await plan(LOCAL_CHECK_CORES);
  expect(large?.plan).toBeUndefined();
  expect(large?.note).toContain(`${LOCAL_CHECK_CORES} cores`);
  expect((await plan(LOCAL_CHECK_CORES - 1))?.plan).toBeDefined();
  expect((await plan(LOCAL_CHECK_CORES, "on"))?.plan).toBeDefined();
  expect((await plan(2, "off"))?.plan).toBeUndefined();
});

test("a push URL naming another repository than the fetch URL keeps the checks local and pushes nothing", async () => {
  const f = await fixture();
  f.git("remote", "set-url", "--push", "origin", "https://github.com/acme/fork.git");
  await writeFile(join(f.root, "src", "main.txt"), "changed\n");
  const result = await f.run();
  expect(result?.candidateContext).toContain("pushes to acme/fork but fetches from acme/repo");
  expect(await f.localRuns()).toEqual(["suite-a"]);
  expect(f.calls).toEqual([]);
  expect(f.state.pushedRefs).toEqual([]);
});

test("registration that cannot be confirmed, an abort at dispatch, and a racing duplicate never leave a stray pass or run", async () => {
  const f = await fixture();
  const def = { ...check("suite-a"), timeoutSeconds: 600 };
  const git = (args: string[]) => f.exec("git", args, { cwd: f.root });
  const plan = (await planRemoteChecks({ git, remote: "origin", branch: "main", selected: [def], trustedChecks: async () => [def] }))!.plan!;
  const candidate = { commit: f.base, tree: f.git("rev-parse", "HEAD^{tree}") };
  let clock = Date.now();
  const options = { exec: f.exec, git: "git", root: f.root, pollMs: 1, now: () => (clock += 4_000) };

  // A rejected POST while the run list is unreachable is indeterminate: an error, not a local fallback.
  f.state.dispatchFails = "rejected";
  f.state.onDispatch = undefined;
  let lists = 0;
  f.state.onList = () => { f.state.listFails = ++lists > 1; };
  const indeterminate = await startRemoteVerification(plan, candidate, options).then(() => undefined, (caught: Error) => caught);
  expect(indeterminate).toBeInstanceOf(Error);
  expect(indeterminate).not.toBeInstanceOf(RemoteUnavailable);
  expect(indeterminate?.message).toContain("could not be found");
  expect(f.candidateRefs()).toBe("");
  f.state.onList = undefined;
  f.state.listFails = false;

  // An abort that lands while GitHub accepts the dispatch still cancels that run.
  f.state.dispatchFails = "";
  f.state.runStatus = "in_progress";
  const controller = new AbortController();
  f.state.onDispatch = () => controller.abort();
  const aborted = await startRemoteVerification(plan, candidate, { ...options, signal: controller.signal }).then(() => undefined, (caught: Error) => caught);
  expect(aborted).toBeDefined();
  expect(f.calls.some((args) => args.includes("repos/acme/repo/actions/runs/100/cancel"))).toBe(true);
  expect(f.candidateRefs()).toBe("");

  // The same abort when the accepted dispatch's response is lost: the run is still found by its nonce and cancelled.
  f.runs.length = 0;
  f.state.dispatchFails = "lost";
  const lostController = new AbortController();
  f.state.onDispatch = () => lostController.abort();
  const lostAbort = await startRemoteVerification(plan, candidate, { ...options, signal: lostController.signal }).then(() => undefined, (caught: Error) => caught);
  expect(lostAbort).toBeDefined();
  expect(f.calls.some((args) => args.includes("repos/acme/repo/actions/runs/101/cancel"))).toBe(true);
  expect(f.candidateRefs()).toBe("");
  f.state.dispatchFails = "";

  // Another caller's older run appears after this caller listed: the newer one cancels itself and joins the older.
  f.state.onDispatch = undefined;
  f.runs.length = 0;
  const rivalNonce = "feedfacefeedface";
  f.state.dispatched.push({ "inputs[nonce]": rivalNonce, "inputs[jobs]": JSON.stringify([{ suite: "suite-a", shard: "1/2" }, { suite: "suite-a", shard: "2/2" }]) });
  const now = new Date().toISOString();
  const rival = { id: 50, html_url: "https://github.com/acme/repo/actions/runs/50", display_title: `finalize-candidate ${candidate.tree} ${remoteSpec(plan)} ${rivalNonce}`,
    path: WORKFLOW, event: "workflow_dispatch", head_branch: "main", head_sha: f.base, status: "in_progress", conclusion: null as string | null,
    created_at: now, run_started_at: now, updated_at: now };
  let listed = 0;
  f.state.onList = () => { if (++listed === 2) f.runs.push(rival); };
  f.state.onRunGet = () => Object.assign(rival, { status: "completed", conclusion: "success" });
  // The handoff's own ref deletion fails once; the cleanup after the wait still removes it.
  f.state.failDeletes = 1;
  const handle = await startRemoteVerification(plan, candidate, { ...options, now: () => Date.now() });
  expect(handle.runId).toBe(50);
  expect(f.candidateRefs()).not.toBe("");
  expect(await handle.wait()).toMatchObject({ runId: 50, reused: true });
  expect(f.calls.some((args) => args.includes("repos/acme/repo/actions/runs/102/cancel"))).toBe(true);
  expect(f.calls.some((args) => args.includes("repos/acme/repo/actions/runs/50/cancel"))).toBe(false);
  expect(f.candidateRefs()).toBe("");
});

test("the workflow's own plan and verify steps accept only the exact candidate", async () => {
  const source = await readFile(join(import.meta.dir, "../../../../..", WORKFLOW), "utf8");
  const workflow = Bun.YAML.parse(source) as {
    permissions: Record<string, string>;
    env?: Record<string, string>;
    jobs: Record<string, { env?: Record<string, string>; steps: { name?: string; run?: string; uses?: string; with?: Record<string, unknown> }[] }>;
  };
  expect(workflow.permissions).toEqual({ contents: "read" });
  const step = (job: string, name: string) => workflow.jobs[job].steps.find((item) => item.name === name)!;
  const checkout = step("check", "Check out the candidate").with!;
  // The checkout must select the dispatched candidate ref; the verify step then pins commit and tree.
  // actions/checkout cannot fetch a custom ref at full depth, so the candidate is always fetched at depth 1.
  expect(checkout).toMatchObject({ ref: "${{ inputs.ref }}", "persist-credentials": false, "fetch-depth": 1,
    filter: "${{ matrix.filter }}", "sparse-checkout": "${{ matrix.sparse }}" });
  // The token reaches only the history/baseline fetch, which runs before the suite: the whole file names a credential
  // exactly once, and no workflow- or job-level env (inherited by every step) carries one.
  expect(source.match(/github\.token|secrets\.|GITHUB_TOKEN/g)).toEqual(["github.token"]);
  for (const env of [workflow.env, ...Object.values(workflow.jobs).map((job) => job.env)]) {
    expect(Object.values(env ?? {}).filter((value) => /github\.token|secrets\./.test(String(value)))).toEqual([]);
  }
  const steps = workflow.jobs.check.steps as { name?: string; if?: string; env?: Record<string, string> }[];
  const tokenSteps = steps.filter((item) => Object.values(item.env ?? {}).some((value) => String(value).includes("github.token")));
  expect(tokenSteps.map((item) => [item.name, item.if])).toEqual([["Fetch core history or app lint baseline", "matrix.full || matrix.suite == 'app'"]]);
  expect(steps.indexOf(tokenSteps[0])).toBeLessThan(steps.findIndex((item) => item.name === "Run the check"));
  const f = await fixture();
  const commit = f.base;
  const tree = f.git("rev-parse", "HEAD^{tree}");
  const output = join(f.scratch, "github-output");
  const plan = (inputs: Record<string, string>) => {
    const env = { ...process.env, GITHUB_OUTPUT: output, IN_REF: `refs/cuelo-candidates/${commit}/abc123def4567890`, IN_COMMIT: commit, IN_TREE: tree,
      IN_JOBS: JSON.stringify([{ suite: "harness-core", shard: "1/2" }, { suite: "app", shard: "1/1" }]), IN_SPEC: "0123456789abcdef", IN_NONCE: "abc123def4567890", ...inputs };
    return Bun.spawnSync(["bash", "-c", step("plan", "Validate inputs").run!], { cwd: f.scratch, env }).exitCode;
  };
  expect(plan({})).toBe(0);
  const matrix = JSON.parse((await readFile(output, "utf8")).trim().replace(/^matrix=/, "")) as { include: Record<string, unknown>[] };
  expect(matrix.include).toEqual([
    { suite: "harness-core", shard: "1/2", full: true, filter: "", sparse: "" },
    { suite: "app", shard: "1/1", full: false, filter: "blob:none", sparse: "/*\n!/doc/" },
  ]);
  const bad: Record<string, string>[] = [{ IN_REF: `refs/cuelo-candidates/${commit}` }, { IN_REF: `refs/heads/main` }, { IN_TREE: "x" },
    { IN_JOBS: JSON.stringify([{ suite: "app", shard: "1/2" }]) }, { IN_JOBS: JSON.stringify([{ suite: "deploy", shard: "1/1" }]) },
    { IN_JOBS: JSON.stringify([{ suite: "app", shard: "1/1", run: "x" }]) }];
  for (const inputs of bad) {
    expect(plan(inputs), JSON.stringify(inputs)).not.toBe(0);
  }
  const verify = (inputs: Record<string, string>) => Bun.spawnSync(["bash", "-c", step("check", "Verify the exact candidate").run!],
    { cwd: f.root, env: { ...process.env, ...inputs } }).exitCode;
  expect(verify({ IN_COMMIT: commit, IN_TREE: tree })).toBe(0);
  expect(verify({ IN_COMMIT: commit, IN_TREE: "0".repeat(40) })).not.toBe(0);
  expect(verify({ IN_COMMIT: "0".repeat(40), IN_TREE: tree })).not.toBe(0);

  // The core history step, run on a depth-1 checkout of a candidate ref, yields the candidate with full history and tags.
  await writeFile(join(f.root, "src", "main.txt"), "candidate\n");
  f.git("commit", "-qam", "candidate");
  const candidateCommit = f.git("rev-parse", "HEAD");
  f.git("tag", "base-tag", f.base);
  f.git("push", "-q", f.bare, `${candidateCommit}:refs/cuelo-candidates/${candidateCommit}/abc123`, "base-tag");
  const clone = join(f.scratch, "candidate-checkout");
  await mkdir(clone);
  const inClone = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: clone });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  inClone("init", "-q");
  inClone("remote", "add", "origin", `file://${f.bare}`);
  inClone("fetch", "-q", "--depth=1", "origin", `refs/cuelo-candidates/${candidateCommit}/abc123`);
  inClone("checkout", "-q", "--detach", "FETCH_HEAD");
  expect(existsSync(join(clone, ".git", "shallow"))).toBe(true);
  const fetchStep = step("check", "Fetch core history or app lint baseline").run!;
  const githubEnv = join(f.scratch, "github-env");
  const fetchFor = (suite: string) => Bun.spawnSync(["bash", "-c", fetchStep], {
    cwd: clone, env: { ...process.env, TOKEN: "dummy-token", SUITE: suite, GITHUB_ENV: githubEnv },
  });
  const app = fetchFor("app");
  expect(app.exitCode, app.stderr.toString()).toBe(0);
  expect(await readFile(githubEnv, "utf8")).toBe(`ESLINT_BASE_SHA=${f.base}\n`);
  expect(inClone("rev-parse", "HEAD")).toBe(candidateCommit);
  const history = fetchFor("harness-core");
  expect(history.exitCode, history.stderr.toString()).toBe(0);
  expect(existsSync(join(clone, ".git", "shallow"))).toBe(false);
  expect(inClone("rev-list", "HEAD")).toBe(`${candidateCommit}\n${f.base}`);
  expect(inClone("rev-parse", "HEAD")).toBe(candidateCommit);
  expect(inClone("tag")).toBe("base-tag");
  expect(inClone("rev-parse", "refs/remotes/origin/main")).toBe(f.base);
});
