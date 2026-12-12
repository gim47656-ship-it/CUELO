import { AudioTurns, AUDIO_RATE, SPEAKER_BUFFER_MS, overlapDetected } from "@/lib/interpreter-voice/audio-turns";
import { shouldChunkMonologue } from "@/lib/interpreter-voice/chunks";
import { confidentSide, singleVoiceSide, speakerBoundary, type SpeakerSide, type VoiceMatch } from "@/lib/interpreter-voice/speakers";
import { VoiceInterpreterSession, type VoiceUtterance } from "@/lib/interpreter-voice/session";
import type { TranslatorLanguage } from "@/lib/translator-languages";
import type { InterpreterProfile } from "@/lib/translator-context";
import { readInterpreterTextEvents } from "./read-text-stream";
import { readAloud } from "./read-aloud";

export interface VoiceEngineOptions {
  mine: TranslatorLanguage; theirs: TranslatorLanguage; profile: InterpreterProfile;
  onUpdate(item: VoiceUtterance): void;
  onState(state: "connecting" | "live" | "working" | "idle" | "error", failure?: string): void;
  onReconnecting(active: boolean): void;
  onModels(state: "loading" | "ready" | "failed", percent: number): void;
  onEnrollment(side: SpeakerSide | null, seconds: number, failed?: boolean): void;
  onOverlap(): void;
  playback(): { enabled: boolean; echoGuard: boolean; natural: boolean };
}
function pcmBase64(samples: Int16Array) {
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}
function resample16(samples: Int16Array): Float32Array {
  const output = new Float32Array(Math.floor(samples.length * 2 / 3));
  for (let i = 0; i < output.length; i++) {
    const position = i * 1.5, index = Math.floor(position), fraction = position - index;
    output[i] = ((samples[index] ?? 0) * (1 - fraction) + (samples[index + 1] ?? samples[index] ?? 0) * fraction) / 32768;
  }
  return output;
}
/** Correction re-enrollment reads at most 3 s of the corrected turn; only recent turns stay correctable. */
const CORRECTION_AUDIO_SAMPLES = AUDIO_RATE * 3;
const CORRECTION_TURNS = 20;
const RETRY_DELAYS = [500, 1500, 3000];
const FINAL_TIMEOUT = 15000;
/** Owns one microphone, transcription socket and local workers; no work session is created. */
export class VoiceEngine {
  readonly session: VoiceInterpreterSession;
  private turns: AudioTurns;
  private socket?: WebSocket;
  private worker?: Worker;
  private stream?: MediaStream;
  private context?: AudioContext;
  private node?: AudioWorkletNode;
  private source?: MediaStreamAudioSourceNode;
  private playback = new AbortController();
  private transport?: AbortController;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private attempts = 0;
  private liveSince?: number;
  private hasBeenLive = false;
  private drainFailure?: string;
  private muted = false;
  disposed = false;
  private stopping = false;
  private speakerReady = false;
  private workerBusy = false;
  private nextAnalysis = 1000;
  private analysisRing = new Float32Array(24000);
  private analysisSize = 0;
  private lastAnalysis?: { endMs: number; matches: VoiceMatch[] };
  private identityEpoch = 0;
  private enrollment: SpeakerSide | null = "me";
  private enrollmentAudio: Float32Array[] = [];
  private enrollmentSize = 0;
  private pendingEnrollment?: SpeakerSide;
  private confirmedSides = new Set<SpeakerSide>();
  private enrollmentFailed = false;
  private audio = new Map<number, { chunks: Int16Array[]; size: number }>();
  private playbackQueue = Promise.resolve();
  private pendingFinals = new Map<number, ReturnType<typeof setTimeout>>();
  private finishDrain?: () => void;
  private guardTimer?: number;
  constructor(private options: VoiceEngineOptions) {
    this.session = new VoiceInterpreterSession({ ...options,
      translate: async ({ text, source, previous, signal, onDelta }) => {
        const response = await fetch("/api/live/interpret/text", { method: "POST", headers: { "Content-Type": "application/json" }, signal,
          body: JSON.stringify({ mine: options.mine.code, theirs: options.theirs.code, source, text, mode: "voice", profile: options.profile,
            history: previous }),
        });
        if (!response.ok || !response.body) throw new Error(response.status === 401 ? "auth" : "upstream");
        let partial = "";
        for await (const event of readInterpreterTextEvents(response.body)) {
          if (event.type === "delta") { partial += event.text; onDelta(partial); }
          else if (event.type === "done") return event.text;
          else if (event.type === "error") throw new Error(event.error);
        }
        throw new Error("Incomplete interpretation");
      },
      onFinal: (item) => {
        const text = item.translation;
        if (!text || item.translationError || !options.playback().enabled) return;
        const language = item.side === "me" ? options.theirs : options.mine;
        const { signal } = this.playback;
        this.playbackQueue = this.playbackQueue.then(async () => {
          if (signal.aborted || !options.playback().enabled || !this.context) return;
          let guarded = false;
          try {
            await readAloud(text, language, signal, () => this.context!, () => {
              clearTimeout(this.guardTimer);
              guarded = options.playback().echoGuard;
              this.muted = guarded;
              this.node?.port.postMessage({ muted: guarded });
            }, options.playback().natural);
          } catch { /* Keep the translation readable and allow the next utterance to play. */ }
          finally {
            if (guarded && !signal.aborted) this.guardTimer = window.setTimeout(() => {
              this.muted = false;
              this.node?.port.postMessage({ muted: false });
            }, 250);
          }
        });
      },
    });
    this.turns = new AudioTurns({
      open: (turn) => {
        this.session.open(turn); this.audio.set(turn.id, { chunks: [], size: 0 });
        if (this.audio.size > CORRECTION_TURNS) this.audio.delete(this.audio.keys().next().value!);
      },
      append: (samples, turn) => {
        const kept = this.audio.get(turn.id);
        if (kept && kept.size < CORRECTION_AUDIO_SAMPLES) { const part = samples.slice(0, CORRECTION_AUDIO_SAMPLES - kept.size); kept.chunks.push(part); kept.size += part.length; }
        if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type: "input_audio_buffer.append", audio: pcmBase64(samples) }));
      },
      commit: (turn) => {
        this.session.commit(turn);
        if (this.socket?.readyState !== WebSocket.OPEN || this.session.utterances.get(turn.id)?.closed) return;
        this.pendingFinals.set(turn.id, setTimeout(() => {
          this.retireFinal(turn.id);
          if (!this.stopping) this.session.expireRecognition(turn.id);
        }, FINAL_TIMEOUT));
        this.socket.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
      },
    });
  }
  async start() {
    this.options.onState("connecting");
    this.options.onModels("loading", 0);
    this.options.onEnrollment("me", 0);
    try {
      this.worker = new Worker("/interpreter-voice/worker.mjs", { type: "module" });
      this.worker.onmessage = ({ data }) => this.workerMessage(data);
      this.worker.onerror = () => { this.workerMessage({ type: "speaker-failed" }); this.workerBusy = false; };
      this.worker.postMessage({ type: "init" });
    } catch { this.workerMessage({ type: "speaker-failed" }); }
    try {
      // Called synchronously from the start gesture; model downloads do not gate mic or STT.
      const context = new AudioContext({ sampleRate: AUDIO_RATE });
      this.context = context;
      const resume = context.resume();
      const media = navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } }).catch((error) => {
        throw new Error(error instanceof DOMException && /NotAllowed|Security/.test(error.name) ? "mic-denied" : "mic-unavailable");
      }).then((stream) => {
        this.stream = stream;
        if (this.disposed) stream.getTracks().forEach((track) => track.stop());
        return stream;
      });
      const [stream] = await Promise.all([media, resume]);
      if (this.stopping || this.disposed) return;
      for (const track of stream.getTracks()) {
        track.onended = () => { if (!this.stopping && !this.disposed) void this.stop("mic-unavailable"); };
      }
      await this.connect();
    } catch (error) {
      if (this.disposed || this.stopping) return;
      this.connectionFailed(error);
    }
  }
  private retireFinal(id: number) {
    clearTimeout(this.pendingFinals.get(id));
    this.pendingFinals.delete(id);
    if (!this.pendingFinals.size) this.finishDrain?.();
  }
  private detach() {
    clearTimeout(this.retryTimer);
    this.transport?.abort();
    this.transport = undefined;
    const socket = this.socket;
    this.socket = undefined;
    socket?.close(1000);
    this.source?.disconnect();
    this.source = undefined;
    if (this.node) {
      this.node.port.onmessage = null;
      this.node.disconnect();
      this.node = undefined;
    }
    for (const id of this.pendingFinals.keys()) this.retireFinal(id);
    this.finishDrain?.();
  }
  private resetCapture() {
    this.turns.discard();
    this.identityEpoch++;
    this.lastAnalysis = undefined;
    this.analysisRing.fill(0);
    this.analysisSize = 0;
    this.nextAnalysis = this.turns.now + 1000;
  }
  private connectionFailed(error: unknown) {
    if (this.disposed || this.stopping) return;
    const reason = error instanceof Error ? error.message : "";
    if (reason === "network" && this.stream) {
      this.reconnect(false);
      return;
    }
    void this.stop(["auth", "mic-denied", "mic-unavailable"].includes(reason) ? reason : "upstream");
  }
  private reconnect(clearing: boolean) {
    if (this.liveSince !== undefined && performance.now() - this.liveSince >= 30000) this.attempts = 0;
    this.liveSince = undefined;
    this.detach();
    if (!clearing) {
      this.resetCapture();
      this.session.resetTransport();
    }
    if (this.attempts >= RETRY_DELAYS.length && !clearing) { void this.stop("upstream"); return; }
    this.options.onReconnecting(true);
    this.retryTimer = setTimeout(() => {
      void this.connect().catch((error) => this.connectionFailed(error));
    }, clearing ? 0 : RETRY_DELAYS[this.attempts++]);
  }
  private async connect() {
    const context = this.context!, stream = this.stream!;
    const micEnded = () => stream.getTracks().some((track) => track.readyState === "ended");
    if (micEnded()) throw new Error("mic-unavailable");
    // Mint only after permission; the secret expires in 60 seconds.
    const attempt = this.transport = new AbortController();
    const timeout = setTimeout(() => attempt.abort(), 15000);
    attempt.signal.onabort = () => clearTimeout(timeout);
    let secret: string;
    try {
      const response = await fetch("/api/live/transcribe-secret", { method: "POST", headers: { "Content-Type": "application/json" }, signal: attempt.signal,
        body: JSON.stringify({ mine: this.options.mine.code, theirs: this.options.theirs.code }) });
      if (!response.ok) {
        if ([401, 403].includes(response.status)) throw new Error("auth");
        throw new Error(response.status >= 500 || response.status === 408 ? "network" : "upstream");
      }
      ({ secret } = await response.json());
    } catch (error) {
      if (this.transport !== attempt) return;
      if (attempt.signal.aborted || error instanceof TypeError) throw new Error("network");
      throw error;
    } finally { clearTimeout(timeout); }
    if (this.transport !== attempt) return;
    if (attempt.signal.aborted) throw new Error("network");
    if (!secret) throw new Error("upstream");
    const ready = Promise.withResolvers<void>();
    const socket = new WebSocket("wss://api.openai.com/v1/realtime?intent=transcription", ["realtime", `openai-insecure-api-key.${secret}`]);
    this.socket = socket;
    const handshake = setTimeout(() => ready.reject(new Error("network")), 15000);
    attempt.signal.onabort = () => { clearTimeout(handshake); ready.resolve(); };
    const lost = (reason: string) => {
      if (socket !== this.socket) return;
      if (this.stopping) {
        this.drainFailure = reason === "auth" ? "auth" : "upstream";
        this.finishDrain?.();
        return;
      }
      this.connectionFailed(new Error(reason));
    };
    socket.onmessage = ({ data }) => {
      if (socket !== this.socket) return;
      let event;
      try { event = JSON.parse(String(data)); } catch { lost("upstream"); return; }
      if (typeof event?.type !== "string") { lost("upstream"); return; }
      if (event.type === "session.created" || event.type === "session.updated") ready.resolve();
      else if (event.type === "input_audio_buffer.committed") this.session.committed(event.item_id);
      else if (event.type === "conversation.item.input_audio_transcription.delta") this.session.transcript(event.item_id, event.delta ?? "", false);
      else if (event.type === "conversation.item.input_audio_transcription.completed" || event.type === "conversation.item.input_audio_transcription.failed") {
        // A failed item closes with its partial source; only that utterance ends, not the session.
        const item = event.type.endsWith(".failed") ? this.session.failed(event.item_id) : this.session.transcript(event.item_id, event.transcript ?? "", true);
        if (item) this.retireFinal(item.id);
      } else if (event.type === "error") {
        const code = event.error?.code ?? event.error?.type;
        lost(/auth|api_key|permission/.test(code) ? "auth" : /server_error|session_expired/.test(code) ? "network" : "upstream");
      }
    };
    socket.onerror = () => lost("network");
    socket.onclose = ({ code }) => lost([4001, 4003, 4401, 4403].includes(code) ? "auth" : code === 1008 ? "upstream" : "network");
    try { await ready.promise; } finally { clearTimeout(handshake); }
    if (socket !== this.socket || this.stopping) return;
    await context.audioWorklet.addModule("/interpreter-draft/capture.js").catch((error) => {
      if (socket === this.socket) throw error;
    });
    if (socket !== this.socket || this.stopping) return;
    if (micEnded()) throw new Error("mic-unavailable");
    const node = this.node = new AudioWorkletNode(context, "interpreter-draft-capture", { numberOfOutputs: 0, processorOptions: { chunkSamples: 2400 } });
    node.port.onmessage = ({ data }) => { if (node === this.node) this.capture(new Int16Array(data)); };
    if (this.muted) node.port.postMessage({ muted: true });
    this.source = context.createMediaStreamSource(stream);
    this.source.connect(node);
    this.liveSince = performance.now();
    this.hasBeenLive = true;
    this.options.onReconnecting(false);
    this.options.onState("live");
  }
  private capture(samples: Int16Array) {
    if (this.disposed || this.stopping || this.socket?.readyState !== WebSocket.OPEN) return;
    const floats = resample16(samples);
    let energy = 0; for (const value of floats) energy += value * value;
    if (this.enrollment && !this.pendingEnrollment && energy / floats.length >= 0.000144 && this.enrollmentSize < 48000) {
      this.enrollmentAudio.push(floats); this.enrollmentSize += floats.length;
      this.options.onEnrollment(this.enrollment, this.enrollmentSize / 16000, this.enrollmentFailed);
    }
    this.turns.push(samples, this.speakerReady ? this.enrollment ?? undefined : undefined);
    const current = this.turns.current;
    if (current && shouldChunkMonologue(this.session.utterances.get(current.id)?.text ?? "", this.turns.now - current.startMs)) this.turns.finish();
    this.analysisRing.copyWithin(0, floats.length);
    this.analysisRing.set(floats, this.analysisRing.length - floats.length);
    this.analysisSize = Math.min(this.analysisRing.length, this.analysisSize + floats.length);
    if (this.turns.now >= this.nextAnalysis && this.analysisSize >= 16000 && !this.workerBusy && this.worker) {
      this.nextAnalysis = this.turns.now + 250; this.workerBusy = true;
      const window = this.analysisRing.slice(this.analysisRing.length - this.analysisSize);
      this.worker.postMessage({ type: "analyze", samples: window, endMs: this.turns.now, epoch: this.identityEpoch }, [window.buffer]);
    }
  }
  private workerMessage(data: { type: string; percent?: number; matches?: VoiceMatch[]; endMs?: number; epoch?: number; overlapFrames?: number; speechFrames?: number; side?: SpeakerSide; ok?: boolean }) {
    if (this.disposed || this.stopping) return;
    if (data.type === "progress") this.options.onModels("loading", data.percent ?? 0);
    else if (data.type === "speaker-ready") { this.speakerReady = true; this.turns.holdMs = SPEAKER_BUFFER_MS; this.options.onModels("ready", 100); }
    else if (data.type === "speaker-failed") {
      this.speakerReady = false; this.turns.holdMs = 0; this.options.onModels("failed", 0);
      this.enrollment = null; this.pendingEnrollment = undefined; this.enrollmentAudio = []; this.enrollmentSize = 0;
      this.options.onEnrollment(null, 0);
    }
    else if (data.type === "enrolled" && data.side) {
      if (this.pendingEnrollment === data.side) {
        this.pendingEnrollment = undefined;
        if (!data.ok) {
          this.enrollmentFailed = true;
          this.enrollmentAudio = []; this.enrollmentSize = 0;
          this.options.onEnrollment(this.enrollment, 0, true);
          return;
        }
        this.confirmedSides.add(data.side); this.enrollmentFailed = false;
        this.enrollment = data.side === "me" ? "them" : null;
        this.enrollmentAudio = []; this.enrollmentSize = 0;
        this.options.onEnrollment(this.enrollment, 0);
      }
    }
    else if (data.type === "analysis" || data.type === "analysis-error") {
      this.workerBusy = false;
      if (data.epoch !== undefined && data.epoch !== this.identityEpoch) return;
      if (data.type === "analysis-error") return;
      if (overlapDetected(data.overlapFrames ?? 0, data.speechFrames ?? 0)) this.options.onOverlap();
      const analysis = { endMs: data.endMs ?? this.turns.now, matches: data.matches ?? [] };
      const duration = this.turns.current ? (analysis.endMs - this.turns.current.startMs) / 1000 : 0;
      const side = this.speakerReady ? this.enrollment ?? confidentSide(analysis.matches, duration)
        ?? singleVoiceSide(analysis.matches, duration) : undefined;
      if (side && this.turns.current && analysis.endMs >= this.turns.current.startMs + 500) {
        this.turns.identify(side, speakerBoundary(this.lastAnalysis, analysis, this.turns.current?.side, side));
        if (this.turns.current) this.session.direction(this.turns.current.id, side);
      }
      if (side) this.lastAnalysis = analysis;
    }
  }
  nextEnrollment() {
    if (!this.enrollment || this.pendingEnrollment || !this.speakerReady || this.enrollmentSize < 16000) return;
    this.enrollmentFailed = false;
    const samples = new Float32Array(this.enrollmentSize);
    let offset = 0; for (const chunk of this.enrollmentAudio) { samples.set(chunk, offset); offset += chunk.length; }
    this.pendingEnrollment = this.enrollment;
    this.worker?.postMessage({ type: "enroll", side: this.enrollment, samples }, [samples.buffer]);
    this.turns.finish();
    this.enrollmentAudio = []; this.enrollmentSize = 0;
    this.options.onEnrollment(this.enrollment, 0);
  }
  skipEnrollment() {
    const currentId = this.turns.current?.id;
    this.identityEpoch++; this.lastAnalysis = undefined;
    if (!this.confirmedSides.size) this.worker?.postMessage({ type: "reset" });
    else if (this.pendingEnrollment && !this.confirmedSides.has(this.pendingEnrollment)) this.worker?.postMessage({ type: "remove", side: this.pendingEnrollment });
    this.turns.releaseIdentity(); this.session.releaseDirection(currentId);
    this.turns.finish();
    this.enrollment = null; this.pendingEnrollment = undefined; this.enrollmentAudio = []; this.enrollmentSize = 0;
    this.enrollmentFailed = false;
    this.options.onEnrollment(null, 0);
  }
  private enrollAudio(id: number, side: SpeakerSide) {
    const kept = this.audio.get(id);
    if (!kept || kept.size < AUDIO_RATE) return;
    const joined = new Int16Array(kept.size);
    let offset = 0;
    for (const chunk of kept.chunks) { joined.set(chunk, offset); offset += chunk.length; }
    const samples = resample16(joined);
    this.worker?.postMessage({ type: "enroll", side, samples }, [samples.buffer]);
  }
  correct(id: number, side: SpeakerSide) {
    this.identityEpoch++; this.turns.correct(id, side); this.lastAnalysis = undefined;
    this.session.correct(id, side); this.enrollAudio(id, side);
  }
  retryTranslation(id: number) {
    this.session.retryTranslation(id);
  }
  clear() {
    if (this.disposed) return;
    this.playback.abort();
    this.playback = new AbortController();
    this.playbackQueue = Promise.resolve();
    clearTimeout(this.guardTimer);
    this.muted = false;
    this.resetCapture();
    this.audio.clear();
    this.enrollmentAudio = [];
    this.enrollmentSize = 0;
    if (this.enrollment && !this.stopping) this.options.onEnrollment(this.enrollment, 0, this.enrollmentFailed);
    this.session.clear();
    if (this.stopping) this.detach();
    else if (this.node) this.reconnect(true);
  }
  async stop(failure?: string) {
    if (this.disposed || this.stopping) return;
    this.stopping = true;
    this.options.onReconnecting(false);
    // During reconnect the node is gone, but the session may still own translations and playback.
    if (!this.hasBeenLive) {
      this.dispose();
      this.options.onEnrollment(null, 0);
      this.options.onState(failure ? "error" : "idle", failure);
      return;
    }
    this.stream?.getTracks().forEach((track) => track.stop());
    this.source?.disconnect(); this.node?.disconnect();
    this.turns.finish();
    this.options.onEnrollment(null, 0);
    this.options.onState(failure ? "error" : "working", failure);
    if (this.pendingFinals.size && !failure) {
      const done = Promise.withResolvers<void>();
      this.finishDrain = done.resolve;
      await done.promise;
      this.finishDrain = undefined;
    }
    if (this.disposed) return;
    this.detach();
    this.session.completeInput();
    await this.session.whenIdle();
    if (this.disposed) return;
    this.worker?.terminate();
    void this.playbackQueue.then(() => { if (!this.disposed) void this.context?.close().catch(() => {}); });
    clearTimeout(this.guardTimer);
    this.audio.clear(); this.enrollmentAudio = []; this.analysisRing.fill(0);
    const reason = failure ?? this.drainFailure;
    this.options.onState(reason ? "error" : "idle", reason);
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true; this.playback.abort(); this.session.close();
    this.stream?.getTracks().forEach((track) => track.stop());
    this.detach();
    void this.context?.close().catch(() => {});
    this.worker?.terminate(); clearTimeout(this.guardTimer);
    this.audio.clear(); this.enrollmentAudio = []; this.analysisRing.fill(0);
  }
}
