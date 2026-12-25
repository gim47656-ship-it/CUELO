import assert from "node:assert/strict";
import test, { after } from "node:test";
import { Settings } from "@oh-my-pi/pi-coding-agent";
import type { AgentSessionLike } from "./omp-types";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSessionWrapper } from "./rpc-manager";

interface Model {
  provider: string;
  id: string;
}

interface Account {
  credentialId: number;
  position: number;
  active: boolean;
}

type EventBus = ConstructorParameters<typeof AgentSessionWrapper>[1];
// The fakes below implement only the members set_model touches.
/** Every member optional, nested members included; function members keep their real parameters (checked) while results are the fake's own behaviour. */
type DeepPartial<T> = T extends (...args: infer A) => unknown
  ? (...args: A) => unknown
  : T extends readonly (infer E)[]
    ? DeepPartial<E>[]
    : T extends object
      ? { [K in keyof T]?: DeepPartial<T[K]> | T[K] }
      : T;

// Fakes supply only the members set_model touches; each supplied member is checked above, then cast once.
const asSession = (inner: DeepPartial<AgentSessionLike>) => inner as AgentSessionLike;
const asEventBus = (bus: DeepPartial<EventBus>) => bus as EventBus;


// Stand-in for the SDK's ModelRegistry. `find` mirrors the real (provider, modelId)
// signature and fails the same way the SDK does when it is handed a single pre-joined
// "provider/modelId" selector — the regression that made the model picker unusable.
//
// `refreshProvider` is the provider-scoped online pass a lookup miss now uses. The
// full offline reload (`refresh`) used to be called here and could never repair a
// model this process never discovered, so it is counted to prove it stays unused.
function createRegistry({ models, appearAfterDiscovery = false, discoveryGate }: { models: Model[]; appearAfterDiscovery?: boolean; discoveryGate?: PromiseWithResolvers<unknown> }) {
  const findCalls: unknown[][] = [];
  const refreshProviderCalls: unknown[][] = [];
  let fullRefreshes = 0;
  let visible: Model[] = appearAfterDiscovery ? [] : models;
  const knownProviders = new Set(models.map((model) => model.provider));

  return {
    findCalls,
    refreshProviderCalls,
    fullRefreshes: () => fullRefreshes,
    registry: {
      find(...args: unknown[]) {
        findCalls.push(args);
        const [provider, modelId] = args as [string, unknown];
        if (typeof modelId !== "string") {
          throw new TypeError("undefined is not an object (evaluating 'modelId.trim')");
        }
        const wantProvider = provider.trim().toLowerCase();
        const wantModel = modelId.trim().toLowerCase();
        return visible.find(
          (model) => model.provider.toLowerCase() === wantProvider && model.id.toLowerCase() === wantModel,
        );
      },
      hasProvider: (provider: string) => knownProviders.has(provider),
      getAll: () => models,
      getAvailable: () => visible,
      async refreshProvider(provider: string, strategy?: string) {
        refreshProviderCalls.push([provider, strategy]);
        if (discoveryGate) await discoveryGate.promise;
        visible = models;
      },
      async refresh() {
        fullRefreshes += 1;
        visible = models;
      },
    },
  };
}

function createWrapper(modelRegistry: DeepPartial<AgentSessionLike["modelRegistry"]>) {
  const setModelCalls: unknown[][] = [];
  const inner = {
    sessionId: "test-session",
    modelRegistry,
    async setModel(model: Model, role?: unknown) {
      setModelCalls.push([model, role]);
    },
  };
  const eventBus = { on: () => () => {}, off: () => {}, emit: () => {} };
  return { wrapper: new AgentSessionWrapper(asSession(inner), asEventBus(eventBus)), setModelCalls };
}

test("set_model looks the model up with (provider, modelId), not a joined selector", async () => {
  const { registry, findCalls, refreshProviderCalls, fullRefreshes } = createRegistry({
    models: [{ provider: "openai", id: "gpt-5" }],
  });
  const { wrapper, setModelCalls } = createWrapper(registry);

  const result = await wrapper.send({ type: "set_model", provider: "openai", modelId: "gpt-5" });

  // A hit resolves on the first lookup: no discovery pass is added to the normal path.
  assert.deepEqual(findCalls, [["openai", "gpt-5"]]);
  assert.deepEqual(refreshProviderCalls, []);
  assert.equal(fullRefreshes(), 0);
  assert.deepEqual(result, { id: "gpt-5", provider: "openai" });
  assert.deepEqual(setModelCalls, [[{ provider: "openai", id: "gpt-5" }, undefined]]);
});

