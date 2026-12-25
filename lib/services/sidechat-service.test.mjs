// The web server's side chat syncs the copy's model from the live session in-process.
// Before stage 1 it fetched http://127.0.0.1:30141/api/agent/<id>, which CUELO_PASSWORD answers with 401,
// so the copy silently stayed on the exhausted default model.
import assert from "node:assert/strict";
import fs, { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

async function sessionFixture(t, configure, readLiveModel) {
  const home = mkdtempSync(join(tmpdir(), "cuelo-sidechat-race-"));
  const root = join(home, "sessions");
  mkdirSync(root);
  const file = join(root, "session.jsonl");
  writeFileSync(file, JSON.stringify({ type: "session", id: SESSION_ID, cwd: home }) + "\n");
  const log = { copies: [], setModel: [], turnModel: [], disposed: 0, order: [] };
  const sdk = fakeSdk(log);
  configure?.(sdk, log);
  const { createSidechatService } = await import("./sidechat-service.mjs");
  const service = createSidechatService({ sdk, sessionsRoot: root, readLiveModel });
  const ask = (sessionPath = file) => service.handleAsk(JSON.stringify({ sessionPath, question: "q" }), new AbortController().signal);
  t.after(() => {
    service.sweepIdle(Infinity);
    rmSync(home, { recursive: true, force: true });
  });
  return { home, root, file, log, service, ask };
}

test("side chat rejects symlink escapes and non-files before opening the SDK", async (t) => {
  const { home, root, log, ask } = await sessionFixture(t);
  const outside = join(home, "sessions-other");
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.jsonl"), "{}\n");
  symlinkSync(outside, join(root, "escape"), "junction");
  mkdirSync(join(root, "folder.jsonl"));
  for (const file of [join(root, "escape", "secret.jsonl"), join(root, "folder.jsonl"), join(outside, "secret.jsonl")]) {
    assert.equal((await ask(file)).status, 400);
  }
  assert.deepEqual(log.copies, []);
});

test("in-root aliases share one snapshot but keep the requested filename as the session ID fallback", async (t) => {
  const lookups = [];
  const { file, root, ask, log } = await sessionFixture(t, undefined, async (id) => { lookups.push(id); });
  writeFileSync(file, "{}\n");
  const alias = join(root, `chat_${SESSION_ID}.jsonl`);
  symlinkSync(file, alias);
  for (const name of [file, alias]) assert.equal((await readAll(await ask(name))).at(-1).t, "done");
  assert.equal(log.copies.length, 1);
  assert.deepEqual(lookups, [SESSION_ID]);
});

test("header cwd and session ID come from the head of a large copy; the ID scan keeps its 16384-char window", async (t) => {
  const lookups = [];
  const cwds = [];
  const { home, file, root, ask } = await sessionFixture(t, (sdk) => {
    const create = sdk.createAgentSession;
    sdk.createAgentSession = async (args) => { cwds.push(args.cwd); return create(args); };
  }, async (id) => { lookups.push(id); });
  const body = (JSON.stringify({ type: "message", text: "한글 본문 ".repeat(2000) }) + "\n").repeat(40);
  appendFileSync(file, body);
  assert.equal((await readAll(await ask())).at(-1).t, "done");

  // A session entry past the scan window is not a header: the requested filename supplies the ID.
  const late = join(root, `late_${SESSION_ID.replace(/0199/, "0299")}.jsonl`);
  writeFileSync(late, "\n".repeat(16384) + JSON.stringify({ type: "session", id: SESSION_ID, cwd: home }) + "\n" + body);
  assert.equal((await readAll(await ask(late))).at(-1).t, "done");

  assert.deepEqual(cwds, [home, undefined]);
  assert.deepEqual(lookups, [SESSION_ID, SESSION_ID.replace(/0199/, "0299")]);
});

test("a valid header line over 64 KiB still supplies the cwd, even when reads come back short", async (t) => {
  const lookups = [];
  const cwds = [];
  const { home, root, ask } = await sessionFixture(t, (sdk) => {
    const create = sdk.createAgentSession;
    sdk.createAgentSession = async (args) => { cwds.push(args.cwd); return create(args); };
  }, async (id) => { lookups.push(id); });
  const fallbackId = SESSION_ID.replace(/0199/, "0399");
  const big = join(root, `big_${fallbackId}.jsonl`);
  writeFileSync(big, JSON.stringify({ type: "session", id: SESSION_ID, cwd: home, pad: "é".repeat(80_000) }) + "\n" + "{}\n".repeat(50_000));
  const readSync = fs.readSync;
  fs.readSync = (fd, buffer, offset, length, position) => readSync(fd, buffer, offset, Math.min(length, 4096), position);
  try {
    assert.equal((await readAll(await ask(big))).at(-1).t, "done");
  } finally {
    fs.readSync = readSync;
  }
  assert.deepEqual(cwds, [home]);
  // The ID scan keeps its 16384-char window, which cuts this header, so the filename supplies the ID as before.
  assert.deepEqual(lookups, [fallbackId]);
});

test("a symlink swap during refresh cannot redirect the session snapshot", async (t) => {
  const { file, home, ask, log } = await sessionFixture(t, (sdk) => {
    const create = sdk.createAgentSession;
    sdk.createAgentSession = async (args) => {
      const { session } = await create(args);
      session.dispose = async () => {
        renameSync(file, `${file}.old`);
        symlinkSync(join(home, "outside.jsonl"), file);
      };
      return { session };
    };
  });
  writeFileSync(join(home, "outside.jsonl"), "outside\n");
  assert.equal((await readAll(await ask())).at(-1).t, "done");
  appendFileSync(file, "{}\n");
  assert.equal((await ask()).status, 500);
  assert.equal(log.copies.length, 1);
  assert.equal((await ask()).status, 400);
});

test("failed shared load closes its manager, removes its copy and lets the next ask retry", async (t) => {
  const closed = [];
  let attempts = 0;
  const { service, ask } = await sessionFixture(t, (sdk) => {
    const create = sdk.createAgentSession;
    sdk.SessionManager.open = async (copyPath) => ({
      copyPath, close: () => { closed.push(copyPath); throw Error("close failed"); },
    });
    sdk.createAgentSession = async (args) => {
      if (++attempts === 1) throw Error("load failed");
      return create(args);
    };
  });
  const responses = await Promise.all([ask(), ask()]);
  assert.deepEqual(responses.map((response) => response.status), [500, 500]);
  for (const response of responses) assert.deepEqual(await response.json(), { error: "session load failed: load failed" });
  assert.equal(attempts, 1);
  assert.equal(closed.length, 1);
  assert.equal(existsSync(closed[0]), false);
  assert.equal(service.cacheSize(), 0);
  assert.equal((await readAll(await ask())).at(-1).t, "done");
  assert.equal(attempts, 2);
});

for (const reason of ["idle sweep", "main session refresh"]) {
  test(`${reason} retires a streaming snapshot only after its shared turns finish`, async (t) => {
    const start = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const { file, log, service, ask } = await sessionFixture(t, (sdk, events) => {
      const create = sdk.createAgentSession;
      sdk.createAgentSession = async (args) => {
        const { session } = await create(args);
        const run = session.runEphemeralTurn;
        if (events.copies.length === 1) {
          session.runEphemeralTurn = async (turn) => {
            const result = await run(turn);
            start.resolve();
            await resume.promise;
            return result;
          };
        }
        return { session };
      };
    });
    t.after(() => resume.resolve());
    const [first, second] = await Promise.all([ask(), ask()]);
    await start.promise;
    assert.equal(log.copies.length, 1);
    assert.equal(log.turnModel.length, 1, "a second turn cannot change the streaming turn's model");
    if (reason === "idle sweep") service.sweepIdle(Infinity);
    else appendFileSync(file, '{"type":"message"}\n');
    const fresh = await readAll(await ask());
    assert.equal(fresh.at(-1).t, "done");
    assert.equal(new Set(log.copies).size, 2);
    assert.equal(log.disposed, 0);
    assert.ok(log.copies.every((copy) => existsSync(copy)));
    resume.resolve();
    for (const response of [first, second]) assert.deepEqual(await readAll(response), [{ t: "d", v: "hi" }, { t: "done", v: "hi" }]);
    assert.deepEqual(log.order, ["disposed", "auth closed"]);
    assert.equal(existsSync(log.copies[0]), false);
    assert.equal(existsSync(log.copies[1]), true);
    assert.equal(service.cacheSize(), 1);
  });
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
  test(`a side chat usage limit leaves the main session's ${mode} account pin row intact`, async (t) => {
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

    // The copy: its own store on the same agent.db, the main's session id, one usage limit.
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
            assert.equal(rotation.switched, mode === "auto");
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
    const events = await readAll(response);
    if (mode === "auto") {
      assert.deepEqual(events, [{ t: "d", v: "hi" }, { t: "done", v: "hi" }]);
      assert.deepEqual(seen, { first: "A", second: "B" });
    } else {
      assert.deepEqual(events, [{ t: "err", v: "Pinned OAuth account unavailable" }]);
      assert.deepEqual(seen, { first: "B" });
    }
    assert.equal(copyStore.sessions.get("anthropic", SESSION_ID).credentialId, ids.B);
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

test("after a provider failure the next ask returns to the copy's own model", async (t) => {
  let outage = true;
  let fallbackSdk;
  const { home, root, file, log } = await sessionFixture(t, (sdk, events) => {
    fallbackSdk = sdk;
    const create = sdk.createAgentSession;
    sdk.createAgentSession = async (args) => {
      assert.equal(args.bindProcessState, false, "the copy never takes over the main sessions' process state");
      const { session } = await create(args);
      const run = session.runEphemeralTurn;
      session.runEphemeralTurn = async (turn) => {
        if (outage && session.model.id === "default-exhausted") {
          events.turnModel.push("failed");
          throw Object.assign(new Error("429"), { status: 429 });
        }
        return run(turn);
      };
      return { session };
    };
  });
  // The config folder is read when the module loads: load a fresh instance against the fixture's own.
  const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = home;
  t.after(() => {
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  });
  writeFileSync(join(home, "config.yml"), "retry:\n  fallbackChains:\n    default:\n      - fixture/backup\n");
  const { createSidechatService } = await import("./sidechat-service.mjs?own-config");
  const service = createSidechatService({ sdk: fallbackSdk, sessionsRoot: root });
  t.after(() => service.sweepIdle(Infinity));
  const ask = () => service.handleAsk(JSON.stringify({ sessionPath: file, question: "q" }), new AbortController().signal);
  const first = await readAll(await ask());
  assert.deepEqual(first[0], { t: "m", v: "fixture/backup" });
  outage = false;
  const second = await readAll(await ask());
  assert.deepEqual(second[0], { t: "m", v: "fixture/default-exhausted" });
  assert.equal(log.turnModel.at(-1), "fixture/default-exhausted");
});
