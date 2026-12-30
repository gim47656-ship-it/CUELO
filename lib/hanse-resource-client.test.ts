import assert from "node:assert/strict";
import test from "node:test";
import {
  ACCOUNT_STATE_POLL_INTERVAL_MS,
  CREDENTIAL_ACTION_TIMEOUT_MS,
  MAIN_PRESETS,
  USAGE_POLL_INTERVAL_MS,
  accountIdentities,
  acquireCredentialAction,
  createSessionAccountPoller,
  createUsagePoller,
  loadModelStats,
  loadUsage,
  mainPresetSelection,
  singleAccountLabel,
  redeemCredentialReset,
  setCredentialEnabled,
  type CredentialActionResult,
  type CredentialResetResult,
  type ModelStatsSnapshot,
  type SessionAccountState,
  type UsageSnapshot,
} from "./hanse-resource-client";

/** Unwraps a value the original test dereferenced directly: a missing value fails the test instead of passing silently. */
function must<T>(value: T | null | undefined, what = "value"): T {
  if (value === null || value === undefined) throw new Error(`expected ${what} to be present`);
  return value;
}


function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function settle() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

/** The loaders take the global fetch type, which carries members these stubs never use. */
const fakeFetch = (stub: unknown) => stub as typeof fetch;

/** The request body as the stub received it; the clients always send a JSON string. */
function jsonBody(init: RequestInit | undefined): unknown {
  const body = must(init).body;
  if (typeof body !== "string") assert.fail("request body must be a JSON string");
  return JSON.parse(body);
}

/** A served account-state payload; the literal is checked against the module type. */
/** A server error body as the sidecar sends it. */
interface ErrorBody {
  error: string;
  code?: string;
  outcomeUnknown?: boolean;
}

const accountState = (state: SessionAccountState) => jsonResponse(state);

function presetFor(alias: string) {
  const entry = MAIN_PRESETS.find((preset) => preset.alias === alias);
  assert.ok(entry, `${alias} preset`);
  return entry;
}

test("Main 프리셋 후보는 계정 자리를 보존한다", () => {
  assert.deepEqual(
    MAIN_PRESETS.map((entry) => entry.alias),
    ["Codex 1", "Codex 2", "Claude 1", "Claude 2", "DeepSeek", "Hive"],
  );
  // 계정이 여럿인 provider는 자리 번호까지 남아야 화면이 계정을 구분할 수 있다.
  assert.deepEqual(
    MAIN_PRESETS.filter((entry) => entry.provider === "anthropic").map((entry) => entry.oauthPosition),
    [0, 1],
  );
});

test("프리셋 선택 값은 자리의 모델·계정을 그대로 옮긴다", () => {
  assert.deepEqual(mainPresetSelection(presetFor("Codex 1")), {
    alias: "Codex 1", provider: "openai-codex", modelId: "gpt-6.3-astra", oauthPosition: 0,
  });
  assert.deepEqual(mainPresetSelection(presetFor("Codex 2")), {
    alias: "Codex 2", provider: "openai-codex", modelId: "gpt-6.3-astra", oauthPosition: 1,
  });
  assert.deepEqual(mainPresetSelection(presetFor("Claude 2")), {
    alias: "Claude 2", provider: "anthropic", modelId: "claude-opus-5-6", oauthPosition: 1,
  });
});

test("only services with a single account are named without a usage report", () => {
  assert.deepEqual(singleAccountLabel("hive"), { provider: "hive", alias: "Hive" });
  assert.deepEqual(singleAccountLabel("deepseek"), { provider: "deepseek", alias: "DeepSeek" });
  for (const provider of ["anthropic", "openai-codex", "opencode-go", "localproxy", "web6"]) {
    assert.equal(singleAccountLabel(provider), null, provider);
  }
  assert.equal(accountIdentities([{ provider: "hive", credentialId: 5 }])[0].alias, "Hive");

  const codex = accountIdentities([
    { provider: "openai-codex", credentialId: 21 },
    { provider: "openai-codex", credentialId: 22 },
  ]);
  assert.deepEqual(codex.map((account) => account.alias), ["Codex 1", "Codex 2"]);
  const reversed = accountIdentities([
    { provider: "openai-codex", credentialId: 22, oauthPosition: 1 },
    { provider: "openai-codex", credentialId: 21, oauthPosition: 0, accountRole: "auth-error" },
  ]);
  assert.deepEqual(reversed.map(({ provider, alias }) => [provider, alias]), [["openai-codex", "Codex 2"], ["openai-codex", "Codex 1"]]);
});