test("set_model retries with both arguments after one provider-scoped online discovery pass", async () => {
  const { registry, findCalls, refreshProviderCalls, fullRefreshes } = createRegistry({
    models: [{ provider: "litellm", id: "claude-opus-5" }],
    appearAfterDiscovery: true,
  });
  const { wrapper } = createWrapper(registry);

  const result = await wrapper.send({ type: "set_model", provider: "litellm", modelId: "claude-opus-5" });

  // "online" is forced: the cached row is exactly what the loader discards, so an
  // offline or cache-honoring pass could not bring this model back.
  assert.deepEqual(refreshProviderCalls, [["litellm", "online"]]);
  assert.equal(fullRefreshes(), 0);
  assert.deepEqual(findCalls, [
    ["litellm", "claude-opus-5"],
    ["litellm", "claude-opus-5"],
  ]);
  assert.deepEqual(result, { id: "claude-opus-5", provider: "litellm" });
});

test("concurrent misses on one provider share a single discovery pass", async () => {
  const gate = Promise.withResolvers();
  const { registry, refreshProviderCalls } = createRegistry({
    models: [{ provider: "hive", id: "deepseek-v4.1-flash" }],
    appearAfterDiscovery: true,
    discoveryGate: gate,
  });
  const { wrapper } = createWrapper(registry);

  const first = wrapper.send({ type: "set_model", provider: "hive", modelId: "deepseek-v4.1-flash" });
  const second = wrapper.send({ type: "set_model", provider: "hive", modelId: "deepseek-v4.1-flash" });
  gate.resolve();
  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.deepEqual(refreshProviderCalls, [["hive", "online"]]);
  assert.deepEqual(firstResult, { id: "deepseek-v4.1-flash", provider: "hive" });
  assert.deepEqual(secondResult, { id: "deepseek-v4.1-flash", provider: "hive" });
});

test("set_model reports an unknown model instead of surfacing an SDK TypeError", async () => {
  const { registry, refreshProviderCalls } = createRegistry({ models: [{ provider: "openai", id: "gpt-5" }] });
  const { wrapper } = createWrapper(registry);

  await assert.rejects(
    wrapper.send({ type: "set_model", provider: "openai", modelId: "does-not-exist" }),
    /Model openai\/does-not-exist is not in the model list after refreshing discovery for provider "openai"/,
  );
  assert.deepEqual(refreshProviderCalls, [["openai", "online"]]);
});

test("set_model names the registered-provider miss when the provider is unknown", async () => {
  const { registry } = createRegistry({ models: [{ provider: "openai", id: "gpt-5" }] });
  const { wrapper } = createWrapper(registry);

  await assert.rejects(
    wrapper.send({ type: "set_model", provider: "not-a-provider", modelId: "gpt-5" }),
    /Unknown model provider "not-a-provider"/,
  );
});

test("set_model passes the role through when one is given", async () => {
  const { registry } = createRegistry({ models: [{ provider: "openai", id: "gpt-5" }] });
  const { wrapper, setModelCalls } = createWrapper(registry);

  const result = await wrapper.send({ type: "set_model", provider: "openai", modelId: "gpt-5", role: "plan" });

  assert.deepEqual(result, { id: "gpt-5", provider: "openai", role: "plan" });
  assert.deepEqual(setModelCalls, [[{ provider: "openai", id: "gpt-5" }, "plan"]]);
});

