import { wrongVoiceLanguage } from "../interpreter-voice/output-language";
import { findTranslatorLanguage } from "../translator-languages";
import { fastTranslationCheck, unconfirmedFastDetail } from "./accuracy";
import { geminiLanguage } from "./protocol";

export type GeminiSpeaker = "me" | "them";

interface Transcription { text?: string; languageCode?: string }
export interface GeminiContent {
  inputTranscription?: Transcription;
  outputTranscription?: Transcription;
  modelTurn?: { parts?: { inlineData?: { data?: string; mimeType?: string } }[] };
  interrupted?: boolean;
  turnComplete?: boolean;
}

export interface GeminiTurn {
  id: number;
  input: string;
  output: string;
  fallbackInput?: string;
  startedAt: number;
  final: boolean;
}

const PCM_TYPE = "audio/pcm;rate=24000";
const MAX_AUDIO_SAMPLES = 30 * 24_000;
const MAX_HELD_PACKETS = 2048;

function decodeSpeech(data: string): Int16Array | undefined {
  try {
    if (data.length > Math.ceil(MAX_AUDIO_SAMPLES * 2 / 3) * 4) return;
    const bytes = atob(data);
    if (!bytes.length || bytes.length % 2) return;
    const pcm = new Int16Array(bytes.length / 2);
    let audible = false;
    for (let i = 0; i < pcm.length; i++) {
      pcm[i] = bytes.charCodeAt(2 * i) | bytes.charCodeAt(2 * i + 1) << 8;
      audible ||= pcm[i] !== 0;
    }
    if (audible) return pcm;
  } catch {
    // Malformed PCM is not playable.
  }
}

const TRANSCRIPT_IDLE_MS = 3_000;
const pendingNumber = /[0-9０-９](?:[.,]|만|천|백|억)?\s*$/u;

function copiedSource(text: string, source: string, target: string) {
  const from = findTranslatorLanguage(source);
  const to = findTranslatorLanguage(target);
  return !!from && !!to && /\p{L}{2}/u.test(text) && wrongVoiceLanguage(text, from, to);
}

/** One socket translates into one target. Its ASR can also hear the target language. */
export class GeminiDirection {
  #turn: GeminiTurn | undefined;
  #nextOnset: number | undefined;
  #speechSinceContent: number | undefined;
  #provisionalOnset: number | undefined;
  #nextAudioAt: number | undefined;
  #providerComplete = false;
  // Remember what had settled before any late text arrived. A first late chunk
  // does not by itself turn a source-only boundary into a translated one.
  #sealed: "source" | "translated" | "switched" | undefined;
  #quiet: ReturnType<typeof setTimeout> | undefined;
  #discard = false;
  #sent = false;
  #confirmed = false;
  #knownInput = "";
  #check: ReturnType<typeof fastTranslationCheck>;
  #important = false;
  #playable = false;
  #startedSpeech = false;
  #held: Int16Array[] | undefined;
  #heldSamples = 0;

  constructor(
    private source: string,
    private target: string,
    private nextId: () => number,
    private update: (turn: GeminiTurn) => void,
    private play: (pcm: Int16Array, turnId: number, output: string) => void,
    private startTranslation: () => void,
    private cancelTurn?: (turnId: number) => void,
  ) {}

  #touch() {
    clearTimeout(this.#quiet);
    this.#quiet = setTimeout(() => this.#settle(), TRANSCRIPT_IDLE_MS);
  }

