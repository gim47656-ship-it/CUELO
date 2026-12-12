import type { DisplayLine } from "@/lib/translator-draft";
import type { TranslatorLanguage } from "@/lib/translator-languages";
import { hasNumericMismatch } from "@/lib/translator-numbers";
import { conversationOrder, segmentLanguage, segmentSpeaker, speakerOf, type TranscriptSegment } from "./transcript-log";
import type { TypedTurn } from "./TypedInterpreter";

export type ConversationLine = DisplayLine<TranscriptSegment>;
export const lineLanguage = (line: ConversationLine) => line.language ?? segmentLanguage(line.segment);
export const lineSpeaker = (line: ConversationLine) => line.language ? speakerOf(line.segment, line.language) : segmentSpeaker(line.segment);
export interface BubbleText { key: string; text: string; language?: TranslatorLanguage; fallbackLanguage?: TranslatorLanguage; final: boolean; reading?: string; loadReading?: boolean }
export interface ConversationTurn {
  key: string;
  at: number;
  side: "me" | "them";
  originals: BubbleText[];
  translations: BubbleText[];
  voiceLines: ConversationLine[];
  typed?: TypedTurn;
  pending?: boolean;
  /** The first bubble after the other person spoke (or the first bubble at all): it carries the speaker label. */
  speakerStart?: boolean;
}

/** Never infer a numeric mismatch from adjacent, provisional or restored lines. */
export function voiceNumericMismatch(turn: ConversationTurn, original: ConversationLine): boolean {
  const source = original.segment;
  if (!source.utterance || source.role !== "user" || !source.final || original.draft || source.restored ||
    source.translationPending || source.recognitionDelayed || source.translationError) return false;
  const paired = turn.voiceLines.find(({ segment, draft }) => !draft && segment.role === "assistant" && segment.final &&
    !segment.restored && !segment.translationError && segment.call === source.call && segment.side === source.side && segment.utterance === source.utterance);
  return !!paired && hasNumericMismatch(source.text, paired.segment.text);
}

interface FaceLine {
  key: string;
  text: string;
  language?: TranslatorLanguage;
  reading?: string;
  side: ConversationTurn["side"];
  draft: boolean;
}

/** Interleave keyboard turns without reordering voice lines or guessing the keyboard languages. */
export function faceConversationLines(voice: readonly ConversationLine[], typed: readonly TypedTurn[], mine: TranslatorLanguage, provisional: TypedTurn | null): FaceLine[] {
  const result: FaceLine[] = [];
  const keyboard = provisional ? [...typed, provisional] : typed;
  let next = 0;
  const appendTyped = (turn: TypedTurn) => {
    const side = turn.source.code === mine.code ? "me" : "them";
    result.push({ key: `typed-original-${turn.id}`, text: turn.original, language: turn.source, side, draft: false });
    if (turn.translation) result.push({ key: `typed-translation-${turn.id}`, text: turn.translation, language: turn.target, reading: turn.reading, side, draft: turn === provisional });
  };
  for (const line of voice) {
    if (!line.segment.text.trim()) continue;
    while (next < keyboard.length && keyboard[next].at < line.segment.at) appendTyped(keyboard[next++]);
    result.push({ key: line.key, text: line.segment.text, language: lineLanguage(line), side: lineSpeaker(line) ?? "them", draft: line.draft });
  }
  while (next < keyboard.length) appendTyped(keyboard[next++]);
  return result;
}

/**
 * One bubble per utterance: an original and an interpretation that sit next to each other, never two of either.
 * A second original or interpretation from the same person opens the next bubble, so consecutive utterances
 * read as alternating original/interpretation pairs instead of all interpretations above all originals.
 * Legacy providers do not pair them; explicit voice utterance IDs keep known pairs together.
 */
export function conversationTurns(lines: readonly ConversationLine[], typed: readonly TypedTurn[], mine: TranslatorLanguage, provisional: TypedTurn | null = null): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  const byUtterance = new Map<string, ConversationTurn>();
  const legacy = new Map<ConversationTurn["side"], { call: number; pending: number; ambiguous: boolean; received: boolean }>();
  const typedTurns = provisional ? [...typed, provisional] : typed;
  for (const line of conversationOrder(lines, (item) => item.segment.role, lineSpeaker)) {
    const side = lineSpeaker(line) ?? "them";
    const translation = line.segment.role === "assistant";
    const id = line.segment.utterance;
    const last = turns.at(-1);
    const paired = id ? byUtterance.get(id) : undefined;
    const adjacent = last?.voiceLines[0]?.segment;
    let turn = id ? paired : adjacent?.call === line.segment.call && !adjacent.utterance ? last : undefined;
    if (!id) {
      let run = legacy.get(side);
      if (!run || run.call !== line.segment.call) {
        run = { call: line.segment.call, pending: 0, ambiguous: false, received: false };
        legacy.set(side, run);
      }
      if (translation) {
        if (run.ambiguous) { turn = undefined; run.received = true; }
        run.pending = Math.max(0, run.pending - 1);
      } else {
        // Without source IDs even a merged interpretation cannot tell us which originals it covers.
        if (run.received) { turn = undefined; run.ambiguous = run.pending > 0; run.received = false; }
        if (!(turn?.side === side && turn.translations.length && !turn.originals.length)) run.pending++;
        if (run.pending > 1) run.ambiguous = true;
      }
    }
    const previousAt = turn?.at;
    const startsAfterTyped = previousAt !== undefined && !translation && typedTurns.some((item) => item.at > previousAt && item.at <= line.segment.at);
    const full = turn !== undefined && (translation ? turn.translations : turn.originals).length > 0;
    if (!turn || (!paired && (turn.side !== side || startsAfterTyped || full))) {
      // A draft standing in for an interpretation has no time of its own; it follows the bubble before it.
      const at = Number.isFinite(line.segment.at) ? line.segment.at : (previousAt ?? 0);
      turn = { key: `voice-${line.key}`, at, side, originals: [], translations: [], voiceLines: [] };
      turns.push(turn);
      if (id) byUtterance.set(id, turn);
    }
    turn.voiceLines.push(line);
    if (line.segment.recognitionDelayed && !line.segment.text.trim()) continue;
    const text = { key: line.key, text: line.segment.text, language: lineLanguage(line), fallbackLanguage: line.segment.theirs, final: line.segment.final && !line.draft, loadReading: true };
    (translation ? turn.translations : turn.originals).push(text);
  }
  for (const turn of typedTurns) {
    turns.push({ key: `typed-${turn.id}`, at: turn.at, side: turn.source.code === mine.code ? "me" : "them", typed: turn,
      originals: [{ key: `original-${turn.id}`, text: turn.original, language: turn.source, final: true }],
      translations: turn.translation ? [{ key: `translation-${turn.id}`, text: turn.translation, language: turn.target, reading: turn.reading, final: turn !== provisional }] : [],
      voiceLines: [], pending: turn === provisional });
  }
  turns.sort((a, b) => a.at - b.at);
  let lastSpeaker: ConversationTurn["side"] | undefined;
  for (const turn of turns) {
    if (!turn.originals.length && !turn.translations.length) continue;
    turn.speakerStart = lastSpeaker !== turn.side;
    lastSpeaker = turn.side;
  }
  return turns;
}
