import { load } from "./workload.wasm";
import { RUN_OUTCOMES, RUN_ROLE_KINDS, RUN_ROLE_PURPOSES, RUN_UNMEASURED_REASONS } from "../run-xray-types";
import type {
  RunHelperUsage, RunRolePurpose, RunRoleSegment, RunToolTotal, RunTurn, RunTurnCounts, RunTurnEvent, RunTurnToolCall,
} from "../run-xray-types";
import type { RewriteCause, TokenScope, UsageTotal, WindowCounts } from "../upkeep/sessions";

interface Kernel {
  PAGE: WebAssembly.Global;
  reduce(seeds: number, end: number): number;
  failure(units: number, first: number, last: number, bash: number, command: number): number;
  assign(ends: number, count: number): number;
  efforts(windows: number, count: number, base: number, last: number): number;
}

const CELLS = 128 * 1024;
let views: { core: Kernel; page: Float64Array; buffer: Buffer } | undefined;

function borrow() {
  const core = load<Kernel>();
  if (!core) throw new Error("Workload kernel unavailable");
  if (!views || views.page.buffer !== core.memory.buffer) {
    const page = new Float64Array(core.memory.buffer, Number(core.PAGE.value), CELLS);
    views = { core, page, buffer: Buffer.from(page.buffer, page.byteOffset, page.byteLength) };
  }
  return views;
}

// Use UTF-16 so split pages, non-ASCII whitespace and unpaired surrogates all
// obey the original JS command grammar. No string or parser state is retained.
function failureCode(value: string, bash: boolean, command: boolean) {
  const { core, buffer } = borrow();
  const cap = CELLS * 4;
  let status = 0;
  for (let i = 0; i < value.length; i += cap) {
    const part = value.slice(i, i + cap);
    buffer.write(part, 0, "utf16le");
    try { status = core.failure(part.length, +(i === 0), +(i + cap >= value.length), +bash, +command); }
    finally { buffer.fill(0, 0, part.length * 2); }
  }
  return status;
}

/** Keep only this predicate when the corresponding result may arrive in a later read. */
export function commandCanMiss(command: string) {
  return failureCode(command, true, true) === 2;
}

export function failureOutput(tool: string, text: string) {
  const status = failureCode(text.trimEnd(), tool === "bash", false);
  return status === 4 ? "checkCommand" : status === 3 ? "cancelled" : "failed";
}

export function failureKind(tool: string, command: string | null, text: string) {
  const output = failureOutput(tool, text);
  if (output !== "checkCommand") return output;
  return command && commandCanMiss(command) ? "noMatch" : "failed";
}

class Slot {
  offset = -1;
  readonly values: Float64Array;
  constructor(size: number) { this.values = new Float64Array(size); }
}

// Only numeric projections cross into Rust. Each scan owns its event stream
// and accumulator seeds, including across awaits; Wasm is borrowed solely in
// flush(). Carry exact f64 seeds, never combine rounded partial sums.
class Batch {
  readonly events: number[] = [];
  private readonly slots: Slot[] = [];
  private seeds = 0;

  reserve(worstCase: number) {
    if (this.seeds + this.events.length + worstCase > CELLS) this.flush();
  }

  bind(slot: Slot): number {
    if (slot.offset < 0) {
      slot.offset = this.seeds;
      this.seeds += slot.values.length;
      this.slots.push(slot);
    }
    return slot.offset;
  }

  flush() {
    if (!this.events.length) return;
    const { core, page } = borrow();
    for (const slot of this.slots) page.set(slot.values, slot.offset);
    page.set(this.events, this.seeds);
    if (!core.reduce(this.seeds, this.seeds + this.events.length)) throw new Error("Invalid workload page");
    for (const slot of this.slots) {
      const values = slot.values;
      for (let i = 0; i < values.length; i++) values[i] = page[slot.offset + i];
      slot.offset = -1;
    }
    this.events.length = this.slots.length = this.seeds = 0;
  }
}

