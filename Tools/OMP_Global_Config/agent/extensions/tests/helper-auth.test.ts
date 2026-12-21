import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage, type AssistantMessage, createAssistantMessageEventStream } from "@oh-my-pi/pi-ai";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { type ExtensionAPI, type ExtensionContext, SessionManager } from "@oh-my-pi/pi-coding-agent";
import { Settings, withActiveSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { completeReviewer } from "../cross-review";
import { consultModel } from "../consult";
import { helperAuthSessionId } from "../lib/helper-auth";
import { interpret } from "../lib/interpreter";
import { createPreflightCheck } from "../lib/preflight-check";
import { suggestNext } from "../prompt-suggestion";
import { callModel, ROLE_PRIMARY } from "../skim";

const SOURCE = "helper-auth-test";
const API = "helper-auth-fake-api";
const directories: string[] = [];
let sentSessionId: string | undefined;

registerCustomApi(API, ((model: { provider: string; id: string }, _context: unknown, options: { sessionId?: string }) => {
  sentSessionId = options.sessionId;
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = { role: "assistant", api: API, provider: model.provider, model: model.id, timestamp: Date.now(),
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    content: [{ type: "text", text: "final answer" }], stopReason: "stop" };
  queueMicrotask(() => { stream.push({ type: "done", reason: "stop", message }); stream.end(); });
  return stream;
}) as never, SOURCE);

afterAll(() => {
  unregisterCustomApis(SOURCE);
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), "helper-auth-")); directories.push(dir); return dir; };
const ctxWith = (sessions: unknown, sessionId = "main-sid") =>
  ({ sessionManager: { getSessionId: () => sessionId }, modelRegistry: { authStorage: { sessions } } }) as unknown as ExtensionContext;

