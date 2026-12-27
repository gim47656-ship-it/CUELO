import type { SubagentStatus } from "../types";
import type { ObservedRun } from "../answer-status/dispatch";
import type { ReplayBeat } from "../answer-status/flow-graph";
import type { CiSuccessHead } from "../answer-status/work-flow";
import type { CheckLabel, CheckState, CompoundCommand, LoopBack, PublicationEvidence, StageStatus, StageView, StepOutcome, UnknownReason, WorkFlow, WorkStage, WorkStep } from "../answer-status/work-flow";
import { load } from "./evidence.wasm";

type Kernel = {
  reserve(words: number): number;
  judge(length: number, output: number, status: number, detail: boolean): number;
  reduce(words: number, live: boolean, published: boolean): number;
  link(words: number, bytes: number, headsOnly: boolean): number;
  events(count: number): number;
  dispatch(keys: number): boolean;
  replay(count: number, origin: number, branch: boolean, outputs: boolean): number;
};
function kernel() {
  const vm = load<Kernel>();
  if (!vm) throw new Error("CUELO work evidence requires WebAssembly");
  return vm;
}
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
const judgedStages = ["check", "commit", "ci", "deploy"] as const;
const labels: CheckLabel[] = ["test", "typecheck", "lint", "build", "verify", "smoke"];
const states: CheckState[] = ["passed", "unverified", "failed", "unobserved"];
const reasons: UnknownReason[] = ["masked", "syntax", "optional", "compound", "noExit", "noResult", "interrupted"];
export interface CommandJudgement {
  stage: typeof judgedStages[number];
  state: CheckState;
  exitCode: number | null;
  labels: CheckLabel[];
  compound?: CompoundCommand;
  evidence?: string;
  reason?: UnknownReason;
  refused?: true;
}
export interface ShellEvidence {
  verdicts: CommandJudgement[];
  github?: Uint32Array;
  writes: number;
  revision: string | null;
}

// TextEncoder replaces unmatched UTF-16 surrogates. Keep them distinct from
// U+FFFD (especially for exact echo evidence) without introducing shell syntax.
function escapeUnits(s: string) {
  return s.replace(/[\ud800-\udfff\ue000]/gu, ch => "\ue000" + String.fromCharCode(ch.charCodeAt(0) + 0x801));
}
function restoreUnits(s: string) {
  return s.replace(/\ue000([\ue001-\ue801])/g, (_, ch: string) => String.fromCharCode(ch.charCodeAt(0) - 0x801));
}

export function shellEvidence(command: string, output: string, status: number, exitCode: number | null, detail: boolean): ShellEvidence {
  const vm = kernel();
  const exhausted = (): ShellEvidence => ({ verdicts: [], writes: 0, revision: null });
  // Never classify a truncated command or pair a partial set of echo lines.
  const maxCommand = 2 ** 21, maxOutput = 2 ** 22;
  if (command.length > maxCommand) return exhausted();
  if (output.length > maxOutput) output = "";
  const escaped = /[\ud800-\udfff\ue000]/u.test(command) || /[\ud800-\udfff]/u.test(output);
  if (escaped) { command = escapeUnits(command); output = escapeUnits(output); }
  const capacity = Math.min(maxCommand, command.length * 3) + Math.min(maxOutput, output.length * 3);
  const ptr = vm.reserve(Math.ceil(capacity / 4));
  const input = new Uint8Array(vm.memory.buffer, ptr, capacity);
  const { read, written } = encoder.encodeInto(command, input);
  if (read !== command.length || written > maxCommand) return exhausted();
  let bytes = 0;
  if (output) {
    const encoded = encoder.encodeInto(output, input.subarray(written));
    if (encoded.read === output.length && encoded.written <= maxOutput) bytes = encoded.written;
  }
  const address = vm.judge(written, bytes, status, detail);
  if (!address) return exhausted();
  const buffer = vm.memory.buffer;
  const data = new Uint32Array(buffer, address);
  const decode = (at: number, len: number) => {
    const value = decoder.decode(new Uint8Array(buffer, at, len));
    return escaped ? restoreUnits(value) : value;
  };
  const flags = data[0];
  const compound = flags & 16 ? { stages: judgedStages.filter((_, i) => flags & (1 << i)), failed: status === 4 } : undefined;
  const verdicts: CommandJudgement[] = [];
  for (let i = 0; i < 4; i++) {
    if (!(flags & (1 << i))) continue;
    const offset = 3 + i * 3;
    const record = data[offset];
    const entry: CommandJudgement = { stage: judgedStages[i], state: states[(record & 255) - 1], exitCode, labels: [] };
    if (i === 0) for (let bits = data[1]; bits; bits >>= 3) entry.labels.push(labels[(bits & 7) - 1]);
    if (compound) entry.compound = compound;
    if (data[offset + 2]) entry.evidence = decode(ptr + written + data[offset + 1], data[offset + 2]);
    if (record >> 8) entry.reason = reasons[(record >> 8) - 1];
    if (status === 5) entry.refused = true;
    verdicts.push(entry);
  }
  let pos = 15;
  const text = () => {
    const len = data[pos++];
    const value = decode(address + pos * 4, len);
    pos += (len + 3) >>> 2;
    return value;
  };
  const revision = data[pos] ? text() : null;
  if (!revision) pos++;
  const github = data[pos] ? data.slice(pos + 1, pos + 1 + data[pos]) : undefined;
  return { verdicts, github, writes: data[2], revision };
}

