/**
 * 보수 점검 「안정 기준 대비」의 세션 기록 기반 관찰값(2026-12-07): 사용자 요청 판별, Terra 1차 검토 후보 반영, 발주 계획 보류의 Simplify 반영.
 * 네이티브 리더(`native/upkeep-reader`)는 성공한 bash·task 결과 본문을 버리므로, 이 값들은 도구 호출 인자(남아 있음)로 후보를 찾고
 * 그 호출들의 결과 본문만 세션 파일에서 다시 읽는다. 후보가 없는 세션은 파일을 다시 열지 않는다. 모든 집계는 정수다(자유 문장 없음).
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

/** Terra 1차 검토 호출(후보가 나온 호출만 반영 비율의 표본이다). `byFallback`은 후보가 파일을 못 가려 편집 여부로만 본 수다. */
export type FirstPassCounts = { calls: number; none: number; candidates: number; adopted: number; byFallback: number; unreadable: number };
/** 발주 계획 보류. 표본은 Simplify가 나왔고 같은 세션에서 다시 발주한 보류(`resubmitted`)다. */
export type PlanHoldCounts = { holds: number; withSimplify: number; resubmitted: number; adopted: number; noSimplify: number; noResubmit: number; unreadable: number };
export type SignalTargets = { firstPass: FirstPassCounts; planHolds: PlanHoldCounts };

export const emptyFirstPass = (): FirstPassCounts => ({ calls: 0, none: 0, candidates: 0, adopted: 0, byFallback: 0, unreadable: 0 });
export const emptyPlanHolds = (): PlanHoldCounts => ({ holds: 0, withSimplify: 0, resubmitted: 0, adopted: 0, noSimplify: 0, noResubmit: 0, unreadable: 0 });

/**
 * 하네스가 사용자 이름으로 넣은 자동 입력. `Tools/OMP_Global_Config/evals/analyze-verifier-observations.mjs`의 `SYNTHETIC`과 같은 목록이다
 * (그 파일은 평가 도구라 불러오지 않고 사본을 둔다).
 */
