// Generated from Tools/OMP_Global_Config/agent/extensions/lib/spawn-brief.mjs by bin/sync-harness-contracts.mjs. Edit the source, then rerun the script.
/** @param {unknown} item @returns {item is { task?: unknown, steps?: unknown }} */
function isSpawnItem(item) {
  return item !== null && typeof item === "object" && !Array.isArray(item);
}

/** @param {unknown} item @returns {string[] | undefined} */
export function readSpawnSteps(item) {
  if (!isSpawnItem(item) || item.task !== undefined) return undefined;
  const { steps } = item;
  return Array.isArray(steps) && steps.length > 0 &&
    steps.every((step) => typeof step === "string" && step.trim() !== "") ? steps : undefined;
}

/** The first instruction owns dispatch metadata; full-text readers must opt into later steps.
 * @param {unknown} item @param {"first" | "all"} [scope] @returns {string | undefined}
 */
export function readSpawnBrief(item, scope = "first") {
  if (!isSpawnItem(item)) return undefined;
  if (item.steps === undefined) return typeof item.task === "string" ? item.task : undefined;
  const steps = readSpawnSteps(item);
  return scope === "all" ? steps?.join("\n\n") : steps?.[0];
}

/** Replace only the first instruction of an already-validated spawn item.
 * @param {object} item @param {string} text @returns {Record<string, unknown>}
 */
export function rewriteSpawnBrief(item, text) {
  const steps = readSpawnSteps(item);
  if (steps === undefined) return { ...item, task: text };
  const next = steps.slice();
  next[0] = text;
  return { ...item, steps: next };
}
