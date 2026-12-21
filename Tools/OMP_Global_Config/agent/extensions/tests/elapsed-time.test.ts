import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type ImageContent, type Message, type ToolResultMessage, type UserMessage } from "@oh-my-pi/pi-ai";
import { AuthStorage, createAgentSession, ModelRegistry, SessionManager, Settings, type AgentSession, type ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import elapsedTime from "../elapsed-time";

const sentence = "Time matters here: do not spend time that can be avoided, and the earlier a correct result is obtained, the better.";
const user = (timestamp = 1000, content: UserMessage["content"] = "Task"): UserMessage => ({ role: "user", timestamp, content });
const assistant: AssistantMessage = {
  role: "assistant", timestamp: 2000, content: [{ type: "text", text: "working" }],
  api: "openai-completions", provider: "elapsed-test", model: "fake", stopReason: "stop",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
};
const used = (timestamp: number, input: number, cacheRead: number, output: number, cacheWrite = 0): AssistantMessage =>
  ({ ...assistant, timestamp, usage: { ...assistant.usage, input, cacheRead, cacheWrite, output, totalTokens: input + cacheRead + cacheWrite + output } });
const result = (id: string, timestamp: number, content: ToolResultMessage["content"] = [{ type: "text", text: "result" }]): ToolResultMessage =>
  ({ role: "toolResult", toolCallId: id, toolName: "read", timestamp, content, isError: false });
const image: ImageContent = { type: "image", data: "unchanged", mimeType: "image/png" };

function harness(kind = "sub", name = "maker", manager?: Pick<SessionManager, "getBranch">) {
  let handler: (event: { messages: AgentMessage[] }, ctx: unknown) => { messages: AgentMessage[] } | undefined;
  elapsedTime({ on: (event: string, callback: typeof handler) => {
    expect(event).toBe("context");
    handler = callback;
  } } as unknown as ExtensionAPI);
  return (messages: AgentMessage[]) => handler!({ messages: structuredClone(messages) }, {
    agent: { kind, name },
    sessionManager: manager ?? { getBranch: () => messages.map((message) => ({ type: "message", message })) },
  })?.messages;
}
function contentOf(message: AgentMessage | undefined) {
  return message && "content" in message ? message.content : undefined;
}
function texts(message: AgentMessage | undefined) {
  const content = contentOf(message);
  return typeof content === "string" ? content : content?.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n") ?? "";
}

describe("Maker meter", () => {
  test("appends the sentence once and a separate first-request meter without ctx or mutation", () => {
    const input = [user()];
    const output = harness()(input)!;
    expect(contentOf(output[0])).toEqual([{ type: "text", text: `Task\n\n${sentence}` }, { type: "text", text: "[meter turn=1 elapsed=0s]" }]);
    expect(input).toEqual([user()]);
  });

  test("keeps earlier sent bytes across three deep-copied requests and parallel results", () => {
    const run = harness();
    const original = [user()];
    const first = run(original)!;
    const responded = used(2000, 1000, 0, 200);
    const secondInput = [...original, responded, result("a", 5000), result("b", 8500)];
    const second = run(secondInput)!;
    expect(JSON.stringify(second[0])).toBe(JSON.stringify(first[0]));
    expect(second[1]).toEqual(responded);
    expect(texts(second[2])).toBe("result\n\n[meter turn=2 elapsed=4s ctx=1k]");
    expect(second.slice(0, 3)).toEqual(run(secondInput.slice(0, 3))!);
    expect(texts(second[3])).toBe("result\n\n[meter turn=2 elapsed=7s ctx=1k]");
    const third = run([...secondInput, used(9000, 60000, 8000, 400), result("c", 13100)])!;
    expect(JSON.stringify(third.slice(0, 4))).toBe(JSON.stringify(second));
    expect(texts(third[5])).toBe("result\n\n[meter turn=3 elapsed=12s ctx=68k]");
    expect(JSON.stringify(third).split(sentence)).toHaveLength(2);
    expect(secondInput[3]).toEqual(result("b", 8500));
  });

  test("ctx sums input, cache read/write and output; error and aborted responses neither count a turn nor set ctx", () => {
    const output = harness()([user(), used(2000, 300, 100, 50, 25), result("a", 3000), { ...used(4000, 90000, 0, 0), stopReason: "error" },
      result("b", 5000), { ...used(5500, 80000, 0, 0), stopReason: "aborted" }, result("c", 6000)])!;
    expect(texts(output[2])).toBe("result\n\n[meter turn=2 elapsed=2s ctx=475]");
    expect(texts(output[4])).toBe("result\n\n[meter turn=2 elapsed=4s ctx=475]");
    expect(texts(output[6])).toBe("result\n\n[meter turn=2 elapsed=5s ctx=475]");
  });

  test("a later completed response with zero or missing usage clears a known ctx instead of keeping it", () => {
    const noUsage = { ...assistant, timestamp: 6000, usage: undefined } as unknown as AssistantMessage;
    const output = harness()([user(), used(2000, 60000, 8000, 400), result("a", 3000), { ...assistant, timestamp: 4000 }, result("b", 5000),
      noUsage, result("c", 7000), used(8000, 70000, 0, 0), result("d", 9000)])!;
    expect(texts(output[2])).toBe("result\n\n[meter turn=2 elapsed=2s ctx=68k]");
    expect(texts(output[4])).toBe("result\n\n[meter turn=3 elapsed=4s]");
    expect(texts(output[6])).toBe("result\n\n[meter turn=4 elapsed=6s]");
    expect(texts(output[8])).toBe("result\n\n[meter turn=5 elapsed=8s ctx=70k]");
  });

  test("re-rendering already decorated input adds no second sentence or meter", () => {
    const run = harness();
    for (const input of [[user()], [user(), used(2000, 1000, 0, 200), result("a", 5000), result("b", 8500)],
      [user(1000, [{ type: "text", text: "Task" }, image]), assistant, result("a", 4000, [image])],
      [user(), assistant, { role: "custom" as const, customType: "irc:incoming", content: "Continue", timestamp: 5000, display: true }]]) {
      const once = run(input)!;
      expect(JSON.stringify(run(once))).toBe(JSON.stringify(once));
      expect(JSON.stringify(once).split(sentence)).toHaveLength(2);
    }
  });

  test("reload and no-new-input retries reproduce arrival-based clocks, not current wall time", () => {
    const input = [user(), assistant, result("a", 253999)];
    const first = harness()(input)!;
    const afterReload = harness()(input)!;
    expect(JSON.stringify(afterReload)).toBe(JSON.stringify(first));
    expect(texts(first[2])).toBe("result\n\n[meter turn=2 elapsed=252s]");
    const retry = harness()([...input, used(999999, 5000, 0, 0), used(1999999, 7000, 0, 0)])!;
    expect(JSON.stringify(retry.slice(0, 3))).toBe(JSON.stringify(first));
  });

  test("preserves images and metadata and appends in the last tool-result text block", () => {
    const input = [user(1000, [{ type: "text", text: "Task" }, image]), assistant,
      { ...result("a", 4000, [{ type: "text", text: "one" }, { type: "text", text: "two" }, image]), details: { extra: true }, isError: true }];
    const output = harness()(input)!;
    expect(contentOf(output[0])).toEqual([{ type: "text", text: `Task\n\n${sentence}` }, image, { type: "text", text: "[meter turn=1 elapsed=0s]" }]);
    expect(output[2]).toEqual({ ...input[2], content: [{ type: "text", text: "one" }, { type: "text", text: "two\n\n[meter turn=2 elapsed=3s]" }, image] });
    const imageOnly = harness()([user(), assistant, result("a", 5000, [image])])!;
    expect(contentOf(imageOnly[2])).toEqual([image, { type: "text", text: "[meter turn=2 elapsed=4s]" }]);
  });

  test("stamps a new parent IRC steer, leaves developer content untouched, and clamps negative time", () => {
    const developer = { role: "developer" as const, content: "stable", timestamp: 6000 };
    const steer = { role: "custom" as const, customType: "irc:incoming", content: "Continue", timestamp: 5000, display: true };
    const prefix = [user(), assistant, result("a", 4000)];
    const run = harness();
    const before = run(prefix)!;
    expect(JSON.stringify(run([...prefix, steer])!.slice(0, 3))).toBe(JSON.stringify(before));
    const output = harness()([user(), assistant, steer, developer])!;
    expect(texts(output[2])).toBe("Continue\n[meter turn=2 elapsed=4s]");
    expect(output[3]).toEqual(developer);
    expect(texts(harness()([user(), assistant, result("a", 0)])![2])).toEndWith("[meter turn=2 elapsed=0s]");
  });

  test("R1-ANT-1: compaction that drops the task keeps the retained meter bytes and adds no sentence", async () => {
    const manager = SessionManager.inMemory(process.cwd());
    try {
      manager.appendMessage(user());
      manager.appendMessage(used(2000, 1000, 0, 200));
      manager.appendMessage(result("a", 4000));
      manager.appendMessage(used(5000, 60000, 8000, 400));
      const kept = manager.appendMessage(result("b", 253999));
      const before = harness("sub", "maker", manager)(manager.buildSessionContext().messages)!;
      expect(texts(before.at(-1))).toBe("result\n\n[meter turn=3 elapsed=252s ctx=68k]");
      manager.appendCompaction("Task summary", undefined, kept, 50000);
      const compacted = manager.buildSessionContext().messages;
      expect(compacted.some((message) => message.role === "user" || message.role === "assistant")).toBe(false);
      const first = harness("sub", "maker", manager)(compacted)!;
      expect(JSON.stringify(first.at(-1))).toBe(JSON.stringify(before.at(-1)));
      manager.appendMessage(used(254999, 70000, 0, 0));
      manager.appendMessage(user(301999, "Continue"));
      const next = harness("sub", "maker", manager)(manager.buildSessionContext().messages)!;
      expect(texts(next.at(-1))).toBe("Continue\n[meter turn=4 elapsed=300s ctx=70k]");
      expect(JSON.stringify(next.slice(0, first.length))).toBe(JSON.stringify(first));
      expect(JSON.stringify(next)).not.toContain(sentence);
      expect(JSON.stringify(harness("sub", "maker", manager)(next))).toBe(JSON.stringify(next));
    } finally {
      await manager.close();
    }
  });

  test("compaction that drops a zero-usage then aborted response keeps ctx cleared and the turn uncounted", async () => {
    const manager = SessionManager.inMemory(process.cwd());
    try {
      manager.appendMessage(user());
      manager.appendMessage(used(2000, 60000, 8000, 400));
      manager.appendMessage(result("a", 3000));
      manager.appendMessage({ ...assistant, timestamp: 4000 });
      manager.appendMessage({ ...used(6000, 90000, 0, 0), stopReason: "aborted" });
      const kept = manager.appendMessage(user(9000, "Retry"));
      const before = harness("sub", "maker", manager)(manager.buildSessionContext().messages)!;
      expect(texts(before.at(-1))).toBe("Retry\n[meter turn=3 elapsed=8s]");
      manager.appendCompaction("Task summary", undefined, kept, 50000);
      const after = harness("sub", "maker", manager)(manager.buildSessionContext().messages)!;
      expect(JSON.stringify(after.at(-1))).toBe(JSON.stringify(before.at(-1)));
      expect(JSON.stringify(after)).not.toContain(sentence);
    } finally {
      await manager.close();
    }
  });

  test("compaction that keeps the task reproduces every pre-compaction byte with one sentence", async () => {
    const manager = SessionManager.inMemory(process.cwd());
    try {
      const task = manager.appendMessage(user());
      manager.appendMessage(used(2000, 1000, 0, 200));
      manager.appendMessage(result("a", 4000));
      const before = harness("sub", "maker", manager)(manager.buildSessionContext().messages)!;
      manager.appendCompaction("Task summary", undefined, task, 50000);
      const after = harness("sub", "maker", manager)(manager.buildSessionContext().messages)!;
      expect(after[0].role).toBe("compactionSummary");
      expect(JSON.stringify(after.slice(1))).toBe(JSON.stringify(before));
      expect(JSON.stringify(after).split(sentence)).toHaveLength(2);
      expect(JSON.stringify(harness("sub", "maker", manager)(after))).toBe(JSON.stringify(after));
    } finally {
      await manager.close();
    }
  });

  test.each([["main", "main"], ["main", "maker"], ["sub", "advisor"], ["sub", "reviewer"], ["sub", "sub"]])("does not alter %s/%s", (kind, name) => {
    expect(harness(kind, name)([user(), assistant, result("a", 4000)])).toBeUndefined();
  });

  test("does not invent a task for empty or tool-only context", () => {
    expect(harness()([])).toBeUndefined();
    expect(harness()([result("a", 5000)])).toBeUndefined();
  });

  test("R2-ANT-1: pre-task content is not retroactively stamped when the first task arrives", () => {
    const prior = result("before-task", 5000);
    const run = harness();
    expect(run([prior])).toBeUndefined();
    const output = run([prior, assistant, user(9000)])!;
    expect(output[0]).toEqual(prior);
    expect(texts(output[2])).toBe(`Task\n\n${sentence}\n[meter turn=1 elapsed=0s]`);
  });
});

// Actual SDK loading, raw-history cloning, conversion and agent tool loop, without provider traffic.
test.each([false, true])("loaded SDK read-tool round trip preserves the prefix (live IRC aside=%s)", async (injectSteer) => {
  const root = mkdtempSync(join(tmpdir(), "elapsed-time-sdk-"));
  const auth = await AuthStorage.create(join(root, "agent.db"));
  const registry = new ModelRegistry(auth, join(root, "models.yml"));
  registry.registerProvider("elapsed-test", {
    api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", apiKey: "local",
    models: [{ id: "fake", name: "fake", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 1024 }],
  });
  const model = registry.find("elapsed-test", "fake")!;
  const manager = SessionManager.create(root, join(root, "sessions"));
  let session: AgentSession | undefined;
  try {
    ({ session } = await createAgentSession({
      cwd: root, agentDir: root, model, modelRegistry: registry, sessionManager: manager,
      settings: Settings.isolated({ tools: { approvalMode: "yolo" }, compaction: { enabled: false } } as never),
      preloadedExtensionPaths: [resolve(import.meta.dir, "../elapsed-time.ts")], disableExtensionDiscovery: true,
      bindProcessState: false, taskDepth: 1, agentName: "maker", agentId: "elapsed-maker", parentAgentId: "elapsed-main",
      enableMCP: false, enableLsp: false, skipPythonPreflight: true, skills: [], rules: [], contextFiles: [], toolNames: ["read"],
    }));
    const requests: Array<{ system: string | undefined; messages: Message[] }> = [];
    session.agent.streamFn = ((_model: unknown, context: { systemPrompt?: string; messages: Message[] }) => {
      requests.push({ system: context.systemPrompt, messages: structuredClone(context.messages) });
      const first = requests.length === 1;
      const stream = createAssistantMessageEventStream();
      const message = {
        role: "assistant" as const, api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        usage: { input: first ? 1500 : 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: first ? 1500 : 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        content: first ? [{ type: "toolCall" as const, id: "elapsed-read", name: "read", arguments: { path: import.meta.path, i: "Reading clock fixture" } }] : [{ type: "text" as const, text: "done" }],
        stopReason: first ? "toolUse" as const : "stop" as const,
      };
      queueMicrotask(async () => {
        stream.push({ type: "start", partial: message });
        if (first && injectSteer) await session!.sendCustomMessage({
          customType: "irc:incoming", content: "Continue the same task.", display: false, attribution: "agent",
        }, { deliverAs: "aside" });
        if (first) stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: message.content[0] as never, partial: message });
        stream.push({ type: "done", reason: first ? "toolUse" : "stop", message });
        stream.end();
      });
      return stream;
    }) as never;
    await session.prompt("Read the fixture once and finish.");
    expect(requests).toHaveLength(2);
    expect(requests[1].system).toBe(requests[0].system);
    const initial = requests[0].messages.find((message) => message.role === "user")!;
    expect(texts(initial)).toContain(sentence);
    expect(texts(initial)).toContain("[meter turn=1 elapsed=0s]");
    expect(JSON.stringify(requests[1].messages.find((message) => message.role === "user"))).toBe(JSON.stringify(initial));
    const tool = requests[1].messages.find((message) => message.role === "toolResult")!;
    if (!injectSteer) expect(texts(tool)).toMatch(/\n\n\[meter turn=2 elapsed=\d+s ctx=2k\]$/);
    else expect(requests[1].messages.some((message) => texts(message).includes("Continue the same task.") && /\[meter turn=2 elapsed=\d+s ctx=2k\]$/.test(texts(message)))).toBe(true);
    expect(tool.role === "toolResult" && tool.isError).toBe(false);
    expect(texts(session.agent.state.messages.find((message) => message.role === "user"))).not.toContain(sentence);
    expect(texts(session.agent.state.messages.find((message) => message.role === "toolResult"))).not.toMatch(/\[meter /);
    expect(manager.getEntries().some((entry) => entry.type === "custom" && (entry.customType.includes("elapsed") || entry.customType.includes("meter")))).toBe(false);
  } finally {
    await session?.dispose();
    await manager.close();
    auth.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