// 계정 자리 선택은 코어 AuthStorage의 목록·pin 메서드로만 이뤄진다 — 목록에서 자리를
// 해석하고 그 자격증명을 그대로 선호로 설정한 뒤, 같은 목록을 다시 읽어 그 자리가 실제로
// 설정됐는지 확인한다. 단언은 소비자가 보는 최종 상태(모델·configured thinking·선호 계정)와
// 거절 여부로 한다 — 오류 문구나 mock 호출 기록을 고정하지 않는다.
interface AccountWrapperOptions {
  accounts: Account[];
  exactLabel?: string;
  pinAccepted?: boolean;
  restorePinAccepted?: boolean;
  pinTakesEffect?: boolean;
  failListingAfterPin?: boolean;
  model?: Model;
  thinking?: string;
  branch?: unknown[];
  failThinkingLevel?: string;
  accountsGate?: Promise<unknown>;
  setModelGates?: PromiseWithResolvers<unknown>[];
}

function createAccountWrapper(modelRegistry: DeepPartial<AgentSessionLike["modelRegistry"]>, {
  accounts,
  exactLabel,
  pinAccepted = true,
  restorePinAccepted,
  pinTakesEffect = true,
  failListingAfterPin = false,
  model,
  thinking = "auto",
  branch = [],
  failThinkingLevel,
  accountsGate,
  setModelGates = [],
}: AccountWrapperOptions) {
  const pinCalls: number[] = [];
  const thinkingCalls: string[] = [];
  let activeCredentialId: number | undefined = accounts.find((account) => account.active)?.credentialId;
  let failNextListing = false;
  const inner: DeepPartial<AgentSessionLike> & { model?: Model; thinking: string } = {
    sessionId: "test-session",
    model,
    thinking,
    modelRegistry: {
      ...modelRegistry,
      authStorage: {
        // accountsGate는 목록을 다시 읽기 전에 멈춰 「transaction 진행 중」 창을 만든다.
        async reload() {
          if (accountsGate) await accountsGate;
        },
        oauth: {
          accounts: () => {
            if (failNextListing) {
              failNextListing = false;
              throw new Error("credential store unavailable");
            }
            return accounts.map((account) => ({ ...account, active: account.credentialId === activeCredentialId }));
          },
        },
        sessions: {
          exactLabel: () => exactLabel,
          pin(_provider: string, _sessionId: string, credentialId: number, options?: { exactLabel?: string }) {
            pinCalls.push(credentialId);
            // 첫 pin은 요청한 자리, 그 뒤(복원)는 별도 정책으로 본다.
            const accepted = pinCalls.length === 1 ? pinAccepted : (restorePinAccepted ?? pinAccepted);
            if (!accepted) return false;
            if (pinTakesEffect) {
              activeCredentialId = credentialId;
              exactLabel = options?.exactLabel;
            }
            if (failListingAfterPin && pinCalls.length === 1) failNextListing = true;
            return true;
          },
          release() {
            if (exactLabel) return false;
            activeCredentialId = undefined;
            return true;
          },
        },
      },
    },
    async setModel(next: Model) {
      const gate = setModelGates.shift();
      if (gate) await gate.promise;
      inner.model = next;
    },
    setThinkingLevel(level: string) {
      thinkingCalls.push(level);
      if (level === failThinkingLevel) throw new Error("thinking level is not supported by this model");
      inner.thinking = level;
    },
    configuredThinkingLevel: () => inner.thinking,
    sessionManager: { getBranch: () => branch },
  };
  const eventBus = { on: () => () => {}, off: () => {}, emit: () => {} };
  return {
    wrapper: new AgentSessionWrapper(asSession(inner), asEventBus(eventBus)),
    inner,
    thinkingCalls,
    activeAccount: () => activeCredentialId,
    label: () => exactLabel,
  };
}

// Point the profile at an empty folder so the developer's own config.yml never decides a result.
const seatsDir = mkdtempSync(join(tmpdir(), "cuelo-seats-"));
const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = seatsDir;
after(() => {
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  rmSync(seatsDir, { recursive: true, force: true });
});

const ANTHROPIC_ACCOUNTS: Account[] = [
  { credentialId: 7, position: 0, active: false },
  { credentialId: 9, position: 1, active: true },
];
const OPUS: Model = { provider: "anthropic", id: "claude-opus-5" };
const DEEPSEEK: Model = { provider: "hive", id: "deepseek-v4.1-flash" };
const ASTRA: Model = { provider: "openai-codex", id: "gpt-6.3-astra" };

