import type { InitialModelScopeOptions, ModelScopeResult } from "./model-scope";
import { selectInitialModelScope } from "./model-scope";
import { isRetiredModel } from "./harness-contracts/retired-providers.mjs";

/**
 * Select the model a new AgentSession starts on. Called only before construction; it
 * never mutates a running session.
 *
 * 2026-11-11 user decision: a fresh session starts on the configured default model even
 * when the Anthropic account is at or over its daily share. Switching on usage ratios,
 * and the automatic return that followed, are gone; only a real provider usage-limit
 * error moves a session, through the configured retry fallback chain. An explicit
 * selection, a resumed transcript and a child therefore keep their own choice.
 */
export function selectNewSessionModel(
  scope: ModelScopeResult,
  options: InitialModelScopeOptions & {
    hasExistingMessages: boolean;
    defaultThinkingLevel?: InitialModelScopeOptions["thinkingLevel"];
  },
) {
  const scopedModels = scope.scopedModels.filter(({ model }) => !isRetiredModel(model.provider, model.id));
  if (options.hasExistingMessages) return { scopedModels, model: undefined, thinkingLevel: undefined };
  const requested = options.requestedModel ?? options.defaultModel;
  if (requested && isRetiredModel(requested.provider, requested.modelId)) {
    throw new Error(`${requested.provider}/${requested.modelId} is no longer offered`);
  }
  return selectInitialModelScope({ ...scope, scopedModels }, {
    ...options, thinkingLevel: options.thinkingLevel ?? options.defaultThinkingLevel,
  });
}
