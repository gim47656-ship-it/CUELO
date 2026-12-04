import { expect, test } from "bun:test";
import { selectEngineCall, startEngineCall, type InterpreterEngine } from "./engine-routing";
import { findTranslatorLanguage } from "@/lib/translator-languages";
import { parseInterpreterProfile } from "@/lib/translator-context";

const mine = findTranslatorLanguage("ko")!, theirs = findTranslatorLanguage("ja")!;
const profile = parseInterpreterProfile({});

function run(engine: InterpreterEngine) {
  const log: string[] = [];
  const calls = {
    codex: { start: () => log.push("codex.start"), stop: () => log.push("codex.stop") },
    voice: { start: () => log.push("voice.start"), shutdown: () => log.push("voice.shutdown") },
    gemini: { start: (a: typeof mine, b: typeof theirs) => log.push(`gemini.start ${a.code}>${b.code}`), stop: () => log.push("gemini.stop") },
  };
  startEngineCall({ engine, mine, theirs, profile }, calls);
  return { log, selected: selectEngineCall(engine, calls), calls };
}

test("the fast slot starts and selects Gemini Live Translate", () => {
  const fast = run("fast");
  expect(fast.log).toEqual(["gemini.stop", "codex.stop", "voice.shutdown", "gemini.start ko>ja"]);
  expect(fast.selected).toBe(fast.calls.gemini);
});

test("voice and codex start and select themselves, releasing the others", () => {
  const voice = run("voice");
  expect(voice.log).toEqual(["gemini.stop", "codex.stop", "voice.start"]);
  expect(voice.selected).toBe(voice.calls.voice);
  const codex = run("codex");
  expect(codex.log).toEqual(["gemini.stop", "voice.shutdown", "codex.start"]);
  expect(codex.selected).toBe(codex.calls.codex);
});

test("a throwing release of the old Gemini call still starts the selected engine", () => {
  const log: string[] = [];
  const calls = {
    codex: { start: () => log.push("codex.start"), stop: () => log.push("codex.stop") },
    voice: { start: () => log.push("voice.start"), shutdown: () => log.push("voice.shutdown") },
    gemini: { start: () => log.push("gemini.start"), stop: () => { log.push("gemini.stop"); throw new Error("final"); } },
  };
  expect(() => startEngineCall({ engine: "fast", mine, theirs, profile }, calls)).toThrow("final");
  expect(log).toEqual(["gemini.stop", "codex.stop", "voice.shutdown", "gemini.start"]);
});
