import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { kNoAuth, ModelRegistry } from "@oh-my-pi/pi-coding-agent";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { ModelAuthRejectedError, resolveModelRequestAuth } from "./model-discovery-auth";
import type { OmpRuntime } from "./omp-runtime";

const root = mkdtempSync(join(tmpdir(), "cuelo-discovery-auth-"));
const agentDir = join(root, "agent");
const marker = join(root, "command-ran");
const previousAgentDir = getAgentDir();
const previousRuntime = globalThis.__ompRuntimePromise;
let authStorage: AuthStorage;

beforeAll(async () => {
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "models.yml"), [
    "providers:",
    "  saved-env:",
    "    baseUrl: https://saved.example/v1",
    "    api: openai-completions",
    "    apiKey: CUELO_DISCOVERY_TEST_KEY",
    "    headers:",
    "      X-Discovery-Token: CUELO_DISCOVERY_TEST_TOKEN",
    "    models: []",
    "  saved-cmd:",
    "    baseUrl: https://cmd.example/v1",
    "    api: openai-completions",
    `    apiKey: "!touch ${marker}"`,
    "    headers:",
    `      X-Cmd: "!touch ${marker}"`,
    "    models: []",
    "  discovery-stored-key:",
    "    baseUrl: https://stored.example/v1",
    "    api: openai-completions",
    "    models: []",
    "",
  ].join("\n"));
  setAgentDir(agentDir);
  process.env.CUELO_DISCOVERY_TEST_TOKEN = "resolved-token";
  process.env.CUELO_DISCOVERY_TEST_KEY = "resolved-key";
  authStorage = await AuthStorage.create(":memory:");
  authStorage.keys.setRuntime("discovery-stored-key", "fixture-provider-key");
  const modelRegistry = new ModelRegistry(authStorage, join(agentDir, "models.yml"));
  await modelRegistry.refresh("offline");
  globalThis.__ompRuntimePromise = Promise.resolve({ agentDir, authStorage, modelRegistry } as unknown as OmpRuntime);
});

afterAll(() => {
  globalThis.__ompRuntimePromise = previousRuntime;
  setAgentDir(previousAgentDir);
  delete process.env.CUELO_DISCOVERY_TEST_TOKEN;
  delete process.env.CUELO_DISCOVERY_TEST_KEY;
  authStorage.close();
  rmSync(root, { recursive: true, force: true });
});

const rejected = (promise: Promise<unknown>) => expect(promise).rejects.toBeInstanceOf(ModelAuthRejectedError);

test("an unchanged saved env-backed key and header resolve at the saved base URL, including a trailing-slash spelling", async () => {
  const auth = await resolveModelRequestAuth("saved-env", {
    baseUrl: "https://SAVED.example/v1/",
    headers: { "X-Discovery-Token": "CUELO_DISCOVERY_TEST_TOKEN" },
  });
  expect(auth.apiKey).toBe("resolved-key");
  const typedName = await resolveModelRequestAuth("saved-env", { baseUrl: "https://saved.example/v1", apiKey: "CUELO_DISCOVERY_TEST_KEY" });
  expect(typedName.apiKey).toBe("resolved-key");
  expect(auth.headers).toEqual({ "X-Discovery-Token": "resolved-token" });
  expect(auth.savedCredentials).toBe(true);
});

test("the same env-backed header is refused for another path on the same host or an unsaved provider", async () => {
  await rejected(resolveModelRequestAuth("saved-env", {
    baseUrl: "https://saved.example/other",
    headers: { "X-Discovery-Token": "CUELO_DISCOVERY_TEST_TOKEN" },
  }));
  await rejected(resolveModelRequestAuth("brand-new", {
    baseUrl: "https://attacker.example/v1",
    headers: { "X-Discovery-Token": "CUELO_DISCOVERY_TEST_TOKEN" },
  }));
});

test("a stale registry and an edited models.yml must agree before either vouches for credentials", async () => {
  const modelsPath = join(agentDir, "models.yml");
  const original = readFileSync(modelsPath, "utf8");
  // The registry still holds https://saved.example/v1; the file now says another URL.
  writeFileSync(modelsPath, original.replace("baseUrl: https://saved.example/v1", "baseUrl: https://moved.example/v1"));
  try {
    for (const baseUrl of ["https://saved.example/v1", "https://moved.example/v1"]) {
      const auth = resolveModelRequestAuth("saved-env", { baseUrl, auth: "none", headers: { "X-Discovery-Token": "CUELO_DISCOVERY_TEST_TOKEN" } });
      await rejected(auth);
    }
  } finally {
    writeFileSync(modelsPath, original);
  }
});

test("a stored provider key is used only at its saved base URL", async () => {
  const saved = await resolveModelRequestAuth("discovery-stored-key", {
    baseUrl: "https://stored.example/v1",
    auth: "apiKey",
    discovery: { type: "openai-models-list" },
  });
  expect(saved.apiKey).toBe("fixture-provider-key");
  expect(saved.headers).toEqual({});

  const moved = await resolveModelRequestAuth("discovery-stored-key", { baseUrl: "https://stored.example.attacker.test/v1" });
  expect(moved.apiKey).toBeUndefined();
  expect(moved.savedCredentials).toBe(false);
  const otherPath = await resolveModelRequestAuth("discovery-stored-key", { baseUrl: "https://stored.example/v2" });
  expect(otherPath.apiKey).toBeUndefined();
});

test("no command runs, whether it comes from the request or from the saved models.yml", async () => {
  // Same command as models.yml, at the saved URL: still refused.
  await rejected(resolveModelRequestAuth("saved-cmd", { baseUrl: "https://cmd.example/v1", apiKey: `!touch ${marker}` }));
  // No submitted key: the registry would run the saved command, so it is refused.
  await rejected(resolveModelRequestAuth("saved-cmd", { baseUrl: "https://cmd.example/v1" }));
  await rejected(resolveModelRequestAuth("saved-cmd", { baseUrl: "https://cmd.example/v1", apiKey: "typed", headers: { "X-Cmd": `!touch ${marker}` } }));
  await rejected(resolveModelRequestAuth("saved-cmd", { baseUrl: "https://elsewhere.example/v1", apiKey: `!touch ${marker}` }));
  await rejected(resolveModelRequestAuth("brand-new", { baseUrl: "http://127.0.0.1:1/v1", headers: { "X-Key": ` !touch ${marker}` } }));
  await rejected(resolveModelRequestAuth("brand-new", { baseUrl: "http://127.0.0.1:1/v1" }, { id: "m", headers: { "X-Key": `!touch ${marker}` } }));
  expect(existsSync(marker)).toBe(false);
});

test("typed literals pass through unchanged and keyless providers get the no-auth sentinel", async () => {
  const literal = await resolveModelRequestAuth("brand-new", {
    baseUrl: "http://192.168.0.20:1234/v1",
    apiKey: "sk-typed",
    headers: { "X-Org": "org-1" },
  });
  expect(literal).toMatchObject({ apiKey: "sk-typed", headers: { "X-Org": "org-1" }, savedCredentials: false });
  expect(literal.scope.toString()).toBe("http://192.168.0.20:1234/v1");

  const keyless = await resolveModelRequestAuth("local-ollama", { baseUrl: "http://127.0.0.1:11434/v1", auth: "none", apiKey: "ignored" });
  expect(keyless.apiKey).toBe(kNoAuth);
  await rejected(resolveModelRequestAuth("brand-new", { baseUrl: "https://user:pass@x.example/v1" }));
});
