import type { RpcSubagentRegistry } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import type { SessionRuntime } from "../native/agent";
import { mergeSubagentSnapshot } from "../subagent-snapshots";
import type { SubagentSnapshot } from "../types";

type Frame = Parameters<ConstructorParameters<typeof RpcSubagentRegistry>[1]>[0];
const collate = (a: SubagentSnapshot, b: SubagentSnapshot) => a.id.localeCompare(b.id);

// Keep SDK objects and JS strings on this side. Rust owns the retained set,
// eviction order and replay order. SubagentSnapshot also serves the browser;
// use its existing dispatch identity merge for resumed cards.
export class SubagentHistory {
  private readonly ids = new Map<string, number>();
  private readonly rows: SubagentSnapshot[] = [];
  private readonly sources: (SubagentSnapshot | undefined)[] = [];
  private ordered?: SubagentSnapshot[];
  private readonly free: number[] = [];

  constructor(private readonly runtime: SessionRuntime) {}

  private store(source: SubagentSnapshot) {
    const previous = this.ids.get(source.id);
    if (previous !== undefined && this.sources[previous] === source) return;
    const slot = previous ?? this.free.pop() ?? this.rows.length;
    const row = mergeSubagentSnapshot(previous === undefined ? undefined : this.rows[previous], source);
    this.ordered = undefined;
    this.sources[slot] = source;
    this.rows[slot] = row;
    this.ids.set(row.id, slot);
    const evicted = this.runtime.worker(slot + 1, row);
    if (evicted) {
      const index = evicted - 1;
      this.free.push(index);
      this.ids.delete(this.rows[index].id);
      this.sources[index] = undefined;
      delete this.rows[index];
    }
  }

  observe(frame: Frame, registry: RpcSubagentRegistry) {
    if (frame.type === "subagent_event") return;
    if (frame.type === "subagent_progress" || frame.payload.status === "started") {
      const id = frame.type === "subagent_progress" ? frame.payload.progress.id : frame.payload.id;
      const live = registry.getSubagents().find(row => row.id === id);
      if (live) this.store(live as unknown as SubagentSnapshot);
      return;
    }
    // Terminal frames arrive after the SDK removed its row. Preserve its last
    // progress payload but do not expose the SDK's other lifecycle-only fields.
    const item = frame.payload;
    const status = frame.payload.status;
    const previous = this.rows[this.ids.get(item.id) ?? -1];
    this.store({
      id: item.id, index: item.index ?? previous?.index ?? 0,
      agent: item.agent ?? previous?.agent ?? item.id, agentSource: item.agentSource ?? previous?.agentSource ?? "bundled",
      description: item.description ?? previous?.description, status,
      task: previous?.task, assignment: previous?.assignment,
      sessionFile: item.sessionFile ?? previous?.sessionFile, lastUpdate: Date.now(),
      parentToolCallId: item.parentToolCallId ?? previous?.parentToolCallId,
      progress: previous?.progress && { ...previous.progress, status },
    });
  }

  snapshot(registry: RpcSubagentRegistry): SubagentSnapshot[] {
    const live = registry.getSubagents() as unknown as SubagentSnapshot[];
    for (const row of live) this.store(row);
    if (this.ordered) return this.ordered.slice();
    const size = this.rows.length;
    for (const row of live) {
      if (!this.ids.has(row.id)) this.runtime.worker(this.rows.push(row), row, true);
    }
    const order = this.runtime.workerOrder(this.ids.size + this.rows.length - size);
    const result = new Array<SubagentSnapshot>(order.length);
    let start = 0;
    for (let i = 0; i < order.length; i++) {
      result[i] = this.rows[(order[i] & 0x7fffffff) - 1];
      if (order[i + 1] < 0) continue;
      if (i > start) {
        const tie = result.slice(start, i + 1).sort(collate);
        for (let j = 0; j < tie.length; j++) result[start + j] = tie[j];
      }
      start = i + 1;
    }
    this.rows.length = size;
    this.ordered = result;
    return result.slice();
  }
}
