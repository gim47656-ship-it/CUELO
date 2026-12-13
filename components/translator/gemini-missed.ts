import { fastTranslationCheck, unconfirmedFastDetail } from "@/lib/interpreter-gemini/accuracy";
import type { DraftPair } from "@/lib/translator-draft";
import type { GeminiTurn } from "@/lib/interpreter-gemini/direction";
import { INTERPRETER_TEXT_MAX_CHARS, type InterpreterProfile } from "@/lib/translator-context";
import { readInterpreterTextEvents } from "./read-text-stream";

/**
 * Recover missing or rejected translations through the voice engine's text path.
 * Empty when it fails or when the sentence is longer than the text path takes: a prefix would pass for the whole.
 */
export async function translateMissed(pair: DraftPair, source: DraftPair["mine"]["code"], heard: string, profile: InterpreterProfile,
  { fetcher = fetch, signal }: { fetcher?: typeof fetch; signal?: AbortSignal } = {}): Promise<string> {
  const text = heard.trim();
  if (!text || text.length > INTERPRETER_TEXT_MAX_CHARS || (source !== pair.mine.code && source !== pair.theirs.code)) return "";
  try {
    const response = await fetcher("/api/live/interpret/text", {
      method: "POST", headers: { "Content-Type": "application/json" },
      signal,
      body: JSON.stringify({ mine: pair.mine.code, theirs: pair.theirs.code, source, mode: "voice", profile, text }),
    });
    if (!response.ok || !response.body) return "";
    for await (const event of readInterpreterTextEvents(response.body)) {
      if (event.type === "translation" || event.type === "done") {
        const target = source === pair.mine.code ? pair.theirs.code : pair.mine.code;
        if (event.source !== source || event.target !== target || event.text.trim() === text ||
          fastTranslationCheck(text, source, target)?.(event.text) ||
          unconfirmedFastDetail(text, event.text, source, target)) return "";
        return event.text;
      }
      if (event.type === "error") return "";
    }
  } catch {
    // The row keeps what was heard and is marked untranslated.
  }
  return "";
}

type Publish = (text: string, final: boolean, error?: boolean) => void;
type RequestTranslation = (heard: string, signal: AbortSignal) => Promise<string>;
interface Fallback {
  heard: string;
  publish: Publish;
  request: RequestTranslation;
  controller: AbortController;
  text?: string;
}

/** Deduplicate each heard sentence. Longer ASR, live translation or reset invalidates the old result. */
export class MissedGeminiTranslations {
  #results = new Map<string, Fallback>();

  clear() {
    for (const entry of this.#results.values()) entry.controller.abort();
    this.#results.clear();
  }

  retry(key: string) {
    const entry = this.#results.get(key);
    if (entry?.text === "") this.#start(key, entry.heard, entry.publish, entry.request);
  }

  update(key: string, turn: Pick<GeminiTurn, "fallbackInput" | "output" | "final">, publish: Publish, request: RequestTranslation) {
    const existing = this.#results.get(key);
    if (!turn.final || !turn.fallbackInput?.trim() || turn.output.trim()) {
      existing?.controller.abort();
      this.#results.delete(key);
      publish(turn.output, turn.final);
      return;
    }

    const heard = turn.fallbackInput;
    if (existing?.heard === heard) {
      existing.publish = publish;
      if (existing.text === undefined) publish("", false);
      else publish(existing.text, true, !existing.text);
      return;
    }
    existing?.controller.abort();
    this.#start(key, heard, publish, request);
  }

  #start(key: string, heard: string, publish: Publish, request: RequestTranslation) {
    const entry: Fallback = { heard, publish, request, controller: new AbortController() };
    this.#results.set(key, entry);
    publish("", false);
    const timeout = setTimeout(() => entry.controller.abort(), 45_000);
    entry.controller.signal.onabort = () => clearTimeout(timeout);
    const finish = (text: string) => {
      clearTimeout(timeout);
      if (this.#results.get(key) !== entry) return;
      entry.text = text.trim() ? text : "";
      entry.publish(entry.text, true, !entry.text);
    };
    void request(heard, entry.controller.signal).then(finish, () => finish(""));
  }
}
