import { guessTranslatorLanguage, isChineseCode, type TranslatorLanguage } from "./translator-languages";

/**
 * Quick draft captions for the interpreter: the dedicated translation model (gpt-realtime-translate)
 * answers in ~3 s, Codex Live in ~11 s. While a draft setting is on, one microphone feeds two
 * dedicated sessions, one per output language, because a single session cannot tell which of the two
 * speakers talks. This module is the pure part: it turns the two sessions' transcript deltas into
 * draft bubbles and hands each bubble over to the Codex translation that replaces it.
 *
 * - A session with output language X also hears X speech, and then it "translates" X into X: an echo.
 *   An echo is itself in X, so the output language alone cannot reject it; the session's own input
 *   transcript can (see `isEcho`). Output deltas can come before the input that proves the echo, so
 *   a shown draft is retracted when its turn turns out to be one.
 * - Turn boundary: the session has no turn event. A new turn starts when an input delta comes more
 *   than `TURN_GAP_MS` after the previous one, or earlier (`LANGUAGE_SWITCH_GAP_MS`) when its script
 *   is the other language's. An output run belongs to the latest turn, except that an output run that
 *   is still streaming stays with its own turn. Turns spoken back to back inside the gap can merge.
 * - Drafts never reach the transcript log, so never Codex or the history sent on reconnect.
 */

/** Silence in a session's input transcript that ends a turn. Words of one turn arrive within ~0.8 s of each other. */
export const TURN_GAP_MS = 1500;
/** Input pause after which a delta in the other language's script starts a new turn (a loanword inside a sentence does not). */
export const LANGUAGE_SWITCH_GAP_MS = 600;
/** An output run that paused less than this is still streaming. */
export const OUTPUT_RUN_GAP_MS = 1200;
/** A draft nobody replaced by then is dropped: Codex skipped that turn or ended its call. */
export const DRAFT_TTL_MS = 20_000;
/** A translation that starts before any input transcript waits this long for the input that may prove it an echo. */
export const OUTPUT_FIRST_HOLD_MS = 800;
/**
 * Translated text can come seconds after its input transcript stopped (4.7 s in ko-ja-ko.wav). Until
 * then it belongs to the latest input that has no translation yet, not to a bubble of its own.
 */
const LATE_OUTPUT_MS = 8000;
/**
 * Codex's first translated text came 8 to 11 s after a turn started in every measured run. A draft this
 * old with a newer draft of its language behind it was skipped by Codex (it can merge quick turns into
 * one translation), and keeping it would pair every later final with the wrong draft.
 */
export const SKIPPED_DRAFT_MS = 15_000;
/** Echo by similarity needs this many letters on both sides; shorter strings match by chance. */
const ECHO_MIN_LETTERS = 8;
const ECHO_SIMILARITY = 0.8;
/** Letters a still-streaming Codex segment needs before its language is trusted to pick a draft. */
const MIN_STREAMING_LETTERS = 6;
/** The same for a completed segment: shorter ones are leftovers, not a translation. */
const MIN_FINAL_LETTERS = 4;
/** Codex segments can open with the previous sentence's tail in the other language: the language is read from the latest letters. */
const TAIL_LETTERS = 24;
const MAX_TURNS_KEPT = 12;
const MAX_COMPARE_LETTERS = 400;

/** The part of a transcript segment this module reads. `TranscriptSegment` satisfies it. */
export interface SegmentLike {
  id: number;
  role: "user" | "assistant";
  text: string;
  final: boolean;
  mine: TranslatorLanguage;
  theirs: TranslatorLanguage;
  call: number;
}

export interface DraftPair {
  mine: TranslatorLanguage;
  theirs: TranslatorLanguage;
}

interface Turn {
  id: number;
  pair: DraftPair;
  target: TranslatorLanguage;
  input: string;
  output: string;
  inputAt: number;
  outputAt: number;
  /** When its first output piece came. */
  outputSince: number;
  /** Sticky: once a turn is an echo, later deltas do not bring its draft back. */
  echo: boolean;
  /** Its draft expired unmatched; later output must not bring it back. */
  dead: boolean;
}

export interface Draft {
  id: number;
  /** Target language of the session that produced it. */
  language: TranslatorLanguage;
  pair: DraftPair;
  turnId: number;
  text: string;
  createdAt: number;
  /** Id of the last transcript segment when the draft appeared: it sits after that segment. */
  after: number;
  /** The Codex assistant segment that took this draft over. */
  matched: number | null;
}

