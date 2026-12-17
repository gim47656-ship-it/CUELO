/**
 * 야간 묶음에 싣는 routing-ledger 집계(최근 7일, 비식별 정수만). 클라우드 야간이 PC 원장을 읽지 못해 못 내던
 * 판정 누락·판정 분포·검토 자리 응답 시간·무효화된 검토 묶음 수를 PC가 직접 센다. 자유 문장(reason, evidence 등)은 읽지도 싣지도 않는다.
 * 원장에 제한으로 인한 Maker 모델 전환을 가리키는 필드가 없어 그 집계는 `limitSwitches: null`(미측정)로 둔다.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const DAY_MS = 86_400_000;
/** 검토자 응답 시간의 상한(24시간). 넘거나 유한하지 않은 값은 버린다. */
export const MAX_REVIEW_MS = DAY_MS;
export const LEDGER_WINDOW_DAYS = 7;

export interface LedgerReviewSlot {
  /** 검토자 모델 계열(anthropic, openai ...) */
  slot: string;
  /** 응답 시간을 잰 검토자 수 */
  count: number;
  medianMs: number;
  p90Ms: number;
}

export interface LedgerAggregateExport {
  /** File changes are a proxy. Taste blocking needs manual review. */
  maintenanceMinor?: { total: number; addressedBeforePass: number; tasteBlockingCount: number | null };
  from: string;
  to: string;
  /** 읽지 못한 줄 수(0이 아니면 실제보다 작을 수 있다) */
  malformed: number;
  /** 기간 안에 끝난(completed) Maker 시도 수와 그중 판정이 없는 수 */
  completedAttempts: number;
  withoutVerdict: number;
  /** 시도마다 마지막 판정의 값별 건수. 값 이름은 영문 소문자 한 단어만 싣고 그 밖은 `other` */
  verdicts: Record<string, number>;
  /** 제한으로 인한 Maker 모델 전환. 원장에 기록이 없어 항상 null(미측정) */
  limitSwitches: null;
  reviewSlots: LedgerReviewSlot[];
  /** 기간 안 검토 묶음 행이 supersedes로 무효화한 검토 수 */
  supersededChains: number;
  /**
   * 기간 안 `cross-review-resolve` 행 수와 그중 `pass:false`인 수(2026-12-06 야간). HANDOFF 「하네스 빈틈 보강」이 사무실 11-08 집계와
   * 같은 방법으로 집 몫을 세라고 했으나 묶음에 원장 건수가 없어 두 번 미측정이었다. 이 필드를 싣기 전 판의 묶음에는 없다.
   */
  resolves?: number;
  resolveFailures?: number;
  /** 기간 안 `ownership-outside.jsonl`(소유 경로 밖 변경·미관측 보고) 줄 수. 파일이 없으면 0, 읽지 못하면 null(미측정) */
  ownershipOutside?: number | null;
}

type Row = Record<string, unknown>;
/** 싣는 이름은 이 목록의 것뿐이다. 그 밖의 값(사용자 이름이나 사유가 들어갈 수 있는 값)은 `other`로 합친다. */
export const LEDGER_VERDICTS = ["accepted", "rework", "held"] as const;
export const LEDGER_SLOTS = ["anthropic", "openai"] as const;
export const OTHER = "other";
const known = (list: readonly string[], value: unknown): string => (typeof value === "string" && list.includes(value) ? value : OTHER);

const quantile = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;

/**
 * 교차 검토 회차 구분(기준선 비교). 코드 검토 회차(`code`)는 probe 판정 회차, 수정 확인(`verifyFixes`), 실패 부분 재시도(`attempt`)를
 * 뺀 검토 행이다. `repeat`은 그중 2회차 이상, `hold`는 통과할 수 없음(`passable:false`)으로 끝난 코드 검토 회차다.
 * `reviewers`는 검토자 응답 하나하나의 시간(자리 구분 없이)이다. 작업 전체 시간이 아니다.
 */