test("explicit Codex switches pin both the seat and exact alias, ordinary model selection does not", async () => {
  const { registry } = createRegistry({ models: [ASTRA] });
  const { wrapper, activeAccount, label } = createAccountWrapper(registry, { accounts: ANTHROPIC_ACCOUNTS, model: DEEPSEEK });
  const command = { type: "set_model", provider: ASTRA.provider, modelId: ASTRA.id };
  await wrapper.send(command);
  assert.equal(label(), undefined);
  for (const [oauthPosition, id, alias] of [[0, 7, "Codex 1"], [1, 9, "Codex 2"]] as const) {
    await wrapper.send({ ...command, oauthPosition });
    assert.deepEqual([activeAccount(), label()], [id, alias]);
  }
});

test("an unavailable Codex seat cannot use its sibling or soften a previous exact pin", async () => {
  const { registry } = createRegistry({ models: [ASTRA] });
  const { wrapper, activeAccount, label } = createAccountWrapper(registry, {
    accounts: [{ credentialId: 9, position: 1, active: true }], exactLabel: "Codex 2", model: ASTRA,
  });
  await assert.rejects(wrapper.send({ type: "set_model", provider: ASTRA.provider, modelId: ASTRA.id, oauthPosition: 0 }));
  assert.deepEqual([activeAccount(), label()], [9, "Codex 2"]);
});

test("a failed Codex preset restores an unpinned session", async () => {
  const { registry } = createRegistry({ models: [ASTRA] });
  const { wrapper, activeAccount, label, inner } = createAccountWrapper(registry, {
    accounts: [{ credentialId: 9, position: 1, active: false }], model: DEEPSEEK, failThinkingLevel: "auto",
  });
  await assert.rejects(wrapper.send({ type: "set_model", provider: ASTRA.provider, modelId: ASTRA.id, oauthPosition: 1, thinkingLevel: "auto" }));
  assert.deepEqual([activeAccount(), label(), inner.model], [undefined, undefined, DEEPSEEK]);
});

test("unverifiable Anthropic account pins leave the previous account and model untouched", async () => {
  const { registry } = createRegistry({ models: [OPUS] });
  const { wrapper, activeAccount, inner } = createAccountWrapper(registry, { accounts: ANTHROPIC_ACCOUNTS, model: DEEPSEEK });
  const sessions = inner.modelRegistry?.authStorage?.sessions;
  assert.ok(sessions);
  assert.equal(Reflect.deleteProperty(sessions, "exactLabel"), true);
  await assert.rejects(wrapper.send({ type: "set_model", provider: OPUS.provider, modelId: OPUS.id, oauthPosition: 0 }), /계정을 고정할 수 없습니다/);
  assert.deepEqual([activeAccount(), inner.model], [9, DEEPSEEK]);
});

test("Anthropic presets pin the account at the named position, whatever a leftover characterSeats says", async () => {
  const { registry } = createRegistry({ models: [OPUS] });
  const config = join(seatsDir, "config.yml");
  try {
    for (const leftover of [null, 'characterSeats:\n  "RIN(린)": 1\n  "MIO(미오)": 0\n', "characterSeats: [\n", 'characterSeats:\n  "RIN(린)": -1\n']) {
      if (leftover !== null) writeFileSync(config, leftover);
      const { wrapper, activeAccount, label } = createAccountWrapper(registry, { accounts: ANTHROPIC_ACCOUNTS, model: DEEPSEEK });
      for (const [oauthPosition, id, alias] of [[0, 7, "Claude 1"], [1, 9, "Claude 2"]] as const) {
        await wrapper.send({ type: "set_model", provider: "anthropic", modelId: "claude-opus-5", oauthPosition });
        assert.deepEqual([activeAccount(), label()], [id, alias], String(leftover));
      }
    }
  } finally { rmSync(config, { force: true }); }
});

test("an exact Anthropic alias pin is released back to an unpinned session when the preset fails", async () => {
  const { registry } = createRegistry({ models: [OPUS] });
  const { wrapper, activeAccount, label, inner } = createAccountWrapper(registry, {
    accounts: ANTHROPIC_ACCOUNTS.map((account) => ({ ...account, active: false })), model: DEEPSEEK, failThinkingLevel: "auto",
  });
  await assert.rejects(wrapper.send({ type: "set_model", provider: "anthropic", modelId: "claude-opus-5", oauthPosition: 1, thinkingLevel: "auto" }));
  assert.deepEqual([activeAccount(), label(), inner.model], [undefined, undefined, DEEPSEEK]);
});

