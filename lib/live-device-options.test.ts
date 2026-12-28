import { liveDeviceSettingOptions } from "@oh-my-pi/pi-coding-agent/live/devices";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { deviceOptions } from "./live-device-options";

type Listed = ReturnType<typeof liveDeviceSettingOptions>;
const saved = globalThis.__cueloDeviceOptions;
beforeEach(() => { globalThis.__cueloDeviceOptions = undefined; });
afterEach(() => { globalThis.__cueloDeviceOptions = saved; });

const named = (value: string): Listed => [["live.inputDevice", [{ value, label: "Mic" }]]];
const first = (options: Awaited<ReturnType<typeof deviceOptions>>) => options.get("live.inputDevice")?.[0].value;
const settled = () => globalThis.__cueloDeviceOptions?.refreshing;

test("a list is reused for five minutes, then returned stale while one new list is made", async () => {
  let calls = 0;
  const list = () => named(String(++calls));
  expect(first(await deviceOptions(false, 0, list))).toBe("1");
  expect(first(await deviceOptions(false, 299_999, list))).toBe("1");
  expect(calls).toBe(1);

  const next = Promise.withResolvers<Listed>();
  const slow = () => { calls++; return next.promise; };
  expect(first(await deviceOptions(false, 300_000, slow))).toBe("1");
  expect(first(await deviceOptions(false, 300_001, slow))).toBe("1");
  expect(calls).toBe(2);
  next.resolve(named("new"));
  await settled();
  expect(first(await deviceOptions(false, 300_002, slow))).toBe("new");
  expect(calls).toBe(2);
});

test("callers without a list and forced refreshes wait for one shared listing", async () => {
  let calls = 0;
  let next = Promise.withResolvers<Listed>();
  const list = () => { calls++; return next.promise; };
  const cold = [deviceOptions(false, 0, list), deviceOptions(false, 0, list), deviceOptions(true, 0, list)];
  next.resolve(named("a"));
  expect((await Promise.all(cold)).map(first)).toEqual(["a", "a", "a"]);
  expect(calls).toBe(1);

  next = Promise.withResolvers<Listed>();
  const forced = [deviceOptions(true, 1, list), deviceOptions(true, 1, list)];
  next.resolve(named("b"));
  expect((await Promise.all(forced)).map(first)).toEqual(["b", "b"]);
  expect(calls).toBe(2);
});

test("a failed refresh keeps the earlier list, also when the listing throws at once", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await deviceOptions(false, 0, () => named("kept"));
    expect(first(await deviceOptions(true, 1, () => Promise.reject(new Error("gone"))))).toBe("kept");
    expect(first(await deviceOptions(true, 2, () => { throw new Error("gone"); }))).toBe("kept");
    expect(first(await deviceOptions(true, 3, () => named("back")))).toBe("back");
    globalThis.__cueloDeviceOptions = undefined;
    expect((await deviceOptions(false, 0, () => Promise.reject(new Error("gone")))).size).toBe(0);
    expect(first(await deviceOptions(false, 1, () => named("retried")))).toBe("retried");
    expect(warn).toHaveBeenCalledTimes(3);
  } finally {
    warn.mockRestore();
  }
});

test("without workers every forced refresh lists on this thread again", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const original = globalThis.Worker;
  globalThis.Worker = class { constructor() { throw new Error("no workers"); } } as never;
  try {
    for (let run = 0; run < 2; run++) {
      globalThis.__cueloDeviceOptions = { options: new Map(named("old")), expiresAt: Infinity };
      expect([...await deviceOptions(true)]).toEqual(liveDeviceSettingOptions());
    }
  } finally {
    globalThis.Worker = original;
    warn.mockRestore();
  }
});

test("the worker lists what the core lists", async () => {
  const warn = spyOn(console, "warn");
  try {
    expect([...await deviceOptions(true)]).toEqual(liveDeviceSettingOptions());
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});
