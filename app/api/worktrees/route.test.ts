import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { allowFileRoot } from "@/lib/file-access";
import * as realRuntime from "@/lib/session-worktree/runtime";
import { createBackgroundSweeper } from "./background-sweep";

// No real worktree cleanup runs here: the route binds this stub, which records
// calls and stays pending until a test releases it.
const originalRuntime = { ...realRuntime };
const sweepCalls: string[] = [];
let releaseSweep: () => void = () => {};
mock.module("@/lib/session-worktree/runtime", () => ({
  ...originalRuntime,
  sweepUnusedSessionWorktrees: (cwd: string) => {
    sweepCalls.push(cwd);
    return new Promise<void>((resolve) => { releaseSweep = resolve; });
  },
}));
// The query loads a fresh copy: another test file in this process may already
// have loaded the route with the real cleanup bound.
const { GET, POST } = await import(`./route.ts?sweep-stub=${crypto.randomUUID()}`) as typeof import("./route");

const root = realpathSync(mkdtempSync(join(tmpdir(), "cuelo-worktrees-")));
const previousAgentDir = getAgentDir();
beforeAll(() => {
  setAgentDir(join(root, "agent"));
  allowFileRoot(root);
});
afterAll(() => {
  releaseSweep();
  mock.module("@/lib/session-worktree/runtime", () => originalRuntime);
  setAgentDir(previousAgentDir);
  rmSync(root, { recursive: true, force: true });
});

const headers = { host: "127.0.0.1:30141", "content-type": "application/json" };

async function list(cwd: string) {
  const response = await GET(new Request(`http://127.0.0.1:30141/api/worktrees?cwd=${encodeURIComponent(cwd)}`, { headers }));
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

async function add(body: Record<string, unknown>) {
  const response = await POST(new Request("http://127.0.0.1:30141/api/worktrees", { method: "POST", headers, body: JSON.stringify(body) }));
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

test("listing an existing non-git directory reports isGit false with no worktrees", async () => {
  const dir = join(root, "plain");
  mkdirSync(dir);
  const result = await list(dir);
  expect(result.status).toBe(200);
  expect(result.body.isGit).toBe(false);
  expect(result.body.worktrees).toEqual([]);
});

test("listing a removed directory is denied by the existing-path gate", async () => {
  const result = await list(join(root, "gone", "child"));
  expect(result).toEqual({ status: 403, body: { error: "Access denied" } });
});

test("creating in a missing directory is denied by the existing-path gate", async () => {
  const result = await add({ cwd: join(root, "missing-dir"), branch: "x" });
  expect(result).toEqual({ status: 403, body: { error: "Access denied" } });
});

test("creating in an existing non-git directory reaches addWorktree and fails there", async () => {
  const dir = join(root, "plain");
  mkdirSync(dir, { recursive: true });
  const result = await add({ cwd: dir, branch: "x" });
  expect(result.status).toBe(400);
  expect(typeof result.body.error).toBe("string");
  expect(String(result.body.error)).not.toContain("Directory does not exist");
});

test("listing returns while the project sweep is still pending and does not start a duplicate", async () => {
  const dir = join(root, "pending");
  mkdirSync(dir);
  const before = sweepCalls.length;
  const first = await list(dir);
  expect(first.status).toBe(200);
  expect(sweepCalls.slice(before)).toEqual([dir]);
  const second = await list(dir);
  expect(second.status).toBe(200);
  expect(sweepCalls.length).toBe(before + 1);
  releaseSweep();
});

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("sweeper skips concurrent runs per key, cools down after success, and retries after failure", async () => {
  let clock = 1_000;
  const runs: { target: string; gate: ReturnType<typeof deferred> }[] = [];
  const errors: unknown[] = [];
  const schedule = createBackgroundSweeper({
    sweep: (target) => { const gate = deferred(); runs.push({ target, gate }); return gate.promise; },
    cooldownMs: 100,
    now: () => clock,
    onError: (error) => errors.push(error),
  });

  const a = schedule("p", "/p/a");
  expect(a).toBeInstanceOf(Promise);
  expect(schedule("p", "/p/b")).toBeUndefined();
  const other = schedule("q", "/q");
  expect(other).toBeInstanceOf(Promise);
  await Promise.resolve();
  expect(runs.map((r) => r.target)).toEqual(["/p/a", "/q"]);

  runs[0].gate.reject(new Error("boom"));
  await a;
  expect(errors).toHaveLength(1);
  const retry = schedule("p", "/p/c");
  expect(retry).toBeInstanceOf(Promise);
  await Promise.resolve();
  runs[2].gate.resolve();
  await retry;

  clock += 99;
  expect(schedule("p", "/p/d")).toBeUndefined();
  clock += 1;
  const afterCooldown = schedule("p", "/p/e");
  expect(afterCooldown).toBeInstanceOf(Promise);
  await Promise.resolve();
  expect(runs.map((r) => r.target)).toEqual(["/p/a", "/q", "/p/c", "/p/e"]);
  runs[1].gate.resolve();
  runs[3].gate.resolve();
  await Promise.all([other, afterCooldown]);
  expect(errors).toHaveLength(1);
});
