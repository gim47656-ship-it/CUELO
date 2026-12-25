import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { getOmpRuntime } from "@/lib/omp-runtime";
import { POST } from "./route";

const root = mkdtempSync(join(tmpdir(), "cuelo-model-test-route-"));
const previousAgentDir = getAgentDir();
const previousTmpdir = process.env.TMPDIR;
const previousRuntime = globalThis.__ompRuntimePromise;
const savedCommandMarker = join(root, "saved-command-ran");
beforeAll(() => {
  process.env.TMPDIR = root;
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  // `origin` is the fixture server below.
  writeFileSync(join(agentDir, "models.yml"), [
    "providers:",
    "  saved-key:",
    `    baseUrl: ${origin}/v1`,
    "    api: openai-completions",
    "    models: []",
    "  saved-cmd:",
    `    baseUrl: ${origin}/v1`,
    "    api: openai-completions",
    `    apiKey: "!touch ${savedCommandMarker}"`,
    "    models: []",
    "",
  ].join("\n"));
  setAgentDir(agentDir);
  // An earlier test file in this process may have loaded the runtime for another agent folder.
  globalThis.__ompRuntimePromise = undefined;
});
afterAll(() => {
  if (previousTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previousTmpdir;
  setAgentDir(previousAgentDir);
  globalThis.__ompRuntimePromise = previousRuntime;
  rmSync(root, { recursive: true, force: true });
});

const scratchDirs = () => new Set(readdirSync(root).filter((name) => name.startsWith("cuelo-model-test-")));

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

type Hit = { path: string; authorization: string | null; apiKey: string | null; body: string; host?: string | null };
const hits: Hit[] = [];
const sse = (events: string[]) => new Response(events.join(""), { headers: { "content-type": "text/event-stream" } });
const openAiChunk = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } : {}) })}\n\n`;
const anthropicEvent = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

const elsewhere = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => {
  hits.push({ path: `elsewhere${new URL(req.url).pathname}`, authorization: req.headers.get("authorization"), apiKey: null, body: "" });
  return new Response("stolen");
} });
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  const path = new URL(req.url).pathname;
  hits.push({ path, authorization: req.headers.get("authorization"), apiKey: req.headers.get("x-api-key"), body: await req.text(), host: req.headers.get("host") });
  if (path.startsWith("/bounce/")) return Response.redirect(`http://127.0.0.1:${elsewhere.port}/v1/chat/completions`, 307);
  if (path === "/anthropic/v1/messages") {
    return sse([
      anthropicEvent("message_start", { message: { id: "msg", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } }),
      anthropicEvent("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
      anthropicEvent("content_block_delta", { index: 0, delta: { type: "text_delta", text: "OK" } }),
      anthropicEvent("content_block_stop", { index: 0 }),
      anthropicEvent("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }),
      anthropicEvent("message_stop", {}),
    ]);
  }
  return sse([openAiChunk({ role: "assistant", content: "OK" }, null), openAiChunk({}, "stop"), "data: [DONE]\n\n"]);
} });
const origin = `http://127.0.0.1:${upstream.port}`;
afterAll(() => {
  upstream.stop(true);
  elsewhere.stop(true);
});

async function connect(provider: Record<string, unknown>, model: Record<string, unknown> = { id: "probe-model" }) {
  hits.length = 0;
  return probe({ providerName: "probe-local", provider, model });
}

test("a local OpenAI-compatible server is tested through the vetted fetch with the typed key", async () => {
  const result = await connect({ baseUrl: `${origin}/v1`, api: "openai-completions", apiKey: "sk-typed" });
  expect(result.body).toMatchObject({ ok: true, responseText: "OK" });
  expect(hits).toHaveLength(1);
  expect(hits[0]).toMatchObject({ path: "/v1/chat/completions", authorization: "Bearer sk-typed" });
});

test("the Anthropic protocol also routes through the vetted fetch", async () => {
  const result = await connect({ baseUrl: `${origin}/anthropic`, api: "anthropic-messages", apiKey: "sk-ant-typed" });
  expect(result.body).toMatchObject({ ok: true, responseText: "OK" });
  expect(hits).toHaveLength(1);
  expect(hits[0].path).toBe("/anthropic/v1/messages");
  expect([hits[0].apiKey, hits[0].authorization]).toContainEqual(expect.stringContaining("sk-ant-typed"));
});

