import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkoutIsBusy, parseIssue, removedAutoWorktreeRoot, rollbackUnstartedWorktree, selectSessionWorktree, sweepSessionWorktrees, withRepositoryLock, type LiveUse, type WorktreeHost } from "./index";
import { addWorktree, removeWorktree } from "../worktree";
import { PREPARE_LOG, PREPARE_STATUS, startWorktreePrepare } from "./prepare";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cuelo-worktree-test-")); roots.push(root);
  const main = join(root, "repo"); mkdirSync(main);
  const remote = join(root, "origin.git");
  git(root, "init", "-q", "--bare", "--initial-branch=main", remote);
  git(main, "init", "-q", "--initial-branch=main");
  git(main, "config", "user.name", "Worktree Test"); git(main, "config", "user.email", "test@example.invalid");
  writeFileSync(join(main, "base.txt"), "base\n"); git(main, "add", "."); git(main, "commit", "-qm", "base");
  git(main, "remote", "add", "origin", remote); git(main, "push", "-qu", "origin", "main");
  const uses: LiveUse[] = [];
  const host: WorktreeHost = { live: () => uses, reserve: () => ({ busy: [], release() {} }) };
  return { root, main, remote, host, uses };
}
async function auto(f: ReturnType<typeof fixture>, issue = "#7") {
  return selectSessionWorktree(f.main, f.host, { issue });
}
function ownCommit(path: string) {
  writeFileSync(join(path, `${randomUUID()}.txt`), "own\n"); git(path, "add", "."); git(path, "commit", "-qm", "own");
}
function land(path: string) { git(path, "push", "-q", "origin", "HEAD:main"); }

