import { load } from "./workbench.wasm";
import { after_grace, navigator_surface, prompt_failure, submit_key } from "./workbench.rules";

// Keep snapshots on their owning pane, never in a process-global mutable VM.
// Exports are synchronous and all text, DOM and SDK objects stay on the host.
type Workbench = {
  studio_panel(snapshot: number, event: number, target: number, pages: number, files: number, active: boolean, current: boolean): number;
  line_buffer(length: number): number;
  prose(length: number): number;
  delivery(phase: number, ready: boolean, interrupt: boolean, command: boolean): number;
  remove_queued(index: number, empty: boolean, image: number): number;
  draft_target(selected: boolean, newChat: boolean, cwd: boolean, promoted: boolean): number;
  draft_change(same: boolean, oldNew: boolean, next: boolean, nextNew: boolean): number;
  recovery(text: boolean, images: boolean, documents: boolean, keyed: boolean, current: boolean, special: boolean, editing: boolean, attached: boolean): number;
  dialog(active: boolean, same: boolean, replayed: boolean): number;
  close_dialog(active: boolean, pending: boolean, deferred: boolean, response: boolean): number;
  respond(active: boolean, sameResponse: boolean, sending: boolean, session: boolean): number;
  resize_pointer(down: boolean, mouse: boolean, button: number, buttons: number, active: boolean, same: boolean): number;
  resize_key(key: number, right: boolean, shift: boolean): number;
  slash_centres(count: number): number;
  slash_target(current: number, count: number, forward: boolean, vertical: boolean): number;
  snapshot(session: boolean, hasEntry: boolean, replayed: boolean, canonical: number, ids: number, current: number, tracked: number): number;
  unmatched(canonical: number, prior: number, ordinal: number): number;
  place(snapshot: number, tool: number, active: boolean, restoreFocus: boolean): number;
  split(compact: boolean, phone: boolean, chat: boolean, replaced: boolean, width: number, beside: boolean): number;
  drag(mode: number, event: number, session: boolean, inside: boolean): number;
  navigate(snapshot: number, event: number, restoring: boolean, selected: boolean, same: boolean, project: boolean, pending: boolean, beside: boolean, split: boolean): number;
  current(snapshot: number, ticket: number, restore: boolean): number;
  promote(beside: boolean, duplicate: boolean, stale: boolean, selected: boolean): number;
  dismiss(login: boolean, settings: boolean, menu: boolean, panel: boolean, drawer: boolean, transient: boolean, expanded: boolean, pinned: boolean, inside: boolean, chat: boolean): number;
  activate(chat: boolean, focus: boolean, compact: boolean): number;
  toggle_sidebar(compact: boolean, drawer: boolean): number;
  inspector(event: number, pinned: boolean, open: boolean, panel: boolean, stack: boolean): number;
  inspector_mode(pinned: boolean, open: boolean, panel: boolean, stack: boolean, phone: boolean): number;
  intent(middle: boolean, reserved: boolean, active: boolean, keyboard: boolean, scrollKey: boolean, editing: boolean): number;
  release_middle(middle: boolean, released: boolean, moved: boolean, inside: boolean): number;
  auto_scroll(count: number, mounted: boolean, leaving: boolean, following: boolean, running: boolean, bash: boolean, age: number): number;
  find_step(count: number, current: number, backwards: boolean): number;
  find_hit(item: number, occurrence: number, start: number, end: number, previous: number, lastOccurrence: number, sameQuery: boolean, wasRendered: boolean): number;
  find_shortcut(prevented: boolean, composing: boolean, alt: boolean, shift: boolean, visible: boolean, captured: boolean, editable: boolean, internal: boolean): number;
  jump(replayed: boolean, sameSession: boolean, loading: boolean, count: number, index: number): number;
  layout(view: number, layer: number, expanded: boolean, event: number, value: number): number;
  deck(visible: boolean, pinned: boolean, expanded: boolean): number;
  run(state: number, event: number, streaming: boolean, pending: boolean): number;
  epoch(state: number): number;
  running(state: number): number;
  receive(entries: boolean, kind: number, streaming: boolean, connected: boolean, snapshots: boolean, missed: boolean, state: number): number;
  composer(key: number, shift: boolean, composing: boolean, elapsed: number, history: boolean, historyItem: boolean, saved: boolean,
    slash: boolean, slashItem: boolean, at: boolean, atItem: boolean, hasHistory: boolean, blank: boolean,
    streaming: boolean, abort: boolean, superMode: boolean, submit: number): number;
  menu_index(index: number, length: number, down: boolean): number;
  submission(text: boolean, images: boolean, documents: boolean, extracting: boolean, slash: boolean, streaming: boolean, mode: number): number;
};
export function workbench() {
  const vm = load<Workbench>();
  if (!vm) throw new Error("CUELO workbench requires WebAssembly");
  return vm;
}
function policy(value: number | null) {
  if (value === null) throw new Error("Could not execute CUELO workbench policy");
  return value;
}
export function navigatorSurface(painted: boolean, compact: boolean, requested: boolean) {
  return policy(navigator_surface(+painted, +compact, +requested));
}

