/**
 * 야간 묶음에 싣는 「새 Main 세션의 첫 Claude 계정이 그때 주간 최저였나」 집계(최근 7일, 비식별 정수만).
 * 규칙(0.10.316): 새 세션은 주간(7d) 사용률이 가장 낮은 계정으로 시작하고, 5시간 사용률 85% 이상은 뒤로, 미측정은 맨 뒤로 보낸다.
 * 세션 기록의 첫 Anthropic 응답 `credentialId`를 `agent.db`의 `auth_credentials.identity_key`(이메일)로 계정에 잇고, 시작 시각 직전의
 * `usage_history` 표본으로 계정별 주간 사용률을 읽어 견준다. 이메일·credentialId·세션 id·경로는 읽기만 하고 싣지 않는다.
 * 동률은 `auth.accountPolicies` 우선순위로 갈리는데 그 순서는 기록에 없어 판정하지 않는다. 한도로 막힌(exhausted·사용률 100%)
 * 계정은 후보에서 뺀다. 판정 못 하는 세션(계정 미식별, 직전 표본 없음·만료, 동률, 막힌 계정에서 시작)은 `undecidable`이다.
 */
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import { Database } from "bun:sqlite";

const DAY_MS = 86_400_000;
export const ACCOUNT_START_WINDOW_DAYS = 7;
/** 표본이 직전 기록이어도 리셋 시각이 없으면 이 시간 안의 것만 쓴다. */
const SAMPLE_MAX_AGE_MS = 6 * 3_600_000;
/** 시작 시각보다 이만큼 앞선 표본까지만 후보 계정으로 본다. */
const CANDIDATE_LOOKBACK_MS = 14 * DAY_MS;
const FIVE_HOUR_LAST = 0.85;

export interface AccountStartExport {
  from: string;
  to: string;
  /** 기간 안에 만들어진 새 Main(최상위) 세션 수. Anthropic 응답이 없는 것(`withoutClaude`)도 들어 있다 */
  sessions: number;
  /** 시작 때 주간 최저(또는 동률) 후보보다 뒤 순위 계정으로 시작한 수 */
  notLowest: number;
  /** 계정 미식별, 시작 직전 표본 없음·만료, 막힌 계정 시작이라 판정하지 못한 수 */
  undecidable: number;
  /** 그중 Anthropic 응답이 없어 판정 대상이 아닌 수 */
  withoutClaude: number;
}

type Sample = { at: number; fraction: number | null; status: string; resetsAt: number | null };
/** SDK 계정 식별: 이메일과 조직을 함께 쓴다(같은 이메일의 다른 조직 좌석은 다른 계정). `oauth|account:..|email:..|org:..`와 `email:..|org:..` 둘 다 받는다. */
const identityOf = (text: unknown): string | null => {
  if (typeof text !== "string") return null;
  const email = /(?:^|\|)email:([^|]+)/.exec(text);
  if (!email) return null;
  const org = /(?:^|\|)org:([^|]+)/.exec(text);
  return `${email[1]!.toLowerCase()}${org ? `|${org[1]}` : ""}`;
};

async function topLevelSessionFiles(dir: string, from: number): Promise<string[]> {
  const files: string[] = [];
  const walk = async (d: string) => {
    const entries = await readdir(d, { withFileTypes: true }); // 읽지 못하면 던진다: 일부만 센 집계를 싣지 않는다
    for (const entry of entries) {
      const path = join(d, entry.name);
      if (entry.isDirectory()) {
        // 하위 세션(Maker 등)은 `<세션 디렉터리>/<cwd>/<파일>`보다 깊다.
        if (relative(dir, path).split(sep).length < 2) await walk(path);
      } else if (entry.name.endsWith(".jsonl")) {
        if ((await stat(path)).mtimeMs >= from) files.push(path);
      }
    }
  };
  await walk(dir);
  return files;
}

