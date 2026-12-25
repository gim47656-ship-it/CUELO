import { expect, test } from "bun:test";
import { getBundledModels, getBundledProviders } from "@oh-my-pi/pi-catalog/models";
import { isRetiredModel, isRetiredModelSelector, isRetiredProvider } from "./harness-contracts/retired-providers.mjs";

test("every Jev the installed catalog sells is retired under any provider, and nothing else is", () => {
  const retired: string[] = [];
  const kept: string[] = [];
  for (const provider of getBundledProviders()) {
    for (const model of getBundledModels(provider as Parameters<typeof getBundledModels>[0])) {
      (isRetiredModel(provider, model.id) ? retired : kept).push(`${provider}/${model.id}`);
    }
  }
  expect(retired).toEqual(expect.arrayContaining(["typesafe/jev-latest", "openrouter/typesafe/jev-1.14", "openrouter/~typesafe/jev-latest"]));
  // B.AI is retired as a provider, so its ids need not name Jev.
  expect(retired.filter((id) => !id.startsWith("b-ai/") && !/jev/i.test(id))).toEqual([]);
  // The only surviving ids that mention Jev are Jeff, a different model in a similarly named namespace.
  expect(kept.filter((id) => /jev|typesafe/i.test(id) && !id.includes("eu-jev/eu-jeff-"))).toEqual([]);
});

test("role selectors are checked per fallback entry, with a level, a bare id or another spelling", () => {
  for (const selector of [
    "typesafe/jev-1.14.0", " TypeSafe/jev-latest:high", "openrouter/typesafe/jev-1.14", "vercel-ai-gateway/typesafe-ai/jev",
    "opencode-zen/jev-1.13-free", "jev-latest", "~typesafe/jev-latest", "hive/deepseek-v4.1-flash, openrouter/TypeSafe/Jev-1.16:low",
    "b-ai/deepseek-v4.1-flash:high", "anthropic/claude-opus-5,b-ai/deepseek-v4.1-flash",
  ]) expect({ selector, retired: isRetiredModelSelector(selector) }).toEqual({ selector, retired: true });
  for (const selector of [
    "openrouter/openai/gpt-6", "opencode-zen/gemini-decision-1", "nanogpt/eu-jev/eu-jeff-latest", "local/jevons-1", "local/my-jev-1",
    "typesafe-local/model", "openrouter/typesafe/my-coder", "local/typesafe-7b", "hive/deepseek-v4.1-flash,anthropic/claude-opus-5:high", "pi/smol", "agy/gemini-4", "web/exa",
  ]) expect({ selector, retired: isRetiredModelSelector(selector) }).toEqual({ selector, retired: false });
  expect(["typesafe", " TypeSafe ", "typesafe-local", "openrouter", "opencode-zen"].map(isRetiredProvider)).toEqual([true, true, false, false, false]);
});