test("set_model pins the stored account named by its position", async () => {
  const { registry } = createRegistry({ models: [OPUS] });
  const { wrapper, activeAccount } = createAccountWrapper(registry, { accounts: ANTHROPIC_ACCOUNTS, model: DEEPSEEK });

  const result = await wrapper.send({ type: "set_model", provider: "anthropic", modelId: "claude-opus-5", oauthPosition: 1 });

  // 자리 1의 durable credential id가 세션의 선호 계정이 된다 — 자리와 credential id는 다른 값이다.
  assert.equal(activeAccount(), 9);
  assert.deepEqual(result, { id: "claude-opus-5", provider: "anthropic" });
});

test("set_model keeps the previous model and preference when the account position is gone", async () => {
  const { registry } = createRegistry({ models: [OPUS] });
  const { wrapper, inner, activeAccount } = createAccountWrapper(registry, {
    accounts: [{ credentialId: 7, position: 0, active: true }],
    model: DEEPSEEK,
  });

  await assert.rejects(
    wrapper.send({ type: "set_model", provider: "anthropic", modelId: "claude-opus-5", oauthPosition: 1 }),
  );
  // 다른 계정으로 대체하지 않고, 모델과 선호 계정이 스냅샷 그대로 남는다.
  assert.equal(inner.model, DEEPSEEK);
  assert.equal(activeAccount(), 7);
});

test("set_model keeps the previous model and preference when the pin is refused", async () => {
  const { registry } = createRegistry({ models: [OPUS] });
  const { wrapper, inner, activeAccount } = createAccountWrapper(registry, {
    accounts: ANTHROPIC_ACCOUNTS,
    pinAccepted: false,
    model: DEEPSEEK,
  });

  await assert.rejects(
    wrapper.send({ type: "set_model", provider: "anthropic", modelId: "claude-opus-5", oauthPosition: 0 }),
  );
  assert.equal(inner.model, DEEPSEEK);
  assert.equal(activeAccount(), 9);
});

test("set_model keeps the model when the account pin fails on the same model", async () => {
  const { registry } = createRegistry({ models: [OPUS] });
  const { wrapper, inner } = createAccountWrapper(registry, {
    accounts: ANTHROPIC_ACCOUNTS,
    pinAccepted: false,
    model: OPUS,
  });

  await assert.rejects(
    wrapper.send({ type: "set_model", provider: "anthropic", modelId: "claude-opus-5", oauthPosition: 0 }),
  );
  // 같은 모델을 다시 고른 경우에는 되돌릴 것이 없다 — 모델은 그대로다.
  assert.equal(inner.model, OPUS);
});

test("set_model reports a failure when the pinned position is not the session preference", async () => {
  const { registry } = createRegistry({ models: [OPUS] });
  const { wrapper, inner, activeAccount } = createAccountWrapper(registry, {
    accounts: ANTHROPIC_ACCOUNTS,
    // pin이 true를 돌려줘도 목록의 선호가 그 자리로 바뀌지 않으면 성공이 아니다.
    pinTakesEffect: false,
    model: DEEPSEEK,
  });

  await assert.rejects(
    wrapper.send({ type: "set_model", provider: "anthropic", modelId: "claude-opus-5", oauthPosition: 0 }),
  );
  assert.equal(inner.model, DEEPSEEK);
  assert.equal(activeAccount(), 9);
});

test("set_model applies thinking Auto in the same command", async () => {
  const { registry } = createRegistry({ models: [OPUS] });
  const { wrapper, inner } = createAccountWrapper(registry, {
    accounts: ANTHROPIC_ACCOUNTS,
    model: DEEPSEEK,
    thinking: "high",
  });

  const result = await wrapper.send({
    type: "set_model",
    provider: "anthropic",
    modelId: "claude-opus-5",
    oauthPosition: 1,
    thinkingLevel: "auto",
  });

  assert.equal(inner.thinking, "auto");
  assert.deepEqual(result, { id: "claude-opus-5", provider: "anthropic" });
});

