import { DEFAULT_USAGE_PROVIDERS } from "@oh-my-pi/pi-ai/usage/registry";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { invalidateModelsCache } from "../models-cache";
import { getOmpRuntime, invalidateOmpRuntime } from "../omp-runtime";
import * as usage from "./usage-service.mjs";

/**
 * The web server's usage service: the shared usage module bound to this process's omp runtime.
 * Account control is rebuilt from getOmpRuntime() on every request and sweep, so a runtime
 * dropped by invalidateOmpRuntime() is never held; a credential change made here invalidates the
 * runtime and the models cache right away, the same way other auth edits in this server do.
 */

declare global {
  var __cueloUsageBackground: { stop: () => void } | undefined;
  /** `/usage` for code running in this process (the agent extensions' quota reader). */
  var __cueloReadUsage: (() => Promise<{ status: number; body: string }>) | undefined;
}

async function controlFromRuntime() {
  const runtime = await getOmpRuntime();
  return {
    storage: runtime.authStorage,
    baseUrlResolver: (provider: string) => runtime.modelRegistry.getProviderBaseUrl(provider),
    defaultUsageProviders: DEFAULT_USAGE_PROVIDERS,
    agentDir: runtime.agentDir,
    withFileLock,
  };
}

function afterCredentialChange(): void {
  invalidateOmpRuntime();
  invalidateModelsCache();
}

/** The usage module, bound to this process. Binding is idempotent and per module instance. */
export function getUsageService(): typeof usage {
  usage.useControlLoader(controlFromRuntime);
  usage.onCredentialChange(afterCredentialChange);
  return usage;
}

/**
 * Start the reset-expiry sweep and the models warmup once per server process, and let agent
 * sessions in this process read `/usage` directly. Only instrumentation.ts calls this.
 */
export function startUsageBackgroundJobs(): void {
  registerInProcessUsageReader();
  if (globalThis.__cueloUsageBackground) return;
  const service = getUsageService();
  globalThis.__cueloUsageBackground = service.startExpirySweep();
  void service.warmModels();
}

/**
 * Agent sessions run inside this server, and with a login password the web route answers their
 * anonymous loopback requests with 401. Their quota reader calls this instead: same handler as
 * GET /api/sidecars/resource/usage, no HTTP and no credential.
 */
export function registerInProcessUsageReader(): void {
  globalThis.__cueloReadUsage = async () => {
    const result = await getUsageService().handleUsageRequest({ method: "GET", url: new URL("http://127.0.0.1/usage") });
    return { status: result.status, body: result.body };
  };
}
