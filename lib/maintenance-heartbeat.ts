import { getUpdateMutationBlock, type UpdateMutationBlock } from "./update-maintenance";

export type MaintenanceListener = (block: UpdateMutationBlock) => void;

export interface MaintenanceWatch {
  /**
   * Each listener receives every new `requestId:phase` a tick reads once, starting with the one its first tick reads.
   * With `onEnd` it also hears that maintenance is over, and a later repeat of the phase is sent again.
   */
  subscribe(listener: MaintenanceListener, onEnd?: () => void): () => void;
  /** One receipt read for all listeners. The interval calls it; tests call it directly. */
  tick(): void;
  readonly listenerCount: number;
}

declare global {
  // One maintenance poller per server process, shared by every open agent SSE stream.
  var __cueloMaintenanceWatch: MaintenanceWatch | undefined;
}

const NOTHING_ACTIVE = "none";

export function createMaintenanceWatch(read: () => UpdateMutationBlock | null, intervalMs: number): MaintenanceWatch {
  // Last frame each listener received. A null block keeps it unless the listener has `onEnd`, so a repeated phase is never resent.
  const listeners = new Map<MaintenanceListener, { last: string; onEnd?: () => void }>();
  let timer: ReturnType<typeof setInterval> | undefined;
  const watch: MaintenanceWatch = {
    subscribe(listener, onEnd) {
      listeners.set(listener, { last: "", onEnd });
      timer ??= setInterval(watch.tick, intervalMs);
      return () => {
        if (!listeners.delete(listener) || listeners.size > 0 || timer === undefined) return;
        clearInterval(timer);
        timer = undefined;
      };
    },
    tick() {
      let block: UpdateMutationBlock | null;
      try {
        block = read();
      } catch {
        // 공유 receipt를 읽지 못하면 ordinary SSE를 유지하고 worker 쪽 fail-closed 판정에 맡긴다.
        return;
      }
      if (!block) {
        for (const entry of [...listeners.values()]) {
          if (!entry.onEnd || entry.last === NOTHING_ACTIVE) continue;
          entry.last = NOTHING_ACTIVE;
          try { entry.onEnd(); } catch { /* A closed stream's write must not stop delivery to the other streams. */ }
        }
        return;
      }
      const frame = `${block.requestId}:${block.phase}`;
      for (const [listener, entry] of [...listeners]) {
        if (entry.last === frame || !listeners.has(listener)) continue;
        entry.last = frame;
        try {
          listener(block);
        } catch {
          // A closed stream's write must not stop delivery to the other streams.
        }
      }
    },
    get listenerCount() {
      return listeners.size;
    },
  };
  return watch;
}

/** Subscribe to update maintenance phases through the process-wide 2-second poller. */
export function subscribeUpdateMaintenance(listener: MaintenanceListener, onEnd?: () => void): () => void {
  globalThis.__cueloMaintenanceWatch ??= createMaintenanceWatch(getUpdateMutationBlock, 2_000);
  return globalThis.__cueloMaintenanceWatch.subscribe(listener, onEnd);
}
