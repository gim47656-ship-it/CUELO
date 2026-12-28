import { afterEach, beforeEach, expect, test } from "bun:test";
import { deviceOptions } from "./live-device-options";

const saved = globalThis.__cueloDeviceOptions;
beforeEach(() => { globalThis.__cueloDeviceOptions = undefined; });
afterEach(() => { globalThis.__cueloDeviceOptions = saved; });

test("devices are listed once per 30 seconds, and again at once when asked", () => {
  let calls = 0;
  const list = (): [string, { value: string; label: string }[]][] => [["live.inputDevice", [{ value: String(++calls), label: "Mic" }]]];
  const value = (refresh: boolean, now: number) => deviceOptions(refresh, now, list).get("live.inputDevice")?.[0].value;
  expect(value(false, 0)).toBe("1");
  expect(value(false, 29_999)).toBe("1");
  expect(value(false, 30_000)).toBe("2");
  expect(value(true, 30_001)).toBe("3");
  expect(value(false, 60_000)).toBe("3");
});
