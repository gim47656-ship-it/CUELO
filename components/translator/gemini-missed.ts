import type { DraftPair } from "@/lib/translator-draft";
import type { GeminiTurn } from "@/lib/interpreter-gemini/direction";
import { INTERPRETER_TEXT_MAX_CHARS, type InterpreterProfile } from "@/lib/translator-context";
import { readInterpreterTextEvents } from "./read-text-stream";

/**
 * The text translation of a sentence Gemini heard but never translated, through the voice engine's text path.
 * Empty when it fails or when the sentence is longer than the text path takes: a prefix would pass for the whole.
 */
export async function translateMissed(pair: DraftPair, source: DraftPair["mine"]["code"], heard: string, profile: InterpreterProfile,
  fetcher: typeof fetch = fetch): Promise<string> {
  const text = heard.trim();
  if (!text || text.length > INTERPRETER_TEXT_MAX_CHARS || (source !== pair.mine.code && source !== pair.theirs.code)) return "";
  try {
    const response = await fetcher("/api/live/interpret/text", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mine: pair.mine.code, theirs: pair.theirs.code, source, mode: "voice", profile, text }),
    });
    if (!response.ok || !response.body) return "";
    for await (const event of readInterpreterTextEvents(response.body)) {
      if (event.type === "translation" || event.type === "done") return event.text.trim() === text ? "" : event.text;
      if (event.type === "error") return "";
    }
  } catch {
    // The row keeps what was heard and is marked untranslated.
  }
  return "";
}

type Publish = (text: string, final: boolean, error?: boolean) => void;

/** Deduplicate each heard sentence. Longer ASR, live translation or reset invalidates the old result. */
export class MissedGeminiTranslations {
  #results = new Map<string, { heard: string; text: string } | { heard: string; publish: Publish }>();

  clear() {
    this.#results.clear();
  }

  update(key: string, turn: Pick<GeminiTurn, "fallbackInput" | "output" | "final">, publish: Publish, request: (heard: string) => Promise<string>) {
    if (!turn.final || !turn.fallbackInput?.trim() || turn.output.trim()) {
      if (turn.output.trim()) this.#results.delete(key);
      publish(turn.output, turn.final);
      return;
    }

    const heard = turn.fallbackInput;
    const existing = this.#results.get(key);
    if (existing?.heard === heard && "text" in existing) {
      publish(existing.text, true, !existing.text.trim());
      return;
    }
    publish("", false);
    if (existing?.heard === heard && "publish" in existing) {
      existing.publish = publish;
      return;
    }

    const pending = { heard, publish };
    this.#results.set(key, pending);
    void request(heard).then((text) => {
      if (this.#results.get(key) !== pending) return;
      this.#results.set(key, { heard, text });
      pending.publish(text, true, !text.trim());
    });
  }
}
