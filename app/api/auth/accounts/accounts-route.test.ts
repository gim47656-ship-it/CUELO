import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage, ModelRegistry, Settings } from "@oh-my-pi/pi-coding-agent";
import { DELETE as signOut } from "./[provider]/[credentialId]/route";
import { GET as listAccounts } from "./[provider]/route";

const root = mkdtempSync(join(tmpdir(), "cuelo-accounts-"));
const previousRuntime = globalThis.__ompRuntimePromise;
let authStorage: AuthStorage;
const installRuntime = () => {
  globalThis.__ompRuntimePromise = Promise.resolve({
    agentDir: root, settings: Settings.isolated({}), authStorage, modelRegistry: new ModelRegistry(authStorage, join(root, "models.yml")),
  });
};
const login = (name: string) => ({
  type: "oauth" as const, access: `access-${name}`, refresh: `refresh-${name}`, expires: Date.now() + 3_600_000, email: `${name}@example.test`, accountId: `account-${name}`,
});

beforeAll(async () => {
  authStorage = await AuthStorage.create(join(root, "agent.db"));
  await authStorage.credentials.set("anthropic", [login("one"), login("two"), login("three")]);
  await authStorage.credentials.set("openai-codex", [login("codex")]);
  await authStorage.credentials.set("openrouter", [{ type: "api_key", key: "fixture-key" }]);
});
afterAll(() => {
  globalThis.__ompRuntimePromise = previousRuntime;
  authStorage.close();
  rmSync(root, { recursive: true, force: true });
});

const headers = { host: "127.0.0.1:30141" };
const list = async (provider: string) => {
  installRuntime();
  const response = await listAccounts(new Request(`http://127.0.0.1:30141/api/auth/accounts/${provider}`, { headers }), { params: Promise.resolve({ provider }) });
  return { status: response.status, text: await response.text() };
};
const labels = async (provider: string) => (JSON.parse((await list(provider)).text) as { accounts: { credentialId: number; label: string }[] }).accounts;
const send = async (provider: string, credentialId: string | number, extra: Record<string, string> = {}) => {
  installRuntime();
  return signOut(new Request(`http://127.0.0.1:30141/api/auth/accounts/${provider}/${credentialId}`, { method: "DELETE", headers: { ...headers, ...extra } }), {
    params: Promise.resolve({ provider, credentialId: String(credentialId) }),
  });
};
const remove = async (...args: Parameters<typeof send>) => (await send(...args)).status;

test("signing out one account leaves the others and never shows a token", async () => {
  expect((await list("anthropic")).text).not.toMatch(/access-|refresh-/);
  const before = await labels("anthropic");
  expect(before.map((account) => account.label)).toEqual(["one@example.test", "two@example.test", "three@example.test"]);
  expect(await remove("anthropic", before[1].credentialId)).toBe(200);
  expect((await labels("anthropic")).map((account) => account.label)).toEqual(["one@example.test", "three@example.test"]);
  expect(await labels("openai-codex")).toHaveLength(1);
  expect(await remove("anthropic", before[1].credentialId)).toBe(404);
});

test("an id of another provider, an API key, a bad id or a foreign page removes nothing", async () => {
  const [codex] = await labels("openai-codex");
  expect(await remove("anthropic", codex.credentialId)).toBe(404);
  const key = authStorage.credentials.list("openrouter")[0].id;
  expect([400, 404]).toContain(await remove("openrouter", key));
  for (const id of ["0", "-1", "1.5", "all", ""]) expect(await remove("openai-codex", id)).toBe(400);
  expect(await remove("no-such-provider", 1)).toBe(400);
  expect(await remove("openai-codex", codex.credentialId, { origin: "https://attacker.example", "sec-fetch-site": "cross-site" })).toBe(403);
  expect(await labels("openai-codex")).toEqual([codex]);
  expect(authStorage.credentials.list("openrouter")).toHaveLength(1);
});

test("a failed provider sign-out is reported without the provider's error text", async () => {
  const [codex] = await labels("openai-codex");
  const original = authStorage.oauth.signOut;
  authStorage.oauth.signOut = async () => ({ removed: true, signOutError: "Revocation failed: access-codex" });
  try {
    expect(await (await send("openai-codex", codex.credentialId)).json()).toEqual({ ok: true, signOutFailed: true });
  } finally {
    authStorage.oauth.signOut = original;
  }
});
