import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SessionMessageEntry } from "../../../lib/types";
import { POST as sendAgentCommand } from "../agent/[id]/route";
import { cacheSessionPath, invalidateSessionPathCache, resolveSessionIdByPath } from "../../../lib/session-reader";
import {
  AgentSessionWrapper,
  beginGuardedSessionDeletion,
  startRpcSession,
} from "../../../lib/rpc-manager";
import { GET as getSessionDetail, DELETE as deleteSession } from "./[id]/route";
import { GET as getSessionState } from "./[id]/state/route";

// 실제 래퍼로 예약·거부 경로를 그대로 태운다. 흉내 낸 래퍼로는 라우트가
// 무엇을 물어보는지만 보이고, 삭제와 새 명령의 실제 순서는 보이지 않는다.
type WrapperInner = ConstructorParameters<typeof AgentSessionWrapper>[0];
type SessionsRegistry = typeof globalThis.__ompSessions;

interface TestWrapperOptions {
  dir: string;
  id: string;
  filePath: string;
  prompts: string[];
  onShutdownEmit?: () => Promise<void>;
}

function createTestWrapper({ dir, id, filePath, prompts, onShutdownEmit }: TestWrapperOptions) {
  const inner = {
    sessionId: id,
    sessionFile: filePath,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    autoCompactionEnabled: false,
    autoRetryEnabled: false,
    sessionManager: { getCwd: () => dir, getEntries: () => [], seal() {}, close: async () => {} },
    agent: { state: {} },
    prompt: async (message: string) => {
      prompts.push(message);
    },
    ...(onShutdownEmit ? { extensionRunner: { emit: onShutdownEmit } } : {}),
  };
  return { inner, wrapper: new AgentSessionWrapper(inner as unknown as WrapperInner, { on: () => () => {} } as unknown as ConstructorParameters<typeof AgentSessionWrapper>[1]) };
}

function promptRequest(id: string) {
  return new Request(`http://localhost/api/agent/${id}`, {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ type: "prompt", message: "during delete" }),
  });
}

test("live detail and state routes work without a persisted JSONL file", async (t) => {
  const previousRegistry = globalThis.__ompSessions;
  const id = "live-route-test";
  const timestamp = "2026-08-12T01:02:03.000Z";
  const entry: SessionMessageEntry = {
    type: "message",
    id: "u1",
    parentId: null,
    timestamp,
    message: { role: "user", content: "hello live" },
  };
  const sessionManager = {
    getHeader: () => ({ type: "session", id, cwd: "/tmp", timestamp }),
    getCwd: () => "/tmp",
    getEntries: () => [entry],
    getLeafId: () => entry.id,
    getLabel: () => undefined,
    getSessionName: () => undefined,
    getSessionFile: () => `/tmp/pi-web-live-route-not-persisted-${process.pid}.jsonl`,
  };
  globalThis.__ompSessions = new Map([[id, {
    isAlive: () => true,
    isRunning: () => true,
    inner: { sessionManager },
    sessionFile: sessionManager.getSessionFile(),
    sessionId: id,
    cwd: "/tmp",
    send: async () => ({ isStreaming: true }),
  }]]) as unknown as SessionsRegistry;
  t.after(() => {
    globalThis.__ompSessions = previousRegistry;
  });

  const routeContext = { params: Promise.resolve({ id }) };
  const detailResponse = await getSessionDetail(
    new Request(`http://localhost/api/sessions/${id}`, { headers: { host: "localhost" } }),
    routeContext,
  );
  const stateResponse = await getSessionState(
    new Request(`http://localhost/api/sessions/${id}/state`, { headers: { host: "localhost" } }),
    routeContext,
  );
  const detail = (await detailResponse.json()) as { info: { transient: boolean }; context: { messages: { content: unknown }[] } };

  assert.equal(detailResponse.status, 200);
  assert.equal(detail.info.transient, true);
  assert.deepEqual(detail.context.messages.map((message) => message.content), ["hello live"]);
  assert.equal(stateResponse.status, 200);
  assert.deepEqual(await stateResponse.json(), {
    running: true,
    state: { isStreaming: true },
  });
});

