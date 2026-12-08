import { createAgentSession, SessionManager } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { getRpcSession } from "../rpc-manager";
import { createSidechatService } from "./sidechat-service.mjs";

/**
 * The web server's side chat: the shared sidechat service bound to this process's omp SDK and to
 * the live sessions rpc-manager already holds. Reading the live model here instead of over
 * `/api/agent/<id>` keeps model sync working when CUELO_PASSWORD locks the HTTP API.
 */

type SidechatService = ReturnType<typeof createSidechatService>;

declare global {
  var __cueloSidechatService: SidechatService | undefined;
  var __cueloSidechatSweep: ReturnType<typeof setInterval> | undefined;
}

export async function readLiveSessionModel(sessionId: string): Promise<{ provider: string; id: string } | undefined> {
  const session = getRpcSession(sessionId);
  if (!session || !session.isAlive()) return undefined;
  const state = await session.send({ type: "get_state" }) as { model?: { provider?: unknown; id?: unknown } } | null;
  const model = state?.model;
  return model && typeof model.provider === "string" && typeof model.id === "string"
    ? { provider: model.provider, id: model.id }
    : undefined;
}

/** One service per server process; kept on globalThis so dev reloads reuse its session cache. */
export function getSidechatService(): SidechatService {
  globalThis.__cueloSidechatService ??= createSidechatService({
    sdk: { createAgentSession, SessionManager, AgentRegistry },
    readLiveModel: readLiveSessionModel,
  });
  return globalThis.__cueloSidechatService;
}

/** Dispose idle side chat sessions once a minute. Only instrumentation.ts calls this, once per process. */
export function startSidechatBackgroundJobs(): void {
  if (globalThis.__cueloSidechatSweep) return;
  globalThis.__cueloSidechatSweep = setInterval(() => getSidechatService().sweepIdle(), 60_000);
  globalThis.__cueloSidechatSweep.unref?.();
}