const outcomes: Record<StepOutcome, number> = { done: 0, passed: 1, unobserved: 3, unverified: 4, running: 5, failed: 6 };
const statuses: StageStatus[] = ["done", "passed", "stale", "unobserved", "unverified", "running", "failed", "waiting", "skipped", "notNeeded"];
export interface FlowEntry {
  step: WorkStep;
  order: number;
  revision?: string | null;
  watch?: boolean;
  observation?: boolean;
  targets?: string[] | null;
}
function intern(keys: Map<string, number>, key: string) {
  const prior = keys.get(key);
  if (prior !== undefined) return prior;
  const id = keys.size;
  keys.set(key, id);
  return id;
}

export function reduceFlow(entries: readonly FlowEntry[], live: boolean, publication: PublicationEvidence | null,
  names: readonly WorkStage[], identity: (step: Extract<WorkStep, { command: string }>) => string): WorkFlow {
  const vm = kernel();
  const keys = new Map<string, number>(), runs = new Map<string, number>();
  // Build the entire packet before borrowing Wasm memory. User objects and
  // their accessors must never re-enter the kernel while a frame is live.
  const packet = [entries.length];
  for (const { step, order, watch, observation, targets } of entries) {
    let flags = names.indexOf(step.stage) | (outcomes[step.outcome] << 4);
    if (step.stage === "edit" && step.dispatch) flags |= 256;
    if (step.stage === "edit" && step.recordOnly) flags |= 512;
    if (step.stage === "commit" && step.docsOnly) flags |= 1024;
    if (step.stage === "review" && step.unusable) flags |= 2048;
    if (step.refused || step.scriptError || ("compound" in step && step.compound?.failed)) flags |= 4096;
    if (step.stale) flags |= 8192;
    if (watch) flags |= 16384;
    if (observation) flags |= 32768;
    packet.push(flags, step.stage === "check" ? intern(keys, identity(step)) : 0, order, targets?.length ?? 0);
    if (targets) for (const target of targets) packet.push(intern(runs, target));
  }
  const ptr = vm.reserve(packet.length);
  if (!ptr) throw new RangeError("Work evidence exceeds the event limit");
  new Uint32Array(vm.memory.buffer, ptr, packet.length).set(packet);
  const result = vm.reduce(packet.length, live, Boolean(publication));
  if (!result) throw new Error("Invalid work evidence packet");
  const data = new Uint32Array(vm.memory.buffer, result, 12 + entries.length);
  const stages = names.map((stage, i): StageView => ({ stage, status: statuses[data[i]], steps: [], earlier: [] }));
  const attempt = data[7], steps: WorkStep[] = [], loops: LoopBack[] = [];
  for (let i = 0; i < entries.length; i++) {
    const record = data[12 + i];
    let step = entries[i].step;
    if (record & 16) step = { stage: "investigate", toolCallId: step.toolCallId, outcome: "done", attempt: 0 };
    step.attempt = record >>> 5;
    if (record & 8) step.stale = true;
    const origin = names[record & 7];
    if (origin === "check" || origin === "review" || origin === "ci") loops.push({ from: origin, attempt: step.attempt - 1 });
    steps.push(step);
    const stage = stages[names.indexOf(step.stage)];
    (step.stage === "investigate" || step.attempt === attempt ? stage.steps : stage.earlier).push(step);
  }
  return { steps, attempt, loops, stages, current: names[data[8]] ?? null, reached: names[data[9]] ?? null,
    next: data[10] === 7 ? null : { stage: names[data[10]], returning: Boolean(data[11] & 1) },
    publication: data[11] & 2 ? publication : null };
}

