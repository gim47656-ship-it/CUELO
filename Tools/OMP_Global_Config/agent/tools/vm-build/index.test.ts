import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCommandArgs, buildOnVm, quoteWindowsArg, resolveVmProject, summarizeTests } from "./build";
import { parseCliArgs, parseConfig, runVmBuild, withLock } from "./index";
import { readVmBuildRecords } from "./ledger";
import { encodeRemoteScript, parseRemoteResult, RESULT_MARKER, runProcess, winboatRoute, type RunOptions, type RunResult, type Runner } from "./remote";
import { Blocked, decideSync, findMapping, scpRemotePath, syncToVm, type VmState } from "./sync";

const A = "a".repeat(40);
const B = "b".repeat(40);
const S = "5".repeat(40);

function vm(overrides: Partial<VmState> = {}): VmState {
  return { head: A, branch: "main", branchTip: A, snapshotRef: "", returnBranch: "", status: "", statusCode: 0, has: [], temp: "C:\\T", localAppData: "C:\\L", ...overrides };
}

describe("decideSync", () => {
  test("clean VM behind Linux fast-forwards and asks for a pack only when the tip is missing", () => {
    expect(decideSync({ branch: "main", commit: B, vm: vm(), ancestry: "ancestor" }))
      .toEqual({ kind: "apply", detach: false, leaveSnapshot: false, clearSnapshotRef: false, needPack: true });
    expect(decideSync({ branch: "main", commit: B, vm: vm({ has: [B] }), ancestry: "ancestor" }))
      .toMatchObject({ kind: "apply", needPack: false });
  });

  test("VM already at the Linux commit is current; at the same snapshot too", () => {
    expect(decideSync({ branch: "main", commit: A, vm: vm(), ancestry: "equal" })).toEqual({ kind: "current" });
    expect(decideSync({ branch: "main", commit: A, snapshot: S, vm: vm({ head: S, branch: "", snapshotRef: S }), ancestry: "equal" }))
      .toEqual({ kind: "current" });
  });

  test("dirty VM, failed status and foreign detached HEAD all block", () => {
    expect(decideSync({ branch: "main", commit: B, vm: vm({ status: "?? out.txt" }), ancestry: "ancestor" })).toMatchObject({ kind: "blocked", reason: expect.stringContaining("out.txt") });
    expect(decideSync({ branch: "main", commit: B, vm: vm({ statusCode: 128, status: "fatal" }), ancestry: "ancestor" }).kind).toBe("blocked");
    expect(decideSync({ branch: "wt/x", commit: B, vm: vm({ branch: "", head: B, snapshotRef: S, branchTip: "" }) }))
      .toMatchObject({ kind: "blocked", reason: expect.stringContaining("detached") });
    expect(decideSync({ branch: "wt/x", commit: B, vm: vm({ status: " M a.vb", branchTip: "" }) }).kind).toBe("blocked");
  });

  test("another Linux branch, a branch the VM lacks, or a revision goes detached without moving any VM branch", () => {
    const detached = { kind: "apply" as const, detach: true, leaveSnapshot: false, clearSnapshotRef: false, needPack: true };
    expect(decideSync({ branch: "main", commit: B, vm: vm({ branch: "dev" }), ancestry: "ancestor" })).toEqual(detached);
    expect(decideSync({ branch: "wt/x", commit: B, vm: vm({ branchTip: "" }) })).toEqual(detached);
    expect(decideSync({ branch: "main", commit: B, vm: vm(), ancestry: "diverged", detach: true })).toEqual(detached);
    expect(decideSync({ branch: "wt/x", commit: B, vm: vm({ branch: "", head: S, snapshotRef: S, branchTip: "", has: [B] }) }))
      .toEqual({ ...detached, needPack: false });
    expect(decideSync({ branch: "wt/x", commit: B, vm: vm({ branch: "", head: B, snapshotRef: B, branchTip: "" }) })).toEqual({ kind: "current" });
  });

  test("a detached copy returns only to the branch it left; a repeat session sync stays detached even if the VM has that branch", () => {
    const leftMain = vm({ branch: "", head: S, snapshotRef: S, returnBranch: "main", branchTip: A, has: [B] });
    expect(decideSync({ branch: "wt/x", commit: B, vm: leftMain, ancestry: "ancestor" }))
      .toEqual({ kind: "apply", detach: true, leaveSnapshot: false, clearSnapshotRef: false, needPack: false });
    expect(decideSync({ branch: "wt/x", commit: S, vm: leftMain, ancestry: "ancestor" })).toEqual({ kind: "current" });
    expect(decideSync({ branch: "main", commit: B, vm: leftMain, ancestry: "ancestor" }))
      .toEqual({ kind: "apply", detach: false, leaveSnapshot: true, clearSnapshotRef: true, needPack: false });
  });

  test("without a readable marker a detached copy only returns to the branch named by its own legacy snapshot", () => {
    const unmarked = vm({ branch: "", head: S, snapshotRef: S, returnBranch: "", branchTip: A, has: [B] });
    const detached = { kind: "apply" as const, detach: true, leaveSnapshot: false, clearSnapshotRef: false, needPack: false };
    expect(decideSync({ branch: "wt/x", commit: B, vm: unmarked, ancestry: "ancestor" })).toEqual(detached);
    expect(decideSync({ branch: "wt/x", commit: B, vm: unmarked, ancestry: "ancestor", legacyReturnBranch: "main" })).toEqual(detached);
    expect(decideSync({ branch: "main", commit: B, vm: unmarked, ancestry: "ancestor", legacyReturnBranch: "main" }))
      .toEqual({ kind: "apply", detach: false, leaveSnapshot: true, clearSnapshotRef: true, needPack: false });
  });

  test("leaving an attached VM branch whose tip Linux lacks is blocked", () => {
    expect(decideSync({ branch: "wt/x", commit: B, vm: vm({ branchTip: "" }), vmHeadKnown: false }))
      .toMatchObject({ kind: "blocked", reason: expect.stringContaining("Linux에 없는 커밋") });
    expect(decideSync({ branch: "wt/x", commit: B, vm: vm({ branchTip: "" }), vmHeadKnown: true })).toMatchObject({ kind: "apply", detach: true });
  });

  test("a HEAD left at the previous tool snapshot (ref moved, checkout interrupted) is still the tool's own", () => {
    const interrupted = vm({ branch: "", head: S, snapshotRef: B, snapshotPrev: S, returnBranch: "main", branchTip: A, has: [B] });
    expect(decideSync({ branch: "main", commit: B, vm: interrupted, ancestry: "ancestor" }))
      .toEqual({ kind: "apply", detach: false, leaveSnapshot: true, clearSnapshotRef: true, needPack: false });
    expect(decideSync({ branch: "main", commit: B, vm: vm({ branch: "", head: S, snapshotRef: B, snapshotPrev: A }), ancestry: "ancestor" }))
      .toMatchObject({ kind: "blocked", reason: expect.stringContaining("detached") });
  });

  test("VM history Linux does not have, or a VM branch ahead of Linux, blocks", () => {
    expect(decideSync({ branch: "main", commit: B, vm: vm(), ancestry: "unknown-commit" })).toMatchObject({ kind: "blocked", reason: expect.stringContaining("Linux에 없는 커밋") });
    expect(decideSync({ branch: "main", commit: B, vm: vm(), ancestry: "diverged" })).toMatchObject({ kind: "blocked", reason: expect.stringContaining("조상이 아니다") });
  });

  test("leaving the tool's own snapshot returns to the branch and clears the ref in commit mode", () => {
    const fromSnapshot = vm({ branch: "", head: S, snapshotRef: S, returnBranch: "main", has: [B] });
    expect(decideSync({ branch: "main", commit: B, vm: fromSnapshot, ancestry: "ancestor" }))
      .toEqual({ kind: "apply", detach: false, leaveSnapshot: true, clearSnapshotRef: true, needPack: false });
    expect(decideSync({ branch: "main", commit: A, snapshot: S, vm: vm(), ancestry: "equal" }))
      .toEqual({ kind: "apply", detach: false, leaveSnapshot: false, clearSnapshotRef: false, needPack: true });
  });
});

