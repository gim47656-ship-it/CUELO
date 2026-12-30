import type { FlowEntry } from "@/lib/native/evidence";
import type { ToolResultMessage } from "@/lib/types";
import { toolNonSuccess } from "@/lib/tool-outcome";
import type { CommandStep } from "./work-flow";

// watch-ci exits successfully only after checking private CI, publication and the
// exact public revision's CI. A background launch's shell status is not its exit.
const watcher = /^bun (?:\.\/)?Tools\/CUELO_Setup\/watch-ci\.mjs ([0-9a-f]{40})$/;
const apply = /\bapi\(\s*["']updates\/apply["']\s*,\s*["']POST["']\s*\)/;
const readState = /\bapi\(\s*["']updates\/apply["']\s*\)/;
const logPath = "/var/log/cuelo-cloud-update/update.log";

function jobs(result: ToolResultMessage, key: "backgroundJobs" | "jobs") {
  const rows: unknown = (result.details as Record<string, unknown> | undefined)?.[key];
  return Array.isArray(rows) ? rows.filter((row): row is Record<string, unknown> => !!row && typeof row === "object") : [];
}

function step(stage: "ci" | "deploy", toolCallId: string, command: string, live: boolean): CommandStep {
  return { stage, toolCallId, command, attempt: 0, labels: [], exitCode: null, outcome: live ? "running" : "unobserved" };
}

interface Watch { check: CommandStep; previous: boolean }

function watchExit({ check, previous }: Watch, code: number | null) {
  check.exitCode = code;
  // The watcher can also fail because GitHub was unreachable or there was no mirror push.
  check.outcome = code === 0 ? "passed" : "unverified";
  if (code === 0) {
    check.evidence = `watch-ci · ${check.command.slice(-40, -28)} · exit 0`;
    if (previous) check.stale = true;
  }
}

// Only read the individual object printed by the update client. Do not combine
// fields across responses (a status check can precede the POST in the same call).
function response(output: string, key: string): Record<string, unknown> | null {
  for (const match of output.matchAll(/^\{[^{}]*\}$/gm)) {
    try {
      const data = JSON.parse(match[0].replace(/^(\s*)(\w+):/gm, '$1"$2":').replace(/,\s*}$/, "}"));
      if (Object.hasOwn(data, key)) return data;
    } catch { /* Not a JSON or Bun-printed response. */ }
  }
  return null;
}

interface CloudRequest {
  step: CommandStep;
  commit: string;
  since: number;
  ready?: string;
}

function readCloudLog(request: CloudRequest, text: string) {
  const lines = text.replace(/^\d+[:-]/gm, "").split("\n");
  const start = lines.findLastIndex(line => line.startsWith("START "));
  if (start < 0) return;
  const time = /^START (\S+) trigger=button$/.exec(lines[start])?.[1];
  if (!time || !(Date.parse(time) >= request.since)) return;
  const build = lines.findIndex((line, i) => i > start && /^PREBUILT v\d+\.\d+\.\d+$/.test(line));
  const cutover = lines.findIndex((line, i) => i > build && /^REQUEST [0-9a-f]{32}$/.test(line));
  if (build < 0 || cutover < 0) return;
  const version = lines[build].slice("PREBUILT v".length);
  const sync = lines.findIndex((line, i) => i > cutover && line.startsWith(`PROFILE_SYNC ${request.commit} `));
  const failure = lines.slice(cutover).find(line => /^(?:ROLLED_BACK|ROLLBACK_FAILED|FAIL) /.test(line));
  if (failure) {
    request.step.outcome = "failed";
    request.step.evidence = `${failure.split(" ", 1)[0]} · v${version}`;
  } else if (sync > cutover && lines.indexOf(`READY v${version}`, sync) > sync) {
    request.ready = version;
  }
}

/** Host-only tool receipts, kept separate from shell parsing and the reducer's
 * attempt/staleness rules. Only instantiated in turns that use a release tool. */
export class ReleaseEvidence {
  readonly entries: FlowEntry[] = [];
  private readonly waiting = new Map<string, Watch>();
  private cloud?: CloudRequest;

  constructor(private readonly live: boolean) {}

  private finish(id: unknown, job: object, receipt: unknown) {
    if (typeof id !== "string" || !("type" in job) || job.type !== "bash" || !("status" in job)
      || (job.status !== "completed" && job.status !== "failed")) return;
    const watch = this.waiting.get(id);
    this.waiting.delete(id);
    if (!watch || !("label" in job) || job.label !== watch.check.command) return;
    const match = typeof receipt === "string" && /^exit (0|-?[1-9]\d*)$/.exec(receipt);
    const code = match ? Number(match[1]) : null;
    watchExit(watch, code === 0 && job.status !== "completed" ? null : code);
  }

  wait(result: ToolResultMessage) {
    if (!this.waiting.size || toolNonSuccess(result)) return;
    for (const job of jobs(result, "jobs")) this.finish(job.id, job, job.resultText);
  }

  notice(job: object, text: string) {
    // Only an observed child has an exit receipt before its output. Never use a line inside a command's log.
    if (!this.waiting.size || !("holdsRun" in job) || job.holdsRun !== false || !("jobId" in job)) return;
    this.finish(job.jobId, job, text.split("\n", 1)[0]);
  }

  observe(command: string, result: ToolResultMessage, order: number, commit: string | null, previous: boolean, exit: number | null, output: () => string) {
    if (toolNonSuccess(result)) return;
    if (commit && command.includes("watch-ci.mjs")) {
      const foreground = watcher.exec(command);
      if (foreground?.[1] === commit) {
        const check = step("ci", result.toolCallId, command, this.live);
        watchExit({ check, previous }, exit);
        this.entries.push({ step: check, order, watch: true });
      }
      for (const job of jobs(result, "backgroundJobs")) {
        if (job.observeOnly !== true || typeof job.id !== "string" || typeof job.label !== "string"
          || watcher.exec(job.label)?.[1] !== commit || !command.includes(job.label)) continue;
        const check = step("ci", result.toolCallId, job.label, this.live);
        this.waiting.set(job.id, { check, previous });
        this.entries.push({ step: check, order, watch: true });
      }
    }
    if (previous || exit !== 0) return;
    const client = command.includes("updates/apply") && /(?:^|[;\n])\s*bun -e\s/.test(command) && command.includes("fetch(");
    if (client && apply.test(command)) {
      this.cloud = undefined;
      const reply = response(output(), "state");
      if (!commit || reply?.mode !== "cloud" || reply.state !== "started" || reply.phase !== "handed-off" || reply.running !== true) return;
      const deploy = step("deploy", result.toolCallId, "POST /api/updates/apply", this.live);
      deploy.exitCode = exit;
      if (!this.live) deploy.outcome = "unverified";
      const wall = (result.details as { wallTimeMs?: unknown } | undefined)?.wallTimeMs;
      const since = Math.floor(((result.timestamp ?? NaN) - (typeof wall === "number" && wall >= 0 ? wall : 0)) / 1000) * 1000;
      this.cloud = { step: deploy, commit, since };
      this.entries.push({ step: deploy, order });
      return;
    }
    const request = this.cloud;
    if (!request || request.commit !== commit) return;
    if (command.includes(logPath) && /(?:^|[;\n])\s*(?:rg|sed|tail|cat|grep)\s/.test(command)) readCloudLog(request, output());
    if (request.step.outcome === "failed") { this.cloud = undefined; return; }
    if (!request.ready || !client || !readState.test(command)) return;
    const reply = response(output(), "runningVersion");
    if (reply?.mode !== "cloud" || reply.phase !== "done" || reply.error !== null || reply.updateRunning !== false
      || reply.runningVersion !== request.ready || reply.target !== request.ready) return;
    request.step.outcome = "passed";
    request.step.evidence = `READY v${request.ready} · runningVersion ${request.ready} · ${commit.slice(0, 12)}`;
    this.cloud = undefined;
  }
}