export interface DraftState {
  turns: Record<string, Turn[]>;
  drafts: Draft[];
  /** Assistant segments that are settled: matched, or complete with no draft to take. Segments that existed at reset start in it. */
  seen: number[];
  /** When each other assistant segment first read as a language; a draft made after that is never its draft. A new reading starts it again. */
  born: Record<number, { at: number; code: string }>;
  lastSegmentId: number;
  nextTurnId: number;
  nextDraftId: number;
}

/** Ids keep counting across resets so a React key is never reused. */
export function emptyDraftState(segments: readonly SegmentLike[] = [], previous?: DraftState): DraftState {
  return {
    turns: {},
    drafts: [],
    seen: segments.filter((segment) => segment.role === "assistant").map((segment) => segment.id),
    born: {},
    lastSegmentId: segments.reduce((last, segment) => Math.max(last, segment.id), -1),
    nextTurnId: previous?.nextTurnId ?? 0,
    nextDraftId: previous?.nextDraftId ?? 0,
  };
}

const tailOf = (text: string) => [...text.replace(/\s/gu, "")].slice(-TAIL_LETTERS).join("");

const letterCount = (text: string) => text.match(/[\p{L}\p{N}]/gu)?.length ?? 0;

const letters = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

function levenshtein(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = row;
  }
  return previous[b.length];
}

/** 1 for identical letters, ignoring case, accents and punctuation; the output is compared with the input's matching start. */
export function echoSimilarity(output: string, input: string): number {
  const out = letters(output).slice(0, MAX_COMPARE_LETTERS);
  const inn = letters(input);
  if (out.length < ECHO_MIN_LETTERS || inn.length < ECHO_MIN_LETTERS) return 0;
  const window = inn.slice(0, Math.min(MAX_COMPARE_LETTERS, out.length + Math.ceil(out.length * 0.15)));
  return 1 - levenshtein(out, window) / Math.max(out.length, window.length);
}

/** Pairs whose languages share letters: the script tells nothing, so a delta cannot prove a language switch. */
function isAmbiguousPair({ mine, theirs }: DraftPair): boolean {
  return (mine.code === "en" && theirs.code === "vi") || (mine.code === "vi" && theirs.code === "en")
    || (mine.code === "ja" && isChineseCode(theirs.code)) || (theirs.code === "ja" && isChineseCode(mine.code));
}

function switchesLanguage(pair: DraftPair, text: string, delta: string): boolean {
  if (isAmbiguousPair(pair)) return false;
  const before = guessTranslatorLanguage(text, pair.mine, pair.theirs);
  const now = guessTranslatorLanguage(delta, pair.mine, pair.theirs);
  return before !== undefined && now !== undefined && before.code !== now.code;
}

/** Whether this turn of a session with output language `target` is that session repeating what it heard. */
export function isEcho(pair: DraftPair, target: TranslatorLanguage, turn: Pick<Turn, "input" | "output">): boolean {
  if (guessTranslatorLanguage(turn.input, pair.mine, pair.theirs)?.code === target.code) return true;
  return echoSimilarity(turn.output, turn.input) >= ECHO_SIMILARITY;
}

/** Create, update or retract the draft of one turn after its input or output changed. */
function syncTurn(state: DraftState, pair: DraftPair, target: TranslatorLanguage, turn: Turn, now: number): DraftState {
  const echo = turn.echo || isEcho(pair, target, turn);
  turn.echo = echo;
  const index = state.drafts.findIndex((draft) => draft.language.code === target.code && draft.turnId === turn.id);
  const text = turn.output.trim();
  if (echo || turn.dead) {
    // A draft a Codex final already took over stays as the final's place; only its own text goes.
    if (index < 0) return state;
    const drafts = state.drafts.flatMap((draft, i) => {
      if (i !== index) return [draft];
      return draft.matched === null ? [] : [{ ...draft, text: "" }];
    });
    return { ...state, drafts };
  }
  if (!text) return state;
  if (index < 0 && awaitsInput(turn) && now - turn.outputSince < OUTPUT_FIRST_HOLD_MS) return state;
  if (index >= 0) {
    if (state.drafts[index].text === text) return state;
    return { ...state, drafts: state.drafts.map((draft, i) => (i === index ? { ...draft, text } : draft)) };
  }
  const draft: Draft = {
    id: state.nextDraftId,
    language: target,
    pair,
    turnId: turn.id,
    text,
    createdAt: now,
    after: state.lastSegmentId,
    matched: null,
  };
  return { ...state, drafts: [...state.drafts, draft], nextDraftId: state.nextDraftId + 1 };
}