export function replayEvidence(names: readonly WorkStage[], stages: readonly StageView[], loop: LoopBack | undefined,
  branch: boolean, outputs: boolean): ReplayBeat[] {
  const packet = stages.map(({ stage, status, earlier }) =>
    names.indexOf(stage) | (statuses.indexOf(status) << 3) | (earlier.length ? 128 : 0));
  const origin = loop ? names.indexOf(loop.from) : 7;
  const vm = kernel();
  const ptr = vm.reserve(packet.length);
  if (!ptr) throw new RangeError("Work graph exceeds the stage limit");
  new Uint32Array(vm.memory.buffer, ptr, packet.length).set(packet);
  const result = vm.replay(packet.length, origin, branch, outputs);
  if (!result) throw new Error("Invalid replay packet");
  const data = new Uint32Array(vm.memory.buffer, result);
  const beats: ReplayBeat[] = [];
  for (let i = 1; i <= data[0]; i++) {
    const beat = data[i];
    beats.push(beat === 7 ? "branch" : beat === 8 ? "return" : beat === 9 ? "outputs" : names[beat]);
  }
  return beats;
}

const runStates: SubagentStatus[] = ["pending", "running", "completed", "failed", "aborted"];
const eventWidth = 7;
export class DispatchEvidence {
  private readonly keys = new Map<string, number>();
  private readonly jobs = new Map<string, number>();
  private readonly packet: number[] = [];

  observe(key: string | undefined, status: unknown, order: number, job: string | null = null,
    duration?: unknown, wait = false, at?: number) {
    if (!key) return;
    let code: number;
    switch (status) {
      case "pending": case "queued": code = 1; break;
      case "running": code = 2; break;
      case "completed": case "success": code = 3; break;
      case "failed": case "error": code = 4; break;
      case "aborted": case "cancelled": case "canceled": code = 5; break;
      default: return;
    }
    this.packet.push(intern(this.keys, key), code, order,
      code >= 3 && job ? intern(this.jobs, job) : -1,
      typeof duration === "number" ? duration : -1, typeof at === "number" ? at : 0,
      !wait ? 0 : typeof at === "number" ? 2 : 1);
  }

  finish() {
    const runs = new Map<string, ObservedRun>();
    const durations = new Map<string, number>();
    const parallelWith = new Map<string, Set<string>>();
    const runStartedAt = new Map<string, number>();
    const ledger = { runs, durations, parallelWith, runStartedAt };
    if (!this.packet.length) return ledger;
    const keys = [...this.keys.keys()];
    const vm = kernel();
    const ptr = vm.events(this.packet.length / eventWidth);
    if (!ptr) throw new RangeError("Dispatch evidence exceeds the event limit");
    let rows = new Float64Array(vm.memory.buffer, ptr, this.packet.length);
    rows.set(this.packet);
    if (!vm.dispatch(keys.length)) throw new Error("Invalid dispatch evidence packet");
    if (rows.buffer !== vm.memory.buffer) rows = new Float64Array(vm.memory.buffer, ptr, this.packet.length);
    let group = 0;
    const active: string[] = [];
    const connect = () => {
      for (const key of active) {
        let peers = parallelWith.get(key);
        if (!peers) parallelWith.set(key, peers = new Set());
        for (const other of active) if (key !== other) peers.add(other);
      }
      active.length = 0;
    };
    for (let i = 0; i < rows.length; i += eventWidth) {
      const key = keys[rows[i]];
      if (rows[i+1]) runs.set(key, { status: runStates[rows[i+1] - 1], order: rows[i+2] });
      if (rows[i+3] >= 0) durations.set(key, rows[i+3]);
      if (rows[i+4]) runStartedAt.set(key, rows[i+5]);
      if (rows[i+6]) {
        if (group !== rows[i+6]) connect();
        group = rows[i+6];
        active.push(key);
      }
    }
    connect();
    return ledger;
  }
}

const jsonRepo = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/actions\/runs\/\d+/i;
const instant = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ) /;
const float = new Float64Array(1);
const words = new Uint32Array(float.buffer);

