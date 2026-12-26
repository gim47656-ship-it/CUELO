import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent";
import { OAuthRecoveryRegistry } from "./oauth-auth-recovery";
import { MAIN_PRESETS } from "./hanse-resource-client";

const CODEX = "openai-codex";
const [first, second] = MAIN_PRESETS.filter((entry) => entry.provider === CODEX).map((entry) => entry.alias);
const REVOKED = "oauth refresh failed: OAuthError: 401 token_invalidated: authentication token has been invalidated";
const http: { fetch: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch> } = globalThis;
const offline = () => spyOn(http, "fetch").mockImplementation(async () => {
  throw new Error("network is disabled in this test");
});
let transport: ReturnType<typeof offline>;

let root: string;
let auth: AuthStorage;
let registry: OAuthRecoveryRegistry;
let ids: number[];

const login = (n: number) => ({
  type: "oauth" as const,
  access: `fake-access-${n}`,
  refresh: `fake-refresh-${n}`,
  expires: Date.now() + 86_400_000,
  accountId: `fake-account-${n}`,
  email: `fake${n}@example.invalid`,
});
const model = () => registry.getAll().find((entry) => entry.provider === CODEX && entry.hostedImage)!;
const pin = (session: string, seat: 0 | 1) =>
  auth.sessions.pin(CODEX, session, ids[seat]!, { exactLabel: seat === 0 ? first : second });
const label = (session: string) => auth.sessions.exactLabel(CODEX, session);
const imageKey = (session: string, signal?: AbortSignal) => registry.getApiKey(model(), session, { signal });
/** The pinned label even when its credential is gone (`exactLabel` hides that case). */
const pinned = (session: string, provider = CODEX) =>
  (auth.sessions as typeof auth.sessions & { exactPin(p: string, s: string): { exactLabel?: string } | undefined })
    .exactPin(provider, session)?.exactLabel;
const pinError = (seatLabel = second) => `[CharacterSummonRuntime] ${seatLabel}`;

beforeEach(async () => {
  transport = offline();
  root = mkdtempSync(join(tmpdir(), "codex-recovery-"));
  auth = await AuthStorage.create(join(root, "agent.db"), {
    // Codex models are plan-gated: without a usage report the SDK serves no account.
    usageProviderResolver: (provider) => ({
      id: provider,
      fetchUsage: async () => ({ provider, fetchedAt: Date.now(), limits: [], metadata: { planType: "pro" } }),
    }),
  });
  await auth.credentials.upsert(CODEX, login(1));
  await auth.credentials.upsert(CODEX, login(2));
  ids = auth.credentials.list(CODEX).map((entry) => entry.id).sort((a, b) => a - b);
  registry = new OAuthRecoveryRegistry(auth, join(root, "models.yml"));
});

afterEach(() => {
  auth.close();
  rmSync(root, { recursive: true, force: true });
  transport.mockRestore();
});

test("a working pin and an unpinned session keep the SDK behaviour", async () => {
  expect(pin("s", 1)).toBe(true);
  expect(await imageKey("s")).toContain("fake-access-2");
  expect(label("s")).toBe(second);
  expect(await imageKey("fresh")).toContain("fake-access-");
  expect(label("fresh")).toBeUndefined();
});

/** The token endpoint definitively rejects every refresh, as it does for a revoked login. */
const revokeAtTokenEndpoint = () => {
  transport.mockImplementation(async () =>
    new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }));
};

test("main resolver: the 401 retry recovers on the same call and does not move back after re-login", async () => {
  pin("s", 1);
  pin("other", 1);
  const resolve = registry.resolver(model(), "s");
  const initial = await resolve({ error: undefined, lastChance: false });
  const previousKey = typeof initial === "string" ? initial : initial!.apiKey;
  expect(previousKey).toContain("fake-access-2");

  revokeAtTokenEndpoint();
  const error = Object.assign(new Error("401 token_invalidated"), { status: 401 });
  const retried = await resolve({ error, lastChance: false, previousKey });
  expect(typeof retried === "string" ? retried : retried?.apiKey).toContain("fake-access-1");
  expect(label("s")).toBe(first);
  // Another conversation is rebound only by its own lookup.
  expect(pinned("other")).toBe(second);

  await auth.credentials.upsert(CODEX, login(2));
  expect(await imageKey("s")).toContain("fake-access-1");
});

