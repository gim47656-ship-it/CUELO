import type { TranslatorLanguage } from "@/lib/translator-languages";
import type { InterpreterProfile } from "@/lib/translator-context";

export type InterpreterEngine = "voice" | "codex" | "fast";

interface EngineCalls {
  codex: { start(mine: TranslatorLanguage, theirs: TranslatorLanguage, profile: InterpreterProfile): void; stop(): void };
  voice: { start(mine: TranslatorLanguage, theirs: TranslatorLanguage, profile: InterpreterProfile): void; shutdown(): void };
  gemini: { start(mine: TranslatorLanguage, theirs: TranslatorLanguage): void; stop(): void };
}

/** Starts the selected engine and releases the others. The "fast" slot runs Gemini Live Translate. */
export function startEngineCall(next: { engine: InterpreterEngine; mine: TranslatorLanguage; theirs: TranslatorLanguage; profile: InterpreterProfile }, calls: EngineCalls) {
  // Releasing the old Gemini call may rethrow a consumer error; the selected engine still starts.
  try { calls.gemini.stop(); } finally {
    if (next.engine === "codex") { calls.voice.shutdown(); calls.codex.start(next.mine, next.theirs, next.profile); }
    else {
      calls.codex.stop();
      if (next.engine === "fast") { calls.voice.shutdown(); calls.gemini.start(next.mine, next.theirs); }
      else calls.voice.start(next.mine, next.theirs, next.profile);
    }
  }
}

export function selectEngineCall<C, V, G>(engine: InterpreterEngine, calls: { codex: C; voice: V; gemini: G }): C | V | G {
  return engine === "codex" ? calls.codex : engine === "fast" ? calls.gemini : calls.voice;
}