test("set_model restores model, account, and thinking when the thinking level fails", async () => {
  const { registry } = createRegistry({ models: [OPUS] });
  const { wrapper, inner, activeAccount } = createAccountWrapper(registry, {
    accounts: [{ credentialId: 7, position: 0, active: true }, { credentialId: 9, position: 1, active: false }],
    model: DEEPSEEK,
    thinking: "high",
    failThinkingLevel: "auto",
    branch: [{ type: "model_change", model: "hive/deepseek-v4.1-flash", role: "default" }],
  });

  await assert.rejects(
    wrapper.send({
      type: "set_model",
      provider: "anthropic",
      modelId: "claude-opus-5",
      oauthPosition: 1,
      thinkingLevel: "auto",
    }),
  );
  // 실패한 프리셋은 세 단계를 모두 스냅샷으로 되돌린다.
  assert.equal(inner.model, DEEPSEEK);
  assert.equal(inner.thinking, "high");
  assert.equal(activeAccount(), 7);
});

test("set_model restores the account when the preference cannot be confirmed after pinning", async () => {
  const { registry } = createRegistry({ models: [OPUS] });
  const { wrapper, inner, activeAccount } = createAccountWrapper(registry, {
    accounts: [{ credentialId: 7, position: 0, active: true }, { credentialId: 9, position: 1, active: false }],
    model: DEEPSEEK,
    // pin은 자리를 바꿨지만 그 뒤 확인 조회가 실패한다.
    failListingAfterPin: true,
  });

  await assert.rejects(
    wrapper.send({ type: "set_model", provider: "anthropic", modelId: "claude-opus-5", oauthPosition: 1 }),
  );
  assert.equal(inner.model, DEEPSEEK);
  assert.equal(activeAccount(), 7);
});

test("set_model reports the account restore failure instead of claiming a full rollback", async () => {
  const { registry } = createRegistry({ models: [OPUS] });
  const { wrapper, inner, activeAccount } = createAccountWrapper(registry, {
    accounts: [{ credentialId: 7, position: 0, active: true }, { credentialId: 9, position: 1, active: false }],
    model: DEEPSEEK,
    thinking: "high",
    failThinkingLevel: "auto",
    // 첫 pin(자리 1)은 되지만 복원 pin(자리 0)은 거부된다.
    restorePinAccepted: false,
  });

  const error = await wrapper
    .send({ type: "set_model", provider: "anthropic", modelId: "claude-opus-5", oauthPosition: 1, thinkingLevel: "auto" })
    .then(() => null, (reason) => reason);

  assert.ok(error, "thinking 실패는 오류로 끝나야 한다");
  // 되돌아간 것과 안 된 것이 실제 상태와 일치해야 한다: 모델·강도는 복원, 계정은 실패.
  assert.equal(inner.model, DEEPSEEK);
  assert.equal(inner.thinking, "high");
  assert.equal(activeAccount(), 9);
  assert.match(String(error.message), /계정 선호/);
});

test("set_model refuses a conflicting model change while a preset is being applied", async () => {
  const gate = Promise.withResolvers();
  const { registry } = createRegistry({ models: [OPUS, DEEPSEEK] });
  const { wrapper, inner } = createAccountWrapper(registry, {
    accounts: ANTHROPIC_ACCOUNTS,
    model: DEEPSEEK,
    accountsGate: gate.promise,
  });

  const preset = wrapper.send({
    type: "set_model",
    provider: "anthropic",
    modelId: "claude-opus-5",
    oauthPosition: 1,
    thinkingLevel: "auto",
  });
  // 목록 조회에서 멈춘 상태 = 프리셋 transaction 진행 중.
  await new Promise((resolve) => setTimeout(resolve, 0));
  await assert.rejects(
    wrapper.send({ type: "set_model", provider: "anthropic", modelId: "claude-opus-5" }),
  );
  await assert.rejects(
    wrapper.send({ type: "set_model", provider: "anthropic", modelId: "claude-opus-5", thinkingLevel: "high" }),
  );
  await assert.rejects(
    wrapper.send({ type: "set_thinking_ceiling", ceiling: "high" }),
    /another model change/,
  );
  await assert.rejects(
    wrapper.send({ type: "prompt", content: "hello" }),
  );
  // 무관한 명령은 이 잠금의 대상이 아니다 — steer는 프리셋 오류로 거절되지 않는다.
  const steerOutcome = await wrapper.send({ type: "steer", content: "hello" }).then(
    () => "resolved",
    (error) => String(error?.message ?? error),
  );
  assert.equal(/Main preset|another model change/.test(steerOutcome), false);

  gate.resolve();
  await preset;
  // 거절된 명령은 모델을 건드리지 않았고, transaction이 끝나면 잠금이 풀린다.
  assert.equal(inner.model, OPUS);
  await wrapper.send({ type: "set_model", provider: "hive", modelId: "deepseek-v4.1-flash" });
  assert.equal(inner.model, DEEPSEEK);
});

