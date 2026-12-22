import assert from "node:assert/strict";
import test from "node:test";
import { cueSetForId } from "./completion-audio";
import { inlineStickerFor } from "./inline-sticker";
import {
  ACCOUNT_STATE_POLL_INTERVAL_MS,
  CREDENTIAL_ACTION_TIMEOUT_MS,
  MAIN_PRESETS,
  USAGE_POLL_INTERVAL_MS,
  accountIdentities,
  acquireCredentialAction,
  applyOfficeCharacters,
  avatarSrcForSeed,
  characterRoster,
  CHARACTER_ROSTER,
  displayAlias,
  ensureOfficeCharactersLoaded,
  getOfficeCharacters,
  loadOfficeCharacters,
  officeCueManifest,
  officeSeatForAlias,
  aliasForSeed,
  createSessionAccountPoller,
  createUsagePoller,
  loadModelStats,
  loadUsage,
  mainPresetSelection,
  providerAccountFace,
  providerModelFace,
  redeemCredentialReset,
  setCredentialEnabled,
  type CredentialActionResult,
  type CredentialResetResult,
  type ModelStatsSnapshot,
  type OfficeCharactersState,
  type OfficeSeat,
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
// @ts-expect-error The original suite pins the legacy status "done", which is not an InlineUtteranceStatus; the sticker lookup treats it as a finished turn.
const DONE: Parameters<typeof inlineStickerFor>[1] = "done";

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

test("Main 프리셋 후보는 호출 가능한 캐릭터 전부이고 계정 자리를 보존한다", () => {
  assert.deepEqual(
    MAIN_PRESETS.map((entry) => entry.alias),
    ["YUKI(유키)", "ISANA(이사나)", "RIN(린)", "MIO(미오)", "MITSU(미츠)", "NAGI(나기)"],
  );
  // 계정이 여럿인 provider는 자리 번호까지 남아야 화면이 계정을 구분할 수 있다.
  assert.deepEqual(
    MAIN_PRESETS.filter((entry) => entry.provider === "anthropic").map((entry) => entry.oauthPosition),
    [0, 1],
  );
  assert.deepEqual(MAIN_PRESETS.map((entry) => entry.switchExample), ["유키로 교체해", "이사나로 교체해", "린으로 교체해", "미오로 교체해", "미츠로 교체해", "나기로 교체해"]);
  for (const entry of MAIN_PRESETS) {
    assert.equal(aliasForSeed(entry.seed), entry.alias);
    assert.equal(avatarSrcForSeed(entry.seed), `/avatars/${entry.alias.split("(")[0].toLowerCase()}.webp`);
  }
});

test("프리셋 선택 값은 자리의 모델·계정을 그대로 옮긴다", () => {
  const yuki = presetFor("YUKI(유키)");
  const mio = presetFor("MIO(미오)");
  assert.deepEqual(mainPresetSelection(yuki), {
    alias: "YUKI(유키)", provider: "openai-codex", modelId: "gpt-6.3-astra", oauthPosition: 0,
  });
  assert.deepEqual(mainPresetSelection(presetFor("NAGI(나기)")), {
    alias: "NAGI(나기)", provider: "openai-codex", modelId: "gpt-6.3-astra", oauthPosition: 1,
  });
  assert.deepEqual(mainPresetSelection(mio), {
    alias: "MIO(미오)", provider: "anthropic", modelId: "claude-opus-5-6", oauthPosition: 1,
  });
});

test("account faces stay in their intended provider lanes", () => {
  const expectedReserved = [
    ["hive", "ISANA(이사나)", "/avatars/isana.webp"],
  ];
  for (const [provider, alias, avatar] of expectedReserved) {
    const face = providerAccountFace(provider);
    assert.equal(face?.alias, alias);
    assert.equal(face && avatarSrcForSeed(face.seed), avatar);
  }
  assert.equal(providerAccountFace("anthropic"), null);
  assert.equal(providerAccountFace("openai-codex"), null);
  assert.equal(providerAccountFace("opencode-go"), null);
  assert.equal(providerModelFace("localproxy", "other-model"), null);
  assert.equal(providerAccountFace("localproxy"), null);

  // hive 는 계정 하나가 두 캐릭터를 돌린다 — 모델이 자기 얼굴을 가진 GLM 만 MITSU, 그 밖의 모델과 사용량 보고서는 ISANA.
  const glm = providerModelFace("hive", "zai-org/glm-5.3-flash");
  assert.equal(glm?.alias, "MITSU(미츠)");
  assert.equal(glm && avatarSrcForSeed(glm.seed), "/avatars/mitsu.webp");
  assert.equal(providerModelFace("hive", "deepseek-ai/deepseek-v4.1-flash-1017"), null);
  assert.equal(providerModelFace("hive", undefined), null);
  assert.equal(accountIdentities([{ provider: "hive", credentialId: 5 }])[0].alias, "ISANA(이사나)");
  // 제거된 WEB6 상담 provider(SHION)는 얼굴이 없다.
  assert.equal(providerAccountFace("web6"), null);

  const codex = accountIdentities([
    { provider: "openai-codex", credentialId: 21 },
    { provider: "openai-codex", credentialId: 22 },
  ]);
  assert.deepEqual(codex.map((account) => account.alias), ["YUKI(유키)", "NAGI(나기)"]);
  const reversed = accountIdentities([
    { provider: "openai-codex", credentialId: 22, oauthPosition: 1 },
    { provider: "openai-codex", credentialId: 21, oauthPosition: 0, accountRole: "auth-error" },
  ]);
  assert.deepEqual(reversed.map(({ seed, alias }) => [seed, alias]), [[5, "NAGI(나기)"], [3, "YUKI(유키)"]]);
});

test("Anthropic accounts take their faces in account order, not by local credential id", () => {
  const accounts = (firstId: number, secondId: number) => accountIdentities([
    { provider: "anthropic", credentialId: firstId, metadata: { email: "first@example.com" } },
    { provider: "anthropic", credentialId: secondId, metadata: { email: "second@example.com" } },
  ]);

  // 같은 두 계정이면 credential id 가 PC 마다 달라도 같은 얼굴이 나온다 — 순서만 본다.
  for (const [firstId, secondId] of [[11, 12], [9, 11], [101, 7]]) {
    const identities = accounts(firstId, secondId);
    assert.deepEqual(identities.map((account) => account.alias), ["RIN(린)", "MIO(미오)"]);
    assert.deepEqual(
      identities.map((account) => avatarSrcForSeed(account.seed)),
      ["/avatars/rin.webp", "/avatars/mio.webp"],
    );
  }

  // 다른 provider 가 목록에 섞여도 그 provider 의 계정은 순서를 밀지 않는다.
  const mixed = accountIdentities([
    { provider: "openai-codex", credentialId: 8 },
    { provider: "anthropic", credentialId: 9 },
    { provider: "anthropic", credentialId: 11 },
    { provider: "hive", credentialId: 12 },
  ]);
  assert.deepEqual(mixed.map((account) => account.alias), ["YUKI(유키)", "RIN(린)", "MIO(미오)", "ISANA(이사나)"]);

  // 자산보다 계정이 많으면 이름만 번호로 갈라 둔다.
  const overflow = accountIdentities([
    { provider: "anthropic", credentialId: 1 },
    { provider: "anthropic", credentialId: 2 },
    { provider: "anthropic", credentialId: 3 },
    { provider: "anthropic", credentialId: 4 },
  ]);
  assert.deepEqual(overflow.map((account) => account.alias), ["RIN(린)", "MIO(미오)", "RIN(린)3", "MIO(미오)4"]);
  assert.ok(overflow.slice(2).every(({ alias }) => !MAIN_PRESETS.some((entry) => entry.alias === alias)));
});

test("Anthropic faces follow the core account seat, so an auth-failed account or display reorder never moves MIO", () => {
  // 2026-10-04 모양: 자리 0(cld1)이 인증 실패로 빠지고 자리 1(cld2)만 활성. 예전에는 목록 첫째라 RIN이 됐다.
  const expired = accountIdentities([
    { provider: "anthropic", credentialId: 11, oauthPosition: 1, metadata: { email: "cld2@example.com" } },
  ]);
  assert.deepEqual(expired.map((account) => account.alias), ["MIO(미오)"]);

  // 인증 실패 행이 함께 오고, 사용자가 표시 순서를 바꿔 MIO를 먼저 둬도 얼굴은 자리를 따른다.
  const reordered = accountIdentities([
    { provider: "anthropic", credentialId: 11, oauthPosition: 1, metadata: { email: "cld2@example.com" } },
    { provider: "anthropic", credentialId: 9, oauthPosition: 0, accountRole: "auth-error", limits: [],
      authError: { code: "refresh_expired", message: "로그인이 만료되었습니다. 다시 로그인하세요.", reloginRequired: true } },
  ]);
  assert.deepEqual(reordered.map((account) => account.alias), ["MIO(미오)", "RIN(린)"]);

  // 자리를 모르는 보고서는 비어 있는 다음 자리를 받는다 — 자리 있는 계정의 얼굴을 빼앗지 않는다.
  const mixed = accountIdentities([
    { provider: "anthropic", metadata: { email: "usage-only@example.com" } },
    { provider: "anthropic", credentialId: 11, oauthPosition: 0 },
  ]);
  assert.deepEqual(mixed.map((account) => account.alias), ["MIO(미오)", "RIN(린)"]);
});

test("usage polling starts immediately, repeats every 60 seconds, and reserves refresh=1 for manual refresh", async () => {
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
  const poller = createSessionAccountPoller({
    fetchImpl: (url: RequestInfo | URL) => new Promise<Response>((resolve) => pending.set(String(url), resolve)),
    onClear: (sessionId: string | null) => cleared.push(sessionId),
    onResult: (result) => results.push(result.data?.sessionId ?? null),
    setIntervalImpl(_callback: () => void, delay: number) {
      scheduledDelay = delay;
      return 71;
    },
    clearIntervalImpl() {},
  });

  poller.setSessionId("old/session");
  poller.setSessionId("new-session");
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

const OFFICE_SEAT: OfficeSeat = {
  seat: "YUKI(유키)",
  id: "kiri",
  alias: "KIRI(키리)",
  names: ["kiri", "키리"],
  faceUrl: "/api/office-characters/kiri/face.webp",
  voice: { temperament: "낙천적인 실무형 동료. 가끔 장난을 친다.", expression: "담백한 반말." },
  manifest: {
    characters: [{
      id: "kiri",
      clips: [{ file: "kiri/audio/01.wav", tag: "done", ko: "끝났어." }],
      stickers: [{ file: "kiri/stickers/done/01.webp", tag: "done" }, { file: "kiri/stickers/failed/01.webp", tag: "failed" }],
      captions: [],
    }],
  },
};

test("office mode replaces only the openai-codex seat, and default mode renders exactly as before", () => {
  const defaultRoster = characterRoster();
  const before = {
    codexFace: providerAccountFace("openai-codex"),
    faces: [0, 1, 2, 3, 4, 5, 6].map((seed) => [aliasForSeed(seed), avatarSrcForSeed(seed)]),
    identities: accountIdentities([{ provider: "openai-codex" }, { provider: "hive" }, { provider: "anthropic", oauthPosition: 0 }]).map((a) => a.alias),
  };
  assert.equal(defaultRoster, CHARACTER_ROSTER, "default roster is the same list object");
  try {
    applyOfficeCharacters({ mode: "office", rosterAvailable: true, seats: [OFFICE_SEAT] });

    // The openai-codex seat (slot 3) shows the roster character; every face, name and card elsewhere is untouched.
    assert.equal(aliasForSeed(3), "KIRI(키리)");
    assert.equal(avatarSrcForSeed(3), "/api/office-characters/kiri/face.webp");
    assert.equal(providerAccountFace("openai-codex"), null);
    assert.equal(accountIdentities([{ provider: "openai-codex", oauthPosition: 1 }])[0].alias, "NAGI(나기)");
    assert.deepEqual(accountIdentities([{ provider: "openai-codex" }, { provider: "hive" }, { provider: "anthropic", oauthPosition: 0 }]).map((a) => a.alias), ["KIRI(키리)", "ISANA(이사나)", "RIN(린)"]);
    for (const seed of [0, 1, 2, 4, 5, 6]) {
      assert.deepEqual([aliasForSeed(seed), avatarSrcForSeed(seed)], before.faces[seed], `seat ${seed} stays default`);
    }
    assert.equal(providerAccountFace("hive"), providerAccountFace("hive"));
    assert.equal(providerAccountFace("anthropic"), null);

    const roster = characterRoster();
    assert.deepEqual(roster.map((entry) => entry.alias), ["KIRI(키리)", ...CHARACTER_ROSTER.slice(1).map((entry) => entry.alias)]);
    const [codex] = roster;
    assert.equal(codex.provider, "openai-codex");
    assert.equal(codex.model, "gpt-6.3-astra");
    assert.equal(codex.summonExample, "키리 불러와");
    assert.equal(codex.switchExample, "키리로 교체해");
    assert.equal(codex.voice, "낙천적인 실무형 동료");
    assert.deepEqual(roster.slice(1), CHARACTER_ROSTER.slice(1));
    assert.equal(CHARACTER_ROSTER[0].alias, "YUKI(유키)", "the base roster is never mutated");

    assert.equal(displayAlias("YUKI(유키)"), "KIRI(키리)");
    assert.equal(displayAlias("RIN(린)"), "RIN(린)");
    assert.equal(officeSeatForAlias("YUKI(유키)"), OFFICE_SEAT);
    assert.equal(officeSeatForAlias("KIRI(키리)"), OFFICE_SEAT);
    assert.equal(officeSeatForAlias("RIN(린)"), null);

    // Completion cues resolve inside the private route; stickers follow the same seat.
    const cues = officeCueManifest(OFFICE_SEAT);
    assert.equal(officeCueManifest(OFFICE_SEAT), cues);
    const done = cueSetForId(cues, "kiri", "done");
    assert.ok(done);
    assert.deepEqual(done.voices, ["/api/office-characters/kiri/audio/01.wav"]);
    assert.deepEqual(done.stickers, ["/api/office-characters/kiri/stickers/done/01.webp"]);
    assert.equal(must(inlineStickerFor("KIRI(키리)", DONE, "k")).src, "/api/office-characters/kiri/stickers/done/01.webp");
    assert.equal(must(inlineStickerFor("YUKI(유키)", "failed", "k")).src, "/api/office-characters/kiri/stickers/failed/01.webp");
    assert.match(must(inlineStickerFor("RIN(린)", DONE, "k")).src, /^\/stickers\/rin\/done\/0[123]\.webp$/);
  } finally {
    applyOfficeCharacters({ mode: "default", rosterAvailable: false, seats: [] });
  }

  assert.equal(characterRoster(), CHARACTER_ROSTER);
  assert.deepEqual(providerAccountFace("openai-codex"), before.codexFace);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((seed) => [aliasForSeed(seed), avatarSrcForSeed(seed)]), before.faces);
  assert.equal(officeSeatForAlias("YUKI(유키)"), null);
  assert.match(must(inlineStickerFor("YUKI(유키)", DONE, "k")).src, /^\/stickers\/yuki\/done\/0[123]\.webp$/);
});

test("office aliases replace shared-provider account names without changing their identities", () => {
  const reports = [0, 1, 2, 3].map((oauthPosition) => ({
    provider: "anthropic",
    oauthPosition,
    metadata: { email: `account${oauthPosition}@example.test` },
  }));
  const before = accountIdentities(reports);
  const seats = [
    { seat: "RIN(린)", id: "north", alias: "NORTH(노스)" },
    { seat: "MIO(미오)", id: "south", alias: "SOUTH(사우스)" },
  ].map((entry) => ({
    ...OFFICE_SEAT,
    ...entry,
    names: [entry.id],
    faceUrl: `/api/office-characters/${entry.id}/face.webp`,
    manifest: { characters: [{ id: entry.id, clips: [], stickers: [], captions: [] }] },
  }));
  try {
    applyOfficeCharacters({ mode: "office", rosterAvailable: true, seats });
    const actual = accountIdentities(reports);
    assert.deepEqual(actual.map(({ alias }) => alias), ["NORTH(노스)", "SOUTH(사우스)", "NORTH(노스)3", "SOUTH(사우스)4"]);
    assert.deepEqual(
      actual.map(({ seed, masked, raw }) => ({ seed, masked, raw })),
      before.map(({ seed, masked, raw }) => ({ seed, masked, raw })),
    );
    assert.deepEqual(actual.map(({ seed }) => avatarSrcForSeed(seed)), [
      seats[0].faceUrl, seats[1].faceUrl, seats[0].faceUrl, seats[1].faceUrl,
    ]);
  } finally {
    applyOfficeCharacters({ mode: "default", rosterAvailable: false, seats: [] });
  }
  assert.deepEqual(accountIdentities(reports), before);
});

test("office seats are ignored unless the mode is office, and a failed load keeps the current state", async () => {
  try {
    applyOfficeCharacters({ mode: "default", rosterAvailable: true, seats: [OFFICE_SEAT] });
    assert.equal(aliasForSeed(3), "YUKI(유키)", "default mode never shows an office seat even if the server sent one");

    const respond = (body: OfficeCharactersState | ErrorBody | string, status = 200) => fakeFetch(async (url: RequestInfo | URL) => {
      assert.equal(url, "/api/character-mode");
      return jsonResponse(body, status);
    });
    await loadOfficeCharacters(respond({ mode: "office", rosterAvailable: true, seats: [OFFICE_SEAT] }));
    assert.equal(aliasForSeed(3), "KIRI(키리)");

    await loadOfficeCharacters(respond({ error: "boom" }, 500));
    await loadOfficeCharacters(fakeFetch(async () => { throw new Error("offline"); }));
    await loadOfficeCharacters(respond("not an object"));
    assert.equal(aliasForSeed(3), "KIRI(키리)", "a failed or malformed answer changes nothing");

    await loadOfficeCharacters(respond({ mode: "office", rosterAvailable: false, seats: [] }));
    assert.equal(aliasForSeed(3), "YUKI(유키)", "office mode with no roster is the default");
  } finally {
    applyOfficeCharacters({ mode: "default", rosterAvailable: false, seats: [] });
  }
});

test("a seat that claims a built-in alias is dropped on the client too, so no other seat is hijacked", () => {
  try {
    applyOfficeCharacters({ mode: "office", rosterAvailable: true, seats: [{ ...OFFICE_SEAT, alias: "RIN(린)" }] });
    assert.equal(aliasForSeed(3), "YUKI(유키)");
    assert.equal(officeSeatForAlias("RIN(린)"), null);
    assert.equal(officeSeatForAlias("YUKI(유키)"), null);
  } finally {
    applyOfficeCharacters({ mode: "default", rosterAvailable: false, seats: [] });
  }
});

test("open clients pick up a server-side mode change on focus, and a failed first load is not final", async () => {
  const previous = { fetch: globalThis.fetch, window: globalThis.window, document: globalThis.document };
  const windowTarget = new EventTarget();
  const documentTarget = Object.assign(new EventTarget(), { visibilityState: "visible" });
  Object.assign(globalThis, { window: windowTarget, document: documentTarget });
  let answer = () => jsonResponse({ error: "down" } satisfies ErrorBody, 503);
  let calls = 0;
  globalThis.fetch = fakeFetch(async () => { calls += 1; return answer(); });
  try {
    await ensureOfficeCharactersLoaded();
    assert.equal(getOfficeCharacters().mode, "default");
    const afterFailure = calls;

    // The failed first load is retried by the next caller instead of being cached.
    answer = () => jsonResponse({ mode: "office", rosterAvailable: true, seats: [OFFICE_SEAT] } satisfies OfficeCharactersState);
    await ensureOfficeCharactersLoaded();
    assert.equal(calls, afterFailure + 1);
    assert.equal(aliasForSeed(3), "KIRI(키리)");

    // Another window switched the server back to default; focus brings this client along.
    answer = () => jsonResponse({ mode: "default", rosterAvailable: true, seats: [] } satisfies OfficeCharactersState);
    windowTarget.dispatchEvent(new Event("focus"));
    await settle(); await settle();
    assert.equal(aliasForSeed(3), "YUKI(유키)");

    // A hidden tab does not poll; becoming visible does.
    answer = () => jsonResponse({ mode: "office", rosterAvailable: true, seats: [OFFICE_SEAT] } satisfies OfficeCharactersState);
    documentTarget.visibilityState = "hidden";
    documentTarget.dispatchEvent(new Event("visibilitychange"));
    await settle(); await settle();
    assert.equal(aliasForSeed(3), "YUKI(유키)");
    documentTarget.visibilityState = "visible";
    documentTarget.dispatchEvent(new Event("visibilitychange"));
    await settle(); await settle();
    assert.equal(aliasForSeed(3), "KIRI(키리)");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) Reflect.deleteProperty(globalThis, key); else Reflect.set(globalThis, key, value);
    }
    applyOfficeCharacters({ mode: "default", rosterAvailable: false, seats: [] });
  }
});

