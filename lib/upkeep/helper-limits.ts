/**
 * 야간 묶음에 싣는 도우미 도구(draft, skim, consult, lab_preflight)의 한도 복구 집계(최근 7일, 비식별 정수만).
 * HANDOFF 「보조 도구 한도 복구 실사용 관찰」의 닫는 조건: 한 세션 안에서 도우미가 한도 냉각 중인 모델을 다시 부르지 않는다.
 * 규칙은 doc/history/2026/11/19-upkeep-overdue-14/evidence/routing/measure-sessions.py.txt의 M3와 같다. 결과 본문의 줄
 * `<모델> (실패|건너뜀)[:：] <사유>`를 읽어 사유가 한도(429·usage limit·한도·RESOURCE_EXHAUSTED·限额·冷却)이면 한도 실패로 본다.
 * 같은 세션에서 같은 모델이 한도 실패를 또 내면 되부름 위반으로 세되, 그 사이에 `session_exit` 기록(서버 재시작·세션 종료)이 있으면 세지 않는다.
 * 도우미는 bash 안의 명령으로도 불린다. 이때 호출 수는 `details.toolCommands`로, 실패 줄은 그 bash 출력으로 센다. 출력을 파일로 돌렸으면 실패 줄이 빠진다.
 * 모델 이름·세션 id·경로·본문은 읽기만 하고 싣지 않는다.
 */
import { closeSync, constants, createReadStream, fstatSync, openSync, statSync } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { createInterface } from "node:readline";

const DAY_MS = 86_400_000;
export const HELPER_LIMIT_WINDOW_DAYS = 7;
/** 파일 수정 시각으로 오래된 세션을 거르되, 복원·시계 보정으로 수정 시각이 기록보다 조금 늦게 밀린 파일을 놓치지 않게 1일 여유를 둔다. 기록 시각이 기간 안인지는 항목마다 다시 본다. */
const MTIME_MARGIN_MS = DAY_MS;
export const HELPER_TOOLS: readonly string[] = ["draft", "skim", "consult", "lab_preflight"];

export interface HelperLimitExport {
  from: string;
  to: string;
  /** 기간 안 도우미 도구 결과 수 */
  results: number;
  /** 한도 실패 줄이 하나라도 있는 결과 수 */
  withLimitFailure: number;
  /** 한도 실패 줄 수 */
  limitFailures: number;
  /** 「건너뜀」 줄 수(한도 냉각 중이라 부르지 않은 것을 포함한다) */
  skipped: number;
  /** 같은 세션에서 같은 모델이 session_exit 없이 한도 실패를 또 낸 수 */
  repeats: number;
}

const LINE = /^([\p{L}\p{N}_\-./:]+) (실패|건너뜀)[:：]\s*(.*)$/gmu;
/** M3 `kind()`와 같다(대소문자 구분). */
export const isLimitDetail = (detail: string): boolean => /429|限额|usage limit|한도|RESOURCE_EXHAUSTED|冷却/.test(detail);

export type HelperLine = { model: string; kind: "실패" | "건너뜀"; limit: boolean };
export function helperLines(text: string): HelperLine[] {
  const out: HelperLine[] = [];
  for (const m of text.matchAll(LINE)) out.push({ model: m[1]!, kind: m[2] as HelperLine["kind"], limit: isLimitDetail(m[3]!) });
  return out;
}

/** 결과 하나에 담긴 도우미 실행 수. 도움말만 본 명령은 모델을 부르지 않으므로 빼고, 도우미를 실행하지 않은 bash는 0이다. */
function helperRuns(m: { toolName?: unknown; details?: { toolCommands?: unknown } }): number {
  if (m.toolName !== "bash") return HELPER_TOOLS.includes(String(m.toolName)) ? 1 : 0;
  const commands = m.details?.toolCommands;
  if (!Array.isArray(commands)) return 0;
  return commands.filter((c: { tool?: unknown; mode?: unknown } | null) => c?.mode === "execute" && HELPER_TOOLS.includes(String(c.tool))).length;
}

async function sessionFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (d: string) => {
    for (const entry of await readdir(d, { withFileTypes: true })) { // 읽지 못하면 던진다: 일부만 센 집계를 싣지 않는다
      const path = join(d, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(path);
    }
  };
  await walk(dir);
  return files;
}

/** ISO 문자열이나 밀리초 숫자를 마이크로초 시각으로 바꾼다(M3의 datetime은 마이크로초까지 가른다). 읽을 수 없으면 NaN. */
function micros(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? Math.round(value * 1000) : NaN;
  if (typeof value !== "string") return NaN;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return NaN;
  const frac = /\.(\d+)/.exec(value)?.[1];
  return Math.floor(ms / 1000) * 1_000_000 + (frac ? Number(frac.padEnd(6, "0").slice(0, 6)) : 0);
}

const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((c) => (c && typeof (c as { text?: unknown }).text === "string" ? (c as { text: string }).text : "")).join(" ") : "";

