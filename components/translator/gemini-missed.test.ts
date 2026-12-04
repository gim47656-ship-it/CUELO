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
  expect(await translateMissed(pair, "them", " 焼きそばを二つください。", "general" as never, fetcher)).toBe("야키소바 두 개 주세요.");
  expect(bodies).toMatchObject([{ mine: "ko", theirs: "ja", source: "ja", mode: "voice", text: "焼きそばを二つください。" }]);
});

test("failure, an error event, blank or overlong input give no translation", async () => {
  let calls = 0;
  const fail = (async () => { calls++; throw new Error("offline"); }) as unknown as typeof fetch;
  expect(await translateMissed(pair, "me", "안녕", "general" as never, fail)).toBe("");
  const error = (async () => stream({ type: "error", error: "live-upstream" })) as unknown as typeof fetch;
  expect(await translateMissed(pair, "me", "안녕", "general" as never, error)).toBe("");
  expect(await translateMissed(pair, "me", "   ", "general" as never, fail)).toBe("");
  expect(await translateMissed(pair, "me", "가".repeat(INTERPRETER_TEXT_MAX_CHARS + 1), "general" as never, fail)).toBe("");
  expect(calls).toBe(1);
});

const missing = { input: "물 두 잔 주세요.", output: "", final: true };

test("one pending fallback publishes to the latest update; a failed result never retries", async () => {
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
