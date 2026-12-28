import { liveDeviceSettingOptions } from "@oh-my-pi/pi-coding-agent/live/devices";

type DeviceOptions = ReadonlyMap<string, ReturnType<typeof liveDeviceSettingOptions>[number][1]>;

/** Listing audio devices blocks the event loop for 35-80 ms (2026-12-28). */
const TTL_MS = 30_000;

declare global {
  var __cueloDeviceOptions: { options: DeviceOptions; expiresAt: number } | undefined;
}

/** This machine's audio device choices by setting id, listed again after 30 seconds or on `refresh`. */
export function deviceOptions(refresh = false, now = Date.now(), list = liveDeviceSettingOptions): DeviceOptions {
  const cached = globalThis.__cueloDeviceOptions;
  if (cached && !refresh && now < cached.expiresAt) return cached.options;
  const options: DeviceOptions = new Map(list());
  globalThis.__cueloDeviceOptions = { options, expiresAt: now + TTL_MS };
  return options;
}
