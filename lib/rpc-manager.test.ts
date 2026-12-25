import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { AuthStorage, createAssistantMessageEventStream, type AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry, SessionManager, Settings } from "@oh-my-pi/pi-coding-agent";
import { GET as getEvents } from "../app/api/agent/[id]/events/route";
import { POST as postCommand } from "../app/api/agent/[id]/route";
import { AgentSessionWrapper, startRpcSession } from "./rpc-manager";
import { handleInterruptRequest } from "./update-interrupt";
import { cacheSessionPath } from "./session-reader";

const fixtureSessionId = "a0000000-0000-0000-0000-000000000001";
const requestId = "a".repeat(32);
const interruptId = `update-${requestId}`;
const stageHash = "b".repeat(64);
const blocked = /CUELO update (DRAINING|QUIESCENT|CUTOVER)/;

function user(text: string) {
  return { role: "user" as const, content: [{ type: "text" as const, text }], timestamp: Date.now() };
}

const model = getBundledModel("anthropic", "claude-sonnet-5-5")!;
function assistant(): AssistantMessage {
  return {
    role: "assistant", content: [{ type: "text", text: "fixture reply" }],
    api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: Date.now(),
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

async function withDrain(run: (fixture: {
  root: string;
  sessionId: string;
  manager: SessionManager | undefined;
  agent: Agent;
  wrapper: AgentSessionWrapper;
  accepted: string[];
  calls: string[];
  command: (phase: string, revision: number) => void;
  ack: () => Promise<{ settled?: string[]; unsettled: string[] }>;
  lock: () => void;
  fail: () => void;
}) => Promise<void>, options: { cold?: boolean; startUnlocked?: boolean } = {}): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "cuelo-g5-"));
  const previousRoot = process.env.CUELO_EXTERNAL_UPDATE_ROOT;
  const previousRegistry = globalThis.__ompSessions;
  const manager = options.cold ? SessionManager.create(root, join(root, "sessions")) : undefined;
  const sessionId = manager?.getSessionId() ?? fixtureSessionId;
  const maintenanceDirectory = join(root, "maintenance", requestId);
  const resultPath = join(root, "results", `${requestId}.json`);
  const write = (path: string, value: object) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(value));
  };
  const command = (phase: string, revision: number) => write(join(maintenanceDirectory, "command.json"), {
    schemaVersion: 2, requestId, stageHash, phase, revision,
  });
  const calls: string[] = [];
  const accepted: string[] = [];
  const agent = new Agent({
    initialState: { model },
    getApiKey: () => "fixture-not-sent",
    streamFn: (_model, context) => {
      calls.push(context.messages.at(-1)?.role ?? "empty");
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: "stop", message: assistant() });
      return stream;
    },
  });
  const wrapper = new AgentSessionWrapper({
    sessionId,
    agent,
    get isStreaming() { return agent.state.isStreaming; },
    get queuedMessageCount() { return agent.peekSteeringQueue().length + agent.peekFollowUpQueue().length; },
    sessionManager: { getCwd: () => root, getEntries: () => [] },
    prompt: (text: string) => {
      accepted.push(text);
      return agent.prompt(text);
    },
    sendUserMessage: (text: string) => agent.prompt(text),
    steer: async (text: string) => agent.steer(user(text)),
    followUp: async (text: string) => agent.followUp(user(text)),
  } as never, { on: () => () => {} } as never);
  process.env.CUELO_EXTERNAL_UPDATE_ROOT = root;
  globalThis.__ompSessions = new Map([[sessionId, wrapper]]);
  try {
    write(join(root, "requests", `${requestId}.json`), {
      schemaVersion: 2, requestId, maintenanceDirectory, resultPath,
      transactionReceiptPath: join(root, "transactions", `${requestId}.json`),
    });
    const lock = () => write(join(root, "active.json"), { schemaVersion: 2, requestId });
    if (!options.startUnlocked) lock();
    command("DRAINING", 1);
    const ack = async () => {
      write(join(root, "interrupts", "request.json"), {
        schemaVersion: 1, id: interruptId, reason: "update-drain-timeout", atUtc: new Date().toISOString(),
        targetSessionIds: [sessionId],
      });
      expect(await handleInterruptRequest(new Set(), new Set())).toBe(true);
      return JSON.parse(readFileSync(join(root, "interrupts", `${interruptId}.ack.json`), "utf8"));
    };
    await run({ root, sessionId, manager, agent, wrapper, accepted, calls, command, ack, lock,
      fail: () => write(resultPath, { status: "failed" }) });
  } finally {
    await agent.waitForIdle();
    wrapper.destroy();
    globalThis.__ompSessions = previousRegistry;
    if (previousRoot === undefined) delete process.env.CUELO_EXTERNAL_UPDATE_ROOT;
    else process.env.CUELO_EXTERNAL_UPDATE_ROOT = previousRoot;
    rmSync(root, { recursive: true, force: true });
  }
}