const events = {
  submit: 0, refused: 1, adopt: 2, connected: 3, agent_start: 4, agent_end: 5,
  agent_settled: 6, prompt_done: 7, reconciled: 8, update: 9, message_end: 10, command: 11,
} as const;
const effects = ["", "cancelGrace", "resetAnswer", "showRunning", "restoreTools", "start", "clearEcho", "settle",
  "reload", "notify", "scheduleClose", "clearCompaction", "forgetSuccess", "endSegment", "update", "append"] as const;
export type RunEffect = typeof effects[number];
export type RunEvent = keyof typeof events;
export class SessionRun {
  private snapshot = 0;
  get running() { return Boolean(workbench().running(this.snapshot)); }
  get id() { return workbench().epoch(this.snapshot); }
  step(event: RunEvent, streaming = false, pending = false): readonly RunEffect[] {
    const result = workbench().run(this.snapshot, events[event], streaming, pending);
    this.snapshot = Math.floor(result / 1048576);
    const queue = result & 0xfffff;
    if (queue === 0) return [];
    const output: RunEffect[] = [];
    for (let i = 16; i >= 0; i -= 4) {
      const token = (queue >>> i) & 15;
      if (token) output.push(effects[token]);
    }
    return output;
  }
  receive(entries: boolean, event: { type: string; streaming?: unknown }, connected: boolean, snapshots: boolean, missed: boolean) {
    const kind = event.type === "session_snapshot" ? 1 : event.type === "agent_start" ? 2
      : event.type === "connected" ? 3 : event.type === "update_maintenance" ? 4 : 0;
    return (["skip", "dispatch", "adopt", "reload", "refreshEntries", "maintenance"] as const)[
      workbench().receive(entries, kind, Boolean(event.streaming), connected, snapshots, missed, this.snapshot)];
  }
  failure(runId: number, dispatched: boolean, rejected: boolean, draining: boolean, target: boolean) {
    return (["stale", "poll", "return"] as const)[policy(prompt_failure(+(runId === this.id), +dispatched, +rejected, +draining, +target))];
  }
}

export function graceAction(running: boolean | undefined, state: {
  isStreaming?: boolean; isPromptRunning?: boolean; isHandoffRunning?: boolean; isCompacting?: boolean; subagents?: readonly unknown[];
} | undefined) {
  return (["inspectDialogs", "adopt", "compacting", "agents"] as const)[policy(after_grace(+!!running, +!!state?.isStreaming,
    +!!state?.isPromptRunning, +!!state?.isHandoffRunning, +!!state?.isCompacting, +!!state?.subagents?.length))];
}

const keys = ["Enter", "Tab", "Escape", "ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft"];
const keyEffects = ["pass", "suppress", "historyDown", "historyUp", "closeHistory", "acceptHistory", "savedPrompt",
  "slashDown", "slashUp", "slashRight", "slashLeft", "closeSlash", "acceptSlash", "atDown", "atUp", "closeAt", "acceptAt",
  "openHistory", "abort", "cancelSuper", "send", "steer", "followup"] as const;
