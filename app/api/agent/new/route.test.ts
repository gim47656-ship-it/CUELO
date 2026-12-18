import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { POST } from "./route";

const root = mkdtempSync(join(tmpdir(), "cuelo-agent-new-"));
const previousAgentDir = getAgentDir();
beforeAll(() => setAgentDir(join(root, "agent")));
afterAll(() => {
  setAgentDir(previousAgentDir);
  rmSync(root, { recursive: true, force: true });
});

async function create(body: Record<string, unknown>) {
  const response = await POST(new Request("http://127.0.0.1:30141/api/agent/new", {
    method: "POST",
    headers: { host: "127.0.0.1:30141", "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

test("a missing directory is rejected before any session starts, marking prompts as not accepted", async () => {
  const missing = join(root, "missing");
  expect(await create({ cwd: missing, type: "ensure_session" })).toEqual({ status: 400, body: { error: `Directory does not exist: ${missing}` } });
  expect(await create({ cwd: missing, type: "prompt", message: "hi" })).toEqual({
    status: 400,
    body: { error: `Directory does not exist: ${missing}`, code: "prompt_rejected", accepted: false },
  });
});

test("an existing directory outside the allowed roots is denied", async () => {
  expect(await create({ cwd: "/proc", type: "ensure_session" })).toEqual({ status: 403, body: { error: "Access denied" } });
});

test("invalid guard flags reject the prompt before startup", async () => {
  for (const useQuotaGuard of ["true", 1, null]) {
    expect(await create({ cwd: process.cwd(), type: "prompt", message: "hi", useQuotaGuard })).toMatchObject({
      status: 400, body: { accepted: false, error: "useQuotaGuard must be boolean" },
    });
  }
});
