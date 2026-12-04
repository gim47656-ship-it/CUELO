export type GeminiSpeaker = "me" | "them";

interface Transcription { text?: string }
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

/** Only this socket's speaker can own its output, even after the selected speaker changes. */
export class GeminiDirection {
  #turn: GeminiTurn | undefined;
  #nextOnset: number | undefined;
  #nextAudioAt: number | undefined;
  #providerComplete = false;
  #quiet: ReturnType<typeof setTimeout> | undefined;
  #discard = false;
  #sent = false;

  constructor(
    private nextId: () => number,
    private update: (turn: GeminiTurn) => void,
    private play: (pcm: Int16Array) => void,
  ) {}

  #touch() {
    clearTimeout(this.#quiet);
    this.#quiet = setTimeout(() => this.#settle(), TRANSCRIPT_IDLE_MS);
  }

  #settle() {
    const turn = this.#turn;
    if (!turn || turn.final) return;
    turn.final = true;
    if (!this.#discard && (turn.input || turn.output)) this.update({ ...turn });
  }

  #begin(now: number) {
    this.#turn = { id: this.nextId(), startedAt: now, input: "", output: "", final: false };
    this.#nextOnset = undefined;
    this.#nextAudioAt = undefined;
    this.#providerComplete = false;
    this.#discard = false;
  }

  sentAudio(now: number, speaking: boolean) {
    this.#sent = true;
    if (this.#turn?.final && !this.#discard) {
      // sentAudio is only called for nonzero PCM. Quiet speech can start another turn too.
      if (this.#nextAudioAt === undefined || now - this.#nextAudioAt >= TRANSCRIPT_IDLE_MS) this.#nextOnset = undefined;
      this.#nextAudioAt = now;
      if (speaking) this.#nextOnset ??= now;
      return;
    }
    if (!speaking) return;
    if (!this.#turn || this.#discard) this.#begin(now);
    this.#touch();
  }

  receive(content: GeminiContent, voice: boolean, now: number) {
    if (!this.#sent) return;
    const input = content.inputTranscription?.text;
    const output = content.outputTranscription?.text;
    if (input?.trim() || output?.trim()) {
      // ASR may lag its output or arrive late for the previous row. Without a new mic frame
      // it belongs to that row. New PCM plus provider completion can also separate output-first turns.
      const next = this.#turn?.final && !this.#discard && this.#nextAudioAt !== undefined &&
        (input?.trim() || (this.#providerComplete && output?.trim()));
      if (!this.#turn || next) this.#begin(this.#nextOnset ?? now);
      const turn = this.#turn!;
      this.#touch();
      if (!this.#discard) {
        if (input) turn.input += input;
        if (output) turn.output += output;
        this.update({ ...turn });
      }
    }
    for (const part of content.modelTurn?.parts ?? []) {
      const data = part.inlineData;
      if (data?.mimeType !== PCM_TYPE || !data.data) continue;
      const pcm = decodeSpeech(data.data);
      if (!pcm) continue;
      if (!this.#turn) this.#begin(now);
      this.#touch();
      if (voice && !this.#discard && !content.interrupted) this.play(pcm);
    }
    if (content.turnComplete === true && this.#turn) {
      this.#providerComplete = true;
      clearTimeout(this.#quiet);
      this.#settle();
    }
  }

  finish(publish: boolean) {
    clearTimeout(this.#quiet);
    const turn = this.#turn;
    if (publish && !this.#discard && turn && !turn.final && (turn.input || turn.output)) this.update({ ...turn, final: true });
    this.#turn = undefined;
    this.#nextOnset = undefined;
    this.#nextAudioAt = undefined;
    this.#providerComplete = false;
    this.#discard = this.#sent = false;
  }

  clear() {
    // Retire this result without creating a new row for its late provider deltas.
    this.#discard = !!this.#turn;
    this.#nextOnset = undefined;
    this.#nextAudioAt = undefined;
    this.#providerComplete = false;
  }
}
