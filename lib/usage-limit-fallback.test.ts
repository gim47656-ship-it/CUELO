import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage, createAgentSession, SessionManager, Settings } from "@oh-my-pi/pi-coding-agent";
import { OAuthRecoveryRegistry } from "./oauth-auth-recovery";
import { MAIN_PRESETS } from "./hanse-resource-client";

// Real sessions on the real core; only the two providers' HTTP endpoints are replaced.
const CODEX = "openai-codex";
const CLAUDE = "anthropic";
const ASTRA = "gpt-6.3-astra";
const OPUS = "claude-opus-5-6";
const TURNED_OFF_UNTIL_MS = 4102444800000;
const http: { fetch: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch> } = globalThis;

let root: string;
let auth: AuthStorage;
let registry: OAuthRecoveryRegistry;
let transport: { mockRestore(): void };
let ids: Record<string, number[]>;
/** Accounts whose requests are refused with a usage limit, e.g. `openai-codex-1`. */
let spent: Set<string>;
/** The account of each model request, in order. */
let requests: string[];
const sessions: Array<{ dispose(): Promise<void> }> = [];

const jwt = (name: string) => {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "none" })}.${part({ name, "https://api.openai.com/auth": { chatgpt_account_id: name } })}.${name}`;
};
const sse = (events: Array<Record<string, unknown>>) => new Response(
  events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
  { headers: { "content-type": "text/event-stream" } },
);
const claudeReply = () => sse([
  { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: OPUS, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
]);
const codexReply = () => {
  const item = { type: "message", id: "i", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] };
  return sse([
    { type: "response.created", response: { id: "r" } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
    { type: "response.content_part.added", output_index: 0, content_index: 0, item_id: "i", part: { type: "output_text", text: "" } },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "i", delta: "ok" },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "r", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ]);
};

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "limit-fallback-"));
  mkdirSync(join(root, "project"));
  spent = new Set();
  requests = [];
  transport = spyOn(http, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const account = headers.get("authorization")?.split(".").at(-1);
    if (!account || !/\/(?:messages|responses)(?:\?|$)/.test(url)) throw new Error(`unexpected request: ${url}`);
    requests.push(account);
    const claude = account.startsWith(CLAUDE);
    if (!spent.has(account)) return claude ? claudeReply() : codexReply();
    return claude
      ? Response.json({ type: "error", error: { type: "rate_limit_error", message: "You have hit your usage limit. Try again in ~200 min." } }, { status: 429, headers: { "retry-after": "12000" } })
      : Response.json({ error: { type: "usage_limit_reached", message: "The usage limit has been reached", plan_type: "pro", resets_at: Math.floor(Date.now() / 1000) + 12_000 } }, { status: 429, headers: { "retry-after": "12000" } });
  });
  auth = await AuthStorage.create(join(root, "agent.db"), {
    usageProviderResolver: (provider) => ({
      id: provider,
      fetchUsage: async () => ({ provider, fetchedAt: Date.now(), limits: [], metadata: { planType: "pro" } }),
    }),
  });
  ids = {};
  for (const provider of [CODEX, CLAUDE]) {
    for (const n of [1, 2]) {
      const name = `${provider}-${n}`;
      await auth.credentials.upsert(provider, {
        type: "oauth", access: provider === CLAUDE ? `sk-ant-oat01-.${name}` : jwt(name), refresh: `refresh-${name}`, expires: Date.now() + 86_400_000,
        accountId: name, email: `${name}@example.invalid`,
      });
    }
    ids[provider] = auth.credentials.list(provider).map((entry) => entry.id).sort((a, b) => a - b);
  }
  registry = new OAuthRecoveryRegistry(auth, join(root, "models.yml"));
});

afterEach(async () => {
  for (const session of sessions.splice(0)) await session.dispose();
  auth.close();
  transport.mockRestore();
  rmSync(root, { recursive: true, force: true });
});

async function start(provider: string, modelId: string, seat?: 0 | 1) {
  const cwd = join(root, "project");
  const { session } = await createAgentSession({
    cwd, agentDir: root, authStorage: auth, modelRegistry: registry, model: registry.find(provider, modelId)!,
    settings: Settings.isolated({
      "memory.backend": "off", "skills.enabled": false, "dev.autoqa": false, "providers.openaiWebsockets": "off",
      "retry.baseDelayMs": 1, "retry.fallbackOn": "usage-limit", "retry.fallbackRevertPolicy": "never",
      "retry.fallbackChains": {
        [`${CODEX}/${ASTRA}`]: [`${CLAUDE}/${OPUS}`], [`${CLAUDE}/${OPUS}`]: [`${CODEX}/${ASTRA}`],
      },
    }),
    sessionManager: SessionManager.inMemory(cwd), toolNames: ["read"],
    enableMCP: false, enableLsp: false, enableIrc: false, disableExtensionDiscovery: true, preloadedCustomToolPaths: [],
    rules: [], skills: [], contextFiles: [], promptTemplates: [], slashCommands: [],
    skipPythonPreflight: true, cacheWarming: "off",
  });
  sessions.push(session);
  // The core sends model requests through its own fetch, so replace it on the session as well.
  const stream = session.agent.streamFn;
  session.agent.streamFn = (...[target, context, options]: Parameters<typeof stream>) =>
    stream(target, context, { ...options, fetch: http.fetch });
  if (seat !== undefined) {
    const { alias } = MAIN_PRESETS.find((entry) => entry.provider === provider && entry.oauthPosition === seat)!;
    expect(auth.sessions.pin(provider, session.sessionId, ids[provider]![seat]!, { exactLabel: alias })).toBe(true);
  }
  const ask = async () => {
    await session.prompt("hi");
    const last = session.agent.state.messages.at(-1) as { role: string; stopReason?: string; errorMessage?: string };
    return { model: `${session.model?.provider}/${session.model?.id}`, stop: last.stopReason, error: last.errorMessage };
  };
  return { session, ask };
}

const pairs = [
  { from: CODEX, model: ASTRA, to: `${CLAUDE}/${OPUS}` },
  { from: CLAUDE, model: OPUS, to: `${CODEX}/${ASTRA}` },
];

for (const { from, model, to } of pairs) {
  for (const pinned of [true, false]) {
    const kind = pinned ? "a selected account" : "automatic selection";
    test(`${model}, ${kind}: one spent account continues on the other with the same model`, async () => {
      const { ask } = await start(from, model, pinned ? 0 : undefined);
      spent.add(`${from}-1`);
      expect(await ask()).toEqual({ model: `${from}/${model}`, stop: "stop", error: undefined });
      expect(requests.at(-1)).toBe(`${from}-2`);
    });

    test(`${model}, ${kind}: both accounts spent continues on ${to}`, async () => {
      const { ask } = await start(from, model, pinned ? 0 : undefined);
      spent.add(`${from}-1`).add(`${from}-2`);
      expect(await ask()).toEqual({ model: to, stop: "stop", error: undefined });
      expect([...new Set(requests.slice(0, -1))].sort()).toEqual([`${from}-1`, `${from}-2`]);
    });
  }

  test(`${model}: accounts another conversation already used up are skipped before the prompt`, async () => {
    const first = await start(from, model, 0);
    const second = await start(from, model, 0);
    const third = await start(from, model, 1);
    spent.add(`${from}-1`);
    await first.ask();
    requests.length = 0;
    expect(await second.ask()).toEqual({ model: `${from}/${model}`, stop: "stop", error: undefined });
    expect(requests).toEqual([`${from}-2`]);

    spent.add(`${from}-2`);
    await second.ask();
    requests.length = 0;
    expect(await third.ask()).toEqual({ model: to, stop: "stop", error: undefined });
    expect(requests.every((account) => !account.startsWith(from))).toBe(true);
  });
}

test("selecting the spent account again while its limit is being recorded keeps that selection", async () => {
  const { session } = await start(CODEX, ASTRA, 0);
  const [first, second] = MAIN_PRESETS.filter((entry) => entry.provider === CODEX);
  const [a, b] = ids[CODEX]!;
  const reported = auth.limits.markReached(CODEX, session.sessionId, { credentialId: a, retryAfterMs: 600_000, modelId: ASTRA });
  auth.sessions.pin(CODEX, session.sessionId, b!, { exactLabel: second!.alias });
  auth.sessions.pin(CODEX, session.sessionId, a!, { exactLabel: first!.alias });
  expect((await reported).switched).toBe(false);
  expect(auth.sessions.exactLabel(CODEX, session.sessionId)).toBe(first!.alias);
});

test("a refusal of another model does not stop the move", async () => {
  const { ask } = await start(CODEX, ASTRA, 0);
  auth.blocks.upsert({
    credentialId: ids[CODEX]![0]!, providerKey: `${CODEX}:oauth`, blockScope: "model-policy:gpt-6.2-sol", blockedUntilMs: Date.now() + 600_000,
  });
  spent.add(`${CODEX}-1`);
  expect(await ask()).toEqual({ model: `${CODEX}/${ASTRA}`, stop: "stop", error: undefined });
  expect(requests.at(-1)).toBe(`${CODEX}-2`);
});

test("a mid-turn lookup with every account spent reads as a usage limit", async () => {
  const { session } = await start(CODEX, ASTRA, 0);
  for (const credentialId of ids[CODEX]!) {
    await auth.limits.markReached(CODEX, undefined, { credentialId, retryAfterMs: 600_000, modelId: ASTRA });
  }
  await expect(registry.getApiKeyForProvider(CODEX, session.sessionId, { modelId: ASTRA }))
    .rejects.toThrow(/usage limit\. Try again in ~10 min/);
  expect(auth.sessions.exactLabel(CODEX, session.sessionId)).toBeUndefined();
});

test("a spent Claude selection never reaches a stored API key", async () => {
  await auth.credentials.upsert(CLAUDE, { type: "api_key", key: "fake-paid-key" });
  const { session } = await start(CLAUDE, OPUS, 0);
  for (const credentialId of ids[CLAUDE]!) {
    await auth.limits.markReached(CLAUDE, undefined, { credentialId, retryAfterMs: 600_000, modelId: OPUS });
  }
  expect(await registry.getApiKey(registry.find(CLAUDE, OPUS)!, session.sessionId)).toBeUndefined();
});

test.each([
  ["turned off by the user", "", TURNED_OFF_UNTIL_MS],
  ["paused after a sign-in failure", "auth", Date.now() + 600_000],
])("an account %s keeps its session and reports the error", async (_, blockScope, blockedUntilMs) => {
  const { session } = await start(CODEX, ASTRA, 0);
  auth.blocks.upsert({ credentialId: ids[CODEX]![0]!, providerKey: `${CODEX}:oauth`, blockScope, blockedUntilMs });
  await expect(registry.getApiKeyForProvider(CODEX, session.sessionId, { modelId: ASTRA })).rejects.toThrow("[CharacterSummonRuntime]");
  expect(auth.sessions.exactLabel(CODEX, session.sessionId)).toBeDefined();
});