function withTurns(state: DraftState, target: TranslatorLanguage, turns: Turn[]): DraftState {
  return { ...state, turns: { ...state.turns, [target.code]: turns.slice(-MAX_TURNS_KEPT) } };
}

/** A piece of the input transcript the session with output language `target` heard. */
export function applyInputDelta(state: DraftState, pair: DraftPair, target: TranslatorLanguage, delta: string, now: number): DraftState {
  if (!delta) return state;
  const turns = (state.turns[target.code] ?? []).map((turn) => ({ ...turn }));
  const latest = turns.at(-1);
  const gap = latest ? now - latest.inputAt : Number.POSITIVE_INFINITY;
  const joins = latest !== undefined && gap <= TURN_GAP_MS && !(gap > LANGUAGE_SWITCH_GAP_MS && switchesLanguage(pair, latest.input, delta));
  let turn: Turn;
  let next = state;
  if (joins && latest) {
    turn = latest;
    turn.input += delta;
    turn.inputAt = now;
  } else {
    turn = { id: next.nextTurnId, pair, target, input: delta, output: "", inputAt: now, outputAt: Number.NEGATIVE_INFINITY, outputSince: now, echo: false, dead: false };
    next = { ...next, nextTurnId: next.nextTurnId + 1 };
    turns.push(turn);
  }
  return syncTurn(withTurns(next, target, turns), pair, target, turn, now);
}

/** A piece of the translation the session with output language `target` produced. */
export function applyOutputDelta(state: DraftState, pair: DraftPair, target: TranslatorLanguage, delta: string, now: number): DraftState {
  if (!delta) return state;
  const turns = (state.turns[target.code] ?? []).map((turn) => ({ ...turn }));
  const latest = turns.at(-1);
  let turn = [...turns].reverse().find((candidate) => now - candidate.outputAt <= OUTPUT_RUN_GAP_MS)
    ?? (latest && now - Math.max(latest.inputAt, latest.outputAt) <= TURN_GAP_MS ? latest : undefined);
  let next = state;
  if (!turn) {
    // The translation of a short turn can come before its input transcript, and the latest turn is
    // an older one (often the echo before it): a new turn, which the input that follows joins.
    turn = { id: next.nextTurnId, pair, target, input: "", output: "", inputAt: now, outputAt: now, outputSince: now, echo: false, dead: false };
    next = { ...next, nextTurnId: next.nextTurnId + 1 };
    turns.push(turn);
  }
  if (!turn.output) turn.outputSince = now;
  turn.output += delta;
  turn.outputAt = now;
  return syncTurn(withTurns(next, target, turns), pair, target, turn, now);
}

/** Output with no input transcript that could say which language was spoken: it may be an echo, so it waits. */
const awaitsInput = (turn: Turn) => guessTranslatorLanguage(turn.input, turn.pair.mine, turn.pair.theirs) === undefined;

const isHeld = (state: DraftState, turn: Turn) =>
  awaitsInput(turn) && !turn.echo && !turn.dead && turn.output.trim() !== "" && !state.drafts.some((draft) => draft.turnId === turn.id && draft.language.code === turn.target.code);

/** Whether the state needs a clock tick: a draft is pending, or an output-first translation waits out its hold. */
export function needsTick(state: DraftState): boolean {
  return state.drafts.length > 0 || Object.values(state.turns).some((turns) => turns.some((turn) => isHeld(state, turn)));
}

/** Show the output-first translations whose hold is over although no further delta came to release them. */
function releaseHeld(state: DraftState, now: number): DraftState {
  let next = state;
  for (const turns of Object.values(state.turns)) {
    for (const turn of turns) {
      if (isHeld(next, turn) && now - turn.outputSince >= OUTPUT_FIRST_HOLD_MS) next = syncTurn(next, turn.pair, turn.target, { ...turn }, now);
    }
  }
  return next;
}

