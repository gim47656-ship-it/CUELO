import { afterEach, expect, test } from "bun:test";
import { fastest, helperModels, searchModels } from "./glasses-race";

const after = (ms: number, value: string | Error, seen?: AbortSignal[]) => async (signal: AbortSignal): Promise<string> => {
  seen?.push(signal);
  await Bun.sleep(ms);
  if (value instanceof Error) throw value;
  return value;
};
const open = new AbortController().signal;

test("the first good answer wins and stops the other request", async () => {
  const seen: AbortSignal[] = [];
  expect(await fastest(open, [after(40, "slow", seen), after(1, "fast", seen)])).toBe("fast");
  expect(seen.map((signal) => signal.aborted)).toEqual([true, true]);
});

test("a quick failure waits for the other answer; only a double failure fails", async () => {
  expect(await fastest(open, [after(1, new Error("limit")), after(10, "slow")])).toBe("slow");
  await expect(fastest(open, [after(5, new Error("first")), after(1, new Error("second"))])).rejects.toThrow("first");
});

test("a hangup reaches both requests", async () => {
  const call = new AbortController();
  const seen: AbortSignal[] = [];
  const race = fastest(call.signal, [after(10, "a", seen), after(10, "b", seen)]);
  call.abort();
  expect(seen.every((signal) => signal.aborted)).toBe(true);
  await race;
  await expect(fastest(call.signal, [after(1, "c", seen)])).rejects.toThrow();
  expect(seen).toHaveLength(2);
});

const saved = globalThis.__ompRuntimePromise;
afterEach(() => { globalThis.__ompRuntimePromise = saved; });
function signIns(keys: Partial<Record<string, string>>) {
  globalThis.__ompRuntimePromise = Promise.resolve({ settings: { getModelRole: () => undefined }, modelRegistry: {
    find: (provider: string, id: string) => ({ provider, id, input: ["text"], reasoning: true, thinking: { efforts: ["low"] } }),
    getApiKeyAndHeaders: async ({ provider }: { provider: string }) => ({ ok: provider in keys, apiKey: keys[provider] }),
  } } as never);
}
const providers = async () => (await helperModels()).map(({ model }) => model.provider);

test("only subscriptions race: a paid Claude key stays out and one sign-in is enough", async () => {
  signIns({ "openai-codex": "codex", anthropic: "sk-ant-oat01-unit" });
  expect(await providers()).toEqual(["openai-codex", "anthropic"]);
  expect(await searchModels()).toEqual([undefined, "anthropic/claude-haiku-4-5"]);
  signIns({ "openai-codex": "codex", anthropic: "sk-ant-api03-unit" });
  expect(await providers()).toEqual(["openai-codex"]);
  expect(await searchModels()).toEqual([undefined]);
  signIns({ anthropic: "sk-ant-oat01-unit" });
  expect(await providers()).toEqual(["anthropic"]);
  signIns({});
  await expect(helperModels()).rejects.toThrow("sign-in");
});
