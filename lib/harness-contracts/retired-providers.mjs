// Generated from Tools/OMP_Global_Config/agent/extensions/lib/retired-providers.mjs by bin/sync-harness-contracts.mjs. Edit the source, then rerun the script.
/**
 * Providers and models the product no longer offers. A retired provider stays out of every provider list and
 * cannot get a new credential or login through the app; a retired model cannot be picked or assigned to a role.
 * Stored credentials (and removing them), session history and past usage rows are left exactly as they are:
 * this only closes the way in.
 *
 * `b-ai` (B.AI) was retired on 2026-11-19 and `typesafe` (TypeSafe, the Jev judge) on 2026-12-25, both at the
 * user's request.
 *
 * Plain JS without imports, because the dependency-free installer shares it with the app.
 *
 * @type {Record<string, true>}
 */
const RETIRED_PROVIDERS = { "b-ai": true, typesafe: true };

/**
 * Jev as other providers resell it: `typesafe/jev-1.14`, `~typesafe/jev-latest`, `typesafe-ai/jev`, `jev-1.13-free`.
 * Only the last path segment decides, and it must be a Jev name in full, so `typesafe/my-coder`,
 * `eu-jev/eu-jeff-1.0.0` and `jevons-1` stay available.
 */
const JEV_MODEL_ID = /(?:^|\/)jev(?:-(?:latest|router|\d[\w.-]*))?(?::[^/]*)?$/i;

/**
 * @param {string} provider
 * @returns {boolean}
 */
export function isRetiredProvider(provider) {
  // The model registry matches provider ids after trim + lower-case, so the guard has to as well.
  return Object.hasOwn(RETIRED_PROVIDERS, provider.trim().toLowerCase());
}

/**
 * @param {string} provider
 * @param {string} modelId
 * @returns {boolean}
 */
export function isRetiredModel(provider, modelId) {
  return isRetiredProvider(provider) || JEV_MODEL_ID.test(modelId.trim());
}

/**
 * omp's role selector: `provider/modelId[:level]` or a bare model id, comma-separated when it lists fallbacks.
 *
 * @param {string} selector
 * @returns {boolean}
 */
export function isRetiredModelSelector(selector) {
  return selector.split(",").some((entry) => {
    const slash = entry.indexOf("/");
    return isRetiredModel(slash > 0 ? entry.slice(0, slash) : "", entry.slice(slash + 1));
  });
}
