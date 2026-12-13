import type { SpeakerSide } from "./speakers";
import { unmix } from "./unmix";
export const AUDIO_RATE = 24000;
export const ENDPOINT_MS = 700;
export const SPEAKER_BUFFER_MS = 1500;
export interface AudioTurn { id: number; startMs: number; endMs: number; side?: SpeakerSide }
interface Frame { samples: Int16Array; startMs: number; endMs: number }
function isSpeech(samples: Int16Array) {
  let sum = 0;
  for (const sample of samples) sum += (sample / 32768) ** 2;
  return Math.sqrt(sum / samples.length) >= 0.012;
}
/** Audio still in the rolling buffer can be cut at a worker's estimated boundary, never retroactively. */
export class AudioTurns {
  private pending: Frame[] = [];
  private deferred?: { midpoint: number; startMs: number };
  private clock = 0;
  private nextId = 0;
  private lastOverlapEnd = 0;
  private lastHandoff = 0;
  private sentUntil = 0;
  private silence = 0;
  private voiced = 0;
  private turn?: AudioTurn;
  private previous?: SpeakerSide;
  private continuation?: SpeakerSide;
  private identified = false;
  private manualTurn?: number;
  private skippedSilence = ENDPOINT_MS;
  holdMs = 0;
  /** Only retain extra PCM while a live, anonymous decision needs it. */
  adaptiveHold(incomingSamples: number, analysisEndMs?: number) {
    const next = this.clock + incomingSamples * 1000 / AUDIO_RATE;
    // Detection looks back up to 1300 ms. Consume the normal 200 ms
    // slack first, then protect that window for at most 500 ms more.
    const elapsed = analysisEndMs === undefined ? 0 : next - analysisEndMs;
    const analysis = elapsed <= 700 ? elapsed + 1300 : 0;
    const separation = this.deferred ? next - this.deferred.startMs : 0;
    return Math.min(2000, Math.max(SPEAKER_BUFFER_MS, analysis, separation));
  }
  constructor(private callbacks: {
    append(samples: Int16Array, turn: AudioTurn): void;
    commit(turn: AudioTurn): void;
    open(turn: AudioTurn): void;
    separateSources?(pcm: Int16Array, half: number): Promise<Int16Array | undefined> | undefined;
  }) {}
  get current() { return this.turn; }
  // A separated turn includes a lead-in shared with its predecessor, but
  // detection should still start at the original handoff to avoid recutting it.
  get analysisStart() { return this.turn && Math.max(this.turn.startMs, this.lastHandoff); }
  get now() { return this.clock; }
  push(samples: Int16Array, side?: SpeakerSide) {
    const startMs = this.clock, duration = samples.length / AUDIO_RATE * 1000;
    // Past the selected deadline, commit the midpoint before flushing.
    if (this.deferred && (side || this.clock + duration - this.holdMs > this.deferred.startMs)) this.settleHandoff();
    this.clock += duration;
    const speech = isSpeech(samples);
    if (!this.turn && !speech) { this.continuation = undefined; return; }
    if (!this.turn) {
      const confirmed = side ?? this.continuation;
      this.continuation = undefined;
      this.turn = { id: this.nextId++, startMs, endMs: this.clock, side: confirmed ?? this.previous };
      this.identified = confirmed !== undefined;
      this.sentUntil = startMs;
      this.voiced = 0;
      this.callbacks.open({ ...this.turn, side: confirmed });
    }
    if (side && !this.identified) { this.turn.side = side; this.identified = true; }
    this.turn.endMs = this.clock;
    this.pending.push({ samples, startMs, endMs: this.clock });
    this.voiced += speech ? duration : 0;
    this.silence = speech ? 0 : this.silence + duration;
    if (this.silence >= ENDPOINT_MS) this.finish();
    else this.flush(this.clock - this.holdMs);
  }
  identify(side: SpeakerSide, boundaryMs: number) {
    this.settleHandoff();
    if (!this.turn) { this.previous = side; return; }
    if (this.manualTurn === this.turn.id) return;
    if (!this.identified || !this.turn.side) { this.turn.side = side; this.previous = side; this.identified = true; return; }
    if (this.turn.side === side) return;
    this.split(boundaryMs, side);
  }
  /** An anonymous change only separates audio. The new transcript determines direction. */
  separate(boundaryMs: number, overlapMs?: number) {
    if (this.deferred) {
      if (!Number.isFinite(boundaryMs) || boundaryMs < this.deferred.midpoint + 600 || boundaryMs > this.clock - 600) return;
      this.settleHandoff();
    }
    if (!this.turn || this.identified || this.manualTurn === this.turn.id || !Number.isFinite(boundaryMs) ||
      boundaryMs < this.sentUntil || boundaryMs < Math.max(this.turn.startMs, this.lastHandoff) + 600 || boundaryMs > this.clock - 600) return;
    if (overlapMs !== undefined && overlapMs >= 50 && overlapMs <= 650 && this.unmixPending(boundaryMs, overlapMs)) return;
    this.split(boundaryMs);
  }
  private unmixPending(midpoint: number, duration: number) {
    // Leave clean reference audio at both ends and a margin for the model's
    // coarse frame boundaries. Never reuse a previously separated region.
    const first = Math.max(this.lastOverlapEnd, this.sentUntil);
    const half = Math.min(325, duration / 2 + 90);
    const startMs = Math.max(midpoint - half, first + 100);
    const endMs = Math.min(midpoint + half, this.clock - 100);
    if (!this.turn || startMs > midpoint - duration / 2 || endMs < midpoint + duration / 2) return false;
    const start = Math.round((startMs - this.sentUntil) * AUDIO_RATE / 1000);
    const end = Math.round((endMs - this.sentUntil) * AUDIO_RATE / 1000);
    const pcm = new Int16Array(this.pendingSamples);
    let pos = 0;
    for (const frame of this.pending) {
      pcm.set(frame.samples, pos);
      pos += frame.samples.length;
    }
    const skip = Math.round((first - this.sentUntil) * AUDIO_RATE / 1000);
    const tracks = unmix(pcm.subarray(skip), start - skip, end - skip);
    if (!tracks) {
      // Run Conv-TasNet only on fresh, untouched audio when the cheaper
      // separator abstains. Keep both 450 ms context windows in this turn.
      const center = Math.round((midpoint - this.sentUntil) * 24);
      if (center - skip < 10800 || pcm.length - center < 10800 || center - start !== end - center) return false;
      const job = this.callbacks.separateSources?.(pcm.slice(center - 10800, center + 10800), center - start);
      if (!job) return false;
      const cut = this.deferred = { midpoint, startMs };
      void job.then(left => {
        if (this.deferred !== cut) return;
        if (!left || left.length !== end - start) return this.settleHandoff();
        this.deferred = undefined;
        const right = new Int16Array(left.length);
        for (let i = 0; i < left.length; i++) right[i] = pcm[start + i] - left[i];
        this.applyTracks(midpoint, startMs, endMs, { left, right });
      }, () => { if (this.deferred === cut) this.settleHandoff(); });
      return true;
    }
    this.applyTracks(midpoint, startMs, endMs, tracks);
    return true;
  }
  settleHandoff() {
    if (!this.deferred) return;
    const { midpoint } = this.deferred;
    this.deferred = undefined;
    this.split(midpoint);
  }
  private applyTracks(midpoint: number, startMs: number, endMs: number, tracks: { left: Int16Array; right: Int16Array }) {
    if (!this.turn) return;
    // Both turns cover the overlap in capture time. Only the second estimate
    // remains in the FIFO; neither turn receives the raw mixture as well.
    this.flush(startMs);
    this.callbacks.append(tracks.left, this.turn);
    this.flush(endMs, false);
    this.pending.unshift({ samples: tracks.right, startMs, endMs });
    this.lastOverlapEnd = endMs;
    this.lastHandoff = midpoint;
    this.openNext(startMs, endMs);
  }
  private split(boundaryMs: number, side?: SpeakerSide) {
    if (!this.turn) return;
    const boundary = Math.max(this.sentUntil, Math.min(boundaryMs, this.clock));
    // The next item may be empty at detection time; it is not committed until it has audio.
    if (boundary - this.turn.startMs < 100) return;
    this.flush(boundary);
    this.openNext(boundary, boundary, side);
  }
  private openNext(boundary: number, oldEnd: number, side?: SpeakerSide) {
    if (!this.turn) return;
    const old = this.turn;
    this.callbacks.commit({ ...old, side: this.identified ? old.side : undefined, endMs: oldEnd });
    this.previous = side;
    if (!this.pending.length) { this.turn = undefined; this.continuation = side; this.silence = 0; return; }
    this.turn = { id: this.nextId++, startMs: boundary, endMs: this.clock, side };
    this.identified = side !== undefined;
    this.sentUntil = boundary;
    this.voiced = this.clock - boundary;
    this.callbacks.open(this.turn);
  }
  private flush(until: number, emit = true) {
    if (!this.turn) return;
    while (this.pending.length && this.pending[0].startMs < until) {
      const frame = this.pending[0];
      const count = Math.min(frame.samples.length, Math.round((until - frame.startMs) * AUDIO_RATE / 1000));
      if (count <= 0) break;
      if (emit) this.callbacks.append(frame.samples.subarray(0, count), this.turn);
      this.sentUntil = frame.startMs + count / AUDIO_RATE * 1000;
      if (count === frame.samples.length) this.pending.shift();
      else { frame.samples = frame.samples.subarray(count); frame.startMs = this.sentUntil; break; }
    }
  }
  finish() {
    this.settleHandoff();
    if (!this.turn) return;
    this.flush(this.clock);
    this.previous = this.turn.side ?? this.previous;
    if (this.voiced >= 100) this.callbacks.commit({ ...this.turn, side: this.identified ? this.turn.side : undefined, endMs: this.clock - this.silence });
    this.turn = undefined;
    this.pending = [];
    this.silence = 0;
  }
  /** After losing speech, wait for an endpoint rather than transcribing its tail as a new turn. */
  get skipping() { return this.skippedSilence < ENDPOINT_MS; }
  get pendingSamples() { return this.pending.reduce((count, frame) => count + frame.samples.length, 0); }
  get quietBeforeLoss() { return this.turn ? this.silence : this.skippedSilence; }
  skipUntilQuiet(quiet = 0) { this.skippedSilence = quiet; }
  skip(samples: Int16Array): AudioTurn | undefined {
    const startMs = this.clock, duration = samples.length / AUDIO_RATE * 1000;
    this.clock += duration;
    if (!isSpeech(samples)) {
      this.skippedSilence += duration;
      // Silence beyond the cap can still prove the preceding buffered speech was complete.
      if (this.turn && (this.silence += duration) >= ENDPOINT_MS) this.finish();
      return;
    }
    const missed = this.turn ?? (!this.skipping ? { id: this.nextId++, startMs, endMs: this.clock } : undefined);
    this.skipUntilQuiet();
    return missed;
  }
  /** Discard unsent frames without recycling a displayed id or rewinding the capture clock. */
  discard() {
    this.deferred = undefined;
    this.turn = undefined;
    this.pending = [];
    this.silence = 0;
    this.skippedSilence = ENDPOINT_MS;
    this.releaseIdentity();
  }
  releaseIdentity() {
    this.settleHandoff();
    this.previous = undefined;
    this.continuation = undefined;
    if (this.turn && this.manualTurn !== this.turn.id) { this.turn.side = undefined; this.identified = false; }
  }
  correct(id: number, side: SpeakerSide) {
    if (this.turn?.id === id) this.settleHandoff();
    if (this.turn?.id === id) {
      this.turn.side = side;
      this.identified = true;
      this.manualTurn = id;
    }
    if (this.turn?.id === id || (!this.turn && id === this.nextId - 1)) this.previous = side;
  }
}

export function overlapDetected(overlapFrames: number, speechFrames: number): boolean {
  return overlapFrames >= Math.max(2, speechFrames * 0.1);
}