export interface ReviewStats {
  code: number;
  repeat: number;
  hold: number;
  probe: number;
  fixCheck: number;
  retry: number;
  waivers: number;
  reviewers: { count: number; medianMs: number; p90Ms: number } | null;
  /** 2회차 이상이거나 HOLD로 끝난 코드 검토 회차 중 마지막 몇 건(근거 링크용) */
  examples: { label: string; sessionId: string; at: string }[];
  /** 차단 지적(blocker·major, 참고 표시 제외)의 처리. 지적이 처음 나온 검토의 시각이 기간 안인 것을 세고, 처리는 원장 전체에서 정한다. */
  blockers: BlockerStats;
}

/** `rejected` 반려(refuted 또는 검토자 철회), `upheld` 인정(fixed 또는 검토자 확인), `limit` 한계로 둠, `other` preexisting·platform, `open` 처리 기록 없음. */
export type BlockerOutcomes = { rejected: number; upheld: number; limit: number; other: number; open: number };
/** 자리는 검토 모델로 가른다(openai-codex/*astra*, anthropic/*opus*). 그 밖의 모델 지적은 `otherSeats` 건수로만 센다. */
export type BlockerStats = { astra: BlockerOutcomes; opus: BlockerOutcomes; otherSeats: number };
const emptyOutcomes = (): BlockerOutcomes => ({ rejected: 0, upheld: 0, limit: 0, other: 0, open: 0 });

export type LedgerRange = { from: number; to: number };

/** 원장을 못 읽으면 null(미측정). 빈 원장은 모두 0인 집계다. */
export async function collectLedgerAggregate(agentDir: string, now: number): Promise<LedgerAggregateExport | null> {
  return (await collectLedgerRanges(agentDir, [{ from: now - LEDGER_WINDOW_DAYS * DAY_MS, to: now }]))?.[0]?.aggregate ?? null;
}

/** 원장을 한 번 읽어 기간마다(`[from, to]`) 집계한다. 원장을 못 읽으면 null. */
export async function collectLedgerRanges(agentDir: string, ranges: readonly LedgerRange[]): Promise<{ aggregate: LedgerAggregateExport; review: ReviewStats }[] | null> {
  let text: string;
  try {
    text = await readFile(join(agentDir, "routing-ledger.jsonl"), "utf8");
  } catch {
    return null;
  }
  const rows: Row[] = [];
  let unreadable = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line) as Row);
    } catch {
      unreadable++;
    }
  }
  const blockers = blockerTable(rows);
  return Promise.all(ranges.map(async (range) => {
    const result = aggregateRows(rows, unreadable, range.from, range.to);
    result.review.blockers = countBlockers(blockers, range.from, range.to);
    return { ...result, aggregate: { ...result.aggregate, ownershipOutside: await countOwnershipOutside(agentDir, range.from, range.to) } };
  }));
}

type BlockerRow = { ts: number; seat: "astra" | "opus" | null; outcome: keyof BlockerOutcomes };

/** 검토 체인의 첫 검토 id: `previousReviewId`(없으면 resolve 행의 `chain` 순서)로 거슬러 올라간다. */
function chainRoots(rows: readonly Row[]): (reviewId: string) => string {
  const parent = new Map<string, string>();
  for (const r of rows) {
    if (r?.type === "cross-review" && typeof r.reviewId === "string" && typeof r.previousReviewId === "string" && r.previousReviewId) parent.set(r.reviewId, r.previousReviewId);
  }
  for (const r of rows) {
    if (r?.type !== "cross-review-resolve" || !Array.isArray(r.chain)) continue;
    for (let i = 1; i < r.chain.length; i++) {
      const id = r.chain[i], before = r.chain[i - 1];
      if (typeof id === "string" && typeof before === "string" && !parent.has(id)) parent.set(id, before);
    }
  }
  return (reviewId) => {
    const seen = new Set<string>();
    let cur = reviewId;
    while (parent.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = parent.get(cur)!;
    }
    return cur;
  };
}