test("an expired pin whose refresh is rejected during the lookup recovers on that lookup", async () => {
  await auth.credentials.upsert(CODEX, { ...login(2), expires: Date.now() - 1000 });
  pin("s", 1);
  revokeAtTokenEndpoint();
  expect(await imageKey("s")).toContain("fake-access-1");
  expect(label("s")).toBe(first);
});

test("a 401 that does not revoke the login keeps the pin", async () => {
  pin("s", 1);
  const resolve = registry.resolver(model(), "s");
  await resolve({ error: undefined, lastChance: false });
  // Refresh fails transiently (network): nothing confirms a revoked login.
  const error = Object.assign(new Error("401 Unauthorized"), { status: 401 });
  const retry = await resolve({ error, lastChance: false, previousKey: "fake-access-2" });
  expect(typeof retry === "string" ? retry : retry?.apiKey).toContain("fake-access-2");
  expect(pinned("s")).toBe(second);
  expect(auth.credentials.list(CODEX).map((entry) => entry.id)).toContain(ids[1]!);
});

test("image preflight: a tombstoned pin recovers on the same call, also concurrently", async () => {
  pin("s", 1);
  await auth.credentials.disable(ids[1]!, REVOKED);
  const keys = await Promise.all([imageKey("s"), imageKey("s"), registry.getApiKeyForProvider(CODEX, "s")]);
  for (const key of keys) expect(key).toContain("fake-access-1");
  expect(label("s")).toBe(first);
});

test("an original account that logged in again is used again", async () => {
  pin("s", 1);
  await auth.credentials.disable(ids[1]!, REVOKED);
  await auth.credentials.upsert(CODEX, login(2));
  expect(await imageKey("s")).toContain("fake-access-2");
  expect(label("s")).toBe(second);
});

test("logout and an unrecognised disable cause stay fail-closed", async () => {
  pin("out", 1);
  await auth.credentials.removeById(CODEX, ids[1]!);
  await expect(imageKey("out")).rejects.toThrow(pinError());
  expect(pinned("out")).toBe(second);

  pin("odd", 0);
  await auth.credentials.upsert(CODEX, login(2));
  await auth.credentials.disable(ids[0]!, "upstream returned 401");
  await expect(imageKey("odd")).rejects.toThrow(pinError(first));
  expect(pinned("odd")).toBe(first);
});

test.each([
  "Access revoked by the administrator",
  "OAuth token revoked by the administrator",
  "User logout: OAuth token revoked",
  "oauth refresh failed: 401 token_invalidated by administrator",
  "oauth refresh failed: access_denied (invalid_grant)",
])("a manual disable cannot authorize a switch: %s", async (cause) => {
  pin("off", 1);
  await auth.credentials.disable(ids[1]!, cause);
  await expect(imageKey("off")).rejects.toThrow(pinError());
  expect(pinned("off")).toBe(second);
});

test.each(["refresh token was revoked", "OAuth token revoked", "access token was invalidated"])(
  "an explicit refresh failure (%s) allows the other preset",
  async (reason) => {
    pin("refresh", 1);
    await auth.credentials.disable(ids[1]!, `oauth refresh failed: OAuthError: 401 ${reason}`);
    expect(await imageKey("refresh")).toContain("fake-access-1");
    expect(pinned("refresh")).toBe(first);
  },
);

test("a non-preset label does not permit switching", async () => {
  auth.sessions.pin(CODEX, "private", ids[1]!, { exactLabel: "private" });
  await auth.credentials.disable(ids[1]!, REVOKED);
  await expect(imageKey("private")).rejects.toThrow(pinError("private"));
});