test("office payloads cannot override the model-specific MITSU face", () => {
  try {
    applyOfficeCharacters({ mode: "office", rosterAvailable: true, seats: [
      { ...OFFICE_SEAT, seat: "MITSU(미츠)", id: "mitsuoffice", alias: "OTHER(다른)" },
    ] });
    assert.equal(providerModelFace("hive", "zai-org/glm-5.3-flash")?.alias, "MITSU(미츠)");
    assert.equal(providerAccountFace("hive")?.alias, "ISANA(이사나)");
  } finally {
    applyOfficeCharacters({ mode: "default", rosterAvailable: false, seats: [] });
  }
});

test("a mode GET that was in flight when a newer state was applied is discarded", async () => {
  try {
    const gate = Promise.withResolvers<void>();
    const stale = loadOfficeCharacters(fakeFetch(async () => {
      await gate.promise;
      return { ok: true, json: async () => ({ mode: "default", rosterAvailable: true, seats: [] }) };
    }));
    applyOfficeCharacters({ mode: "office", rosterAvailable: true, seats: [OFFICE_SEAT] });
    gate.resolve();
    await stale;
    assert.equal(getOfficeCharacters().mode, "office");
  } finally {
    applyOfficeCharacters({ mode: "default", rosterAvailable: false, seats: [] });
  }
});