/**
 * Expire stale drafts and hand each Codex assistant segment the oldest pending draft of its language
 * (FIFO), skipping drafts Codex evidently skipped (`SKIPPED_DRAFT_MS`). The language is read from the
 * text so far and read again as it grows, until the segment takes a draft or completes: Codex can
 * open a segment with the tail of the previous sentence in the other language. A draft created after
 * a segment first appeared is never that segment's draft.
 */
export function reconcileDrafts(held: DraftState, segments: readonly SegmentLike[], now: number): DraftState {
  const state = releaseHeld(held, now);
  const seen = new Set(state.seen);
  const born = { ...state.born };
  // An overdue draft expires before anything can take it over.
  const stale = state.drafts.filter((draft) => draft.matched === null && now - draft.createdAt > DRAFT_TTL_MS);
  let drafts = state.drafts.filter((draft) => !stale.includes(draft));
  const dropped: Draft[] = [...stale];
  let changed = false;
  for (const segment of segments) {
    if (segment.role !== "assistant" || seen.has(segment.id)) continue;
    if (letterCount(segment.text) < (segment.final ? MIN_FINAL_LETTERS : MIN_STREAMING_LETTERS)) continue;
    const language = guessTranslatorLanguage(tailOf(segment.text), segment.mine, segment.theirs);
    if (language) {
      if (born[segment.id]?.code !== language.code) {
        born[segment.id] = { at: now, code: language.code };
        changed = true;
      }
      const pending = () => drafts.filter((draft) => draft.matched === null && draft.text && draft.language.code === language.code && draft.createdAt <= born[segment.id].at);
      while (pending().length > 1 && now - pending()[0].createdAt > SKIPPED_DRAFT_MS) {
        const skipped = pending()[0];
        dropped.push(skipped);
        drafts = drafts.filter((draft) => draft !== skipped);
      }
      const oldest = pending()[0];
      if (oldest) {
        drafts = drafts.map((draft) => (draft === oldest ? { ...oldest, matched: segment.id } : draft));
        seen.add(segment.id);
        changed = true;
        continue;
      }
    }
    if (segment.final) {
      seen.add(segment.id);
      changed = true;
    }
  }
  const ids = new Set(segments.map((segment) => segment.id));
  const expired = drafts.filter((draft) => (draft.matched === null ? now - draft.createdAt > DRAFT_TTL_MS : !ids.has(draft.matched)));
  dropped.push(...expired.filter((draft) => draft.matched === null));
  drafts = drafts.filter((draft) => !expired.includes(draft));
  let turns = state.turns;
  if (dropped.length > 0) {
    // A dropped draft's turn must not bring it back with a later delta.
    turns = { ...turns };
    for (const draft of dropped) {
      turns[draft.language.code] = (turns[draft.language.code] ?? []).map((turn) => (turn.id === draft.turnId ? { ...turn, dead: true } : turn));
    }
  }
  const lastSegmentId = segments.reduce((last, segment) => Math.max(last, segment.id), state.lastSegmentId);
  if (!changed && dropped.length === 0 && expired.length === 0 && lastSegmentId === state.lastSegmentId) return state;
  return { ...state, turns, drafts, seen: [...seen], born, lastSegmentId };
}

/** What a bubble shows: a transcript segment, or the draft standing in for the one that is still coming. */
export interface DisplayLine<S extends SegmentLike = SegmentLike> {
  key: string;
  segment: S;
  /** The text shown is the dedicated model's draft, not Codex's. */
  draft: boolean;
  /** Set when the line is (or took over) a draft: its language is known, not guessed from the text. */
  language?: TranslatorLanguage;
}

/**
 * The bubbles in order. A draft sits after the segment that was last when it appeared. A matched
 * draft keeps its place and key and shows the Codex text once that is complete or longer than the
 * draft, so the bubble never shrinks and grows back while the final streams in.
 */