/** 세션 기록을 읽지 못하면 null(미측정). 도우미 결과가 없으면 모두 0인 집계다. */
export async function collectHelperLimits(sessionsDir: string, now: number, hooks: { beforeOpen?: (path: string) => void; afterOpen?: (path: string) => void } = {}): Promise<HelperLimitExport | null> {
  const from = now - HELPER_LIMIT_WINDOW_DAYS * DAY_MS;
  let files: string[];
  try {
    files = await sessionFiles(sessionsDir);
  } catch {
    return null;
  }
  let root: string;
  try {
    root = await realpath(sessionsDir);
  } catch {
    return null;
  }
  const seen = new Set<string>();
  let results = 0, withLimitFailure = 0, limitFailures = 0, skipped = 0, repeats = 0;
  /** 세션 파일마다의 한도 실패(마이크로초 시각, 모델). 되부름은 모든 파일의 session_exit를 모은 뒤 가른다(M3의 공통 재시작 목록과 같다). */
  const sessions: { at: number; models: string[] }[][] = [];
  const exits: number[] = [];
  try {
    for (const path of files.sort()) {
      const failures: { at: number; models: string[] }[] = [];
      const fileExits: number[] = [];
      const localSeen = new Set<string>();
      let fResults = 0, fWith = 0, fLimit = 0, fSkipped = 0;
      let parsed = 0, broken = 0, brokenMid = false, physical = 0, header = false;
      hooks.beforeOpen?.(path);
      // 목록을 만든 뒤 파일이 심볼릭 링크나 FIFO로 바뀌어도 읽지 않는다: 링크는 열지 않고(O_NOFOLLOW), 연 뒤 일반 파일인지 fd로 확인한다.
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let inside = false, old = false;
      try {
        const info = fstatSync(fd);
        hooks.afterOpen?.(path);
        // 경로가 아니라 열린 파일을 확인한다: 경로의 실제 위치가 세션 폴더 안이고 그 파일이 fd와 같은 inode여야 한다. 수정 시각도 fd에서 읽는다.
        const real = await realpath(path);
        const at = statSync(real);
        inside = info.isFile() && real.startsWith(root + sep) && at.dev === info.dev && at.ino === info.ino;
        old = info.mtimeMs < from - MTIME_MARGIN_MS;
      } catch {
        inside = false;
      } finally {
        if (!inside || old) closeSync(fd);
      }
      if (!inside) return null;
      if (old) continue;
      const lines = createInterface({ input: createReadStream(path, { fd, encoding: "utf8" }), crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          physical++;
          // M3는 앞 네 줄(빈 줄 포함) 안에 세션 머리가 없는 파일을 세션으로 읽지 않는다: 더 읽지 않고 이 파일은 건너뛴다(깨진 줄도 이 파일 몫이 아니다).
          if (physical > 4 && !header) break;
          if (!line.trim()) continue;
          if (broken > 0) brokenMid = true; // 깨진 줄 뒤에 줄이 더 있으면 끝에서 잘린 것이 아니다
          let e: { type?: string; id?: unknown; customType?: string; timestamp?: unknown; message?: { role?: string; toolName?: unknown; toolCallId?: unknown; content?: unknown; details?: { toolCommands?: unknown }; timestamp?: unknown } };
          try { e = JSON.parse(line.charCodeAt(0) === 0xfeff ? line.slice(1) : line); parsed++; } catch { broken++; continue; }
          if (e?.type === "session" && physical <= 4) header = true;
          if (e?.type === "custom" && e.customType === "session_exit") {
            const at = micros(e.timestamp);
            if (Number.isFinite(at)) fileExits.push(at);
            continue;
          }
          const m = e?.type === "message" ? e.message : undefined;
          if (m?.role !== "toolResult") continue;
          const runs = helperRuns(m);
          if (!runs) continue;
          // M3처럼 항목 시각이 없으면 메시지 시각을 쓴다.
          const stamp = e.timestamp ?? m.timestamp;
          const at = micros(stamp);
          if (!Number.isFinite(at) || at / 1000 < from || at / 1000 > now) continue;
          // fork·fixture 세션은 원본 entry를 그대로 복사하므로 같은 id+시각은 한 번만 센다.
          if (e.id || m.toolCallId) {
            const key = `${String(e.id ?? "")}:${String(stamp)}:${String(m.toolCallId ?? "")}`;
            if (seen.has(key) || localSeen.has(key)) continue;
            localSeen.add(key);
          }
          fResults += runs;
          let limited = false;
          const models: string[] = [];
          for (const l of helperLines(textOf(m.content))) {
            if (l.kind === "건너뜀") { fSkipped++; continue; }
            if (!l.limit) continue;
            limited = true;
            fLimit++;
            models.push(l.model);
          }
          if (limited) fWith++;
          if (models.length) failures.push({ at, models });
        }
      } finally {
        lines.close();
      }
      // 읽을 수 있는 줄이 하나도 없는 파일은 기간 안 결과가 있었는지 알 수 없다: 집계 전체를 미측정으로 둔다.
      // 머리만 읽히고 중간 줄이 깨진 파일도 같다(마지막 줄 하나가 쓰는 중이라 잘린 것은 정상이다).
      // 머리가 없는 파일은 세션이 아니므로 깨진 줄도 따지지 않는다.
      if (!header) {
        if (broken > 0 && parsed === 0) return null; // 한 줄도 읽을 수 없는 파일은 세션 머리가 있었는지 알 수 없다
        continue;
      }
      if (broken > 0 && (parsed === 0 || brokenMid)) return null;
      for (const key of localSeen) seen.add(key);
      results += fResults; withLimitFailure += fWith; limitFailures += fLimit; skipped += fSkipped;
      sessions.push(failures);
      for (const x of fileExits) exits.push(x);
    }
  } catch {
    return null;
  }
  // 되부름: 같은 세션에서 같은 모델의 앞 한도 실패 시각 pv와 이번 시각 ts 사이에 pv < exit < ts인 session_exit가 없을 때만(경계는 사이가 아니다).
  for (const failures of sessions) {
    const last = new Map<string, number>();
    for (const ev of failures.sort((a, b) => a.at - b.at)) {
      for (const model of ev.models) {
        const pv = last.get(model);
        if (pv !== undefined && !exits.some((x) => pv < x && x < ev.at)) repeats++;
        last.set(model, ev.at);
      }
    }
  }
  return { from: new Date(from).toISOString(), to: new Date(now).toISOString(), results, withLimitFailure, limitFailures, skipped, repeats };
}
