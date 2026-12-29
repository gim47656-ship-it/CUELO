import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { DeploymentHistory, DeployReady } from "./deployment-history";
import { probeInstallMode, resolveSelfUpdateDir } from "./self-update";

export interface CloudReady extends DeployReady {
  publicRevision: string;
}

export interface CloudHistory extends DeploymentHistory {
  ready: CloudReady[];
  current: CloudReady | null;
}

const LOG = "/var/log/cuelo-cloud-update/update.log";
const exec = promisify(execFile);

function utc(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return NaN;
  const at = Date.parse(value);
  return Number.isFinite(at) && new Date(at).toISOString() === value.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z") ? at : NaN;
}

interface Attempt {
  start: number;
  until: number;
  id: string | null;
  revision: string | null;
  restored: string | null;
  rollbackFailed: boolean;
}

// Only START is timestamped in the log. It bounds a request; it is not the cutover time.
function parseLog(text: string) {
  const markers = text.match(/^(?:START|PREBUILT|REQUEST|PROFILE_SYNC|PROFILE_RESTORED|READY|ROLLED_BACK|ROLLBACK_FAILED|FAIL)\b[^\n]*(?=\n)/gm) ?? [];
  const attempts: Attempt[] = [];
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const run of markers.join("\n").split(/\n(?=START\b)/)) {
    const [header, ...lines] = run.split("\n");
    const start = utc(/^START (\S+) trigger=(?:button|timer)$/.exec(header)?.[1]);
    const previous = attempts.at(-1);
    if (previous && previous.until === Infinity) previous.until = start + 999; // START is rounded down to seconds.
    const body = lines.join("\n");
    if (!/^(?:REQUEST|PROFILE_SYNC|PROFILE_RESTORED|READY|ROLLED_BACK|ROLLBACK_FAILED)\b/m.test(body)) continue;
    // Early cloud releases wrote READY without issuing external-update requests.
    if (!previous && /^READY v\d+\.\d+\.\d+$/.test(body)) continue;
    const id = /^REQUEST ([0-9a-f]{32})$/m.exec(body)?.[1] ?? null;
    if (id && seen.has(id)) repeated.add(id);
    if (id) seen.add(id);
    const success = /^PREBUILT (v\d+\.\d+\.\d+)\nREQUEST [0-9a-f]{32}\nPROFILE_SYNC ([0-9a-f]{40}) backup .+\nREADY \1$/.exec(body);
    const rollback = /^PREBUILT v\d+\.\d+\.\d+\nREQUEST [0-9a-f]{32}\n(?:PROFILE_SYNC [0-9a-f]{40} backup .+\n)?PROFILE_RESTORED\nROLLED_BACK ([0-9a-f]{40})$/.exec(body);
    attempts.push({ start, until: Infinity, id, revision: success?.[2] ?? null, restored: rollback?.[1] ?? null,
      rollbackFailed: /^ROLLBACK_FAILED [0-9a-f]{40}$/m.test(body) });
  }
  for (const attempt of attempts) if (attempt.id && repeated.has(attempt.id)) attempt.id = null;
  return { attempts, truncated: !text.endsWith("\n") };
}

function sha(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
}

// linux/update-state.mjs binds the public target and request together in the stage hash.
function parseResult(text: string, id: string) {
  const result = JSON.parse(text);
  const old = result?.revision?.from;
  const target = result?.revision?.to;
  const from = utc(result?.startedAtUtc);
  const to = utc(result?.finishedAtUtc);
  if (!sha(old) || !sha(target) || !(from < to) || result.schemaVersion !== 2 || result.kind !== "wsl-update"
    || result.completionContractVersion !== 1 || result.requestId !== id || result.logPath !== LOG) return null;
  const hash = createHash("sha256").update(`wsl-git:${target}:${id}`).digest("hex");
  if (result.stageHash !== hash) return null;
  const d = result.deployment;
  const service = d?.service;
  const completed = result.success === true && result.status === "succeeded" && result.phase === "RESUME_PENDING" && result.error === null
    && d?.completed === true && d.writeSafe === true && d.completionContractVersion === 1 && d.completedAtUtc === result.finishedAtUtc
    && d.requestId === id && d.stageHash === hash && service?.ready === true && service.exact === true
    && service.requestId === id && service.stageHash === hash && d.rollback?.kind === "git-revision"
    && d.rollback.revision === old && d.rollback.transactionRecorded === true;
  const failed = result.success === false && result.status === "failed" && result.phase === "FAILED" && typeof result.error === "string";
  return { from, to, old, target, completed, failed, rolledBack: failed && result.error.endsWith(`; rolled back to ${old}`) };
}

type Result = ReturnType<typeof parseResult>;

