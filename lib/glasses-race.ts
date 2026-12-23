import type { Api, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { interpreterModel } from "./interpreter-travel";
import { getOmpRuntime } from "./omp-runtime";

/**
 * 안경 비서는 기다리는 시간이 곧 침묵이라, 같은 일을 두 구독 모델에 동시에 맡기고 먼저 온 쓸 만한
 * 답을 쓴다. 2026-12-23 측정: 도우미 한 번 haiku-5-5 1.0초, luna 1.8초(중앙값). 웹 검색은
 * haiku-4-5 5.2~6.6초, terra 6.9~8.9초.
 */
const RIVAL_HELPER = "claude-haiku-5-5";
const RIVAL_SEARCH = "claude-haiku-4-5";

/** The first run to succeed wins and the rest are aborted; when all fail, the first run's error is thrown. */
export async function fastest<T>(signal: AbortSignal, runs: readonly ((signal: AbortSignal) => Promise<T>)[]): Promise<T> {
  signal.throwIfAborted();
  const decided = new AbortController();
  const each = AbortSignal.any([signal, decided.signal]);
  try {
    return await Promise.any(runs.map((run) => run(each)));
  } catch (error) {
    throw error instanceof AggregateError ? error.errors[0] : error;
  } finally {
    decided.abort();
  }
}

/** The Claude subscription's sign-in for one model; undefined without it. A paid API key is never used. */
async function claude(id: string) {
  const { modelRegistry } = await getOmpRuntime();
  const model = modelRegistry.find("anthropic", id);
  if (!model) return undefined;
  const auth = await modelRegistry.getApiKeyAndHeaders(model);
  if (!auth.ok || !auth.apiKey?.startsWith("sk-ant-oat")) return undefined;
  return { model, options: { apiKey: auth.apiKey, headers: auth.headers, disableReasoning: true } };
}

/** Every signed-in helper model. Throws the Codex reason when there is none. */
export async function helperModels(): Promise<{ model: Model<Api>; options: SimpleStreamOptions }[]> {
  const [codex, rival] = await Promise.allSettled([interpreterModel("assist"), claude(RIVAL_HELPER)]);
  const ready = [codex, rival].flatMap((found) => found.status === "fulfilled" && found.value ? [found.value] : []);
  if (ready.length === 0 && codex.status === "rejected") throw codex.reason;
  return ready;
}

/** Search model selectors to race; undefined is the configured search chain. */
export async function searchModels(): Promise<(string | undefined)[]> {
  const rival = await claude(RIVAL_SEARCH).catch(() => undefined); // the configured chain still answers
  return rival ? [undefined, `anthropic/${RIVAL_SEARCH}`] : [undefined];
}
