import assert from "node:assert/strict";
import test from "node:test";
import { applyOfficeCharacters, type SessionAccountState, type UsageReport } from "../lib/hanse-resource-client";
import {
  requestSessionPin,
  resolveAccountFace,
  resolveLiveAccountFace,
  syncAccountFaces,
} from "./useAccountFaces";

// 대화창 얼굴 저장소는 세션 pin 을 한 번 받으면 그 세션을 다시 묻지 않던 자리다. 세션 안에서
// 모델이나 계정을 갈아타면 런타임의 답이 달라지는데 웹은 그 사실을 통지받지 못하므로, 낡은
// pin 이 새 계정 조회를 막으면 새 계정의 얼굴이 영영 뜨지 않는다 — codex credential 8 로 pin
// 된 세션이 Anthropic 첫 계정으로 갈아탄 뒤 얼굴이 사라지는 경로가 그랬다. 이 테스트는 그
// 경로를 가짜 라우트로 그대로 밟는다.
//
// 얼굴 배정 자체(계정 순서)는 `lib/hanse-resource-client.test.mjs` 가 지킨다. 여기서는 그
// 배정이 pin 을 지나 대화창까지 오는 길과, 다시 묻는 하한선만 본다.

type AccountAnswer = Pick<SessionAccountState, "state" | "provider" | "credentialId">;

/** `/api/agent/<id>/account` 만 답하는 가짜 라우트. 답은 테스트가 갈아 끼운다. */
function stubSessionAccount() {
  const calls: string[] = [];
  const original = globalThis.fetch;
  let answer: AccountAnswer = { state: "not-running" };
  globalThis.fetch = (async (url: URL | RequestInfo) => {
    const path = String(url);
    calls.push(path);
    const sessionId = decodeURIComponent(path.split("/api/agent/")[1]?.split("/")[0] ?? "");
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
    syncAccountFaces(REPORTS);

    // No identity yet: show the configured character default without selecting an account.
    assert.equal(resolveAccountFace("switch", "anthropic", undefined)?.alias, "RIN(린)");

    route.answer({ state: "resolved", provider: "openai-codex", credentialId: 8 });
    requestSessionPin("switch", "openai-codex");
    await settle();
    assert.equal(resolveAccountFace("switch", "openai-codex", undefined)?.alias, "YUKI(유키)");
    assert.equal(resolveAccountFace("switch", "anthropic", undefined)?.alias, "RIN(린)");

    // 세션이 Anthropic 첫 계정으로 갈아탄다. pin 의 provider 가 다르므로 하한선에 막히지 않고
    // 곧바로 다시 묻는다.
    route.answer({ state: "resolved", provider: "anthropic", credentialId: 9 });
    requestSessionPin("switch", "anthropic");
    await settle();
    assert.equal(route.calls.length, 2);
    assert.equal(resolveAccountFace("switch", "anthropic", undefined)?.alias, "RIN(린)");

    // 계정 순서는 그대로다 — 두 번째 Anthropic 계정은 MIO, 메시지가 기록한 credential 이
    // pin 보다 먼저다.
    assert.equal(resolveAccountFace("switch", "anthropic", 11)?.alias, "MIO(미오)");
    assert.equal(resolveAccountFace("switch", "openai-codex", 8)?.alias, "YUKI(유키)");
    // 자식 발화가 지나는 길도 그대로다 — 예약 얼굴은 provider 만으로 나온다.
    assert.equal(resolveAccountFace("switch", "web6", undefined), null, "WEB6 상담 얼굴(SHION)은 없어졌다");
    assert.equal(resolveAccountFace("switch", "hive", undefined)?.alias, "ISANA(이사나)");
    assert.equal(resolveAccountFace("switch", "hive", undefined, "deepseek-ai/deepseek-v4.1-flash-1017")?.alias, "ISANA(이사나)");
    // 같은 hive 계정이라도 GLM 모델은 MITSU다. 기록된 credential 의 계정 얼굴(ISANA)보다 모델 얼굴이 먼저다.
    assert.equal(resolveAccountFace("switch", "hive", undefined, "zai-org/glm-5.3-flash")?.alias, "MITSU(미츠)");
    syncAccountFaces([{ provider: "hive", credentialId: 31, metadata: { email: "hive@example.com" } }]);
    assert.equal(resolveAccountFace("switch", "hive", 31)?.alias, "ISANA(이사나)");
    assert.equal(resolveAccountFace("switch", "hive", 31, "zai-org/glm-5.3-flash")?.alias, "MITSU(미츠)");
    // 세 번째 계정은 별도 캐릭터가 아니라 번호를 붙인 초과 계정이다.
    syncAccountFaces([...REPORTS, { provider: "anthropic", credentialId: 13, oauthPosition: 2, metadata: { email: "third@example.com" } }]);
    assert.equal(resolveAccountFace("switch", "anthropic", 13)?.alias, "RIN(린)3");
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
    syncAccountFaces(REPORTS);
    route.answer({ state: "resolved", provider: "anthropic", credentialId: 9 });
    requestSessionPin("account-switch", "anthropic");
    await settle();
    assert.equal(resolveAccountFace("account-switch", "anthropic", undefined)?.alias, "RIN(린)");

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
    assert.equal(resolveAccountFace("account-switch", "anthropic", undefined)?.alias, "MIO(미오)");
  } finally {
    Date.now = realNow;
    route.restore();
  }
});

