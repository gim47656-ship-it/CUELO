import { afterEach, expect, test } from "bun:test";
import type { FastTurn } from "@/lib/translator-draft";
import { INTERPRETER_TEXT_MAX_CHARS } from "@/lib/translator-context";
import { findTranslatorLanguage } from "@/lib/translator-languages";
import { createFastTurns, translateMissed } from "./useFastInterpreter";

const pair = { mine: findTranslatorLanguage("ko")!, theirs: findTranslatorLanguage("ja")! };
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function turn(input: string) {
  return { id: 3, startedAt: 0, target: pair.mine, source: pair.theirs, input, output: "", final: true };
}

function answer(events: object[]) {
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    requests.push({ url, body: JSON.parse(String(init.body)) });
    const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  }) as typeof fetch;
  return requests;
}

test("a missed Japanese sentence is sent to the voice text path and its translation comes back", async () => {
  const requests = answer([{ type: "delta", text: "이 가게" }, { type: "done", text: "이 가게 야키소바 두 개 주세요.", source: "ja", target: "ko" }]);
  const text = await translateMissed(pair, turn(" この店の焼きそばを二つください。"), { mood: "polite" });
  expect(text).toBe("이 가게 야키소바 두 개 주세요.");
  expect(requests).toEqual([{ url: "/api/live/interpret/text", body: {
    mine: "ko", theirs: "ja", source: "ja", mode: "voice", profile: { mood: "polite" }, text: "この店の焼きそばを二つください。" } }]);
});

test("a failed translation gives up with empty text", async () => {
  answer([{ type: "error", error: "live-upstream" }]);
  expect(await translateMissed(pair, turn("こんにちは"), {})).toBe("");
});

test("a sentence longer than the text path takes is not sent, so a prefix never passes for the whole", async () => {
  const requests = answer([{ type: "done", text: "앞부분만", source: "ja", target: "ko" }]);
  expect(await translateMissed(pair, turn("あ".repeat(INTERPRETER_TEXT_MAX_CHARS) + "キャンセルしてください"), {})).toBe("");
  expect(requests).toEqual([]);
});

test("the call's turn engine puts the fetched translation into the heard Japanese bubble", async () => {
  const requests = answer([{ type: "done", text: "고마워요", source: "ja", target: "ko" }]);
  const shown: FastTurn[] = [];
  const turns = createFastTurns(pair, { update: (fast) => { shown.push({ ...fast }); }, remove() {}, play() {}, cancel() {} },
    false, () => ({}));
  turns.input(pair.mine, " ありがとう", 0);
  turns.tick(3000);
  for (let i = 0; i < 10 && shown.at(-1)?.output !== "고마워요"; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  expect(requests).toHaveLength(1);
  expect(shown.at(-1)).toMatchObject({ id: shown[0].id, input: " ありがとう", output: "고마워요" });
});