class Coverage extends Slot {
  constructor(from: number, to: number) {
    super(16);
    this.values.set([from, to]);
  }
  get covered() { return this.values[4] + (this.values[3] - this.values[2]); }
  summary() {
    const v = this.values;
    const outcome = RUN_OUTCOMES[v[6]];
    return { startedAt: v[0], endedAt: outcome === "running" ? null : v[1], outcome, wallClockMs: v[7],
      unmeasuredMs: v[8], unmeasured: RUN_UNMEASURED_REASONS.filter((_, i) => v[10] & (1 << i)),
      busyMs: v[11], totalTokens: v[12], estimatedCostUsd: v[13], unpricedRequests: v[14], childCount: v[15] };
  }
}

export function sortedCoverage(intervals: ReadonlyArray<readonly [number, number]>, from: number, to: number) {
  const batch = new Batch();
  const window = new Coverage(from, to);
  for (const [start, end] of intervals) {
    batch.reserve(20);
    batch.events.push(2, batch.bind(window), start, end);
  }
  batch.flush();
  return window.covered;
}

type Helper = Pick<RunHelperUsage, "purpose" | "role">;

class Role extends Slot {
  readonly models = new Set<string>();
  readonly helpers = new Map<string, Helper & { model: string; totals: Slot }>();
  toolCalls = 0;
  constructor() {
    super(18);
    this.values[2] = Infinity;
    this.values[3] = -Infinity;
  }

  helper(info: Helper, model: string) {
    const key = JSON.stringify([info.purpose, info.role, model]);
    let helper = this.helpers.get(key);
    if (!helper) this.helpers.set(key, helper = { ...info, model, totals: new Slot(9) });
    return helper.totals;
  }

  segment(meta: Pick<RunRoleSegment, "id" | "kind" | "purpose" | "efforts">): RunRoleSegment {
    const [requestCount, busyMs, startedAt, endedAt, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
      totalTokens, estimatedCostUsd, unpricedRequests, untimedRequests, ttft, ttftRequests, errorCount, abortedCount] = this.values;
    const helpers: RunHelperUsage[] = [];
    for (const { purpose, role, model, totals } of this.helpers.values()) {
      const [requestCount, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens,
        estimatedCostUsd, unpricedRequests, errorCount] = totals.values;
      helpers.push({ purpose, role, model, requestCount, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
        totalTokens, estimatedCostUsd, unpricedRequests, errorCount });
    }
    helpers.sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd || b.totalTokens - a.totalTokens
      || (a.purpose < b.purpose ? -1 : a.purpose > b.purpose ? 1 : a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
    return { ...meta, models: [...this.models], requestCount, busyMs, spanMs: endedAt - startedAt, startedAt, endedAt,
      inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens, estimatedCostUsd, unpricedRequests,
      untimedRequests, ttftMs: ttftRequests ? ttft : null, ttftRequests, helpers, errorCount, abortedCount, toolCalls: this.toolCalls };
  }
}

export interface StatsMessage {
  session_file: string;
  entry_id: string;
  model: string;
  provider: string;
  timestamp: number;
  duration: number | null;
  stop_reason: string;
  total_tokens: number;
  cost_total: number;
  cost_unpriced: number;
  // Detail columns are omitted by list and experiment queries.
  ttft?: number | null;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
}

const outcomes = { failed: 1, noMatch: 2, cancelled: 3, refused: 4, scriptError: 5 };

export class RunBatch extends Batch {
  private readonly session = new Slot(2);

  constructor(lastUser: number, lastTool: number, priorEnd: number) {
    super();
    const last = Math.max(lastUser, lastTool);
    this.session.values.set([last, Math.max(last, priorEnd)]);
  }

  get lastObserved() { return this.session.values[0]; }
  get sessionEnd() { return this.session.values[1]; }

  window(from: number, to: number) {
    return { until: to, clock: new Coverage(from, to), roles: new Map<string, Role>(), tools: new Map<string, Slot>(), segments: [] as Segment[] };
  }

