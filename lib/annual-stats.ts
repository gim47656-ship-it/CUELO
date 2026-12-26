import { Database } from "bun:sqlite";
import { stat } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { setImmediate as yieldLoop } from "node:timers/promises";

/**
 * 코어 sync가 끝나며 체크포인트 후 WAL을 지우는 순간처럼 다른 프로세스가 DB를 잠근 동안 읽기 전용
 * 연결은 대기 설정이 없으면 곧바로 SQLITE_BUSY로 실패한다. 코어 리더(`readDailyActivity`)와 같은 시간만 기다린다.
 */
const STATS_BUSY_TIMEOUT_MS = 5000;

export async function openStatsDb(): Promise<Database | null> {
  const path = join(homedir(), ".omp", "stats.db");
  try {
    await stat(path);
  } catch {
    return null;
  }
  const db = new Database(path, { readonly: true });
  db.run(`PRAGMA busy_timeout = ${STATS_BUSY_TIMEOUT_MS}`);
  return db;
}

/**
 * 최상위 transcript는 `<폴더>/<ts>_<sessionId>.jsonl`(예: `2026-09-14T11-34-03-224Z_01a0…`)
 * 이고 SubAgent transcript는 `<폴더>/<ts>_<sessionId>/<역할명>.jsonl`이다. 둘 다
 * `user_messages`에 행을 남기므로(자식에게는 브리프가 사용자 메시지다) 구성 비교에서
 * 자식을 독립 세션으로 세지 않으려면 basename이 `_<sessionId>`로 끝나는지 봐야 한다.
 * `resolveParentSessionFile`의 suffix 규칙과 같은 판정이다. 자식 이름은 `tasks[].name`
 * (CamelCase) 또는 `__advisor`라 이 모양이 되지 않는다.
 */
export const PARENT_TRANSCRIPT_RE =
  /_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i;

const start = Date.parse("2026-01-01T00:00:00+09:00");
const kst = 9 * 3600000;

export async function summarize(now: number) {
  const db = await openStatsDb();
  if (!db) throw new Error("Stats unavailable");
  try {
    const days: Record<string, number> = {};
    const hours = Array<number>(24).fill(0);
    const sessions = new Map<string, number>();
    let prompts = 0, maxPrompts = 0;
    // Child briefs are also user_messages. Count only top-level conversations.
    const users = db.query<{ session_file: string; timestamp: number }, [number, number]>(
      "SELECT session_file, timestamp FROM user_messages WHERE timestamp BETWEEN ? AND ?",
    );
    for (const { session_file, timestamp } of users.iterate(start, now)) {
      if (!PARENT_TRANSCRIPT_RE.test(session_file)) continue;
      const time = new Date(timestamp + kst);
      const day = time.toISOString().slice(0, 10);
      days[day] = (days[day] ?? 0) + 1;
      hours[time.getUTCHours()]++;
      prompts++;
      const count = (sessions.get(session_file) ?? 0) + 1;
      sessions.set(session_file, count);
      maxPrompts = Math.max(maxPrompts, count);
    }

    const models = new Map<string, { name: string; months: number[]; tokens: number }>();
    // Scan in batches so a year of replies doesn't stall interactive requests.
    const agents = new Set<string>();
    let tokens = 0, agentTokens = 0;
    type Row = { session_file: string; timestamp: number; model: string; reply: number; agent_type: string; total_tokens: number };
    const replies = db.query<Row, [number, number]>(
      `SELECT session_file, timestamp, agent_type, total_tokens,
              COALESCE(NULLIF(model, ''), '모델 미기록') AS model, purpose IS NULL AND stop_reason NOT IN ('error', 'aborted') AS reply
       FROM messages NOT INDEXED WHERE timestamp BETWEEN ? AND ?`,
    );
    let rows = 0;
    let yieldAt = performance.now() + 45;
    for (const { session_file, timestamp, model, reply, agent_type, total_tokens } of replies.iterate(start, now)) {
      if (++rows % 2048 === 0 && performance.now() >= yieldAt) {
        await yieldLoop();
        yieldAt = performance.now() + 45;
      }
      // The usage total already includes cache reads and writes. Also count billed auxiliary calls.
      tokens += total_tokens;
      if (agent_type === "subagent") {
        agents.add(session_file);
        agentTokens += total_tokens;
      }
      if (!reply && !total_tokens) continue;
      let data = models.get(model);
      if (!data) {
        data = { name: model, months: Array<number>(12).fill(0), tokens: 0 };
        models.set(model, data);
      }
      data.tokens += total_tokens;
      if (reply) data.months[new Date(timestamp + kst).getUTCMonth()]++;
    }
    return { source: hostname(), at: now, prompts, sessions: sessions.size, maxPrompts, hours, days,
      agents: agents.size, tokens, agentTokens,
      models: [...models.values()] };
  } finally {
    db.close();
  }
}
