/**
 * 야간 묶음에 싣는 날짜별 캐시 장부 끊김 집계(비식별 정수만). HANDOFF의 「캐시 장부 보조 요청 분리(0.10.300)」 항목은
 * 설치 전후로 Anthropic 장부의 번역 끼어들기 끊김(앞뒤 요청 중 한쪽에만 `[한국어 번역]`이 있는 끊김)이 사라졌는지를 본다.
 * 집 PC 자료가 두 번 빠져 미측정으로 남아(11-18, 11-25 점검) 클라우드가 PC 묶음으로 판정하도록 둔다(2026-11-26 야간).
 * 날짜는 UTC이고 창은 모델 오류 집계와 같은 오늘을 포함한 UTC 14일이다.
 */

import { readFile } from "node:fs/promises";
import { modelErrorFrom, parseLines, utcDay } from "./model-errors";

const BREAK_TYPE = "prompt-prefix-break";
const NEEDLE = Buffer.from(`"${BREAK_TYPE}"`);
const TRANSLATION = "[한국어 번역]";

/**
 * 끊김 원인을 가르는 비식별 분류(2026-12-06 야간). 집 PC 끊김이 하루 10건 안팎에서 12-04 798건, 12-05 2,696건으로 늘었는데
 * 날짜별 건수만으로는 머리(시스템·도구) 변경인지, 재시작 직후인지, 앞쪽 메시지가 바뀐 것인지 가를 수 없었다.
 * 모델 이름과 메시지 역할은 카탈로그와 프로토콜 값이라 사람이나 세션을 가리키지 않는다. 발췌 본문은 싣지 않는다.
 */
export interface PrefixBreakSplit {
  /** 바뀐 곳이 시스템·도구 머리인 끊김 */
  head: number;
  /** 재시작 뒤 첫 요청을 종료 때 지문과 비교한 끊김 */
  restart: number;
  /** 바뀐 첫 메시지가 0~2번인 끊김(첫 사용자 메시지 근처) */
  early: number;
  /** 끊김마다 다시 써야 했던 글자 수 합 */
  lostChars: number;
  /** 모델별 끊김 수. 모델이 없는 기록은 세지 않는다 */
  models: Record<string, number>;
  /** 바뀐 첫 메시지의 역할별 끊김 수. 머리 끊김과 역할이 없는 기록은 세지 않는다 */
  roles: Record<string, number>;
}

export interface PrefixBreakDay {
  day: string;
  /** Anthropic 요청의 장부 끊김 기록 수 */
  anthropic: number;
  /** 그중 앞뒤 발췌의 한쪽에만 번역 표시가 있는 끊김 */
  translation: number;
  /** 분류. 이 필드를 싣기 전 판의 묶음에는 없다(미측정). */
  split?: PrefixBreakSplit;
}

/** `from`(창 첫날 UTC 0시)~`to`(집계 시각). 싣지 않은 날은 모두 0이다. `partial`이면 세션 기록 일부를 읽지 못했다. */
export interface PrefixBreakExport {
  from: string;
  to: string;
  partial: boolean;
  days: PrefixBreakDay[];
}

type BreakEntry = {
  type?: string; id?: string; timestamp?: string; customType?: string;
  data?: { wire?: unknown; prev?: unknown; cur?: unknown; index?: unknown; restart?: unknown; model?: unknown; role?: unknown; lostChars?: unknown };
};

/**
 * 모델·역할 이름은 싣기 전에 고정된 목록으로 접는다. 역할은 프로토콜 값 셋만 두고, 모델은 날짜 꼬리(`-20250929` 등)를 뗀 이름이
 * 아래 공개 모델 목록에 있을 때만 그대로 둔다. 나머지(별칭, 사용자가 붙인 이름, 식별자 모양, 목록에 아직 없는 새 모델)는 `other`다.
 * 철자나 숫자 모양만 보는 규칙은 `claude-opus-09-73` 같은 개인 별칭을 그대로 내보낸다. 새 모델을 따로 세려면 목록에 더한다.
 */