  message(run: RunWindow, row: StatsMessage, parent: boolean, helper: Helper | undefined, detail = true) {
    let role = run.roles.get(row.session_file);
    if (!role) run.roles.set(row.session_file, role = new Role());
    const label = `${row.provider}/${row.model}`;
    if (!helper) role.models.add(label);
    const stop = row.stop_reason;
    this.reserve(17 + 2 + 16 + 18 + 9);
    const helperSlot = !helper ? -1 : detail ? this.bind(role.helper(helper, label)) : -2;
    this.events.push(1, this.bind(this.session), this.bind(run.clock), this.bind(role), helperSlot,
      +parent, row.timestamp, row.duration ?? NaN, row.ttft ?? NaN,
      stop === "stop" ? 1 : stop === "error" || stop === "length" ? 2 : stop === "aborted" ? 3 : 0,
      row.input_tokens ?? 0, row.output_tokens ?? 0, row.cache_read_tokens ?? 0, row.cache_write_tokens ?? 0,
      row.total_tokens, row.cost_total, +(row.provider === "xai-oauth" || row.cost_unpriced === 1));
  }

  tool(run: RunWindow, file: string, at: number, name: string, error: number | null, kind: keyof typeof outcomes | undefined) {
    const role = run.roles.get(file);
    if (role) role.toolCalls++;
    let tool = run.tools.get(name);
    if (!tool) run.tools.set(name, tool = new Slot(6));
    this.reserve(6 + 2 + 6);
    this.events.push(3, this.bind(this.session), at, this.bind(tool), error ?? 0, kind ? outcomes[kind] : 0);
  }

  closeWindows(windows: RunWindow[], hasNext: boolean) {
    for (let i = 0; i < windows.length; i++) {
      this.reserve(4 + 2 + 16);
      this.events.push(11, this.bind(this.session), this.bind(windows[i].clock), +(hasNext || i + 1 < windows.length));
    }
    this.flush();
  }

  attribute(windows: RunWindow[], file: string, id: string, parent: boolean, dispatches: ReadonlyMap<string, Dispatch>, marks: readonly EffortMark[]) {
    const exact = dispatches.get(id);
    const fallback = exact ? undefined : dispatches.get(id.replace(/-\d+$/, ""));
    const purpose = (exact ?? fallback)?.purpose;
    const code = purpose ? RUN_ROLE_PURPOSES.indexOf(purpose) + 1 : 0;
    const assigned = windows.filter(run => run.roles.has(file));
    if (!assigned.length) return;
    const levels = planEfforts(assigned, marks);
    for (let i = 0; i < assigned.length; i++) {
      const run = assigned[i], role = run.roles.get(file)!;
      const efforts = levels[i] ?? [];
      this.reserve(10 + 16 + 18);
      this.events.push(12, this.bind(run.clock), this.bind(role), +parent, +(id === "__advisor"), agentCode(exact),
        agentCode(fallback), +(id !== "main"), +(efforts.length !== 0), code);
      run.segments.push({ id, efforts, role });
    }
  }