test("a plain model change in flight still blocks a preset until every plain change finishes", async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const { registry } = createRegistry({ models: [OPUS, DEEPSEEK] });
  const { wrapper, inner } = createAccountWrapper(registry, {
    accounts: ANTHROPIC_ACCOUNTS,
    model: DEEPSEEK,
    setModelGates: [first, second],
  });

  // 평범한 모델 변경 둘은 기존처럼 겹쳐서 진행된다.
  const plainA = wrapper.send({ type: "set_model", provider: "anthropic", modelId: "claude-opus-5" });
  const plainB = wrapper.send({ type: "set_model", provider: "hive", modelId: "deepseek-v4.1-flash" });
  await new Promise((resolve) => setTimeout(resolve, 0));

  // 하나만 끝난 상태에서는 아직 프리셋을 받지 않는다 — 남은 plain이 진행 중이다.
  first.resolve();
  await plainA;
  await assert.rejects(
    wrapper.send({
      type: "set_model",
      provider: "anthropic",
      modelId: "claude-opus-5",
      oauthPosition: 1,
      thinkingLevel: "auto",
    }),
  );

  // 둘 다 끝나면 프리셋이 정상 적용된다.
  second.resolve();
  await plainB;
  const result = await wrapper.send({
    type: "set_model",
    provider: "anthropic",
    modelId: "claude-opus-5",
    oauthPosition: 1,
    thinkingLevel: "auto",
  });
  assert.deepEqual(result, { id: "claude-opus-5", provider: "anthropic" });
  assert.equal(inner.model, OPUS);
});

test("set_model refuses a retired provider in any spelling the registry would accept, without touching the registry", async () => {
  const { registry, findCalls, refreshProviderCalls } = createRegistry({ models: [{ provider: "b-ai", id: "deepseek-v4.1-flash" }] });
  const { wrapper, setModelCalls } = createWrapper(registry);
  for (const provider of ["b-ai", "B-AI", " b-ai "]) {
    await assert.rejects(wrapper.send({ type: "set_model", provider, modelId: "deepseek-v4.1-flash" }), /is no longer offered/);
  }
  assert.deepEqual([findCalls, refreshProviderCalls, setModelCalls], [[], [], []]);
});

test("a session cannot switch to Jev directly, through a reseller or through a role, while the reseller's other models still work", async () => {
  const jev = { provider: "openrouter", id: "typesafe/jev-1.14" };
  const other = { provider: "openrouter", id: "openai/gpt-6" };
  const { registry } = createRegistry({ models: [{ provider: "typesafe", id: "jev-latest" }, jev, other] });
  const { wrapper, setModelCalls } = createWrapper(registry);
  Object.assign(wrapper.inner, { settings: Settings.isolated({}), resolveRoleModel: (role: string) => (role === "judge" ? jev : other) });
  await assert.rejects(wrapper.send({ type: "set_model", provider: "typesafe", modelId: "jev-latest" }), /is no longer offered/);
  await assert.rejects(wrapper.send({ type: "set_model", provider: jev.provider, modelId: jev.id }), /is no longer offered/);
  await assert.rejects(wrapper.send({ type: "set_role_model", role: "judge" }), /is no longer offered/);
  assert.deepEqual(setModelCalls, []);
  await wrapper.send({ type: "set_model", provider: other.provider, modelId: other.id });
  await wrapper.send({ type: "set_role_model", role: "plan" });
  assert.deepEqual(setModelCalls, [[other, undefined], [other, "plan"]]);
});