export function mergeDisplay<S extends SegmentLike>(segments: readonly S[], state: DraftState): DisplayLine<S>[] {
  const taken = new Map(state.drafts.filter((draft) => draft.matched !== null).map((draft) => [draft.matched, draft]));
  const items: { order: number; line: DisplayLine<S> }[] = [];
  const waiting = state.drafts.some((draft) => draft.matched === null && draft.text);
  for (const segment of segments) {
    if (taken.has(segment.id)) continue;
    // A Codex translation that has only just begun cannot take a draft yet (`MIN_STREAMING_LETTERS`); showing
    // it for that moment would put a second bubble beside the draft it is about to replace.
    if (waiting && segment.role === "assistant" && !segment.final && !state.seen.includes(segment.id) && letterCount(segment.text) < MIN_STREAMING_LETTERS) continue;
    items.push({ order: segment.id, line: { key: `s${segment.id}`, segment, draft: false } });
  }
  for (const draft of state.drafts) {
    const order = draft.after + 0.5 + draft.id * 1e-6;
    if (draft.matched === null) {
      if (!draft.text) continue;
      const segment = { id: -1 - draft.id, role: "assistant", text: draft.text, final: false, mine: draft.pair.mine, theirs: draft.pair.theirs, call: 0 } as S;
      items.push({ order, line: { key: `d${draft.id}`, segment, draft: true, language: draft.language } });
      continue;
    }
    const segment = segments.find((candidate) => candidate.id === draft.matched);
    if (!segment) continue;
    const showDraft = draft.text !== "" && !segment.final && segment.text.trim().length < draft.text.length;
    items.push({
      order,
      line: { key: `d${draft.id}`, segment: showDraft ? { ...segment, text: draft.text } : segment, draft: showDraft, language: draft.language },
    });
  }
  return items.sort((a, b) => a.order - b.order).map((item) => item.line);
}

export interface FastTurn {
  id: number;
  target: TranslatorLanguage;
  source?: TranslatorLanguage;
  startedAt: number;
  input: string;
  output: string;
  final: boolean;
}

interface StreamingFastTurn extends FastTurn {
  inputAt: number;
  outputAt: number;
  echo: boolean;
  shown: boolean;
  /** `output` is the text-translation fallback, not the model's: late model text replaces it. */
  filled?: boolean;
  /** `untranslated` was already raised for this turn; a reopened turn never asks twice. */
  asked?: boolean;
}

// PCM is a separate stream: it can start seconds before the first translated word and outlast the last.
interface FastAudioRun {
  at: number;
  turn?: StreamingFastTurn;
  blocked: boolean;
  held: { pcm: Int16Array; at: number }[];
  samples: number;
}

interface FastStream {
  input?: StreamingFastTurn;
  output?: StreamingFastTurn;
  audio?: FastAudioRun;
  /** An input not consumed by a previous PCM run. Never reuse a finished run's source. */
  nextAudioInput?: StreamingFastTurn;
  unattributed?: StreamingFastTurn;
  /** The latest settled input with no translation yet: late text joins it (`LATE_OUTPUT_MS`). */
  awaiting?: StreamingFastTurn;
  turns: Set<StreamingFastTurn>;
}

// Source and output trace clocks have different rates. Pair text within each stream by arrival and
// never promote old audio to a new speaker. Wait a little longer to finalize than to separate speech.
const FAST_SETTLE_MS = TURN_GAP_MS + OUTPUT_RUN_GAP_MS;
// Two seconds of 24 kHz PCM per socket; the recorded pre-roll before source detection was under one second.
const MAX_HELD_SAMPLES = 2 * 24_000;

export class FastTranslationTurns {
  private streams = new Map<string, FastStream>();
  private nextId = 0;
  private voice: boolean;
  /** Heard turns handed to `untranslated`, waiting for `fill`. `stop` and `clear` drop them. */
  private fallbacks = new Map<number, StreamingFastTurn>();
  private stopped = false;

  constructor(private pair: DraftPair, private events: {
    update(turn: FastTurn): void;
    remove(id: number): void;
    play(pcm: Int16Array, id: number): void;
    cancel(id?: number): void;
    /**
     * A heard turn settled without any translated text. gpt-realtime-translate sometimes never translates a
     * sentence (one of five ja-mixed runs on 2026-11-17 gave only 「맵지 않게,」); the caller translates the
     * input as text and passes it to `fill`.
     */
    untranslated(turn: FastTurn): void;
  }, voice: boolean) {
    this.voice = voice;
  }

  /** The text translation for an `untranslated` turn; empty `text` gives up. Model text that already arrived wins. */
  fill(id: number, text: string, now: number) {
    const turn = this.fallbacks.get(id);
    this.fallbacks.delete(id);
    if (!turn || turn.echo || turn.output.trim() || !text.trim()) return;
    turn.output = text;
    turn.filled = true;
    this.update(turn, now);
  }

  private stream(target: TranslatorLanguage) {
    let stream = this.streams.get(target.code);
    if (!stream) {
      stream = { turns: new Set() };
      this.streams.set(target.code, stream);
    }
    return stream;
  }

