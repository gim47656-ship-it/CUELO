/**
 * 작업당 비용: Maker 시도(attempt)마다 그 하위 세션이 쓴 추정 비용을 모아, 모델별로 「수용된 시도 하나당 비용」을 낸다.
 * 시도 → 세션 연결은 원장 발주 행의 sessionId(부모 세션)와 agentId다. 하위 세션 파일은
 * `<세션 디렉터리>/<cwd>/<날짜>_<부모 sessionId>/<agentId>.jsonl`이다. 같은 agentId를 다시 발주(rework)하면 같은 파일에
 * 이어 쓰이므로, 시도의 비용은 그 발주 시각부터 같은 파일의 다음 발주 시각 직전까지의 응답으로 가른다.
 * 하위 세션 파일이 없거나 응답에 비용이 없으면 그 모델·기간의 비용은 0원이 아니라 미기록이다.
 * 수용 여부는 시도마다 마지막 원장 판정이 accepted인지로 본다(기간과 무관하게 지금까지 남은 판정).
 */
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { openSessionIndex, sessionIndexPath, type SessionIndex } from "../session-index";

const DAY_MS = 86_400_000;

export type TaskCostCounts = {
  attempts: number;
  accepted: number;
  rework: number;
  held: number;
  cost: number;
  /** 비용이 기록되지 않은 응답이 있었는지 */
  missingCost: boolean;
};

export type TaskCostModel = {
  /** 발주 때 고른 모델(selector 그대로) */
  model: string;
  /** [최근 7일, 직전 7일] */
  windows: [TaskCostCounts, TaskCostCounts];
};

export type TaskCostResult = {
  models: TaskCostModel[];
  /** 하위 세션 파일을 찾지 못한 시도 수(시도·판정 건수에는 들어가고 비용은 미기록으로 둔다) [최근 7일, 직전 7일] */
  unlinked: [number, number];
  warning?: string;
};

type Outcome = { time: number; jobId: string | null; durationSec: number | null; status: string; resolvedModel: string };
type Dispatch = { attemptId: string; sessionId: string; agentId: string; time: number; model: string; startedAt: number | null; jobId: string | null; outcome?: Outcome; start: number };
/** `reply`는 어시스턴트 응답. 압축·판정 같은 보조 호출(`model_usage`)은 비용만 더하고 응답이 있었다는 근거로 보지 않는다. */
type Usage = { time: number; cost: number | null; reply: boolean };

const empty = (): TaskCostCounts => ({ attempts: 0, accepted: 0, rework: 0, held: 0, cost: 0, missingCost: false });

