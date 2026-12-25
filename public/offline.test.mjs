import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const html = readFileSync(new URL("./offline.html", import.meta.url), "utf8");
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];
const markup = Object.fromEntries([...html.matchAll(/data-i18n="(\w+)"[^>]*>([^<]*)</g)].map((match) => [match[1], match[2]]));

// Runs the page script against the markup's text, with the saved locale and browser languages given.
function openOffline({ stored = null, languages }) {
  const nodes = Object.entries(markup).map(([key, textContent]) => ({ key, textContent, getAttribute: () => key }));
  const document = {
    documentElement: { lang: /<html lang="(\w+)"/.exec(html)[1] },
    title: /<title>([^<]*)<\/title>/.exec(html)[1],
    querySelectorAll: () => nodes,
    getElementById: () => nodes.find((node) => node.key === "waiting"),
  };
  const window = { localStorage: { getItem: () => stored } };
  new Function("document", "window", "navigator", "setTimeout", script)(document, window, { languages }, () => {});
  return { lang: document.documentElement.lang, title: document.title, text: Object.fromEntries(nodes.map((node) => [node.key, node.textContent])) };
}

test("the offline page is Korean unless English is saved or preferred", () => {
  const korean = openOffline({ languages: ["ko-KR", "en-US"] });
  assert.equal(korean.lang, "ko");
  assert.equal(korean.title, "CUELO에 연결할 수 없음");
  assert.equal(korean.text.retry, "다시 시도");
  assert.equal(openOffline({ languages: ["fr-FR"] }).lang, "ko");

  const english = openOffline({ languages: ["en-US", "ko-KR"] });
  assert.equal(english.lang, "en");
  assert.equal(english.title, "CUELO is offline");
  assert.deepEqual(Object.keys(english.text).sort(), ["body", "elapsed", "heading", "retry", "waiting"]);
  assert.equal(english.text.retry, "Try again");

  assert.equal(openOffline({ stored: "en", languages: ["ko-KR"] }).lang, "en");
  assert.equal(openOffline({ stored: "ko", languages: ["en-US"] }).lang, "ko");
});
