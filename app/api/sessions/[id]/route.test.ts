import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { SessionManager } from "@oh-my-pi/pi-coding-agent";
import { AgentSessionWrapper } from "../../../../lib/rpc-manager";
import { cacheSessionPath } from "../../../../lib/session-reader";
import { LARGE_SESSION_FILE_BYTES, sessionResponseCache } from "../../../../lib/session-response-cache";
import { DELETE, GET, PATCH } from "./route";

type WrapperInner = ConstructorParameters<typeof AgentSessionWrapper>[0];
type SessionsRegistry = typeof globalThis.__ompSessions;

const previousRegistry = globalThis.__ompSessions;
const dirs: string[] = [];

afterEach(() => {
  globalThis.__ompSessions = previousRegistry;
  sessionResponseCache.clear();
});

afterAll(async () => {
  await Promise.all(dirs.map((dir) => fs.promises.rm(dir, { recursive: true, force: true })));
});

function patch(id: string, body: unknown) {
  return PATCH(
    new Request(`http://127.0.0.1:30141/api/sessions/${id}`, {
      method: "PATCH",
      headers: { host: "127.0.0.1:30141", "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
}

function get(id: string, query = "", headers: Record<string, string> = {}) {
  return GET(
    new Request(`http://127.0.0.1:30141/api/sessions/${id}${query}`, { headers: { host: "127.0.0.1:30141", ...headers } }),
    { params: Promise.resolve({ id }) },
  );
}

const userLine = (id: string, parentId: string | null, text: string) =>
  JSON.stringify({ type: "message", id, parentId, timestamp: "2026-09-12T00:00:01.000Z", message: { role: "user", content: text, timestamp: 1 } });

/** A stopped session file just over the cache threshold. */
async function writeLargeSession(prefix: string) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  const id = `${prefix}${process.pid}`;
  const filePath = path.join(dir, `${id}.jsonl`);
  const lines = [JSON.stringify({ type: "session", version: 3, id, cwd: dir, timestamp: "2026-09-12T00:00:00.000Z" })];
  const text = "긴 대화 ".repeat(2000);
  let bytes = 0;
  for (let index = 0; bytes < LARGE_SESSION_FILE_BYTES; index += 1) {
    const line = userLine(`u${index}`, index === 0 ? null : `u${index - 1}`, `${index} ${text}`);
    bytes += Buffer.byteLength(line) + 1;
    lines.push(line);
  }
  await fs.promises.writeFile(filePath, `${lines.join("\n")}\n`, "utf8");
  expect((await fs.promises.stat(filePath)).size).toBeGreaterThanOrEqual(LARGE_SESSION_FILE_BYTES);
  cacheSessionPath(id, filePath);
  globalThis.__ompSessions = new Map();
  return { id, filePath, lastId: `u${lines.length - 2}` };
}

test("a stopped large session's detail is rebuilt only when its file or flags change", async () => {
  const { id, filePath, lastId } = await writeLargeSession("cuelo-detail-cache-");
  const open = spyOn(SessionManager, "open");
  try {
    const switchQuery = "?deferThinking&deferMedia&omitBashTrace=1";
    const first = await get(id, switchQuery);
    expect(first.status).toBe(200);
    const body = await first.json() as { context: { messages: unknown[] }; info: { name?: string; messageCount: number } };
    expect(open).toHaveBeenCalledTimes(1);

    // Same file bytes and flags: served without opening the session again, gzip included.
    const gzipped = await get(id, switchQuery, { "accept-encoding": "gzip" });
    expect(gzipped.headers.get("content-encoding")).toBe("gzip");
    expect(gzipped.headers.get("vary")).toBe("Accept-Encoding");
    expect(JSON.parse(gunzipSync(new Uint8Array(await gzipped.arrayBuffer())).toString("utf8"))).toEqual(body);
    expect(await (await get(id, switchQuery)).json()).toEqual(body);
    expect(open).toHaveBeenCalledTimes(1);

    // Other flags project a different body.
    expect((await get(id)).status).toBe(200);
    expect(open).toHaveBeenCalledTimes(2);
    expect(sessionResponseCache.size).toBe(2);

    // A write to the file, from any writer, retires the cached body.
    await fs.promises.appendFile(filePath, `${userLine("tail", lastId, "appended")}\n`);
    const appended = await (await get(id, switchQuery)).json() as typeof body;
    expect(open).toHaveBeenCalledTimes(3);
    expect(appended.info.messageCount).toBe(body.info.messageCount + 1);

    // A rename drops every variant at once, and the next read shows it.
    expect((await patch(id, { name: "Renamed" })).status).toBe(200);
    expect(sessionResponseCache.size).toBe(0);
    const renamed = await (await get(id, switchQuery)).json() as typeof body;
    expect(renamed.info.name).toBe("Renamed");
  } finally {
    open.mockRestore();
  }
});

test("a stopped session's brief view prepares the full output for the same version and flags", async () => {
  const { id, filePath, lastId } = await writeLargeSession("cuelo-brief-");
  const query = "?deferThinking=1&deferMedia=1&omitBashTrace=1";
  const output = "whole result ".repeat(500);
  const tool = { type: "message", id: "tool", parentId: lastId, timestamp: "2026-09-12T00:00:02.000Z",
    message: { role: "toolResult", toolCallId: "b", toolName: "bash", content: [{ type: "text", text: output }], details: { trace: "trace", exitCode: 0 } } };
  const tail = Array.from({ length: 40 }, (_, i) => userLine(`tail${i}`, i ? `tail${i - 1}` : "tool", `${i}`));
  await fs.promises.appendFile(filePath, [JSON.stringify(tool), ...tail, ""].join("\n"));
  const open = spyOn(SessionManager, "open");
  try {
    const brief = await get(id, `${query}&brief=1`);
    const data = await brief.json() as { context: { brief?: boolean; messages: unknown[] } };
    expect(data.context.brief).toBe(true);
    expect(JSON.stringify(data)).not.toContain(output);
    const full = await get(id, query, { "if-none-match": brief.headers.get("etag")! });
    expect(full.status).toBe(200);
    const restored = await full.json() as typeof data;
    expect(restored.context.brief).toBeUndefined();
    expect(restored.context.messages.at(-41)).toEqual({ ...tool.message, details: { exitCode: 0 } });
    expect(open).toHaveBeenCalledTimes(1);
    expect((await get(id, query, { "if-none-match": full.headers.get("etag")! })).status).toBe(304);
    await fs.promises.appendFile(filePath, `${userLine("last", "tail39", "newer")}\n`);
    const changed = await get(id, query);
    expect((await changed.json() as { leafId: string }).leafId).toBe("last");
  } finally {
    open.mockRestore();
  }
});

test("an unchanged stopped session is confirmed without a body, and any real difference is sent in full", async () => {
  const query = "?deferThinking=1&deferMedia=1&omitBashTrace=1";
  const thinking = (parentId: string, text: string) => `${JSON.stringify({
    type: "message", id: "think", parentId, timestamp: "2026-09-12T00:00:03.000Z",
    message: { role: "assistant", content: [{ type: "thinking", thinking: text }, { type: "text", text: "done" }], provider: "p", model: "m", stopReason: "stop", timestamp: 3 },
  })}\n`;
  const large = await writeLargeSession("cuelo-detail-tag-");
  const small = { id: `cuelo-detail-tag-small-${process.pid}`, filePath: `${large.filePath}.small.jsonl`, lastId: "u0" };
  await fs.promises.writeFile(small.filePath, `${JSON.stringify({ type: "session", version: 3, id: small.id, cwd: "/tmp", timestamp: "2026-09-12T00:00:00.000Z" })}\n${userLine("u0", null, "short")}\n`);
  cacheSessionPath(small.id, small.filePath);
  for (const { id, filePath, lastId } of [large, small]) {
    await fs.promises.appendFile(filePath, thinking(lastId, "x".repeat(4000)));
    const ask = (etag: string | null, q = query) => get(id, q, { "accept-encoding": "gzip", ...(etag ? { "if-none-match": etag } : {}) });
    const first = await ask(null);
    const tag = first.headers.get("etag");
    expect(first.status).toBe(200);
    expect(tag).toBeTruthy();
    expect(first.headers.get("cache-control")).toBe("no-store");

    const same = await ask(tag);
    expect(same.status).toBe(304);
    expect((await same.arrayBuffer()).byteLength).toBe(0);
    // Losing the server's memory (restart, eviction) rebuilds the same body, which still matches.
    sessionResponseCache.clear();
    expect((await ask(tag)).status).toBe(304);
    // Another projection and an unknown tag are different bodies.
    expect((await ask(tag, "?deferMedia=1&omitBashTrace=1")).status).toBe(200);
    expect((await ask('W/"other"')).status).toBe(200);

    // A same-size rewrite in place, then an append.
    const text = await fs.promises.readFile(filePath, "utf8");
    await fs.promises.writeFile(filePath, text.replace('"text":"done"', '"text":"gone"'));
    const rewritten = await ask(tag);
    expect(rewritten.status).toBe(200);
    const nextTag = rewritten.headers.get("etag");
    expect(nextTag).not.toBe(tag);
    await fs.promises.appendFile(filePath, `${userLine("tail", "think", "appended")}\n`);
    expect((await ask(nextTag)).status).toBe(200);
  }
});

test("a body missing usage because the model catalog failed is not kept", async () => {
  const { id, filePath, lastId } = await writeLargeSession("cuelo-detail-catalog-");
  await fs.promises.appendFile(filePath, `${JSON.stringify({ type: "model_change", id: "m1", parentId: lastId, timestamp: "2026-09-12T00:00:02.000Z", model: "anthropic/main-model" })}\n`);
  const saved = globalThis.__ompRuntimePromise;
  let catalogUp = false;
  globalThis.__ompRuntimePromise = Promise.resolve({ modelRegistry: {
    find: () => {
      if (!catalogUp) throw new Error("catalog unavailable");
      return { api: "openai-completions", provider: "anthropic", id: "main-model", contextWindow: 1000, input: ["text"], reasoning: false, maxTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    },
  } } as never);
  try {
    expect((await get(id)).status).toBe(200);
    expect(sessionResponseCache.size).toBe(0);
    catalogUp = true;
    expect((await get(id)).status).toBe(200);
    expect(sessionResponseCache.size).toBe(1);
  } finally {
    globalThis.__ompRuntimePromise = saved;
  }
});

test("a body built while the file was written is answered but not kept", async () => {
  const { id, filePath, lastId } = await writeLargeSession("cuelo-detail-race-");
  const original = SessionManager.prototype.getSessionName;
  const name = spyOn(SessionManager.prototype, "getSessionName").mockImplementation(function (this: SessionManager) {
    fs.appendFileSync(filePath, `${userLine("during", lastId, "written mid-build")}\n`);
    return original.call(this);
  });
  try {
    expect((await get(id)).status).toBe(200);
    expect(name).toHaveBeenCalled();
    expect(sessionResponseCache.size).toBe(0);
  } finally {
    name.mockRestore();
  }
  expect((await get(id)).status).toBe(200);
  expect(sessionResponseCache.size).toBe(1);
});

test("deleting a session drops its cached detail", async () => {
  const { id, filePath } = await writeLargeSession("cuelo-detail-delete-");
  expect((await get(id)).status).toBe(200);
  expect(sessionResponseCache.size).toBe(1);
  const response = await DELETE(
    new Request(`http://127.0.0.1:30141/api/sessions/${id}`, { method: "DELETE", headers: { host: "127.0.0.1:30141" } }),
    { params: Promise.resolve({ id }) },
  );
  expect(response.status).toBe(200);
  expect(fs.existsSync(filePath)).toBe(false);
  expect(sessionResponseCache.size).toBe(0);
});

test("a live session's detail always comes from its in-memory manager", async () => {
  const { id, filePath } = await writeLargeSession("cuelo-detail-live-");
  let reads = 0;
  let name = "First";
  const inner = {
    sessionId: id,
    sessionFile: filePath,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    autoCompactionEnabled: false,
    autoRetryEnabled: false,
    sessionManager: {
      getCwd: () => path.dirname(filePath),
      getEntries: () => {
        reads += 1;
        return [];
      },
      getLeafId: () => null,
      getLabel: () => undefined,
      getHeader: () => ({ type: "session", id, cwd: path.dirname(filePath), timestamp: "2026-09-12T00:00:00.000Z" }),
      getSessionName: () => name,
      getSessionFile: () => filePath,
    },
    agent: { state: {} },
  };
  const wrapper = new AgentSessionWrapper(
    inner as unknown as WrapperInner,
    { on: () => () => {} } as unknown as ConstructorParameters<typeof AgentSessionWrapper>[1],
  );
  globalThis.__ompSessions = new Map([[id, wrapper]]) as unknown as SessionsRegistry;
  try {
    const live = await get(id);
    expect(live.status).toBe(200);
    const tag = live.headers.get("etag")!;
    // The tag is only confirmed against a body built from memory again, and memory can change before the file does.
    expect((await get(id, "", { "if-none-match": tag })).status).toBe(304);
    expect(reads).toBe(2);
    name = "Renamed in memory";
    const changed = await get(id, "", { "if-none-match": tag });
    expect(changed.status).toBe(200);
    expect((await changed.json() as { info: { name: string } }).info.name).toBe(name);
    expect(reads).toBe(3);
    expect(sessionResponseCache.size).toBe(0);
  } finally {
    wrapper.destroy("test");
  }
});

test("renames a live session through its wrapper without opening the session file", async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "cuelo-live-rename-"));
  dirs.push(dir);
  const id = `live-rename-${process.pid}`;
  const missingFile = path.join(dir, `${id}.jsonl`);
  let currentName: string | undefined;
  const inner = {
    sessionId: id,
    sessionFile: missingFile,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    autoCompactionEnabled: false,
    autoRetryEnabled: false,
    sessionManager: {
      getCwd: () => dir,
      getEntries: () => [],
      getHeader: () => undefined,
      getSessionName: () => currentName,
      getSessionFile: () => missingFile,
      setSessionName: async (name: string) => {
        currentName = name;
        return true;
      },
    },
    agent: { state: {} },
  };
  const wrapper = new AgentSessionWrapper(
    inner as unknown as WrapperInner,
    { on: () => () => {} } as unknown as ConstructorParameters<typeof AgentSessionWrapper>[1],
  );
  globalThis.__ompSessions = new Map([[id, wrapper]]) as unknown as SessionsRegistry;
  try {
    const response = await patch(id, { name: "  Live title  " });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(currentName).toBe("Live title");
    expect(fs.existsSync(missingFile)).toBe(false);
  } finally {
    wrapper.destroy("test");
  }
});

test("archiving a live session without a persisted file is 404 without applying its name", async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "cuelo-live-archive-"));
  dirs.push(dir);
  const id = `live-archive-${process.pid}`;
  const missingFile = path.join(dir, `${id}.jsonl`);
  let currentName: string | undefined;
  const inner = {
    sessionId: id,
    sessionFile: missingFile,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    autoCompactionEnabled: false,
    autoRetryEnabled: false,
    sessionManager: {
      getCwd: () => dir,
      getEntries: () => [],
      getHeader: () => undefined,
      getSessionName: () => currentName,
      getSessionFile: () => missingFile,
      setSessionName: async (name: string) => {
        currentName = name;
        return true;
      },
    },
    agent: { state: {} },
  };
  const wrapper = new AgentSessionWrapper(
    inner as unknown as WrapperInner,
    { on: () => () => {} } as unknown as ConstructorParameters<typeof AgentSessionWrapper>[1],
  );
  globalThis.__ompSessions = new Map([[id, wrapper]]) as unknown as SessionsRegistry;
  try {
    const response = await patch(id, { name: "Should not apply", archived: true });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Session not found" });
    expect(currentName).toBeUndefined();
  } finally {
    wrapper.destroy("test");
  }
});

