import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Settings } from "@oh-my-pi/pi-coding-agent";
import {
  getKnownRoleIds,
  getRoleInfo,
  isKindRole,
  LEGACY_MODEL_ROLE_ALIAS_PREFIX,
  MODEL_ROLES,
  MODEL_ROLE_IDS,
  roleCandidatePool,
  type ModelRole,
} from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { normalizeModelPatternList, resolveModelRoleValue } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { parseModelString } from "@oh-my-pi/pi-coding-agent/config/model-selector";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import type { ModelRoleAssignment, ModelRoleModelRef, ModelRoleScope } from "./api-types";
import { harnessRoles } from "./harness-roles";
import { isRetiredModel } from "./harness-contracts/retired-providers.mjs";

export type { ModelRoleAssignment, ModelRoleModelRef, ModelRoleScope };

/**
 * omp's model roles, projected onto the web UI.
 *
 * omp does not have "the" model: it has a model per *scope of work* — `default`
 * for normal turns, `smol` for cheap subagent work, `slow` for deep reasoning,
 * `plan` for plan mode, `commit` for changelog generation, and so on. The TUI
 * exposes these through `/model` and Ctrl+P; this module is the equivalent data
 * source for the browser, so both surfaces read and write the same
 * `modelRoles` record in `~/.omp/agent/config.yml`.
 */

