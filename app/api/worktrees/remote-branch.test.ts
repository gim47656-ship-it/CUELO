import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { allowFileRoot } from "@/lib/file-access";
import { AgentSessionWrapper } from "@/lib/rpc-manager";
import { kstDate } from "@/lib/upkeep/prompt";
import { invalidateProjectCache, removeMergedRemoteBranch } from "@/lib/worktree";
import { DELETE } from "./route";

const root = realpathSync(mkdtempSync(join(tmpdir(), "cuelo-remote-branch-")));
const remote = join(root, "remote.git");
const repo = join(root, "repo");
const previousAgentDir = getAgentDir();
const previousSessions = globalThis.__ompSessions;
const today = `wt/nightly-${kstDate(new Date().toISOString()).replaceAll("-", "")}`;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" }).trim();
}
const heads = () => git(remote, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");
const tracked = () => git(repo, "for-each-ref", "--format=%(refname:short)", "refs/remotes/origin/wt").split("\n");
function commit(name: string) {
  writeFileSync(join(repo, name), name);
  git(repo, "add", name);
  git(repo, "commit", "-qm", name);
}

async function remove(body: Record<string, unknown>) {
  const response = await DELETE(new Request("http://127.0.0.1:30141/api/worktrees", {
    method: "DELETE", headers: { host: "127.0.0.1:30141", "content-type": "application/json" }, body: JSON.stringify({ cwd: repo, ...body }),
  }));
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

beforeAll(() => {
  setAgentDir(join(root, "agent"));
  allowFileRoot(root);
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  git(root, "clone", "-q", remote, repo);
  git(repo, "checkout", "-qB", "main");
  commit("a");
  for (const branch of ["feature", "wt/done", "wt/moved", "wt/held", "wt/used", today]) git(repo, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
  git(repo, "checkout", "-qb", "wt/open");
  commit("unmerged");
  git(repo, "push", "-q", "origin", "wt/open");
  git(repo, "checkout", "-q", "main");
  commit("b");
  git(repo, "push", "-q", "origin", "main");
  git(repo, "fetch", "-q", "origin");
});
afterEach(() => {
  globalThis.__ompSessions = previousSessions;
  invalidateProjectCache();
});
afterAll(() => {
  setAgentDir(previousAgentDir);
  rmSync(root, { recursive: true, force: true });
});

test("only wt/* names are accepted, and not together with a worktree path", async () => {
  const before = heads();
  for (const remoteBranch of ["main", "feature", "wt/", "wt/../main", "refs/heads/wt/done", "origin/wt/done", "wt/done:main", "wt/*", "wt/a b", "wt/done\nmain", "", 1, null]) {
    expect({ remoteBranch, status: (await remove({ remoteBranch })).status }).toEqual({ remoteBranch, status: 400 });
  }
  expect((await remove({ remoteBranch: "wt/done", path: repo })).status).toBe(400);
  expect((await remove({})).body).toEqual({ error: "path is required" });
  expect(heads()).toEqual(before);
});

test("branches that are unmerged, missing, recent nightly, checked out or in use by a session stay", async () => {
  const before = heads();
  git(repo, "worktree", "add", "-q", join(root, "held"), "-b", "wt/held", "main");
  // A session may also work on the branch from another clone.
  const clone = join(root, "clone");
  git(root, "clone", "-q", "-b", "wt/used", remote, clone);
  const session = new AgentSessionWrapper({
    sessionId: "busy", sessionFile: undefined, isStreaming: false, isCompacting: false, isBashRunning: false,
    agent: { state: {} }, sessionManager: { getEntries: () => [], getCwd: () => clone },
    abort: async () => {}, abortBash: () => {}, dispose: async () => {}, prompt: async () => {},
  } as never, { on: () => () => {} } as never);
  globalThis.__ompSessions = new Map([["busy", session]]);
  try {
    for (const [remoteBranch, reason] of [
      ["wt/open", "not confirmed as merged"], ["wt/gone", "origin has no branch"], [today, "retention period"],
      ["wt/held", "is checked out in"], ["wt/used", "busy"],
    ]) {
      const { status, body } = await remove({ remoteBranch });
      expect({ remoteBranch, status }).toEqual({ remoteBranch, status: 409 });
      expect(body.error).toContain(reason);
    }
  } finally {
    session.destroy();
  }
  expect(heads()).toEqual(before);
});

test("a branch that moves after it was read is kept", async () => {
  const open = git(remote, "rev-parse", "wt/open");
  const hook = join(repo, ".git/hooks/pre-push");
  writeFileSync(hook, `#!/bin/sh\ngit --git-dir='${remote}' update-ref refs/heads/wt/moved ${open}\n`, { mode: 0o755 });
  try {
    expect((await remove({ remoteBranch: "wt/moved" })).status).toBe(409);
  } finally {
    rmSync(hook);
  }
  expect(git(remote, "rev-parse", "wt/moved")).toBe(open);
});

test("a branch checked out while origin was read, or pushed to another repository, is kept", async () => {
  const before = heads();
  const late = join(root, "late");
  const started = async () => { git(repo, "worktree", "add", "-q", "-b", "wt/done", late, "main"); return []; };
  await expect(removeMergedRemoteBranch(repo, "wt/done", started)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("is checked out in") });
  git(repo, "worktree", "remove", late);

  const other = join(root, "other.git");
  git(root, "clone", "-q", "--bare", remote, other);
  git(repo, "remote", "set-url", "--push", "origin", other);
  try {
    expect(await remove({ remoteBranch: "wt/done" })).toMatchObject({ status: 409, body: { error: expect.stringContaining("push URL") } });
  } finally {
    git(repo, "config", "--unset", "remote.origin.pushurl");
  }
  expect(git(other, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n")).toEqual(before);
  expect(heads()).toEqual(before);
});

test("a merged branch is deleted on origin together with its tracking ref, and nothing else is", async () => {
  const before = heads();
  const sha = git(remote, "rev-parse", "wt/done");
  expect(tracked()).toContain("origin/wt/done");
  expect(await remove({ remoteBranch: "wt/done" })).toEqual({ status: 200, body: { success: true, branch: "wt/done", sha } });
  expect(heads()).toEqual(before.filter((name) => name !== "wt/done"));
  expect(tracked()).not.toContain("origin/wt/done");
  expect((await remove({ remoteBranch: "wt/done" })).status).toBe(409);
});