test("bulk clear cannot delete a session that starts running after the client check", async (t) => {
  const previousRegistry = globalThis.__ompSessions;
  const id = "bulk-clear-running";
  const dir = await mkdtemp(join(tmpdir(), "omp-bulk-clear-"));
  const filePath = join(dir, `${id}.jsonl`);
  await writeFile(
    filePath,
    `${JSON.stringify({ type: "session", id, cwd: dir, timestamp: "2026-09-12T00:00:00.000Z" })}\n`,
    "utf8",
  );
  cacheSessionPath(id, filePath);
  const prompts: string[] = [];
  const { inner, wrapper } = createTestWrapper({ dir, id, filePath, prompts });
  inner.isStreaming = true;
  globalThis.__ompSessions = new Map([[id, wrapper]]) as unknown as SessionsRegistry;
  t.after(async () => {
    globalThis.__ompSessions = previousRegistry;
    await rm(dir, { recursive: true, force: true });
  });

  const routeContext = { params: Promise.resolve({ id }) };
  const guarded = await deleteSession(
    new Request(`http://localhost/api/sessions/${id}?skipRunning=1`, { method: "DELETE", headers: { host: "localhost" } }),
    routeContext,
  );
  assert.equal(guarded.status, 409);
  assert.equal(existsSync(filePath), true);

  // 예약이 서지 않았으므로 실행 중이던 세션은 계속 명령을 받는다.
  const promptSettled = new Promise<void>((resolve) => {
    const off = wrapper.onEvent((event) => {
      if (event.type !== "prompt_done") return;
      off();
      resolve();
    });
  });
  const stillUsable = await sendAgentCommand(promptRequest(id), { params: Promise.resolve({ id }) });
  assert.equal(stillUsable.status, 200);
  await promptSettled;
  assert.deepEqual(prompts, ["during delete"]);

  inner.isStreaming = false;
  const cleared = await deleteSession(
    new Request(`http://localhost/api/sessions/${id}?skipRunning=1`, { method: "DELETE", headers: { host: "localhost" } }),
    routeContext,
  );
  assert.equal(cleared.status, 200);
  assert.equal(existsSync(filePath), false);
});

test("a prompt that arrives while the delete is shutting the session down is rejected", async (t) => {
  const previousRegistry = globalThis.__ompSessions;
  const id = "delete-race-prompt";
  const dir = await mkdtemp(join(tmpdir(), "omp-delete-race-"));
  const filePath = join(dir, `${id}.jsonl`);
  await writeFile(
    filePath,
    `${JSON.stringify({ type: "session", id, cwd: dir, timestamp: "2026-09-12T00:00:00.000Z" })}\n`,
    "utf8",
  );
  cacheSessionPath(id, filePath);

  const prompts: string[] = [];
  // 종료를 이 지점에서 멈춰 세워, 삭제가 끝나기 전에 새 명령이 도착하는
  // 실제 창(window)을 그대로 만든다.
  let releaseShutdown = () => {};
  let signalShutdownReached = () => {};
  const shutdownReached = new Promise<void>((resolve) => {
    signalShutdownReached = resolve;
  });
  const { wrapper } = createTestWrapper({
    dir,
    id,
    filePath,
    prompts,
    onShutdownEmit: () => new Promise<void>((release) => {
      releaseShutdown = release;
      signalShutdownReached();
    }),
  });
  globalThis.__ompSessions = new Map([[id, wrapper]]) as unknown as SessionsRegistry;
  t.after(async () => {
    globalThis.__ompSessions = previousRegistry;
    await rm(dir, { recursive: true, force: true });
  });

  const routeContext = { params: Promise.resolve({ id }) };
  const deletion = deleteSession(
    new Request(`http://localhost/api/sessions/${id}?skipRunning=1`, { method: "DELETE", headers: { host: "localhost" } }),
    routeContext,
  );
  await shutdownReached;

  const rejected = await sendAgentCommand(promptRequest(id), { params: Promise.resolve({ id }) });
  const rejectedBody = (await rejected.json()) as { code: string; accepted: boolean; error: string };
  assert.equal(rejected.status, 500);
  assert.equal(rejectedBody.code, "prompt_rejected");
  assert.equal(rejectedBody.accepted, false);
  assert.match(rejectedBody.error, /closing/i);
  assert.deepEqual(prompts, []);

  releaseShutdown();
  const deleted = await deletion;
  assert.equal(deleted.status, 200);
  assert.equal(existsSync(filePath), false);
  assert.deepEqual(prompts, []);
});