  private newTurn(stream: FastStream, target: TranslatorLanguage, now: number): StreamingFastTurn {
    const turn: StreamingFastTurn = { id: this.nextId++, startedAt: now, target, input: "", output: "", final: false,
      inputAt: -Infinity, outputAt: -Infinity, echo: false, shown: false };
    stream.turns.add(turn);
    return turn;
  }

  input(target: TranslatorLanguage, delta: string, now: number) {
    if (!delta) return;
    const stream = this.stream(target);
    let turn = stream.input;
    if (!turn?.input && stream.output && !stream.output.input
      && now - stream.output.outputAt <= FAST_SETTLE_MS) turn = stream.output;
    if (!turn || (turn.input && (now - turn.inputAt > TURN_GAP_MS
      || ((now - turn.inputAt > LANGUAGE_SWITCH_GAP_MS || /[.!?。！？]\s*$/u.test(turn.input))
        && switchesLanguage(this.pair, turn.input, delta))))) {
      if (!delta.trim()) return;
      turn = this.newTurn(stream, target, now);
      stream.awaiting = undefined;
    }
    stream.input = turn;
    turn.input += delta;
    turn.inputAt = now;
    turn.source = guessTranslatorLanguage(turn.input, this.pair.mine, this.pair.theirs);
    const late = stream.unattributed;
    if (late && now - late.outputAt <= FAST_SETTLE_MS * 2 && turn.source?.code === target.code
      && echoSimilarity(late.output, turn.input) >= ECHO_SIMILARITY) {
      this.events.remove(late.id);
      stream.unattributed = undefined;
    }
    this.update(turn, now);
    const run = stream.audio;
    if (!run || run.blocked || now - run.at > OUTPUT_RUN_GAP_MS) {
      stream.nextAudioInput = turn;
      return;
    }
    // Multiple sentences from the same source can share one continuous audio run. Only a
    // different or unknown source invalidates it; never move held packets to another input.
    if (run.turn && run.turn !== turn && (!turn.source || run.turn.source?.code !== turn.source.code)) {
      stream.nextAudioInput = turn;
      run.blocked = true;
      run.held.length = run.samples = 0;
      return;
    }
    run.turn = turn;
    if (turn.echo || turn.source) {
      if (!turn.echo && turn.source?.code !== target.code) {
        for (const packet of run.held) {
          if (now - packet.at <= FAST_SETTLE_MS) this.events.play(packet.pcm, turn.id);
        }
      }
      run.held.length = run.samples = 0;
    }
  }

  output(target: TranslatorLanguage, delta: string, now: number) {
    if (!delta) return;
    const stream = this.stream(target);
    let turn = stream.output;
    const input = stream.input;
    if (!turn || now - turn.outputAt > OUTPUT_RUN_GAP_MS) {
      // A short gap between translated clauses should not split a still-speaking person's bubble.
      if (input && now - input.inputAt <= FAST_SETTLE_MS) turn = input;
      else if (turn && now - turn.outputAt <= FAST_SETTLE_MS) {
        // The same translation resumed after a pause.
      } else if (stream.awaiting && now - stream.awaiting.inputAt <= LATE_OUTPUT_MS) {
        turn = stream.awaiting;
        stream.awaiting = undefined;
        turn.final = false;
        stream.turns.add(turn);
      } else turn = this.newTurn(stream, target, now);
    }
    // Model text replaces a text-translation fallback; whitespace alone keeps it.
    if (turn.filled && delta.trim()) {
      turn.output = "";
      turn.filled = false;
    }
    if (!turn.filled) turn.output += delta;
    turn.outputAt = now;
    stream.output = turn;
    this.update(turn, now);
    if (stream.audio?.blocked && turn === input) stream.audio = undefined;
  }

