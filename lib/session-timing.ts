import { sessionDuration } from "../native/server/engine";

interface TimingEntry {
  type: string;
  timestamp: string;
  message?: { role?: string };
}

/**
 * Estimate active wall-clock time from the append-only session log.
 *
 * Raw entries preserve compacted history and every executed branch exactly
 * once. Gaps ending at user messages are treated as human idle. User-initiated
 * bash entries are also boundaries because the log records only their finish
 * time, so counting the incoming gap could include arbitrary human idle.
 */
export function computeSessionTotalActiveMs(entries: readonly TimingEntry[]): number {
  // Keep Date.parse and the SDK's optional message records at the JS boundary.
  const times = new Float64Array(entries.length);
  const kinds = new Uint8Array(entries.length);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!isTimingEntry(entry.type)) continue;
    times[i] = Date.parse(entry.timestamp);
    const role = entry.type === "message" ? entry.message?.role : undefined;
    kinds[i] = role === "user" ? 2 : role === "bashExecution" ? 3 : 1;
  }
  return sessionDuration(times, kinds);
}

function isTimingEntry(type: string): boolean {
  return type === "message"
    || type === "compaction"
    || type === "branch_summary"
    || type === "custom_message";
}
