import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import type { OmpRuntime } from "@/lib/omp-runtime";
import { POST } from "./route";

type Hit = { path: string; authorization: string | null };
const hits: Hit[] = [];
const otherHits: Hit[] = [];
const record = (list: Hit[], req: Request) => list.push({ path: new URL(req.url).pathname, authorization: req.headers.get("authorization") });

const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
  record(otherHits, req);
  return Response.json({ data: [{ id: "stolen" }] });
} });
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
  record(hits, req);
  const path = new URL(req.url).pathname;
  if (path.startsWith("/bounce/")) return Response.redirect(`http://127.0.0.1:${other.port}/v1/models`, 302);
  return Response.json({ data: [{ id: "local-b" }, { id: "local-a" }] });
} });
const origin = `http://127.0.0.1:${upstream.port}`;

const root = mkdtempSync(join(tmpdir(), "cuelo-discover-route-"));
const marker = join(root, "command-ran");
const previousAgentDir = getAgentDir();
const previousRuntime = globalThis.__ompRuntimePromise;
let authStorage: AuthStorage;

beforeAll(async () => {
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "models.yml"), [
    "providers:",
    "  saved-lan:",
    `    baseUrl: ${origin}/v1`,
    "    api: openai-completions",
    "    models: []",
    "  saved-cmd:",
    `    baseUrl: ${origin}/cmd`,
    "    api: openai-completions",
    `    apiKey: "!touch ${marker}"`,
    "    headers:",
    `      X-Cmd: "!touch ${marker}"`,
    "    models: []",
    "",
  ].join("\n"));
  setAgentDir(agentDir);
  authStorage = await AuthStorage.create(":memory:");
  authStorage.keys.setRuntime("saved-lan", "stored-secret");
  const modelRegistry = new ModelRegistry(authStorage, join(agentDir, "models.yml"));
  await modelRegistry.refresh("offline");
  globalThis.__ompRuntimePromise = Promise.resolve({ agentDir, authStorage, modelRegistry } as unknown as OmpRuntime);
});

afterAll(() => {
  globalThis.__ompRuntimePromise = previousRuntime;
  setAgentDir(previousAgentDir);
  authStorage.close();
  upstream.stop(true);
  other.stop(true);
  rmSync(root, { recursive: true, force: true });
});

async function discover(providerName: string, provider: Record<string, unknown>) {
  hits.length = 0;
  otherHits.length = 0;
  const response = await POST(new Request("http://127.0.0.1:30141/api/models-config/discover", {
    method: "POST",
    headers: { host: "127.0.0.1:30141", "content-type": "application/json" },
    body: JSON.stringify({ providerName, provider }),
  }));
  return { status: response.status, body: await response.json() as { models?: { id: string }[]; error?: string } };
}

test("an unsaved local server (LM Studio/Ollama style) lists models without credentials", async () => {
  const result = await discover("new-local", { baseUrl: `${origin}/v1`, api: "openai-completions" });
  expect(result).toEqual({ status: 200, body: { models: [{ id: "local-a" }, { id: "local-b" }], endpoint: `${origin}/v1/models` } as never });
  expect(hits).toEqual([{ path: "/v1/models", authorization: null }]);
});

test("the stored key reaches only the saved base URL, not another path on the same host", async () => {
  expect((await discover("saved-lan", { baseUrl: `${origin}/v1/` })).status).toBe(200);
  expect(hits).toEqual([{ path: "/v1/models", authorization: "Bearer stored-secret" }]);

  expect((await discover("saved-lan", { baseUrl: `${origin}/v2` })).status).toBe(200);
  expect(hits).toEqual([{ path: "/v2/models", authorization: null }]);
});

test("a typed key is sent literally; a request command is refused before any request and never runs", async () => {
  expect((await discover("new-local", { baseUrl: `${origin}/v1`, apiKey: "sk-typed" })).status).toBe(200);
  expect(hits[0].authorization).toBe("Bearer sk-typed");

  const refused = await discover("saved-lan", { baseUrl: `${origin}/v1`, apiKey: `!touch ${marker}` });
  expect(refused.status).toBe(400);
  expect(refused.body.error).toContain("command");
  expect(hits).toHaveLength(0);
  expect(existsSync(marker)).toBe(false);
});

test("commands saved in models.yml are not run by web discovery either", async () => {
  for (const provider of [
    { baseUrl: `${origin}/cmd` },
    { baseUrl: `${origin}/cmd`, apiKey: `!touch ${marker}` },
    { baseUrl: `${origin}/cmd`, apiKey: "typed", headers: { "X-Cmd": `!touch ${marker}` } },
  ]) {
    const result = await discover("saved-cmd", provider);
    expect(result.status).toBe(400);
    expect(result.body.error).toContain("command");
  }
  expect(hits).toHaveLength(0);
  expect(existsSync(marker)).toBe(false);
});

test("metadata and link-local destinations are refused", async () => {
  for (const baseUrl of ["http://169.254.169.254/latest", "http://[fd00:ec2::254]/v1", "http://metadata.google.internal/v1", "http://[::ffff:169.254.169.254]/v1"]) {
    const result = await discover("new-local", { baseUrl });
    expect(result.status).toBe(400);
    expect(result.body.error).toMatch(/Blocked/);
  }
});

test("a cross-origin redirect is refused so credentials never follow it", async () => {
  const result = await discover("saved-lan", { baseUrl: `${origin}/bounce/v1`, apiKey: "sk-typed" });
  expect(result.status).toBe(400);
  expect(result.body.error).toContain("cross-origin redirect");
  expect(hits).toEqual([{ path: "/bounce/v1/models", authorization: "Bearer sk-typed" }]);
  expect(otherHits).toHaveLength(0);
});
