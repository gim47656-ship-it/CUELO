import { expect, test } from "bun:test";
import { MissedGeminiTranslations, translateMissed } from "./gemini-missed";
import { INTERPRETER_TEXT_MAX_CHARS } from "@/lib/translator-context";
import type { DraftPair } from "@/lib/translator-draft";

const pair = { mine: { code: "ko" }, theirs: { code: "ja" } } as unknown as DraftPair;

function stream(...events: object[]) {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
}

test("a sentence Gemini heard but never translated gets the text path's translation from its speaker's language", async () => {
  const bodies: unknown[] = [];
  const fetcher = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return stream({ type: "done", text: "야키소바 두 개 주세요.", source: "ja", target: "ko" });
  }) as unknown as typeof fetch;
  expect(await translateMissed(pair, "ja", " 焼きそばを二つください。", {}, { fetcher })).toBe("야키소바 두 개 주세요.");
  expect(bodies).toMatchObject([{ mine: "ko", theirs: "ja", source: "ja", mode: "voice", text: "焼きそばを二つください。" }]);
});

test("the recovery must preserve the source quantity and return in the requested direction", async () => {
  const recover = (text: string, source = "ko", target = "ja") => translateMissed(pair, "ko", "물 두 잔 주세요.", {}, {
    fetcher: (async () => stream({ type: "done", text, source, target })) as unknown as typeof fetch,
  });
  expect(await recover("水を三杯ください。")).toBe("");
  expect(await recover("水を二杯ください。", "ja", "ko")).toBe("");
  expect(await recover("水を二杯ください。")).toBe("水を二杯ください。");
});

test("an invented price in a recovered order does not reach the caption", async () => {
  const fetcher = (async () => stream({ type: "done", text: "Hai ly nước 60.000 đồng.", source: "ko", target: "vi" })) as unknown as typeof fetch;
  const vi = { ...pair, theirs: { ...pair.theirs, code: "vi" } };
  expect(await translateMissed(vi, "ko", "물 두 잔 주세요.", {}, { fetcher })).toBe("");
});

test("failure, an error event, blank or overlong input give no translation", async () => {
  let calls = 0;
  const fail = (async () => { calls++; throw new Error("offline"); }) as unknown as typeof fetch;
  expect(await translateMissed(pair, "ko", "안녕", {}, { fetcher: fail })).toBe("");
  const error = (async () => stream({ type: "error", error: "live-upstream" })) as unknown as typeof fetch;
  expect(await translateMissed(pair, "ko", "안녕", {}, { fetcher: error })).toBe("");
  expect(await translateMissed(pair, "ko", "   ", {}, { fetcher: fail })).toBe("");
  expect(await translateMissed(pair, "ko", "가".repeat(INTERPRETER_TEXT_MAX_CHARS + 1), {}, { fetcher: fail })).toBe("");
  expect(calls).toBe(1);
});

test("an unselected source language or an echoed original is not offered as a translation", async () => {
  let requests = 0;
  const unexpected = (() => { requests++; return stream({ type: "done", text: "Water." }); }) as unknown as typeof fetch;
  const echo = (async () => stream({ type: "done", text: " 물 주세요. " })) as unknown as typeof fetch;
  expect(await translateMissed(pair, "en", "Water please.", {}, { fetcher: unexpected })).toBe("");
  expect(requests).toBe(0);
  expect(await translateMissed(pair, "ko", "물 주세요.", {}, { fetcher: echo })).toBe("");
});

const missing = { fallbackInput: "물 두 잔 주세요.", output: "", final: true };

test("one pending fallback publishes to the latest update; a failed result never retries automatically", async () => {
  const misses = new MissedGeminiTranslations();
  const pending = Promise.withResolvers<string>();
  const updates: unknown[][] = [];
  const request = () => pending.promise;
  const noRetry = () => { throw new Error("fallback retried"); };
  const publish = (...args: unknown[]) => { updates.push(args); };
  misses.update("call:1", missing, () => {}, request);
  misses.update("call:1", missing, publish, noRetry);
  pending.resolve("");
  await pending.promise;
  misses.update("call:1", missing, publish, noRetry);
  expect(updates).toEqual([["", false], ["", true, true], ["", true, true]]);
});