  toolTotals(run: RunWindow): RunToolTotal[] {
    const totals: RunToolTotal[] = [];
    for (const [toolName, slot] of run.tools) {
      const [calls, failed, noMatch, cancelled, refused, scriptError] = slot.values;
      totals.push({ toolName, calls, failed, noMatch, cancelled, refused, scriptError });
    }
    return totals.sort((a, b) => b.calls - a.calls || (a.toolName < b.toolName ? -1 : a.toolName > b.toolName ? 1 : 0)).slice(0, 8);
  }
}

type RunWindow = ReturnType<RunBatch["window"]>;
type Dispatch = { agent: string; purpose: RunRolePurpose | null };
type EffortMark = { at: number; level: string };
type Segment = { id: string; efforts: string[]; role: Role };

function agentCode(entry?: Dispatch) {
  return !entry ? 0 : entry.agent === "maker" ? 1 : entry.agent === "checker" ? 2 : 3;
}

export function roleSegments(window: RunWindow, detail: boolean) {
  const roles: RunRoleSegment[] = [];
  const labels = window.segments.map(({ id, efforts, role }) => {
    const meta = { id, efforts, kind: RUN_ROLE_KINDS[role.values[16]], purpose: RUN_ROLE_PURPOSES[role.values[17] - 1] ?? null };
    if (detail) {
      const segment = role.segment(meta);
      roles.push(segment);
      return segment;
    }
    return { ...meta, models: [...role.models] };
  });
  return { labels, roles };
}

export function messageWindows(windows: RunWindow[], messages: readonly StatsMessage[]) {
  const { core, page } = borrow();
  const indices = new Uint32Array(messages.length);
  // SQL already restricted a detail query to its sole half-open window.
  if (windows.length === 1) return indices;
  let offset = 0;
  for (let first = 0; first < windows.length && offset < messages.length; first += CELLS / 2) {
    const count = Math.min(windows.length - first, CELLS / 2);
    for (let i = 0; i < count; i++) page[i] = windows[first + i].clock.values[1];
    while (offset < messages.length) {
      const n = Math.min(messages.length - offset, CELLS - count);
      for (let i = 0; i < n; i++) page[count + i] = messages[offset + i].timestamp;
      const used = core.assign(count, n);
      for (let i = 0; i < used; i++) indices[offset++] = first + page[count + i];
      if (used < n) break;
    }
  }
  if (offset !== messages.length) throw new Error("Message outside selected windows");
  return indices;
}

function planEfforts(windows: RunWindow[], marks: readonly EffortMark[]) {
  const levels: string[][] = [];
  if (!marks.length) return levels;
  const { page, core } = borrow();
  const large = new Map<string[], Set<string>>();
  for (let first = 0; first < windows.length; first += 4096) {
    const count = Math.min(windows.length - first, 4096);
    for (let i = 0; i < count; i++) {
      const { values: v } = windows[first + i].clock;
      page[i * 4] = v[0];
      page[i * 4 + 1] = windows[first + i].until;
      page[i * 4 + 2] = v[9];
      page[i * 4 + 3] = -1;
    }
    for (let base = 0; base < marks.length; base += 16384) {
      const n = Math.min(marks.length - base, 16384);
      for (let j = 0; j < n; j++) page[count * 4 + j] = marks[base + j].at;
      const used = core.efforts(count, n, base, +(base + n === marks.length));
      if (used < 0) throw new Error("Invalid effort windows");
      const at = count * 4 + n;
      for (let j = at; j < at + used; j += 2) {
        const bucket = levels[first + page[j]] ??= [];
        const level = marks[page[j + 1]].level;
        if (bucket.length < 16) {
          if (!bucket.includes(level)) bucket.push(level);
        } else {
          // Corrupt histories can contain unbounded distinct effort names.
          let seen = large.get(bucket);
          if (!seen) large.set(bucket, seen = new Set(bucket));
          if (!seen.has(level)) {
            seen.add(level);
            bucket.push(level);
          }
        }
      }
    }
  }
  return levels;
}

export type RecordedUsage = {
  input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number; cacheWrite?: number }; credentialKind?: string;
  cttl?: { ephemeral1h?: number };
};

class UsageWindow extends Slot {
  readonly models = new Map<string, UsageRow>();
  readonly purposes = new Map<string, UsageRow>();
  constructor() { super(45); }
}
class UsageRow extends Slot {
  readonly providers: string[] = [];
  constructor() { super(17); }
}

const scopes = { main: 0, child: 1, aux: 2 };
const routeLimit = Math.floor((CELLS - 14) / (45 + 17 + 2));
type Route = { offset: number; providers: Set<string> };
const loadActions = { compaction: 0, first: 1, result: 2, large: 3 };
export class UsageBatch extends Batch {
  private readonly windows = new Map<WindowCounts, UsageWindow>();
  private active?: WindowCounts[];
  private readonly models = new Map<string, Route>();
  private readonly purposes = new Map<string, Route>();
  private order = 0;
  constructor(private readonly causes: readonly RewriteCause[]) { super(); }

  // A route is a list of (window, model/purpose) slots shared by all events
  // in the current time interval. Never retain addresses past a page flush.
  private route(targets: WindowCounts[], first: number, aux: boolean, key: string, provider?: string) {
    const count = Math.min(routeLimit, targets.length - first);
    this.reserve(14 + count * (45 + 17 + 2));
    if (this.active !== targets || !this.events.length || targets.length > routeLimit) {
      this.active = targets;
      this.models.clear();
      this.purposes.clear();
    }
    const routes = aux ? this.purposes : this.models;
    const cached = routes.get(key);
    if (cached && (!provider || cached.providers.has(provider))) return cached.offset;
    const offset = this.events.length + 1;
    this.events.push(5, count);
    for (let i = first; i < first + count; i++) {
      const target = targets[i];
      let window = this.windows.get(target);
      if (!window) this.windows.set(target, window = new UsageWindow());
      const rows = aux ? window.purposes : window.models;
      let row = rows.get(key);
      if (!row) rows.set(key, row = new UsageRow());
      if (provider && !row.providers.includes(provider)) row.providers.push(provider);
      this.events.push(this.bind(window), this.bind(row));
    }
    const providers = cached?.providers ?? new Set<string>();
    if (provider) providers.add(provider);
    routes.set(key, { offset, providers });
    return offset;
  }