const seatOf = (reviewer: unknown): "astra" | "opus" | null =>
  typeof reviewer !== "string" ? null : /^openai-codex\/.*astra/i.test(reviewer) ? "astra" : /^anthropic\/.*opus/i.test(reviewer) ? "opus" : null;

/** 행의 `advisory`가 가리키는 지적 id. 현재 원장은 지적마다 `advisory: true`를 두고 행 `advisory`는 모델 결과 객체지만, 옛 모양(id 배열·`findings` 배열)도 읽는다. */
function advisoryIds(row: Row): Set<string> {
  const a = row.advisory;
  const list = Array.isArray(a) ? a : a && typeof a === "object" && Array.isArray((a as Row).findings) ? (a as Row).findings as unknown[] : [];
  const ids = new Set<string>();
  for (const item of list) {
    const id = typeof item === "string" ? item : (item as Row | null)?.id;
    if (typeof id === "string") ids.add(id);
  }
  return ids;
}

/**
 * 원장 전체에서 차단 지적(blocker·major, 참고 표시 제외)마다 최종 처리를 정한다. 키는 체인 첫 검토 id와 지적 id다(`root` 필드는 저장소 경로라 쓰지 않는다).
 * 처리: 검토자가 철회했거나(probe `withdrawn`) 마지막 resolve가 `refuted`면 반려, `fixed`나 검토자 확인(`confirmed`)이면 인정,
 * `limit`은 한계, `preexisting`·`platform`은 기타, 기록이 없으면 미처리다. resolve·probe는 기간이 끝난 뒤에도 올 수 있어 기간으로 자르지 않고 센다.
 */
function blockerTable(rows: readonly Row[]): BlockerRow[] {
  const rootOf = chainRoots(rows);
  type Entry = { ts: number; seat: "astra" | "opus" | null; probe: string | null; status: string | null };
  const entries = new Map<string, Entry>();
  const seen = new Set<string>();
  for (const r of rows) {
    if (!r || typeof r !== "object" || Array.isArray(r)) continue;
    if (r.type === "cross-review" && typeof r.reviewId === "string") {
      if (seen.has(r.reviewId)) continue;
      seen.add(r.reviewId);
      const ts = typeof r.ts === "string" ? Date.parse(r.ts) : NaN;
      const root = rootOf(r.reviewId);
      const advisory = advisoryIds(r);
      if (Number.isFinite(ts)) {
        for (const f of Array.isArray(r.findings) ? r.findings as Row[] : []) {
          if (!f || typeof f.id !== "string" || (f.severity !== "blocker" && f.severity !== "major") || f.advisory === true || advisory.has(f.id)) continue;
          const key = `${root}#${f.id}`;
          if (!entries.has(key)) entries.set(key, { ts, seat: seatOf(f.reviewer), probe: null, status: null });
        }
      }
      for (const v of Array.isArray(r.verdicts) ? r.verdicts as Row[] : []) {
        const entry = typeof v?.id === "string" ? entries.get(`${root}#${v.id}`) : undefined;
        if (entry && (v.verdict === "withdrawn" || v.verdict === "confirmed")) entry.probe = v.verdict;
      }
    } else if (r.type === "cross-review-resolve" && Array.isArray(r.resolutions)) {
      const id = typeof r.reviewId === "string" ? r.reviewId : Array.isArray(r.chain) && typeof r.chain[0] === "string" ? r.chain[0] : null;
      if (id === null) continue;
      const root = rootOf(id);
      for (const s of r.resolutions as Row[]) {
        const entry = typeof s?.id === "string" ? entries.get(`${root}#${s.id}`) : undefined;
        if (entry && typeof s.status === "string") entry.status = s.status;
      }
    }
  }
  return [...entries.values()].map((e) => ({
    ts: e.ts,
    seat: e.seat,
    outcome: e.probe === "withdrawn" || e.status === "refuted" ? "rejected"
      : e.status === "fixed" || e.probe === "confirmed" ? "upheld"
      : e.status === "limit" ? "limit"
      : e.status === "preexisting" || e.status === "platform" ? "other"
      : "open",
  }));
}

