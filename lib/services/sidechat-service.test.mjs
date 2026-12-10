// The web server's side chat syncs the copy's model from the live session in-process.
// Before stage 1 it fetched http://127.0.0.1:30141/api/agent/<id>, which CUELO_PASSWORD answers with 401,
// so the copy silently stayed on the exhausted default model.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

const SESSION_ID = "0199a000-1111-4222-8333-444444444444";

function fakeSdk(log) {
  return {
    SessionManager: { open: async (copyPath) => ({ copyPath }) },
    AgentRegistry: class {},
    createAgentSession: async ({ sessionManager }) => {
      log.copies.push(sessionManager.copyPath);
      const session = {
        model: { provider: "fixture", id: "default-exhausted" },
        modelRegistry: { find: (provider, id) => ({ provider, id }), authStorage: { close: () => { log.order.push("auth closed"); } } },
        setModel: async (model) => {
          log.setModel.push(`${model.provider}/${model.id}`);
          session.model = model;
        },
        runEphemeralTurn: async ({ onTextDelta }) => {
          log.turnModel.push(`${session.model.provider}/${session.model.id}`);
          onTextDelta("hi");
          return { replyText: "hi" };
        },
        dispose: async () => { log.disposed += 1; log.order.push("disposed"); },
      };
      return { session };
    },
  };
}

async function readAll(response) {
  return (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
}

test("model sync reads the live session in-process and works under password lock", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "cuelo-sidechat-"));
  const saved = { HOME: process.env.HOME, CUELO_PASSWORD: process.env.CUELO_PASSWORD, fetch: globalThis.fetch, sessions: globalThis.__ompSessions };
  t.after(() => {
    process.env.HOME = saved.HOME;
    if (saved.CUELO_PASSWORD === undefined) delete process.env.CUELO_PASSWORD;
    else process.env.CUELO_PASSWORD = saved.CUELO_PASSWORD;
    globalThis.fetch = saved.fetch;
    globalThis.__ompSessions = saved.sessions;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  process.env.CUELO_PASSWORD = "locked";
  const fetched = [];
  globalThis.fetch = async (input) => {
    fetched.push(`${String(input?.url ?? input)}\n${new Error().stack}`);
    return new Response("Unauthorized", { status: 401 });
  };
  // The live session the web server holds: it already fell back to another model.
  globalThis.__ompSessions = new Map([[SESSION_ID, {
    isAlive: () => true,
    send: async (command) => {
      assert.deepEqual(command, { type: "get_state" });
      return { model: { provider: "fixture", id: "live-fallback" } };
    },
  }]]);

  const dir = join(home, ".omp", "agent", "sessions", "-tmp-project");
  mkdirSync(dir, { recursive: true });
  const sessionPath = join(dir, `2026-12-09T00-00-00-000Z_${SESSION_ID}.jsonl`);
  writeFileSync(sessionPath, JSON.stringify({ type: "session", id: SESSION_ID, cwd: home }) + "\n");

  const { createSidechatService } = await import("./sidechat-service.mjs");
  const { readLiveSessionModel } = await import("./sidechat-runtime.ts");
  const log = { copies: [], setModel: [], turnModel: [], disposed: 0, order: [] };
  const service = createSidechatService({ sdk: fakeSdk(log), readLiveModel: readLiveSessionModel, sessionsRoot: join(home, ".omp", "agent", "sessions") });

  const response = await service.handleAsk(JSON.stringify({ sessionPath, question: "status?" }), new AbortController().signal);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/x-ndjson; charset=utf-8");
  assert.deepEqual(await readAll(response), [{ t: "d", v: "hi" }, { t: "done", v: "hi" }]);
  assert.deepEqual(log.setModel, ["fixture/live-fallback"]);
  assert.deepEqual(log.turnModel, ["fixture/live-fallback"], "the turn ran on the live model, not the exhausted default");
  assert.deepEqual(fetched, [], "no loopback HTTP request is made");
  assert.match(log.copies[0], new RegExp(`-${process.pid}\\.jsonl$`), "the temp copy name carries this process id");
  assert.deepEqual(readdirSync(join(tmpdir(), "omp-btw")).filter((name) => name === basename(log.copies[0])).length, 1);

  service.sweepIdle(Date.now() + 16 * 60_000);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(log.disposed, 1, "the idle sweep disposes the cached copy");
  assert.equal(service.cacheSize(), 0);
  assert.deepEqual(log.order, ["disposed", "auth closed"], "the copy's own auth store closes after the session is disposed");
});

test("a live-model read that hangs or a stopped session keeps the copy's model", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "cuelo-sidechat-"));
  const savedHome = process.env.HOME;
  t.after(() => {
    process.env.HOME = savedHome;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  const dir = join(home, ".omp", "agent", "sessions", "-tmp-project");
  mkdirSync(dir, { recursive: true });
  const sessionPath = join(dir, `2026-12-09T00-00-00-000Z_${SESSION_ID}.jsonl`);
  writeFileSync(sessionPath, JSON.stringify({ type: "session", id: SESSION_ID, cwd: home }) + "\n");
  const { createSidechatService } = await import("./sidechat-service.mjs");
  const { readLiveSessionModel } = await import("./sidechat-runtime.ts");

  const savedSessions = globalThis.__ompSessions;
  globalThis.__ompSessions = new Map();
  t.after(() => { globalThis.__ompSessions = savedSessions; });
  assert.equal(await readLiveSessionModel(SESSION_ID), undefined, "no live session, no model");

  const log = { copies: [], setModel: [], turnModel: [], disposed: 0, order: [] };
  const service = createSidechatService({ sdk: fakeSdk(log), readLiveModel: () => new Promise(() => {}), sessionsRoot: join(home, ".omp", "agent", "sessions") });
  const started = Date.now();
  const response = await service.handleAsk(JSON.stringify({ sessionPath, question: "q" }), new AbortController().signal);
  await readAll(response);
  assert.ok(Date.now() - started < 4500, "the read is bounded");
  assert.deepEqual(log.setModel, []);
  assert.deepEqual(log.turnModel, ["fixture/default-exhausted"]);
  service.sweepIdle(Date.now() + 16 * 60_000);
});

