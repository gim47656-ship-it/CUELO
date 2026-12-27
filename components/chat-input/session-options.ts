import { useAccountLabel } from "@/hooks/useAccountLabel";
import { MAIN_PRESETS } from "@/lib/hanse-resource-client";
import { modelPickKey, readModelPicks, recordModelPick, writeModelPicks } from "@/lib/model-picks";
import type { ThinkingCeiling } from "@/lib/thinking-ceiling";
import type { ModelRoleAssignment } from "@/lib/api-types";

export interface ModelOption {
  provider: string;
  modelId: string;
  name: string;
}

const MODEL_OPTION_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function compareModelOptions(a: ModelOption, b: ModelOption): number {
  return MODEL_OPTION_COLLATOR.compare(a.name || a.modelId, b.name || b.modelId)
    || MODEL_OPTION_COLLATOR.compare(a.provider, b.provider)
    || MODEL_OPTION_COLLATOR.compare(a.modelId, b.modelId);
}

// Presets are account slots, not just models. Do not infer a slot from
// browser preferences, an enabled provider or the last answer's credential.
export function useActivePreset(sessionId: string | undefined, provider: string | undefined,
  isNew: boolean, newSessionAccount: number | null | undefined) {
  const account = useAccountLabel(sessionId, provider, undefined);
  return MAIN_PRESETS.find(entry => entry.provider === provider && (entry.oauthPosition === undefined
    || (isNew ? entry.oauthPosition === newSessionAccount : entry.alias === account?.alias)));
}

export function availableModels(list: readonly { provider: string; id: string; name: string }[] | undefined,
  names: Record<string, string> | undefined, provider: string | undefined): ModelOption[] {
  const models = list?.length ? list.map(m => ({ provider: m.provider, modelId: m.id, name: m.name }))
    : Object.entries(names ?? {}).map(([modelId, name]) => ({ provider: provider ?? "unknown", modelId, name }));
  return models.sort(compareModelOptions);
}

export function selectableRoles(roles: ModelRoleAssignment[] | undefined, presetProvider: string | null) {
  return presetProvider ? [] : (roles ?? []).filter(role => !role.hidden && role.resolved);
}

export function rememberPick(option: ModelOption) {
  const next = recordModelPick(readModelPicks(), modelPickKey(option.provider, option.modelId));
  writeModelPicks(next);
  return next;
}

export const THINKING_LEVELS = ["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const ceilings = ["low", "medium", "high", "xhigh", "max"] as const satisfies readonly ThinkingCeiling[];

export function thinkingOptions(available?: string[] | null) {
  const supports = (level: string) => !available || available.includes(level);
  return [
    { level: "auto" as const, ceiling: null },
    ...ceilings.filter(supports).map(ceiling => ({ level: "auto" as const, ceiling })),
    ...THINKING_LEVELS.filter(level => level !== "auto" && supports(level)).map(level => ({ level, ceiling: null })),
  ];
}

export function thinkingLabel(level: string, ceiling?: ThinkingCeiling | null, map?: Record<string, string | null> | null) {
  if (level === "auto") return ceiling ? `auto ≤ ${map?.[ceiling] ?? ceiling}` : "auto";
  return map?.[level] ?? level;
}
