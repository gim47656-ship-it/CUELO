import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { GET, PUT } from "./route";

const root = mkdtempSync(join(tmpdir(), "cuelo-models-dir-"));
const agentDir = join(root, "not", "yet", "created");
const previousAgentDir = getAgentDir();
beforeAll(() => setAgentDir(agentDir));
afterAll(() => {
  setAgentDir(previousAgentDir);
  rmSync(root, { recursive: true, force: true });
});

const headers = { host: "127.0.0.1:30141", "content-type": "application/json" };

test("a missing config directory loads as an empty config", async () => {
  const response = await GET(new Request("http://127.0.0.1:30141/api/models-config", { headers }));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ providers: {} });
});

test("saving creates the missing config directory and leaves no validation scratch file behind", async () => {
  expect(existsSync(agentDir)).toBe(false);
  const response = await PUT(new Request("http://127.0.0.1:30141/api/models-config", {
    method: "PUT",
    headers,
    body: JSON.stringify({ providers: { hive: { baseUrl: "https://example.invalid/v1", api: "openai-completions", apiKey: "k", models: [{ id: "m" }] } } }),
  }));
  expect(await response.json()).toEqual({ success: true });
  expect(readdirSync(agentDir)).toEqual(["models.yml"]);
});

test("a rejected save keeps no scratch file and does not create models.yml", async () => {
  rmSync(join(agentDir, "models.yml"), { force: true });
  const response = await PUT(new Request("http://127.0.0.1:30141/api/models-config", {
    method: "PUT",
    headers,
    body: JSON.stringify({ providers: { bad: { models: [{ id: "m" }] } } }),
  }));
  expect(response.status).toBeGreaterThanOrEqual(400);
  expect(readdirSync(agentDir)).toEqual([]);
});
