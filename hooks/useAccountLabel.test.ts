import assert from "node:assert/strict";
import test from "node:test";
import type { SessionAccountState, UsageReport } from "../lib/hanse-resource-client";
import { requestSessionPin, resolveAccountLabel, syncAccountLabels } from "./useAccountLabel";

// 대화창 계정 이름 저장소는 세션 pin 을 한 번 받으면 그 세션을 다시 묻지 않던 자리다. 세션 안에서
// 모델이나 계정을 갈아타면 런타임의 답이 달라지는데 웹은 그 사실을 통지받지 못하므로, 낡은
// pin 이 새 계정 조회를 막으면 새 계정의 이름이 영영 뜨지 않는다 — codex credential 8 로 pin
// 된 세션이 Anthropic 첫 계정으로 갈아탄 뒤 이름이 사라지는 경로가 그랬다. 이 테스트는 그
// 경로를 가짜 라우트로 그대로 밟는다.
//
// 이름 배정 자체(계정 자리)는 `lib/hanse-resource-client.test.ts` 가 지킨다. 여기서는 그
// 배정이 pin 을 지나 대화창까지 오는 길과, 다시 묻는 하한선만 본다.

type AccountAnswer = Pick<SessionAccountState, "state" | "provider" | "credentialId">;

/** `/api/agent/<id>/account` 만 답하는 가짜 라우트. 답은 테스트가 갈아 끼운다. 앞선 시험 파일이 남긴 재시도는 세지 않고 원래 fetch 로 보낸다. */
function stubSessionAccount() {
  const calls: string[] = [];
  const original = globalThis.fetch;
  let answer: AccountAnswer = { state: "not-running" };
  globalThis.fetch = (async (url: URL | RequestInfo, init?: RequestInit) => {
    const path = String(url);
    const asked = /\/api\/agent\/([^/]+)\/account$/.exec(path)?.[1];
    if (asked === undefined) return original(url, init);
    calls.push(path);
    const sessionId = decodeURIComponent(asked);
    // `loadSessionAccount` 는 sessionId·observedAt·resetRecommendations 를 요구한다.
    const body: SessionAccountState = { sessionId, observedAt: Date.now(), resetRecommendations: [], ...answer };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return {
    calls,
    answer(next: AccountAnswer) {
      answer = next;
    },
    restore() {
      globalThis.fetch = original;
    },
  };
}

/** pin 조회는 fetch → json → then 사슬이라 한 틱으로 끝나지 않는다. 넉넉히 비워 준다. */
async function settle() {
  for (let round = 0; round < 5; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/** 이 PC 의 실제 목록과 같은 순서. Anthropic 두 계정의 credential id 는 PC 마다 다르다. */
const REPORTS: UsageReport[] = [
  { provider: "openai-codex", credentialId: 8, metadata: { email: "codex@example.com" } },
  { provider: "anthropic", credentialId: 9, metadata: { email: "first@example.com" } },
  { provider: "anthropic", credentialId: 11, metadata: { email: "second@example.com" } },
];

test("a session that switches provider re-asks instead of answering from the stale pin", async () => {
  const route = stubSessionAccount();
  try {
    syncAccountLabels(REPORTS);

    // No identity yet: show the service's first account without selecting one.
    assert.equal(resolveAccountLabel("switch", "anthropic", undefined)?.alias, "Claude 1");

    route.answer({ state: "resolved", provider: "openai-codex", credentialId: 8 });
    requestSessionPin("switch", "openai-codex");
    await settle();
    assert.equal(resolveAccountLabel("switch", "openai-codex", undefined)?.alias, "Codex 1");
    assert.equal(resolveAccountLabel("switch", "anthropic", undefined)?.alias, "Claude 1");

    // 세션이 Anthropic 첫 계정으로 갈아탄다. pin 의 provider 가 다르므로 하한선에 막히지 않고
    // 곧바로 다시 묻는다.
    route.answer({ state: "resolved", provider: "anthropic", credentialId: 9 });
    requestSessionPin("switch", "anthropic");
    await settle();
    assert.equal(route.calls.length, 2);
    assert.equal(resolveAccountLabel("switch", "anthropic", undefined)?.alias, "Claude 1");

    // 계정 자리는 그대로다 — 메시지가 기록한 credential 이 pin 보다 먼저다.
    assert.equal(resolveAccountLabel("switch", "anthropic", 11)?.alias, "Claude 2");
    assert.equal(resolveAccountLabel("switch", "openai-codex", 8)?.alias, "Codex 1");
    // 계정이 하나뿐인 서비스는 사용량 보고서가 없어도 이름이 나오고, 모르는 서비스는 없다.
    assert.equal(resolveAccountLabel("switch", "web6", undefined), null);
    assert.equal(resolveAccountLabel("switch", "hive", undefined)?.alias, "Hive");
    syncAccountLabels([{ provider: "hive", credentialId: 31, metadata: { email: "hive@example.com" } }]);
    assert.equal(resolveAccountLabel("switch", "hive", 31)?.alias, "Hive");
    syncAccountLabels([...REPORTS, { provider: "anthropic", credentialId: 13, oauthPosition: 2, metadata: { email: "third@example.com" } }]);
    assert.equal(resolveAccountLabel("switch", "anthropic", 13)?.alias, "Claude 3");
  } finally {
    route.restore();
  }
});

test("a pin past the retry window is re-asked, so an account switch inside one provider lands", async () => {
  const route = stubSessionAccount();
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  try {
    syncAccountLabels(REPORTS);
    route.answer({ state: "resolved", provider: "anthropic", credentialId: 9 });
    requestSessionPin("account-switch", "anthropic");
    await settle();
    assert.equal(resolveAccountLabel("account-switch", "anthropic", undefined)?.alias, "Claude 1");

    // 방금 받은 pin 은 다시 묻지 않는다 — 한 세션의 메시지가 몇 개든 요청은 한 번이다.
    requestSessionPin("account-switch", "anthropic");
    await settle();
    assert.equal(route.calls.length, 1);

    // 하한선이 지나면 다시 묻는다. 세션 안에서 계정만 바뀐 경우를 이 경로로 따라간다.
    clock += 30_000;
    route.answer({ state: "resolved", provider: "anthropic", credentialId: 11 });
    requestSessionPin("account-switch", "anthropic");
    await settle();
    assert.equal(route.calls.length, 2);
    assert.equal(resolveAccountLabel("account-switch", "anthropic", undefined)?.alias, "Claude 2");
  } finally {
    Date.now = realNow;
    route.restore();
  }
});

test("a message by the second account keeps its name when the first account turns into an auth-error row", () => {
  // 같은 두 계정, 같은 credential id. 자리 0이 인증 실패로 빠지면 활성 목록에는 credential 11만 남는다.
  // 같은 행 집합에서 자리만 새로 알게 돼도(sidecar 갱신) 이름 저장소는 다시 배정해야 한다.
  syncAccountLabels([
    { provider: "anthropic", credentialId: 11, metadata: { email: "second@example.com" } },
  ]);
  assert.equal(resolveAccountLabel(undefined, "anthropic", 11)?.alias, "Claude 1", "자리를 모르는 옛 sidecar 응답은 목록 순서");
  syncAccountLabels([
    { provider: "anthropic", credentialId: 11, oauthPosition: 1, metadata: { email: "second@example.com" } },
  ]);
  assert.equal(resolveAccountLabel(undefined, "anthropic", 11)?.alias, "Claude 2");
  syncAccountLabels([
    { provider: "anthropic", credentialId: 11, oauthPosition: 1, metadata: { email: "second@example.com" } },
    { provider: "anthropic", credentialId: 9, oauthPosition: 0, accountRole: "auth-error", limits: [] },
  ]);
  assert.equal(resolveAccountLabel(undefined, "anthropic", 11)?.alias, "Claude 2");
  assert.equal(resolveAccountLabel(undefined, "anthropic", 9)?.alias, "Claude 1");
});

test("an unselected account shows the service's first account as the same object on every read", () => {
  syncAccountLabels(REPORTS);
  const label = resolveAccountLabel("default-api", "anthropic", undefined);
  assert.equal(label?.alias, "Claude 1");
  assert.equal(resolveAccountLabel("default-api", "anthropic", undefined), label);
  assert.equal(resolveAccountLabel("default-api", "openai-codex", undefined)?.alias, "Codex 1");
});

test("known Anthropic credentials missing from usage never become the first account", async () => {
  const route = stubSessionAccount();
  try {
    syncAccountLabels(REPORTS.filter(report => report.credentialId !== 11));
    assert.equal(resolveAccountLabel(undefined, "anthropic", 11), null);
    route.answer({ state: "resolved", provider: "anthropic", credentialId: 11 });
    requestSessionPin("missing-b", "anthropic");
    await settle();
    assert.equal(resolveAccountLabel("missing-b", "anthropic", undefined), null);
  } finally {
    route.restore();
  }
});
