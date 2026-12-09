import assert from "node:assert/strict";
import test from "node:test";
import { getLocalePlugin, getSupportedLocales, isLocale, registerLocale, resolveBrowserLocale, resolveLocalePreference } from "./registry";

const must = <T,>(value: T | null | undefined, what = "value"): T => {
  if (value === null || value === undefined) throw new Error(`${what} is missing`);
  return value;
};


test("uses the first supported browser language and defaults to Korean", () => {
  assert.equal(resolveBrowserLocale(["ko-KR", "en-US"]), "ko");
  assert.equal(resolveBrowserLocale(["en-US", "ko-KR"]), "en");
  assert.equal(resolveBrowserLocale(["zh-CN", "en-US"]), "en");
  assert.equal(resolveBrowserLocale(["zh-CN"]), "ko");
  assert.equal(resolveBrowserLocale(["fr-FR"]), "ko");
  assert.equal(resolveBrowserLocale([]), "ko");
});

test("returns only registered locales", () => {
  assert.deepEqual(getSupportedLocales(), ["en", "ko"]);
  assert.equal(must(getLocalePlugin("en")).id, "en");
  assert.equal(must(getLocalePlugin("ko")).label, "한국어");
  assert.equal(getLocalePlugin("missing"), undefined);
});

test("validates and restores only explicit built-in locale preferences", () => {
  assert.equal(isLocale("en"), true);
  assert.equal(isLocale("ko"), true);
  assert.equal(isLocale("ko-KR"), false);
  assert.equal(isLocale("test"), false);
  assert.equal(resolveLocalePreference("en", ["ko-KR"]), "en");
  assert.equal(resolveLocalePreference("ko", ["en-US"]), "ko");
  assert.equal(resolveLocalePreference("invalid", ["en-US"]), "en");
  assert.equal(resolveLocalePreference(null, ["fr-FR"]), "ko");
  // A preference saved while Simplified Chinese still shipped falls back to the browser languages.
  assert.equal(resolveLocalePreference("zh-CN", ["ko-KR"]), "ko");
});

test("ships complete built-in dictionaries", () => {
  const english = must(getLocalePlugin("en")).messages;
  const korean = must(getLocalePlugin("ko")).messages;
  assert.ok(english && korean);
  assert.deepEqual(Object.keys(korean).sort(), Object.keys(english).sort());
});

test("allows a new locale plugin and rejects duplicate ids", () => {
  registerLocale({ id: "test", label: "Test", messages: { "common.ok": "OK" } });
  assert.equal(getLocalePlugin("test")?.label, "Test");
  assert.throws(() => registerLocale({ id: "test", label: "Again", messages: {} }));
});