function assemble(attempts: Attempt[], results: Result[]): CloudHistory {
  const history: CloudHistory = { cutovers: [], coveredFrom: null, ready: [], current: null, events: [], warnings: [] };
  let incomplete = 0;
  const now = Date.now();
  let last = 0;
  for (const [index, attempt] of attempts.entries()) {
    const result = results[index];
    const timed = result && result.from >= attempt.start && result.from >= last && result.to <= attempt.until && result.to <= now;
    const ready = timed && result.completed && attempt.revision;
    const restored = timed && result.rolledBack && attempt.restored === result.old;
    if (!timed || (!ready && !restored && !(result.failed && attempt.rollbackFailed))) {
      // A missing handoff cannot extend the previous known interval through a gap.
      history.events.push({ at: Math.max(last, Number.isFinite(attempt.start) ? attempt.start : 0), kind: "start", revision: null });
      history.coveredFrom = null;
      history.current = null;
      incomplete++;
      continue;
    }
    const { from, to, old, target } = result;
    last = to;
    if (history.current?.publicRevision !== old) history.current = null;
    history.events.push({ at: from, kind: "start", revision: history.current?.revision ?? null });
    if (ready || restored) {
      history.cutovers.push({ from, to });
      history.coveredFrom ??= from;
      if (ready) {
        history.current = { at: to, revision: ready, publicRevision: target };
        history.ready.push(history.current);
      }
      history.events.push({ at: to, kind: ready ? "ready" : "rolled-back", revision: history.current?.revision ?? null });
    } else {
      history.events.push({ at: to, kind: "rollback-failed", revision: null });
      history.coveredFrom = null;
      history.current = null;
      incomplete++;
    }
  }
  if (incomplete) history.warnings.push(`클라우드 배포 기록 ${incomplete}건은 교체 결과를 확인하지 못했습니다.`);
  return history;
}

// Recheck metadata even for older receipts: a replacement, in-place edit or deletion must invalidate proof.
function cachedFile<T>(path: string, decode: (text: string) => T) {
  let cache: { stamp: string; value: T } | undefined;
  return async (): Promise<T | null> => {
    try {
      const file = await stat(path, { bigint: true });
      const stamp = `${file.ino}:${file.size}:${file.ctimeNs}`;
      if (cache?.stamp !== stamp) cache = { stamp, value: decode(await readFile(path, "utf8")) };
      return cache.value;
    } catch {
      cache = undefined;
      return null;
    }
  };
}

type Installed = { revision: string | null; publicRevision: string | null };

export function createCloudHistoryReader(logPath: string, installed: () => Promise<Installed>) {
  const log = cachedFile(logPath, parseLog);
  const receipts = new Map<string, () => Promise<Result>>();
  const pending = new Map<string, Promise<CloudHistory>>();

  async function read(root: string): Promise<CloudHistory> {
    const source = await log();
    if (!source?.attempts.length) {
      const history = assemble([], []);
      history.warnings.push("클라우드 배포 기록을 확인할 수 없습니다.");
      return history;
    }
    const results = await Promise.all(source.attempts.map(({ id }) => {
      if (!id) return null;
      const path = join(root, "results", `${id}.json`);
      let load = receipts.get(path);
      if (!load) {
        load = cachedFile(path, text => parseResult(text, id));
        receipts.set(path, load);
      }
      return load();
    }));
    const history = assemble(source.attempts, results);
    const [identity, active] = await Promise.all([
      installed(),
      readFile(join(root, "active.json"), "utf8").then(text => JSON.parse(text)?.requestId).catch(() => null),
    ]);
    if (source.truncated || !active || active !== source.attempts.at(-1)?.id || await log() !== source) {
      history.warnings.push("클라우드 최신 갱신 요청과 배포 기록이 일치하지 않습니다.");
    } else if (history.current && (history.current.revision !== identity.revision || history.current.publicRevision !== identity.publicRevision)) {
      history.warnings.push("설치된 프로필 또는 앱 HEAD가 클라우드 배포 기록과 일치하지 않습니다.");
    } else {
      return history;
    }
    history.current = null;
    history.events.push({ at: history.events.at(-1)?.at ?? 0, kind: "start", revision: null });
    return history;
  }

  return (agentDir: string) => {
    const root = join(agentDir, "..", "external-update");
    let work = pending.get(root);
    if (!work) {
      work = read(root).finally(() => pending.delete(root));
      pending.set(root, work);
    }
    return work;
  };
}

const readInstalled = createCloudHistoryReader(LOG, async () => {
  const [revision, publicRevision] = await Promise.all([
    readFile(join(resolveSelfUpdateDir(), "profile-revision"), "utf8").then(text => text.trim(), () => null),
    exec("git", ["--git-dir=.git", "rev-parse", "--verify", "HEAD"], { timeout: 1500, maxBuffer: 1024 }).then(r => r.stdout.trim(), () => null),
  ]);
  return { revision, publicRevision };
});

export async function readCloudHistory(agentDir: string): Promise<CloudHistory | null> {
  return probeInstallMode().mode === "cloud" ? readInstalled(agentDir) : null;
}
