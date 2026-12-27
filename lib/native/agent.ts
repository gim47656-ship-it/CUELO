import { load } from "./agent.wasm";
import { acquireSession, carryMessage, continuationAllowed, delivery, planRestore, promptLane, reviewDecision } from "./agent.rules";
import { continuationEvent } from "./runs.rules";

interface Runtime {
  memory: WebAssembly.Memory;
  session_open(): number;
  session_free(id: number): void;
  lifecycle(id: number, operation: number, value: number): number;
  activation(id: number, event: number, flag: number): number;
  release_next(id: number, bash: number): number;
  reload_step(last: number, value: number): number;
  review_step(last: number, value: number): number;
  worker_frame(id: number, slot: number, active: number, index: number, updated: number, extra: number): number;
  worker_order(id: number): number;
  goal_command(op: number, facts: number): number;
  goal_event(id: number, event: number, value: number): number;
  goal_clock(id: number, event: number, ticket: number, eligible: number): number;
  overlay(id: number, ticket: number, event: number): number;
  sdk_event(id: number, kind: number): number;
  allow_sample(id: number, freshRun: number, progress: number, cut: number): number;
  question_open(owner: number, inbox: number, timeout: number, now: number): number;
  question_event(owner: number, id: number, event: number): number;
  question_activity(owner: number, id: number, now: number, seq: number): number;
  ending(id: number, outcome: number, agentEnd: number): number;
  vocabulary_ptr(): number;
  vocabulary_len(): number;
  command_open(id: number, code: number, lane: number, preset: number): number;
  command_step(id: number, key: number, flags: number): number;
  command_finish(id: number, key: number, failed: number, running: number): number;
  drain_open(deadline: number): number;
  drain_step(key: number, id: number, step: number, flags: number, now: number): number;
  drain_free(key: number): void;
  queue_source(lane: number, index: number): number;
  queue_restore(steering: number, follow: number, index: number): number;
  replay_open(): number;
  replay_free(key: number): void;
  replay_claim(key: number, index: number): number;
  index_open(): number;
  index_free(id: number): void;
  index_key(id: number, length: number, insert: number): number;
  index_slot(id: number, action: number): number;
  start_step(last: number, flags: number): number;
  request_step(state: number, expires: number, now: number): number;
  request_effect(route: number, last: number, facts: number): number;
  sse_limit(): number;
  stream_open(entries: number, chat: number, pending: number): number;
  stream_free(id: number): void;
  transport(id: number, action: number, remaining: number): number;
  frame(id: number, policy: number, slot: number): number;
  frame_next(id: number): number;
  subscription(id: number, action: number, value: number): number;
  route_event(id: number, kind: number, slot: number): number;
  project(id: number, kind: number, assistant: number): number;
  change(id: number, slot: number, mask: number): void;
  change_next(id: number): number;
}

let instance: Runtime | undefined;
export function agent(): Runtime {
  if (instance) return instance;
  const vm = load<Runtime>();
  if (!vm) throw new Error("CUELO requires the agent WebAssembly runtime");
  return instance = vm;
}

export function policy(result: number | null): number {
  if (result === null) throw new Error("CUELO agent policy unavailable");
  return result;
}

// The SDK can retain a wrapper after destroy: late callbacks may still read its
// final status. Do not recycle a slot until its JS owner is unreachable. Each
// finalizer closes over its own bundle's instance, never a process-wide number.
const sessions = new FinalizationRegistry<number>(id => agent().session_free(id));
const indices = new FinalizationRegistry<number>(id => agent().index_free(id));