/** Points session starts at an isolated agent directory with no network credentials. */
async function openRuntime(root: string): Promise<() => void> {
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const previousRuntime = globalThis.__ompRuntimePromise;
  const authStorage = await AuthStorage.create(join(agentDir, "agent.db"));
  authStorage.keys.setRuntime("anthropic", "fixture-key-no-network");
  const settings = Settings.isolated({
    "memory.backend": "off", "tools.commands": false, "skills.enabled": false, "includeWorkspaceTree": false,
  });
  const modelRegistry = new ModelRegistry(authStorage, join(agentDir, "models.yml"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  globalThis.__ompRuntimePromise = Promise.resolve({ agentDir, settings, authStorage, modelRegistry });
  return () => {
    globalThis.__ompRuntimePromise = previousRuntime;
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    authStorage.close();
  };
}

test("G5: after a real drain ack the same wrapper rejects prompts, then reopens on failure", async () => {
  await withDrain(async ({ sessionId, agent, wrapper, accepted, calls, ack, command, fail }) => {
    expect(await ack()).toMatchObject({ settled: [sessionId], unsettled: [] });
    await expect(wrapper.sendInternalPrompt("internal wake")).rejects.toThrow(blocked);
    command("QUIESCENT", 2);
    await expect(wrapper.send({ type: "prompt", message: "late HTTP input" })).rejects.toThrow(blocked);
    command("CUTOVER", 3);
    await expect(wrapper.send({ type: "steer", message: "late steer" })).rejects.toThrow(blocked);
    await expect(wrapper.send({ type: "follow_up", message: "late follow-up" })).rejects.toThrow(blocked);
    expect(accepted).toEqual([]);
    expect(calls).toEqual([]);

    fail();
    await wrapper.sendInternalPrompt("failure resume");
    await agent.waitForIdle();
    expect(accepted).toEqual(["failure resume"]);
    expect(calls).toEqual(["user"]);
  });
});

test("G5: an SDK continuation scheduled before ack cannot consume steering or follow-up work under the fence", async () => {
  await withDrain(async ({ sessionId, agent, wrapper, calls, ack, fail }) => {
    const gate = Promise.withResolvers<void>();
    const scheduled = gate.promise.then(() => agent.continue());
    expect(await ack()).toMatchObject({ settled: [sessionId], unsettled: [] });
    const steer = user("steering payload");
    const followUp = user("follow-up payload");
    agent.steer(steer);
    agent.followUp(followUp);
    gate.resolve();
    await expect(scheduled).rejects.toThrow(blocked);
    expect(calls).toEqual([]);
    expect(agent.peekSteeringQueue()).toEqual([steer]);
    expect(agent.peekFollowUpQueue()).toEqual([followUp]);
    await expect(agent.prompt("autonomous SDK wake")).rejects.toThrow(blocked);

    fail();
    await wrapper.sendInternalPrompt("resume after failure");
    await agent.waitForIdle();
    expect(agent.state.messages.filter((message) => message === steer || message === followUp)).toEqual([steer, followUp]);
    expect(agent.hasQueuedMessages()).toBe(false);
    expect(calls.length).toBeGreaterThan(0);
  });
});

test("G5: a queued message does not refuse the stop; it stays queued under the fence and runs after a failed update", async () => {
  await withDrain(async ({ sessionId, agent, ack, fail }) => {
    const pending = user("already queued");
    agent.followUp(pending);
    expect(await ack()).toMatchObject({ settled: [sessionId], unsettled: [] });
    await expect(agent.continue()).rejects.toThrow(blocked);
    expect(agent.peekFollowUpQueue()).toEqual([pending]);
    fail();
    await agent.continue();
    expect(agent.state.messages).toContainEqual(pending);
  });
});

test("G5: a detached extension send is visibly rejected, and every session stays fenced until the update ends", async () => {
  await withDrain(async ({ agent, wrapper, ack, fail }) => {
    await ack();
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (message) => { warnings.push(String(message)); };
    try {
      const { sendUserMessage } = wrapper.inner as unknown as { sendUserMessage(text: string): Promise<void> };
      await expect(sendUserMessage("detached extension work")).rejects.toThrow(blocked);
    } finally {
      console.warn = warn;
    }
    expect(warnings.join("\n")).toContain("SDK turn rejected");
    expect(agent.state.messages).toEqual([]);

    let allowed = false;
    const unrelatedAgent = { continue: async () => { allowed = true; } };
    const other = new AgentSessionWrapper({
      sessionId: "a0000000-0000-0000-0000-000000000002",
      agent: unrelatedAgent,
    } as never, { on: () => () => {} } as never);
    try {
      // Not in the ack: it was idle when the stop began, and must not start a turn the restart would cut.
      await expect(unrelatedAgent.continue()).rejects.toThrow(blocked);
      expect(allowed).toBe(false);
      fail();
      await unrelatedAgent.continue();
      expect(allowed).toBe(true);
    } finally {
      other.destroy();
    }
  });
});

test("G5: POST admitted before ack retains the 503 maintenance response if dispatch is too late", async () => {
  await withDrain(async ({ sessionId, wrapper, ack, lock }) => {
    const params = Promise.withResolvers<{ id: string }>();
    const pending = postCommand(new Request("http://localhost/api/agent/" + sessionId, {
      method: "POST",
      headers: { host: "localhost", "content-type": "application/json" },
      body: JSON.stringify({ type: "prompt", message: "late" }),
    }), { params: params.promise });
    lock();
    expect(await ack()).toMatchObject({ settled: [sessionId], unsettled: [] });
    expect(wrapper.isAlive()).toBe(true);
    params.resolve({ id: sessionId });
    const response = await pending;
    // One comparison so an unexpected status also shows the error body.
    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 503,
      body: { error: "CUELO update DRAINING", code: "update_draining", accepted: false, requestId },
    });
  }, { startUnlocked: true });
});

