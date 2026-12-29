import { expect, test } from "bun:test";
import { createAssistantMessageEventStream, type AssistantMessage, type Effort, type Message } from "@oh-my-pi/pi-ai";
import { AuthStorage, createAgentSession, ModelRegistry, SessionManager, Settings, type AgentSession, type CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { TIME_MATTERS } from "../elapsed-time";
import { decideAutoEffort, parseAutoEffortConfig, type AutoEffortInput } from "../lib/auto-effort-policy";

/** Runs a real session on a local fake model and returns what each request would have sent. */
async function requests(modelId: string, drive: (session: AgentSession) => Promise<unknown>, options: Partial<CreateAgentSessionOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), "time-matters-"));
  const auth = await AuthStorage.create(join(root, "agent.db"));
  const registry = new ModelRegistry(auth, join(root, "models.yml"));
  registry.registerProvider("time-test", {
    api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", apiKey: "local",
    models: [{ id: modelId, name: modelId, reasoning: options.thinkingLevel !== undefined, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 1024,
      ...(options.thinkingLevel === undefined ? {} : { thinking: { mode: "effort", efforts: ["low", "medium", "high", "xhigh", "max"] } as never }) }],
  });
  const model = registry.find("time-test", modelId)!;
  const sent: Message[][] = [];
  try {
    const { session } = await createAgentSession({
      cwd: root, agentDir: root, model, modelRegistry: registry, sessionManager: SessionManager.inMemory(root),
      settings: Settings.isolated({ "compaction.enabled": false }), disableExtensionDiscovery: true,
      preloadedExtensionPaths: [resolve(import.meta.dir, "../time-matters.ts")], bindProcessState: false,
      enableMCP: false, enableLsp: false, skipPythonPreflight: true, skills: [], rules: [], contextFiles: [], toolNames: ["read"], ...options,
    });
    const fail = (error: unknown) => { throw error; };
    await initializeExtensions(session, { reportSendError: (_action, error) => fail(error), reportRuntimeError: fail });
    session.agent.streamFn = ((_model: unknown, context: { messages: Message[] }) => {
      sent.push(structuredClone(context.messages));
      const message: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: "stop", content: [{ type: "text", text: "done" }],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => { stream.push({ type: "done", reason: "stop", message }); stream.end(); });
      return stream;
    }) as never;
    try { await drive(session); } finally { await session.dispose(); }
    return sent;
  } finally {
    auth.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const text = (message: Message) => typeof message.content === "string" ? message.content : message.content.map((part) => part.type === "text" ? part.text : "").join("");
const sentences = (messages: Message[]) => messages.filter((message) => text(message) === TIME_MATTERS).length;

test("Opus 5.6 Main gets the sentence after each prompt the user writes, without changing what was sent", async () => {
  const [first, second, wake] = await requests("claude-opus-5-6", async (session) => {
    await session.prompt("Build it.");
    await session.prompt("Now rename it.");
    await session.sendCustomMessage({ customType: "irc:incoming", content: "Background job finished.", display: false, attribution: "agent" }, { triggerTurn: true });
  });
  expect(first!.slice(-2).map(text)).toEqual([expect.stringMatching(/Build it\.$/), TIME_MATTERS]);
  expect(second!.slice(-2).map(text)).toEqual([expect.stringMatching(/Now rename it\.$/), TIME_MATTERS]);
  expect(JSON.stringify(second!.slice(0, first!.length))).toBe(JSON.stringify(first));
  // An agent's message continues the same request, so the sentence is not repeated.
  expect(text(wake!.at(-1)!)).toContain("Background job finished.");
  expect(sentences(wake!)).toBe(2);
});

test("other models and Makers get no message", async () => {
  const prompt = (session: AgentSession) => session.prompt("Build it.");
  const [other] = await requests("gpt-6.2-astra", prompt);
  const [maker] = await requests("claude-opus-5-6", prompt, { taskDepth: 1, agentName: "maker", agentId: "time-maker", parentAgentId: "time-main" });
  for (const messages of [other!, maker!]) {
    expect(text(messages.at(-1)!)).toEndWith("Build it.");
    expect(sentences(messages)).toBe(0);
  }
});

test("a pinned xhigh or max and an ultrathink request get no time pressure; Auto's own leftover level still does", async () => {
  const [xhigh, high, max] = await requests("claude-opus-5-6", async (session) => {
    await session.prompt("Prove it.");
    session.setThinkingLevel("high" as Effort);
    await session.prompt("Build it.");
    session.setThinkingLevel("max" as Effort);
    await session.prompt("Prove it again.");
  }, { thinkingLevel: "xhigh" as Effort });
  expect([xhigh!, high!, max!].map(sentences)).toEqual([0, 1, 1]);
  // Use the real short-follow-up policy. Without it the SDK tries to ask the
  // fixture's unused HTTP endpoint for a judgment until the 4s deadline.
  const key = Symbol.for("cuelo.autoThinkingPolicy");
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  const defaults = parseAutoEffortConfig(undefined);
  try {
    Reflect.set(globalThis, key, (input: AutoEffortInput) => decideAutoEffort(input, defaults));
    let leftover: unknown;
    const [deep, ordinary] = await requests("claude-opus-5-6", async (session) => {
      await session.prompt("ultrathink about the race.");
      leftover = session.thinkingLevel;
      await session.prompt("Now rename it.");
    }, { thinkingLevel: "auto" });
    expect(leftover).toBe("max");
    expect([deep!, ordinary!].map(sentences)).toEqual([0, 1]);
  } finally {
    if (previous) Object.defineProperty(globalThis, key, previous);
    else Reflect.deleteProperty(globalThis, key);
  }
});
