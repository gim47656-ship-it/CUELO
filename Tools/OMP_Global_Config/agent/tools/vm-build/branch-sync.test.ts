import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vmAfterPublish, vmAfterPublishJob, type StartVmJob } from "./hint";
import { parseCliArgs, runVmBuild, withLock } from "./index";
import { RESULT_MARKER, runProcess, type Runner } from "./remote";
import type { VmState } from "./sync";

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const git = (cwd: string, ...args: string[]) => {
  const out = Bun.spawnSync({ cmd: ["git", ...args], cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x.invalid" } });
  if (out.exitCode !== 0) throw new Error(out.stderr.toString());
  return out.stdout.toString().trim();
};

/** main: M0 → M1, session worktree wt/x: M0 → W1(M0의 자식, main과 갈라짐). */
function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vm-branch-")));
  dirs.push(dir);
  const main = join(dir, "repo");
  mkdirSync(main);
  git(main, "init", "-q", "--initial-branch=main");
  writeFileSync(join(main, "a.txt"), "0\n");
  git(main, "add", "-A");
  git(main, "commit", "-q", "-m", "m0");
  const M0 = git(main, "rev-parse", "HEAD");
  const tree = join(dir, "wt");
  git(main, "worktree", "add", "-q", "-b", "wt/x", tree);
  writeFileSync(join(tree, "a.txt"), "w\n");
  git(tree, "commit", "-q", "-am", "w1");
  const W1 = git(tree, "rev-parse", "HEAD");
  writeFileSync(join(main, "a.txt"), "1\n");
  git(main, "commit", "-q", "-am", "m1");
  const M1 = git(main, "rev-parse", "HEAD");
  return { dir, main, tree, M0, M1, W1 };
}

function vmState(overrides: Partial<VmState>): VmState {
  return { head: "", branch: "main", branchTip: "", snapshotRef: "", returnBranch: "", status: "", statusCode: 0, has: [], temp: "C:\\T", localAppData: "C:\\L", ...overrides };
}

/** INSPECT에는 `inspect`를, APPLY에는 그 파라미터를 기록하고 `applied`를 돌려 주는 가짜 VM. */
function fakeVm(inspect: Partial<VmState>, applied: (params: any) => object = (p) => ({ head: p.commit, branch: p.detach ? "" : p.branch, status: "", steps: ["merge"] })) {
  const calls = { ssh: [] as string[], other: [] as string[], applyParams: [] as any[] };
  const run: Runner = async (command, args, options) => {
    if (command === "scp" || args.includes("scp")) { calls.other.push("scp"); return { code: 0, stdout: "", stderr: "", killed: false }; }
    if (command !== "ssh") return runProcess(command, args, options);
    const script = Buffer.from(String(args.at(-1)).split(" ").at(-1) ?? "", "base64").toString("utf16le");
    const params = JSON.parse(Buffer.from(script.match(/FromBase64String\('([^']+)'\)/)![1], "base64").toString());
    const isApply = script.includes("$steps = @()");
    calls.ssh.push(isApply ? "apply" : "inspect");
    let body: object;
    if (isApply) { calls.applyParams.push(params); body = applied(params); } else body = vmState({ ...inspect, branch: inspect.branch ?? "main" });
    return { code: 0, stdout: `${RESULT_MARKER}${Buffer.from(JSON.stringify(body), "utf8").toString("base64")}\n`, stderr: "", killed: false };
  };
  return { run, calls };
}

const deps = (f: ReturnType<typeof fixture>, run: Runner, cwd = f.tree) => ({
  run, cwd, now: () => 0, lockDir: join(f.dir, ".lock"), ledgerPath: join(f.dir, "b.jsonl"),
  readConfig: async () => ({ host: "vm", repos: [{ linux: f.main, vm: "D:\\r" }] }), saveLog: async () => "",
});

describe("vm_build branch + revision (A)", () => {
  test("fast-forwards the VM branch from a worktree whose HEAD is another branch", async () => {
    const f = fixture();
    const vm = fakeVm({ head: f.M0, branchTip: f.M0, has: [] });
    const result = await runVmBuild({ branch: "main", revision: f.M1 }, deps(f, vm.run));
    expect(result).toMatchObject({ ok: true, status: "synced", sync: { branch: "main", detached: false, vmHead: f.M1 } });
    expect(vm.calls.applyParams[0]).toMatchObject({ detach: false, commit: f.M1, branch: "main", leaveSnapshot: false, expectBranch: "main" });
    expect(vm.calls.other).toEqual(["scp"]);
  });

  test("works from a detached Linux checkout and an already-equal VM is current", async () => {
    const f = fixture();
    git(f.tree, "checkout", "-q", "--detach");
    const vm = fakeVm({ head: f.M1, branchTip: f.M1 });
    const result = await runVmBuild({ branch: "main", revision: f.M1 }, deps(f, vm.run));
    expect(result).toMatchObject({ ok: true, status: "already-current" });
    expect(vm.calls.ssh).toEqual(["inspect"]);
  });

  test("a VM detached at this tool's snapshot that left the branch returns and fast-forwards", async () => {
    const f = fixture();
    const vm = fakeVm({ head: f.W1, branch: "", branchTip: f.M0, snapshotRef: f.W1, returnBranch: "main" });
    const result = await runVmBuild({ branch: "main", revision: f.M1 }, deps(f, vm.run));
    expect(result).toMatchObject({ ok: true, status: "synced", sync: { detached: false } });
    expect(vm.calls.applyParams[0]).toMatchObject({ detach: false, leaveSnapshot: true, clearSnapshotRef: true });
  });

  test.each([
    ["VM on another branch", { head: "d".repeat(40), branch: "dev", branchTip: "e".repeat(40) }, "main 브랜치에 있지 않다"],
    ["dirty VM", { head: "M0", branchTip: "M0", status: " M a.txt" }, "건드리지 않는다"],
    ["foreign detached HEAD", { head: "d".repeat(40), branch: "", branchTip: "M0", returnBranch: "main" }, "이 도구가 만든 스냅샷이 아니다"],
    ["VM branch has a commit Linux lacks", { head: "c".repeat(40), branchTip: "c".repeat(40) }, "Linux에 없는 커밋"],
    ["VM branch diverged from the revision", { head: "W1", branchTip: "W1" }, "조상이 아니다"],
  ])("%s is blocked and nothing is applied", async (_name, inspect, reason) => {
    const f = fixture();
    const sub = (value: unknown) => (value === "M0" ? f.M0 : value === "W1" ? f.W1 : value);
    const vm = fakeVm(Object.fromEntries(Object.entries(inspect).map(([key, value]) => [key, sub(value)])) as Partial<VmState>);
    const result = await runVmBuild({ branch: "main", revision: f.M1 }, deps(f, vm.run));
    expect(result).toMatchObject({ ok: false, status: "blocked", reason: expect.stringContaining(reason) });
    expect(vm.calls.ssh).toEqual(["inspect"]);
    expect(vm.calls.other).toEqual([]);
  });

  test("a revision not reachable from the branch is refused before the VM is touched; origin/<branch> counts", async () => {
    const f = fixture();
    const vm = fakeVm({ head: f.M0, branchTip: f.M0 });
    const result = await runVmBuild({ branch: "main", revision: f.W1 }, deps(f, vm.run));
    expect(result).toMatchObject({ ok: false, status: "blocked", reason: expect.stringContaining("닿지 않는다") });
    expect(vm.calls.ssh).toEqual([]);
    // No local `feat`; only refs/remotes/origin/feat holds the commit.
    git(f.main, "update-ref", "refs/remotes/origin/feat", f.W1);
    const feat = fakeVm({ head: f.M0, branch: "feat", branchTip: f.M0 });
    const viaOrigin = await runVmBuild({ branch: "feat", revision: f.W1 }, deps(f, feat.run));
    expect(viaOrigin).toMatchObject({ ok: true, status: "synced", sync: { branch: "feat", detached: false } });
  });

  test("branch without revision, a malformed branch and snapshot mode are refused", async () => {
    const f = fixture();
    const vm = fakeVm({ head: f.M0, branchTip: f.M0 });
    for (const params of [{ branch: "main" }, { branch: "a b", revision: f.M1 }, { branch: "../x", revision: f.M1 }, { branch: "main", revision: f.M1, mode: "snapshot" as const }]) {
      expect(await runVmBuild(params, deps(f, vm.run))).toMatchObject({ ok: false, status: "blocked" });
    }
    expect(vm.calls.ssh).toEqual([]);
  });

  test("CLI maps --branch and --status", () => {
    expect(parseCliArgs(["--branch", "main", "--revision", "abc", "--status"]).params).toEqual({ branch: "main", revision: "abc", status: true });
  });
});

describe("vm_build status (B)", () => {
  test("reports state and relations with inspect only: no lock, no scp, no apply, works from a detached HEAD", async () => {
    const f = fixture();
    git(f.tree, "checkout", "-q", "--detach");
    git(f.main, "update-ref", "refs/remotes/origin/main", f.M0);
    const vm = fakeVm({ head: f.M0, branchTip: f.M0, status: "?? x.txt" });
    const d = deps(f, vm.run);
    const result = await runVmBuild({ status: true, branch: "main" }, d);
    expect(vm.calls.ssh).toEqual(["inspect"]);
    expect(vm.calls.other).toEqual([]);
    expect(existsSync(d.lockDir)).toBe(false);
    expect(result.vmStatus).toMatchObject({ kind: "branch", vmBranch: "main", dirty: ["?? x.txt"], vsLinux: "behind", vsOrigin: "equal", linuxHead: f.M1, originHead: f.M0 });
  });

  test("works while another vm_build holds the lock; foreign detached and unknown relations are labelled", async () => {
    const f = fixture();
    const vm = fakeVm({ head: "d".repeat(40), branch: "", branchTip: "c".repeat(40) });
    const d = deps(f, vm.run);
    await withLock(d.lockDir, async () => {
      const result = await runVmBuild({ status: true, branch: "main" }, d);
      expect(result.vmStatus).toMatchObject({ kind: "foreign-detached", vsLinux: "unknown", vsOrigin: "unknown", originHead: "" });
    });
  });

  test("diverged is reported and a detached Linux HEAD without a branch has nothing to compare", async () => {
    const f = fixture();
    const vm = fakeVm({ head: f.W1, branchTip: f.W1 });
    expect((await runVmBuild({ status: true, branch: "main" }, deps(f, vm.run))).vmStatus).toMatchObject({ vsLinux: "diverged" });
    git(f.tree, "checkout", "-q", "--detach");
    expect((await runVmBuild({ status: true }, deps(f, vm.run))).vmStatus).toMatchObject({ branch: "", vsLinux: "unknown" });
  });

  test("project and revision are rejected before the VM is read", async () => {
    const f = fixture();
    const vm = fakeVm({ head: f.M0, branchTip: f.M0 });
    expect(await runVmBuild({ status: true, project: "a.sln" }, deps(f, vm.run))).toMatchObject({ ok: false, status: "blocked" });
    expect(await runVmBuild({ status: true, revision: f.M1 }, deps(f, vm.run))).toMatchObject({ ok: false, status: "blocked" });
    expect(vm.calls.ssh).toEqual([]);
  });
});

describe("vmAfterPublish (C)", () => {
  const config = (f: ReturnType<typeof fixture>) => async () => ({ host: "winboat", repos: [{ linux: f.main, vm: "D:\\HANSE" }] });

  test("synced, already current, and one flattened skip line with the exact command", async () => {
    const f = fixture();
    const lockDir = join(f.dir, ".lock");
    const synced = fakeVm({ head: f.M0, branchTip: f.M0 });
    expect(await vmAfterPublish([f.main], f.M1, { branch: "main" }, { run: synced.run, readConfig: config(f), lockDir })).toContain(`fast-forward했다`);
    const current = fakeVm({ head: f.M1, branchTip: f.M1 });
    expect(await vmAfterPublish([f.main], f.M1, { branch: "main" }, { run: current.run, readConfig: config(f), lockDir })).toContain("이미");
    const dirty = fakeVm({ head: f.M0, branchTip: f.M0, status: " M a\n M b" });
    const line = await vmAfterPublish([f.main], f.M1, { branch: "main" }, { run: dirty.run, readConfig: config(f), lockDir });
    expect(line).toContain("건너뛰었다");
    expect(line).not.toContain("\n");
    expect(line).toContain(`vm_build --repo '${f.main}' --branch main --revision ${f.M1}`);
  });

  test("a busy lock is skipped without waiting or touching the VM", async () => {
    const f = fixture();
    const lockDir = join(f.dir, ".lock");
    const vm = fakeVm({ head: f.M0, branchTip: f.M0 });
    await withLock(lockDir, async () => {
      const line = await vmAfterPublish([f.main], f.M1, { branch: "main" }, { run: vm.run, readConfig: config(f), lockDir });
      expect(line).toContain("다른 vm_build가 돌고 있다");
    });
    expect(vm.calls.ssh).toEqual([]);
  });

  test("a timeout or an abort stops the sync and still returns a line", async () => {
    const f = fixture();
    const lockDir = join(f.dir, ".lock");
    const hang: Runner = async (command, args, options) => {
      if (command !== "ssh") return runProcess(command, args, options);
      await new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve(), { once: true }));
      return { code: 255, stdout: "", stderr: "", killed: true };
    };
    const timedOut = await vmAfterPublish([f.main], f.M1, { branch: "main" }, { run: hang, readConfig: config(f), lockDir, syncTimeoutMs: 50 });
    expect(timedOut).toContain("건너뛰었다");
    expect(timedOut).toContain("--revision");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    expect(await vmAfterPublish([f.main], f.M1, { branch: "main" }, { run: hang, readConfig: config(f), lockDir, signal: controller.signal })).toContain("건너뛰었다");
  });

  test("a deferred session-branch push never syncs; no mapping or no config stays silent", async () => {
    const f = fixture();
    const vm = fakeVm({ head: f.M0, branchTip: f.M0 });
    const line = await vmAfterPublish([f.main], f.W1, { branch: "wt/x", deferred: true }, { run: vm.run, readConfig: config(f), lockDir: join(f.dir, ".lock") });
    expect(line).toContain("--revision");
    expect(vm.calls.ssh).not.toContain("apply");
    const other = fixture();
    expect(await vmAfterPublish([f.main], f.M1, { branch: "main" }, { run: vm.run, readConfig: config(other) })).toBeUndefined();
    expect(await vmAfterPublish([f.main], f.M1, { branch: "main" }, { readConfig: async () => { throw new Error("none"); } })).toBeUndefined();
  });

  test("with a job runner the publication line returns before the sync, and the job carries the sync result", async () => {
    const f = fixture();
    const lockDir = join(f.dir, ".lock");
    const vm = fakeVm({ head: f.M0, branchTip: f.M0 });
    const jobs: { label: string; done: Promise<{ text: string }> }[] = [];
    const startJob: StartVmJob = (label, run) => {
      jobs.push({ label, done: run(new AbortController().signal) });
      return `job-${jobs.length}`;
    };
    const line = await vmAfterPublishJob([f.main], f.M1, { branch: "main" }, startJob, { run: vm.run, readConfig: config(f), lockDir });
    expect(line).toContain("job job-1에서 진행 중이다(아직 완료되지 않았다)");
    expect(jobs.map(({ label }) => label)).toEqual([`vm_sync D:\\HANSE: ${f.M1.slice(0, 12)}`]);
    expect((await jobs[0]!.done).text).toContain("fast-forward했다");
    // No mapping starts no job; a runner that cannot register falls back to waiting for the sync line.
    expect(await vmAfterPublishJob([f.main], f.M1, { branch: "main" }, startJob, { run: vm.run, readConfig: config(fixture()) })).toBeUndefined();
    expect(jobs).toHaveLength(1);
    const current = fakeVm({ head: f.M1, branchTip: f.M1 });
    expect(await vmAfterPublishJob([f.main], f.M1, { branch: "main" }, () => { throw new Error("job cap"); }, { run: current.run, readConfig: config(f), lockDir })).toContain("이미");
    // A deferred session-branch push starts no job and keeps its guidance line.
    const hint = await vmAfterPublishJob([f.main], f.W1, { branch: "wt/x", deferred: true }, startJob, { run: vm.run, readConfig: config(f), lockDir });
    expect(hint).toContain("--revision");
    expect(jobs).toHaveLength(1);
  });
});
