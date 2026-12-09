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