function countBlockers(table: readonly BlockerRow[], from: number, to: number): BlockerStats {
  const stats: BlockerStats = { astra: emptyOutcomes(), opus: emptyOutcomes(), otherSeats: 0 };
  for (const row of table) {
    if (row.ts < from || row.ts > to) continue;
    if (row.seat) stats[row.seat][row.outcome]++;
    else stats.otherSeats++;
  }
  return stats;
}

function fileBlobs(row: Row) {
  const blobs = new Map<string, string>();
  for (const f of Array.isArray(row.files) ? row.files : []) {
    if (typeof f?.path === "string" && typeof f.blob === "string" && f.blob) blobs.set(f.path, f.blob);
  }
  return blobs;
}

function maintenanceCounts(rows: readonly Row[], from: number, to: number) {
  const rootOf = chainRoots(rows);
  const passes = new Map<string, Row>();
  const first = new Map<string, Row>();
  for (const r of rows) {
    if (typeof r?.reviewId !== "string" || !r.reviewId || typeof r.ts !== "string") continue;
    const ts = Date.parse(r.ts);
    // The window selects first reviews, not the time their chains eventually pass.
    if (!Number.isFinite(ts) || ts < from) continue;
    const root = rootOf(r.reviewId);
    if (r.type === "cross-review-resolve" && r.pass === true) {
      const previous = passes.get(root);
      if (!previous || ts >= Date.parse(String(previous.ts))) passes.set(root, r);
    } else if (ts <= to && r.type === "cross-review" && r.round === 1 && !r.probeResults && !r.verifyFixes && r.passable !== false && !first.has(root)) {
      first.set(root, r);
    }
  }
  let total = 0, addressedBeforePass = 0;
  for (const [root, review] of first) {
    if (!Array.isArray(review.findings)) continue;
    const prefix = typeof review.root === "string" ? review.root + "/" : null;
    const pathOf = (file: unknown) => typeof file !== "string" ? null
      : prefix && file.startsWith(prefix) ? file.slice(prefix.length) : file.replace(/^\.\//, "");
    // A required fix on the same file makes the blob change ambiguous. Exclude
    // those notes from both numerator and denominator, not just the former.
    const blocked = new Set<string>();
    for (const f of review.findings) {
      if ((f?.severity === "blocker" || f?.severity === "major") && !f.outsideChange && !f.notBlocking) {
        const path = pathOf(f.file);
        if (path) blocked.add(path);
      }
    }
    const findings = review.findings.filter(f => f?.severity === "minor" && f.basis === "defect" && !f.outsideChange && !f.duplicateOf);
    const targets = findings.map(f => pathOf(f.file)).filter(path => !path || !blocked.has(path));
    total += targets.length;
    const pass = passes.get(root);
    if (!pass || !targets.length || Date.parse(String(pass.ts)) < Date.parse(String(review.ts))) continue;
    const before = fileBlobs(review), after = fileBlobs(pass);
    for (const path of targets) {
      if (path && before.has(path) && after.has(path) && before.get(path) !== after.get(path)) addressedBeforePass++;
    }
  }
  return { total, addressedBeforePass, tasteBlockingCount: null };
}

function aggregateRows(rows: readonly Row[], unreadable: number, from: number, now: number): { aggregate: LedgerAggregateExport; review: ReviewStats } {
  const inWindow = (ts: unknown) => {
    const t = typeof ts === "string" ? Date.parse(ts) : NaN;
    return Number.isFinite(t) && t >= from && t <= now ? t : null;
  };
  let malformed = unreadable;
  type C = { keys: string[]; attemptId: string; agent: string; session: string; seq: number };
  const completed: C[] = [];
  let seq = 0;
  type V = { keys: string[]; attemptId: string; time: number; verdict: string; seq: number };
  const verdicts_: V[] = []; // 시도가 식별되는 판정(시도마다 마지막 것만 센다)
  const legacy: (V & { session: string; agent: string })[] = []; // 시도 번호가 없는 예전 판정: 세션과 에이전트 이름으로만 이어진다
  const same = (a: { keys: string[]; attemptId: string }, b: { keys: string[]; attemptId: string }) => !(a.attemptId && b.attemptId && a.attemptId !== b.attemptId) && a.keys.some((k) => b.keys.includes(k));
  const seenReviews = new Set<string>(); // 같은 검토 행이 두 번 실려도 한 번만 센다
  const times = new Map<string, number[]>();
  let superseded = 0;
  let resolves = 0, resolveFailures = 0;
  const review: ReviewStats = { code: 0, repeat: 0, hold: 0, probe: 0, fixCheck: 0, retry: 0, waivers: 0, reviewers: null, examples: [], blockers: { astra: emptyOutcomes(), opus: emptyOutcomes(), otherSeats: 0 } };
  const allTimes: number[] = [];
  for (const r of rows) {
    if (!r || typeof r !== "object" || Array.isArray(r)) {
      malformed++;
      continue;
    }
    const time = inWindow(r.ts);
    if (time === null) {
      if (typeof r.ts !== "string" || !Number.isFinite(Date.parse(r.ts))) malformed++; // 읽을 수 없는 시각은 기간 밖이 아니라 읽지 못한 줄이다
      continue;
    }
    const agent = typeof r.agentId === "string" ? r.agentId : "";
    const session = typeof r.sessionId === "string" ? r.sessionId : "";
    // 시도 식별: 비어 있지 않은 attemptId·assignmentId와, 세션·에이전트·시도 번호 묶음(번호 없는 결과는 1번). 행마다 가진 식별을 모두 쓴다.
    // 같은 배정(assignmentId) 아래 attemptId가 다른 두 결과는 두 시도다. 서로 다른 attemptId를 가진 두 행은 다른 키를 공유해도 같은 시도가 아니다.
    const attemptId = typeof r.attemptId === "string" ? r.attemptId : "";
    const assignment = typeof r.assignmentId === "string" ? r.assignmentId : "";
    const keys: string[] = [];
    if (attemptId) keys.push(`id:${attemptId}`);
    if (assignment && !attemptId) keys.push(`as:${JSON.stringify([assignment, typeof r.attempt === "number" ? r.attempt : 1])}`);
    if (agent && (typeof r.attempt === "number" || (r.type === "outcome" && !keys.length))) keys.push(`n:${JSON.stringify([session, agent, typeof r.attempt === "number" ? r.attempt : 1])}`);
    seq++;
    if (r.type === "outcome" && r.status === "completed" && keys.length) {
      if (!completed.some((c) => same(c, { keys, attemptId }))) completed.push({ keys, attemptId, agent, session, seq });
    } else if (r.type === "verdict" && typeof r.verdict === "string") {
      const v = { keys, attemptId, time, verdict: r.verdict, seq };
      if (keys.length) {
        const older = verdicts_.filter((o) => same(o, v));
        if (older.some((o) => o.time > time)) continue;
        for (const o of older) verdicts_.splice(verdicts_.indexOf(o), 1);
        verdicts_.push(v);
      } else legacy.push({ ...v, session, agent });
    } else if (r.type === "cross-review-resolve") {
      resolves++;
      if (r.pass === false) resolveFailures++;
    } else if (r.type === "cross-review-waiver") {
      review.waivers++;
    } else if (r.type === "cross-review") {
      if (typeof r.reviewId === "string" && r.reviewId) {
        if (seenReviews.has(r.reviewId)) continue;
        seenReviews.add(r.reviewId);
      }
      if (Array.isArray(r.probeResults) && r.probeResults.length) review.probe++;
      else if (r.verifyFixes !== undefined && r.verifyFixes !== null && r.verifyFixes !== false) review.fixCheck++;
      else if (r.attempt !== undefined && r.attempt !== null) review.retry++;
      else {
        review.code++;
        const repeat = typeof r.round === "number" && r.round >= 2;
        if (repeat) review.repeat++;
        if (r.passable === false) review.hold++;
        if ((repeat || r.passable === false) && typeof r.sessionId === "string" && typeof r.ts === "string") {
          review.examples.push({ label: `${String(r.reviewId ?? "검토")} ${r.round}회차${r.passable === false ? " · HOLD" : ""}`, sessionId: r.sessionId, at: r.ts });
          if (review.examples.length > 5) review.examples.shift();
        }
      }
      for (const rv of Array.isArray(r.reviewers) ? r.reviewers : []) {
        const slot = (rv as Row | null)?.family;
        const ms = (rv as Row | null)?.elapsedMs;
        if (typeof slot !== "string" || typeof ms !== "number" || !Number.isFinite(ms) || ms < 0 || ms > MAX_REVIEW_MS) continue; // 하루를 넘는 응답 시간은 측정값으로 보지 않고 버린다(다른 건수는 유지)
        const name = known(LEDGER_SLOTS, slot);
        (times.get(name) ?? times.set(name, []).get(name)!).push(Math.round(ms));
        allTimes.push(Math.round(ms));
      }
      if (Array.isArray(r.supersedes)) superseded += r.supersedes.length;
    }
  }
  // 판정 행에 시도 번호가 없는 예전 기록만 같은 세션의 같은 이름 판정으로 이어 본다. 시도 번호가 있는 판정은 그 시도에만 속한다.
  // 판정 행에 시도 식별이 없는 예전 기록 하나는 같은 세션·에이전트에서 그 앞에 끝난 시도 중 판정이 없는 가장 늦은 하나만 덮는다.
  const open = completed.filter((c) => !verdicts_.some((v) => same(c, v)));
  const covered = new Set<C>();
  for (const l of legacy.slice().sort((a, b) => a.seq - b.seq)) {
    const target = open.filter((c) => !covered.has(c) && c.session === l.session && c.agent === l.agent && c.seq < l.seq).sort((a, b) => b.seq - a.seq)[0];
    if (target) covered.add(target);
  }
  const withoutVerdict = open.length - covered.size;
  const verdicts: Record<string, number> = {};
  for (const { verdict } of [...verdicts_, ...legacy]) {
    const key = known(LEDGER_VERDICTS, verdict);
    verdicts[key] = (verdicts[key] ?? 0) + 1;
  }
  const median = (sorted: number[]) => {
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
  };
  const reviewSlots = [...times.entries()]
    .map(([slot, ms]) => {
      const sorted = ms.sort((a, b) => a - b);
      return { slot, count: sorted.length, medianMs: median(sorted), p90Ms: quantile(sorted, 0.9) };
    })
    .sort((a, b) => a.slot.localeCompare(b.slot));
  if (allTimes.length) {
    const sorted = allTimes.sort((a, b) => a - b);
    review.reviewers = { count: sorted.length, medianMs: median(sorted), p90Ms: quantile(sorted, 0.9) };
  }
  return {
    aggregate: {
      from: new Date(from).toISOString(), to: new Date(now).toISOString(), malformed, completedAttempts: completed.length, withoutVerdict, verdicts, limitSwitches: null, reviewSlots, supersededChains: superseded,
      resolves, resolveFailures, maintenanceMinor: maintenanceCounts(rows, from, now),
    },
    review,
  };
}

/**
 * 소유 밖 보고 줄 중 시각이 기간 안인 것. 보고가 한 번도 없으면 파일이 없으니 0이다.
 * 그 밖의 읽기 실패나, JSON이 깨졌거나 시각을 읽을 수 없는 줄이 하나라도 있으면 기간에 넣을 수 없으니 null(미측정)이다.
 */
async function countOwnershipOutside(agentDir: string, from: number, now: number): Promise<number | null> {
  let text: string;
  try {
    text = await readFile(join(agentDir, "ownership-outside.jsonl"), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? 0 : null;
  }
  let count = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let ts: unknown;
    try {
      ts = (JSON.parse(line) as { ts?: unknown })?.ts;
    } catch {
      return null;
    }
    const t = typeof ts === "string" ? Date.parse(ts) : NaN;
    if (!Number.isFinite(t)) return null;
    if (t >= from && t <= now) count++;
  }
  return count;
}
