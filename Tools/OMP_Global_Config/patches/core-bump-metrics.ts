import { createReadStream } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";

import type { CrossReviewReviewer, CrossReviewUsage } from "../agent/extensions/lib/routing-ledger";

const REVIEW_SCOPE = "Reviewer usage counts final responses per batch, not provider-internal retries.";
const HELP = `Usage:
  bun core-bump-metrics.ts measure --session main.jsonl --from ISO --to ISO
    [--agents A,B] [--clip-agents] [--phase name=ISO..ISO ...] [--ledger path] [--json new-report.json]
  bun core-bump-metrics.ts compare control.json experiment.json

Main is clipped to the inclusive window. Agents use their whole files unless clipped;
when no agents are named, select sibling transcripts with activity in the window.
Phases are start-inclusive and end-exclusive (the window end is inclusive).
Review rounds use the completion timestamp and match Main or an included agent's session ID.
${REVIEW_SCOPE}`;
const MINUTE_MS = 60_000;
const COUNTERS = ["input", "output", "cacheRead", "cacheWrite", "cost"] as const;
type Usage = Record<(typeof COUNTERS)[number], number>;
type SessionEntry = {
  type?: string;
  id?: string;
  timestamp?: string;
  message?: { role?: string; usage?: Partial<Omit<Usage, "cost">> & { cost?: { total?: number } } };
};
type LedgerEntry = { type?: string; sessionId?: string; ts?: string; reviewers?: CrossReviewReviewer[] };
type Window = { from: number; to: number };
type Phase = Window & { name: string };

const zero = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const total = ({ input, output, cacheRead, cacheWrite }: Usage) => input + output + cacheRead + cacheWrite;
const contains = ({ from, to }: Window, time: number) => time >= from && time <= to;
const iso = (time: number) => Number.isFinite(time) ? new Date(time).toISOString() : null;

class Stats {
  usage = zero();
  messages = 0;
  first = Infinity;
  last = -Infinity;

  add(usage: Partial<Usage>, time: number, messages = 0) {
    for (const key of COUNTERS) this.usage[key] += usage[key] ?? 0;
    this.messages += messages;
    this.first = Math.min(this.first, time);
    this.last = Math.max(this.last, time);
  }

  merge(other: Stats) {
    if (other.first === Infinity) return;
    this.add(other.usage, other.first, other.messages);
    this.last = Math.max(this.last, other.last);
  }

  row(wallMinutes = this.first === Infinity ? 0 : (this.last - this.first) / MINUTE_MS) {
    return { ...this.usage, total: total(this.usage), messages: this.messages, first: iso(this.first), last: iso(this.last), wallMinutes };
  }
}

class Reviews {
  stats = new Stats();
  roundsWithUsage = 0;
  roundsWithoutUsage = 0;
  roundsWithPartialUsage = 0;
  elapsedMs = 0;

  add(reviewers: CrossReviewReviewer[], time: number) {
    let known = 0;
    let elapsed = 0;
    for (const reviewer of reviewers) {
      const usage: CrossReviewUsage | undefined = reviewer?.usage;
      if (usage && COUNTERS.every((key) => finite(usage[key]))) {
        this.stats.add(usage, time);
        known++;
      }
      if (finite(reviewer?.elapsedMs)) elapsed = Math.max(elapsed, reviewer.elapsedMs);
    }
    if (known === 0) this.roundsWithoutUsage++;
    else if (known === reviewers.length) this.roundsWithUsage++;
    else this.roundsWithPartialUsage++;
    this.elapsedMs += elapsed;
    this.stats.add({}, time);
  }

  row(ledgerAvailable: boolean, malformedLedgerLines: number) {
    return {
      ...this.stats.row(this.elapsedMs / MINUTE_MS),
      ledgerAvailable, roundsWithUsage: this.roundsWithUsage, roundsWithoutUsage: this.roundsWithoutUsage,
      roundsWithPartialUsage: this.roundsWithPartialUsage, malformedLedgerLines,
      unknown: !ledgerAvailable || malformedLedgerLines > 0 || this.roundsWithoutUsage > 0 || this.roundsWithPartialUsage > 0,
    };
  }
}