test("a path transferred during shutdown cannot delete the new owner's file", async t => {
  const previous = globalThis.__ompSessions;
  const id = "delete-during-transfer";
  const dir = await mkdtemp(join(tmpdir(), "omp-delete-transfer-"));
  const filePath = join(dir, `${id}.jsonl`);
  const replacement = `${id}-new`;
  const header = (id: string) => JSON.stringify({type:"session", id, cwd:dir, timestamp:"2026-09-12T00:00:00.000Z"}) + "\n";
  t.after(async () => {
    globalThis.__ompSessions = previous;
    invalidateSessionPathCache(id);
    invalidateSessionPathCache(replacement);
    await rm(dir, { recursive:true, force:true });
  });
  for (const change of ["registry","disk","both"]) {
    await writeFile(filePath, header(id));
    cacheSessionPath(id, filePath);
    const { wrapper } = createTestWrapper({ id, dir, filePath, prompts:[], onShutdownEmit: async () => {
      if (change !== "disk") cacheSessionPath(replacement, filePath);
      if (change !== "registry") await writeFile(filePath, header(replacement));
    }});
    globalThis.__ompSessions = new Map([[id,wrapper]]) as unknown as SessionsRegistry;
    const response = await deleteSession(new Request(`http://localhost/api/sessions/${id}`, {
      method:"DELETE",headers:{host:"localhost"}
    }), { params: Promise.resolve({id}) });
    assert.equal(response.ok, false, change);
    assert.match(await response.text(), /ownership changed/);
    assert.equal(await readFile(filePath,"utf8"), header(change === "registry" ? id : replacement));
    assert.equal(await resolveSessionIdByPath(filePath), change === "disk" ? id : replacement);
    assert.equal(globalThis.__ompClosingSessionIds?.has(id) ?? false, false);
  }
});

test("a session under guarded deletion cannot be restarted from the agent path", async (t) => {
  const previousClosing = globalThis.__ompClosingSessionIds;
  const id = "guarded-restart";
  const deletion = beginGuardedSessionDeletion(id);
  t.after(() => {
    deletion.release();
    globalThis.__ompClosingSessionIds = previousClosing;
  });

  assert.equal(deletion.reserved, true);
  // 삭제 중인 id로 세션을 다시 띄우면 곧 지워질 파일 위에서 작업하게 된다.
  await assert.rejects(
    () => startRpcSession(id, "", "/tmp"),
    /Session is closing/,
  );

  deletion.release();
  assert.equal(globalThis.__ompClosingSessionIds!.has(id), false);
});

test("a failure before shutdown releases the reservation and keeps the session usable", async (t) => {
  const previousRegistry = globalThis.__ompSessions;
  const id = "delete-pre-shutdown-failure";
  const dir = await mkdtemp(join(tmpdir(), "omp-delete-fail-"));
  // 헤더 읽기(openSync/readSync)가 반드시 실패하도록 파일 자리에 디렉터리를 둔다.
  const filePath = join(dir, `${id}.jsonl`);
  await mkdir(filePath);
  cacheSessionPath(id, filePath);

  const prompts: string[] = [];
  const { wrapper } = createTestWrapper({ dir, id, filePath, prompts });
  globalThis.__ompSessions = new Map([[id, wrapper]]) as unknown as SessionsRegistry;
  t.after(async () => {
    globalThis.__ompSessions = previousRegistry;
    await rm(dir, { recursive: true, force: true });
  });

  const failed = await deleteSession(
    new Request(`http://localhost/api/sessions/${id}?skipRunning=1`, { method: "DELETE", headers: { host: "localhost" } }),
    { params: Promise.resolve({ id }) },
  );
  assert.equal(failed.status, 500);
  assert.equal(existsSync(filePath), true);
  assert.equal(globalThis.__ompClosingSessionIds?.has(id) ?? false, false);

  // 실패한 삭제가 세션을 잠가 두면 안 된다: 다음 명령은 그대로 받아들여진다.
  const promptSettled = new Promise<void>((resolve) => {
    const off = wrapper.onEvent((event) => {
      if (event.type !== "prompt_done") return;
      off();
      resolve();
    });
  });
  const admitted = await sendAgentCommand(promptRequest(id), { params: Promise.resolve({ id }) });
  assert.equal(admitted.status, 200);
  await promptSettled;
  assert.deepEqual(prompts, ["during delete"]);
});