test("no eligible alternate: blocked, restricted or disallowed accounts and API keys are never used", async () => {
  await auth.credentials.upsert(CODEX, { type: "api_key", key: "fake-paid-key" });
  pin("blocked", 1);
  pin("restricted", 1);
  pin("access", 1);
  await auth.credentials.disable(ids[1]!, REVOKED);

  auth.blocks.upsert({
    credentialId: ids[0]!,
    providerKey: `${CODEX}:oauth`,
    blockScope: "",
    blockedUntilMs: Date.now() + 3_600_000,
  });
  await expect(imageKey("blocked")).rejects.toThrow(pinError());
  expect(pinned("blocked")).toBe(second);
  auth.blocks.deleteAll(ids[0]!);

  auth.sessions.restrict(CODEX, "restricted", ["account:fake-account-2"]);
  await expect(imageKey("restricted")).rejects.toThrow(pinError());

  const limited = { ...model(), accountAccess: { "fake-account-2": {} } };
  await expect(registry.getApiKey(limited, "access")).rejects.toThrow(pinError());
  expect(pinned("access")).toBe(second);
});

test("an aborted lookup and a pin changed during recovery are respected", async () => {
  pin("abort", 1);
  pin("changed", 1);
  await auth.credentials.disable(ids[1]!, REVOKED);

  await expect(imageKey("abort", AbortSignal.abort())).rejects.toThrow();
  expect(pinned("abort")).toBe(second);

  const listDisabled = auth.credentials.listDisabled.bind(auth.credentials);
  auth.credentials.listDisabled = async (provider, signal) => {
    const rows = await listDisabled(provider, signal);
    (auth.sessions as typeof auth.sessions & { clear(p: string, s: string): void }).clear(CODEX, "changed");
    return rows;
  };
  await expect(imageKey("changed")).rejects.toThrow(pinError());
  expect(label("changed")).toBeUndefined();
});

test.each(["image", "main"])("a concurrent selection between rebind and %s retry wins without lending its key", async (path) => {
  await auth.credentials.upsert(CODEX, login(3));
  const third = auth.oauth.accounts(CODEX, "s").find((account) => account.position === 2)!;
  pin("s", 1);
  await auth.credentials.disable(ids[1]!, REVOKED);
  const select = auth.sessions.pin.bind(auth.sessions);
  auth.sessions.pin = (provider, session, id, options) => {
    const ok = select(provider, session, id, options);
    if (ok && session === "s" && id === ids[0]) {
      queueMicrotask(() => select(provider, session, third.credentialId, { exactLabel: "private" }));
    }
    return ok;
  };
  const lookup = path === "image" ? imageKey("s") : registry.getApiKeyForProvider(CODEX, "s", { modelId: model().id });
  await expect(lookup).rejects.toThrow(pinError());
  expect(label("s")).toBe("private");
});

test("a revoked Claude pin moves to the other Claude account only, never to Codex or an API key", async () => {
  const [claude, claude2] = MAIN_PRESETS.filter((entry) => entry.provider === "anthropic");
  await auth.credentials.upsert("anthropic", login(3));
  await auth.credentials.upsert("anthropic", login(4));
  await auth.credentials.upsert("anthropic", { type: "api_key", key: "fake-paid-key" });
  const stored = auth.credentials
    .list("anthropic")
    .filter((entry) => entry.credential.type === "oauth")
    .map((entry) => entry.id)
    .sort((a, b) => a - b);
  for (const session of ["c", "none"]) {
    auth.sessions.pin("anthropic", session, stored[1]!, { exactLabel: claude2!.alias });
  }
  const key = (session: string) => registry.getApiKeyForProvider("anthropic", session, { modelId: claude!.model });

  await auth.credentials.disable(stored[1]!, "oauth refresh failed: Error: invalid_grant");
  expect(await key("c")).toContain("fake-access-3");
  expect(pinned("c", "anthropic")).toBe(claude!.alias);

  await auth.credentials.disable(stored[0]!, "OAuth token has been revoked");
  await expect(key("none")).rejects.toThrow(`[CharacterSummonRuntime] ${claude2!.alias}`);
  expect(pinned("none", "anthropic")).toBe(claude2!.alias);
});