test("Anthropic accounts take their names in account order, not by local credential id", () => {
  const accounts = (firstId: number, secondId: number) => accountIdentities([
    { provider: "anthropic", credentialId: firstId, metadata: { email: "first@example.com" } },
    { provider: "anthropic", credentialId: secondId, metadata: { email: "second@example.com" } },
  ]);

  // 같은 두 계정이면 credential id 가 PC 마다 달라도 같은 이름이 나온다 — 순서만 본다.
  for (const [firstId, secondId] of [[11, 12], [9, 11], [101, 7]]) {
    const identities = accounts(firstId, secondId);
    assert.deepEqual(identities.map((account) => account.alias), ["Claude 1", "Claude 2"]);
  }

  // 다른 provider 가 목록에 섞여도 그 provider 의 계정은 순서를 밀지 않는다.
  const mixed = accountIdentities([
    { provider: "openai-codex", credentialId: 8 },
    { provider: "anthropic", credentialId: 9 },
    { provider: "anthropic", credentialId: 11 },
    { provider: "hive", credentialId: 12 },
  ]);
  assert.deepEqual(mixed.map((account) => account.alias), ["Codex 1", "Claude 1", "Claude 2", "Hive"]);

  // 프리셋보다 계정이 많아도 자리 번호가 그대로 이름이 된다.
  const overflow = accountIdentities([
    { provider: "anthropic", credentialId: 1 },
    { provider: "anthropic", credentialId: 2 },
    { provider: "anthropic", credentialId: 3 },
    { provider: "anthropic", credentialId: 4 },
  ]);
  assert.deepEqual(overflow.map((account) => account.alias), ["Claude 1", "Claude 2", "Claude 3", "Claude 4"]);
  assert.ok(overflow.slice(2).every(({ alias }) => !MAIN_PRESETS.some((entry) => entry.alias === alias)));
});

test("Anthropic names follow the core account seat, so an auth-failed account or display reorder never moves the second account", () => {
  // 2026-10-04 모양: 자리 0(cld1)이 인증 실패로 빠지고 자리 1(cld2)만 활성. 예전에는 목록 첫째라 첫 계정이 됐다.
  const expired = accountIdentities([
    { provider: "anthropic", credentialId: 11, oauthPosition: 1, metadata: { email: "cld2@example.com" } },
  ]);
  assert.deepEqual(expired.map((account) => account.alias), ["Claude 2"]);

  // 인증 실패 행이 함께 오고, 사용자가 표시 순서를 바꿔 둘째 계정을 먼저 둬도 이름은 자리를 따른다.
  const reordered = accountIdentities([
    { provider: "anthropic", credentialId: 11, oauthPosition: 1, metadata: { email: "cld2@example.com" } },
    { provider: "anthropic", credentialId: 9, oauthPosition: 0, accountRole: "auth-error", limits: [],
      authError: { code: "refresh_expired", message: "로그인이 만료되었습니다. 다시 로그인하세요.", reloginRequired: true } },
  ]);
  assert.deepEqual(reordered.map((account) => account.alias), ["Claude 2", "Claude 1"]);

  // 자리를 모르는 보고서는 비어 있는 다음 자리를 받는다 — 자리 있는 계정의 이름을 빼앗지 않는다.
  const mixed = accountIdentities([
    { provider: "anthropic", metadata: { email: "usage-only@example.com" } },
    { provider: "anthropic", credentialId: 11, oauthPosition: 0 },
  ]);
  assert.deepEqual(mixed.map((account) => account.alias), ["Claude 2", "Claude 1"]);
});