  #settle(speakerChange = false) {
    const turn = this.#turn;
    if (!turn || turn.final) {
      clearTimeout(this.#quiet);
      return;
    }
    this.#sealed = turn.output.trim() ? "translated" : "source";
    this.#speechSinceContent = undefined;
    // A new speaker seals the routing window, not the provider's translation.
    // Keep its idle deadline: text (including the quantity) can trail speech.
    if (speakerChange && this.#important && this.#sealed === "translated") return;
    clearTimeout(this.#quiet);
    turn.final = true;
    if (!this.#discard) this.#publish(turn);
  }

  #publish(turn: GeminiTurn) {
    const input = this.#confirmed ? turn.input : this.#knownInput;
    const repeated = input.trim() === turn.output.trim() && copiedSource(input, this.source, this.target);
    const rejected = turn.final && (repeated || this.#check?.(turn.output));
    const unconfirmed = turn.final && !rejected && this.#important && !!turn.output.trim() &&
      unconfirmedFastDetail(input, turn.output, this.source, this.target);
    const output = unconfirmed || repeated || rejected || (this.#important && !turn.final) ? "" : turn.output;
    // Even ordinary audio needs the first caption for playback echo detection.
    this.#playable = !!input.trim() && !!output.trim();
    if (rejected || (unconfirmed && this.#startedSpeech)) {
      this.silence();
      if (turn.id) this.cancelTurn?.(turn.id);
    }
    if (!input.trim() && !output.trim()) return;
    turn.id ||= this.nextId();
    const row = { ...turn, input, output };
    // Never retranslate an incomplete subset (e.g. “잔” without an untagged “2”).
    if (turn.final && !unconfirmed && !output.trim() && this.#knownInput.trim() &&
      (!this.#important || input.trim() === this.#knownInput.trim())) row.fallbackInput = this.#knownInput;
    this.update(row);
    this.#flushSpeech();
  }

  // Retire the whole response: playing only the tail of a muted or oversized
  // price would change its meaning. A fresh turn owns a fresh queue.
  silence() {
    this.#held = undefined;
    this.#heldSamples = 0;
  }

  #flushSpeech() {
    const held = this.#held;
    if (!this.#sent || !this.#playable || !held?.length) return;
    for (const pcm of held) {
      if (this.#held !== held || !this.#turn) return;
      this.#startedSpeech = true;
      this.play(pcm, this.#turn.id, this.#turn.output);
    }
    held.length = 0;
    this.#heldSamples = 0;
  }

  #begin(now: number) {
    this.#sealed = undefined;
    this.#turn = { id: 0, startedAt: now, input: "", output: "", final: false };
    this.#nextOnset = undefined;
    this.#speechSinceContent = undefined;
    this.#provisionalOnset = undefined;
    this.#nextAudioAt = undefined;
    this.#providerComplete = false;
    this.#discard = false;
    this.#confirmed = false;
    this.#startedSpeech = false;
    this.#knownInput = "";
    this.#important = this.#playable = false;
    this.#check = undefined;
    this.#held = [];
    this.#heldSamples = 0;
  }

  sentAudio(now: number, speaking: boolean, newWindow = false) {
    this.#sent = true;
    if (this.#sealed && !this.#discard) {
      // sentAudio is only called for nonzero PCM. Quiet speech can start another turn too.
      if (newWindow || this.#nextAudioAt === undefined || now - this.#nextAudioAt >= TRANSCRIPT_IDLE_MS) this.#nextOnset = undefined;
      this.#nextAudioAt = now;
      if (speaking) this.#nextOnset ??= now;
      return;
    }
    if (!speaking) return;
    if (!this.#turn || this.#discard) this.#begin(now);
    else if (this.#confirmed) this.#speechSinceContent ??= now;
    this.#touch();
  }

  receive(content: GeminiContent, voice: boolean, now: number, windowOnset?: number, confirmOnset = true) {
    if (!this.#sent) return;
    if (content.interrupted) this.silence();
    const transcript = content.inputTranscription;
    // Only positively matched ASR can establish a source for the fallback. Untagged deltas
    // may be displayed with a confirmed translation, but never used to choose a direction.
    const isSource = !!transcript?.languageCode && geminiLanguage(transcript.languageCode) === this.source;
    const input = isSource || !transcript?.languageCode ? transcript?.text : undefined;
    // An interruption ends the previous response, not a new original bundled with it.
    // Fresh PCM and a source label favor a new original; a bundled late ASR tail has no distinct ID.
    if (content.interrupted && isSource && /[\p{L}\p{N}]/u.test(input ?? "") && this.#turn && !this.#discard) {
      const fresh = windowOnset !== undefined && windowOnset > this.#turn.startedAt && windowOnset !== this.#provisionalOnset
        ? windowOnset : this.#nextOnset ?? this.#nextAudioAt ?? this.#speechSinceContent;
      if (fresh !== undefined) {
        // The canceled response can still finish its text (e.g. the last digit), never its audio.
        const tail = content.outputTranscription?.text;
        if (tail?.trim()) {
          this.#turn.output += tail;
          this.#turn.final = false;
        }
        this.#settle();
        if (!this.#sent) return;
        this.#begin(fresh);
        content = { inputTranscription: transcript };
      }
    }
    // Speech can precede a standalone cancellation and its ASR can follow it.
    if (content.interrupted && !input?.trim()) this.#nextAudioAt ??= this.#speechSinceContent;
    const ended = content.turnComplete === true || content.interrupted === true;
    const output = content.outputTranscription?.text;
    const parts = content.modelTurn?.parts;
    const audio: Int16Array[] = [];
    for (const part of parts ?? []) {
      const data = part.inlineData;
      if (data?.mimeType !== PCM_TYPE || !data.data) continue;
      const pcm = decodeSpeech(data.data);
      if (pcm) audio.push(pcm);
    }
    const translated = !!output?.trim() || audio.length > 0;
    if (input?.trim() || translated) {
      this.#speechSinceContent = undefined;
      // ASR can lag its translation. With no fresh mic input, late deltas keep their old ID.
      const turn = this.#turn;
      const sameProvisional = windowOnset !== undefined && windowOnset === this.#provisionalOnset;
      const newerWindow = turn && !sameProvisional && windowOnset !== undefined && windowOnset > turn.startedAt
        ? windowOnset : undefined;
      // Before provider completion, retain the existing test for fresh audio. A
      // distinct window can replace its stale timestamp but cannot create a split alone.
      const hasFreshAudio = this.#nextAudioAt !== undefined || (newerWindow !== undefined && this.#providerComplete);
      // A provider completion or a previously translated turn can precede an output-first reply.
      const next = turn && this.#sealed && !this.#discard && hasFreshAudio &&
        ((isSource && input?.trim()) || (translated &&
          (this.#providerComplete || !turn.id || (this.#sealed !== "source" && this.#nextOnset !== undefined))));
      if (next) {
        this.#settle();
        if (!this.#sent) return; // Publishing the old turn may synchronously close or clear the call.
      }
      if (!turn || next) {
        this.#begin((confirmOnset ? newerWindow : undefined) ?? this.#nextOnset ?? this.#nextAudioAt
          ?? (newerWindow !== undefined ? turn?.startedAt : undefined) ?? now);
        if (!confirmOnset) this.#provisionalOnset = newerWindow;
      }
      const current = this.#turn!;
      if (!this.#discard) {
        if (sameProvisional && confirmOnset && windowOnset !== undefined) {
          current.startedAt = windowOnset;
          this.#provisionalOnset = undefined;
        }
        if (translated && !this.#confirmed) {
          this.#confirmed = true;
          this.startTranslation();
          if (!this.#sent) return;
        }
        if (input) {
          current.input += input;
          if (isSource) this.#knownInput += input;
          this.#check = fastTranslationCheck(current.input, this.source, this.target);
          this.#important ||= !!this.#check || pendingNumber.test(current.input);
        }
        if (output) {
          current.output += output;
          // A price or an order can arrive on the translated stream before ASR.
          this.#important ||= pendingNumber.test(current.output) || !!fastTranslationCheck(current.output, this.target, this.source);
        }
        if (current.final && !ended && (output?.trim() || (current.output && /[\p{L}\p{N}]/u.test(input ?? "")))) {
          current.final = false;
        }
        this.#touch();
        if (this.#held && !content.interrupted) {
          for (const pcm of audio) {
            if (!voice || this.#held.length >= MAX_HELD_PACKETS || this.#heldSamples + pcm.length > MAX_AUDIO_SAMPLES) {
              this.silence();
              break;
            }
            this.#held.push(pcm);
            this.#heldSamples += pcm.length;
          }
        }
        if ((this.#confirmed || current.final) && (input?.trim() || output?.trim())) this.#publish(current);
        else this.#flushSpeech();
        if (!this.#sent) return;
      }
    }
    if (ended && this.#turn) {
      this.#providerComplete = true;
      clearTimeout(this.#quiet);
      this.#settle();
    }
  }

  hasSourceAt(onset: number | undefined) {
    return onset !== undefined && this.#turn?.startedAt === onset && !!this.#knownInput.trim();
  }

  seal(reason: "speaker" | "idle" = "speaker") {
    // Late deltas keep their ID without claiming the next acoustic window.
    if (this.#confirmed) this.#settle(reason === "speaker");
  }

  otherSpeaker() {
    // Only positive evidence on the opposite stream retires an untranslated original.
    // A return must still have its own mic frames, not residual PCM from before the switch.
    if (this.#confirmed || this.#knownInput.trim()) this.#settle(true);
    if (this.#sealed === "source") this.#sealed = "switched";
    this.#nextAudioAt = this.#nextOnset = undefined;
  }

  finish(publish: boolean) {
    this.silence();
    clearTimeout(this.#quiet);
    const turn = this.#turn;
    if (publish && !this.#discard && turn && !turn.final) this.#publish({ ...turn, final: true });
    this.#turn = undefined;
    this.#sealed = undefined;
    this.#nextOnset = undefined;
    this.#provisionalOnset = undefined;
    this.#nextAudioAt = undefined;
    this.#providerComplete = false;
    this.#discard = this.#sent = false;
    this.#confirmed = false;
    this.#knownInput = "";
  }

  clear() {
    // Retire this result without creating a new row for its late provider deltas.
    this.silence();
    this.#sent = false;
    this.#discard = !!this.#turn;
    this.#nextOnset = undefined;
    this.#provisionalOnset = undefined;
    this.#nextAudioAt = undefined;
    this.#providerComplete = false;
  }
}