test("a turn that rotated accounts gets the runtime account, not the previous turn's pin", async () => {
  // core 는 credential 을 끝난 메시지에만 찍는다. 착수 큐는 스트리밍 중에 떠서 계정을 모르고,
  // 사용량 한도로 계정이 회전한 턴이면 저장소 pin 은 직전 턴의 계정이다(2026-10-06 RIN→MIO 회전 턴의
  // 「시작한다.」 스티커가 RIN 으로 떴다). 런타임 pin 은 요청 직전에 갱신되므로 그것을 먼저 묻는다.
  const route = stubSessionAccount();
  try {
    syncAccountFaces(REPORTS);
    route.answer({ state: "resolved", provider: "anthropic", credentialId: 9 });
    requestSessionPin("rotated", "anthropic");
    await settle();
    assert.equal(resolveAccountFace("rotated", "anthropic", undefined)?.alias, "RIN(린)");

    route.answer({ state: "resolved", provider: "anthropic", credentialId: 11 });
    assert.equal((await resolveLiveAccountFace("rotated", "anthropic", undefined))?.alias, "MIO(미오)");
    // 같은 답으로 저장소 pin 도 고쳐, pin 을 읽는 화면이 직전 계정에 머물지 않는다.
    assert.equal(resolveAccountFace("rotated", "anthropic", undefined)?.alias, "MIO(미오)");

    // 메시지가 기록한 credential 이 있으면 그 계정이 답을 만든 것이라 묻지 않는다.
    const before = route.calls.length;
    assert.equal((await resolveLiveAccountFace("rotated", "anthropic", 9))?.alias, "RIN(린)");
    assert.equal(route.calls.length, before);

    // 런타임이 계정을 특정하지 못하면 저장소가 아는 것으로 답한다.
    route.answer({ state: "not-running" });
    assert.equal((await resolveLiveAccountFace("rotated", "anthropic", undefined))?.alias, "MIO(미오)");
  } finally {
    route.restore();
  }
});

test("a message by the seat-1 account keeps MIO when the seat-0 account turns into an auth-error row", () => {
  // 같은 두 계정, 같은 credential id. 자리 0이 인증 실패로 빠지면 활성 목록에는 credential 11만 남는다.
  // 같은 행 집합에서 자리만 새로 알게 돼도(sidecar 갱신) 얼굴 저장소는 다시 배정해야 한다.
  syncAccountFaces([
    { provider: "anthropic", credentialId: 11, metadata: { email: "second@example.com" } },
  ]);
  assert.equal(resolveAccountFace(undefined, "anthropic", 11)?.alias, "RIN(린)", "자리를 모르는 옛 sidecar 응답은 목록 순서");
  syncAccountFaces([
    { provider: "anthropic", credentialId: 11, oauthPosition: 1, metadata: { email: "second@example.com" } },
  ]);
  assert.equal(resolveAccountFace(undefined, "anthropic", 11)?.alias, "MIO(미오)");
  syncAccountFaces([
    { provider: "anthropic", credentialId: 11, oauthPosition: 1, metadata: { email: "second@example.com" } },
    { provider: "anthropic", credentialId: 9, oauthPosition: 0, accountRole: "auth-error", limits: [] },
  ]);
  assert.equal(resolveAccountFace(undefined, "anthropic", 11)?.alias, "MIO(미오)");
  assert.equal(resolveAccountFace(undefined, "anthropic", 9)?.alias, "RIN(린)");
});