test("usage polling starts immediately, pauses for credential work and reserves refresh=1 for manual refresh", async () => {
  const urls: string[] = [];
  let scheduled = null as (() => void) | null;
  let scheduledDelay = null as number | null;
  let cleared = false;
  const results: { status: string }[] = [];
  const poller = createUsagePoller({
    fetchImpl: async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return jsonResponse({ generatedAt: urls.length, reports: [] } satisfies UsageSnapshot);
    },
    onResult: (result) => results.push(result),
    setIntervalImpl(callback: () => void, delay: number) {
      scheduled = callback;
      scheduledDelay = delay;
      return 41;
    },
    clearIntervalImpl(handle: unknown) {
      assert.equal(handle, 41);
      cleared = true;
    },
  });

  poller.start();
  await settle();
  assert.equal(scheduledDelay, USAGE_POLL_INTERVAL_MS);
  assert.deepEqual(urls, ["/api/sidecars/resource/usage"]);
  assert.equal(must(results.at(-1)).status, "fresh");

  await poller.refresh();
  assert.equal(urls.at(-1), "/api/sidecars/resource/usage?refresh=1");

  must(scheduled)();
  await settle();
  assert.equal(urls.at(-1), "/api/sidecars/resource/usage");
  assert.equal(urls.length, 3);

  poller.setPaused(true);
  must(scheduled)();
  await settle();
  assert.equal(urls.length, 3, "credential work pauses automatic polling");

  poller.setPaused(false);
  must(scheduled)();
  await settle();
  assert.equal(urls.length, 4);
  poller.stop();
  assert.equal(cleared, true);
});

test("a slow usage read survives timer ticks, but manual refresh replaces it and stop cancels the next read", async () => {
  const pending = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>(), Promise.withResolvers<Response>()];
  const signals: AbortSignal[] = [];
  const received: number[] = [];
  let tick = null as (() => void) | null;
  const poller = createUsagePoller({
    fetchImpl: (_url, init) => {
      signals.push(must(init?.signal));
      return must(pending[signals.length - 1]).promise;
    },
    onResult: result => received.push(must(result.data?.generatedAt)),
    setIntervalImpl(callback) { tick = callback; return 1; },
    clearIntervalImpl() {},
  });
  poller.start();
  must(tick)();
  assert.equal(signals.length, 1);
  const manual = poller.refresh();
  assert.equal(signals[0].aborted, true);
  pending[0].resolve(jsonResponse({ generatedAt: 1, reports: [] }));
  await settle();
  must(tick)();
  assert.equal(signals.length, 2);
  assert.equal(signals[1].aborted, false);
  pending[1].resolve(jsonResponse({ generatedAt: 2, reports: [] }));
  assert.equal((await manual).status, "fresh");
  must(tick)();
  assert.equal(signals.length, 3);
  poller.stop();
  assert.equal(signals[2].aborted, true);
  pending[2].resolve(jsonResponse({ generatedAt: 3, reports: [] }));
  await settle();
  assert.deepEqual(received, [2]);
});

test("model aggregation performs only requested loads and manual refresh uses refresh=1", async () => {
  const urls: string[] = [];
  const body: ModelStatsSnapshot = {
    generatedAt: 1,
    range: {},
    overall: { requests: 0, failedRequests: 0, cost: 0, tokens: 0 },
    models: [],
    agents: [],
    daily: [],
  };
  const fetchImpl = async (url: RequestInfo | URL) => {
    urls.push(String(url));
    return jsonResponse(body);
  };

  assert.equal((await loadModelStats({ fetchImpl })).status, "fresh");
  await settle();
  assert.deepEqual(urls, ["/api/sidecars/resource/models"], "models do not create an automatic poll");

  assert.equal((await loadModelStats({ fetchImpl, refresh: true })).status, "fresh");
  assert.deepEqual(urls, [
    "/api/sidecars/resource/models",
    "/api/sidecars/resource/models?refresh=1",
  ]);
});

test("model stats preserve the last successful count and distinguish a failed refresh from zero requests", async () => {
  const last = {
    generatedAt: 123, range: {}, overall: { requests: 3, failedRequests: 0, cost: 0.39, tokens: 10_050 },
    models: [], agents: [], daily: [],
  };
  const cached = await loadModelStats({ fetchImpl: async () => jsonResponse({ ...last, stale: true }) });
  assert.equal(cached.status, "stale");
  assert.equal(cached.data.generatedAt, 123);
  assert.equal(cached.data.overall.requests, 3);

  for (const invalid of [{ overall: null }, { models: [null] }, { agents: [null] }, { daily: [{ timestamp: 1 }] }]) {
    const fetchImpl = async () => jsonResponse({ ...last, ...invalid });
    const first = await loadModelStats({ fetchImpl });
    assert.equal(first.status, "error");
    assert.equal(first.error.kind, "invalid-response");
    const retry = await loadModelStats({ fetchImpl, previous: last, refresh: true });
    assert.equal(retry.status, "stale");
    assert.equal(retry.data, last);
  }
});

