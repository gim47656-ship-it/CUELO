import type { Api, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { InterpreterTextError, interpreterModel } from "./interpreter-travel";
import { getOmpRuntime } from "./omp-runtime";

/**
 * 안경 비서는 기다리는 시간이 곧 침묵이라, 같은 일을 여러 모델에 동시에 맡기고 먼저 온 쓸 만한
 * 답을 쓴다. 2026-12-23 측정: 도우미 한 번 deepseek-flash 0.5초, haiku-5-5 1.0초, luna 1.6초(중앙값).
 * 웹 검색은 haiku-4-5 5.2~6.6초, terra 6.9~8.9초.
 */
const RIVAL_HELPER = "claude-haiku-5-5";
const RIVAL_SEARCH = "claude-haiku-4-5";
const QUICK_HELPER = "deepseek-flash";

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

/** The configured image model at low effort, or with reasoning off where it has none: here waiting costs more than depth. A model that can only think longer stays out. */
async function quickScanModel() {
  const { model, options: { apiKey, headers } } = await interpreterModel("scan");
  const effort = model.thinking?.efforts.find((level) => level === "low");
  if (!effort && model.thinking?.requiresEffort) throw new InterpreterTextError("No low-effort image model", "live-upstream", 502);
  return { model, options: { apiKey, headers, ...(effort ? { reasoning: effort } : { disableReasoning: true }) } };
}

/** Every signed-in helper model; "scan" asks for ones that read images. Throws the Codex reason when there is none. */
export async function helperModels(task: "assist" | "scan" = "assist"): Promise<{ model: Model<Api>; options: SimpleStreamOptions }[]> {
  const [codex, rival] = await Promise.allSettled([task === "scan" ? quickScanModel() : interpreterModel("assist"), claude(RIVAL_HELPER)]);
  const ready = [codex, rival].flatMap((found) => found.status === "fulfilled" && found.value ? [found.value] : [])
    .filter(({ model }) => task !== "scan" || model.input.includes("image"));
  if (ready.length === 0 && codex.status === "rejected") throw codex.reason;
  return ready;
}

/**
 * The official DeepSeek API, paid per use. On 2026-12-23 the user approved the cost on the condition
 * that saved memories are never sent there, so it only joins the others and never replaces them.
 */
export async function quickHelperModel(): Promise<{ model: Model<Api>; options: SimpleStreamOptions } | undefined> {
  const { modelRegistry } = await getOmpRuntime();
  const model = modelRegistry.find("deepseek", QUICK_HELPER);
  if (!model) return undefined;
  const auth = await modelRegistry.getApiKeyAndHeaders(model);
  return auth.ok && auth.apiKey ? { model, options: { apiKey: auth.apiKey, headers: auth.headers, disableReasoning: true } } : undefined;
}

/** Search model selectors to race; undefined is the configured search chain. */
export async function searchModels(): Promise<(string | undefined)[]> {
  const rival = await claude(RIVAL_SEARCH).catch(() => undefined); // the configured chain still answers
  return rival ? [undefined, `anthropic/${RIVAL_SEARCH}`] : [undefined];
}
