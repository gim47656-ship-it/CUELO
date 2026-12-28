import { afterAll, expect, test } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent";
import { orderedSettings } from "@oh-my-pi/pi-coding-agent/config/all-settings";
import { SETTING_TABS } from "@oh-my-pi/pi-coding-agent/config/settings-defs";
import { cfgTaskMaxConcurrency } from "@oh-my-pi/pi-coding-agent/task/settings";
import type { SettingsResponse } from "@/lib/settings-api";
import { GET as getSettings } from "../settings/route";
import { GET } from "./route";

const runtime = globalThis.__ompRuntimePromise;
const devices = globalThis.__cueloDeviceOptions;
const settings = Settings.isolated();
globalThis.__ompRuntimePromise = Promise.resolve({ settings }) as unknown as typeof runtime;
globalThis.__cueloDeviceOptions = {
  options: new Map([["live.inputDevice", [{ value: "mic", label: "Test microphone" }]]]),
  expiresAt: Number.POSITIVE_INFINITY,
};
afterAll(() => {
  globalThis.__ompRuntimePromise = runtime;
  globalThis.__cueloDeviceOptions = devices;
});

const request = (path: string) => new Request(`http://127.0.0.1:30141${path}`, { headers: { host: "127.0.0.1:30141" } });

test("display settings carry the subagent cap, and null when it is unlimited", async () => {
  for (const [value, cap] of [[4, 4], [0, null]] as const) {
    cfgTaskMaxConcurrency.set(settings, value);
    const response = await GET(request("/api/display-settings"));
    expect(await response.json()).toEqual({ hideThinkingBlock: expect.any(Boolean), subagentCap: cap });
  }
});

test("the settings list keeps tab order, then registry order, and shows the cached devices", async () => {
  const response = await getSettings(request("/api/settings"));
  expect(response.status).toBe(200);
  const { fields } = await response.json() as SettingsResponse;
  const registry = new Map([...orderedSettings()].map((setting, at) => [setting.id as string, at]));
  const places = fields.map((field) => (SETTING_TABS as readonly string[]).indexOf(field.tab) * 10_000 + registry.get(field.path)!);
  expect(places.length).toBeGreaterThan(100);
  expect(places).toEqual(places.toSorted((a, b) => a - b));
  expect(fields.find((field) => field.path === "live.inputDevice")?.options).toEqual([{ value: "mic", label: "Test microphone" }]);
});
