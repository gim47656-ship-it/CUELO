import assert from "node:assert/strict";
import { test } from "bun:test";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AccountModelsView, ApiCreditsCards, ModelsView, ResetConfirmation, ResourcePanel, UsageAccount, UsageView, focusResetTrigger } from "./ResourcePanel";
import { I18nProvider } from "../../hooks/useI18n";
import { translateMessage } from "../../lib/i18n/format";
import { getLocalePlugin } from "../../lib/i18n/registry";
import type { AnthropicPaidWallet, ApiCreditsSnapshot, HiveCreditSetting, HiveCreditWallet, WalletBalance } from "../../lib/api-credits";
import type { ModelStatsSnapshot, ResourceLoadState, UsageReport, UsageSnapshot } from "../../lib/hanse-resource-client";


function render(props: Partial<ComponentProps<typeof ResourcePanel>> = {}) {
  return renderToStaticMarkup(createElement(I18nProvider, null, createElement(ResourcePanel, {
    open: true,
    sessionId: null,
    activeTab: "accounts",
    onTabChange() {},
    usage: {
      state: { status: "idle", data: null, error: null },
      loading: false,
      async refresh() {
        // Deliberately not a ResourceLoadState: the idle placeholder is never refreshed while rendering.
        return { status: "idle", data: null, error: null } as unknown as ResourceLoadState<UsageSnapshot>;
      },
      setPaused() {},
    },
    ...props,
  })));
}

test("계정 한도만 볼 때는 계정별 모델 목록을 불러오지 않는다", () => {
  const html = render({ activeTab: "usage" });
  assert.match(html, /role="tab"[^>]*aria-selected="true"[^>]*>계정 한도</);
  assert.doesNotMatch(html, /account-models-heading/);
});

