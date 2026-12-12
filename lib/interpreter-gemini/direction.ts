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

/** One socket translates into one target. Its ASR can also hear the target language. */
export class GeminiDirection {
  #turn: GeminiTurn | undefined;
  #nextOnset: number | undefined;
  #provisionalOnset: number | undefined;
  #nextAudioAt: number | undefined;
  #providerComplete = false;
  #quiet: ReturnType<typeof setTimeout> | undefined;
  #discard = false;
  #sent = false;
  #confirmed = false;
  #knownInput = "";

  constructor(
    private source: string,
    private nextId: () => number,
    private update: (turn: GeminiTurn) => void,
    private play: (pcm: Int16Array) => void,
    private startTranslation: () => void,
  ) {}

  #touch() {
    clearTimeout(this.#quiet);
    this.#quiet = setTimeout(() => this.#settle(), TRANSCRIPT_IDLE_MS);
  }

  #settle() {
    const turn = this.#turn;
    clearTimeout(this.#quiet);
    if (!turn || turn.final) return;
    turn.final = true;
    if (!this.#discard) this.#publish(turn);
  }

  #publish(turn: GeminiTurn) {
    const input = this.#confirmed ? turn.input : this.#knownInput;
    if (!input.trim() && !turn.output.trim()) return;
    turn.id ||= this.nextId();
    this.update(turn.final && !turn.output.trim() && this.#knownInput.trim()
      ? { ...turn, input, fallbackInput: this.#knownInput }
      : { ...turn, input });
  }

  #begin(now: number) {
    this.#turn = { id: 0, startedAt: now, input: "", output: "", final: false };
    this.#nextOnset = undefined;
    this.#provisionalOnset = undefined;
    this.#nextAudioAt = undefined;
    this.#providerComplete = false;
    this.#discard = false;
    this.#confirmed = false;
    this.#knownInput = "";
  }

  sentAudio(now: number, speaking: boolean, newWindow = false) {
    this.#sent = true;
    if (this.#turn?.final && !this.#discard) {
      // sentAudio is only called for nonzero PCM. Quiet speech can start another turn too.
      if (newWindow || this.#nextAudioAt === undefined || now - this.#nextAudioAt >= TRANSCRIPT_IDLE_MS) this.#nextOnset = undefined;
      this.#nextAudioAt = now;
      if (speaking) this.#nextOnset ??= now;
      return;
    }
    if (!speaking) return;
    if (!this.#turn || this.#discard) this.#begin(now);
    this.#touch();
  }

  receive(content: GeminiContent, voice: boolean, now: number, windowOnset?: number, confirmOnset = true) {
    if (!this.#sent) return;
    const transcript = content.inputTranscription;
    // Only positively matched ASR can establish a source for the fallback. Untagged deltas
    // may be displayed with a confirmed translation, but never used to choose a direction.
    const isSource = !!transcript?.languageCode && geminiLanguage(transcript.languageCode) === this.source;
    const input = isSource || !transcript?.languageCode ? transcript?.text : undefined;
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
      // ASR can lag its translation. With no fresh mic input, late deltas keep their old ID.
      const turn = this.#turn;
      const sameProvisional = windowOnset !== undefined && windowOnset === this.#provisionalOnset;
      const newerWindow = turn && !sameProvisional && windowOnset !== undefined && windowOnset > turn.startedAt
        ? windowOnset : undefined;
      // Before provider completion, retain the existing test for fresh audio. A
      // distinct window can replace its stale timestamp but cannot create a split alone.
      const hasFreshAudio = this.#nextAudioAt !== undefined || (newerWindow !== undefined && this.#providerComplete);
      const next = turn?.final && !this.#discard && hasFreshAudio &&
        ((isSource && input?.trim()) || (translated &&
          (this.#providerComplete || !turn.id || (turn.output.trim() && this.#nextOnset !== undefined))));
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
        }
        if (input) {
          current.input += input;
          if (isSource) this.#knownInput += input;
        }
        if (output) current.output += output;
        this.#touch();
        if ((this.#confirmed || current.final) && (input?.trim() || output?.trim())) this.#publish(current);
        if (voice && !content.interrupted) for (const pcm of audio) this.play(pcm);
      }
    }
    if (content.turnComplete === true && this.#turn) {
      this.#providerComplete = true;
      clearTimeout(this.#quiet);
      this.#settle();
    }
  }

  seal() {
    // Only close a visible translation when the sibling claims a new turn. Keep this socket's
    // turn for any late deltas; its ID and final flag must survive the switch.
    if (this.#confirmed) this.#settle();
  }

  finish(publish: boolean) {
    clearTimeout(this.#quiet);
    const turn = this.#turn;
    if (publish && !this.#discard && turn && !turn.final) this.#publish({ ...turn, final: true });
    this.#turn = undefined;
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
    this.#discard = !!this.#turn;
    this.#nextOnset = undefined;
    this.#provisionalOnset = undefined;
    this.#nextAudioAt = undefined;
    this.#providerComplete = false;
  }
}