  audio(target: TranslatorLanguage, pcm: Int16Array, now: number) {
    if (!this.voice || !pcm.length || isAmbiguousPair(this.pair)) return;
    const stream = this.stream(target);
    let run = stream.audio;
    if (!run || now - run.at > OUTPUT_RUN_GAP_MS) {
      const input = stream.nextAudioInput;
      stream.nextAudioInput = undefined;
      const turn = input && now - input.inputAt <= FAST_SETTLE_MS ? input : undefined;
      stream.audio = run = { at: now, turn, blocked: false, held: [], samples: 0 };
    }
    run.at = now;
    if (run.blocked || run.turn?.echo) return;
    if (run.turn?.source) {
      if (run.turn.source.code !== target.code) this.events.play(pcm, run.turn.id);
      return;
    }
    while (run.held.length && (run.samples + pcm.length > MAX_HELD_SAMPLES || now - run.held[0].at > FAST_SETTLE_MS)) {
      run.samples -= run.held.shift()!.pcm.length;
    }
    if (pcm.length <= MAX_HELD_SAMPLES) {
      run.held.push({ pcm, at: now });
      run.samples += pcm.length;
    }
  }

  private update(turn: StreamingFastTurn, now: number) {
    const echo = isAmbiguousPair(this.pair)
      ? echoSimilarity(turn.output, turn.input) >= ECHO_SIMILARITY
      : isEcho(this.pair, turn.target, turn);
    if (echo && !turn.echo) {
      turn.echo = true;
      this.events.cancel(turn.id);
      if (turn.shown) this.events.remove(turn.id);
    }
    if (turn.echo) return;
    if (turn.source || (turn.output.trim() && (turn.final || now - turn.startedAt >= OUTPUT_FIRST_HOLD_MS))) {
      turn.shown = true;
      this.events.update({ id: turn.id, startedAt: turn.startedAt, target: turn.target, source: turn.source,
        input: turn.input, output: turn.output, final: turn.final });
    }
  }

  tick(now: number) {
    for (const stream of this.streams.values()) {
      if (stream.audio && now - stream.audio.at > OUTPUT_RUN_GAP_MS) stream.audio = undefined;
      if (stream.unattributed && now - stream.unattributed.outputAt > FAST_SETTLE_MS * 2) stream.unattributed = undefined;
      if (stream.awaiting && now - stream.awaiting.inputAt > LATE_OUTPUT_MS) stream.awaiting = undefined;
      for (const turn of stream.turns) {
        if (now - Math.max(turn.inputAt, turn.outputAt) > FAST_SETTLE_MS) this.finalize(stream, turn, now);
        else if (!turn.shown && turn.output.trim() && now - turn.startedAt >= OUTPUT_FIRST_HOLD_MS) this.update(turn, now);
      }
    }
  }

  private finalize(stream: FastStream, turn: StreamingFastTurn, now: number) {
    if (stream.audio && !stream.audio.turn?.source && (stream.audio.turn === turn || (!stream.audio.turn && stream.output === turn))) {
      stream.audio.blocked = true;
      stream.audio.held.length = stream.audio.samples = 0;
    }
    turn.final = true;
    this.update(turn, now);
    if (!turn.input.trim()) {
      // Nothing was heard for it: the model spoke over silence or added a tail to an earlier turn
      // (2026-11-26 ko→ja: 「안녕하세요」 grew みなさん and こんにちは bubbles). It showed live; drop it now.
      if (turn.shown && !turn.echo) this.events.remove(turn.id);
    } else if (!turn.echo) {
      // A text-translation fallback still waits for the model's own translation.
      if (!turn.output.trim() || turn.filled) {
        stream.awaiting = turn;
        if (turn.source && turn.source.code !== turn.target.code && !turn.asked && !this.stopped) {
          turn.asked = true;
          this.fallbacks.set(turn.id, turn);
          this.events.untranslated({ id: turn.id, startedAt: turn.startedAt, target: turn.target, source: turn.source,
            input: turn.input, output: "", final: true });
        }
      } else if (!turn.source && turn.shown) stream.unattributed = turn;
    }
    if (stream.nextAudioInput === turn) stream.nextAudioInput = undefined;
    if (stream.input === turn) stream.input = undefined;
    if (stream.output === turn) stream.output = undefined;
    stream.turns.delete(turn);
  }

  stop(now: number) {
    // A stopped call asks for no text translation and drops pending ones: the user may clear the transcript next.
    this.stopped = true;
    this.fallbacks.clear();
    for (const stream of this.streams.values()) {
      stream.audio = undefined;
      for (const turn of stream.turns) this.finalize(stream, turn, now);
    }
  }

  clear() {
    this.streams.clear();
    this.fallbacks.clear();
    this.events.cancel();
  }

  setVoice(on: boolean) {
    this.voice = on;
    if (!on) {
      for (const stream of this.streams.values()) stream.audio = undefined;
      this.events.cancel();
    }
  }
}