export const SYNTHETIC = /^(\[(자동 재개|하네스 통지|Thin Main|tool-recovery)\]|\[CharacterSwitch\w*\]?|<!-- omp-web|<(system-notice|system-reminder|irc|task-result)[\s>]|카드 동작:[^\n]*\n+\s*```a2ui-action)/;
/** 실제 사용자 요청인지: 비어 있지 않고 자동 입력이 아니다. */
export const isRealRequest = (text: string): boolean => {
  const s = text.trim();
  return !!s && !SYNTHETIC.test(s);
};

const TERRA_CONSULT = /(?:^|[;&|(\n]|\$\()\s*consult\s[^\n]*?--model[ =]["']?\S*gpt-6\.1-terra\b/;
/** 절차(「1차 검토」)대로 `consult`를 Terra 모델로 부른 bash 명령. 질문 문구로 1차 검토만 가린다. */
export const isTerraFirstPass = (command: unknown): boolean => typeof command === "string" && command.includes("First-pass review") && TERRA_CONSULT.test(command);

/** 파일을 고치는 도구 호출이 건드린 경로: `write`의 path, `edit`의 `[경로#태그]` 머리줄(옛 형식은 path), `ast_edit`의 paths. */
export function editedPaths(name: string, args: unknown): string[] {
  if (name !== "edit" && name !== "write" && name !== "ast_edit") return [];
  const a = (args && typeof args === "object" ? args : {}) as { path?: unknown; paths?: unknown; input?: unknown };
  const out: string[] = [];
  if (typeof a.path === "string") out.push(a.path);
  if (Array.isArray(a.paths)) for (const p of a.paths) if (typeof p === "string") out.push(p);
  if (typeof a.input === "string") for (const m of a.input.matchAll(/^\[([^\]\n]+?)#[0-9A-Fa-f]{4}\]/gm)) out.push(m[1]!);
  return out;
}

const norm = (p: string) => p.replace(/^\.\//, "");
export function samePath(a: string, b: string): boolean {
  const x = norm(a), y = norm(b);
  return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
}

export type FirstPassAnswer = { kind: "none" } | { kind: "candidate"; files: string[] };

/** consult 결과 본문. 머리의 `status: complete`가 없거나 본문이 비면 읽을 수 없는 답(null)이다. */
export function parseFirstPass(text: string): FirstPassAnswer | null {
  const status = /^status:\s*complete[ \t]*$/m.exec(text);
  if (!status) return null;
  const body = text.slice(status.index + status[0].length).split(/\n\[took |\nCommand exited/)[0]!.trim();
  if (!body) return null;
  if (/^NONE\b/i.test(body)) return { kind: "none" };
  const files: string[] = [];
  for (const line of body.split("\n")) {
    const bullet = /^\s*(?:[-*•]|\d+[.)])\s+(.*)$/.exec(line)?.[1];
    if (bullet === undefined) continue;
    const file = /`([^`\s]+\.[A-Za-z][A-Za-z0-9]{0,7})(?::\d+(?:-\d+)?)?`/.exec(bullet)?.[1] ?? /(?:^|\s)((?:[\w.@\-[\]()]+\/)+[\w.@\-[\]()]+\.[A-Za-z][A-Za-z0-9]{0,7}):\d+/.exec(bullet)?.[1];
    if (file) files.push(file);
  }
  return { kind: "candidate", files: [...new Set(files)] };
}

type TaskItem = { title: string; record: string; hash: string };

const field = (brief: string, name: string): string => new RegExp(`^[ \\t]*${name}[ \\t]*:[ \\t]*(\\S.*?)[ \\t\\r]*$`, "m").exec(brief)?.[1] ?? "";

/** task 호출의 발주 항목: 업무 이름(TASK_TITLE), PLAN_RECORD, PLAN_RECORD 줄을 뺀 브리프의 지문. 브리프 본문은 쥐지 않는다. */
export function taskItems(args: unknown): TaskItem[] {
  const a = (args && typeof args === "object" ? args : {}) as { tasks?: unknown; steps?: unknown; task?: unknown };
  const briefOf = (item: { steps?: unknown; task?: unknown }): string | null =>
    Array.isArray(item.steps) ? item.steps.filter((s): s is string => typeof s === "string").join("\n") : typeof item.task === "string" ? item.task : null;
  const list = Array.isArray(a.tasks) ? a.tasks as { steps?: unknown; task?: unknown }[] : [a];
  const items: TaskItem[] = [];
  for (const item of list) {
    const brief = item && typeof item === "object" ? briefOf(item) : null;
    if (brief === null) continue;
    const stripped = brief.replace(/^[ \t]*PLAN_RECORD[ \t]*:.*(?:\r?\n|$)/gm, "").trim();
    items.push({ title: field(brief, "TASK_TITLE"), record: field(brief, "PLAN_RECORD"), hash: createHash("sha1").update(stripped).digest("hex") });
  }
  return items;
}

/** 세션 파일에서 주어진 도구 호출 id들의 결과 본문을 다시 읽는다. 줄을 바이트로 나눠 id가 든 줄만 문자열로 바꿔 해석한다(큰 세션 파일을 통째로 해석하지 않는다). */
export async function readResultTexts(path: string, ids: ReadonlySet<string>): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const needles = [...ids].map((id) => Buffer.from(id));
  const tool = Buffer.from('"toolResult"');
  const visit = (line: Buffer) => {
    if (!needles.some((needle) => line.includes(needle)) || !line.includes(tool)) return;
    let message: { role?: unknown; toolCallId?: unknown; content?: unknown } | undefined;
    try {
      message = (JSON.parse(line.toString("utf8")) as { message?: typeof message }).message;
    } catch {
      return;
    }
    if (message?.role !== "toolResult" || typeof message.toolCallId !== "string" || !ids.has(message.toolCallId)) return;
    const content = message.content;
    found.set(message.toolCallId, typeof content === "string" ? content : Array.isArray(content) ? content.map((b) => (b && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : "")).join("\n") : "");
  };
  let carry: Buffer[] = [];
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
    let from = 0;
    for (let at = chunk.indexOf(10, from); at >= 0; at = chunk.indexOf(10, from)) {
      visit(carry.length ? Buffer.concat([...carry, chunk.subarray(from, at)]) : chunk.subarray(from, at));
      carry = [];
      from = at + 1;
    }
    if (from < chunk.length) carry.push(chunk.subarray(from));
  }
  if (carry.length) visit(Buffer.concat(carry));
  return found;
}

/** 세션 파일 하나에서 호출 순서대로 쌓아 두었다가 파일 끝에서 한 번에 집계하는 상태. */
export class FileSignals {
  private terra: { id: string; targets: SignalTargets[]; edits: string[]; open: boolean }[] = [];
  private tasks: { id: string; items: TaskItem[] }[] = [];
  private holds: { id: string; targets: SignalTargets[] }[] = [];

  /** 호출 하나(어시스턴트 메시지의 toolCall 블록, 호출 순서대로). */
  onToolCall(name: string, id: string, args: unknown, targets: SignalTargets[]): void {
    if (name === "bash" && isTerraFirstPass((args as { command?: unknown } | undefined)?.command)) this.terra.push({ id, targets, edits: [], open: true });
    else if (name === "cross_review") {
      // 다음 교차검수 호출(review)이 1차 검토 반영의 끝이다. resolve는 끝이 아니다.
      if ((args as { action?: unknown } | undefined)?.action !== "resolve") for (const t of this.terra) t.open = false;
    } else if (name === "task") this.tasks.push({ id, items: taskItems(args) });
    else {
      const paths = editedPaths(name, args);
      if (paths.length) for (const t of this.terra) if (t.open) t.edits.push(...paths);
    }
  }

  /** command-guard가 거절한 task 결과. 계획 보류인지는 결과 본문을 다시 읽어 가린다. */
  onTaskRefused(id: string, targets: SignalTargets[]): void {
    this.holds.push({ id, targets });
  }

  async finish(path: string): Promise<void> {
    if (!this.terra.length && !this.holds.length) return;
    const ids = new Set([...this.terra.map((t) => t.id), ...this.holds.map((h) => h.id)]);
    let texts: Map<string, string> | null = null;
    try {
      texts = await readResultTexts(path, ids);
    } catch {
      texts = null; // 못 읽은 파일의 후보는 표본에서 빼고 읽지 못한 건수로만 센다.
    }
    for (const t of this.terra) {
      const answer = texts?.has(t.id) ? parseFirstPass(texts.get(t.id)!) : null;
      for (const target of t.targets) {
        const c = target.firstPass;
        if (!answer) { c.unreadable++; continue; }
        c.calls++;
        if (answer.kind === "none") { c.none++; continue; }
        c.candidates++;
        const byFile = answer.files.length > 0;
        if (byFile ? answer.files.some((f) => t.edits.some((p) => samePath(p, f))) : t.edits.length > 0) c.adopted++;
        if (!byFile) c.byFallback++;
      }
    }
    for (const h of this.holds) {
      const text = texts?.get(h.id);
      const index = this.tasks.findIndex((t) => t.id === h.id);
      if (text !== undefined && !text.includes("[PlanGuard] This dispatch is held once")) continue; // 계획 보류가 아닌 다른 거절
      for (const target of h.targets) {
        const c = target.planHolds;
        if (text === undefined || index < 0) { c.unreadable++; continue; }
        c.holds++;
        if (!/^Simplify:/m.test(text)) { c.noSimplify++; continue; }
        c.withSimplify++;
        const record = /^PLAN_RECORD:[ \t]*(\S+)/m.exec(text)?.[1] ?? "";
        const held = this.tasks[index]!.items;
        const titles = new Set(held.map((i) => i.title).filter(Boolean));
        const next = this.tasks.slice(index + 1).find((t) => t.items.some((i) => (record && i.record === record) || (i.title && titles.has(i.title))));
        if (!next) { c.noResubmit++; continue; }
        c.resubmitted++;
        const changed = next.items.some((item, position) => {
          if (!((record && item.record === record) || (item.title && titles.has(item.title)))) return false;
          const before = held.find((i) => i.title && i.title === item.title) ?? held[position] ?? held[0];
          return before !== undefined && before.hash !== item.hash;
        });
        if (changed) c.adopted++;
      }
    }
  }
}
