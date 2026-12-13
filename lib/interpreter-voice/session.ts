import { languageSide, type SpeakerSide } from "./speakers";
import type { TranslatorLanguage } from "../translator-languages";
import { INTERPRETER_TEXT_MAX_CHARS } from "../translator-context";
export interface VoiceUtterance {
  id: number;
  text: string;
  startMs: number;
  endMs: number;
  side?: SpeakerSide;
  closed: boolean;
  translation: string;
  final: boolean;
  translationError?: boolean;
  recognitionDelayed?: boolean;
}
export interface DirectedTranslation {
  text: string; source: string; target: string; signal: AbortSignal;
  previous: { role: "user"; text: string; side: SpeakerSide }[];
  onDelta(text: string): void;
}
export type FinalTranslator = (request: DirectedTranslation) => Promise<string>;
export class OrderedOutput<T> {
  private next = 0;
  private values = new Map<number, T>();
  ready(sequence: number, value: T): T[] {
    this.values.set(sequence, value);
    const result: T[] = [];
    while (this.values.has(this.next)) { result.push(this.values.get(this.next)!); this.values.delete(this.next++); }
    return result;
  }
}
interface Job {
  item: VoiceUtterance;
  revision: number;
  sequence?: number;
  abort: AbortController;
  timer?: ReturnType<typeof setTimeout>;
}
interface Result { job: Job; text: string }
/** Source is immediate; completed translations and playback release in audio order, not network order. */
export class VoiceInterpreterSession {
  readonly utterances = new Map<number, VoiceUtterance>();
  // Server items bind in capture order, even when their transcripts finish out of order.
  private readonly captureOrder: number[] = [];
  private unbound: number[] = [];
  private serverItems = new Map<string, number>();
  private retiredIds = new Set<string>();
  private requireCommit = false;
  private revisions = new Map<number, number>();
  private manualSides = new Map<number, SpeakerSide>();
  private jobs: Job[] = [];
  private active = new Set<Job>();
  private output = new OrderedOutput<Result | null>();
  private sequence = 0;
  private reservations = new Map<number, number>();
  private stopped = false;
  private idleResolvers: (() => void)[] = [];
  constructor(private options: {
    mine: TranslatorLanguage; theirs: TranslatorLanguage; translate: FinalTranslator;
    translationTimeoutMs?: number;
    onUpdate(item: VoiceUtterance): void; onFinal(item: VoiceUtterance): void;
  }) {}
  open(turn: { id: number; startMs: number; endMs: number; side?: SpeakerSide }) {
    if (this.stopped || this.utterances.has(turn.id)) return;
    this.captureOrder.push(turn.id);
    this.unbound.push(turn.id);
    this.utterances.set(turn.id, { ...turn, text: "", closed: false, translation: "", final: false });
    this.reservations.set(turn.id, this.sequence++);
  }
  direction(id: number, side: SpeakerSide) {
    const item = this.utterances.get(id);
    if (item && !item.closed && !this.manualSides.has(id)) { item.side = side; this.options.onUpdate({ ...item }); }
  }
  commit(turn: { id: number; startMs: number; endMs: number; side?: SpeakerSide }) {
    const item = this.utterances.get(turn.id);
    if (!item) return;
    item.startMs = turn.startMs; item.endMs = turn.endMs;
    if (turn.side !== undefined) item.side = turn.side;
    const corrected = this.manualSides.get(turn.id);
    if (corrected) item.side = corrected;
  }
  private bind(serverId: string, committed = false): VoiceUtterance | undefined {
    if (this.stopped) return;
    let id = this.serverItems.get(serverId);
    if (id === undefined) {
      if (!committed && (this.requireCommit || this.retiredIds.has(serverId))) return;
      id = this.unbound.shift();
      if (id === undefined) return;
      this.serverItems.set(serverId, id);
    }
    return this.utterances.get(id);
  }
  committed(serverId: string) { this.bind(serverId, true); }
  get needsTransportReset() { return this.requireCommit; }
  awaitingBinding(id: number) { return this.unbound.includes(id); }
  expireRecognition(id: number) {
    const item = this.utterances.get(id);
    const sequence = this.reservations.get(id);
    if (!item || this.stopped || item.closed || sequence === undefined) return;
    const index = this.unbound.indexOf(id);
    if (index !== -1) {
      this.unbound.splice(index, 1);
      // Without a commit, an unknown final could belong to either side of the gap.
      this.requireCommit = true;
    }
    this.reservations.delete(id);
    item.recognitionDelayed = true;
    this.options.onUpdate({ ...item });
    this.release(sequence, null);
  }
  transcript(serverId: string, text: string, final: boolean) {
    const item = this.bind(serverId);
    if (!item || this.stopped || item.closed) return;
    if (!final) item.text += text;
    else if (text.trim() || !item.recognitionDelayed) item.text = text;
    // First recognizable source locks this utterance; code switching cannot flip it later.
    item.side ??= languageSide(item.text, this.options.mine, this.options.theirs) ?? (final ? this.previousSide(item.id) : undefined);
    item.closed = final;
    if (final && item.text.trim()) item.recognitionDelayed = false;
    this.options.onUpdate({ ...item });
    if (final) this.schedule(item);
    return item;
  }
  /** A failed recognition closes only its own utterance, keeping whatever partial source arrived. */
  failed(serverId: string) {
    const item = this.bind(serverId);
    return item && !item.closed ? this.transcript(serverId, item.text, true) : item;
  }
  correct(id: number, side: SpeakerSide) {
    const item = this.utterances.get(id);
    if (!item || this.stopped) return;
    this.manualSides.set(id, side);
    item.side = side;
    this.retranslate(item);
  }
  retryTranslation(id: number) {
    const item = this.utterances.get(id);
    if (this.stopped || !item?.final || !item.translationError || !item.text.trim()) return;
    this.retranslate(item);
  }
  private retranslate(item: VoiceUtterance) {
    const id = item.id;
    this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1);
    for (const job of [...this.jobs, ...this.active]) if (job.item.id === id) job.abort.abort();
    if (item.closed) this.reservations.set(id, this.sequence++);
    item.translation = ""; item.final = false; item.translationError = false;
    this.options.onUpdate({ ...item });
    if (item.closed) this.schedule(item);
  }
  releaseDirection(id: number | undefined) {
    if (id === undefined || this.manualSides.has(id)) return;
    const item = this.utterances.get(id);
    if (item && !item.closed) { item.side = languageSide(item.text, this.options.mine, this.options.theirs); this.options.onUpdate({ ...item }); }
  }
  private schedule(item: VoiceUtterance) {
    // Even ambiguous/numeric text must be interpreted; mine is the deterministic initial language rule.
    item.side ??= this.previousSide(item.id) ?? "me";
    // An expired turn has already released its slot. Recovery is display-only.
    const job = { item, revision: this.revisions.get(item.id) ?? 0, sequence: this.reservations.get(item.id), abort: new AbortController() };
    this.reservations.delete(item.id);
    this.jobs.push(job); this.pump();
  }
  private previousSide(id: number) {
    for (let i = this.captureOrder.length - 1; i >= 0; i--) {
      const key = this.captureOrder[i];
      if (key >= id) continue;
      const side = this.utterances.get(key)?.side;
      if (side) return side;
    }
  }
  private previousText(id: number): DirectedTranslation["previous"] {
    const previous: DirectedTranslation["previous"] = [];
    for (let i = this.captureOrder.lastIndexOf(id) - 1; i >= 0 && previous.length < 4; i--) {
      const item = this.utterances.get(this.captureOrder[i]);
      if (!item?.closed || !item.side || !item.text.trim() || item.text.length > INTERPRETER_TEXT_MAX_CHARS) continue;
      previous.push({ role: "user", text: item.text, side: item.side });
    }
    return previous.reverse();
  }
  private valid(job: Job) {
    return !this.stopped && this.utterances.get(job.item.id) === job.item &&
      job.revision === (this.revisions.get(job.item.id) ?? 0);
  }
  private publish({ job, text }: Result) {
    if (!this.valid(job)) return;
    const item = job.item;
    item.translation = text;
    item.translationError = !!item.text.trim() && !text.trim();
    item.final = true;
    this.options.onUpdate({ ...item });
    if (job.sequence !== undefined && this.valid(job)) this.options.onFinal({ ...item });
  }
  private release(sequence: number, result: Result | null) {
    for (const ready of this.output.ready(sequence, result)) if (ready) this.publish(ready);
  }
  private finish(job: Job, text: string) {
    if (!this.active.delete(job)) return;
    clearTimeout(job.timer);
    if (job.sequence === undefined) this.publish({ job, text });
    else this.release(job.sequence, { job, text });
    this.pump();
    if (!this.active.size && !this.jobs.length) for (const resolve of this.idleResolvers.splice(0)) resolve();
  }
  private async translate(job: Job) {
    const { item, abort } = job;
    if (!this.valid(job) || !item.text.trim()) return "";
    const { mine, theirs } = this.options;
    job.timer = setTimeout(() => {
      abort.abort();
      this.finish(job, "");
    }, this.options.translationTimeoutMs ?? 30000);
    return this.options.translate({
      text: item.text, source: item.side === "me" ? mine.code : theirs.code,
      target: item.side === "me" ? theirs.code : mine.code,
      previous: this.previousText(item.id), signal: abort.signal,
      onDelta: (text) => {
        if (!this.active.has(job) || !this.valid(job)) return;
        item.translation = text;
        this.options.onUpdate({ ...item });
      },
    });
  }
  private pump() {
    while (!this.stopped && this.active.size < 2 && this.jobs.length) {
      const job = this.jobs.shift()!;
      this.active.add(job);
      void this.translate(job).then((text) => this.finish(job, text), () => this.finish(job, ""));
    }
  }
  whenIdle() {
    if (!this.active.size && !this.jobs.length) return Promise.resolve();
    const done = Promise.withResolvers<void>();
    this.idleResolvers.push(done.resolve);
    return done.promise;
  }
  completeInput() {
    this.finishInput();
  }
  private finishInput(disconnected = false, preserveFrom?: number) {
    if (this.stopped) return;
    for (const item of this.utterances.values()) {
      if (item.closed) continue;
      if (preserveFrom !== undefined && item.id >= preserveFrom) {
        this.unbound.push(item.id);
        continue;
      }
      if (disconnected && !item.text.trim()) { this.missed(item.id); continue; }
      item.closed = true;
      if (item.text.trim()) item.recognitionDelayed = false;
      this.options.onUpdate({ ...item });
      this.schedule(item);
    }
  }
  private resetBindings() {
    this.retiredIds = new Set(this.serverItems.keys());
    this.serverItems.clear();
    this.unbound.length = 0;
    this.requireCommit = false;
  }
  /** No more server results can arrive for this dropped turn. Release its slot without playback. */
  missed(id: number) {
    const item = this.utterances.get(id);
    if (!item || item.closed || this.stopped || item.text.trim()) return;
    const index = this.unbound.indexOf(id);
    if (index !== -1) this.unbound.splice(index, 1);
    item.closed = item.final = item.recognitionDelayed = true;
    this.options.onUpdate({ ...item });
    const sequence = this.reservations.get(id);
    this.reservations.delete(id);
    if (sequence !== undefined) this.release(sequence, null);
  }
  resetTransport(preserveFrom?: number) {
    this.resetBindings();
    this.finishInput(true, preserveFrom);
  }
  private cancelJobs() {
    for (const job of this.active) {
      clearTimeout(job.timer);
      job.abort.abort();
    }
    this.active.clear();
    this.jobs.length = 0;
    this.output = new OrderedOutput();
    for (const resolve of this.idleResolvers.splice(0)) resolve();
  }
  clear() {
    this.resetBindings();
    this.utterances.clear();
    this.captureOrder.length = 0;
    this.manualSides.clear();
    this.revisions.clear();
    this.reservations.clear();
    this.sequence = 0;
    this.cancelJobs();
  }
  close() {
    this.stopped = true;
    this.cancelJobs();
  }
}
