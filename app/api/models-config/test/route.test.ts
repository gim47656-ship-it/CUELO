import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { POST } from "./route";

const root = mkdtempSync(join(tmpdir(), "cuelo-model-test-route-"));
const previousAgentDir = getAgentDir();
beforeAll(() => setAgentDir(join(root, "agent")));
afterAll(() => {
  setAgentDir(previousAgentDir);
  rmSync(root, { recursive: true, force: true });
});

const scratchDirs = () => new Set(readdirSync(tmpdir()).filter((name) => name.startsWith("cuelo-model-test-") && !name.startsWith("cuelo-model-test-route-")));

async function probe(body: unknown) {
  const response = await POST(new Request("http://127.0.0.1:30141/api/models-config/test", {
    method: "POST",
    headers: { host: "127.0.0.1:30141", "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json() as { ok: boolean; error?: string } };
}

test("input validation answers before any scratch directory exists", async () => {
  const before = scratchDirs();
  expect(await probe({ providerName: " ", provider: {}, model: { id: "m" } })).toEqual({ status: 400, body: { ok: false, error: "providerName is required" } });
  expect(await probe({ providerName: "p", provider: {}, model: { id: " " } })).toEqual({ status: 400, body: { ok: false, error: "Model ID is required" } });
  expect(scratchDirs()).toEqual(before);
});

test("a provider without a usable key is reported from the written models.json and the scratch directory is removed", async () => {
  const before = scratchDirs();
  const result = await probe({
    providerName: "probe-only",
    provider: { baseUrl: "https://example.invalid/v1", api: "openai-completions" },
    model: { id: "probe-model" },
  });
  expect(result.status).toBe(200);
  expect(result.body.ok).toBe(false);
  expect(typeof result.body.error).toBe("string");
  expect(result.body.error).not.toBe("providerName is required");
  expect(scratchDirs()).toEqual(before);
});

test("a rejected provider definition is reported through the registry load error and still cleans up", async () => {
  const before = scratchDirs();
  const result = await probe({ providerName: "broken", provider: { models: "nope" }, model: { id: "m" } });
  expect(result.body.ok).toBe(false);
  expect(typeof result.body.error).toBe("string");
  expect(scratchDirs()).toEqual(before);
});