export const enum State {
  Prompt = 1, Handoff = 2, DeferredRejection = 4, Dead = 16, Refused = 64, Failed = 128, Stopped = 256,
}
export const enum Dialog { Deliver = 1, Retry, Submit, Interrupt, Close, Blocking }
export const enum Overlay { Open, Render, Visible, Hide, Error, Finish }
export const enum ViewEffect { Render = 1, First = 2, Dispose = 4, Clear = 8, Settle = 16 }
export const enum Activation { Start, Bind, Bound, Failed, SetEmpty, Empty, Attach, Release, Held }
export const enum Bind { Done, Start, Join, Replay, Ready }
export const enum Release { Done, Revoke, Timer, Bash, Unsubscribe, Goal, Children, Questions, Dispose, Unregister, Notify, Worktree }
export const enum Reload { Idle = -2, Unsaved, Begin, List, Access, Check, Park, Start, Restarted, Reset, Refresh, Restore }
export const enum Review { Ask = 3, Reference, Exit, Commit, Approved, Move, Persist, Refine }
export const enum GoalFact { Recorded = 1, Enabled = 2, Paused = 4, Complete = 8, Disabled = 16, Plan = 32, Arg = 64, RestoredTools = 128 }
export const enum GoalOp { Bare, Show, Set, Pause, Resume, Drop, Budget, Reconcile, Restore, Restored }
export const enum GoalAction { None, Show, Create, Replace, Pause, Resume, Drop, Budget, KeepTool, Clear, Forget, Restore, Remember, Install }
export const enum GoalEvent { Turn, Scheduled, Dispose, Abort, User, Create, Replace, Resume, Budget, Exit, Start, Tool, End, Update }
export const enum GoalEffect { Cancel = 1, Save = 2, Notify = 4, Schedule = 8, Steer = 16, Dropped = 32, Completed = 64 }
export const enum Clock { Arm, Fire, Rejected }

export function restorePlan(current: boolean | undefined, mode?: string, path?: unknown) {
  return policy(planRestore(current === undefined ? 0 : current ? 2 : 1, +(mode === "plan"), +(typeof path === "string" && path.length > 0)));
}
export function reviewPlan(approved: boolean, moved: boolean): Review {
  return agent().review_step(Review.Ask, policy(reviewDecision(+approved, +moved)));
}
export function canContinue(enabled: boolean, planning: boolean, active: boolean, busy: boolean) {
  return !!policy(continuationAllowed(+enabled, +planning, +active, +busy));
}
export const enum DialogEffect { Ignore, Start, Join, Resolve, Closed, Terminal }
export const enum Life {
  Read, Close, CancelClose, Shutdown, Destroy, Submit, Submitted, Refuse, Ending,
  StartGoal, FinishGoal, Running, Safe, Continue, Expiry, Timeout, Waiting, Answer, Inbox, OpenDialog, GoalBusy,
}
export const enum EventEffect {
  Hint = 1, Invalidate = 2, Reset = 4, Notify = 8, Compact = 16, Reason = 32, Clear = 64,
  Goal = 256, DeferNotify = 512,
}
export const enum Finish {
  Timer = 1, Invalidate = 2, Error = 4, Continues = 8, Done = 16, Failure = 32, Notify = 64, Models = 128,
}
export const enum Fact {
  Replay = 1, Restricted = 2, HasBash = 4, Bash = 8, Streaming = 16, Compacting = 32,
  Running = 64, Images = 128, Skill = 256, Consumed = 512,
  Account = 1024, Thinking = 2048, Rejected = 4096,
  Idle = 8192, SameLeaf = 16384, CurrentCard = 32768,
  Super = 65536, Astra = 131072, OriginalRequest = 262144, AppliedRequest = 524288,
}
export const enum Drain {
  Abort = 1, Turn = 2, Bash = 4, Children = 8, Jobs = 16, Dialog = 32, Delivering = 64, Manager = 128, Settling = 256,
}
export const enum Stop { Abort = 1, Dialog = 2, Jobs = 4, Wait = 8, Children = 16 }
export const enum Start {
  File = 1, Existing = 2, Cwd = 4, Pin = 8, WrongId = 16, Deleting = 32, Duplicate = 64,
  Restricted = 128, AllOff = 256, Restored = 512, Preset = 1024, RealFile = 2048, Alias = 4096,
}
export const enum Boot { Begin, Open, Create, Worktree, Settings, Sdk, Restore, Activate, Bind, Pin, Start, Reviver, Register, Alias, Extensions, ClearPrompt }
export const enum Acquire { Closing, Live, Join, Create }
export function acquire(deleting: boolean, live: boolean, starting: boolean): Acquire {
  return policy(acquireSession(+deleting, +live, +starting));
}
export function carry(developer: boolean, visible: boolean, companion: boolean) {
  return policy(carryMessage(+developer, +visible, +companion)) === 1;
}