export const BREAK_OTHER = "other";
export const BREAK_ROLES: readonly string[] = ["user", "assistant", "system"];
const BREAK_MODELS: ReadonlySet<string> = new Set(
  ["opus", "sonnet", "haiku"].flatMap((family) => ["4", "4-1", "4-5", "4-6", "5", "5-5"].map((version) => `claude-${family}-${version}`)),
);
/** 하루 분류의 모델·역할 이름 수 상한(`other` 포함). 고정 목록으로 접으니 PC 집계는 넘지 않고, 클라우드는 넘는 표를 틀린 모양으로 본다. */
export const BREAK_LABEL_LIMIT = 20;

export function breakModelLabel(value: string): string {
  const name = value.replace(/-\d{8}$/, "");
  return BREAK_MODELS.has(name) ? name : BREAK_OTHER;
}
export const breakRoleLabel = (value: string): string => (BREAK_ROLES.includes(value) ? value : BREAK_OTHER);

function bump(map: Record<string, number>, key: unknown, label: (value: string) => string): void {
  if (typeof key !== "string") return;
  const name = label(key);
  map[name] = (map[name] ?? 0) + 1;
}

/**
 * `files`는 원본이 먼저 오도록 정렬된 세션 파일이다. fork나 하위 세션 사본에 같은 기록(id와 시각)이 있으면 한 번만 센다.
 * 읽지 못한 파일이나, 끊김 기록 이름이 든 파일의 깨진 줄이 있으면 `partial`이다(모델 오류 집계와 같은 사전 거르기). 모두 0인 날은 싣지 않는다.
 */
export async function collectPrefixBreaks(files: readonly { path: string }[], now: number, partialScan = false): Promise<PrefixBreakExport> {
  const from = modelErrorFrom(now);
  const seen = new Set<string>();
  const byDay = new Map<string, PrefixBreakDay>();
  // 다시 쓴 글자 합이 안전한 정수를 넘은 날. 그날은 정확하지 않은 합을 싣지 않고 분류 전체를 뺀다(미측정).
  const overflow = new Set<string>();
  let partial = partialScan;
  for (const { path } of files) {
    let raw: Buffer;
    try {
      raw = await readFile(path);
    } catch {
      partial = true;
      continue;
    }
    if (!raw.includes(NEEDLE)) continue;
    const { entries, malformed } = parseLines<BreakEntry>(raw.toString("utf8"));
    partial ||= malformed;
    entries.forEach((entry, index) => {
      if (entry.type !== "custom" || entry.customType !== BREAK_TYPE || entry.data?.wire !== "anthropic") return;
      const time = Date.parse(entry.timestamp ?? "");
      if (!Number.isFinite(time) || time < from || time > now) return;
      const key = entry.id ? `${entry.id}:${entry.timestamp}` : `${path}#${index}`;
      if (seen.has(key)) return;
      seen.add(key);
      const day = utcDay(time);
      let counts = byDay.get(day);
      if (!counts) byDay.set(day, (counts = { day, anthropic: 0, translation: 0, split: { head: 0, restart: 0, early: 0, lostChars: 0, models: Object.create(null), roles: Object.create(null) } }));
      counts.anthropic++;
      const { prev, cur, index: at, restart, model, role, lostChars } = entry.data;
      if ((typeof prev === "string" && prev.includes(TRANSLATION)) !== (typeof cur === "string" && cur.includes(TRANSLATION))) counts.translation++;
      const split = counts.split!;
      if (at === "head") split.head++;
      else if (typeof at === "number" && Number.isInteger(at) && at >= 0 && at <= 2) split.early++;
      if (restart === true) split.restart++;
      if (typeof lostChars === "number" && Number.isSafeInteger(lostChars) && lostChars > 0) {
        if (Number.isSafeInteger(split.lostChars + lostChars)) split.lostChars += lostChars;
        else overflow.add(day);
      }
      bump(split.models, model, breakModelLabel);
      if (at !== "head") bump(split.roles, role, breakRoleLabel);
    });
  }
  // 이름은 고정 목록(모델 18개, 역할 3개)과 `other`뿐이라 하루 이름 수가 BREAK_LABEL_LIMIT를 넘지 않는다.
  const days = [...byDay.values()]
    .sort((a, b) => a.day.localeCompare(b.day))
    .map((day) => (overflow.has(day.day) ? { day: day.day, anthropic: day.anthropic, translation: day.translation } : day));
  return { from: new Date(from).toISOString(), to: new Date(now).toISOString(), partial, days };
}