  load(targets: WindowCounts[], key: string, action: keyof typeof loadActions, chars = 0) {
    for (let first = 0; first < targets.length; first += routeLimit) {
      const offset = this.route(targets, first, false, key);
      this.events.push(6, offset, ++this.order, loadActions[action], chars);
    }
  }

  add(targets: WindowCounts[], scope: TokenScope, key: string, usage: RecordedUsage, provider: string | undefined,
      subscription: boolean, cost: number, rewrite: { cause: RewriteCause; deploy: boolean } | null = null) {
    const { input, output, cacheRead, cacheWrite } = usage;
    const flags = +subscription
      | (provider === "anthropic" && usage.credentialKind === undefined ? 2 : 0)
      | (typeof usage.cost?.total !== "number" ? 4 : 0)
      | (typeof input !== "number" || typeof cacheRead !== "number" || typeof cacheWrite !== "number" ? 8 : 0)
      | (!Number.isFinite(input) || !Number.isFinite(output) || !Number.isFinite(cacheRead) || !Number.isFinite(cacheWrite) ? 16 : 0)
      | (usage.credentialKind === "api-key" ? 32 : 0)
      | (provider === "anthropic" ? 64 : 0)
      | (typeof usage.cost?.cacheWrite !== "number" ? 128 : 0)
      | (rewrite?.deploy ? 256 : 0);
    for (let first = 0; first < targets.length; first += routeLimit) {
      const offset = this.route(targets, first, scope === "aux", key, provider);
      this.events.push(4, offset, ++this.order, scopes[scope], flags, Number(input) || 0, Number(output) || 0,
        Number(cacheRead) || 0, Number(cacheWrite) || 0, cost, Number(usage.cost?.cacheWrite) || 0,
        rewrite ? this.causes.indexOf(rewrite.cause) + 1 : 0);
    }
  }

  finish() {
    this.flush();
    for (const [target, window] of this.windows) {
      const data = window.values;
      for (const scope of ["main", "child", "aux"] as const) {
        const i = scopes[scope] * 6;
        target.tokens[scope] = { requests: data[i], input: data[i + 1], output: data[i + 2], cacheRead: data[i + 3],
          cacheWrite: data[i + 4], missing: !!data[i + 5] };
      }
      target.cost = data[18];
      target.missingCost = !!data[19];
      target.apiKeyCalls = data[20];
      target.apiKeyCost = data[21];
      target.cacheWriteCost = data[22];
      target.requests = data[23];
      if (data[24]) target.anthropic = { calls: data[24], rewrites: data[25], rewriteCost: data[26] };
      target.missingRewriteCost = !!data[27];
      this.causes.forEach((cause, i) => {
        target.rewrites[cause] = { count: data[28 + 2 * i], cost: data[29 + 2 * i] };
      });
      target.deployRewrites = { count: data[42], cost: data[43] };
      target.compactions = data[44];
      const loads = [...window.models].filter(([, row]) => row.values[10]).sort((a, b) => a[1].values[10] - b[1].values[10]);
      if (loads.length) target.load = Object.fromEntries(loads.map(([key, { values: v }]) =>
        [key, { requests: v[9], compactions: v[12], results: v[13], chars: v[14], batches: v[15], largeBatches: v[16] }]));
      for (const group of ["models", "purposes"] as const) {
        const entries: [string, UsageTotal][] = [];
        for (const [key, row] of [...window[group]].sort((a, b) => a[1].values[11] - b[1].values[11])) {
          if (!row.values[11]) continue;
          const [cost, input, write, calls, subscription, unknownAuth, missingCost, missingCache, read] = row.values;
          entries.push([key, { cost, input, write, calls, subscription, unknownAuth, missingCost: !!missingCost,
            missingCache: !!missingCache, providers: row.providers, read }]);
        }
        target[group] = Object.fromEntries(entries);
      }
    }
  }
}