// Store-boundary check with the real auth store: the side chat copy shares the main session's id, so a
// usage-limit fallback inside the copy used to rewrite the main session's saved account pin
// (`session:sticky:anthropic:<id>` in agent.db). A restarted main then picked the other account once the
// limit block expired. The fake createAgentSession opens its store the way the SDK does for the options
// the side chat passes.
for (const mode of ["auto", "explicit"]) {
  test(`a side chat account fallback leaves the main session's ${mode} account pin row intact`, async (t) => {
    const home = mkdtempSync(join(tmpdir(), "cuelo-sidechat-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const { AuthStorage } = await import("@oh-my-pi/pi-ai");
    const { Database } = await import("bun:sqlite");
    const { createSidechatService } = await import("./sidechat-service.mjs");

    const dbPath = join(home, "agent.db");
    const oauth = (letter, n) => ({ type: "oauth", access: `sk-ant-oat01-FAKE-${letter}`, refresh: `rt-${letter}`, expires: Date.now() + 30 * 864e5, accountId: `0000000${n}`, email: `${letter}@x.test` });
    const rowKey = `session:sticky:anthropic:${SESSION_ID}`;
    const readRow = () => {
      const db = new Database(dbPath);
      try { return db.query("SELECT value FROM cache WHERE key = ?").get(rowKey)?.value; } finally { db.close(); }
    };
    const open = async (options) => { const store = await AuthStorage.create(dbPath, options); await store.credentials.reload(); return store; };
    const keyName = (key) => (key?.endsWith("-A") ? "A" : key?.endsWith("-B") ? "B" : String(key));

    // The main session pins A automatically, or B explicitly (what `/session pin` does).
    const main = await open();
    await main.credentials.set("anthropic", [oauth("A", 1), oauth("B", 2)]);
    await main.credentials.reload();
    const ids = Object.fromEntries(main.credentials.entries("anthropic").map((e) => [e.credential.access.endsWith("-A") ? "A" : "B", e.id]));
    if (mode === "auto") main.sessions.pin("anthropic", SESSION_ID, ids.A, { restoredAtMs: Date.now() });
    else main.sessions.pin("anthropic", SESSION_ID, ids.B);
    const pinnedRow = readRow();
    const pinned = JSON.parse(pinnedRow);
    assert.equal(pinned.credentialId, mode === "auto" ? ids.A : ids.B);
    assert.equal(pinned.explicit === true, mode === "explicit");

    // The copy: its own store on the same agent.db, the main's session id, one usage-limit fallback.
    let copyStore;
    const seen = {};
    const sdk = {
      SessionManager: { open: async () => ({}) },
      AgentRegistry: class {},
      createAgentSession: async (options) => {
        copyStore = await open({ persistSessionPins: options.persistCredentialPins !== false });
        const session = {
          model: { provider: "anthropic", id: "fixture" },
          modelRegistry: { find: () => undefined, authStorage: copyStore },
          dispose: async () => {},
          runEphemeralTurn: async ({ onTextDelta }) => {
            const first = await copyStore.keys.get("anthropic", SESSION_ID);
            const rotation = await copyStore.limits.rotate("anthropic", SESSION_ID, {
              error: Object.assign(new Error("429 You have reached your usage limit for this account."), { status: 429 }),
              apiKey: first, waitForSibling: false,
            });
            assert.equal(rotation.switched, true);
            seen.first = keyName(first);
            seen.second = keyName(await copyStore.keys.get("anthropic", SESSION_ID));
            onTextDelta("hi");
            return { replyText: "hi" };
          },
        };
        return { session };
      },
    };
    const root = join(home, "sessions");
    const dir = join(root, "-tmp-project");
    mkdirSync(dir, { recursive: true });
    const sessionPath = join(dir, `2026-12-09T00-00-00-000Z_${SESSION_ID}.jsonl`);
    writeFileSync(sessionPath, JSON.stringify({ type: "session", id: SESSION_ID, cwd: home }) + "\n");
    const service = createSidechatService({ sdk, sessionsRoot: root });
    const response = await service.handleAsk(JSON.stringify({ sessionPath, question: "q" }), new AbortController().signal);
    assert.deepEqual(await readAll(response), [{ t: "d", v: "hi" }, { t: "done", v: "hi" }]);

    // The copy really fell back, and its own pin follows the fallback.
    assert.deepEqual(seen, mode === "auto" ? { first: "A", second: "B" } : { first: "B", second: "A" });
    assert.equal(copyStore.sessions.get("anthropic", SESSION_ID).credentialId, mode === "auto" ? ids.B : ids.A);
    // The main session's saved pin is what it was before the side chat ran.
    assert.equal(readRow(), pinnedRow);

    // A restarted main reads the row after the limit block expired and still picks its own account.
    const db = new Database(dbPath);
    db.run("DELETE FROM auth_credential_blocks");
    db.close();
    main.close();
    service.sweepIdle(Date.now() + 16 * 60_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const restarted = await open();
    t.after(() => restarted.close());
    assert.equal(keyName(await restarted.keys.get("anthropic", SESSION_ID)), mode === "auto" ? "A" : "B");
  });
}
