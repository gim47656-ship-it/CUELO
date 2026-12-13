import { meaningCheck } from "./meaning";
import { guessTranslatorLanguage, isChineseCode, type TranslatorLanguage } from "../translator-languages";
import type { InterpreterTextEvent } from "../translator-context";

export const VOICE_LANGUAGE_LETTERS = 12;
const letters = (text: string) => text.match(/\p{L}/gu)?.length ?? 0;

/** Reject known opposite-language script, not ambiguous names/numbers or shared short Latin/Han text. */
export function wrongVoiceLanguage(text: string, source: TranslatorLanguage, target: TranslatorLanguage): boolean {
  const pair = [source.code, target.code];
  if (pair.includes("ja") && pair.some(isChineseCode) && !/[\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9d]/u.test(text)) return false;
  if (pair.includes("en") && pair.includes("vi") && letters(text) < VOICE_LANGUAGE_LETTERS && /^[\x00-\x7f]*$/u.test(text)) return false;
  return guessTranslatorLanguage(text, source, target)?.code === source.code;
}

// Count only the translated part when a copied place or dish name dominates it.
const LATIN_WORD = /\p{Script=Latin}+/gu;
const latinWords = (text: string) => text.normalize("NFC").replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2");
const latinKey = (text: string) => text.toLowerCase().match(LATIN_WORD)?.join(" ") ?? "";

function translatedWithName(text: string, source: TranslatorLanguage, target: TranslatorLanguage, words: Set<string>) {
  const output = text.normalize("NFC");
  const rest = output.replace(LATIN_WORD, word => {
    const named = /\p{Lu}/u.test(word) || (source.code === "vi" && /[^\x00-\x7f]/u.test(word));
    return named && latinKey(latinWords(word)).split(" ").every(part => words.has(part)) ? "" : word;
  });
  // Long stretches of copied Vietnamese are not evidence of a translated request.
  if (source.code === "vi" && output.split(/[.!?。！？,;\n]+/u).some(clause => {
    const tokens = clause.match(LATIN_WORD) ?? [];
    return tokens.length > 3 && tokens.every(word => words.has(word.toLowerCase()));
  })) return false;
  if (rest === output || guessTranslatorLanguage(rest, source, target) !== target) return false;
  if (source.code === "vi" && target.code !== "en" && rest.match(LATIN_WORD)?.some(word => words.has(word.toLowerCase()))) return false;
  // With shared Latin script, copied unaccented words are not evidence of English.
  if (target.code === "en" && !rest.match(LATIN_WORD)?.some(word => !words.has(word.toLowerCase()))) return false;
  return !rest.split(/[.!?。！？\n]+/u).some(part => wrongVoiceLanguage(part, source, target));
}

