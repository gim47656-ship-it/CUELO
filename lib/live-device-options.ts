import { liveDeviceSettingOptions } from "@oh-my-pi/pi-coding-agent/live/devices";

type Listed = ReturnType<typeof liveDeviceSettingOptions>;
type DeviceOptions = ReadonlyMap<string, Listed[number][1]>;
type DeviceCache = { options?: DeviceOptions; expiresAt: number; refreshing?: Promise<DeviceOptions> };

const TTL_MS = 300_000;
const LIST_TIMEOUT_MS = 5_000;

declare global {
  var __cueloDeviceOptions: DeviceCache | undefined;
}

/**
 * Listing audio devices blocks its thread for 35-80 ms (2026-12-28), so a short-lived worker does it.
 * The worker is inline because the server bundle has no separate worker files; the SDK stays a runtime import.
 * Where a worker cannot run at all, the list is made here instead.
 */
async function listInWorker(): Promise<Listed> {
  let url: string | undefined;
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let listed: Listed | null;
  try {
    const sdk = Bun.resolveSync("@oh-my-pi/pi-coding-agent/live/devices", process.cwd());
    const source = `import { liveDeviceSettingOptions } from ${JSON.stringify(sdk)}; postMessage(liveDeviceSettingOptions());`;
    url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    const running = worker = new Worker(url);
    listed = await new Promise<Listed | null>((resolve, reject) => {
      timer = setTimeout(() => resolve(null), LIST_TIMEOUT_MS);
      running.onmessage = (event: MessageEvent<Listed>) => resolve(event.data);
      running.onerror = (event) => reject(new Error(event.message));
    });
  } catch (error) {
    console.warn("[live-devices] worker unavailable", error);
    return liveDeviceSettingOptions();
  } finally {
    clearTimeout(timer);
    worker?.terminate();
    if (url) URL.revokeObjectURL(url);
  }
  // The audio system hangs. Asking it from here would hang the server too.
  if (!listed) throw new Error("Listing audio devices timed out");
  return listed;
}

async function relist(cache: DeviceCache, now: number, list: () => Listed | Promise<Listed>): Promise<DeviceOptions> {
  try {
    cache.options = new Map(await list());
  } catch (error) {
    console.warn("[live-devices] refresh failed", error);
    // Not kept, so the next request tries again.
    if (!cache.options) return new Map();
  }
  cache.expiresAt = now + TTL_MS;
  return cache.options;
}

/**
 * This machine's audio device choices by setting id. A list older than five minutes is still returned at once
 * while a new one is made; `refresh` waits for the new one. Concurrent callers share one listing.
 */
export async function deviceOptions(refresh = false, now = Date.now(), list: () => Listed | Promise<Listed> = listInWorker): Promise<DeviceOptions> {
  const cache: DeviceCache = globalThis.__cueloDeviceOptions ??= { expiresAt: 0 };
  const { options } = cache;
  if (options && !refresh && now < cache.expiresAt) return options;
  cache.refreshing ??= relist(cache, now, list).finally(() => { cache.refreshing = undefined; });
  return options && !refresh ? options : cache.refreshing;
}

/** Makes the first list before anyone opens settings. */
export function warmDeviceOptions(): void {
  if (process.env.NODE_ENV !== "test") void deviceOptions();
}