describe("session worktree selection", () => {
  test("counts checkout sessions, nested Makers/jobs, not sibling worktrees", () => {
    expect(checkoutIsBusy("/tmp/project", [{ id: "session", cwd: "/tmp/project" }])).toBe(true);
    expect(checkoutIsBusy("/tmp/project", [{ id: "maker", cwd: "/tmp/project/src" }])).toBe(true);
    expect(checkoutIsBusy("/tmp/project", [{ id: "job", cwd: "/tmp/project/build" }])).toBe(true);
    expect(checkoutIsBusy("/tmp/project", [{ id: "other", cwd: "/tmp/project-worktrees/wt-other" }])).toBe(false);
    expect(checkoutIsBusy("/tmp/project", [{ id: "prefix", cwd: "/tmp/project2" }])).toBe(false);
  });
  test("parses issue numbers, rejects malformed or foreign repository URLs", () => {
    expect(parseIssue("#123", "git@github.com:owner/repo.git")).toBe(123);
    expect(parseIssue("https://github.com/OWNER/repo/issues/7", "https://github.com/owner/repo.git")).toBe(7);
    for (const bad of ["#0", "#-1", "#1.5", "issues/7", "https://github.com/owner/repo/pull/7", "9007199254740992"]) expect(() => parseIssue(bad, "")).toThrow();
    expect(() => parseIssue("https://github.com/foreign/repo/issues/7", "git@github.com:owner/repo.git")).toThrow("different repository");
  });
  test("leaves a first session, opt out, non git and explicit linked cwd unchanged", async () => {
    const f = fixture();
    expect((await selectSessionWorktree(f.main, f.host)).cwd).toBe(f.main);
    f.uses.push({ id: "A", cwd: f.main });
    expect((await selectSessionWorktree(f.main, f.host, { autoWorktree: false })).cwd).toBe(f.main);
    expect((await selectSessionWorktree(f.root, f.host)).cwd).toBe(f.root);
    const work = await auto(f);
    expect((await selectSessionWorktree(work.cwd, f.host)).cwd).toBe(work.cwd);
    expect(git(f.main, "branch", "--show-current")).toBe("main");
  });
  test("explicit true creates fresh automatic checkouts on an idle main", async () => {
    const f = fixture();
    expect((await selectSessionWorktree(f.main, f.host)).cwd).toBe(f.main);
    expect((await selectSessionWorktree(f.main, f.host, { autoWorktree: false })).cwd).toBe(f.main);
    const first = await selectSessionWorktree(f.main, f.host, { autoWorktree: true });
    const second = await selectSessionWorktree(f.main, f.host, { autoWorktree: true });
    expect(first.worktree?.branch).toMatch(/^wt\/s-\d{8}-[a-f0-9]{8}$/);
    expect(second.cwd).not.toBe(first.cwd);
    expect((await selectSessionWorktree(first.cwd, f.host, { autoWorktree: true })).cwd).toBe(first.cwd);
    expect((await selectSessionWorktree(f.root, f.host, { autoWorktree: true })).cwd).toBe(f.root);
  });
  test("isolates second checkout starts, including a nested requested cwd", async () => {
    const f = fixture(); f.uses.push({ id: "A", cwd: f.main });
    mkdirSync(join(f.main, "src"));
    const selected = await selectSessionWorktree(join(f.main, "src"), f.host);
    expect(selected.worktree?.branch).toMatch(/^wt\/s-\d{8}-[a-f0-9]{8}$/);
    expect(selected.cwd).toBe(`${f.main}-worktrees/${selected.worktree!.branch.replaceAll("/", "-")}`);
    expect(git(selected.cwd, "rev-parse", "HEAD")).toBe(git(f.main, "rev-parse", "HEAD"));
    expect(selected.worktree?.missingSubdirectory).toBe("src");
  });
  test("preserves a tracked requested subdirectory in the isolated checkout", async () => {
    const f = fixture(); f.uses.push({ id: "A", cwd: f.main });
    mkdirSync(join(f.main, "src")); writeFileSync(join(f.main, "src", "tracked"), "tracked");
    git(f.main, "add", "."); git(f.main, "commit", "-qm", "subdir"); git(f.main, "push", "-q");
    const selected = await selectSessionWorktree(join(f.main, "src"), f.host);
    expect(selected.cwd).toBe(join(selected.created!.path, "src"));
    expect(selected.worktree?.missingSubdirectory).toBeUndefined();
  });
  test("reuses unused issue checkout and suffixes live collisions", async () => {
    const f = fixture(); const first = await auto(f);
    expect(first.worktree?.branch).toBe("wt/issue-7");
    expect((await auto(f)).cwd).toBe(first.cwd);
    f.uses.push({ id: "issue", cwd: first.cwd });
    const second = await auto(f);
    expect(second.worktree?.branch).toMatch(/^wt\/issue-7-[a-f0-9]{8}$/);
    expect(second.cwd).not.toBe(first.cwd);
  });
  test("serializes simultaneous main and issue decisions until registration", async () => {
    const f = fixture();
    const start = (issue?: string) => withRepositoryLock(f.main, async () => {
      const selected = await selectSessionWorktree(f.main, f.host, { issue });
      f.uses.push({ id: String(f.uses.length), cwd: selected.cwd });
      return selected;
    });
    const pair = await Promise.all([start(), start()]);
    expect(pair.filter((item) => item.cwd === f.main)).toHaveLength(1);
    expect(new Set(pair.map((item) => item.cwd)).size).toBe(2);
    const issues = await Promise.all([start("#9"), start("#9")]);
    expect(new Set(issues.map((item) => item.cwd)).size).toBe(2);
  });
  test("falls back to the local default branch when fetching fails", async () => {
    const f = fixture(); git(f.main, "remote", "set-url", "origin", join(f.root, "absent.git"));
    const selected = await auto(f);
    expect(selected.worktree).toMatchObject({ branch: "wt/issue-7", fallback: true, base: "main" });
    expect(git(selected.cwd, "rev-parse", "HEAD")).toBe(git(f.main, "rev-parse", "main"));
  });
});
describe("automatic cleanup", () => {
  test("removes only a clean merged auto tree with its own commits, then its branch", async () => {
    const f = fixture(); const selected = await auto(f); ownCommit(selected.cwd); land(selected.cwd);
    const results = await sweepSessionWorktrees(f.main, f.host);
    expect(results).toEqual([{ path: selected.cwd, branch: "wt/issue-7", removed: true }]);
    expect(existsSync(selected.cwd)).toBe(false);
    expect(git(f.main, "branch", "--list", "wt/issue-7")).toBe("");
  });
  test("MAIN-1: removes a clean unused no-commit checkout and branch without a fetch", async () => {
    const f = fixture();
    const landed = await auto(f, "#1"); ownCommit(landed.cwd); land(landed.cwd);
    const empty = await auto(f, "#2");
    expect(git(empty.cwd, "rev-parse", "HEAD")).not.toBe(git(f.main, "rev-parse", "HEAD"));
    git(f.main, "remote", "set-url", "origin", join(f.root, "absent.git"));
    const result = (await sweepSessionWorktrees(f.main, f.host)).find((item) => item.path === empty.cwd);
    expect(result).toEqual({ path: empty.cwd, branch: "wt/issue-2", removed: true });
    expect(existsSync(empty.cwd)).toBe(false);
    expect(git(f.main, "branch", "--list", "wt/issue-2")).toBe("");
  });
  test("MAIN-1: no-commit checkouts with untracked files or live use stay; ignored-only ones are removed", async () => {
    const f = fixture();
    writeFileSync(join(f.main, ".gitignore"), ".env\nnode_modules/\n"); git(f.main, "add", "."); git(f.main, "commit", "-qm", "ignore"); git(f.main, "push", "-q");
    const untracked = await auto(f, "#1"); writeFileSync(join(untracked.cwd, "notes"), "keep");
    const ignored = await auto(f, "#2"); writeFileSync(join(ignored.cwd, ".env"), "drop"); mkdirSync(join(ignored.cwd, "node_modules")); writeFileSync(join(ignored.cwd, "node_modules", "x.js"), "drop");
    const live = await auto(f, "#3"); f.uses.push({ id: "live-empty", cwd: live.cwd });
    const results = await sweepSessionWorktrees(f.main, f.host);
    expect(results.find((item) => item.path === untracked.cwd)?.reason).toBe("dirty");
    expect(results.find((item) => item.path === ignored.cwd)?.removed).toBe(true);
    expect(results.find((item) => item.path === live.cwd)?.reason).toBe("live");
    for (const item of [untracked, live]) expect(existsSync(item.cwd)).toBe(true);
    expect(existsSync(ignored.cwd)).toBe(false);
  });
  test("MAIN-1: no-commit cleanup keeps reservation and late HEAD/status protections", async () => {
    for (const change of ["reservation", "head", "untracked"]) {
      const f = fixture(); const empty = await auto(f);
      f.host.reserve = () => {
        if (change === "head") ownCommit(empty.cwd);
        if (change === "untracked") writeFileSync(join(empty.cwd, "late"), "keep");
        return { busy: change === "reservation" ? ["starting"] : [], release() {} };
      };
      const [result] = await sweepSessionWorktrees(f.main, f.host);
      expect(result.removed).toBe(false);
      expect(result.reason).toBe(change === "reservation" ? "live" : change === "head" ? "head-changed" : "dirty");
      expect(existsSync(empty.cwd)).toBe(true);
    }
  });
  test("keeps unmerged, dirty, live and user-created trees", async () => {
    const f = fixture();
    const unmerged = await auto(f, "#2"); ownCommit(unmerged.cwd);
    const dirty = await auto(f, "#3"); ownCommit(dirty.cwd); land(dirty.cwd); writeFileSync(join(dirty.cwd, "untracked"), "keep");
    const live = await auto(f, "#4"); ownCommit(live.cwd); land(live.cwd); f.uses.push({ id: "live", cwd: live.cwd });
    const user = await addWorktree(f.main, "wt/issue-5");
    const results = await sweepSessionWorktrees(f.main, f.host);
    expect(results.find((item) => item.path === unmerged.cwd)?.reason).toBe("unmerged");
    expect(results.find((item) => item.path === dirty.cwd)?.reason).toBe("dirty");
    expect(results.find((item) => item.path === live.cwd)?.reason).toBe("live");
    expect(results.some((item) => item.path === user.path)).toBe(false);
    for (const path of [unmerged.cwd, dirty.cwd, live.cwd, user.path]) expect(existsSync(path)).toBe(true);
  });
  test("removes folder but reports branch retained when branch -d refuses", async () => {
    const f = fixture(); const selected = await auto(f); ownCommit(selected.cwd); land(selected.cwd);
    const alias = join(f.root, "alias");
    git(f.main, "worktree", "add", "--force", alias, "wt/issue-7");
    const [result] = await sweepSessionWorktrees(f.main, f.host);
    expect(result).toMatchObject({ removed: true, branchKept: true });
    expect(existsSync(selected.cwd)).toBe(false);
    expect(git(f.main, "branch", "--list", "wt/issue-7")).toContain("wt/issue-7");
    git(f.main, "worktree", "remove", alias);
    const manual = await addWorktree(f.main, "wt/issue-7");
    expect(await sweepSessionWorktrees(f.main, f.host)).toEqual([]);
    expect(existsSync(manual.path)).toBe(true);
  });
  test("a removal reservation can veto cleanup after the live snapshot", async () => {
    const f = fixture(); const selected = await auto(f); ownCommit(selected.cwd); land(selected.cwd);
    f.host.reserve = () => ({ busy: ["starting"], release() {} });
    expect((await sweepSessionWorktrees(f.main, f.host))[0].reason).toBe("live");
    expect(existsSync(selected.cwd)).toBe(true);
  });
  test("removes a merged auto tree whose branch git_integrate retired (detached HEAD), keeps unmerged or dirty ones", async () => {
    const f = fixture();
    // git_integrate의 정리와 같게: HEAD를 떼고 브랜치 ref만 지운다(branch.<이름>.* 설정은 남는다).
    const retire = (path: string, branch: string) => { git(path, "checkout", "-q", "--detach"); git(path, "update-ref", "-d", `refs/heads/${branch}`); };
    const merged = await auto(f, "#2"); ownCommit(merged.cwd); land(merged.cwd); retire(merged.cwd, "wt/issue-2");
    const unmerged = await auto(f, "#3"); ownCommit(unmerged.cwd); retire(unmerged.cwd, "wt/issue-3");
    const dirty = await auto(f, "#4"); ownCommit(dirty.cwd); land(dirty.cwd); retire(dirty.cwd, "wt/issue-4"); writeFileSync(join(dirty.cwd, "untracked"), "keep");
    const results = await sweepSessionWorktrees(f.main, f.host);
    expect(results.find((item) => item.path === merged.cwd)).toEqual({ path: merged.cwd, branch: "wt/issue-2", removed: true });
    expect(existsSync(merged.cwd)).toBe(false);
    expect(Bun.spawnSync(["git", "config", "--get-regexp", "^branch\\.wt/issue-2\\."], { cwd: f.main }).exitCode).toBe(1);
    expect(results.find((item) => item.path === unmerged.cwd)?.reason).toBe("unmerged");
    expect(results.find((item) => item.path === dirty.cwd)?.reason).toBe("dirty");
    for (const path of [unmerged.cwd, dirty.cwd]) expect(existsSync(path)).toBe(true);
  });
  test("infers missing auto worktrees only", async () => {
    const f = fixture();
    expect(removedAutoWorktreeRoot(`${f.main}-worktrees/wt-s-20261113-1234abcd`)).toBe(f.main);
    expect(removedAutoWorktreeRoot(`${f.main}-worktrees/wt-issue-7`)).toBe(f.main);
    expect(removedAutoWorktreeRoot(`${f.main}-worktrees/wt-user`)).toBeUndefined();
    const selected = await auto(f); expect(removedAutoWorktreeRoot(selected.cwd)).toBeUndefined();
  });
});

