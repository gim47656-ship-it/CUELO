import { afterAll, afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent";
import { AgentSessionWrapper } from "../../../../lib/rpc-manager";
import { cacheSessionPath } from "../../../../lib/session-reader";
import { PATCH } from "./route";

type WrapperInner = ConstructorParameters<typeof AgentSessionWrapper>[0];
type SessionsRegistry = typeof globalThis.__ompSessions;

const previousRegistry = globalThis.__ompSessions;
const dirs: string[] = [];

afterEach(() => {
  globalThis.__ompSessions = previousRegistry;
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