test("G5: a session closed during the stop is settled, and nothing can start its replacement's turn", async () => {
  await withDrain(async ({ root, sessionId, manager, wrapper, ack }) => {
    const stopping = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    wrapper.stopForDrain = async () => {
      stopping.resolve();
      await finish.promise;
      return { held: [] };
    };
    const receipt = ack();
    await stopping.promise;
    wrapper.destroy();
    globalThis.__ompSessions!.delete(sessionId);
    // The ack is not written yet; the fence alone refuses the replacement.
    await expect(startRpcSession(sessionId, manager?.getSessionFile() ?? join(root, "missing.jsonl"), undefined)).rejects.toThrow(blocked);
    finish.resolve();
    expect(await receipt).toMatchObject({ settled: [sessionId], unsettled: [] });
  }, { cold: true });
});

test("G5: cold SSE retries for an acked ID, then watches the saved session without starting it", async () => {
  await withDrain(async ({ root, sessionId, manager, ack, fail }) => {
    if (!manager) throw new Error("Missing cold session fixture");
    manager.appendMessage(user("previous message"));
    manager.appendMessage(assistant());
    manager.appendCustomEntry("fixture", {});
    await manager.flush();
    cacheSessionPath(sessionId, manager.getSessionFile()!);
    expect(await ack()).toMatchObject({ settled: [sessionId], unsettled: [] });
    globalThis.__ompSessions!.delete(sessionId);

    const closeRuntime = await openRuntime(root);
    const abort = new AbortController();
    const events = () => getEvents(new Request(`http://localhost/api/agent/${sessionId}/events?entries=1`, {
      headers: { host: "localhost" }, signal: abort.signal,
    }), { params: Promise.resolve({ id: sessionId }) });
    try {
      const waiting = await events();
      expect(waiting.status).toBe(200);
      expect(waiting.headers.get("content-type")).toBe("text/event-stream");
      expect(await waiting.text()).toBe("retry: 1000\n\n");
      expect(globalThis.__ompSessions?.has(sessionId)).toBe(false);

      fail();
      const connected = await events();
      expect(connected.status).toBe(200);
      const reader = connected.body!.getReader();
      let frames = "";
      const readUntil = async (pattern: RegExp) => {
        const deadline = Date.now() + 5000;
        while (!pattern.test(frames)) {
          const chunk = await Promise.race([reader.read(), Bun.sleep(deadline - Date.now()).then(() => null)]);
          if (!chunk || chunk.done) throw new Error(`stream ${chunk ? "ended" : "stalled"} before ${pattern}: ${frames}`);
          frames += new TextDecoder().decode(chunk.value);
        }
      };
      await readUntil(/"type":"session_snapshot"/);
      expect(frames).toContain(`"type":"connected","sessionId":"${sessionId}"`);
      expect(frames).toContain("previous message");
      // Opening the entries stream of an idle saved session does not boot it.
      expect(globalThis.__ompSessions?.has(sessionId)).toBe(false);

      // A later real start attaches the open stream before its first run event.
      frames = "";
      const { session: started } = await startRpcSession(sessionId, manager.getSessionFile()!, undefined);
      expect(globalThis.__ompSessions?.get(sessionId)).toBe(started);
      const startedAgent = started.inner.agent as unknown as Agent;
      startedAgent.streamFn = () => {
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason: "stop", message: assistant() });
        return stream;
      };
      await started.send({ type: "prompt", message: "after passive open" });
      await readUntil(/data: \{"type":"agent_start"\}/);
      await startedAgent.waitForIdle();
      const leaf = started.inner.sessionManager.getLeafId()!;
      started.publishSessionSnapshot(leaf, { messages: [], entryIds: [] } as never);
      await readUntil(new RegExp(`id: ${encodeURIComponent(leaf)}\\ndata: \\{"type":"session_snapshot"`));
      expect(frames).not.toContain('"type":"connected"');
    } finally {
      abort.abort();
      await globalThis.__ompSessions?.get(sessionId)?.shutdown();
      closeRuntime();
    }
  }, { cold: true });
}, { timeout: 15_000 });