function toModelRef(model: Model<Api>, thinkingLevel?: string): ModelRoleModelRef {
  return {
    provider: model.provider,
    modelId: model.id,
    ...(model.name ? { name: model.name } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
  };
}

/**
 * The `default` role as a plain model reference plus its selector effort.
 *
 * Session startup uses this the way pi-web used `settings.defaultModel`: as the
 * preferred model when the browser did not pick one explicitly.
 *
 * `provider/model:level`의 `:level`은 SDK와 같은 파서로 읽어 함께 싣는다. 새 세션의 초기
 * thinking level은 이 값이 정본이고, 호출자가 명시한 모델/level이 있으면 그쪽이 이긴다.
 * `:auto`는 SDK가 다시 계산하라는 뜻이므로 구체 level로 올리지 않는다.
 */
export function readDefaultModelRole(
  settings: Settings,
): { provider: string; modelId: string; thinkingLevel?: ThinkingLevel } | undefined {
  const parsed = parseModelString(settings.getModelRole("default") ?? "", { allowAutoAlias: true });
  if (!parsed) return undefined;
  const thinkingLevel = parsed.thinkingLevel === undefined || parsed.thinkingLevel === "auto" ? undefined : parsed.thinkingLevel;
  return {
    provider: parsed.provider,
    modelId: parsed.id,
    ...(thinkingLevel ? { thinkingLevel } : {}),
  };
}

/**
 * Every configured role as a plain model reference, deduplicated.
 *
 * Session startup checks these against the registry before the session can
 * spawn children on them, so a role whose model is missing from the process
 * catalog is repaired instead of silently resolved to something else. A ref the
 * registry can never hold would instead pay a discovery pass on every check, so
 * a role value is read the way the core reads it: a comma-separated fallback
 * list, ids that keep their own `:` (`qwen3:8b`), and no `pi/<role>` alias or
 * `agy/<model>` headless slot.
 */
export function readConfiguredModelRoleRefs(settings: Settings): { provider: string; modelId: string }[] {
  const seen = new Set<string>();
  const refs: { provider: string; modelId: string }[] = [];
  for (const role of getKnownRoleIds(settings)) {
    for (const selector of normalizeModelPatternList(settings.getModelRole(role))) {
      if (selector.startsWith(LEGACY_MODEL_ROLE_ALIAS_PREFIX) || selector.startsWith("agy/")) continue;
      const parsed = parseModelString(selector, { allowAutoAlias: true });
      if (!parsed || isRetiredModel(parsed.provider, parsed.id)) continue;
      const key = `${parsed.provider}/${parsed.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      refs.push({ provider: parsed.provider, modelId: parsed.id });
    }
  }
  return refs;
}

/**
 * Optional harness helper and fallback slots. They are not part of the installer's required
 * `harnessModelRoles` list (install.mjs), but the panel still offers them on a profile that never set them.
 */
export const OPTIONAL_HARNESS_ROLES = [
  "slopJudge", "ocrFallback", "draftFallback",
  "interpreterFallback", "crossReviewAnthropicFallback", "crossReviewOpenAIFallback",
] as const;

/** Harness slots the panel lists: the installer's required roles, then the optional ones. */
function panelHarnessRoles(): string[] {
  return [...new Set([...harnessRoles(), ...OPTIONAL_HARNESS_ROLES])];
}

/**
 * Every role omp knows about, with its configured selector and what that
 * selector resolves to against the currently available models.
 *
 * Chat roles resolve against the visible chat models. Model-kind roles (image, speech,
 * dictation, web, judge) resolve against the core's own per-role candidate pool — the pool the
 * image tool and friends actually draw from — because an image model is never in the chat list,
 * so a working `image` assignment used to be reported as matching no model.
 *
 * The core only knows a custom role once a profile assigns, tags, or cycles it, so the CUELO
 * harness slots the profile has not touched are appended as unset rows after omp's own order.
 * Listing them writes nothing; only an explicit `writeModelRole` does.
 */
export function listModelRoles(
  settings: Settings,
  availableModels: Model<Api>[],
  registry: Parameters<typeof roleCandidatePool>[2],
): ModelRoleAssignment[] {
  const builtinIds = new Set<string>(MODEL_ROLE_IDS);
  // The advisor role is not offered: the core advisor stays off (2026-11-28 user decision).
  const known = getKnownRoleIds(settings).filter((role) => role !== "advisor");
  const listed = new Set(known);
  const harness = panelHarnessRoles();
  const roleIds = [...known, ...harness.filter((role) => !listed.has(role))];
  return roleIds.map((role) => {
    const info = getRoleInfo(role, settings);
    const selector = settings.getModelRole(role);
    const candidates = isKindRole(role) ? roleCandidatePool(role, settings, registry) : availableModels;
    // `agy/<model>` slots run the agy headless subprocess and `agyAccount` holds Google account
    // addresses; neither names a registry model, so resolving them would only produce a false warning.
    const match = selector && role !== "agyAccount" && !selector.startsWith("agy/")
      ? resolveModelRoleValue(selector, candidates, { settings })
      : undefined;
    // A saved selector is still editable, but a model the app will refuse is not a working assignment.
    const resolution = match?.model && isRetiredModel(match.model.provider, match.model.id)
      ? { model: undefined, warning: "This model is no longer offered. Choose another model for this role." }
      : match;
    // Core `config/model-resolver.ts` warns only about a malformed thinking
    // suffix, so a selector that matches no model resolves silently. Without
    // this the panel would render a saved assignment as "not set".
    const warning = resolution?.model
      ? resolution.warning
      : resolution
        ? resolution.warning ?? `No available model matches "${selector}". The saved assignment is kept.`
        : undefined;

    return {
      role,
      ...(info.tag ? { tag: info.tag } : {}),
      name: info.name,
      ...(info.color ? { color: String(info.color) } : {}),
      builtin: builtinIds.has(role),
      harness: !builtinIds.has(role) && harness.includes(role),
      hidden: Boolean(MODEL_ROLES[role as ModelRole]?.hidden),
      ...(selector ? { selector } : {}),
      source: settings.getModelRoleSource(role),
      provenance: settings.getModelRoleProvenance(role),
      ...(resolution?.model ? { resolved: toModelRef(resolution.model, resolution.thinkingLevel) } : {}),
      ...(warning ? { warning } : {}),
    };
  });
}

/**
 * Assign (or clear) a role's model.
 *
 * `scope: "project"` writes `.omp/config.yml` next to the project so a
 * repository can pin its own reviewer or commit model; `"global"` writes the
 * user's `~/.omp/agent/config.yml`. Passing `selector: undefined` clears the
 * assignment at that layer and lets the next layer down take over.
 */
export function writeModelRole(
  settings: Settings,
  role: string,
  selector: string | undefined,
  scope: ModelRoleScope,
): void {
  if (scope === "project") {
    if (selector) settings.setProjectModelRole(role, selector);
    else settings.clearProjectModelRole(role);
    return;
  }
  settings.setModelRole(role, selector);
}
