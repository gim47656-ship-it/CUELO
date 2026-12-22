import { afterAll, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as realOs from "node:os";
import { join } from "node:path";

// Bun caches os.homedir() at startup, so a HOME override does not reach the route; stand in a temp home.
const root = mkdtempSync(join(realOs.tmpdir(), "cuelo-default-cwd-"));
const realHome = realOs.homedir(); // mock.module also replaces what realOs exposes
let home = join(root, "home");
mock.module("os", () => ({ ...realOs, default: { ...realOs, homedir: () => home }, homedir: () => home }));
afterAll(() => {
  // The module mock outlives this file: later test files in the same process must see the real home again.
  home = realHome;
  rmSync(root, { recursive: true, force: true });
});
const { POST } = await import("./route");

test("uses the existing workspace root without creating dated folders", async () => {
  const workspace = join(home, "src", "ai-workspace");
  mkdirSync(workspace, { recursive: true });
  const response = await POST();
  expect(await response.json()).toEqual({ cwd: workspace });
  expect(readdirSync(home)).toEqual(["src"]);
  expect(readdirSync(workspace)).toEqual([]);
});

test("creates the dated directory under the home folder and is idempotent", async () => {
  home = join(root, "without-workspace");
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const expected = join(home, `omp-cwd-${date}`);
  expect(existsSync(expected)).toBe(false);
  for (let i = 0; i < 2; i++) {
    const response = await POST();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ cwd: expected });
    expect(statSync(expected).isDirectory()).toBe(true);
  }
});

test("a home folder that cannot hold the directory yields a 500 error body", async () => {
  writeFileSync(join(root, "blocker"), "x");
  home = join(root, "blocker");
  const response = await POST();
  expect(response.status).toBe(500);
  expect(typeof (await response.json() as { error: string }).error).toBe("string");
});
