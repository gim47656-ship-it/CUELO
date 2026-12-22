import assert from "node:assert/strict";
import test from "node:test";
import { resolveLiveCharacter } from "./live-character";

type LiveSession = Parameters<typeof resolveLiveCharacter>[0];

/** Every member optional, nested members and function results included, so a fake supplies only what the code under test reads and each supplied member is still checked against the real type. */
type DeepPartial<T> = T extends (...args: infer A) => infer R
  ? (...args: A) => R extends Promise<infer P> ? Promise<DeepPartial<P>> : DeepPartial<R>
  : T extends readonly (infer E)[]
    ? DeepPartial<E>[]
    : T extends object
      ? { [K in keyof T]?: DeepPartial<T[K]> }
      : T;

/** The members of a session the resolver reads; every supplied member is checked against the real type. */
type FakeSession = DeepPartial<LiveSession>;
const resolve = (session: FakeSession, options?: Parameters<typeof resolveLiveCharacter>[1]) => resolveLiveCharacter(session as LiveSession, options); // the resolver reads only model and the account listing


/** Two stored Anthropic accounts; `pinned` is this session's sticky credential. */
function anthropicSession(pinned: number | undefined, { position = true } = {}) {
  const stored = [{ credentialId: 11 }, { credentialId: 22 }];
  const session = {
    model: { provider: "anthropic", id: "claude-opus-5-6" },
    async listCurrentProviderOAuthAccounts() {
      return {
        provider: "anthropic",
        accounts: stored.map((account, index) => ({
          ...(position ? { position: index } : {}),
          credentialId: account.credentialId,
          active: account.credentialId === pinned,
        })),
      };
    },
  };
  return session;
}

test("같은 Anthropic 모델의 두 세션은 각자 pin된 계정으로 RIN과 MIO가 갈린다", async () => {
  const [rin, mio] = await Promise.all([
    resolve(anthropicSession(11)),
    resolve(anthropicSession(22)),
  ]);
  assert.equal(rin, "RIN(린)");
  assert.equal(mio, "MIO(미오)");
  assert.equal(await resolve(anthropicSession(22, { position: false })), "MIO(미오)", "position이 없으면 저장 순서");
});

test("아직 pin이 없으면 다른 캐릭터로 추측하지 않는다", async () => {
  assert.equal(await resolve(anthropicSession(undefined)), null);
  const listingFails = { model: { provider: "anthropic" }, async listCurrentProviderOAuthAccounts() { throw new Error("db"); } };
  assert.equal(await resolve(listingFails), null);
});

test("자리 0 계정이 인증 실패로 빠져도 자리 1 계정은 계속 MIO다", async () => {
  // 패치된 core는 활성 계정만 돌려주되 position은 계정 자리를 그대로 준다(배열 index 1이 아니라 0번째 원소).
  const session = {
    model: { provider: "anthropic", id: "claude-opus-5-6" },
    async listCurrentProviderOAuthAccounts() {
      return { provider: "anthropic", accounts: [{ position: 1, credentialId: 11, active: true }] };
    },
  };
  assert.equal(await resolve(session), "MIO(미오)");
});

test("자리 2가 유일한 활성 계정이어도 캐릭터를 배정하지 않는다", async () => {
  assert.equal(await resolve({
    model: { provider: "anthropic", id: "claude-opus-5-6" },
    async listCurrentProviderOAuthAccounts() {
      return { provider: "anthropic", accounts: [{ position: 2, credentialId: 33, active: true }] };
    },
  }), null);
});

test("첫 요청 전 통화는 이 세션의 계정을 먼저 정해 기본 음성으로 떨어지지 않는다", async () => {
  let pinned: number | undefined;
  let pins = 0;
  const session = anthropicSession(undefined);
  const unpinned = session.listCurrentProviderOAuthAccounts;
  session.listCurrentProviderOAuthAccounts = async () => {
    const listing = await unpinned();
    return { ...listing, accounts: listing.accounts.map((account) => ({ ...account, active: account.credentialId === pinned })) };
  };
  const pinCredential = async () => { pins += 1; pinned = 22; };
  assert.equal(await resolve(session, { pinCredential }), "MIO(미오)");
  assert.equal(await resolve(session, { pinCredential }), "MIO(미오)");
  assert.equal(pins, 1, "이미 pin된 세션은 다시 정하지 않는다");
  const failing = async () => { throw new Error("no credential"); };
  assert.equal(await resolve(anthropicSession(undefined), { pinCredential: failing }), null);
});

test("조회 중 세션이 다른 provider로 갈아타면 옛 목록을 쓰지 않는다", async () => {
  const session = anthropicSession(11);
  const list = session.listCurrentProviderOAuthAccounts;
  session.listCurrentProviderOAuthAccounts = async () => {
    const listing = await list();
    session.model = { provider: "openai-codex", id: "gpt-6-astra" };
    return listing;
  };
  assert.equal(await resolve(session), null);
});

test("Codex uses the active seat even when the other account is unavailable", async () => {
  const provider = "openai-codex";
  for (const [position, expected] of [[0, "YUKI(유키)"], [1, "NAGI(나기)"], [2, null]] as const) {
    assert.equal(await resolve({
      model: { provider, id: "gpt-6.3-astra" },
      async listCurrentProviderOAuthAccounts() {
        return { provider, accounts: [{ position, credentialId: 11, active: true }] };
      },
    }), expected);
  }
});

test("계정이 하나뿐인 provider는 예약 얼굴, 모르는 provider는 없음", async () => {
  const plain = (provider: string, id?: string) => ({ model: { provider, id }, listCurrentProviderOAuthAccounts: async () => undefined });
  assert.equal(await resolve(plain("openai-codex")), null);
  assert.equal(await resolve(plain("hive")), "ISANA(이사나)");
  assert.equal(await resolve(plain("hive", "deepseek-ai/deepseek-v4.1-flash-1017")), "ISANA(이사나)");
  assert.equal(await resolve(plain("hive", "zai-org/glm-5.3-flash")), "MITSU(미츠)");
  assert.equal(await resolve(plain("web6", "gpt-6-pro")), null);
  assert.equal(await resolve(plain("opencode-go")), null);
  assert.equal(await resolve(plain("localproxy", "other-model")), null);
  assert.equal(await resolve(plain("devin")), null);
  assert.equal(await resolve({ model: undefined }), null);
});
