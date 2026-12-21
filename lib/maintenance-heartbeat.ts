import { getUpdateMutationBlock, type UpdateMutationBlock } from "./update-maintenance";

export type MaintenanceListener = (block: UpdateMutationBlock) => void;

export interface MaintenanceWatch {
  /** Each listener receives every new `requestId:phase` a tick reads once, starting with the one its first tick reads. */
  subscribe(listener: MaintenanceListener): () => void;
  /** One receipt read for all listeners. The interval calls it; tests call it directly. */
  tick(): void;
  readonly listenerCount: number;
}

declare global {
  // One maintenance poller per server process, shared by every open agent SSE stream.
  var __cueloMaintenanceWatch: MaintenanceWatch | undefined;
}

export function createMaintenanceWatch(read: () => UpdateMutationBlock | null, intervalMs: number): MaintenanceWatch {
  // Last frame each listener received. A null block keeps it, so a repeated phase is never resent.
  const listeners = new Map<MaintenanceListener, string>();
  let timer: ReturnType<typeof setInterval> | undefined;
  const watch: MaintenanceWatch = {
    subscribe(listener) {
      listeners.set(listener, "");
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
      if (!block) return;
      const frame = `${block.requestId}:${block.phase}`;
      for (const [listener, last] of [...listeners]) {
        if (last === frame || !listeners.has(listener)) continue;
        listeners.set(listener, frame);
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
export function subscribeUpdateMaintenance(listener: MaintenanceListener): () => void {
  globalThis.__cueloMaintenanceWatch ??= createMaintenanceWatch(getUpdateMutationBlock, 2_000);
  return globalThis.__cueloMaintenanceWatch.subscribe(listener);
}