export class MakerBatch extends Batch {
  private readonly summary = new Slot(50);
  private readonly models = new Map<string, Slot>();

  verdict(period: number, verdict: string, reason: "implementation" | "execution" | "unknown", time: number, index: number) {
    this.reserve(57);
    this.events.push(7, this.bind(this.summary), period,
      verdict === "accepted" ? 0 : verdict === "rework" ? 1 : verdict === "held" ? 2 : 3,
      reason === "implementation" ? 0 : reason === "execution" ? 1 : 2, time, index + 1);
  }

  completion(period: number, model: string, partial: boolean, directed: boolean | undefined, index: number) {
    this.reserve(59);
    let row = this.models.get(model);
    if (!period && !row) this.models.set(model, row = new Slot(2));
    this.events.push(8, this.bind(this.summary), row ? this.bind(row) : -1, period, +!!partial, +!!directed, index + 1);
  }

  finish() {
    this.flush();
    const data = this.summary.values;
    const tally = [0, 10].map(i => ({
      accepted: data[i], rework: data[i + 1], held: data[i + 2], other: data[i + 3],
      implementation: data[i + 4], execution: data[i + 5], unknown: data[i + 6],
      judged: data[i + 7], results: data[i + 8], early: data[i + 9],
    }));
    const byModel = Object.fromEntries([...this.models].map(([model, { values }]) =>
      [model, { early: values[0], total: values[1] }]));
    const reworks: number[] = [], exits: number[] = [];
    for (let i = 21; i < 40 && data[i]; i += 2) reworks.push(data[i] - 1);
    for (let i = 40; i < 50 && data[i]; i++) exits.push(data[i] - 1);
    return { tally, byModel, reworks, exits };
  }
}

export class TurnBatch extends Batch {
  private readonly summary = new Slot(6);
  private readonly sources = new Map<string, Slot>();
  private readonly clocks = new Slot(1024);
  private readonly outputs: (RunTurn | RunTurnToolCall)[] = [];

  private clock(output: RunTurn | RunTurnToolCall, start: number | null, end: number | null, status: number, calls: number) {
    if (this.outputs.length === this.clocks.values.length) this.flush();
    this.reserve(7 + 6 + this.clocks.values.length);
    this.events.push(9, this.bind(this.summary), this.bind(this.clocks) + this.outputs.length,
      start ?? NaN, end ?? NaN, status, calls);
    this.outputs.push(output);
  }

  request(turn: RunTurn, start: number | null, end: number | null) {
    this.countSources(turn.before);
    this.clock(turn, start, end, -1, turn.toolCalls.length);
  }

  result(call: RunTurnToolCall, at: number | null) {
    this.clock(call, call.startedAt, at, call.status === "ok" || call.status === "missing" ? 0 : outcomes[call.status], 0);
  }

  private countSources(events: RunTurnEvent[]) {
    for (const event of events) {
      if (event.kind !== "injection" && event.kind !== "developer") continue;
      let row = this.sources.get(event.source);
      if (!row) this.sources.set(event.source, row = new Slot(1));
      this.reserve(10);
      this.events.push(10, this.bind(this.summary), this.bind(row));
    }
  }

  override flush() {
    super.flush();
    for (let i = 0; i < this.outputs.length; i++) {
      const duration = this.clocks.values[i];
      this.outputs[i].durationMs = Number.isNaN(duration) ? null : duration;
    }
    this.outputs.length = 0;
  }

  finish(trailing: RunTurnEvent[]): RunTurnCounts {
    this.countSources(trailing);
    this.flush();
    const [turns, toolCalls, toolFailures, refused, scriptError, injections] = this.summary.values;
    const bySource = Object.fromEntries([...this.sources].map(([source, slot]) => [source, slot.values[0]]));
    return { turns, injections, bySource, toolCalls, toolFailures, refused, scriptError };
  }
}