const errors = [
  "", "Input cancelled before dispatch", "Session is closing",
  "Cannot modify the session while a handoff is in progress",
  "Cannot send another prompt while the session is busy",
  "Cannot send a prompt while a Main preset is being applied",
  "Cannot send a prompt while a shell command is running",
  "Command is unavailable in this restricted session",
  "Cannot change the model while another model change is in progress",
  "Cannot hand off while the session is busy", "Cannot run a shell command while the session is busy",
  "Cannot fork while a shell command is running", "Cannot navigate while a shell command is running",
  "", "Work handoff unavailable", "Session changed during handoff", "Refresh the work card before continuing",
];
const effects = [
  "wait", "fence", "validate", "prepare", "images", "hook", "resolve", "build", "buildQueued", "custom",
  "readCard", "acceptMain", "acceptQueued", "end", "prepareMain", "snapshot", "applyModel", "pin", "think", "rollback",
  "syncPlan", "startPrompt", "cardGuard", "focus", "persistent", "resolveUser",
];
let names: string[];
// Pure three-event Rune table, addressed by (start/tool/end, three state bits).
const continuationPolicy: number[] = [];
let codes: Map<string, number>;

export class SessionRuntime {
  private readonly vm = agent();
  private readonly id = this.vm.session_open();
  constructor() {
    sessions.register(this, this.id);
    if (!codes) {
      const data = new Uint8Array(this.vm.memory.buffer, this.vm.vocabulary_ptr(), this.vm.vocabulary_len());
      names = new TextDecoder().decode(data).split("\0");
      codes = new Map(names.map((name, code) => [name, code]));
    }
  }
  life(operation: Life, value = 0) { return this.vm.lifecycle(this.id, operation, value); }
  has(mask: State) { return !!(this.life(Life.Read) & mask); }
  activate(event: Activation, flag = false) { return this.vm.activation(this.id, event, +flag); }
  release(bash: boolean): Release { return this.vm.release_next(this.id, +bash); }
  overlay(id: number, event: Overlay) { return this.vm.overlay(this.id, id, event); }
  worker(slot: number, item: { status: string; index: number; lastUpdate: number }, extra = false) {
    return this.vm.worker_frame(this.id, slot, +(item.status === "running" || item.status === "pending"), item.index, item.lastUpdate, +extra);
  }
  workerOrder(count: number) {
    const ptr = this.vm.worker_order(this.id);
    return new Int32Array(this.vm.memory.buffer, ptr, count);
  }
  goal(event: GoalEvent, value = 0) {
    if (event >= GoalEvent.Start && event <= GoalEvent.End) {
      const turn = this.vm.goal_event(this.id, GoalEvent.Turn, 0);
      const kind = event - GoalEvent.Start;
      value |= continuationPolicy[kind * 8 + turn] ??= policy(continuationEvent(kind, turn & 1, (turn >> 1) & 1, (turn >> 2) & 1));
    }
    return this.vm.goal_event(this.id, event, value);
  }
  clock(event: Clock, ticket = 0, eligible = false) {
    return this.vm.goal_clock(this.id, event, ticket, +eligible);
  }
  question(inbox: boolean, timeout = 0) {
    return this.vm.question_open(this.id, +inbox, timeout, Date.now());
  }
  respond(id: number, event: Dialog): DialogEffect {
    return this.vm.question_event(this.id, id, event);
  }
  deadline(id: number) { return this.vm.question_activity(this.id, id, 0, -2); }
  activity(id: number, report?: { editor: string; seq: number } | { editor: null }) {
    let seq = -1;
    if (report?.editor === null) seq = 0;
    else if (report) {
      seq = report.seq;
      copyKey(this.vm, this.vm.index_key(0, report.editor.length, 1), report.editor);
    }
    return this.vm.question_activity(this.id, id, Date.now(), seq);
  }
  allowSample(freshRun: boolean, progress: boolean, cut: boolean) {
    return !!this.vm.allow_sample(this.id, +freshRun, +progress, +cut);
  }
  event(type: string) {
    let kind = 0;
    switch (type) {
      case "agent_start": kind = 1; break;
      case "agent_end": kind = 2; break;
      case "agent_pause": kind = 3; break;
      case "agent_settled": kind = 4; break;
      case "auto_compaction_start": case "compaction_start": kind = 5; break;
      case "auto_compaction_end": case "compaction_end": kind = 6; break;
      case "tool_execution_start": case "goal_updated": kind = 7; break;
      case "subagent_progress": kind = 8; break;
      case "subagent_lifecycle": case "subagent_event": kind = 9; break;
    }
    return this.vm.sdk_event(this.id, kind);
  }
  ending(outcome: "failed" | "stopped", agentEnd: boolean) {
    return this.vm.ending(this.id, outcome === "failed" ? State.Failed : State.Stopped, +agentEnd);
  }
  open(type: string, internal: boolean, streaming: unknown, preset: boolean) {
    const queued = streaming === undefined ? 0 : streaming ? 1 : 2;
    const lane = type === "prompt" ? policy(promptLane(+internal, queued, +this.has(State.Prompt))) : 0;
    const key = this.vm.command_open(this.id, codes.get(type) ?? 0, lane, +preset);
    return key < 0 ? names[-key] : key;
  }
  step(key: number, type: string, facts: number): string {
    const op = this.vm.command_step(this.id, key, facts);
    if (op < 0) throw new Error(errors[-op] || `Unsupported command: ${type}`);
    return op >= 40 ? effects[op - 40] : names[op];
  }
  finish(key: number, failed: boolean, sdkBusy: boolean) {
    return this.vm.command_finish(this.id, key, +failed, +sdkBusy);
  }
  drain(key: number, step: number, facts: number, now = 0) {
    return this.vm.drain_step(key, this.id, step, facts, now);
  }
}

