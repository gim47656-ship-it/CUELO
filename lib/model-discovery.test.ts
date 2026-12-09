import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import type { OmpRuntime } from "./omp-runtime";
import { buildModelsListUrl, parseDiscoveredModels } from "./model-discovery";
import { resolveModelDiscoveryAuth } from "./model-discovery-auth";


let authStorage: AuthStorage;
let previousRuntime: typeof globalThis.__ompRuntimePromise;
before(async () => {
  authStorage = await AuthStorage.create(":memory:");
  previousRuntime = globalThis.__ompRuntimePromise;
  globalThis.__ompRuntimePromise = Promise.resolve({ authStorage } as unknown as OmpRuntime);
});
after(() => {
  globalThis.__ompRuntimePromise = previousRuntime;
  authStorage.close();
});

test("builds protocol-appropriate model list URLs", () => {
  assert.equal(buildModelsListUrl("https://api.example.com/v1/", "openai-completions").toString(), "https://api.example.com/v1/models");
  assert.equal(buildModelsListUrl("https://api.anthropic.com", "anthropic-messages").toString(), "https://api.anthropic.com/v1/models?limit=1000");
  assert.equal(buildModelsListUrl("https://api.example.com/custom/models", "openai-responses").toString(), "https://api.example.com/custom/models");
});

test("parses OpenAI, Anthropic, and string model lists", () => {
  assert.deepEqual(parseDiscoveredModels({ data: [{ id: "gpt-5" }, { id: "claude", display_name: "Claude" }] }), [
    { id: "claude", name: "Claude" },
    { id: "gpt-5" },
  ]);
  assert.deepEqual(parseDiscoveredModels(["zeta", "alpha", "alpha"]), [
    { id: "alpha" },
    { id: "zeta" },
  ]);
});

// omp substitutes a header value that names an environment variable (bare
// name, no `$` prefix) with that variable's value.
test("resolves environment-backed headers without an API key", async () => {
  process.env.CUELO_DISCOVERY_TEST_TOKEN = "resolved-token";
  try {
    const auth = await resolveModelDiscoveryAuth("cuelo-header-only-test", {
      baseUrl: "https://example.invalid/v1",
      api: "openai-completions",
      headers: { "X-Discovery-Token": "CUELO_DISCOVERY_TEST_TOKEN" },
    });
    assert.equal(auth.apiKey, undefined);
    assert.deepEqual(auth.headers, { "X-Discovery-Token": "resolved-token" });
  } finally {
    delete process.env.CUELO_DISCOVERY_TEST_TOKEN;
  }
});

test("discovers with an existing provider key without requiring an inline model key", async () => {
  authStorage.keys.setRuntime("discovery-stored-key", "fixture-provider-key");
  const auth = await resolveModelDiscoveryAuth("discovery-stored-key", {
    baseUrl: "https://example.invalid/v1",
    api: "openai-completions",
    auth: "apiKey",
    discovery: { type: "openai-models-list" },
  });
  assert.equal(auth.apiKey, "fixture-provider-key");
  assert.deepEqual(auth.headers, {});
});