/** 세션 파일에서 생성 시각·id와 첫 Anthropic 응답(시각, credentialId)을 읽는다. 첫 응답까지만 읽는다. */
async function readStart(path: string): Promise<{ id: string; created: number; first: { credentialId: number | null; model: string | null } | null } | null> {
  let id = "", created = NaN;
  const lines = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      let e: { type?: string; id?: unknown; timestamp?: unknown; message?: { role?: string; provider?: string; model?: unknown; credentialId?: unknown; timestamp?: unknown } } | null;
      try {
        e = JSON.parse(line.charCodeAt(0) === 0xfeff ? line.slice(1) : line);
      } catch {
        // 읽을 수 없는 줄 뒤에 응답이 있었는지 알 수 없다: 첫 응답을 식별하지 못한 것으로 둔다.
        if (id && Number.isFinite(created)) return { id, created, first: { credentialId: null, model: null } };
        // 세션 머리를 읽기 전에 깨진 줄이면 이 세션이 기간 안인지 알 수 없다: 집계 전체를 미측정으로 둔다.
        throw new Error("unreadable session header");
      }
      if (e?.type === "session") {
        id = String(e.id ?? "");
        created = Date.parse(String(e.timestamp ?? ""));
        // 머리는 읽히는데 id나 시각을 못 쓰면 기간 안 세션인지 알 수 없다: 집계 전체를 미측정으로 둔다.
        if (!id || !Number.isFinite(created)) throw new Error("unusable session header");
      } else if (e?.type === "message" && e.message?.role === "assistant" && e.message.provider === "anthropic") {
        if (!id || !Number.isFinite(created)) throw new Error("unreadable session header");
        return { id, created, first: { credentialId: Number.isSafeInteger(e.message.credentialId) ? (e.message.credentialId as number) : null, model: typeof e.message.model === "string" ? e.message.model.toLowerCase() : null } };
      }
    }
  } finally {
    lines.close();
  }
  return id && Number.isFinite(created) ? { id, created, first: null } : null;
}

/** 직전 표본이 시각 t에 유효하면 그것, 아니면 null. samples는 시각 오름차순. */
function sampleAt(samples: Sample[] | undefined, t: number): Sample | null {
  let best: Sample | null = null;
  for (const s of samples ?? []) {
    if (s.at > t) break;
    best = s;
  }
  if (!best) return null;
  if (best.resetsAt !== null ? best.resetsAt <= t : t - best.at > SAMPLE_MAX_AGE_MS) return null;
  return best;
}

type Credential = { identity: string; disabled: boolean; created: number | null; updated: number | null };
/** 시각 t에 후보였는지: 있었다/없었다/모른다(행이 없음). 행은 초 단위 시각을 쓴다. */
function eligibleAt(rows: Credential[] | undefined, t: number): "yes" | "no" | "unknown" {
  if (!rows?.length) return "unknown";
  const live = rows.some((r) => (r.created === null || r.created * 1000 <= t) && (!r.disabled || (r.updated !== null && r.updated * 1000 > t)));
  return live ? "yes" : "no";
}