test("계정별 모델을 선택하면 여섯 계정과 모델이 보인다", () => {
  const html = render({ activeTab: "accounts" });
  assert.match(html, /class="[^"]*resource-panel/);
  assert.match(html, /role="tablist"/);
  assert.match(html, /role="tab"[^>]*aria-selected="true"[^>]*>계정별 모델</);
  assert.match(html, /role="tab"[^>]*tabindex="-1"[^>]*>계정 한도</);
  assert.match(html, /role="tab"[^>]*tabindex="-1"[^>]*>모델 통계</);
  assert.deepEqual([...html.matchAll(/<h3 id="account-model-[^>]*>([^<]*)</g)].map((match) => match[1]), ["Codex 1", "Codex 2", "Claude 1", "Claude 2", "DeepSeek", "Hive"]);
  assert.match(html, /anthropic\/claude-opus-5-6/);
});

/** 「연결 안 됨」으로 표시된 계정의 heading id. */
const unavailableAccounts = (html: string) => [...html.matchAll(/aria-describedby="account-model-([^"]*)-status"/g)].map((match) => match[1]);

test("연결 해제로 사용량 행이 없어져도 미연결 계정 상태를 표시한다", () => {
  const html = renderToStaticMarkup(createElement(AccountModelsView, {
    reports: [{ provider: "openai-codex", credentialId: 8, disabled: false }],
    providerConnections: new Map([["hive", false], ["deepseek", false], ["openai-codex", true]]),
  }));
  assert.deepEqual(unavailableAccounts(html), ["openai-codex-1", "deepseek-0", "hive-0"]);
  assert.equal(html.match(/is-unavailable/g)?.length, 3);
  assert.equal(html.match(/연결 안 됨/g)?.length, 3);
});

test("Hive가 연결돼 있어도 공식 DeepSeek가 끊기면 DeepSeek만 미연결로 표시한다", () => {
  const html = renderToStaticMarkup(createElement(AccountModelsView, {
    reports: [{ provider: "hive", credentialId: 8, disabled: false }],
    providerConnections: new Map([["hive", true], ["deepseek", false]]),
  }));
  assert.deepEqual(unavailableAccounts(html), ["deepseek-0"]);
});

test("Codex 연결 상태는 같은 모델의 다른 계정을 따르지 않는다", () => {
  const html = renderToStaticMarkup(createElement(AccountModelsView, {
    reports: [{ provider: "openai-codex", credentialId: 8, oauthPosition: 1, disabled: false }],
  }));
  assert.deepEqual(unavailableAccounts(html), ["openai-codex-0"]);
});

test("패널은 자체 레이어를 만들지 않고 셸의 배치와 닫기 동작을 따른다", () => {
  const html = render();
  assert.doesNotMatch(html, /position:\s*fixed|position:\s*absolute/);
  assert.doesNotMatch(html, /role="dialog"/);
  assert.doesNotMatch(html, />닫기</);
});

test("계정 한도와 모델 통계는 별도 탭으로 열고 기존 통계는 보존한다", () => {
  const panel = render({ activeTab: "usage" });
  assert.match(panel, /role="tab"[^>]*aria-selected="true"[^>]*>계정 한도</);
  assert.doesNotMatch(panel, /resource-models-heading|모델 집계/);
  const modelsPanel = render({ activeTab: "models" });
  assert.match(modelsPanel, /role="tab"[^>]*aria-selected="true"[^>]*>모델 통계</);
  assert.match(panel, />새로고침</);
  assert.doesNotMatch(panel, /자동 새로고침/);

  const stats = renderToStaticMarkup(createElement(ModelsView, {
    state: {
      status: "fresh",
      error: null,
      data: {
        generatedAt: 1,
        range: {},
        overall: {
          requests: 12,
          failedRequests: 1,
          cost: 4.56,
          tokens: 12_000,
          cacheRate: 0.345,
          cacheSavings: 0.25,
          avgTtft: 1_200,
        },
        models: [{
          model: "claude-opus-5",
          provider: "anthropic",
          requests: 12,
          cost: 4.56,
          costShare: 1,
          costPerRequest: 0.38,
          tokens: 12_000,
          tokensPerRequest: 1_000,
          outputPerRequest: 300,
          cacheRate: 0.345,
          avgTtft: 1_200,
        }],
        agents: [],
        daily: [],
      },
    },
    loading: false,
  }));
  assert.match(stats, />요청</);
  assert.match(stats, />토큰</);
  assert.match(stats, />추정 비용</);
  assert.match(stats, /금액은 토큰 단가로 계산한 추정치이며 실제 청구액이나 구독 사용량이 아닙니다/, "the estimate disclaimer is visible even when every cost is priced");
  assert.doesNotMatch(stats, /≥|최솟값|\(일부\)/, "a complete snapshot shows no lower-bound marks");
  assert.match(stats, />캐시율</);
  assert.match(stats, />평균 TTFT</);
  assert.match(stats, /claude-opus-5/);
  assert.match(stats, /\$4\.56/);
  assert.match(stats, /34\.5%/);
  assert.match(stats, /1\.2s/);
});

const incompleteStats: ModelStatsSnapshot = {
  generatedAt: 1,
  range: {},
  overall: {
    requests: 40,
    failedRequests: 0,
    cost: 4.56,
    costComplete: false,
    unpricedModels: 1,
    tokens: 50_000,
    cacheRate: 0.9,
    cacheExcludedModels: 2,
    cacheSavings: 0.5,
  },
  models: [
    { model: "claude-opus-5", provider: "anthropic", requests: 10, cost: 4.56, pricing: "priced", costShare: 1, costPerRequest: 0.456,
      tokens: 10_000, tokensPerRequest: 1_000, outputPerRequest: 100, cacheRate: 0.9, cacheStatus: "reported" },
    { model: "deepseek-v4.1-flash", provider: "b-ai", requests: 10, cost: 0, pricing: "unpriced", costShare: 0, costPerRequest: null,
      tokens: 10_000, tokensPerRequest: 1_000, outputPerRequest: 100, cacheRate: 0.96, cacheStatus: "reported" },
    { model: "typesafe/jev-1.14", provider: "openrouter", requests: 10, cost: 0.01, pricing: "priced", costShare: 0, costPerRequest: 0.001,
      tokens: 10_000, tokensPerRequest: 1_000, outputPerRequest: 0, cacheStatus: "not-reported" },
    { model: "kimi-k3", provider: "a6api", requests: 5, cost: 0, pricing: "unpriced", costShare: 0, costPerRequest: null,
      tokens: 5_000, tokensPerRequest: 1_000, outputPerRequest: 0, cacheStatus: "unknown" },
    { model: "free-model", provider: "local", requests: 5, cost: 0, pricing: "free", costShare: 0, costPerRequest: 0,
      tokens: 5_000, tokensPerRequest: 1_000, outputPerRequest: 0, cacheRate: 0, cacheStatus: "reported" },
  ],
  agents: [{ agentType: "main", requests: 40, cost: 4.56, costComplete: false, costShare: 1, costPerRequest: 0.114, tokensPerRequest: 1_250 }],
  daily: [{ timestamp: Date.parse("2026-10-17T03:00:00Z"), cost: 1.5, costComplete: false,
    models: [{ model: "deepseek-v4.1-flash", provider: "b-ai", cost: 0, pricing: "unpriced" }] }],
};

function section(html: string, heading: string) {
  return html.match(new RegExp(`<section aria-labelledby="${heading}"[\\s\\S]*?</section>(?=<section|<p)`))?.[0] ?? "";
}

function modelRow(html: string, name: string) {
  return html.split("<section").find((part) => part.includes(`title="${name}"`)) ?? "";
}

test("가격표가 없거나 캐시를 보고하지 못하는 값은 실제 0으로 보이지 않고 합계는 최소값으로 표시한다", () => {
  const html = renderToStaticMarkup(createElement(ModelsView, { state: { status: "fresh", error: null, data: incompleteStats }, loading: false }));
  const overall = section(html, "resource-overall-heading");
  assert.match(overall, />추정 비용<\/dt><dd[^>]*>≥\$4\.56</);
  assert.match(overall, />캐시율\(일부\)<\/dt><dd[^>]*>90\.0%</);
  assert.match(overall, />캐시 절감\(일부\)</);

  const bai = modelRow(html, "deepseek-v4.1-flash");
  assert.match(bai, />가격 미상</);
  assert.doesNotMatch(bai, /\$0/);
  assert.match(bai, />96\.0%</, "unpriced usage still shows its real cache hits");
  assert.match(modelRow(html, "typesafe/jev-1.14"), />캐시율<\/dt><dd[^>]*>미보고</);
  assert.match(modelRow(html, "kimi-k3"), />캐시율<\/dt><dd[^>]*>알 수 없음</);
  const free = modelRow(html, "free-model");
  assert.match(free, />\$0 · 0%</, "an explicitly free model keeps its real $0");
  assert.match(free, />캐시율<\/dt><dd[^>]*>0\.0%</);

  assert.match(section(html, "resource-agents-heading"), />≥\$4\.56 · 100%</);
  assert.match(section(html, "resource-daily-heading"), />일별 추정 비용<[\s\S]*>≥\$1\.50</);
  assert.match(html, /가격을 다 매기지 못한 모델이 1개/);
  assert.match(html, /≥가 붙은 금액은 추정 비용의 최솟값입니다/);
  assert.match(html, /모델 2개는 캐시율 계산에서 뺐습니다/);
});

test("closed panels render no surface or local open-state control", () => {
  assert.equal(render({ open: false }), "");
});

const noop = () => {};
const noopReset = async () => {};

function renderUsage(reports: UsageReport[], accountState: ComponentProps<typeof UsageView>["accountState"]) {
  return renderToStaticMarkup(createElement(UsageView, {
    state: {
      status: "fresh",
      data: { brokerOk: true, generatedAt: 1, reports },
      error: null,
    },
    loading: false,
    accountState,
    pendingActions: new Map(),
    feedbackByCredential: new Map(),
    onToggle: noop,
    onReset: noopReset,
    t: tKo,
  }));
}

function renderAccount(report: UsageReport, props: Partial<ComponentProps<typeof UsageAccount>> = {}) {
  return renderToStaticMarkup(createElement(UsageAccount, {
    report,
    brokerOk: true,
    now: Date.parse("2026-09-10T00:00:00Z"),
    active: false,
    pendingAction: null,
    onToggle: noop,
    onReset: noopReset,
    t: tKo,
    ...props,
  }));
}

test("Codex omits the empty zero-second meter but keeps a real unused hour and the weekly meter", () => {
  const blank = {
    id: "openai-codex:secondary", label: "1 hour", scope: { windowId: "1h", shared: true },
    window: { durationMs: 0 }, amount: { usedFraction: 0 },
  };
  const weekly = { id: "openai-codex:primary", label: "7 days", window: { durationMs: 604800000 }, amount: { usedFraction: 0.3 } };
  const html = renderAccount({ provider: "openai-codex", limits: [weekly, blank] });
  assert.match(html, /aria-label="7 days 사용량"[^>]*aria-valuenow="30"/);
  assert.doesNotMatch(html, /1 hour/);
  const actual = renderAccount({ provider: "openai-codex", limits: [{ ...blank, window: { durationMs: 3600000 } }] });
  assert.match(actual, /aria-label="1 hour 사용량"[^>]*aria-valuenow="0"/);
});

test("a missing reading is not zero and a status-only exhausted meter keeps its warning", () => {
  const html = renderAccount({ provider: "anthropic", limits: [
    { id: "day", status: "unknown" },
    { id: "week", status: "exhausted" },
  ] });
  assert.doesNotMatch(html, /role="progressbar"|0%/);
  assert.match(html, /사용량 미확인/);
  assert.match(html, /한도 도달/);
});

test("separates unmatched quota data from local login controls without implying an identity match", () => {
  const html = renderUsage([
    {
      provider: "opencode-go",
      accountRole: "usage-only",
      metadata: { planType: "OpenCode Go" },
      limits: [],
    },
    {
      provider: "opencode-go",
      accountRole: "control-only",
      credentialId: 12,
      disabled: false,
      metadata: {},
      limits: [],
    },
  ], null);
  assert.match(html, /<span>OpenCode Go<\/span><span[^>]*>사용량<\/span>/);
  assert.match(html, /할당량 정보 · 계정 연결 없음/);
  assert.match(html, /OpenCode Go · 계정 제어/);
  assert.match(html, /로그인 계정 · ON\/OFF 제어/);
  assert.equal(html.match(/role="switch"/g)?.length, 1);
  assert.doesNotMatch(html, /제어 불가 · credential id 없음/);
});


test("marks only the first exact live session credential and never infers activity from usage history", () => {
  const reports = [
    { provider: "openai-codex", credentialId: 7, lastUsedAtMs: Date.now(), metadata: { email: "old@example.com" } },
    { provider: "openai-codex", credentialId: 9, metadata: { email: "current@example.com" } },
    { provider: "openai-codex", credentialId: 9, metadata: { email: "duplicate@example.com" } },
  ];
  const resolved = renderUsage(reports, {
    sessionId: "session-a",
    observedAt: 1,
    state: "resolved",
    credentialId: 9,
    source: "session-pin",
    resetRecommendations: [],
  });
  assert.equal(resolved.match(/aria-current="true"/g)?.length, 1);
  assert.equal(resolved.match(/현재 사용 · 이 세션/g)?.length, 1);
  assert.doesNotMatch(resolved, /최근 5분/);

  const unresolved = renderUsage(reports, {
    sessionId: "session-a",
    observedAt: 2,
    state: "unresolved",
    resetRecommendations: [],
  });
  assert.doesNotMatch(unresolved, /aria-current|현재 사용/);
});

test("renders an accessible fixed-width ON/OFF switch without dimming the account row", () => {
  const html = renderAccount({
    provider: "openai-codex",
    credentialId: 7,
    disabled: true,
    metadata: { email: "account@example.com" },
  });
  assert.match(html, /data-account-state="off"/);
  assert.match(html, /role="switch"[^>]*aria-checked="false"/);
  assert.match(html, /resource-account-switch/);
  assert.match(html, />OFF</);
  assert.match(html, /다른 계정이 있으면 이 계정을 사용하지 않습니다/);
  assert.doesNotMatch(html, /opacity-70/);
});

// 2026-09-28: RIN(5h 5%·7d 1%) was blocked 5 minutes after a token refresh hit
// `database is locked`, and the card said the quota was spent.
test("an auto-block only blames the quota when a limit is actually exhausted", () => {
  const blocked = (usedFraction: number) => renderAccount({
    provider: "anthropic",
    credentialId: 6,
    disabled: false,
    autoBlockedUntilMs: Date.parse("2026-09-10T00:05:00Z"),
    metadata: { email: "rin@example.com" },
    limits: [{ id: "anthropic:7d", label: "Claude 7 Day", amount: { usedFraction } }],
  });
  const transient = blocked(0.05);
  assert.match(transient, /data-account-state="auto-blocked"/);
  assert.match(transient, /한도는 남아 있지만/);
  assert.doesNotMatch(transient, /한도를 다 써서/);
  assert.match(blocked(1), /한도를 다 써서 코어가 자동으로 차단했습니다/);
});

test("distinguishes empty and unavailable saved resets and exposes no redeem action", () => {
  const empty = renderAccount({
    provider: "openai-codex",
    credentialId: 7,
    savedReset: { state: "empty", availableCount: 0, checkedAt: 1, credits: [] },
  });
  assert.match(empty, /data-reset-state="empty"/);
  assert.match(empty, /저장된 리셋/);
  assert.match(empty, />없음</);
  assert.doesNotMatch(empty, />리셋 사용</);

  const unavailable = renderAccount({
    provider: "openai-codex",
    credentialId: 7,
    savedReset: { state: "unavailable", availableCount: null, checkedAt: 1, credits: [], error: "offline" },
  });
  assert.match(unavailable, /data-reset-state="unavailable"/);
  assert.match(unavailable, />확인 불가</);
  assert.doesNotMatch(unavailable, />리셋 사용</);
});

test("shows the available count, earliest expiry, and only the core-provided recommendation", () => {
  const html = renderAccount({
    provider: "openai-codex",
    credentialId: 7,
    savedReset: {
      state: "available",
      availableCount: 2,
      checkedAt: 1,
      credits: [
        { id: "later", expiresAt: "2026-09-11T00:00:00Z" },
        { id: "earlier", expiresAt: "2026-09-10T06:00:00Z" },
      ],
    },
  }, {
    recommendation: {
      credentialId: 7,
      reason: "expiring-credit",
      expiresAt: "2026-09-10T06:00:00Z",
      usedFraction: 0.25,
      window: "5h",
    },
  });
  assert.match(html, /data-reset-state="ready"/);
  assert.match(html, /2개 · 6h 0m 후 만료/);
  assert.match(html, /권고 — 리셋 1개가 6h 0m 후 만료됩니다/);
  assert.match(html, />리셋 사용</);
});

test("renders Anthropic Cedar reset count, kind, and covered window on both account cards", () => {
  const reports = [7, 8].map((credentialId) => ({
    provider: "anthropic",
    credentialId,
    disabled: false,
    metadata: { email: `claude-${credentialId}@example.test`, accountId: `workspace-${credentialId}` },
    savedReset: {
      state: "available" as const,
      availableCount: 2,
      redeemableCount: 1,
      nextCreditId: `cedar-${credentialId}`,
      eligible: true,
      checkedAt: 1,
      credits: [{
        id: `cedar-${credentialId}`,
        expiresAt: new Date(Date.now() + 6 * 60 * 60_000).toISOString(),
        program: "cedar_ember",
        remainingCount: 1,
        usable: true,
        requiresLimit: true,
        clears: ["anthropic:5h"],
        blocking: ["anthropic:5h"],
      }],
    },
  }));
  const html = renderUsage(reports, null);
  assert.match(html, />Claude 1</);
  assert.match(html, />Claude 2</);
  assert.equal(html.match(/>2개</g)?.length, 2);
  assert.equal(html.match(/>5시간 리셋</g)?.length, 2);
  assert.equal(html.match(/초기화할 한도: 5시간, \d+h \d+m 후 만료/g)?.length, 2);
  assert.equal(html.match(/>리셋 사용</g)?.length, 2);

  const unavailable = renderAccount({
    provider: "anthropic",
    credentialId: 7,
    savedReset: { state: "unavailable", availableCount: null, checkedAt: 1, credits: [] },
  });
  assert.match(unavailable, /data-reset-state="unavailable"/);
  assert.match(unavailable, />확인 불가</);
  assert.doesNotMatch(unavailable, />리셋 사용</);
});

// Both grants are usable independently; nextCreditId remains only the provider suggestion.
function fableAndFullReset(nextCreditId: string, nextUsable = true) {
  const full = {
    id: "full-reset-2611",
    expiresAt: new Date(Date.now() + 27 * 86_400_000).toISOString(),
    program: "cedar_ember",
    remainingCount: 1,
    usable: nextUsable,
    requiresLimit: false,
    clears: ["anthropic:5h", "anthropic:7d", "anthropic:7d:fable"],
    blocking: [],
  };
  const fable = {
    id: "launch-2610-fable",
    expiresAt: new Date(Date.now() + 4 * 86_400_000).toISOString(),
    program: "cedar_ember",
    remainingCount: 1,
    usable: nextUsable,
    requiresLimit: false,
    clears: ["anthropic:5h", "anthropic:7d:fable"],
    blocking: [],
  };
  return {
    provider: "anthropic",
    credentialId: 6,
    disabled: false,
    savedReset: {
      state: "available" as const,
      availableCount: 2,
      redeemableCount: nextUsable ? 2 : 0,
      nextCreditId,
      eligible: true,
      checkedAt: 1,
      credits: [full, fable],
    },
  };
}

test("lists Anthropic full and Fable resets separately and marks the one the provider will use next", () => {
  for (const [nextId, nextName, otherName] of [
    ["full-reset-2611", "전체 리셋", "페이블 리셋"],
    ["launch-2610-fable", "페이블 리셋", "전체 리셋"],
  ]) {
    const html = renderAccount(fableAndFullReset(nextId));
    assert.match(html, />전체 리셋</);
    assert.match(html, /초기화할 한도: 5시간, 주간, 포함된 초과 사용량, \d+d \d+h 후 만료/);
    assert.match(html, />페이블 리셋</);
    assert.match(html, /초기화할 한도: 5시간, 포함된 초과 사용량, \d+d \d+h 후 만료/);
    assert.equal(html.match(/>다음 사용</g)?.length, 1);
    assert.match(html, new RegExp(`data-reset-next="true"[^>]*>(?:(?!</li>).)*>${nextName}<`));
    assert.doesNotMatch(html, new RegExp(`data-reset-next="true"[^>]*>(?:(?!</li>).)*>${otherName}<`));
    assert.equal(html.match(/>리셋 사용</g)?.length, 2);
    assert.match(html, /data-credit-id="full-reset-2611"/);
    assert.match(html, /data-credit-id="launch-2610-fable"/);
  }
});

test("unusable grants stay unavailable independently of the next suggestion", () => {
  const html = renderAccount(fableAndFullReset("full-reset-2611", false));
  assert.match(html, />전체 리셋</);
  assert.match(html, />페이블 리셋</);
  assert.match(html, />지금은 사용 불가</);
  assert.doesNotMatch(html, />리셋 사용</);
});

test("a usable non-next row stays actionable when next is unavailable", () => {
  const report = fableAndFullReset("full-reset-2611");
  report.savedReset.credits[0].usable = false;
  const html = renderAccount(report);
  assert.equal(html.match(/>리셋 사용</g)?.length, 1);
  assert.doesNotMatch(html, /data-credit-id="full-reset-2611"/);
  assert.match(html, /data-credit-id="launch-2610-fable"/);
  assert.match(html, />지금은 사용 불가</);
});

test("preserves existing Opus and Sonnet tier reset names and windows", () => {
  for (const [tier, label] of [["opus", "Opus"], ["sonnet", "Sonnet"]]) {
    const report = fableAndFullReset("full-reset-2611");
    report.savedReset.credits = [{ ...report.savedReset.credits[1], clears: ["anthropic:5h", `anthropic:7d:${tier}`] }];
    const html = renderAccount(report);
    assert.match(html, new RegExp(`>${label} 리셋<`));
    assert.match(html, new RegExp(`초기화할 한도: 5시간, ${label} 주간`));
  }
});

test("confirmation has explicit irreversible copy, two actions, and a focus-return seam", () => {
  const html = renderToStaticMarkup(createElement(ResetConfirmation, {
    confirmId: "confirm-reset",
    pending: false,
    primaryRef: { current: null },
    summary: "2개 · 3h 0m 후 만료",
    onConfirm: noop,
    onCancel: noop,
  }));
  assert.match(html, /role="group" aria-label="리셋 사용 확인"/);
  assert.match(html, /리셋 1개를 지금 사용합니다\. 되돌릴 수 없습니다\./);
  assert.match(html, /aria-describedby="confirm-reset"[^>]*>리셋 사용</);
  assert.match(html, />취소</);

  let focused = 0;
  focusResetTrigger({ focus() { focused += 1; } });
  assert.equal(focused, 1);
});

const koPlugin = getLocalePlugin("ko");
const enPlugin = getLocalePlugin("en");
if (!koPlugin || !enPlugin) throw new Error("built-in locales are missing");
const koMessages = { ko: koPlugin.messages, en: enPlugin.messages };
const tKo = (key: string, params?: Parameters<typeof translateMessage>[3]) => translateMessage("ko", key, koMessages, params);

function creditSnapshot({ hiveSetting = null, hiveExtra = {} }: { hiveSetting?: HiveCreditSetting | null; hiveExtra?: Partial<HiveCreditWallet> } = {}): ApiCreditsSnapshot {
  const totals = (spentUsd: number, setting: HiveCreditSetting | null, complete = true) => ({
    spentUsd, spentComplete: complete, totalUsd: setting?.totalUsd ?? null,
    remainingUsd: setting ? setting.totalUsd - spentUsd : null, remainingUpperBound: Boolean(setting) && !complete, upperBoundRows: false,
  });
  return {
    generatedAt: 1, settingsError: null, priceCheckedAt: "2026-10-26",
    settings: { hive: hiveSetting },
    hive: {
      wallet: "hive", scope: "this-pc", source: "session-logs", since: hiveSetting?.startDate ?? "2026-09-26",
      sinceSource: hiveSetting ? "start-date" : "default", status: "ok", error: null, observedAt: 1, priceSources: [],
      rows: [
        { model: "deepseek-ai/deepseek-v4.1-flash-1017", requests: 953, inputTokens: 19_106_309, outputTokens: 1_480_831, cacheReadTokens: 59_417_600, cacheWriteTokens: 0, costUsd: 2.6072, pricing: "exact",
          purposes: [{ purpose: "session", requests: 500, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 1.7757 },
            { purpose: "skim", requests: 67, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.705 }] },
        { model: "zai-org/glm-5.3-flash", requests: 1, inputTokens: 40_964, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.002, pricing: "exact",
          purposes: [{ purpose: "session", requests: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.002 }] },
      ],
      ...totals(2.6092, hiveSetting), ...hiveExtra,
    },
  };
}

function renderCredits(data: ApiCreditsSnapshot) {
  return renderToStaticMarkup(createElement(ApiCreditsCards, {
    state: { status: "fresh", data, error: null }, loading: false, now: data.generatedAt, onSave: async () => {}, onSaveBalance: async () => {}, t: tKo,
  }));
}

test("API 크레딧은 Hive 카드에 범위와 추정 잔액을 보여 준다", () => {
  const html = renderCredits(creditSnapshot({ hiveSetting: { totalUsd: 25, startDate: "2026-10-18" } }));
  assert.match(html, /API 크레딧/);
  assert.match(html, /청구서 금액이 아닙니다\./);
  assert.equal(html.match(/<section[^>]*data-credit-wallet=/g)?.length, 1);
  const hive = html.match(/<section[^>]*data-credit-wallet="hive"[\s\S]*?<\/section>/)?.[0];
  assert.ok(hive);
  assert.doesNotMatch(html, /Google Cloud|Cloud Monitoring/);
  assert.match(hive, /이 PC 기록 · 2026-10-18부터/);
  assert.match(hive, /대화·에이전트 \$1\.78 · skim \$0\.705/);
  assert.match(hive, /\$22\.39/);
  assert.match(hive, />사용 10%</, "the bar fills with spent share, so its caption says used, not remaining");
  assert.doesNotMatch(html, /총액과 시작일을 넣으면/);
  assert.doesNotMatch(html, /만료일/, "the editor has no expiry field");
});

test("크레딧을 넣기 전에는 사용량만 보이고 입력 안내가 나온다; 미상은 하한·상한으로, 조회 실패는 오류로 표시한다", () => {
  const empty = renderCredits(creditSnapshot());
  assert.equal(empty.match(/총액과 시작일을 넣으면 추정 잔액을 계산합니다\./g)?.length, 1);
  assert.doesNotMatch(empty, /role="progressbar"/);
  assert.match(empty, /최근 30일/);
  assert.equal(empty.match(/>크레딧 입력</g)?.length, 1);
  assert.match(empty, /추정 사용[\s\S]*?\$2\.61/);

  const partial = renderCredits(creditSnapshot({
    hiveSetting: { totalUsd: 300, startDate: "2026-08-01" },
    hiveExtra: {
      spentComplete: false, remainingUpperBound: true, remainingUsd: 299, spentUsd: 1,
      rows: [{ model: "acme/new-model", requests: 1, inputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null, pricing: "unknown", purposes: [] }],
    },
  }));
  assert.match(partial, /≤\$299/);
  assert.match(partial, /≥\$1\.00/);
  assert.match(partial, /단가 미상/);

  const failed = renderCredits(creditSnapshot({
    hiveSetting: { totalUsd: 300, startDate: "2026-10-01" },
    hiveExtra: { status: "error", error: "session_scan_failed", rows: [], spentUsd: 0, spentComplete: false, remainingUsd: null },
  }));
  assert.match(failed, /사용량을 읽지 못했습니다: 세션 기록을 읽지 못했습니다/);
  assert.doesNotMatch(failed, /role="progressbar"/, "잔액을 모르면 0% 막대를 그리지 않는다");
  assert.doesNotMatch(cardOf(failed, "hive"), /추정 잔액/);
});

function anthropicWallet(extra: Partial<AnthropicPaidWallet> = {}): AnthropicPaidWallet {
  return {
    wallet: "anthropic", scope: "this-pc", source: "session-logs", since: "2026-09-29", sinceSource: "default",
    status: "ok", error: null, observedAt: 1, coverageSince: Date.parse("2026-10-21T12:00:00Z"), oauthRequests: 12, unattributedRequests: 0,
    rows: [], spentUsd: 0, spentComplete: true, ...extra,
  };
}

function anthropicSection(extra: Partial<AnthropicPaidWallet> = {}) {
  const html = renderCredits({ ...creditSnapshot(), anthropic: anthropicWallet(extra) });
  assert.match(html, /data-credit-wallet="hive"/, "the Hive card stays");
  const card = html.match(/<section[^>]*data-credit-wallet="anthropic"[\s\S]*?<\/section>/)?.[0];
  if (card === undefined) throw new Error("no Anthropic credit card");
  return card;
}

test("Anthropic API 카드는 API 키 요청만 보이고 OAuth·미기록 요청은 제외 수로만, 캐시 읽기·쓰기는 따로 보인다", () => {
  const card = anthropicSection({
    unattributedRequests: 3, spentUsd: 1.97, spentComplete: false,
    rows: [{
      model: "claude-opus-5-5", requests: 2, inputTokens: 2_004, outputTokens: 20_100, cacheReadTokens: 400_000, cacheWriteTokens: 201_000,
      costUsd: 1.97, unpricedRequests: 1, costs: { input: 0.01, output: 0.5, cacheRead: 0.2, cacheWrite: null },
      purposes: [{ purpose: "session", requests: 2, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 1.97, unpricedRequests: 1 }],
    }],
  });
  assert.ok(card);
  assert.match(card, /Anthropic API/);
  assert.match(card, /구독\(OAuth\) 요청과 토큰 없는 실패는 제외/);
  assert.match(card, /인증 방식 최초 기록: 2026-10-21/);
  assert.match(card, /구독\(OAuth\) 제외[\s\S]*?12회/);
  assert.match(card, /인증 미기록 제외[\s\S]*?3회/);
  assert.match(card, /추정 사용[\s\S]*?≥\$1\.97/, "an unpriced paid request makes the spend a lower bound");
  assert.match(card, /캐시 읽기 400K \$0\.200 · 캐시 쓰기 201K 단가 미상/);
  assert.match(card, /대화·에이전트 ≥\$1\.97/);
  assert.doesNotMatch(card, /role="progressbar"|크레딧 입력|추정 잔액/, "no balance or credit editor for Anthropic");
});

test("크레딧 카드는 추정과 따로 각 공급자 결제 화면으로 가는 새 탭 링크를 단다", () => {
  const html = renderCredits({ ...creditSnapshot(), anthropic: anthropicWallet() });
  const link = (wallet: string) => {
    const attributes = html.match(new RegExp(`<section[^>]*data-credit-wallet="${wallet}"[\\s\\S]*?<a ([^>]*data-billing-link="${wallet}"[^>]*)>`))?.[1];
    if (attributes === undefined) throw new Error(`no billing link for ${wallet}`);
    return attributes;
  };
  const hive = link("hive");
  const anthropic = link("anthropic");
  assert.match(hive, /href="https:\/\/portal\.deploy\.com\/"/);
  assert.match(anthropic, /href="https:\/\/platform\.claude\.com\/settings\/billing"/);
  for (const attrs of [hive, anthropic]) {
    assert.match(attrs, /target="_blank"/);
    assert.match(attrs, /rel="noopener noreferrer"/);
  }
  assert.match(anthropic, /aria-label="Anthropic API 결제 화면에서 실제 잔액 보기\(새 탭\)"/);
});

const GENERATED_AT = new Date(2026, 10, 3, 18, 0).getTime();
const walletBalance = (wallet: WalletBalance["wallet"], recorded: WalletBalance["recorded"], evidence: WalletBalance["evidence"] = "recent-paid-use"): WalletBalance =>
  ({ wallet, source: "dashboard-record", evidence, lastPaidUseAt: evidence === "unverified" ? null : GENERATED_AT - 600_000, recorded });
const cardOf = (html: string, wallet: string) => {
  const card = html.match(new RegExp(`<section[^>]*data-credit-wallet="${wallet}"[\\s\\S]*?</section>`))?.[0];
  if (card === undefined) throw new Error(`no credit card for ${wallet}`);
  return card;
};

test("잔액 목록이 오면 지금 쓰는 지갑만 그 순서로 보이고 기록한 잔액·0·기록 없음·추정이 서로 다르게 보인다", () => {
  const html = renderCredits({
    ...creditSnapshot({ hiveSetting: { totalUsd: 25, startDate: "2026-10-18" } }), generatedAt: GENERATED_AT, anthropic: anthropicWallet(),
    balances: [
      walletBalance("hive", { amountUsd: 40, observedAt: GENERATED_AT - 2 * 3_600_000 }),
      walletBalance("exa", { amountUsd: 0, observedAt: GENERATED_AT - 5 * 60_000 }),
      walletBalance("typesafe", null, "unverified"),
      walletBalance("anthropic", { amountUsd: 1234.5, observedAt: GENERATED_AT - 3 * 86_400_000 }),
    ],
    balancesError: null,
  });
  assert.deepEqual([...html.matchAll(/<section[^>]*data-credit-wallet="([^"]+)"/g)].map((match) => match[1]), ["hive", "exa", "typesafe", "anthropic"]);

  const hive = cardOf(html, "hive");
  assert.match(hive, /data-balance-state="recorded"[\s\S]*결제 화면 잔액[\s\S]*직접 기록[\s\S]*\$40\.00[\s\S]*2026-11-03 16:00 확인 · 2시간 전/);
  assert.match(hive, /추정 잔액[\s\S]*\$22\.39/, "the estimate stays its own labelled row next to the recorded balance");
  assert.match(hive, /모델 역할\(기억·skim 등\)에 배정됨/);

  const exa = cardOf(html, "exa");
  assert.match(exa, /data-balance-state="recorded"[\s\S]*\$0\.00[\s\S]*5분 전/, "a checked zero is a balance, not a missing one");
  assert.match(exa, /href="https:\/\/dashboard\.exa\.ai\/billing"/);
  assert.match(exa, />잔액 변경</);
  assert.doesNotMatch(exa, /추정/);

  const typesafe = cardOf(html, "typesafe");
  assert.match(typesafe, /data-balance-state="unknown"[\s\S]*기록된 잔액 없음/);
  assert.doesNotMatch(typesafe, /\$0\.00|<time/, "an unrecorded balance never shows as zero");
  assert.match(typesafe, /최근 유료 사용을 확인하지 못했습니다/);
  assert.match(typesafe, />잔액 기록</);
  assert.match(typesafe, /href="https:\/\/console\.typesafe\.ai\/billing"/);

  const anthropic = cardOf(html, "anthropic");
  assert.match(anthropic, /구독 주간 한도를 다 쓰면 쓰는 API 키 대체 경로/);
  assert.match(anthropic, /\$1,234\.50[\s\S]*3일 전/);
  assert.match(anthropic, /구독\(OAuth\) 요청과 토큰 없는 실패는 제외/, "the paid-usage card stays alongside the recorded balance");
});

test("지금 쓰지 않는 Exa·TypeSafe는 카드가 없고 Hive·Anthropic 기존 카드는 잔액 칸 없이 남는다; 설정을 못 읽으면 오류를 알린다", () => {
  const base = { ...creditSnapshot({ hiveSetting: { totalUsd: 25, startDate: "2026-10-18" } }), generatedAt: GENERATED_AT, anthropic: anthropicWallet() };
  const exaOnly = renderCredits({ ...base, balances: [walletBalance("exa", null)], balancesError: null });
  assert.deepEqual([...exaOnly.matchAll(/<section[^>]*data-credit-wallet="([^"]+)"/g)].map((match) => match[1]), ["hive", "exa", "anthropic"]);
  assert.doesNotMatch(cardOf(exaOnly, "hive"), /data-balance-state/);
  assert.match(cardOf(exaOnly, "hive"), /추정 잔액[\s\S]*\$22\.39/, "the saved Hive total keeps its estimate even when Hive is not in the balance list");
  assert.doesNotMatch(cardOf(exaOnly, "anthropic"), /data-balance-state/);

  const unreadable = renderCredits({ ...base, balances: [], balancesError: "routes_unreadable" });
  assert.match(unreadable, /role="alert">설정 파일을 읽지 못해 사용 중인 API를 확인할 수 없습니다</);
  assert.deepEqual([...unreadable.matchAll(/<section[^>]*data-credit-wallet="([^"]+)"/g)].map((match) => match[1]), ["hive", "anthropic"]);
  assert.doesNotMatch(unreadable, /data-balance-state/);
});

test("Anthropic API 카드는 기록 없음·요청 없음·조회 실패를 서로 다르게 보인다", () => {
  const none = anthropicSection({ coverageSince: null, unattributedRequests: 5 });
  assert.match(none, /data-anthropic-coverage="none"/);
  assert.match(none, /API 키 사용량을 알 수 없습니다/);
  assert.doesNotMatch(none, /추정 사용/, "unknown coverage is not a measured $0");

  const quiet = anthropicSection();
  assert.match(quiet, /data-anthropic-coverage="recorded"/);
  assert.match(quiet, /이 기간에 기록된 API 키 요청이 없습니다/);
  assert.match(quiet, /추정 사용[\s\S]*?\$0</);
  assert.doesNotMatch(quiet, /인증 미기록 제외/);

  const failed = anthropicSection({ status: "error", error: "session_scan_failed", coverageSince: null, spentComplete: false });
  assert.match(failed, /사용량을 읽지 못했습니다: 세션 기록을 읽지 못했습니다/);
  assert.doesNotMatch(failed, /data-anthropic-coverage|추정 사용/);

  const partial = anthropicSection({ status: "error", error: "session_scan_partial", spentComplete: false });
  assert.match(partial, /일부 세션 기록을 읽지 못해/);
  assert.match(partial, /추정 사용[\s\S]*?≥\$0</);

  const unpricedOnly = anthropicSection({ spentUsd: null, spentComplete: false, rows: [{
    model: "claude-x", requests: 1, inputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null, unpricedRequests: 1,
    costs: { input: null, output: 0, cacheRead: 0, cacheWrite: 0 }, purposes: [],
  }] });
  assert.match(unpricedOnly, /추정 사용[\s\S]*?단가 미상/, "paid requests with no known price are unknown, not ≥$0");
  assert.doesNotMatch(unpricedOnly, /≥\$0/);
});

test("계정 한도 탭은 구독 계정 아래에 API 크레딧 구역을 단다", () => {
  const panel = render({ activeTab: "usage" });
  assert.match(panel, /<h2 class="resource-group-heading">계정 한도<\/h2>[\s\S]*<h2 class="resource-group-heading">API credits<\/h2>/);
});