describe("worktree mapping, revision and pass record (real git, fake VM)", () => {
  const git = (cwd: string, ...args: string[]) => {
    const out = Bun.spawnSync({ cmd: ["git", ...args], cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x.invalid" } });
    if (out.exitCode !== 0) throw new Error(out.stderr.toString());
    return out.stdout.toString().trim();
  };
  function repoWithWorktree() {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "vm-build-wt-")));
    const main = join(dir, "repo");
    mkdirSync(main);
    git(main, "init", "-q", "--initial-branch=main");
    writeFileSync(join(main, "App.vb"), "Module A\nEnd Module\n");
    git(main, "add", "-A");
    git(main, "commit", "-q", "-m", "base");
    const tree = join(dir, "repo-worktrees", "wt-x");
    git(main, "worktree", "add", "-q", "-b", "wt/x", tree);
    writeFileSync(join(tree, "App.vb"), "Module A\n  Sub B()\n  End Sub\nEnd Module\n");
    git(tree, "commit", "-q", "-am", "session");
    return { dir, main, tree };
  }

  test("a linked worktree resolves its main checkout's mapping; exact matches win and unmapped repos still block", async () => {
    const { dir, main, tree } = repoWithWorktree();
    try {
      const config = { host: "vm", repos: [{ linux: main, vm: "D:\\main" }] };
      expect(await findMapping(config, tree, runProcess)).toEqual({ linux: main, vm: "D:\\main" });
      expect(await findMapping({ host: "vm", repos: [...config.repos, { linux: tree, vm: "D:\\wt" }] }, tree, runProcess)).toEqual({ linux: tree, vm: "D:\\wt" });
      await expect(findMapping(config, tree)).rejects.toThrow("VM 사본 매핑이 없는 저장소다");
      await expect(findMapping({ host: "vm", repos: [{ linux: join(dir, "elsewhere"), vm: "D:\\x" }] }, tree, runProcess)).rejects.toThrow("VM 사본 매핑이 없는 저장소다");
      const separate = join(dir, "separate");
      mkdirSync(separate);
      git(separate, "init", "-q", "--initial-branch=main", `--separate-git-dir=${join(separate, "gitdata")}`);
      git(separate, "commit", "-q", "--allow-empty", "-m", "base");
      const separateTree = join(dir, "separate-wt");
      git(separate, "worktree", "add", "-q", "-b", "wt/y", separateTree);
      expect(await findMapping({ host: "vm", repos: [{ linux: separate, vm: "D:\\s" }] }, separateTree, runProcess)).toEqual({ linux: separate, vm: "D:\\s" });
      const both = { host: "vm", repos: [{ linux: join(separate, "gitdata"), vm: "D:\\wrong" }, { linux: separate, vm: "D:\\s" }] };
      expect(await findMapping(both, separateTree, runProcess)).toEqual({ linux: separate, vm: "D:\\s" });
      // An unrelated repository whose git dir lives under a mapped checkout must not inherit that checkout's VM copy.
      const other = join(dir, "other");
      mkdirSync(other);
      git(other, "init", "-q", "--initial-branch=main", `--separate-git-dir=${join(main, "other.git")}`);
      git(other, "commit", "-q", "--allow-empty", "-m", "other");
      const otherTree = join(dir, "other-wt");
      git(other, "worktree", "add", "-q", "-b", "wt/z", otherTree);
      await expect(findMapping({ host: "vm", repos: [{ linux: main, vm: "D:\\main" }] }, otherTree, runProcess)).rejects.toThrow("VM 사본 매핑이 없는 저장소다");
      // Its own checkout's mapping is found even though that checkout is neither the git dir's parent nor listed by git.
      expect(await findMapping({ host: "vm", repos: [{ linux: main, vm: "D:\\main" }, { linux: other, vm: "D:\\other" }] }, otherTree, runProcess))
        .toEqual({ linux: other, vm: "D:\\other" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the return-branch marker commands the VM applies keep the branch and are removable", () => {
    const { dir, main } = repoWithWorktree();
    try {
      // APPLY reads the full HEAD ref before detaching, so a same-named tag cannot shorten it to heads/main.
      git(main, "tag", "main");
      const left = git(main, "symbolic-ref", "-q", "HEAD");
      expect(left).toBe("refs/heads/main");
      git(main, "symbolic-ref", "-m", "cuelo vm_build return branch", "refs/cuelo-vm/branch", left);
      git(main, "checkout", "-q", "--detach");
      expect(git(main, "symbolic-ref", "-q", "refs/cuelo-vm/branch").replace(/^refs\/heads\//, "")).toBe("main");
      const tip = git(main, "rev-parse", "refs/heads/main");
      git(main, "update-ref", "-d", "--no-deref", "refs/cuelo-vm/branch");
      expect(git(main, "rev-parse", "refs/heads/main")).toBe(tip);
      expect(Bun.spawnSync({ cmd: ["git", "symbolic-ref", "-q", "refs/cuelo-vm/branch"], cwd: main }).exitCode).not.toBe(0);
      // The snapshot ref is written with --no-deref, so a symbolic snapshot ref cannot move a branch; the reflog keeps the previous value.
      git(main, "branch", "spare", tip);
      git(main, "symbolic-ref", "refs/cuelo-vm/snapshot", "refs/heads/spare");
      const session = git(main, "rev-parse", "wt/x");
      git(main, "update-ref", "--no-deref", "--create-reflog", "-m", "cuelo vm_build snapshot", "refs/cuelo-vm/snapshot", session);
      expect(git(main, "rev-parse", "refs/heads/spare")).toBe(tip);
      expect(git(main, "rev-parse", "refs/cuelo-vm/snapshot")).toBe(session);
      git(main, "update-ref", "--no-deref", "--create-reflog", "-m", "cuelo vm_build snapshot", "refs/cuelo-vm/snapshot", tip);
      expect(git(main, "rev-parse", "--verify", "-q", "refs/cuelo-vm/snapshot@{1}")).toBe(session);
      git(main, "update-ref", "-d", "--no-deref", "refs/cuelo-vm/snapshot");
      expect(git(main, "rev-parse", "refs/heads/spare")).toBe(tip);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function runFromWorktree(params: { revision?: string }, vmBranch = "main", unwritableLedger = false) {
    const remote: string[] = [];
    const { dir, main, tree } = repoWithWorktree();
    const applied: unknown[] = [];
    const mainHead = git(main, "rev-parse", "HEAD");
    const run: Runner = async (command, args, options) => {
      if (command !== "ssh") return runProcess(command, args, options);
      remote.push(command);
      const script = Buffer.from(String(args.at(-1)).split(" ").at(-1) ?? "", "base64").toString("utf16le");
      const body = script.includes("$r = @{ temp") ? vm({ head: mainHead, branch: vmBranch, branchTip: vmBranch === "main" ? mainHead : "", has: [git(tree, "rev-parse", "HEAD")] })
        : script.includes("$steps = @()") ? (applied.push(script), { head: params.revision ? git(tree, "rev-parse", params.revision) : git(tree, "rev-parse", "HEAD"), branch: "", status: "", steps: ["checkout --detach"] })
        : { exitCode: 0, killed: false, tool: "fake", version: "1", durationMs: 1, source: { head: params.revision ? git(tree, "rev-parse", params.revision) : git(tree, "rev-parse", "HEAD"), branch: "", status: "" },
          statusAfter: "", logPath: "C:\\L\\b.log", log: "", stdout: "", stderr: "" };
      return { code: 0, stdout: `${RESULT_MARKER}${Buffer.from(JSON.stringify(body), "utf8").toString("base64")}\n`, stderr: "", killed: false };
    };
    const ledger = join(dir, "builds.jsonl");
    const result = await runVmBuild({ ...params, project: "App.vbproj" }, {
      run, cwd: tree, now: () => 0, lockDir: join(dir, ".lock"), ledgerPath: unwritableLedger ? dir : ledger,
      readConfig: async () => ({ host: "vm", repos: [{ linux: main, vm: "D:\\r" }] }),
      saveLog: async () => join(dir, "b.log"),
    });
    return { dir, main, tree, result, ledger, applied, remote };
  }

  test("a session branch is built detached in the main checkout's VM copy and the pass is recorded with its tree", async () => {
    const { dir, main, tree, result, ledger } = await runFromWorktree({});
    try {
      const head = git(tree, "rev-parse", "HEAD");
      expect(result).toMatchObject({ ok: true, status: "built", sync: { status: "synced", detached: true, vmHead: head, branch: "wt/x", vmPath: "D:\\r" } });
      expect(result.evidence).toMatchObject({ commit: head, tree: git(tree, "rev-parse", "HEAD^{tree}"), commonDir: realpathSync(join(main, ".git")), project: "App.vbproj", exitCode: 0 });
      expect(await readVmBuildRecords(ledger, join(main, ".git"))).toEqual([result.evidence!]);
      expect(readFileSync(ledger, "utf8").trim().split("\n")).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a passing build whose record cannot be written is reported as not ok", async () => {
    const { dir, result } = await runFromWorktree({}, "main", true);
    try {
      expect(result).toMatchObject({ ok: false, status: "built-unrecorded", build: { ok: true, exitCode: 0 } });
      expect(result.evidence).toBeUndefined();
      expect(result.evidenceError).toBeTruthy();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("revision builds a reachable commit detached; unknown, blank or unreachable commits are refused before the VM is touched", async () => {
    const ok = await runFromWorktree({ revision: "wt/x" });
    try {
      expect(ok.result).toMatchObject({ ok: true, status: "built", sync: { status: "synced", detached: true, vmHead: git(ok.tree, "rev-parse", "wt/x") } });
      expect(ok.applied).toHaveLength(1);
    } finally {
      rmSync(ok.dir, { recursive: true, force: true });
    }
    // VM이 이미 그 커밋에 붙어 있으면 내용이 같으므로 브랜치에 둔 채 빌드하고 detached로 보고하지 않는다.
    const same = await runFromWorktree({ revision: "main" });
    try {
      expect(same.result).toMatchObject({ ok: true, status: "built", sync: { status: "already-current", detached: false, vmHead: git(same.main, "rev-parse", "main") } });
      expect(same.applied).toEqual([]);
    } finally {
      rmSync(same.dir, { recursive: true, force: true });
    }
    const blank = await runFromWorktree({ revision: "   " });
    try {
      expect(blank.result).toMatchObject({ ok: false, status: "blocked", reason: expect.stringContaining("revision 형식") });
      expect(blank.remote).toEqual([]);
    } finally {
      rmSync(blank.dir, { recursive: true, force: true });
    }
    const unknown = await runFromWorktree({ revision: "c".repeat(40) });
    try {
      expect(unknown.result).toMatchObject({ ok: false, status: "blocked", reason: expect.stringContaining("없는 revision") });
      expect(unknown.applied).toEqual([]);
    } finally {
      rmSync(unknown.dir, { recursive: true, force: true });
    }
    const { dir, tree } = repoWithWorktree();
    try {
      const dangling = git(tree, "commit-tree", "HEAD^{tree}", "-m", "dangling");
      const result = await runVmBuild({ revision: dangling }, {
        run: runProcess, cwd: tree, now: () => 0, lockDir: join(dir, ".lock"), ledgerPath: join(dir, "b.jsonl"),
        readConfig: async () => ({ host: "vm", repos: [{ linux: join(dir, "repo"), vm: "D:\\r" }] }), saveLog: async () => "",
      });
      expect(result).toMatchObject({ ok: false, status: "blocked", reason: expect.stringContaining("어떤 ref에서도 닿지 않는다") });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("resolveVmProject", () => {
  test("maps a repo-relative path with spaces under the VM root", () => {
    expect(resolveVmProject("D:\\HANSE", "B33/Orbit Vb/App.vbproj")).toEqual({ relative: "B33/Orbit Vb/App.vbproj", windows: "D:\\HANSE\\B33\\Orbit Vb\\App.vbproj" });
  });

  test("rejects paths that escape the repository or are not project files", () => {
    expect(() => resolveVmProject("D:\\HANSE", "../other/App.sln")).toThrow(Blocked);
    expect(() => resolveVmProject("D:\\HANSE", "a/../../App.sln")).toThrow(Blocked);
    expect(() => resolveVmProject("D:\\HANSE", "C:\\VDrive\\HANSE\\App.sln")).toThrow(Blocked);
    expect(() => resolveVmProject("D:\\HANSE", "/abs/App.sln")).toThrow(Blocked);
    expect(() => resolveVmProject("D:\\HANSE", "src/Form1.vb")).toThrow(Blocked);
  });
});

describe("buildCommandArgs", () => {
  test("msbuild defaults to one node and keeps the windows_build safety checks", () => {
    const args = buildCommandArgs({ project: "x" }, "D:\\r\\App.sln", "__LOG__");
    expect(args).toContain("-m:1");
    expect(args).not.toContain("-m");
    expect(args.at(-1)).toBe("D:\\r\\App.sln");
    expect(buildCommandArgs({ project: "x", maxCpuCount: 9 }, "p.sln", "__LOG__")).toContain("-m:4");
    expect(() => buildCommandArgs({ project: "x", target: "Publish" }, "p.sln", "__LOG__")).toThrow("Publish");
    expect(() => buildCommandArgs({ project: "x", msbuildProperties: { PostBuildEvent: "calc" } }, "p.sln", "__LOG__")).toThrow("PostBuildEvent");
  });

  test("dotnet test keeps console output, forwards properties and adds --no-restore unless restore is on", () => {
    const args = buildCommandArgs({ project: "x", action: "test", configuration: "Debug" }, "D:\\r\\T.csproj", "__LOG__");
    expect(args.slice(0, 2)).toEqual(["test", "D:\\r\\T.csproj"]);
    expect(args).toContain("-p:Configuration=Debug");
    expect(args).toContain("--no-restore");
    expect(args).not.toContain("-noconlog");
    expect(args.some((arg) => arg.startsWith("-flp:logfile=__LOG__"))).toBe(true);
    expect(buildCommandArgs({ project: "x", action: "test", restore: true }, "T.csproj", "__LOG__")).not.toContain("--no-restore");
  });

  test("test needs dotnet and refuses targets", () => {
    expect(() => buildCommandArgs({ project: "x", action: "test", engine: "msbuild" }, "T.csproj", "__LOG__")).toThrow(Blocked);
    expect(() => buildCommandArgs({ project: "x", action: "test", target: "Rebuild" }, "T.csproj", "__LOG__")).toThrow(Blocked);
  });
});

describe("quoteWindowsArg", () => {
  test("quotes spaces and escapes quotes and trailing backslashes per CreateProcess rules", () => {
    expect(quoteWindowsArg("-m:1")).toBe("-m:1");
    expect(quoteWindowsArg("D:\\a b\\App.sln")).toBe('"D:\\a b\\App.sln"');
    expect(quoteWindowsArg('-p:X=a "b"')).toBe('"-p:X=a \\"b\\""');
    expect(quoteWindowsArg("C:\\dir with space\\")).toBe('"C:\\dir with space\\\\"');
    expect(quoteWindowsArg("")).toBe('""');
  });
});

describe("remote transport", () => {
  test("the result line survives surrounding noise and carries Korean text", () => {
    const payload = Buffer.from(JSON.stringify({ path: "D:\\한세제어_원격저장소", n: 1 }), "utf8").toString("base64");
    const stdout = `#< CLIXML\nnoise\n${RESULT_MARKER}${payload}\r\n`;
    expect(parseRemoteResult<{ path: string; n: number }>({ code: 0, stdout, stderr: "", killed: false })).toEqual({ path: "D:\\한세제어_원격저장소", n: 1 });
  });

  test("a missing result line reports ssh exit and stderr", () => {
    expect(() => parseRemoteResult({ code: 255, stdout: "", stderr: "Connection refused", killed: false })).toThrow(/ssh exit 255.*Connection refused/);
  });

  test("parameters are embedded as UTF-8 base64, not as raw text in the script", () => {
    const script = Buffer.from(encodeRemoteScript("Emit $P", { repo: "D:\\한세'; rm" }), "base64").toString("utf16le");
    expect(script).not.toContain("한세");
    expect(script).toContain(Buffer.from(JSON.stringify({ repo: "D:\\한세'; rm" }), "utf8").toString("base64"));
  });

  test("scp target paths reject characters scp would reinterpret", () => {
    expect(scpRemotePath("C:\\Temp\\build-tmp\\x.pack")).toBe("C:/Temp/build-tmp/x.pack");
    expect(() => scpRemotePath("C:\\Temp\\a b\\x.pack")).toThrow(Blocked);
  });
});

describe("config and CLI", () => {
  test("config needs a host and absolute Linux / drive Windows paths", () => {
    expect(parseConfig('{"host":"winboat","repos":[{"linux":"/srv/src/r","vm":"D:\\\\r\\\\"}]}', "c")).toEqual({ host: "winboat", repos: [{ linux: "/srv/src/r", vm: "D:\\r" }] });
    expect(() => parseConfig('{"host":"winboat","repos":[{"linux":"r","vm":"D:\\\\r"}]}', "c")).toThrow(Blocked);
    expect(() => parseConfig('{"host":"winboat","repos":[{"linux":"/r","vm":"\\\\\\\\srv\\\\r"}]}', "c")).toThrow(Blocked);
    expect(() => parseConfig('{"host":"a b","repos":[{"linux":"/r","vm":"D:\\\\r"}]}', "c")).toThrow(Blocked);
    expect(() => parseConfig("{", "c")).toThrow(Blocked);
  });

  test("CLI flags map to parameters and repeated --property merges", () => {
    expect(parseCliArgs(["--repo", "/r", "--mode", "snapshot", "--project", "a b/App.sln", "--restore", "--property", "A=1;2", "--property", "B=x=y", "--max-cpu", "2", "--json"]))
      .toEqual({ json: true, params: { repo: "/r", mode: "snapshot", project: "a b/App.sln", restore: true, msbuildProperties: { A: "1;2", B: "x=y" }, maxCpuCount: 2 } });
    expect(() => parseCliArgs(["--repo"])).toThrow("usage");
    expect(() => parseCliArgs(["--bogus", "1"])).toThrow("usage");
  });
});

describe("summarizeTests", () => {
  test("keeps the dotnet test result lines only", () => {
    const text = "Build succeeded.\n  Passed!  - Failed:     0, Passed:     2, Skipped:     0, Total:     2, Duration: 173 ms - X.dll (net10.0)\nother";
    expect(summarizeTests(text)).toEqual(["Passed!  - Failed:     0, Passed:     2, Skipped:     0, Total:     2, Duration: 173 ms - X.dll (net10.0)"]);
  });
});

describe("action and engine are checked at run time", () => {
  test("a dotnet verb other than build or test is refused before anything runs", () => {
    expect(() => buildCommandArgs({ project: "x", engine: "dotnet", action: "publish" as never }, "A.csproj", "__LOG__")).toThrow(Blocked);
    expect(() => buildCommandArgs({ project: "x", engine: "pwsh" as never }, "A.csproj", "__LOG__")).toThrow(Blocked);
  });
});

describe("withLock", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "vm-build-lock-"));

  test("a second caller is blocked while the first holds the lock, and can run once it is released", async () => {
    const d = dir();
    try {
      const entered = Promise.withResolvers<void>();
      const held = Promise.withResolvers<void>();
      const first = withLock(d, () => {
        entered.resolve();
        return held.promise;
      });
      await entered.promise;
      await expect(withLock(d, async () => "second")).rejects.toThrow(Blocked);
      held.resolve();
      await first;
      expect(await withLock(d, async () => "after")).toBe("after");
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test("a lock file left behind with any content does not block the next run", async () => {
    const d = dir();
    try {
      writeFileSync(join(d, "lock"), "2147483646:dead");
      expect(await withLock(d, async () => "ran")).toBe("ran");
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test("a lock held by another process blocks, and is free again once that process exits", async () => {
    const d = dir();
    try {
      const module = new URL("./index.ts", import.meta.url).pathname;
      const child = Bun.spawn(["bun", "--no-install", "-e",
        `import { withLock } from ${JSON.stringify(module)}; await withLock(${JSON.stringify(d)}, async () => { console.log("held"); for await (const _ of Bun.stdin.stream()) {} });`],
        { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
      const reader = child.stdout.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain("held");
      await expect(withLock(d, async () => "ran")).rejects.toThrow(Blocked);
      child.stdin.end();
      await child.exited;
      expect(await withLock(d, async () => "ran")).toBe("ran");
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test("many simultaneous callers never run work at the same time", async () => {
    const d = dir();
    try {
      let active = 0;
      let peak = 0;
      let settled = 0;
      const gate = Promise.withResolvers<void>();
      const callers = Array.from({ length: 8 }, () => withLock(d, async () => {
        active++;
        peak = Math.max(peak, active);
        await gate.promise;
        active--;
      }).then(() => "ran", (error) => { settled++; return error instanceof Blocked ? "blocked" : String(error); }));
      while (settled + active < callers.length) await new Promise((done) => setImmediate(done));
      gate.resolve();
      const results = await Promise.all(callers);
      expect(peak).toBe(1);
      expect(results.filter((item) => item === "ran")).toHaveLength(1);
      expect(results.filter((item) => item !== "ran").every((item) => item === "blocked")).toBe(true);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("scripts sent to the VM", () => {
  // 2026-11-09: Bun rewrote non-ASCII text inside String.raw templates as literal \uXXXX, so the VM printed
  // "\uAC00 \uBC29…" instead of the Korean message. The scripts must reach PowerShell as written.
  test("the build script carries no literal \\u escapes", async () => {
    const scripts: string[] = [];
    const run: Runner = async (_command, args) => {
      scripts.push(Buffer.from(String(args.at(-1)).split(" ").at(-1) ?? "", "base64").toString("utf16le"));
      const payload = Buffer.from(JSON.stringify({ fatal: "stop" }), "utf8").toString("base64");
      return { code: 0, stdout: `${RESULT_MARKER}${payload}\n`, stderr: "", killed: false };
    };
    await expect(buildOnVm({ run, host: "vm", now: () => 0 }, "D:\\r", "a".repeat(40), { project: "App.sln" }, 60, 5)).rejects.toThrow(Blocked);
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain("Emit @{ fatal =");
    expect(scripts[0]).not.toMatch(/\\u[0-9A-Fa-f]{4}/);
  });
});

describe("cancellation (#82)", () => {
  const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "", killed: false });
  const fromVm = (value: unknown): RunResult => ok(`${RESULT_MARKER}${Buffer.from(JSON.stringify(value), "utf8").toString("base64")}\n`);
  type OnCall = (label: string, controller: AbortController, options?: RunOptions) => Promise<RunResult> | undefined;

  /**
   * A fake VM one commit behind Linux that already holds the commit, so a run is inspect → apply → build with no pack.
   * `onCall` sees every command by label ("git status", "ssh apply", …) and may replace its result.
   */
  async function runAgainstFakeVm(onCall: OnCall) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "vm-build-cancel-")));
    const controller = new AbortController();
    const calls: { label: string; signal?: AbortSignal }[] = [];
    const run: Runner = async (command, args, options) => {
      // lowPriority() wraps git/scp in ionice/nice.
      const [tool, ...rest] = command === "git" || command === "ssh" ? [command, ...args] : args.slice(args.findIndex((arg) => arg === "git" || arg === "scp"));
      let label = tool;
      if (tool === "git") label = `git ${rest.includes("status") ? "status" : rest.includes("--show-toplevel") ? "toplevel" : rest[0]}`;
      if (tool === "ssh") {
        const script = Buffer.from(String(rest.at(-1)).split(" ").at(-1) ?? "", "base64").toString("utf16le");
        label = `ssh ${script.includes("$r = @{ temp") ? "inspect" : script.includes("$steps = @()") ? "apply" : "build"}`;
      }
      calls.push({ label, signal: options?.signal });
      const replaced = onCall(label, controller, options);
      if (replaced) return replaced;
      // The pass record needs a real git common dir path; everything else in this fake repo answers B.
      if (tool === "git" && rest.includes("--git-common-dir")) return ok(root);
      switch (label) {
        case "git toplevel": return ok(root);
        case "git symbolic-ref": return ok("main");
        case "git rev-parse": return ok(B);
        case "ssh inspect": return fromVm(vm({ has: [B] }));
        case "ssh apply": return fromVm({ head: B, branch: "main", status: "", steps: [`merge --ff-only ${B}`] });
        case "ssh build": return fromVm({
          exitCode: 0, killed: false, tool: "fake", version: "1", durationMs: 1, source: { head: B, branch: "main", status: "" },
          statusAfter: "", logPath: "C:\\L\\b.log", log: "", stdout: "", stderr: "",
        });
        default: return ok();
      }
    };
    try {
      const result = await runVmBuild({ project: "App.sln" }, {
        run, cwd: root, signal: controller.signal, now: () => 0, lockDir: join(root, ".lock"), ledgerPath: join(root, "builds.jsonl"),
        readConfig: async () => ({ host: "vm", repos: [{ linux: root, vm: "D:\\r" }] }),
        saveLog: async () => join(root, "b.log"),
      });
      return { result, calls, signal: controller.signal, remote: calls.map((call) => call.label).filter((label) => /^(ssh|scp)/.test(label)) };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  test("without a cancel the fake VM is inspected, updated and built", async () => {
    const { result, remote } = await runAgainstFakeVm(() => undefined);
    expect(remote).toEqual(["ssh inspect", "ssh apply", "ssh build"]);
    expect(result).toMatchObject({ ok: true, status: "built" });
  });

  test("a cancel during the local status check reaches that git call and starts no VM request", async () => {
    const { result, calls, signal, remote } = await runAgainstFakeVm((label, controller) => {
      if (label === "git status") controller.abort();
      return undefined;
    });
    expect(calls.find((call) => call.label === "git status")?.signal).toBe(signal);
    expect(remote).toEqual([]);
    expect(result).toMatchObject({ ok: false, status: "cancelled" });
    expect(result.sync).toBeUndefined();
  });

  test("a cancel after the VM copy was updated keeps the sync result and does not start the build", async () => {
    const { result, remote } = await runAgainstFakeVm((label, controller) => {
      if (label === "ssh apply") controller.abort();
      return undefined;
    });
    expect(remote).toEqual(["ssh inspect", "ssh apply"]);
    expect(result).toMatchObject({ ok: false, status: "cancelled", sync: { status: "synced", vmHead: B } });
    expect(result.build).toBeUndefined();
  });

  test("a cancel that cuts the running VM update is reported as cancelled, not thrown as a transport error", async () => {
    const { result, remote } = await runAgainstFakeVm((label, controller, options) => {
      if (label !== "ssh apply") return undefined;
      const cut = Promise.withResolvers<RunResult>();
      options?.signal?.addEventListener("abort", () => cut.resolve({ code: 128, stdout: "", stderr: "", killed: true }), { once: true });
      queueMicrotask(() => controller.abort());
      return cut.promise;
    });
    expect(remote).toEqual(["ssh inspect", "ssh apply"]);
    expect(result).toMatchObject({ ok: false, status: "cancelled" });
    expect(result.sync).toBeUndefined();
  });

  test("runProcess starts nothing for an already cancelled signal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vm-build-run-"));
    try {
      const marker = join(dir, "ran");
      const result = await runProcess("sh", ["-c", `: > "${marker}"`], { signal: AbortSignal.abort() });
      expect(existsSync(marker)).toBe(false);
      expect(result.killed).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runProcess stops a running process when the signal is cancelled", async () => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = runProcess("sleep", ["10"], { signal: controller.signal });
    controller.abort();
    expect((await pending).killed).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

test("a snapshot keeps a same-size edit made in the same second as the last index write", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vm-build-racy-")));
  const git = (...args: string[]) => {
    const out = Bun.spawnSync({ cmd: ["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], cwd: dir });
    if (out.exitCode !== 0) throw new Error(out.stderr.toString());
    return out.stdout.toString().trim();
  };
  try {
    git("init", "-q", "--initial-branch=main");
    // ctime cannot be pinned from a test, so leave the decision to mtime and size.
    git("config", "core.trustctime", "false");
    const file = join(dir, "f");
    const second = 1_700_000_000;
    writeFileSync(file, "old\n");
    utimesSync(file, second, second);
    git("add", "f");
    git("commit", "-q", "-m", "base");
    utimesSync(join(dir, ".git", "index"), second, second);
    writeFileSync(file, "new\n");
    utimesSync(file, second, second);
    let snapshot = "";
    let clock = 0;
    const run: Runner = async (command, args, options) => {
      if (command === "ssh") throw new Error("stop at the VM");
      const result = await runProcess(command, args, options);
      if (args.includes("commit-tree")) snapshot = result.stdout.trim();
      return result;
    };
    const sync = () => syncToVm({ run, host: "vm", now: () => clock += 60_000 }, dir, { linux: dir, vm: "D:\\r" }, "snapshot");
    await expect(sync()).rejects.toThrow("stop at the VM");
    expect(git("show", `${snapshot}:f`)).toBe("new");
    // The same uncommitted state is the same commit later, so a VM already on it needs no second transfer.
    const first = snapshot;
    await expect(sync()).rejects.toThrow("stop at the VM");
    expect(snapshot).toBe(first);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only an sg-wrapped winboat is reached directly; other hosts and a user's own ProxyCommand are left alone", () => {
  const direct = ["-o", "ProxyCommand=docker exec -i WinBoat nc -q 0 -w 90 %h %p"];
  const transfer = [...direct, "-o", "ServerAliveInterval=30"];
  const yes = () => true;
  expect(winboatRoute("ssh", ["-o", "BatchMode=yes", "winboat", "x"], yes)).toEqual([...direct, "-o", "BatchMode=yes", "winboat", "x"]);
  expect(winboatRoute("scp", ["-q", "a", "winboat:b"], yes)).toEqual([...transfer, "-q", "a", "winboat:b"]);
  expect(winboatRoute("/usr/bin/ionice", ["-c", "3", "nice", "-n", "10", "scp", "-q", "a", "winboat:b"], yes))
    .toEqual(["-c", "3", "nice", "-n", "10", "scp", ...transfer, "-q", "a", "winboat:b"]);
  const other = ["-o", "BatchMode=yes", "buildhost", "x"];
  expect(winboatRoute("ssh", other, yes)).toBe(other);
  const git = ["log", "winboat"];
  expect(winboatRoute("git", git, yes)).toBe(git);
  const own = ["winboat", "x"];
  expect(winboatRoute("ssh", own, () => false)).toBe(own);
  const explicit = ["-o", "ProxyCommand=local-dispatch %h", "winboat", "x"];
  expect(winboatRoute("ssh", explicit, yes)).toBe(explicit);
  const local = ["-q", "winboat", "buildhost:b"];
  const remote = ["buildhost", "winboat"];
  expect(winboatRoute("scp", local, yes)).toBe(local);
  expect(winboatRoute("ssh", remote, yes)).toBe(remote);
  const forward = ["-o", "ExitOnForwardFailure=yes", "-L", "127.0.0.1:7777:127.0.0.1:80", "winboat", "x"];
  expect(winboatRoute("ssh", forward, yes)).toEqual([...direct, ...forward]);
});
