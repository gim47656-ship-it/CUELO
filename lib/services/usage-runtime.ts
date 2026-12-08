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
 * Start the reset-expiry sweep and the models warmup once per server process. Only
 * instrumentation.ts calls this; the sidecar wrapper no longer starts either job.
 */
export function startUsageBackgroundJobs(): void {
  if (globalThis.__cueloUsageBackground) return;
  const service = getUsageService();
  globalThis.__cueloUsageBackground = service.startExpirySweep(undefined);
  void service.warmModels();
}