test("failed refresh returns tagged stale data while a first-load failure is a hard error", async () => {
  const previous: UsageSnapshot = { generatedAt: 10, reports: [] };
  const fetchImpl = async () => { throw new TypeError("sidecar unavailable"); };

  const stale = await loadUsage({ fetchImpl, previous, refresh: true });
  assert.equal(stale.status, "stale");
  assert.equal(stale.data, previous);
  assert.equal(stale.error.kind, "network");

  const hardFailure = await loadUsage({ fetchImpl });
  assert.equal(hardFailure.status, "error");
  assert.equal(hardFailure.data, null);
  assert.equal(hardFailure.error.kind, "network");
});

test("a server fallback stays readable but a successful HTTP response does not make the numbers current", async () => {
  const data: UsageSnapshot = { stale: true, reports: [{ provider: "anthropic", limits: [{ id: "7d", amount: { usedFraction: 0.8 } }] }] };
  const result = await loadUsage({ fetchImpl: async () => jsonResponse(data) });
  assert.equal(result.status, "stale");
  assert.deepEqual(result.data, data);
});

test("credential actions use the exact enable and disable POST contracts", async () => {
  const calls: { url: string; method?: string; signal?: AbortSignal | null }[] = [];
  const fetchImpl = async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    calls.push({ url: path, method: must(init).method, signal: must(init).signal });
    const disabled = path.endsWith("/disable");
    return jsonResponse({ ok: true, credentialId: 27, disabled } satisfies CredentialActionResult);
  };

  const disabled = await setCredentialEnabled(27, false, { fetchImpl });
  const enabled = await setCredentialEnabled(27, true, { fetchImpl });

  assert.deepEqual(disabled, { ok: true, credentialId: 27, disabled: true });
  assert.deepEqual(enabled, { ok: true, credentialId: 27, disabled: false });
  assert.deepEqual(calls.map(({ url, method }) => ({ url, method })), [
    { url: "/api/sidecars/resource/credential/27/disable", method: "POST" },
    { url: "/api/sidecars/resource/credential/27/enable", method: "POST" },
  ]);
  assert.ok(calls.every((call) => call.signal instanceof AbortSignal));
});

