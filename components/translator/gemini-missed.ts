import type { DraftPair } from "@/lib/translator-draft";
import type { GeminiSpeaker, GeminiTurn } from "@/lib/interpreter-gemini/direction";
import { INTERPRETER_TEXT_MAX_CHARS, type InterpreterProfile } from "@/lib/translator-context";
import { readInterpreterTextEvents } from "./read-text-stream";

/**
 * The text translation of a sentence Gemini heard but never translated, through the voice engine's text path.
 * Empty when it fails or when the sentence is longer than the text path takes: a prefix would pass for the whole.
 */
export async function translateMissed(pair: DraftPair, side: GeminiSpeaker, heard: string, profile: InterpreterProfile,
  fetcher: typeof fetch = fetch): Promise<string> {
  const text = heard.trim();
  if (!text || text.length > INTERPRETER_TEXT_MAX_CHARS) return "";
  const source = side === "me" ? pair.mine : pair.theirs;
  try {
    const response = await fetcher("/api/live/interpret/text", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mine: pair.mine.code, theirs: pair.theirs.code, source: source.code, mode: "voice", profile, text }),
    });
    if (!response.ok || !response.body) return "";
    for await (const event of readInterpreterTextEvents(response.body)) {
      if (event.type === "translation" || event.type === "done") return event.text;
      if (event.type === "error") return "";
    }
  } catch {
    // The row keeps what was heard and is marked untranslated.
  }
  return "";
}

type Publish = (text: string, final: boolean, error?: boolean) => void;

/** Each turn asks once. A live translation or transcript reset retires its pending result. */
export class MissedGeminiTranslations {
  #results = new Map<string, string | { publish: Publish }>();

  clear() {
    this.#results.clear();
  }

  update(key: string, turn: Pick<GeminiTurn, "input" | "output" | "final">, publish: Publish, request: () => Promise<string>) {
    if (!turn.final || !turn.input.trim() || turn.output.trim()) {
      if (turn.output.trim()) this.#results.delete(key);
      publish(turn.output, turn.final);
      return;
    }

    const existing = this.#results.get(key);
    if (typeof existing === "string") {
      publish(existing, true, !existing.trim());
      return;
    }
    publish("", false);
    if (existing) {
      existing.publish = publish;
      return;
    }

    const pending = { publish };
    this.#results.set(key, pending);
    void request().then((text) => {
      if (this.#results.get(key) !== pending) return;
      this.#results.set(key, text);
      pending.publish(text, true, !text.trim());
    });
  }
}
