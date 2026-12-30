// The web server's usage service reads account control from the current omp runtime on every
// request, never from a handle kept across invalidateOmpRuntime(), and a credential change made
// through it invalidates the runtime and the models cache in this process.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { getUsageService, readUsageSnapshot } = await import("./usage-runtime.ts");

function fakeRuntime(name, reloads) {
  return {
    agentDir: `/nonexistent/${name}`,
    authStorage: {
      reload: async () => { reloads.push(name); },
      credentials: { snapshot: () => ({ credentials: [] }) },
      blocks: { list: () => [] },
    },
    modelRegistry: { getProviderBaseUrl: () => undefined },
  };
}

test("each request rebuilds control from the current runtime; a credential change drops it", async (t) => {
  const saved = { runtime: globalThis.__ompRuntimePromise, models: globalThis.__ompModelsCacheState };
  const reloads = [];
  const usage = getUsageService();
  t.after(() => {
    // Other suites in this process load the same module without a runtime: leave it unbound.
    usage.useControlLoader(undefined);
    usage.onCredentialChange(undefined);
    globalThis.__ompRuntimePromise = saved.runtime;
    globalThis.__ompModelsCacheState = saved.models;
  });
  const readUsage = async () => ({ reports: [] });

  globalThis.__ompRuntimePromise = Promise.resolve(fakeRuntime("first", reloads));
  const first = await usage.handleUsageRequest({ method: "GET", url: new URL("http://127.0.0.1/usage?refresh=1") }, undefined, readUsage);
  assert.equal(first.status, 200);
  assert.deepEqual(reloads, ["first"]);

  // Something else in the server invalidated the runtime and a new one was built.
  globalThis.__ompRuntimePromise = Promise.resolve(fakeRuntime("second", reloads));
  const second = await usage.handleUsageRequest({ method: "GET", url: new URL("http://127.0.0.1/usage?refresh=1") }, undefined, readUsage);
  assert.equal(second.status, 200);
  assert.deepEqual(reloads, ["first", "second"], "the second request used the new runtime's storage");

  globalThis.__ompModelsCacheState = { entries: new Map([["k", {}]]), inFlight: new Map(), generation: 7 };
  const controls = { invalidate() {}, setDisabled: async (id, disabled) => ({ ok: true, credentialId: id, disabled }) };
  const origin = usage.usageCorsHeaders()["Access-Control-Allow-Origin"];
  const changed = await usage.handleUsageRequest({
    method: "POST", url: new URL("http://127.0.0.1/credential/3/disable"), origin, body: [],
  }, controls);
  assert.equal(changed.status, 200);
  assert.equal(globalThis.__ompRuntimePromise, undefined, "the runtime is invalidated after a credential change");
  assert.equal(globalThis.__ompModelsCacheState.generation, 8, "the models cache is invalidated too");
  assert.equal(globalThis.__ompModelsCacheState.entries.size, 0);
});

test("the in-process reader returns only the current runtime's accounts, including during an older read", async (t) => {
  const saved = { runtime: globalThis.__ompRuntimePromise };
  t.after(() => {
    const usage = getUsageService();
    usage.useControlLoader(undefined);
    usage.onCredentialChange(undefined);
    globalThis.__ompRuntimePromise = saved.runtime;
  });
  const provider = "openai-codex";
  const select = (id, beforeRead) => {
    const runtime = fakeRuntime("reader", []);
    runtime.authStorage.credentials.snapshot = () => ({
      credentials: [{ id, provider, credential: { type: "oauth" } }],
    });
    runtime.authStorage.usage = {
      providerFor: name => name === provider,
      reports: async () => {
        await beforeRead?.();
        return [{ provider, metadata: { localCredentialId: id }, limits: [{ id: "7d", amount: { used: id } }] }];
      },
    };
    globalThis.__ompRuntimePromise = Promise.resolve(runtime);
  };
  const read = async () => {
    const result = await readUsageSnapshot();
    assert.equal(result.status, 200);
    const { reports, stale } = JSON.parse(result.body);
    return { rows: reports.map(row => [row.credentialId, row.limits[0]?.amount.used]), stale };
  };
  select(1);
  assert.deepEqual(await read(), { rows: [[1, 1]], stale: undefined });
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  select(2, () => { started.resolve(); return release.promise; });
  const delayed = read();
  await started.promise;
  select(3);
  const current = { rows: [[3, 3]], stale: undefined };
  assert.deepEqual(await read(), current);
  release.resolve();
  assert.deepEqual(await delayed, current);
  assert.deepEqual(await read(), current);
  select(4, () => { throw new Error("provider offline"); });
  assert.deepEqual(await read(), { rows: [[4, undefined]], stale: true });
});

test("requests copied into a forked session are billed once, also after the original is deleted", async (t) => {
  const { createCreditsService } = await import("./usage-service.mjs");
  const dir = mkdtempSync(join(tmpdir(), "cuelo-credits-fork-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sessions = join(dir, "sessions", "-w-");
  mkdirSync(sessions, { recursive: true });
  const at = new Date(Date.now() - 3_600_000).toISOString();
  const usage = { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, credentialKind: "api-key", cost: { input: 1, output: 0.5, cacheRead: 0, cacheWrite: 0 } };
  const request = (id) => JSON.stringify({ type: "message", id, timestamp: at, message: { role: "assistant", provider: "anthropic", model: "claude-x", usage } });
  const original = join(sessions, "original.jsonl");
  writeFileSync(original, `${request("a1")}\n`);
  // A fork copies the parent's entries verbatim and then appends its own.
  writeFileSync(join(sessions, "fork.jsonl"), `${request("a1")}\n${request("b2")}\n`);
  const service = createCreditsService({ agentDir: () => dir, settingsFile: () => join(dir, "cuelo-api-credits.json") });
  const read = async () => {
    const { anthropic } = await service.snapshot({ refresh: true });
    return [anthropic.rows[0].requests, anthropic.spentUsd, anthropic.status];
  };
  assert.deepEqual(await read(), [2, 3, "ok"]);
  rmSync(original);
  assert.deepEqual(await read(), [2, 3, "ok"], "the surviving copy still counts");
});