/** One self-contained packet per turn. The browser supplies its native JSON
 * and date codecs. Rust receives only the fields and candidate lines it asks
 * for and returns indexed edits; it never keeps a reference across calls. */
export class RunEvidence {
  private readonly packet: number[] = [];
  private readonly fields: string[] = [];
  private hasHead = false;
  private units = 0;

  private field(value: unknown) {
    if (typeof value !== "string") return 0;
    // NUL separates fields; double-escape the sentinel before encoding NUL.
    this.units += value.length;
    if (this.units > 6 * 1024 * 1024) return 0;
    const encoded = /[\0\ud800-\udfff\ue000]/u.test(value) ? escapeUnits(value).replaceAll("\0", "\ue000\ue802") : value;
    return this.fields.push(encoded);
  }

  private number(value: number) {
    float[0] = value;
    this.packet.push(words[0], words[1]);
  }

  observe(order: number, github: Uint32Array, record: number, output: string, json: (text: string) => Record<string, unknown>[]) {
    const flags = github[0];
    const packet = this.packet;
    packet.push(1, order, record);
    for (let i = 0; i < github.length; i++) packet.push(github[i]);
    let first: string | undefined;
    let sha: unknown;
    if (flags & 4) {
      this.hasHead = true;
      const text = output.trim();
      const value = text.split("\n", 1)[0].trim();
      if (value.length === 40) first = value;
      if (text.startsWith("{")) {
        try {
          sha = JSON.parse(text.slice(0, text.lastIndexOf("}") + 1)).sha;
        } catch {
          // Unreadable API responses must still supersede older observations.
        }
      }
    }
    packet.push(this.field(first), this.field(sha), flags & 16 ? this.field(output) : 0);
    const rows = (flags & 8) || ((flags & 1) && (record & 1)) ? json(output) : [];
    packet.push(rows.length);
    for (const row of rows) {
      const id = typeof row.databaseId === "number" ? String(row.databaseId) : row.databaseId;
      const repo = typeof row.url === "string" ? jsonRepo.exec(row.url)?.[1] : undefined;
      const name = typeof row.workflowName === "string" ? row.workflowName : "databaseId" in row ? row.name : undefined;
      packet.push(this.field(id), this.field(repo), this.field(row.headSha), this.field(row.status),
        this.field(row.conclusion), this.field(row.headBranch), this.field(name), this.field(row.displayTitle));
    }
    const table = packet.length;
    packet.push(0);
    if ((flags & 2) && (record & 1) && /\d{9}/.test(output)) {
      for (const line of output.split("\n")) {
        const text = line.trim();
        if (text.startsWith("{") || text.startsWith("[") || !/\d{9}/.test(text)) continue;
        packet.push(this.field(text.toLowerCase()));
        packet[table]++;
      }
    }
  }

  log(order: number, output: string) {
    if (!output.includes("Z ")) return;
    for (const line of output.split("\n")) {
      const text = line.trim().replace(/^\d+[:-](?=\d{4}-\d\d-\d\dT)/, "");
      const time = instant.exec(text);
      if (!time) continue;
      this.packet.push(3, order);
      this.number(Date.parse(time[1]));
      this.packet.push(this.field(text));
    }
  }

  private execute(entries?: readonly FlowEntry[]) {
    const vm = kernel();
    const maxWords = 1572864;
    let packet = this.packet;
    let bytes = -1;
    // Bound both the byte arena and the count of records that can expand
    // into Rust run, log and command indexes. Never decode a partial turn.
    if (packet.length <= 524288 && this.units <= maxWords * 4) {
      const payload = this.fields.join("\0");
      const capacity = Math.min(maxWords - packet.length, Math.ceil(payload.length * 3 / 4));
      const ptr = vm.reserve(packet.length + capacity);
      const strings = new Uint8Array(vm.memory.buffer, ptr + 4 * packet.length, 4 * capacity);
      const { read, written } = encoder.encodeInto(payload, strings);
      if (read === payload.length) {
        new Uint32Array(vm.memory.buffer, ptr, packet.length).set(packet);
        bytes = written;
      }
    }
    if (bytes < 0) {
      packet = [];
      if (entries) for (let i = 0; i < entries.length; i++) {
        const step = entries[i].step;
        if (step.stage === "ci") packet.push(5, i, outcomes[step.outcome]);
      }
      const ptr = vm.reserve(packet.length);
      if (!ptr) throw new RangeError("Work evidence exceeds the event limit");
      new Uint32Array(vm.memory.buffer, ptr, packet.length).set(packet);
      bytes = 0;
    }
    const address = vm.link(packet.length, bytes, !entries);
    if (!address) throw new Error("Invalid work evidence observation");
    const buffer = vm.memory.buffer;
    const data = new Uint32Array(buffer, address);
    let pos = 0;
    const next = () => data[pos++];
    const text = () => {
      const at = next(), len = next();
      if (!len) return "";
      const s = decoder.decode(new Uint8Array(buffer, at, len));
      return s.includes("\ue000") ? restoreUnits(s.replaceAll("\ue000\ue802", "\0")) : s;
    };
    return { next, text };
  }