describe("helperAuthSessionId", () => {
  const api = (restricted: boolean, explicit: boolean) => ({ isRestricted: () => restricted, isExplicit: () => explicit });

  test("public isRestricted/isExplicit: only an ordinary session drops the Main id", () => {
    expect(helperAuthSessionId(ctxWith(api(false, false)), "p")).toBeUndefined();
    expect(helperAuthSessionId(ctxWith(api(true, false)), "p")).toBe("main-sid");
    expect(helperAuthSessionId(ctxWith(api(false, true)), "p")).toBe("main-sid");
  });

  test("missing or failing detection keeps the Main id", () => {
    // Older worker-thread proxy: pin/exactLabel/permits only.
    expect(helperAuthSessionId(ctxWith({ pin: () => true, exactLabel: () => undefined, permits: () => true }), "p")).toBe("main-sid");
    // isRestricted without any explicit-pin query.
    expect(helperAuthSessionId(ctxWith({ isRestricted: () => false }), "p")).toBe("main-sid");
    expect(helperAuthSessionId(ctxWith({ isRestricted: () => { throw new Error("rpc down"); }, isExplicit: () => false }), "p")).toBe("main-sid");
    expect(helperAuthSessionId(ctxWith({ isRestricted: () => false, isExplicit: () => { throw new Error("rpc down"); } }), "p")).toBe("main-sid");
    expect(helperAuthSessionId(ctxWith({ isRestricted: () => false, get: () => undefined, exactPin: () => { throw new Error("Cannot verify"); } }), "p")).toBe("main-sid");
    // Older local core: an exact pin whose row another process dropped is seen only by exactPin.
    expect(helperAuthSessionId(ctxWith({ isRestricted: () => false, get: () => undefined, exactPin: () => ({ exactLabel: "RIN" }) }), "p")).toBe("main-sid");
    expect(helperAuthSessionId(ctxWith({ isRestricted: () => false, get: () => ({ explicit: true }), exactPin: () => undefined }), "p")).toBe("main-sid");
    expect(helperAuthSessionId(ctxWith({ isRestricted: () => false, get: () => ({}), exactPin: () => undefined }), "p")).toBeUndefined();
    expect(helperAuthSessionId({ sessionManager: { getSessionId: () => "main-sid" }, modelRegistry: {} } as unknown as ExtensionContext, "p")).toBe("main-sid");
    expect(helperAuthSessionId(ctxWith(undefined), "p")).toBe("main-sid");
    const throwingBridge = ctxWith(undefined);
    Object.defineProperty((throwingBridge.modelRegistry as unknown as { authStorage: object }).authStorage, "sessions", { get() { throw new Error("rpc down"); } });
    expect(helperAuthSessionId(throwingBridge, "p")).toBe("main-sid");
  });

  test("real local AuthStorage: ordinary, warm, explicit, exact, restricted, per provider", async () => {
    const auth = await AuthStorage.create(join(tempDir(), "agent.db"));
    try {
      const oauth = (accountId: string) => ({ type: "oauth" as const, access: `a-${accountId}`, refresh: `r-${accountId}`, expires: Date.now() + 3_600_000, accountId });
      await auth.credentials.upsert("fakeprov", oauth("a1"));
      await auth.credentials.upsert("fakeprov", oauth("a2"));
      const [first, second] = auth.credentials.list("fakeprov").map(row => row.id);
      const sessions = auth.sessions as unknown as Record<string, unknown>;
      const hasPublicQueries = typeof sessions.isExplicit === "function";
      console.log(`real SessionsApi: isRestricted=${typeof sessions.isRestricted}, isExplicit=${typeof sessions.isExplicit}, get=${typeof sessions.get}, exactPin=${typeof sessions.exactPin}`);
      expect(typeof sessions.isRestricted).toBe("function");
      expect(hasPublicQueries || (typeof sessions.get === "function" && typeof sessions.exactPin === "function")).toBe(true);
      const ctx = (sessionId: string) => ({ sessionManager: { getSessionId: () => sessionId }, modelRegistry: { authStorage: auth } }) as unknown as ExtensionContext;

      expect(helperAuthSessionId(ctx("ordinary"), "fakeprov")).toBeUndefined();
      // An automatic (warm) affinity is not a user pin.
      expect(auth.sessions.pin("fakeprov", "warm", first!, { restoredAtMs: Date.now() })).toBe(true);
      expect(helperAuthSessionId(ctx("warm"), "fakeprov")).toBeUndefined();
      expect(auth.sessions.pin("fakeprov", "explicit", first!)).toBe(true);
      expect(helperAuthSessionId(ctx("explicit"), "fakeprov")).toBe("explicit");
      expect(helperAuthSessionId(ctx("explicit"), "otherprov")).toBeUndefined();
      expect(auth.sessions.pin("fakeprov", "exact", second!, { exactLabel: "RIN" })).toBe(true);
      expect(helperAuthSessionId(ctx("exact"), "fakeprov")).toBe("exact");
      auth.sessions.restrict("fakeprov", "restricted", ["account:a1"]);
      expect(helperAuthSessionId(ctx("restricted"), "fakeprov")).toBe("restricted");
      // Logging the exact account out clears the pin in the core itself, for Main as well.
      expect(await auth.credentials.removeById("fakeprov", second!)).toBe(true);
      expect(auth.sessions.exactLabel("fakeprov", "exact")).toBeUndefined();
    } finally {
      auth.close();
    }
  });
});

function fixture(provider: string, sessions: unknown) {
  const cwd = tempDir();
  const model = { id: "fake-m", name: "fake", api: API, provider, baseUrl: "http://127.0.0.1:1", reasoning: true, input: ["text"],
    identity: { class: "unknown" }, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 512,
    thinking: { mode: "effort", efforts: ["low", "medium"], defaultLevel: "medium" } };
  const sessionManager = SessionManager.inMemory(cwd);
  sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "request" }], timestamp: Date.now() });
  const authCalls: Array<string | undefined> = [];
  const ctx = {
    cwd, sessionManager, model,
    models: { current: () => ({ provider: "anthropic", id: "main" }), resolve: (selector: string) => selector.startsWith("@") || selector === `${provider}/fake-m` ? model : undefined },
    modelRegistry: {
      authStorage: { sessions },
      getApiKey: async (_model: unknown, sessionId?: string) => { authCalls.push(sessionId); return "key"; },
      resolver: (_model: unknown, sessionId?: string) => { authCalls.push(sessionId); return "key"; },
    },
    ui: { setWidget: () => {} },
  } as unknown as ExtensionContext;
  return { ctx, authCalls, mainSessionId: sessionManager.getSessionId() };
}