/** A long Latin name can arrive before any target-script text. Hold it rather than retrying mid-name. */
export async function* guardVoiceTranslation(attempt: (retry: boolean) => AsyncGenerator<InterpreterTextEvent>, source: TranslatorLanguage, target: TranslatorLanguage, original: string): AsyncGenerator<InterpreterTextEvent> {
  const latinSource = source.code === "en" || source.code === "vi";
  const latinTarget = target.code === "en" || target.code === "vi";
  // Never exempt a verbatim source sentence just because another sentence was translated.
  const isName = (words: string[]) => words.length > 1 && words.every(word => /\p{Lu}/u.test(word));
  const echoes = new Set<string>();
  const spoken = latinSource ? latinKey(latinWords(original)) : "";
  if (spoken && wrongVoiceLanguage(spoken, source, target)) echoes.add(spoken);
  const nameOnly = latinTarget && echoes.size > 0 && isName(original.match(LATIN_WORD) ?? []);
  const boundary = /[.!?。！？,;…—–\n]+|\s+-\s+/u;
  if (latinSource) {
    for (const clause of original.split(boundary)) {
      // Names can be standalone clauses, but short instructions also need protection.
      const tokens = clause.match(LATIN_WORD) ?? [];
      if (!tokens.length || isName(tokens)) continue;
      if (source.code === "vi" && tokens.length <= 3 && /^(?:phở|bún|bánh|cơm|mì|hủ tiếu|gỏi|cháo|chè|cà phê)(?:\s|$)/iu.test(clause.trim())) continue;
      const key = latinKey(latinWords(clause));
      if (wrongVoiceLanguage(key, source, target)) echoes.add(key);
    }
  }
  const repeatsSource = (text: string) => {
    if (!echoes.size) return false;
    const key = ` ${latinKey(latinWords(text))} `;
    // A translated label may precede a place name. A closing after a copied sign is not a translation.
    if (nameOnly && key.endsWith(` ${spoken} `) && key.indexOf(` ${spoken} `) > 0 &&
        guessTranslatorLanguage(text, source, target) === target) return false;
    for (const line of echoes) {
      if (!key.includes(` ${line} `)) continue;
      // ASR may lowercase names. Require a request for a destination, not just
      // title case in the output: “Avoid Penicillin. Thank you.” is an instruction.
      if (source.code === "en" && spoken.startsWith(`${line} `) && /^(?:please|thank you|thanks)$/u.test(spoken.slice(line.length + 1)) &&
          line.split(" ").length >= 3 &&
          !/^(?:avoid|no|do|don't|never|stop|please|take|give|keep|use|call|help|i|we|you)\b/u.test(line)) {
        const names = text.match(/\p{Lu}\p{Script=Latin}*(?:\s+\p{Lu}\p{Script=Latin}*){2,}/gu);
        if (names?.some(name => latinKey(latinWords(name)) === line)) continue;
      }
      return true;
    }
    return false;
  };
  const missing = meaningCheck(original, source.code, target.code);
  let published = false;
  for (const retry of [false, true]) {
    const suppressDeltas = published || !!missing;
    let buffer = "", shown = 0, rejected = false;
    // Protected captions use the final text. Check the prefix once for an early
    // wrong-direction abort, then wait for done instead of rescanning every token.
    let waitForFinal = published || (!!missing && latinSource);
    let prefixLetters = 0;
    for await (const event of attempt(retry)) {
      if (event.type === "delta") {
        if (waitForFinal) continue;
        buffer += event.text;
        if (!shown && (prefixLetters += letters(event.text)) < VOICE_LANGUAGE_LETTERS) continue;
        // A target-language prefix must not carry the start of a new source sentence with it.
        const tail = latinSource && !latinTarget ? /[.!?。！？\n]\s*([\p{Pi}\p{Ps}"']*\p{Script=Latin}[\p{Script=Latin}\s\p{P}\d]*)$/u.exec(buffer) : null;
        const visible = tail ? buffer.slice(0, -tail[1].length) : buffer;
        if (visible.length <= shown || repeatsSource(visible)) continue;
        if (wrongVoiceLanguage(visible, source, target)) {
          if (latinSource) continue;
          rejected = true;
          break;
        }
        if (missing) { waitForFinal = true; continue; }
        published = true;
        yield { type: "delta", text: visible.slice(shown) };
        shown = visible.length;
      } else if (event.type === "done") {
        if (repeatsSource(event.text) || (wrongVoiceLanguage(event.text, source, target) &&
          !(spoken && target.code !== "vi" && translatedWithName(event.text, source, target, new Set(spoken.split(" ")))))) {
          rejected = true;
          break;
        }
        if (missing?.(event.text)) {
          if (retry) throw new Error("Voice translation did not preserve the request");
          rejected = true;
          break;
        }
        if (missing && !published) yield { type: "delta", text: event.text };
        if (!suppressDeltas && shown < event.text.length && event.text.startsWith(buffer.slice(0, shown))) {
          yield { type: "delta", text: event.text.slice(shown) };
        }
        yield event;
        return;
      } else {
        yield event;
        if (event.type === "error") return;
      }
    }
    if (!rejected) throw new Error("Incomplete voice translation");
  }
  throw new Error("Voice translation has the wrong target language");
}