  heads(): CiSuccessHead[] {
    const { next, text } = this.execute();
    const heads: CiSuccessHead[] = [];
    for (let n = next(); n; n--) {
      heads.push({ repo: text().toLowerCase(), sha: text().toLowerCase(), branch: text(), workflow: text().toLowerCase() });
    }
    return heads;
  }

  link(entries: FlowEntry[], prior: readonly CiSuccessHead[], launch: (id: string) => { at: number; wall: number }): PublicationEvidence | null {
    if (this.hasHead) for (const head of prior) {
      if (typeof head.repo === "string" && typeof head.sha === "string" && typeof head.branch === "string") {
        this.packet.push(2, this.field(head.repo), this.field(head.sha), this.field(head.branch));
      }
    }
    for (let index = 0; index < entries.length; index++) {
      const { step, order, revision } = entries[index];
      const outcome = outcomes[step.outcome];
      switch (step.stage) {
        case "edit":
          this.packet.push(4, index, order, 1, outcome | (step.dispatch ? 256 : 0) | (step.recordOnly ? 512 : 0));
          break;
        case "commit":
          this.packet.push(4, index, order, 2, outcome, this.field(step.commit), this.field(step.title));
          break;
        case "ci":
          this.packet.push(4, index, order, 3, outcome | (step.refused ? 256 : 0) | (step.compound ? 512 : 0));
          break;
        case "deploy": {
          const { at, wall } = launch(step.toolCallId);
          this.packet.push(4, index, order, 4, outcome, this.field(revision));
          this.number(at);
          this.number(wall);
          break;
        }
      }
    }
    const { next, text } = this.execute(entries);
    const publication = next();
    const result: PublicationEvidence | null = publication === 1
      ? { kind: "publicHeadUnchanged", repo: text().toLowerCase(), ref: text(), sha: text().toLowerCase(), runId: text() }
      : publication === 2 ? { kind: "nothingToPublish", commit: text().toLowerCase() } : null;
    for (let n = next(); n; n--) {
      const entry = entries[next()];
      const step = entry.step;
      const action = next(), flags = next(), code = next();
      const outcome = statuses[code];
      if (step.stage !== "ci" && step.stage !== "deploy") throw new Error("Invalid shipping step");
      if (outcome === "waiting" || outcome === "skipped" || outcome === "notNeeded" || outcome === "stale") throw new Error("Invalid shipping outcome");
      entry.watch = Boolean(flags & 1);
      entry.observation = Boolean(flags & 4);
      for (let count = next(); count; count--) (entry.targets ??= []).push(text());
      const first = text(), second = text();
      if (action === 1) {
        entry.step = { toolCallId: step.toolCallId, attempt: step.attempt, stage: "investigate", outcome };
        continue;
      }
      if (action === 2) {
        step.otherRun = { kind: "unjudged", conclusion: first };
        if (step.evidence) step.evidence += ` · ${first}`;
      } else if (action === 3 || action === 4) {
        if (step.outcome !== "passed" && step.outcome !== "failed") throw new Error("Invalid watch outcome");
        if (action === 3) {
          step.evidence = undefined;
          step.otherRun = { kind: "publish", outcome: step.outcome };
        } else {
          const sha = second.toLowerCase().slice(0, 7);
          step.evidence = `run ${first} · ${sha}`;
          step.otherRun = { kind: "commit", sha, outcome: step.outcome };
        }
      } else if (action === 5) step.evidence = `run ${first} · completed ${second}`;
      else if (action === 6) step.evidence = `${first} READY ${second.slice(0, 12)}`;
      else if (action === 7) step.evidence = first.length > 120 ? `${first.slice(0, 119)}…` : first;
      step.outcome = outcome;
      if (flags & 2) step.stale = true;
    }
    return result;
  }
}