test("unselected Anthropic defaults to its roster seat but live B still wins", async () => {
  const route = stubSessionAccount();
  try {
    syncAccountFaces(REPORTS);
    assert.equal(resolveAccountFace("default-api", "anthropic", undefined)?.alias, "RIN(린)");
    applyOfficeCharacters({ mode: "office", rosterAvailable: true, seats: [{
      seat: "RIN(린)", id: "poteto", alias: "POTETO(포테이토)", names: ["poteto"],
      faceUrl: "/api/office-characters/poteto/face.webp",
      voice: { temperament: "fixture", expression: "fixture" },
      manifest: { characters: [] },
    }] });
    const face = resolveAccountFace("default-api", "anthropic", undefined);
    assert.equal(face?.alias, "POTETO(포테이토)");
    assert.equal(face?.seed, 0);
    assert.equal(resolveAccountFace("default-api", "anthropic", undefined), face);
    route.answer({ state: "resolved", provider: "anthropic", credentialId: 11 });
    assert.equal((await resolveLiveAccountFace("default-api", "anthropic", undefined))?.alias, "MIO(미오)");
    route.answer({ state: "unresolved", provider: "anthropic" });
    assert.equal((await resolveLiveAccountFace("default-api", "anthropic", undefined))?.alias, "MIO(미오)");
    assert.equal(resolveAccountFace("default-api", "openai-codex", undefined)?.alias, "YUKI(유키)");
  } finally {
    applyOfficeCharacters({ mode: "default", rosterAvailable: false, seats: [] });
    route.restore();
  }
});

test("Codex live seat 1 follows its office alias without changing seat 0", async () => {
  const route = stubSessionAccount();
  const provider = "openai-codex";
  try {
    syncAccountFaces([...REPORTS, { provider, credentialId: 12, oauthPosition: 1 }]);
    assert.equal(resolveAccountFace("codex-live", provider, undefined)?.alias, "YUKI(유키)");
    route.answer({ state: "resolved", provider, credentialId: 12 });
    assert.equal((await resolveLiveAccountFace("codex-live", provider, undefined))?.alias, "NAGI(나기)");
    applyOfficeCharacters({ mode: "office", rosterAvailable: true, seats: [{
      seat: "NAGI(나기)", id: "second", alias: "SECOND(두번째)", names: ["second"],
      faceUrl: "/api/office-characters/second/face.webp",
      voice: { temperament: "fixture", expression: "fixture" },
      manifest: { characters: [] },
    }] });
    assert.equal(resolveAccountFace("codex-live", provider, undefined)?.alias, "SECOND(두번째)");
    assert.equal(resolveAccountFace("codex-live", provider, 8)?.alias, "YUKI(유키)");
  } finally {
    applyOfficeCharacters({ mode: "default", rosterAvailable: false, seats: [] });
    route.restore();
  }
});

test("known Anthropic credentials missing from usage never become the default character", async () => {
  const route = stubSessionAccount();
  try {
    syncAccountFaces(REPORTS.filter(report => report.credentialId !== 11));
    assert.equal(resolveAccountFace(undefined, "anthropic", 11), null);
    route.answer({ state: "resolved", provider: "anthropic", credentialId: 11 });
    assert.equal(await resolveLiveAccountFace("missing-b", "anthropic", undefined), null);
  } finally {
    route.restore();
  }
});