test("a second delete of the same session is refused while the first still holds it", async (t) => {
  const previousRegistry = globalThis.__ompSessions;
  const id = "delete-double";
  const dir = await mkdtemp(join(tmpdir(), "omp-delete-double-"));
  const filePath = join(dir, `${id}.jsonl`);
  await writeFile(
    filePath,
    `${JSON.stringify({ type: "session", id, cwd: dir, timestamp: "2026-09-12T00:00:00.000Z" })}\n`,
    "utf8",
  );
  cacheSessionPath(id, filePath);

  const prompts: string[] = [];
  let releaseShutdown = () => {};
  let signalShutdownReached = () => {};
  const shutdownReached = new Promise<void>((resolve) => {
    signalShutdownReached = resolve;
  });
  const { wrapper } = createTestWrapper({
    dir,
    id,
    filePath,
    prompts,
    onShutdownEmit: () => new Promise<void>((release) => {
      releaseShutdown = release;
      signalShutdownReached();
    }),
  });
  globalThis.__ompSessions = new Map([[id, wrapper]]) as unknown as SessionsRegistry;
  t.after(async () => {
    globalThis.__ompSessions = previousRegistry;
    await rm(dir, { recursive: true, force: true });
  });

  const deleteRequest = () => new Request(
    `http://localhost/api/sessions/${id}?skipRunning=1`,
    { method: "DELETE", headers: { host: "localhost" } },
  );
  const first = deleteSession(deleteRequest(), { params: Promise.resolve({ id }) });
  await shutdownReached;

  // 두 번째 삭제가 예약을 함께 잡으면, 먼저 끝난 쪽의 release가 아직 지우는
  // 중인 쪽의 보호를 걷어낸다. 그래서 두 번째는 아예 시작하지 못해야 한다.
  const second = await deleteSession(deleteRequest(), { params: Promise.resolve({ id }) });
  assert.equal(second.status, 409);
  assert.equal(existsSync(filePath), true);

  // 거부된 삭제는 첫 번째의 보호를 건드리지 않는다.
  const stillRejected = await sendAgentCommand(promptRequest(id), { params: Promise.resolve({ id }) });
  assert.equal(stillRejected.status, 500);
  assert.deepEqual(prompts, []);
  await assert.rejects(() => startRpcSession(id, "", dir), /Session is closing/);

  releaseShutdown();
  const deleted = await first;
  assert.equal(deleted.status, 200);
  assert.equal(existsSync(filePath), false);
  assert.equal(globalThis.__ompClosingSessionIds?.has(id) ?? false, false);
});

test("deletion reparents children without changing the JSONL body when the header grows or shrinks", async t => {
  const dir = await mkdtemp(join(tmpdir(), "reparent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const previous = globalThis.__ompSessions;
  t.after(() => { globalThis.__ompSessions = previous; });
  for (const suffix of ["a", "long-grandparent-session-name", "running-with-long-grandparent"]) {
    const id = `delete-${suffix}`.slice(0, 13);
    const path = join(dir, `${id}.jsonl`);
    const child = join(dir, `child-${id}.jsonl`);
    const parentSession = join(dir, `${suffix}.jsonl`);
    const body = '\n{"type":"message","text":"기록"}\n';
    await writeFile(path, JSON.stringify({ type: "session", id, parentSession }) + body);
    await writeFile(child, JSON.stringify({ type: "session", id: `child-${id}`, parentSession: path }) + body);
    const childId = `child-${id}`;
    const { inner, wrapper } = createTestWrapper({ dir, id: childId, filePath: child, prompts: [] });
    inner.isStreaming = suffix.startsWith("running");
    globalThis.__ompSessions = new Map([[childId, wrapper]]) as unknown as SessionsRegistry;
    const writer = new FileSessionStorage().openWriter(child, { managed: true });
    await writer.append('{"type":"message","text":"before"}\n');
    t.after(() => writer.close());
    cacheSessionPath(id, path);
    const response = await deleteSession(new Request(`http://localhost/api/sessions/${id}`, { method: "DELETE", headers: { host: "localhost" } }), { params: Promise.resolve({ id }) });
    assert.equal(response.status, 200, suffix);
    await writer.append('{"type":"message","text":"after"}\n');
    if (process.platform !== "win32") assert.equal((await stat(child)).mode & 0o777, 0o600);
    const content = await readFile(child, "utf8");
    assert.equal(JSON.parse(content.split("\n")[0]).parentSession, parentSession);
    assert.equal(content.slice(content.indexOf("\n")), body + '{"type":"message","text":"before"}\n{"type":"message","text":"after"}\n', suffix);
  }
});

test("deletion preserves non-UTF-8 child bytes after a multibyte title and session header", async t => {
  const dir = await mkdtemp(join(tmpdir(), "reparent-bytes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const id = "delete-damaged-child";
  const path = join(dir, `${id}.jsonl`);
  const child = join(dir, "child.jsonl");
  const parentSession = join(dir, "상위.jsonl");
  const title = '{"type":"title","title":"대화"}\n';
  const body = Buffer.from([10, 0xff, 0xc0, 10]);
  await writeFile(path, JSON.stringify({ type: "session", id, parentSession }) + "\n");
  await writeFile(child, Buffer.concat([Buffer.from(title + JSON.stringify({ type: "session", parentSession: path })), body]));
  cacheSessionPath(id, path);
  const response = await deleteSession(new Request(`http://localhost/api/sessions/${id}`, { method: "DELETE", headers: { host: "localhost" } }), { params: Promise.resolve({ id }) });
  assert.equal(response.status, 200);
  assert.deepEqual(await readFile(child), Buffer.concat([Buffer.from(title + JSON.stringify({ type: "session", parentSession })), body]));
});
