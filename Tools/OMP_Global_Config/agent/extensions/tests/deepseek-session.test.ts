import { expect, test } from "bun:test";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const cwd = process.cwd();
const hive = { provider: "hive", api: "openai-completions", id: "deepseek-ai/deepseek-v4.1-flash-1017" };
const system = { role: "system", content: "Confirm before deployment." };
const user = { role: "user", content: "인증 실패 로그 해석" };
const request = { model: hive.id, messages: [system, user], reasoning_effort: "high", tools: [] };

async function session(manager = SessionManager.inMemory(cwd), child = false) {
  const loaded = await loadExtensions([import.meta.resolveSync("../deepseek-session.ts")], cwd);
  expect(loaded.errors).toEqual([]);
  const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, cwd, manager, {} as never,
    undefined, undefined, undefined, undefined, child ? { kind: "sub", id: "task", name: "task", depth: 1 } : undefined);
  runner.onError(error => { throw new Error(error.error); });
  loaded.runtime.appendEntry = manager.appendCustomEntry.bind(manager);
  runner.initialize(loaded.runtime, { getModel: () => hive } as never);
  return {
    send: (payload: unknown = request, model = hive) => runner.emitBeforeProviderRequest(payload, model as never),
    input: (text: string, source: "rpc" | "extension" = "rpc") => runner.emitInput(text, undefined, source),
  };
}

test("only main DeepSeek requests gain one system message; existing instructions and payload survive", async () => {
  const main = await session();
  const first = await main.send();
  expect(first).toEqual({ ...request, messages: [system, { role: "system", content: expect.any(String) }, user] });
  expect(await main.send(first)).toBe(first);
  expect(request.messages).toEqual([system, user]);
  for (const model of [
    { ...hive, id: "zai-org/glm-5.3-flash" }, { ...hive, provider: "other" },
    { provider: "openai-codex", id: "gpt-6.3-astra", api: "openai-codex-responses" },
    { provider: "anthropic", id: "claude", api: "anthropic-messages" },
  ]) {
    const body = { ...request, model: model.id };
    expect(await main.send(body, model)).toBe(body);
    if (body.model !== hive.id) expect(await main.send(body, hive)).toBe(body);
  }
  const direct = { ...hive, provider: "deepseek", id: "deepseek-chat" };
  expect(await main.send({ ...request, model: direct.id }, direct)).toMatchObject({
    model: direct.id, messages: [system, { role: "system", content: expect.any(String) }, user],
  });
  const child = await session(undefined, true);
  expect(await child.send()).toBe(request);
  expect(await main.send()).toEqual(first);
});

test("RPC setting follows the active branch across reloads, not other sessions or injected text", async () => {
  const manager = SessionManager.inMemory(cwd);
  const a = await session(manager);
  const b = await session();
  expect(await a.input("/deepseek-session off")).toEqual({ handled: true });
  const restored = await session(manager);
  await restored.input("/deepseek-session status");
  await restored.input("/deepseek-session on", "extension");
  expect(await restored.input("/deepseek-session on\n추가 요청")).toEqual({});
  expect(await restored.send()).toBe(request);
  expect(await b.send()).not.toBe(request);
  await restored.input("/deepseek-session on");
  expect(await restored.send()).toEqual(await b.send());
});