/** usage 이력이나 세션 기록을 못 읽거나 기간 안 Anthropic 사용 표본이 하나도 없으면 null(미측정). */
export async function collectAccountStart(agentDir: string, sessionsDir: string, now: number): Promise<AccountStartExport | null> {
  const from = now - ACCOUNT_START_WINDOW_DAYS * DAY_MS;
  const week = new Map<string, Sample[]>(), fiveHour = new Map<string, Sample[]>();
  /** 모델 한도 주간 표본: 계정 → 등급(opus 등) → 표본 */
  const scoped = new Map<string, Map<string, Sample[]>>();
  const credentialIdentity = new Map<number, string>();
  const byIdentity = new Map<string, Credential[]>();
  let db: Database | null = null;
  try {
    db = new Database(join(agentDir, "agent.db"), { readonly: true });
    const rows = db.query("select recorded_at a, account_key k, limit_id l, used_fraction f, status s, resets_at r from usage_history where provider='anthropic' and (limit_id like 'anthropic:7d%' or limit_id = 'anthropic:5h') and recorded_at>=? and recorded_at<=? order by recorded_at, id").all(from - CANDIDATE_LOOKBACK_MS, now) as { a: number; k: string; l: string; f: number | null; s: string | null; r: number | null }[];
    for (const r of rows) {
      const id = identityOf(r.k) ?? identityOf(`email:${r.k}`);
      if (!id) continue;
      const sample: Sample = { at: r.a, fraction: typeof r.f === "number" ? r.f : null, status: r.s ?? "", resetsAt: typeof r.r === "number" ? r.r : null };
      const push = (map: Map<string, Sample[]>) => (map.get(id) ?? map.set(id, []).get(id)!).push(sample);
      if (r.l === "anthropic:7d") push(week);
      else if (r.l === "anthropic:5h") push(fiveHour);
      else if (r.l.startsWith("anthropic:7d:")) {
        const tiers = scoped.get(id) ?? scoped.set(id, new Map()).get(id)!;
        const tier = r.l.slice("anthropic:7d:".length);
        (tiers.get(tier) ?? tiers.set(tier, []).get(tier)!).push(sample);
      }
    }
    const cols = new Set((db.query("pragma table_info(auth_credentials)").all() as { name: string }[]).map((c) => c.name));
    const extra = ["disabled_cause", "created_at", "updated_at"].map((c) => (cols.has(c) ? c : `null ${c}`)).join(", ");
    for (const c of db.query(`select id, identity_key k, ${extra} from auth_credentials where provider='anthropic'`).all() as { id: number; k: string | null; disabled_cause: string | null; created_at: number | null; updated_at: number | null }[]) {
      const identity = identityOf(c.k);
      if (!identity) continue;
      credentialIdentity.set(c.id, identity);
      const row: Credential = { identity, disabled: c.disabled_cause !== null && c.disabled_cause !== undefined, created: typeof c.created_at === "number" ? c.created_at : null, updated: typeof c.updated_at === "number" ? c.updated_at : null };
      (byIdentity.get(identity) ?? byIdentity.set(identity, []).get(identity)!).push(row);
    }
  } catch {
    return null;
  } finally {
    db?.close();
  }
  if (!week.size) return null;

  let files: string[];
  try {
    files = await topLevelSessionFiles(sessionsDir, from);
  } catch {
    return null;
  }
  const starts = [];
  try {
    for (const path of files) starts.push(await readStart(path));
  } catch {
    return null;
  }
  const hasScoped = scoped.size > 0;
  const seen = new Set<string>();
  let sessions = 0, notLowest = 0, undecidable = 0, withoutClaude = 0;
  for (const start of starts) {
    if (!start || start.created < from || start.created > now || seen.has(start.id)) continue;
    seen.add(start.id);
    sessions++;
    if (!start.first) {
      withoutClaude++;
      continue;
    }
    const t = start.created; // 선택은 세션 시작 때 이뤄진다(첫 응답 시각이 아니다)
    const model = start.first.model;
    // 모델 한도가 기록에 있는데 시작 모델을 모르면 적용되는 주간 값을 정할 수 없다.
    if (hasScoped && model === null) {
      undecidable++;
      continue;
    }
    const chosen = start.first.credentialId === null ? undefined : credentialIdentity.get(start.first.credentialId);
    // 실제 선택기와 같이 공유 주간과 그 모델에 적용되는 주간 한도 중 가장 큰 사용률로 견준다.
    const rank = (id: string) => {
      const w = sampleAt(week.get(id), t);
      if (!w || w.fraction === null) return null;
      let weekly = w.fraction, blocked = w.status === "exhausted" || w.fraction >= 1;
      for (const [tier, samples] of scoped.get(id) ?? []) {
        if (!model!.includes(tier.toLowerCase())) continue;
        const m = sampleAt(samples, t);
        if (!m || m.fraction === null) return null;
        weekly = Math.max(weekly, m.fraction);
        blocked ||= m.status === "exhausted" || m.fraction >= 1;
      }
      const f = sampleAt(fiveHour.get(id), t);
      const fraction = f?.fraction ?? null;
      blocked ||= f?.status === "exhausted" || (fraction ?? 0) >= 1;
      return { blocked, tier: fraction === null ? null : fraction >= FIVE_HOUR_LAST ? 1 : 0, week: weekly };
    };
    const mine = chosen ? rank(chosen) : null;
    if (!mine || mine.blocked || mine.tier === null) {
      undecidable++;
      continue;
    }
    // 시작 때 후보가 아니던 계정(그 전에 끄거나 지운 것, 그 뒤에 만든 것)은 뺀다. 인증 행이 아예 없는 계정은 그때 선택지였는지
    // 알 수 없어, 더 나을 수 있으면 판정하지 않는다. 동률이나 5시간 표본 없음으로 순서를 확정할 수 없는 경쟁 계정이 있고
    // 확정된 더 나은 계정이 없으면 판정하지 않는다.
    let better = false, uncertain = false;
    for (const id of week.keys()) {
      if (id === chosen) continue;
      const status = eligibleAt(byIdentity.get(id), t);
      if (status === "no") continue;
      const other = rank(id);
      if (!other || other.blocked) continue;
      if (status === "unknown") {
        if (other.tier === null ? mine.tier === 1 || other.week <= mine.week : other.tier < mine.tier || (other.tier === mine.tier && other.week <= mine.week)) uncertain = true;
        continue;
      }
      if (other.tier === null) {
        if (mine.tier === 1 || other.week <= mine.week) uncertain = true;
      } else if (other.tier < mine.tier || (other.tier === mine.tier && other.week < mine.week)) better = true;
      else if (other.tier === mine.tier && other.week === mine.week) uncertain = true;
    }
    if (better) notLowest++;
    else if (uncertain) undecidable++;
  }
  return { from: new Date(from).toISOString(), to: new Date(now).toISOString(), sessions, notLowest, undecidable, withoutClaude };
}