async function* jsonl<T>(path: string, onMalformed?: () => void): AsyncGenerator<T> {
  const stream = createReadStream(path);
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let number = 0;
  try {
    for await (const line of lines) {
      number++;
      if (!line.trim()) continue;
      let entry: T;
      try { entry = JSON.parse(line) as T; }
      catch (cause) {
        if (!onMalformed) throw new Error(`Invalid JSON in ${path}:${number}`, { cause });
        onMalformed();
        continue;
      }
      yield entry;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
}

function timestamp(value: string | undefined, label: string): number {
  const parsed = value === undefined ? NaN : Date.parse(value);
  if (!value || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(value) || !Number.isFinite(parsed)) {
    throw new Error(`${label} requires an ISO timestamp with a time zone`);
  }
  return parsed;
}

function parsePhases(specs: string[], window: Window): Phase[] {
  const phases = specs.map((spec) => {
    const match = /^([^=]+)=(.+)\.\.(.+)$/.exec(spec);
    if (!match?.[1]?.trim()) throw new Error(`Expected --phase name=ISO..ISO, got ${spec}`);
    return { name: match[1].trim(), from: timestamp(match[2], "Phase start"), to: timestamp(match[3], "Phase end") };
  }).sort((a, b) => a.from - b.from);
  const names = new Set<string>();
  for (const [i, phase] of phases.entries()) {
    if (names.has(phase.name)) throw new Error(`Duplicate phase: ${phase.name}`);
    if (phase.from >= phase.to || phase.from < window.from || phase.to > window.to) throw new Error(`Phase must be a nonempty interval inside the measurement window: ${phase.name}`);
    if (i > 0 && phase.from < phases[i - 1]!.to) throw new Error(`Overlapping phase: ${phase.name}`);
    names.add(phase.name);
  }
  return phases;
}

function phaseAt(phases: Phase[], window: Window, time: number): number {
  return phases.findIndex(({ from, to }) => time >= from && (time < to || (time === to && to === window.to)));
}

async function transcript(path: string, window: Window, phases: Phase[], clip: boolean) {
  const stats = new Stats();
  const phaseStats = phases.map(() => new Stats());
  let active = false;
  let id: string | undefined;
  for await (const entry of jsonl<SessionEntry>(path)) {
    if (entry?.type === "session" && typeof entry.id === "string") id ??= entry.id;
    const time = Date.parse(entry?.timestamp ?? "");
    if (!Number.isFinite(time)) continue;
    const inWindow = contains(window, time);
    active ||= inWindow;
    if (entry.message?.role !== "assistant" || (!inWindow && clip)) continue;
    const raw = entry.message.usage;
    const usage = { input: raw?.input, output: raw?.output, cacheRead: raw?.cacheRead, cacheWrite: raw?.cacheWrite, cost: raw?.cost?.total };
    stats.add(usage, time, 1);
    if (inWindow) phaseStats[phaseAt(phases, window, time)]?.add(usage, time, 1);
  }
  return { id, active, stats, phaseStats };
}

async function agentFiles(dir: string, selected?: string[]) {
  const names = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const files = new Set(names.filter((name) => name.isFile() && name.name.endsWith(".jsonl")).map((name) => name.name.slice(0, -6)));
  if (selected) {
    for (const name of selected) if (!files.has(name)) throw new Error(`Agent transcript not found: ${name}`);
    return selected;
  }
  return [...files].sort();
}

function printRow(label: string, row: ReturnType<Stats["row"]>, unknown = false) {
  const n = (value: number) => value.toLocaleString("en-US");
  const figures = unknown ? Array<string>(6).fill("unknown") : [n(row.input), n(row.output), n(row.cacheRead), n(row.cacheWrite), n(row.total), row.cost.toFixed(2)];
  console.log([label, ...figures, row.messages, row.first ?? "—", row.last ?? "—", row.wallMinutes.toFixed(2)].join("\t"));
}

async function measure(args: string[]) {
  const { values } = parseArgs({ args, options: {
    session: { type: "string" }, from: { type: "string" }, to: { type: "string" }, agents: { type: "string" },
    "clip-agents": { type: "boolean" }, phase: { type: "string", multiple: true }, ledger: { type: "string" }, json: { type: "string" },
  } });
  const session = values.session;
  if (!session?.endsWith(".jsonl")) throw new Error("--session requires the Main .jsonl path");
  const window = { from: timestamp(values.from, "--from"), to: timestamp(values.to, "--to") };
  if (window.from >= window.to) throw new Error("--to must be after --from");
  const phases = parsePhases(values.phase ?? [], window);
  const selected = values.agents === undefined ? undefined : [...new Set(values.agents.split(",").map((name) => name.trim()))];
  if (selected?.includes("")) throw new Error("--agents requires comma-separated transcript names");

  const main = await transcript(session, window, phases, true);
  if (!main.id) throw new Error("Main transcript has no session ID");
  const ids = new Set([main.id]);
  const dir = session.slice(0, -6);
  const agents = [];
  const assistants = main.stats;
  const phaseAssistants = main.phaseStats;
  const mainRow = assistants.row();
  for (const name of await agentFiles(dir, selected)) {
    const agent = await transcript(join(dir, `${name}.jsonl`), window, phases, values["clip-agents"] === true);
    if (!selected && !agent.active) continue;
    if (!agent.id) throw new Error(`Agent transcript has no session ID: ${name}`);
    ids.add(agent.id);
    agents.push({ name, ...agent.stats.row() });
    assistants.merge(agent.stats);
    agent.phaseStats.forEach((stats, i) => phaseAssistants[i]!.merge(stats));
  }

  const reviewer = new Reviews();
  const phaseReviewers = phases.map(() => new Reviews());
  let ledgerAvailable = true;
  let malformedLedgerLines = 0;
  try {
    const path = values.ledger ?? join(homedir(), ".omp", "agent", "routing-ledger.jsonl");
    for await (const entry of jsonl<LedgerEntry>(path, () => { malformedLedgerLines++; })) {
      if (entry?.type !== "cross-review" || !entry.sessionId || !ids.has(entry.sessionId)) continue;
      const time = Date.parse(entry.ts ?? "");
      if (!contains(window, time)) continue;
      const reviewers = Array.isArray(entry.reviewers) ? entry.reviewers : [];
      reviewer.add(reviewers, time);
      phaseReviewers[phaseAt(phases, window, time)]?.add(reviewers, time);
    }
  } catch (error) {
    if (values.ledger !== undefined || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    ledgerAvailable = false;
  }

  const wallMinutes = (window.to - window.from) / MINUTE_MS;
  const reviewers = reviewer.row(ledgerAvailable, malformedLedgerLines);
  const nonReviewers = assistants.row(wallMinutes);
  assistants.merge(reviewer.stats);
  const report = {
    version: 1, sessionId: main.id, from: iso(window.from), to: iso(window.to),
    main: mainRow, agents, reviewers, nonReviewers, total: assistants.row(wallMinutes),
    phases: phases.map(({ name, from, to }, i) => {
      const assistant = phaseAssistants[i]!;
      const reviews = phaseReviewers[i]!;
      const minutes = (to - from) / MINUTE_MS;
      const nonReviewers = assistant.row(minutes);
      assistant.merge(reviews.stats);
      return { name, from: iso(from), to: iso(to), nonReviewers, reviewers: reviews.row(ledgerAvailable, malformedLedgerLines), total: assistant.row(minutes) };
    }),
  };
  if (values.json) await writeFile(values.json, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });

  console.log(REVIEW_SCOPE);
  console.log("Row\tInput\tOutput\tCache read\tCache write\tTotal\tCost USD\tMsgs\tFirst (UTC)\tLast (UTC)\tMin");
  printRow("Main", report.main);
  for (const agent of report.agents) printRow(agent.name, agent);
  printRow(reviewers.unknown ? "Reviewers (known only)" : "Reviewers", reviewers, reviewers.unknown && reviewers.roundsWithUsage + reviewers.roundsWithPartialUsage === 0);
  printRow(reviewers.unknown ? "Total (known only)" : "Total", report.total);
  console.log(`Reviewer rounds: ${reviewers.roundsWithUsage} with usage, ${reviewers.roundsWithoutUsage} without, ${reviewers.roundsWithPartialUsage} partial${reviewers.unknown ? "; missing usage unknown" : ""}${!ledgerAvailable ? " (ledger not found)" : ""}.`);
  if (malformedLedgerLines > 0) console.log(`Skipped ${malformedLedgerLines} malformed ledger line(s); reviewer coverage is incomplete.`);
  if (report.phases.length) {
    console.log("Phase rows use the phase duration; reviewer minutes sum the slowest lane per round.");
    for (const phase of report.phases) {
      printRow(`Phase ${phase.name}${phase.reviewers.unknown ? " (known only)" : ""}`, phase.total);
      const { reviewers } = phase;
      if (reviewers.unknown || reviewers.roundsWithUsage > 0) {
        printRow(`  reviewers: ${phase.name}${reviewers.unknown ? " (known only)" : ""}`, reviewers, reviewers.unknown && reviewers.roundsWithUsage + reviewers.roundsWithPartialUsage === 0);
      }
    }
  }
  return 0;
}

type Run = { version?: number; nonReviewers?: { total: number; cost: number }; total?: { total: number; cost: number; wallMinutes: number }; reviewers?: { unknown: boolean } };

async function runFile(path: string) {
  const run = JSON.parse(await readFile(path, "utf8")) as Run | null;
  if (run?.version !== 1 || typeof run.reviewers?.unknown !== "boolean" || !run.total || !run.nonReviewers ||
      ![run.total.total, run.total.cost, run.total.wallMinutes, run.nonReviewers.total, run.nonReviewers.cost].every(finite)) {
    throw new Error(`Not a core-bump-metrics measurement: ${path}`);
  }
  return { total: run.total, nonReviewers: run.nonReviewers, reviewersUnknown: run.reviewers.unknown };
}

function compareMetric(name: string, control: number, experiment: number, target?: number, stretch?: number) {
  const floor = 0.90;
  const ratio = control > 0 ? experiment / control : NaN;
  const pass = ratio <= floor;
  const verdict = !Number.isFinite(ratio) ? "unknown (zero control)" :
    stretch !== undefined && ratio <= stretch ? "stretch met" : target !== undefined && ratio <= target ? "target met" : pass ? "floor met" : "floor missed";
  const tiers = `floor ${floor.toFixed(2)}${target === undefined ? "" : ` / target ${target.toFixed(2)}`}${stretch === undefined ? "" : ` / stretch ${stretch.toFixed(2)}`}`;
  console.log(`${name}: ${Number.isFinite(ratio) ? `${ratio.toFixed(3)}x — ` : ""}${verdict} (${tiers})`);
  return pass;
}

async function compare(args: string[]) {
  if (args.length !== 2) throw new Error("compare requires control.json and experiment.json");
  const [control, experiment] = await Promise.all([runFile(args[0]!), runFile(args[1]!)]);
  const excludesReviewers = control.reviewersUnknown || experiment.reviewersUnknown;
  const basis = excludesReviewers ? "nonReviewers" : "total";
  const unknown = [control.reviewersUnknown && "control", experiment.reviewersUnknown && "experiment"].filter(Boolean).join(" and ");
  console.log(excludesReviewers ? `Token and cost basis: Main + agents only; reviewer usage is unknown in ${unknown}.` : "Token and cost basis: Main + agents + reviewers.");
  const tokens = compareMetric(excludesReviewers ? "Tokens (excludes reviewers)" : "Tokens", control[basis].total, experiment[basis].total, 0.70, 0.60);
  compareMetric("Cost", control[basis].cost, experiment[basis].cost);
  const time = compareMetric("Wall minutes", control.total.wallMinutes, experiment.total.wallMinutes, 0.80, 0.70);
  console.log(tokens && time ? "Verdict: token and time floors met." : "Verdict: token and time floors not both met.");
  return tokens && time ? 0 : 1;
}

try {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === "-h" || mode === "--help" || args.includes("--help")) console.log(HELP);
  else if (mode === "measure") process.exitCode = await measure(args);
  else if (mode === "compare") process.exitCode = await compare(args);
  else throw new Error(HELP);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