test("an on-disk cyclic branch with a duplicate ID leaves valid branches readable", async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "cuelo-cycle-"));
  dirs.push(dir);
  const id = `cycle-${process.pid}`;
  const filePath = path.join(dir, `${id}.jsonl`);
  const text = [JSON.stringify({ type: "session", version: 3, id, cwd: dir, timestamp: "2026-09-12T00:00:00.000Z" }),
    userLine("a", null, "superseded"), userLine("b", "a", "parent"),
    userLine("a", "b", "latest"), userLine("other", null, "visible")].join("\n") + "\n";
  await fs.promises.writeFile(filePath, text);
  cacheSessionPath(id, filePath);
  const response = await get(id);
  expect(response.status).toBe(200);
  const { tree } = await response.json() as { tree: {entry:{id:string}}[] };
  expect(tree.map(node => node.entry.id)).toEqual(["b","other"]);
  expect(await fs.promises.readFile(filePath,"utf8")).toBe(text);
});

test("a replacement file is neither returned nor renamed or archived under the previous id", async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "cuelo-replaced-"));
  dirs.push(dir);
  const id = `replaced-${process.pid}`;
  const filePath = path.join(dir, `${id}.jsonl`);
  const text = JSON.stringify({type:"session", id:`new-${id}`, cwd:dir, timestamp:"2026-09-12T00:00:00.000Z"}) + "\n";
  await fs.promises.writeFile(filePath, text);
  cacheSessionPath(id, filePath);
  for (const response of [await get(id), await patch(id,{name:"old title"}), await patch(id,{archived:true})]) {
    expect(response.ok).toBe(false);
    expect(await response.text()).toContain("ownership changed");
  }
  expect(await fs.promises.readFile(filePath,"utf8")).toBe(text);
});

