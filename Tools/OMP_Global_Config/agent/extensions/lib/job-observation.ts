interface EligibleRow {
  id: string;
  type: "bash" | "eval";
  startTime: number;
  label: string;
}

/**
 * snapshot running 행 중 관측 대상만 고른다. task(agent-backed) job은 기존 SubagentActivityWatch가 맡고, 이름 붙은
 * bash service는 AsyncJobManager 행이 아니므로 여기 오지 않는다.
 */
export function eligible(raw: unknown): EligibleRow | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const row = raw as { id?: unknown; type?: unknown; status?: unknown; startTime?: unknown; agentId?: unknown; label?: unknown };
  if (row.type !== "bash" && row.type !== "eval") return undefined;
  if (row.status !== "running") return undefined;
  if (typeof row.id !== "string" || !row.id) return undefined;
  if (typeof row.startTime !== "number" || !Number.isFinite(row.startTime)) return undefined;
  if (typeof row.agentId === "string" && row.agentId) return undefined;
  return { id: row.id, type: row.type, startTime: row.startTime, label: typeof row.label === "string" ? row.label : "" };
}