const signal = new AbortController().signal;
const roles = (modelRoles: Record<string, string>) => <T>(fn: () => Promise<T>) => withActiveSettings(Settings.isolated({ modelRoles }), fn);

const callers: Array<{ name: string; provider: string; auth: number; run: (ctx: ExtensionContext) => Promise<unknown>; ownRequestId?: true }> = [
  { name: "cross_review", provider: "anthropic", auth: 2, run: ctx => roles({ crossReviewAnthropic: "anthropic/fake-m" })(() => completeReviewer("anthropic", "diff", ctx, signal)) },
  { name: "skim", provider: "fakeprov", auth: 2, run: ctx => roles({ skim: "fakeprov/fake-m" })(() => callModel("prompt", ctx, signal, ROLE_PRIMARY)) },
  { name: "consult", provider: "fakeprov", auth: 2, run: ctx => consultModel({ model: "fakeprov/fake-m", question: "q" }, ctx, signal) },
  { name: "prompt suggestion", provider: "openai-codex", auth: 2, run: ctx => roles({ promptSuggest: "openai-codex/fake-m:low" })(() => suggestNext("next", ctx, signal)) },
  { name: "interpreter", provider: "fakeprov", auth: 2, run: ctx => roles({ interpreter: "fakeprov/fake-m" })(() => interpret("translate", "korean-reply-translation", ctx, signal)) },
  { name: "preflight", provider: "openai", auth: 1, ownRequestId: true,
    run: ctx => roles({ preflightOpenAI: "openai/fake-m" })(() => createPreflightCheck({ on: () => {} } as unknown as ExtensionAPI).ask(ctx, "plan", "", 30_000)) },
];

describe("six helper call sites", () => {
  for (const caller of callers) {
    test(`${caller.name}: auth follows the session kind, the request keeps its own session id`, async () => {
      const cases = [
        { kind: "ordinary", sessions: { isRestricted: () => false, isExplicit: () => false }, keepsMain: false },
        { kind: "restricted", sessions: { isRestricted: (p: string) => p === caller.provider, isExplicit: () => false }, keepsMain: true },
        { kind: "explicit/exact", sessions: { isRestricted: () => false, isExplicit: (p: string) => p === caller.provider }, keepsMain: true },
        { kind: "pin on another provider", sessions: { isRestricted: () => false, isExplicit: (p: string) => p === "elsewhere" }, keepsMain: false },
        { kind: "detection unavailable", sessions: { pin: () => true, exactLabel: () => undefined }, keepsMain: true },
      ];
      for (const { kind, sessions, keepsMain } of cases) {
        const { ctx, authCalls, mainSessionId } = fixture(caller.provider, sessions);
        sentSessionId = "unset";
        await caller.run(ctx);
        expect({ kind, authCalls }).toEqual({ kind, authCalls: Array(caller.auth).fill(keepsMain ? mainSessionId : undefined) });
        if (caller.ownRequestId) expect(sentSessionId).not.toBe(mainSessionId);
        expect({ kind, sent: caller.ownRequestId ? typeof sentSessionId : sentSessionId })
          .toEqual({ kind, sent: caller.ownRequestId ? "string" : mainSessionId });
      }
    });
  }

  test("a restriction installed while the credential check awaits reaches the resolver", async () => {
    let restricted = false;
    const { ctx, authCalls, mainSessionId } = fixture("fakeprov", { isRestricted: () => restricted, isExplicit: () => false });
    const registry = ctx.modelRegistry as unknown as { getApiKey: (model: unknown, sessionId?: string) => Promise<string> };
    registry.getApiKey = async (_model, sessionId) => { authCalls.push(sessionId); await Bun.sleep(1); restricted = true; return "key"; };
    await consultModel({ model: "fakeprov/fake-m", question: "q" }, ctx, signal);
    expect(authCalls).toEqual([undefined, mainSessionId]);
  });
});
