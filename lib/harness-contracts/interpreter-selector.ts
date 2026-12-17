// Generated from Tools/OMP_Global_Config/agent/extensions/lib/interpreter-selector.ts by bin/sync-harness-contracts.mjs. Edit the source, then rerun the script.
/** Only an exact model reference may select a fallback. Auto leaves depth to the caller. */
export function interpreterSelector(value: string | undefined) {
  if (!value) return;
  const match = /^([^/:\s]+)\/([^:\s]+)(?::(minimal|low|medium|high|xhigh|auto))?$/.exec(value);
  if (!match) return;
  const [, provider, id, depth] = match;
  return { provider, id, model: `${provider}/${id}`, effort: depth === "auto" ? undefined : depth };
}