// Keys are copied into the VM's short-lived scratch area synchronously. The
// buffer can move on allocation (including in a different stream), so use
// the view only while the underlying Wasm memory is still current.
let keyMemory: Uint16Array | undefined;
function copyKey(vm: Runtime, ptr: number, text: string) {
  const memory = vm.memory.buffer;
  if (keyMemory?.buffer !== memory) keyMemory = new Uint16Array(memory);
  const offset = ptr >>> 1;
  for (let i = 0; i < text.length; ++i) keyMemory[offset + i] = text.charCodeAt(i);
}

// Retain insertion order and SDK references in JS. The native registry owns
// key identity, lookup, replacement and eviction, without serializing objects.
export class SessionRegistry<T> implements Map<string, T> {
  readonly [Symbol.toStringTag] = "Map";
  private readonly vm = agent();
  private readonly id = this.vm.index_open();
  private readonly slots = new Map<number, [string, T]>();
  // State polls usually repeat the last lookup. Never memoize a miss, and
  // retain only the native slot (not the wrapper or its lifetime).
  private last?: string;
  private hit = 0;
  constructor() { indices.register(this, this.id); }
  private slot(key: string, operation: number) {
    if (!operation && this.last === key) return this.hit;
    if (operation === 2) this.last = undefined;
    const ptr = this.vm.index_key(this.id, key.length, +(operation === 1));
    if (!ptr) return 0;
    copyKey(this.vm, ptr, key);
    const slot = this.vm.index_slot(this.id, operation);
    if (slot && operation !== 2) { this.last = key; this.hit = slot; }
    return slot;
  }
  get size() { return this.slots.size; }
  has(key: string) { return this.slot(key, 0) !== 0; }
  get(key: string) { return this.slots.get(this.slot(key, 0))?.[1]; }
  set(key: string, value: T) { this.slots.set(this.slot(key, 1), [key, value]); return this; }
  delete(key: string) { return this.slots.delete(this.slot(key, 2)); }
  clear() { this.last = undefined; this.vm.index_slot(this.id, 3); this.slots.clear(); }
  *keys(): Generator<string, undefined> { for (const [key] of this.slots.values()) yield key; }
  *values(): Generator<T, undefined> { for (const [, value] of this.slots.values()) yield value; }
  *entries(): Generator<[string, T], undefined> { for (const [key, value] of this.slots.values()) yield [key, value]; }
  [Symbol.iterator]() { return this.entries(); }
  forEach(fn: (value: T, key: string, map: Map<string, T>) => void, self?: unknown) {
    for (const [key, value] of this.slots.values()) fn.call(self, value, key, this);
  }
}