test("stopping a run keeps it stopped when a notice arrives while it stops, and the next prompt sees the notice", async () => {
  await withDrain(async ({ root, sessionId, manager }) => {
    if (!manager) throw new Error("Missing cold session fixture");
    manager.appendMessage(user("previous message"));
    manager.appendMessage(assistant());
    await manager.flush();
    cacheSessionPath(sessionId, manager.getSessionFile()!);
    globalThis.__ompSessions!.delete(sessionId);
    const closeRuntime = await openRuntime(root);
    try {
      const { session } = await startRpcSession(sessionId, manager.getSessionFile()!, undefined);
      const agent = session.inner.agent as unknown as Agent;
      const inner = session.inner as unknown as { sendCustomMessage(message: object, options: object): Promise<unknown> };
      const requests: string[] = [];
      const running = Promise.withResolvers<void>();
      agent.streamFn = (_model, context, options) => {
        requests.push(JSON.stringify(context.messages));
        const stream = createAssistantMessageEventStream();
        if (requests.length > 1) {
          stream.push({ type: "done", reason: "stop", message: assistant() });
          return stream;
        }
        stream.push({ type: "start", partial: assistant() });
        options?.signal?.addEventListener("abort", () => {
          // Extensions send a notice like this from the interrupted tool's result.
          void inner.sendCustomMessage(
            { customType: "slow-command", content: "late notice", display: false, attribution: "agent" }, { deliverAs: "aside" },
          );
          stream.push({ type: "error", reason: "aborted", error: { ...assistant(), stopReason: "aborted" } });
        });
        running.resolve();
        return stream;
      };
      await session.send({ type: "prompt", message: "long work" });
      await running.promise;
      await session.send({ type: "abort" });
      await Bun.sleep(300);
      expect(requests).toHaveLength(1);
      expect(session.isRunning()).toBe(false);
      await session.send({ type: "prompt", message: "continue" });
      for (let i = 0; i < 100 && requests.length < 2; i++) await Bun.sleep(20);
      expect(requests).toHaveLength(2);
      expect(requests[1]).toContain("late notice");
    } finally {
      await globalThis.__ompSessions?.get(sessionId)?.shutdown();
      closeRuntime();
    }
  }, { cold: true, startUnlocked: true });
}, { timeout: 15_000 });