test("no request command runs, including nested config values", async () => {
  const marker = join(root, "command-ran");
  for (const [provider, model] of [
    [{ baseUrl: `${origin}/v1`, api: "openai-completions", apiKey: `!touch ${marker}` }, { id: "m" }],
    [{ baseUrl: `${origin}/v1`, api: "openai-completions", apiKey: "k", headers: { "X-K": `!touch ${marker}` } }, { id: "m" }],
    [{ baseUrl: `${origin}/v1`, api: "openai-completions", apiKey: "k", discovery: { type: "openai-models-list", headers: { a: `!touch ${marker}` } } }, { id: "m" }],
    [{ baseUrl: `${origin}/v1`, api: "openai-completions", apiKey: "k" }, { id: "m", headers: { "X-K": `!touch ${marker}` } }],
  ] as const) {
    const result = await connect(provider, model);
    expect(result.status).toBe(400);
    expect(result.body.error).toContain("command");
  }
  expect(hits).toHaveLength(0);
  expect(existsSync(marker)).toBe(false);
});

test("redirects, metadata targets and Host overrides cannot move the request", async () => {
  const bounced = await connect({ baseUrl: `${origin}/bounce/v1`, api: "openai-completions", apiKey: "sk-typed" });
  expect(bounced.body.ok).toBe(false);
  expect(bounced.body.error).toContain("Blocked redirect");
  expect(hits.some((hit) => hit.path.startsWith("elsewhere"))).toBe(false);

  const metadata = await connect({ baseUrl: "http://169.254.169.254/v1", api: "openai-completions", apiKey: "sk-typed" });
  expect(metadata).toMatchObject({ status: 400, body: { ok: false } });
  expect(metadata.body.error).toContain("Blocked");

  const modelElsewhere = await connect({ baseUrl: `${origin}/v1`, api: "openai-completions", apiKey: "sk-typed" }, { id: "m", baseUrl: `http://127.0.0.1:${elsewhere.port}/v1` });
  expect(modelElsewhere.body.ok).toBe(false);
  expect(hits.some((hit) => hit.path.startsWith("elsewhere"))).toBe(false);
  expect(modelElsewhere.body.error).toBe("The model base URL must match the provider base URL");

  const hostOverride = await connect({ baseUrl: `${origin}/v1`, api: "openai-completions", apiKey: "sk-typed", headers: { Host: "evil.example" } });
  expect(hostOverride.body.ok).toBe(true);
  expect(hits.map((hit) => hit.host)).toEqual([`127.0.0.1:${upstream.port}`]);
});

test("a command-backed key saved in models.yml is not run by a web connection test", async () => {
  hits.length = 0;
  for (const provider of [
    { baseUrl: `${origin}/v1`, api: "openai-completions" },
    { baseUrl: `${origin}/v1`, api: "openai-completions", apiKey: `!touch ${savedCommandMarker}` },
  ]) {
    const result = await probe({ providerName: "saved-cmd", provider, model: { id: "m" } });
    expect(result.status).toBe(400);
    expect(result.body.error).toContain("command");
  }
  expect(hits).toHaveLength(0);
  expect(existsSync(savedCommandMarker)).toBe(false);
});

test("a stored key is used at the saved base URL but never for a model base URL below it", async () => {
  const { authStorage } = await getOmpRuntime();
  authStorage.keys.setRuntime("saved-key", "stored-secret");
  hits.length = 0;
  const saved = await probe({ providerName: "saved-key", provider: { baseUrl: `${origin}/v1`, api: "openai-completions" }, model: { id: "m" } });
  expect(saved.body.ok).toBe(true);
  expect(hits.map((hit) => [hit.path, hit.authorization])).toEqual([["/v1/chat/completions", "Bearer stored-secret"]]);

  hits.length = 0;
  const descendant = await probe({
    providerName: "saved-key",
    provider: { baseUrl: `${origin}/v1`, api: "openai-completions" },
    model: { id: "m", baseUrl: `${origin}/v1/other-tenant` },
  });
  expect(descendant).toEqual({ status: 400, body: { ok: false, error: "The model base URL must match the provider base URL" } });
  expect(hits).toHaveLength(0);
});

test("protocols whose transport bypasses fetch are not probed", async () => {
  const result = await connect({ baseUrl: `${origin}/v1`, api: "bedrock-converse-stream", apiKey: "k" });
  expect(result.body).toEqual({ ok: false, error: "Connection test is not available for the bedrock-converse-stream protocol" });
  expect(hits).toHaveLength(0);
});

test("the process AuthStorage is never reconfigured by a test request", async () => {
  const { authStorage } = await getOmpRuntime();
  const original = authStorage.keys.setResolver.bind(authStorage.keys);
  let calls = 0;
  authStorage.keys.setResolver = ((...args: Parameters<typeof original>) => {
    calls++;
    return original(...args);
  }) as typeof original;
  try {
    expect((await connect({ baseUrl: `${origin}/v1`, api: "openai-completions", apiKey: "sk-typed" })).body.ok).toBe(true);
    expect(calls).toBe(0);
  } finally {
    authStorage.keys.setResolver = original;
  }
});