/** 부모 sessionId → 하위 세션 디렉터리 */
async function childDirs(sessionsDir: string, wanted: ReadonlySet<string>): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  let cwds: string[];
  try {
    cwds = (await readdir(sessionsDir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return found;
  }
  for (const cwd of cwds) {
    try {
      for (const entry of await readdir(join(sessionsDir, cwd), { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const id = entry.name.slice(entry.name.lastIndexOf("_") + 1);
        if (wanted.has(id)) found.set(id, join(sessionsDir, cwd, entry.name));
      }
    } catch {
      continue;
    }
  }
  return found;
}

async function readUsages(index: SessionIndex, path: string): Promise<Usage[] | null> {
  const out: Usage[] = [];
  try {
    for await (const entry of index.entries<{ type?: string; timestamp?: string; usage?: { cost?: { total?: unknown } }; message?: { role?: string; usage?: { cost?: { total?: unknown } } } }>(path)) {
      const reply = entry.type === "message" && entry.message?.role === "assistant";
      const time = Date.parse(entry.timestamp ?? "");
      if (!(reply || (entry.type === "model_usage" && entry.usage)) || !Number.isFinite(time)) continue;
      const usage = reply ? entry.message?.usage : entry.usage;
      // usage가 없는 응답도 0원이 아니라 비용 미기록이다.
      out.push({ time, cost: typeof usage?.cost?.total === "number" ? usage.cost.total : null, reply });
    }
  } catch {
    return null;
  }
  return out;
}

export async function collectTaskCost(agentDir: string, sessionsDir: string, now: number): Promise<TaskCostResult> {
  let text: string;
  try {
    text = await readFile(join(agentDir, "routing-ledger.jsonl"), "utf8");
  } catch {
    return { models: [], unlinked: [0, 0], warning: "Maker 원장을 읽을 수 없어 작업당 비용을 셀 수 없습니다." };
  }
  const dispatches: Dispatch[] = [];
  const latestVerdict = new Map<string, { time: number; verdict: string }>();
  const latestOutcome = new Map<string, Outcome>();
  for (const line of text.split("\n")) {
    let r: Record<string, unknown>;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (!r || typeof r !== "object" || typeof r.ts !== "string") continue;
    const time = Date.parse(r.ts);
    if (!Number.isFinite(time)) continue;
    const attemptId = r.attemptId ?? r.assignmentId;
    if (r.type === "dispatch" && typeof attemptId === "string" && typeof r.sessionId === "string" && typeof r.agentId === "string" && r.agentId && typeof r.chosenModel === "string") {
      const startedAt = typeof r.startedAt === "string" ? Date.parse(r.startedAt) : NaN;
      dispatches.push({ attemptId, sessionId: r.sessionId, agentId: r.agentId, time, model: r.chosenModel, startedAt: Number.isFinite(startedAt) ? startedAt : null, jobId: typeof r.jobId === "string" ? r.jobId : null, start: time });
    } else if (r.type === "outcome" && typeof attemptId === "string" && time >= (latestOutcome.get(attemptId)?.time ?? -Infinity)) {
      latestOutcome.set(attemptId, {
        time, jobId: typeof r.jobId === "string" ? r.jobId : null,
        durationSec: typeof r.durationSec === "number" && Number.isFinite(r.durationSec) && r.durationSec >= 0 ? r.durationSec : null,
        status: typeof r.status === "string" ? r.status : "",
        resolvedModel: typeof r.resolvedModel === "string" ? r.resolvedModel.trim() : "",
      });
    } else if (r.type === "verdict" && typeof attemptId === "string" && typeof r.verdict === "string" && time >= (latestVerdict.get(attemptId)?.time ?? -Infinity)) {
      latestVerdict.set(attemptId, { time, verdict: r.verdict });
    }
  }

  // 같은 하위 세션 파일에 이어 쓴 발주들은 시각순으로 두고, 시도의 구간 끝은 다음 발주 시각이다.
  const byFile = new Map<string, Dispatch[]>();
  for (const d of dispatches) {
    d.outcome = latestOutcome.get(d.attemptId);
    d.model = d.outcome?.resolvedModel || d.model;
    const key = `${d.sessionId}\u0000${d.agentId}`;
    byFile.set(key, [...(byFile.get(key) ?? []), d].sort((a, b) => a.time - b.time));
  }
  const inWindow = (time: number): 0 | 1 | null => (time > now || time < now - 14 * DAY_MS ? null : time >= now - 7 * DAY_MS ? 0 : 1);
  const wanted = new Set<string>();
  for (const d of dispatches) if (inWindow(d.time) !== null) wanted.add(d.sessionId);
  const dirs = await childDirs(sessionsDir, wanted);

  const byModel = new Map<string, [TaskCostCounts, TaskCostCounts]>();
  const unlinked: [number, number] = [0, 0];
  const index = openSessionIndex(sessionIndexPath(agentDir));
  try {
    for (const list of byFile.values()) {
      if (!list.some((d) => inWindow(d.time) !== null)) continue;
      const dir = dirs.get(list[0].sessionId);
      const usages = dir ? await readUsages(index, join(dir, `${list[0].agentId}.jsonl`)) : null;
      // 실행 시작 시각: 기록된 startedAt, 없으면 inline 과거 행(jobId 없음, 발주 시각 = 완료 시각)은 완료 시각에서 소요 시간을 뺀다.
      // 앞 시도의 끝(앞 시작 또는 그 outcome 시각)보다 앞으로 당기지 않는다.
      let floor = -Infinity;
      for (const d of list) {
        const o = d.outcome;
        const jobId = o?.jobId ?? d.jobId;
        const legacyInline = o && (jobId === "" || (o.durationSec !== null && o.time - o.durationSec * 1000 < d.time
          && Math.abs(o.time - d.time) <= 1000));
        if (d.startedAt !== null) d.start = Math.min(d.time, d.startedAt);
        else if (legacyInline) d.start = Math.max(Math.min(d.time, o.time - (o.durationSec ?? 0) * 1000 - 1000), floor);
        else d.start = d.time;
        floor = Math.max(d.start, o?.time ?? d.time);
      }
      // 시도별로 응답을 한 번만 귀속한다.
      const owner = (u: Usage): number => {
        let found = -1;
        for (let i = 0; i < list.length; i++) if (u.time >= list[i].start) found = i;
        return found;
      };
      const matched = list.map(() => [] as Usage[]);
      const leftovers: Usage[] = [];
      for (const u of usages ?? []) {
        const i = owner(u);
        if (i >= 0) matched[i].push(u);
        else leftovers.push(u);
      }
      // 첫 시도에 outcome도 없고 구간에 응답이 하나도 없으면 그 앞의 기록을 첫 시도 것으로 본다.
      if (matched[0] && !matched[0].some((u) => u.reply) && !list[0].outcome && leftovers.length > 0) {
        matched[0].push(...leftovers.splice(0, leftovers.length));
      }
      for (const [i, d] of list.entries()) {
        const window = inWindow(d.time);
        if (window === null) continue;
        const row = (byModel.get(d.model) ?? byModel.set(d.model, [empty(), empty()]).get(d.model)!)[window];
        const verdict = latestVerdict.get(d.attemptId)?.verdict;
        // 하위 세션 파일이 없으면 그 시도의 비용을 알 수 없다. 0원으로 세지 않고 그 모델·기간을 비용 미기록으로 표시한다.
        if (!usages) {
          unlinked[window]++;
          row.missingCost = true;
        } else if (!matched[i].some((u) => u.reply) && (matched[i].length > 0 || leftovers.some((u) => u.reply) || verdict === "accepted" || d.outcome?.status === "completed")) {
          // 보조 호출만 남은 시도는 돌긴 했으나 응답 비용을 모른다. 기록이 아예 없는 취소·거부 시도는 판정·완료가 있을 때만 미기록이다.
          row.missingCost = true;
        }
        row.attempts++;
        if (verdict === "accepted") row.accepted++;
        else if (verdict === "rework") row.rework++;
        else if (verdict === "held") row.held++;
        for (const u of matched[i]) {
          if (u.cost === null) row.missingCost = true;
          else row.cost += u.cost;
        }
      }
    }
  } finally {
    index.close();
  }
  return { models: [...byModel].map(([model, windows]) => ({ model, windows })), unlinked };
}