export function composerKey(key: string, state: {
  shift: boolean; composing: boolean; elapsed: number; history: boolean; historyItem: boolean; saved: boolean;
  slash: boolean; slashItem: boolean; at: boolean; atItem: boolean; hasHistory: boolean; blank: boolean;
  phone: boolean; streaming: boolean; abort: boolean; superMode: boolean; modified: boolean; steer: boolean; follow: boolean;
}, offerSavedPrompt: () => boolean) {
  const submit = key === "Enter" ? policy(submit_key(+state.phone, +state.streaming, +state.modified, +state.steer, +state.follow)) : 0;
  const handle = (saved: boolean) => keyEffects[workbench().composer(keys.indexOf(key) + 1, state.shift, state.composing, state.elapsed,
    state.history, state.historyItem, saved, state.slash, state.slashItem, state.at, state.atItem, state.hasHistory, state.blank,
    state.streaming, state.abort, state.superMode, submit)];
  const effect = handle(state.saved);
  return effect !== "savedPrompt" ? effect : offerSavedPrompt() ? "pass" : handle(false);
}

const workspaceEffects = ["", "login", "settings", "menu", "panel", "closeDrawer", "closeLayer", "collapse", "chat",
  "focus", "select", "clearPanel", "hideStack", "togglePinned", "openDrawer"] as const;
const inspectorEffects = ["", "focusChat", "pin", "unpin", "stack", "unstack", "chat", "clearPanel", "select"] as const;

function unpack<T extends string>(codes: readonly T[], queue: number): T[] {
  const actions: T[] = [];
  for (; queue; queue >>>= 4) actions.push(codes[queue & 15]);
  return actions;
}
export function workspaceActions(queue: number) { return unpack(workspaceEffects, queue); }
export function inspectorActions(event: "toggle" | "turn" | "show" | "close" | "select", pinned: boolean, open: boolean, panel: boolean, stack: boolean) {
  const events = { toggle: 0, turn: 1, show: 2, close: 3, select: 4 };
  return unpack(inspectorEffects, workbench().inspector(events[event], pinned, open, panel, stack));
}

interface Location { id: string; projectRoot?: string | null; cwd: string }
export class Navigation {
  private snapshot = 0;
  private dispatch(event: number, restoring = false, selected = false, same = false, project = false, pending = false, beside = false, split = false) {
    const result = workbench().navigate(this.snapshot, event, restoring, selected, same, project, pending, beside, split);
    this.snapshot = Math.floor(result / 8);
    return (["ignore", "promote", "cancel", "commit", "preload", "leave", "invalidate"] as const)[result & 7];
  }
  select(session: Location, restoring: boolean, selected: Location | null, pending?: string, beside?: string, split = false) {
    return this.dispatch(0, restoring, !!selected, selected?.id === session.id,
      (selected?.projectRoot ?? selected?.cwd) === (session.projectRoot ?? session.cwd),
      pending === session.id, beside === session.id, split);
  }
  project(restoring: boolean, same: boolean) { return this.dispatch(1, restoring, false, false, same); }
  cancel() { this.dispatch(2); }
  invalidateRestore() { this.dispatch(3); }
  get ticket() { return this.snapshot; }
  accepts(ticket: number, restore = false) { return Boolean(workbench().current(this.snapshot, ticket, restore)); }
}

const deliveryEffects = ["", "submitSteer", "submitFollow", "steer", "follow_up", "promptSteer", "promptFollow",
  "ack", "fail", "explain", "notReady", "restore", "withdraw", "clearQueue", "restoreQueue"] as const;
const deliveryPhases = { begin: 0, accepted: 1, failed: 2, recalled: 3 };
export function deliveryPlan(phase: keyof typeof deliveryPhases, ready = true, behavior?: "steer" | "followUp", command = false) {
  return unpack(deliveryEffects, workbench().delivery(deliveryPhases[phase], ready, behavior === "steer", command));
}
