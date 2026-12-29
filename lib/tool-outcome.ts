export type ToolNonSuccess = "failed" | "refused" | "scriptError";

export function toolNonSuccess(result: { isError?: unknown; details?: unknown } | undefined): ToolNonSuccess | null {
  if (result?.isError === true) return "failed";
  const details = result?.details as { refused?: { by?: unknown }; scriptError?: unknown } | undefined;
  if (typeof details?.refused?.by === "string") return "refused";
  if (details?.scriptError === true) return "scriptError";
  return null;
}

/** The shell returned control, not the outcome of its background work. */
export function isBackgroundLaunch(name: unknown, details: unknown): boolean {
  if (!details || typeof details !== "object") return false;
  if ("async" in details && details.async && typeof details.async === "object"
    && "state" in details.async && details.async.state === "running") return true;
  return name === "bash" && "backgroundJobs" in details && Array.isArray(details.backgroundJobs)
    && details.backgroundJobs.some(job => job?.observeOnly === true);
}
