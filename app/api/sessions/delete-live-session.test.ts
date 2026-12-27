/**
 * 살아 있거나 방금 닫힌 세션의 삭제를 실제 코어 세션으로 확인한다. 코어의 종료(dispose)는 래퍼가 닫힌 뒤에도
 * 이어지므로, 삭제 응답이 아니라 종료가 모두 끝난 시점의 파일을 본다. 모델 응답(streamFn)만 대역이다.
 */
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent } from "@oh-my-pi/pi-agent-core";
import { AuthStorage, createAssistantMessageEventStream, type AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry, SessionManager, Settings } from "@oh-my-pi/pi-coding-agent";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { startRpcSession, type AgentSessionWrapper } from "@/lib/rpc-manager";
import { cacheSessionPath } from "@/lib/session-reader";
import { DELETE } from "./[id]/route";

const model = getBundledModel("anthropic", "claude-sonnet-5-5")!;
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  const errors: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw errors[0];
});

function assistant(): AssistantMessage {
  return {
    role: "assistant", content: [{ type: "text", text: "fixture reply" }], api: model.api, provider: model.provider, model: model.id,
    stopReason: "stop", timestamp: Date.now(), usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

/** 대화 한 번이 저장된, 아직 열지 않은 세션. */
async function savedSession(): Promise<{ id: string; file: string }> {
  const root = mkdtempSync(join(tmpdir(), "cuelo-delete-live-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  for (const path of [agentDir, cwd]) mkdirSync(path, { recursive: true });
  const previousAgentDir = getAgentDir();
  setAgentDir(agentDir);
  cleanups.push(() => setAgentDir(previousAgentDir));
  const authStorage = await AuthStorage.create(join(agentDir, "agent.db"));
  authStorage.keys.setRuntime("anthropic", "fixture-key-no-network");
  const settings = Settings.isolated({ "memory.backend": "off", "tools.commands": false, "skills.enabled": false, "includeWorkspaceTree": false });
  const previousRuntime = globalThis.__ompRuntimePromise;
  const previousSessions = globalThis.__ompSessions;
  globalThis.__ompRuntimePromise = Promise.resolve({ agentDir, settings, authStorage, modelRegistry: new ModelRegistry(authStorage, join(agentDir, "models.yml")) });
  globalThis.__ompSessions = new Map();
  cleanups.push(() => {
    globalThis.__ompRuntimePromise = previousRuntime;
    globalThis.__ompSessions = previousSessions;
    authStorage.close();
  });

  const saved = SessionManager.create(cwd, join(root, "sessions"));
  saved.appendMessage({ role: "user", content: [{ type: "text", text: "first" }], timestamp: Date.now() });
  saved.appendMessage(assistant());
  await saved.flush();
  await saved.close();
  const id = saved.getSessionId();
  const file = saved.getSessionFile()!;
  cacheSessionPath(id, file);
  return { id, file };
}

/** 저장된 대화를 열고 한 턴을 더 마친 세션. */
async function openFinishedSession(): Promise<{ id: string; file: string; session: AgentSessionWrapper }> {
  const { id, file } = await savedSession();
  const { session } = await startRpcSession(id, file, undefined);
  await session.waitUntilReady();
  (session.inner.agent as unknown as Agent).streamFn = () => {
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: "stop", message: assistant() });
    return stream;
  };
  await session.inner.prompt("second");
  expect(readFileSync(file, "utf8")).toContain("second");
  return { id, file, session };
}

const deleteSession = (id: string) => DELETE(
  new Request(`http://localhost/api/sessions/${id}`, { method: "DELETE", headers: { host: "localhost" } }),
  { params: Promise.resolve({ id }) },
);

test("a deleted live session stays deleted after the core finishes closing it", async () => {
  const { id, file, session } = await openFinishedSession();

  expect((await deleteSession(id)).status).toBe(200);
  expect(existsSync(file)).toBe(false);

  await session.inner.dispose?.();
  expect(existsSync(file)).toBe(false);
});

/** 코어는 종료 기록을 쓰기 전에 다른 정리를 기다린다. 유휴 종료를 그 지점에 세워 두고, 이어 가는 함수를 돌려준다. */
async function holdIdleClose(session: AgentSessionWrapper): Promise<() => Promise<unknown>> {
  const held = Promise.withResolvers<void>();
  const dispose = session.inner.dispose!.bind(session.inner);
  let disposal: Promise<unknown> | undefined;
  Object.assign(session.inner, { dispose: () => (disposal = held.promise.then(() => dispose())) });
  await session.shutdown("idle");
  return async () => {
    held.resolve();
    await disposal;
  };
}

test("deleting a session whose idle close is still running does not bring the file back", async () => {
  const { id, file, session } = await openFinishedSession();
  const finishClose = await holdIdleClose(session);

  expect((await deleteSession(id)).status).toBe(200);
  await finishClose();
  expect(existsSync(file)).toBe(false);
});

test("an earlier failed write does not block the deletion", async () => {
  const { id, file, session } = await openFinishedSession();
  const finishClose = await holdIdleClose(session);
  // 코어의 close()는 할 일을 마친 뒤, 남아 있던 쓰기 오류를 던진다.
  const manager = session.inner.sessionManager;
  const close = manager.close.bind(manager);
  Object.assign(manager, {
    close: async () => {
      Object.assign(manager, { close });
      await close();
      throw new Error("ENOSPC: no space left on device");
    },
  });

  expect((await deleteSession(id)).status).toBe(200);
  expect(existsSync(file)).toBe(false);
  await finishClose();
  expect(existsSync(file)).toBe(false);
});

test("deleting a session that is still opening cancels the opening", async () => {
  const { id, file } = await savedSession();
  const starting = startRpcSession(id, file, undefined).then(() => "opened", (error: Error) => error.message);

  expect((await deleteSession(id)).status).toBe(200);
  expect(await starting).toBe("Session is closing");
  expect(globalThis.__ompSessions?.has(id)).toBe(false);
  expect(existsSync(file)).toBe(false);
});

// The core discards the file of a session that only ever held a draft while it closes.
test("deleting a session whose close already removed its file succeeds", async () => {
  const { id, file, session } = await openFinishedSession();
  const finishClose = await holdIdleClose(session);
  const manager = session.inner.sessionManager;
  const close = manager.close.bind(manager);
  Object.assign(manager, {
    close: async () => {
      Object.assign(manager, { close });
      await close();
      rmSync(file, { force: true });
    },
  });

  expect((await deleteSession(id)).status).toBe(200);
  await finishClose();
  expect(existsSync(file)).toBe(false);
});
