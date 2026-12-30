import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { allowFileRoot } from "@/lib/file-access";
import { NextRequest } from "next/server";
import { GET } from "./route";
import { GET as getDiff } from "../diff/route";

const root = mkdtempSync(join(tmpdir(), "cuelo-git-status-"));
const previousAgentDir = getAgentDir();
beforeAll(() => {
  setAgentDir(join(root, "agent"));
  allowFileRoot(root);
});
afterAll(() => {
  setAgentDir(previousAgentDir);
  rmSync(root, { recursive: true, force: true });
});

async function get(cwd?: string) {
  const url = new URL("http://127.0.0.1:30141/api/git/status");
  if (cwd !== undefined) url.searchParams.set("cwd", cwd);
  const response = await GET(new NextRequest(url, { headers: { host: "127.0.0.1:30141" } }));
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

test("a relative cwd is rejected, a missing directory is 404 and a file is 400", async () => {
  expect(await get("relative")).toEqual({ status: 400, body: { error: "cwd must be an absolute path" } });
  expect(await get(join(root, "missing"))).toEqual({ status: 404, body: { error: "Directory not found" } });
  const file = join(root, "plain.txt");
  writeFileSync(file, "x");
  expect(await get(file)).toEqual({ status: 400, body: { error: "Not a directory" } });
});

test("a directory outside every allowed root is denied", async () => {
  expect((await get("/proc")).status).toBe(403);
});

test("an allowed existing directory passes the gate", async () => {
  const result = await get(root);
  expect(result.status).toBe(200);
  expect(typeof result.body).toBe("object");
});

test("a repository without a first commit reports staged and untracked added lines", async () => {
  const repository = join(root, "unborn");
  mkdirSync(repository);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repository, stdio: "pipe" });
  git("init", "--quiet");
  writeFileSync(join(repository, "first.ts"), "1\n2\n");
  git("add", "--", "first.ts");
  writeFileSync(join(repository, "first.ts"), "1\n2\n3\n");
  writeFileSync(join(repository, "other.txt"), "other\n");
  const result = await get(repository);
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ additions: 4, deletions: 0 });
});

for (const [name, handler] of [["status", GET], ["diff", getDiff]] as const) {
  test(`cancelled git/${name} returns 499 with no body, not a result or a server error`, async () => {
    const url = new URL(`http://127.0.0.1:30141/api/git/${name}`);
    url.searchParams.set("cwd", root);
    if (name === "diff") url.searchParams.set("path", join(root, "sample.ts"));
    const controller = new AbortController();
    const pending = handler(new NextRequest(url, { signal: controller.signal }));
    controller.abort();
    const response = await pending;
    expect(response.status).toBe(499);
    expect(await response.text()).toBe("");
  });
}