test("probe R1-ANT-6: submodule isolation stays in the submodule repository", async () => {
  const superproject = fixture(); const source = fixture();
  git(superproject.main, "-c", "protocol.file.allow=always", "submodule", "add", source.remote, "sub");
  const sub = join(superproject.main, "sub");
  superproject.uses.push({ id: "sub-session", cwd: sub });
  const selected = await selectSessionWorktree(sub, superproject.host);
  expect(selected.cwd.startsWith(`${sub}-worktrees/`), JSON.stringify({ selected, probe: git(sub, "rev-parse", "--path-format=absolute", "--git-common-dir", "--git-dir", "--show-toplevel"), trees: git(sub, "worktree", "list", "--porcelain") })).toBe(true);
  expect(git(superproject.main, "branch", "--list", "wt/*")).toBe("");
  expect(git(selected.cwd, "rev-parse", "--git-common-dir")).toBe(git(sub, "rev-parse", "--git-common-dir"));
});
test("probe R1-ANT-7: git_finalize publishes the auto branch, never origin/main", async () => {
  const f = fixture(); const selected = await auto(f);
  const before = git(f.main, "rev-parse", "origin/main");
  writeFileSync(join(selected.cwd, "publication.txt"), "session change");
  const request = join(f.root, "finalize.json");
  writeFileSync(request, JSON.stringify({ cwd: selected.cwd, message: "test: worktree publication", files: ["publication.txt"] }));
  const script = join(process.cwd(), "Tools/OMP_Global_Config/agent/tools/git-finalizer/finalizer.ps1");
  const result = Bun.spawnSync(["pwsh", "-NoProfile", "-File", script, "-Request", request], { stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
  expect(git(f.main, "ls-remote", "origin", "refs/heads/main").split(/\s/)[0]).toBe(before);
  expect(git(selected.cwd, "config", "--get", "branch.wt/issue-7.merge")).toBe("refs/heads/wt/issue-7");
  expect(git(f.main, "ls-remote", "origin", "refs/heads/wt/issue-7").split(/\s/)[0]).toBe(git(selected.cwd, "rev-parse", "HEAD"));
}, 30_000);
test("probe R1-ANT-8: late untracked writes and changed HEAD prevent cleanup; a late ignored file does not", async () => {
  for (const change of ["untracked", "ignored", "head"]) {
    const f = fixture(); const selected = await auto(f); ownCommit(selected.cwd); land(selected.cwd);
    if (change === "ignored") {
      writeFileSync(join(selected.cwd, ".gitignore"), ".env\n"); git(selected.cwd, "add", "."); git(selected.cwd, "commit", "-qm", "ignore"); land(selected.cwd);
    }
    f.host.reserve = () => {
      if (change === "head") ownCommit(selected.cwd);
      else writeFileSync(join(selected.cwd, change === "ignored" ? ".env" : "late-file"), "preserve");
      return { busy: [], release() {} };
    };
    const [result] = await sweepSessionWorktrees(f.main, f.host);
    if (change === "ignored") { expect(result.removed).toBe(true); expect(existsSync(selected.cwd)).toBe(false); continue; }
    expect(result.removed).toBe(false); expect(existsSync(selected.cwd)).toBe(true);
    expect(result.reason).toBe(change === "head" ? "head-changed" : "dirty");
  }
});
test("probe R1-ANT-1: a huge dirty status cannot abort cleanup for other worktrees", async () => {
  const f = fixture(); const dirty = await auto(f, "#8");
  for (let i = 0; i < 12000; i++) writeFileSync(join(dirty.cwd, `${i}-${"x".repeat(100)}`), "keep");
  const clean = await auto(f); ownCommit(clean.cwd); land(clean.cwd);
  const results = await sweepSessionWorktrees(f.main, f.host);
  expect(results.find((item) => item.path === dirty.cwd)?.removed).toBe(false);
  expect(results.find((item) => item.path === clean.cwd)?.removed).toBe(true);
  expect(existsSync(dirty.cwd)).toBe(true);
});
test("an origin-less trunk uses the local branch; no-default cases fail closed", async () => {
  const f = fixture(); git(f.main, "remote", "remove", "origin"); git(f.main, "branch", "-m", "trunk");
  f.uses.push({ id: "A", cwd: f.main });
  const selected = await selectSessionWorktree(f.main, f.host);
  expect(selected.worktree).toMatchObject({ fallback: true, base: "trunk" });
});
test("failed-start rollback removes only its fresh unchanged allocation", async () => {
  const f = fixture(); const selected = await auto(f);
  await rollbackUnstartedWorktree(selected);
  expect(existsSync(selected.cwd)).toBe(false);
  expect(git(f.main, "branch", "--list", "wt/issue-7")).toBe("");
  const existing = await auto(f);
  const reused = await auto(f);
  await rollbackUnstartedWorktree(reused);
  expect(existsSync(existing.cwd)).toBe(true);
  const modified = await auto(f, "#9");
  writeFileSync(join(modified.cwd, "preserve"), "keep");
  await rollbackUnstartedWorktree(modified);
  expect(existsSync(modified.cwd)).toBe(true);
});
test("R2-ANT-1: missing nested cwd does not imply its existing auto checkout was removed", async () => {
  const f = fixture(); const selected = await auto(f);
  expect(removedAutoWorktreeRoot(join(selected.cwd, "gone"))).toBeUndefined();
  expect(removedAutoWorktreeRoot(`${f.main}-worktrees/wt-issue-9/packages/app`)).toBe(f.main);
});
test("R2-ANT-2: failed creation cannot roll back a manual sanitized-path collision", async () => {
  const f = fixture(); const manual = await addWorktree(f.main, "wt-issue-7");
  await expect(auto(f)).rejects.toThrow("Directory already exists");
  expect(existsSync(manual.path)).toBe(true);
  expect(git(manual.path, "branch", "--show-current")).toBe("wt-issue-7");
  expect(git(f.main, "branch", "--list", "wt/issue-7")).toBe("");
});
test("R2-ANT-3: failed-start branch rollback works when origin has advanced past main", async () => {
  const f = fixture(); const first = await auto(f, "#1"); ownCommit(first.cwd); land(first.cwd);
  const second = await auto(f, "#2");
  expect(git(second.cwd, "rev-parse", "HEAD")).not.toBe(git(f.main, "rev-parse", "HEAD"));
  await rollbackUnstartedWorktree(second);
  expect(existsSync(second.cwd)).toBe(false);
  expect(git(f.main, "branch", "--list", "wt/issue-2")).toBe("");
});
test("R3-ANT-1: a failed post-checkout hook rolls back its fresh clean checkout", async () => {
  const f = fixture();
  const hook = join(f.main, ".git", "hooks", "post-checkout");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n"); chmodSync(hook, 0o755);
  await expect(auto(f)).rejects.toThrow();
  expect(existsSync(`${f.main}-worktrees/wt-issue-7`)).toBe(false);
  expect(git(f.main, "branch", "--list", "wt/issue-7")).toBe("");
});
test("MAIN-1 review R1-ANT-1: removal from its own cwd clears all ownership keys", async () => {
  const f = fixture(); const selected = await auto(f);
  await removeWorktree(selected.cwd, selected.cwd);
  for (const key of ["base", "base-ref", "path", "target", "agent-dir"]) {
    const value = Bun.spawnSync(["git", "config", "--get", `branch.wt/issue-7.cuelo-${key}`], { cwd: f.main, stdout: "pipe" });
    expect(value.exitCode).toBe(1);
  }
  git(f.main, "worktree", "add", selected.cwd, "wt/issue-7");
  expect(await sweepSessionWorktrees(f.main, f.host)).toEqual([]);
  expect(existsSync(selected.cwd)).toBe(true);
});
test("a server with another agent directory leaves this server's clean unused auto tree", async () => {
  const f = fixture(); const own = join(f.root, "agent"); const isolated = join(f.root, "verify", "agent");
  mkdirSync(own); mkdirSync(isolated, { recursive: true });
  const selected = await selectSessionWorktree(f.main, f.host, { autoWorktree: true, agentDir: own });
  const branch = git(selected.cwd, "branch", "--show-current");
  expect(await sweepSessionWorktrees(f.main, { ...f.host, agentDir: isolated }))
    .toEqual([{ path: selected.cwd, branch, removed: false, reason: "other-agent-dir" }]);
  expect(existsSync(selected.cwd)).toBe(true);
  expect(await sweepSessionWorktrees(f.main, { ...f.host, agentDir: own })).toEqual([{ path: selected.cwd, branch, removed: true }]);
  expect(existsSync(selected.cwd)).toBe(false);
});
test("an auto tree made before the owner key existed is not swept from a non-default agent directory", async () => {
  const f = fixture(); const selected = await auto(f);
  expect(await sweepSessionWorktrees(f.main, { ...f.host, agentDir: join(f.root, "verify", "agent") }))
    .toEqual([{ path: selected.cwd, branch: "wt/issue-7", removed: false, reason: "other-agent-dir" }]);
  expect(existsSync(selected.cwd)).toBe(true);
});
test("MAIN-1 review R1-ANT-2: production checkout exclusion protects untouched trees", async () => {
  const f = fixture(); const production = join(f.root, "cuelo-run");
  renameSync(f.main, production);
  const selected = await selectSessionWorktree(production, f.host, { issue: "#7" });
  // Bun caches the OS home at startup; set the fixture HOME on a fresh process.
  const script = `const { sweepSessionWorktrees } = await import(${JSON.stringify(join(process.cwd(), "lib/session-worktree/index.ts"))});
    const result = await sweepSessionWorktrees(${JSON.stringify(production)}, { live: () => [], reserve: () => ({ busy: [], release() {} }) });
    console.log(JSON.stringify(result));`;
  const child = Bun.spawnSync([process.execPath, "--no-install", "-e", script], { env: { ...process.env, HOME: f.root }, stdout: "pipe", stderr: "pipe" });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  expect(JSON.parse(child.stdout.toString())).toEqual([]);
  expect(existsSync(selected.cwd)).toBe(true);
});

describe("issue #88 missing worktree registrations", () => {
  test("an issue restarts on its original branch without losing unintegrated commits", async () => {
    const f = fixture(); const first = await auto(f);
    ownCommit(first.cwd); const tip = git(first.cwd, "rev-parse", "HEAD");
    rmSync(first.cwd, { recursive: true });
    const restarted = await auto(f);
    expect(restarted.cwd).toBe(first.cwd);
    expect(restarted.worktree?.branch).toBe("wt/issue-7");
    expect(git(restarted.cwd, "rev-parse", "HEAD")).toBe(tip);
    expect(git(f.main, "worktree", "list", "--porcelain")).toContain(`worktree ${first.cwd}\nHEAD ${tip}\nbranch refs/heads/wt/issue-7`);
    // Reusing an existing branch must not adopt it for subsequent automatic deletion.
    expect(await sweepSessionWorktrees(f.main, f.host)).toEqual([]);
    expect(existsSync(first.cwd)).toBe(true);
  });

  test("a missing issue registration still in live use gets a collision branch", async () => {
    const f = fixture(); const first = await auto(f);
    const tip = git(first.cwd, "rev-parse", "HEAD");
    rmSync(first.cwd, { recursive: true }); f.uses.push({ id: "live", cwd: first.cwd });
    const second = await auto(f);
    expect(second.worktree?.branch).toMatch(/^wt\/issue-7-[a-f0-9]{8}$/);
    expect(second.cwd).not.toBe(first.cwd);
    expect(git(f.main, "worktree", "list", "--porcelain")).toContain(`worktree ${first.cwd}\nHEAD ${tip}\nbranch refs/heads/wt/issue-7`);
  });

  for (const protectedBy of ["lock", "dangling-symlink"] as const) {
    test(`review regression: an issue restart leaves a ${protectedBy} intact and uses a collision branch`, async () => {
      const f = fixture(); const first = await auto(f);
      const tip = git(first.cwd, "rev-parse", "HEAD");
      if (protectedBy === "lock") git(f.main, "worktree", "lock", first.cwd);
      rmSync(first.cwd, { recursive: true });
      if (protectedBy === "dangling-symlink") symlinkSync(join(f.root, "absent"), first.cwd);
      const second = await auto(f);
      expect(second.worktree?.branch).toMatch(/^wt\/issue-7-[a-f0-9]{8}$/);
      expect(existsSync(second.cwd)).toBe(true);
      expect(git(f.main, "rev-parse", "refs/heads/wt/issue-7")).toBe(tip);
      expect(git(f.main, "worktree", "list", "--porcelain")).toContain(`worktree ${first.cwd}\nHEAD ${tip}\nbranch refs/heads/wt/issue-7`);
      if (protectedBy === "dangling-symlink") expect(lstatSync(first.cwd).isSymbolicLink()).toBe(true);
    });
  }

  for (const kind of ["issue", "session"] as const) {
    test(`a sweep clears a missing auto ${kind} registration but keeps its unlanded branch`, async () => {
      const f = fixture();
      f.uses.push({ id: "main", cwd: f.main });
      const selected = kind === "issue" ? await auto(f) : await selectSessionWorktree(f.main, f.host);
      const branch = selected.worktree!.branch;
      ownCommit(selected.cwd); const tip = git(selected.cwd, "rev-parse", "HEAD");
      rmSync(selected.cwd, { recursive: true });
      expect(await sweepSessionWorktrees(f.main, f.host)).toEqual([
        { path: selected.cwd, branch, removed: true, branchKept: true, reason: "missing-registration" },
      ]);
      expect(git(f.main, "worktree", "list", "--porcelain")).not.toContain(`worktree ${selected.cwd}\n`);
      expect(git(f.main, "rev-parse", `refs/heads/${branch}`)).toBe(tip);
      expect(Bun.spawnSync(["git", "config", "--get", `branch.${branch}.cuelo-path`], { cwd: f.main }).exitCode).toBe(1);
    });
  }

  for (const protectedBy of ["live", "reservation", "late-live", "reappearance", "locked", "user-created"] as const) {
    test(`a missing registration protected by ${protectedBy} is not cleared`, async () => {
      const f = fixture();
      const selected = protectedBy === "user-created" ? await addWorktree(f.main, "wt/issue-7") : await auto(f);
      const path = "path" in selected ? selected.path : selected.cwd;
      const tip = git(path, "rev-parse", "HEAD");
      if (protectedBy === "locked") git(f.main, "worktree", "lock", path);
      rmSync(path, { recursive: true });
      if (protectedBy === "live") f.uses.push({ id: "live", cwd: path });
      f.host.reserve = () => {
        if (protectedBy === "late-live") f.uses.push({ id: "late-live", cwd: path });
        if (protectedBy === "reappearance") { mkdirSync(path); writeFileSync(join(path, "keep.txt"), "keep"); }
        return { busy: protectedBy === "reservation" ? ["reserved"] : [], release() {} };
      };
      const results = await sweepSessionWorktrees(f.main, f.host);
      expect(results.every((result) => !result.removed)).toBe(true);
      expect(git(f.main, "worktree", "list", "--porcelain")).toContain(`worktree ${path}\nHEAD ${tip}\nbranch refs/heads/wt/issue-7`);
      expect(git(f.main, "rev-parse", "refs/heads/wt/issue-7")).toBe(tip);
      if (protectedBy === "reappearance") expect(await Bun.file(join(path, "keep.txt")).text()).toBe("keep");
    });
  }
});

describe("prepare:worktree convention on selection", () => {
  function withPrepare(f: ReturnType<typeof fixture>, scripts: Record<string, string>) {
    writeFileSync(join(f.main, "package.json"), JSON.stringify({ scripts }));
    git(f.main, "add", "."); git(f.main, "commit", "-qm", "pkg"); git(f.main, "push", "-q");
    const agentDir = join(f.root, "agent");
    const calls: { worktree: string; gitDir: string | undefined }[] = [];
    const host: WorktreeHost = { ...f.host, prepare: async (worktree, gitDir) => {
      calls.push({ worktree, gitDir });
      await startWorktreePrepare(worktree, gitDir, () => ({ once() {}, unref() {} }));
    } };
    return { host, calls, agentDir };
  }
  test("a new auto worktree requests the preparation once, with its private git dir", async () => {
    const f = fixture(); const p = withPrepare(f, { "prepare:worktree": "echo" });
    const tree = await selectSessionWorktree(f.main, p.host, { autoWorktree: true, agentDir: p.agentDir });
    expect(p.calls).toEqual([{ worktree: tree.cwd, gitDir: git(tree.cwd, "rev-parse", "--absolute-git-dir") }]);
  });
  test("a reused issue worktree and a plain checkout request nothing", async () => {
    const f = fixture(); const p = withPrepare(f, { "prepare:worktree": "echo" });
    const first = await selectSessionWorktree(f.main, p.host, { issue: "#5", agentDir: p.agentDir });
    expect(p.calls).toHaveLength(1);
    const again = await selectSessionWorktree(f.main, p.host, { issue: "#5", agentDir: p.agentDir });
    expect(again.cwd).toBe(first.cwd);
    expect(p.calls).toHaveLength(1);
    await selectSessionWorktree(f.main, p.host);
    expect(p.calls).toHaveLength(1);
  });
  test("a reused worktree an older version left held is prepared", async () => {
    const f = fixture(); const p = withPrepare(f, { "prepare:worktree": "echo" });
    const first = await selectSessionWorktree(f.main, { ...f.host, prepare: async () => {} }, { issue: "#5" });
    const gitDir = git(first.cwd, "rev-parse", "--absolute-git-dir");
    writeFileSync(join(gitDir, PREPARE_STATUS), JSON.stringify({ state: "held", reason: "project-trust" }));
    await selectSessionWorktree(f.main, p.host, { issue: "#5" });
    await selectSessionWorktree(f.main, p.host, { issue: "#5" });
    expect(p.calls).toEqual([{ worktree: first.cwd, gitDir }]);
  });
  test("a held worktree opened directly by its path is prepared once", async () => {
    const f = fixture(); const p = withPrepare(f, { "prepare:worktree": "echo" });
    const first = await selectSessionWorktree(f.main, { ...f.host, prepare: async () => {} }, { autoWorktree: true });
    const gitDir = git(first.cwd, "rev-parse", "--absolute-git-dir");
    expect(await selectSessionWorktree(first.cwd, p.host)).toEqual({ cwd: first.cwd });
    expect(p.calls).toEqual([]);
    writeFileSync(join(gitDir, PREPARE_STATUS), JSON.stringify({ state: "held", reason: "project-trust" }));
    expect(await selectSessionWorktree(first.cwd, p.host)).toEqual({ cwd: first.cwd });
    await selectSessionWorktree(first.cwd, p.host);
    expect(p.calls).toEqual([{ worktree: first.cwd, gitDir }]);
  });
  test.skipIf(process.platform === "win32")("a fresh worktree finds its Git directory without a separate Git query", async () => {
    const f = fixture(); const p = withPrepare(f, { "prepare:worktree": "echo prepare" });
    const bin = join(f.root, "bin"); mkdirSync(bin);
    symlinkSync(Bun.which("git")!, join(bin, "real-git"));
    writeFileSync(join(bin, "git"), '#!/bin/sh\nif [ "$1:$2" = "rev-parse:--absolute-git-dir" ]; then exit 73; fi\nexec "$(dirname "$0")/real-git" "$@"\n', { mode: 0o700 });
    const savedPath = process.env.PATH;
    let selected;
    process.env.PATH = `${bin}:${savedPath}`;
    try { selected = await selectSessionWorktree(f.main, p.host, { autoWorktree: true }); }
    finally { process.env.PATH = savedPath; }
    const gitDir = git(selected.cwd, "rev-parse", "--absolute-git-dir");
    expect(p.calls).toEqual([{ worktree: selected.cwd, gitDir }]);
    expect(existsSync(join(gitDir, PREPARE_LOG))).toBe(true);
  });
  test("without the script the real default starts no process and the session start succeeds", async () => {
    const f = fixture(); const tree = await selectSessionWorktree(f.main, f.host, { autoWorktree: true });
    expect(tree.created).toBeDefined();
    expect(existsSync(join(git(tree.cwd, "rev-parse", "--absolute-git-dir"), "cuelo-prepare.json"))).toBe(false);
  });
  test("a failing preparation start never fails the selection", async () => {
    const f = fixture(); const p = withPrepare(f, { "prepare:worktree": "echo" });
    const host = { ...p.host, prepare: async () => { throw new Error("boom"); } };
    expect((await selectSessionWorktree(f.main, host, { autoWorktree: true, agentDir: p.agentDir })).created).toBeDefined();
  });
});

describe("sparse session checkout", () => {
  test("checks out only the session folder and root files, keeps the main checkout full, and sweeps clean", async () => {
    const f = fixture();
    mkdirSync(join(f.main, "2026 KYS", "SJF"), { recursive: true }); mkdirSync(join(f.main, "2012"));
    writeFileSync(join(f.main, "2026 KYS", "SJF", "a.vb"), "a\n"); writeFileSync(join(f.main, "2012", "old.vb"), "old\n");
    git(f.main, "add", "."); git(f.main, "commit", "-qm", "folders");
    const tree = await addWorktree(f.main, "wt/s-20261207-0000abcd", "2026 KYS/SJF");
    expect(readFileSync(join(tree.path, "2026 KYS", "SJF", "a.vb"), "utf8")).toBe("a\n");
    expect(existsSync(join(tree.path, "base.txt"))).toBe(true);
    expect(existsSync(join(tree.path, "2012"))).toBe(false);
    expect(git(tree.path, "status", "--porcelain", "--untracked-files=all")).toBe("");
    expect(existsSync(join(f.main, "2012", "old.vb"))).toBe(true);
    const head = git(tree.path, "rev-parse", "HEAD");
    for (const [key, value] of [["base", head], ["path", tree.path], ["target", "main"]]) git(f.main, "config", `branch.wt/s-20261207-0000abcd.cuelo-${key}`, value);
    expect((await sweepSessionWorktrees(f.main, f.host)).find((r) => r.path === tree.path)?.removed).toBe(true);
    expect(existsSync(tree.path)).toBe(false);
  });
});