test("renames a persisted session with SessionManager.open when it is not live", async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "cuelo-offline-rename-"));
  dirs.push(dir);
  const id = `offline-rename-${process.pid}`;
  const filePath = path.join(dir, `${id}.jsonl`);
  await fs.promises.writeFile(
    filePath,
    `${JSON.stringify({ type: "session", id, cwd: dir, timestamp: "2026-09-12T00:00:00.000Z" })}\n`,
    "utf8",
  );
  cacheSessionPath(id, filePath);
  globalThis.__ompSessions = new Map();

  const response = await patch(id, { name: "  Offline title  " });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });

  const opened = await SessionManager.open(filePath);
  expect(opened.getSessionName()).toBe("Offline title");
});

test("rejects whitespace-only names without touching the session", async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "cuelo-blank-rename-"));
  dirs.push(dir);
  const id = `blank-rename-${process.pid}`;
  const filePath = path.join(dir, `${id}.jsonl`);
  await fs.promises.writeFile(
    filePath,
    `${JSON.stringify({ type: "session", id, cwd: dir, timestamp: "2026-09-12T00:00:00.000Z" })}\n`,
    "utf8",
  );
  cacheSessionPath(id, filePath);
  globalThis.__ompSessions = new Map();

  const response = await patch(id, { name: " \t\n " });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "Session name cannot be empty" });
  const text = await fs.promises.readFile(filePath, "utf8");
  expect(text).not.toContain("title_change");
});