test("credential actions enforce a finite timeout and report it distinctly", async () => {
  const fetchImpl = (_url: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    const signal = must(init?.signal);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

  await assert.rejects(
    setCredentialEnabled(9, false, { fetchImpl, timeoutMs: 5 }),
    (error: unknown) => (error as { name?: string }).name === "ResourceClientError" && (error as { kind?: string }).kind === "timeout",
  );
  assert.equal(CREDENTIAL_ACTION_TIMEOUT_MS, 20_000);
});

test("a caller abort is forwarded without being misreported as a network failure", async () => {
  const fetchImpl = (_url: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    const signal = must(init?.signal);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const controller = new AbortController();
  const pending = loadUsage({ fetchImpl, signal: controller.signal });
  controller.abort();
  const result = await pending;
  assert.equal(result.status, "error");
  assert.equal(result.error.kind, "aborted");
});

test("live account polling clears on session change and suppresses the stale response", async () => {
  const pending = new Map<string, (response: Response) => void>();
  const resolvePending = (url: string, response: Response) => {
    const resolve = pending.get(url);
    assert.ok(resolve, `no pending request for ${url}`);
    resolve(response);
  };
  const cleared: (string | null)[] = [];
  const results: (string | null)[] = [];
  let scheduledDelay = null as number | null;
  let tick = null as (() => void) | null;
  const signals: AbortSignal[] = [];
  const poller = createSessionAccountPoller({
    fetchImpl: (url, init) => new Promise<Response>((resolve) => {
      signals.push(must(init?.signal));
      pending.set(String(url), resolve);
    }),
    onClear: (sessionId: string | null) => cleared.push(sessionId),
    onResult: (result) => results.push(result.data?.sessionId ?? null),
    setIntervalImpl(callback, delay) {
      tick = callback;
      scheduledDelay = delay;
      return 71;
    },
    clearIntervalImpl() {},
  });

  poller.setSessionId("old/session");
  poller.setSessionId("new-session");
  must(tick)();
  assert.equal(signals.length, 2, "a slow current account read is not restarted on each tick");
  assert.equal(signals[0].aborted, true);
  assert.equal(signals[1].aborted, false);
  assert.deepEqual(cleared, ["old/session", "new-session"]);
  assert.equal(scheduledDelay, ACCOUNT_STATE_POLL_INTERVAL_MS);

  resolvePending("/api/agent/new-session/account", accountState({
    sessionId: "new-session",
    observedAt: 2,
    state: "resolved",
    credentialId: 22,
    source: "session-pin",
    resetRecommendations: [],
  }));
  await settle();
  assert.deepEqual(results, ["new-session"]);

  resolvePending("/api/agent/old%2Fsession/account", accountState({
    sessionId: "old/session",
    observedAt: 1,
    state: "resolved",
    credentialId: 11,
    source: "session-pin",
    resetRecommendations: [],
  }));
  await settle();
  assert.deepEqual(results, ["new-session"], "late responses from the prior session are discarded");
  poller.stop();
});

test("reset redeem sends exact confirmation data and preserves business outcomes", async () => {
  const calls: { url: string; method?: string; contentType: string | null; body: unknown }[] = [];
  const fetchImpl = async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: must(init).method,
      contentType: new Headers(must(init).headers).get("Content-Type"),
      body: jsonBody(init),
    });
    return jsonResponse({
      ok: false,
      credentialId: 27,
      creditId: "credit-1",
      code: "already_redeemed",
    } satisfies CredentialResetResult);
  };
  const result = await redeemCredentialReset(27, "credit-1", { fetchImpl });
  assert.deepEqual(result, {
    ok: false,
    credentialId: 27,
    creditId: "credit-1",
    code: "already_redeemed",
  });
  assert.deepEqual(calls, [{
    url: "/api/sidecars/resource/credential/27/reset",
    method: "POST",
    contentType: "application/json",
    body: { confirm: true, creditId: "credit-1" },
  }]);
});

test("reset client preserves observed grant mismatch and server refusal reason", async () => {
  for (const extra of [
    { ok: true, code: "reset", consumedCreditIds: ["full-reset-2611"] },
    { ok: false, code: "http_400", reason: "grant_not_allowed" },
  ]) {
    const response: CredentialResetResult = { credentialId: 27, creditId: "launch-2610-fable-week", ...extra };
    const result = await redeemCredentialReset(27, response.creditId, { fetchImpl: async () => jsonResponse(response) });
    assert.deepEqual(result, response);
  }
});

test("credential action lock makes a double reset submission issue one client request", async () => {
  const lock = new Set<number>();
  let calls = 0;
  const request: { resolve?: (response: Response) => void } = {};
  const fetchImpl = () => {
    calls += 1;
    return new Promise<Response>((resolve) => {
      request.resolve = resolve;
    });
  };
  const submit = async () => {
    const release = acquireCredentialAction(lock, 27);
    if (!release) return;
    try {
      return await redeemCredentialReset(27, "credit-1", { fetchImpl });
    } finally {
      release();
    }
  };

  const first = submit();
  const second = submit();
  await settle();
  assert.equal(calls, 1);
  assert.equal(await second, undefined);
  must(request.resolve)(jsonResponse({ ok: true, credentialId: 27, creditId: "credit-1", code: "reset" } satisfies CredentialResetResult));
  assert.equal(must(await first).code, "reset");
  assert.equal(lock.size, 0);
});

test("reset infrastructure errors retain code and uncertain-outcome state", async () => {
  await assert.rejects(
    redeemCredentialReset(27, "credit-1", {
      fetchImpl: async () => jsonResponse({
        error: "consume response was lost",
        code: "transport_failed",
        outcomeUnknown: true,
      } satisfies ErrorBody, 502),
    }),
    (error: unknown) => (error as { name?: string }).name === "ResourceClientError"
      && (error as { code?: string }).code === "transport_failed"
      && (error as { outcomeUnknown?: boolean }).outcomeUnknown === true,
  );
});
