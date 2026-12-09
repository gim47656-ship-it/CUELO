import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { POST } from "./route";

const root = mkdtempSync(join(tmpdir(), "cuelo-cwd-validate-"));
const previousAgentDir = getAgentDir();
beforeAll(() => setAgentDir(join(root, "agent")));
afterAll(() => {
  setAgentDir(previousAgentDir);
  rmSync(root, { recursive: true, force: true });
});

async function validate(cwd: unknown) {
  const response = await POST(new Request("http://127.0.0.1:30141/api/cwd/validate", {
    method: "POST",
    headers: { host: "127.0.0.1:30141", "content-type": "application/json" },
    body: JSON.stringify({ cwd }),
  }));
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

test("an empty path is rejected", async () => {
  expect(await validate("  ")).toEqual({ status: 400, body: { error: "Path is required" } });
});

test("a missing directory is reported as not existing", async () => {
  const missing = join(root, "missing");
  expect(await validate(missing)).toEqual({ status: 400, body: { error: `Directory does not exist: ${missing}` } });
});

test("a regular file is reported as not a directory", async () => {
  const file = join(root, "file.txt");
  writeFileSync(file, "x");
  expect(await validate(file)).toEqual({ status: 400, body: { error: `Path is not a directory: ${file}` } });
});

test("a directory is accepted and returned by its canonical path", async () => {
  const real = join(root, "real");
  mkdirSync(real);
  const link = join(root, "link");
  symlinkSync(real, link);
  expect(await validate(real)).toEqual({ status: 200, body: { success: true, cwd: realpathSync(real) } });
  expect(await validate(link)).toEqual({ status: 200, body: { success: true, cwd: realpathSync(real) } });
});
