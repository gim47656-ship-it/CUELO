import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createVmInventory } from "../tools/vm-build/inventory";
import { onSessionLifecycle } from "./lib/session-identity";

const inventory = createVmInventory();

export function createVmOnlyItems(load = inventory, firstWaitMs = 150) {
  return (pi: ExtensionAPI): void => {
    let pending: { first: boolean; ready: boolean; result: Promise<string | undefined> } | undefined;
    onSessionLifecycle(pi, { start: (ctx) => {
      if (ctx.agent?.kind !== "main") { pending = undefined; return; }
      const next = { first: true, ready: false, result: Promise.resolve().then(() => load(ctx.cwd)).catch(() => undefined) };
      pending = next;
      void next.result.then(() => { next.ready = true; });
    } });
    pi.on("session_shutdown", () => { pending = undefined; });
    pi.on("before_agent_start", async (event) => {
      const next = pending;
      if (!next || event.reason !== "prompt") return;
      if (!next.ready) {
        if (!next.first) return;
        next.first = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([next.result, new Promise<void>((done) => { timer = setTimeout(done, firstWaitMs); })]);
        } finally {
          clearTimeout(timer);
        }
      }
      if (!next.ready || pending !== next) return;
      pending = undefined;
      const content = await next.result;
      if (content) return { message: { customType: "vm-only-items", content, display: false, attribution: "agent" } };
    });
  };
}

export default createVmOnlyItems();
