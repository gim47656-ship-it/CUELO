import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { allowFileRoot } from "@/lib/file-access";
import { GET, POST } from "./route";

const root = realpathSync(mkdtempSync(join(tmpdir(), "cuelo-worktrees-")));
const previousAgentDir = getAgentDir();
beforeAll(() => {
  setAgentDir(join(root, "agent"));
  allowFileRoot(root);
});
afterAll(() => {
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