export const enum Route { State, Command, Events, Entries, New }
export const enum RequestFact { Live = 1, Found = 2, Model = 4, Guard = 8, Ensure = 16 }
export const enum RequestEffect { Done, Resolve, Start, Send, State, Model, Recommend, Create, Passive, Subscribe, Missing = 404 }
export function requestEffect(route: Route, last: RequestEffect, facts: number): RequestEffect {
  return agent().request_effect(route, last, facts);
}

const streams = new FinalizationRegistry<number>(id => agent().stream_free(id));
// The compiled policy has three boolean inputs and no host state. Cache
// these eight results, not a stream's mutable scheduling or queue state.
const deliveryPolicy: number[] = [];
export const enum Wire { Write = 1, End, Stop, Backlog }
export const enum Signal { Closed, Write, Close, Overflow, Notice }
export const enum Sync { Attach, Connect, Saved, Advance, Changed, Question, Detached, Maintenance }
export const enum Projection { Full, Snapshot, HideResult, Skip, OmitOpaque, HideDelta = 8 }
export const enum Forward { Skip, Snapshot, Start, Progress, LoopEnd, Replay, Event }
export class StreamRuntime {
  private readonly vm = agent();
  private id: number;
  constructor(entries = false, chat = false, pending = false, private readonly retained = false) {
    this.id = this.vm.stream_open(+entries, +chat, +pending);
    // The HTTP transport is already held until close by the server's stream
    // registry. Standalone observers and coalescers can be garbage-collected.
    if (!retained) streams.register(this, this.id, this);
  }
  get released() { return this.id < 0; }
  release() {
    if (this.id < 0) return;
    if (!this.retained) streams.unregister(this);
    this.vm.stream_free(this.id);
    this.id = -1;
  }
  signal(action: Wire, size?: number | null): Signal {
    return this.id < 0 ? Signal.Closed : this.vm.transport(this.id, action, size ?? Infinity);
  }
  sync(action: Sync, value?: string) {
    if (this.id < 0) return 0;
    if (value !== undefined) {
      const ptr = this.vm.index_key(0, value.length, 1);
      copyKey(this.vm, ptr, value);
    }
    return this.vm.subscription(this.id, action, +(value !== undefined));
  }
  change(slot: number, mask: number) {
    if (this.id >= 0) this.vm.change(this.id, slot, mask);
  }
  nextChange() {
    return this.id < 0 ? 0 : this.vm.change_next(this.id);
  }
  frame(timer: boolean, behind: boolean, slot: number) {
    if (this.id < 0) return 0;
    const cumulative = +(slot > 0);
    const index = (+timer << 2) | (+behind << 1) | cumulative;
    const action = deliveryPolicy[index] ??= policy(delivery(+timer, +behind, cumulative));
    return this.vm.frame(this.id, action, slot);
  }
  next() { return this.id < 0 ? 0 : this.vm.frame_next(this.id); }
  forward(type: string, method: unknown, background: unknown, slot: number): Forward {
    if (this.id < 0) return Forward.Skip;
    let kind = 0;
    switch (type) {
      case "session_snapshot": kind = 1; break;
      case "agent_start": kind = 2; break;
      case "turn_start": case "turn_end": kind = 3; break;
      case "tool_execution_update": kind = 4; break;
      case "agent_end": case "agent_pause": kind = 5; break;
      case "extension_ui_request":
        if (method !== "custom") kind = method === "form" && background === true ? 7 : 6;
        break;
    }
    return this.vm.route_event(this.id, kind, slot);
  }
  project(type: string, assistant: boolean): Projection {
    if (this.id < 0) return Projection.Skip;
    const kind = type === "session_snapshot" ? 1 : type === "tool_execution_end" ? 2
      : type === "message_start" ? 3 : type === "message_update" ? 4 : type === "message_end" ? 5 : 0;
    return this.vm.project(this.id, kind, +assistant);
  }
}