test("manual retry uses the original request once, publishes to the latest row and cannot overwrite live output", async () => {
  const misses = new MissedGeminiTranslations();
  const updates: unknown[][] = [];
  const retry = Promise.withResolvers<string>();
  const attempts: { heard: string; signal: AbortSignal }[] = [];
  misses.update("a", missing, () => {}, (heard, signal) => {
    attempts.push({ heard, signal });
    return attempts.length === 1 ? Promise.reject(new Error("offline")) : retry.promise;
  });
  await Promise.resolve();
  const publish = (...args: unknown[]) => { updates.push(args); };
  misses.update("a", missing, publish, () => { throw new Error("changed direction"); });
  misses.retry("a");
  misses.retry("a");
  expect(attempts.map((a) => a.heard)).toEqual([missing.fallbackInput, missing.fallbackInput]);
  expect(updates).toEqual([["", true, true], ["", false]]);
  misses.update("a", { ...missing, output: "水を二杯ください。" }, publish, async () => "");
  expect(attempts[1].signal.aborted).toBe(true);
  retry.resolve("stale");
  await retry.promise;
  misses.retry("a");
  expect(updates.at(-1)).toEqual(["水を二杯ください。", true]);
  expect(attempts.length).toBe(2);
});

test("a successful retry replaces only its failed result, and clear cancels a different pending retry", async () => {
  const misses = new MissedGeminiTranslations();
  const results = new Map<string, string>();
  const pending = Promise.withResolvers<string>();
  let inflight: AbortSignal | undefined;
  for (const key of ["a", "b"]) {
    let attempts = 0;
    misses.update(key, missing, (text) => results.set(key, text), async (_, signal) => {
      if (++attempts === 1) return "";
      if (key === "a") return "水を二杯ください。";
      inflight = signal;
      return pending.promise;
    });
    await Promise.resolve();
    misses.retry(key);
  }
  await Promise.resolve();
  misses.retry("a");
  expect(Object.fromEntries(results)).toEqual({ a: "水を二杯ください。", b: "" });
  misses.clear();
  expect(inflight?.aborted).toBe(true);
  pending.resolve("stale");
  await pending.promise;
  await Promise.resolve();
  expect(results.get("b")).toBe("");
});

test("a late Gemini translation wins over its in-flight fallback", async () => {
  const misses = new MissedGeminiTranslations();
  const pending = Promise.withResolvers<string>();
  const updates: unknown[][] = [];
  const publish = (...args: unknown[]) => { updates.push(args); };
  misses.update("call:1", missing, publish, () => pending.promise);
  misses.update("call:1", { ...missing, output: "お水を二杯ください。" }, publish, () => {
    throw new Error("a translated turn requested fallback");
  });
  pending.resolve("Late fallback.");
  await pending.promise;
  expect(updates).toEqual([["", false], ["お水を二杯ください。", true]]);
});

test("a late extension of the heard sentence replaces its shorter fallback", async () => {
  const misses = new MissedGeminiTranslations();
  const partial = Promise.withResolvers<string>();
  const full = Promise.withResolvers<string>();
  const updates: unknown[][] = [];
  const requests: string[] = [];
  const publish = (...args: unknown[]) => { updates.push(args); };
  const request = (heard: string) => { requests.push(heard); return heard === "물" ? partial.promise : full.promise; };
  misses.update("call:1", { ...missing, fallbackInput: "물" }, publish, request);
  misses.update("call:1", missing, publish, request);
  partial.resolve("水");
  full.resolve("お水を二杯ください。");
  await full.promise;
  expect(requests).toEqual(["물", "물 두 잔 주세요."]);
  expect(updates).toEqual([["", false], ["", false], ["お水を二杯ください。", true, false]]);
});

test("clear or rollover invalidates old results and lets a new turn use the same local id", async () => {
  const misses = new MissedGeminiTranslations();
  const old = Promise.withResolvers<string>();
  const replacement = Promise.withResolvers<string>();
  const updates: unknown[][] = [];
  const publish = (...args: unknown[]) => { updates.push(args); };
  misses.update("call:1", missing, publish, () => old.promise);
  misses.clear();
  misses.update("call:1", missing, publish, () => replacement.promise);
  old.resolve("Discard this.");
  replacement.resolve("お水を二杯ください。");
  await replacement.promise;
  expect(updates).toEqual([["", false], ["", false], ["お水を二杯ください。", true, false]]);
});
