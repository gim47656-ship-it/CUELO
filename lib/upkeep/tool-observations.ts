const tools = ["bash", "read", "edit", "ego_browser", "git_finalize"] as const;
type Watched = typeof tools[number];
const watched = (name: string): name is Watched => tools.some((tool) => tool === name);
const counters = () => ({ calls: 0, results: 0, errors: 0 });

function empty() {
  return {
    bash: counters(), read: counters(), edit: counters(), ego_browser: counters(), git_finalize: counters(),
    spaceMissing: 0, timeoutMethod: 0, xdReadErrors: 0, scratchHints: 0, scratchRepeats: 0,
  };
}
const followup = () => ({ moduleReads: 0, anthropicReplies: 0, prefixRecords: 0 });
export type ToolObservations = ReturnType<typeof empty> & { followup?: ReturnType<typeof followup> };

/** Call IDs stay local. Each result can settle only one call, including across fork copies. */
export class ToolObserver {
  readonly counts = { ...empty(), followup: followup() };
  private pending = new Map<string, Watched>();
  private previousHint = "";
  private awaitingHint = false;

  resetSequence() {
    this.previousHint = "";
    this.awaitingHint = false;
  }

  call(id: string, name: string) {
    if (!watched(name)) return;
    this.counts[name].calls++;
    this.pending.set(id, name);
  }

  result(id: string, failed: boolean, exitCode: number | undefined, text: string, args: unknown) {
    const tool = this.pending.get(id);
    if (!tool) return;
    this.pending.delete(id);
    const row = this.counts[tool];
    if (tool === "bash") {
      if (this.awaitingHint) this.resetSequence();
      this.awaitingHint = true;
      if (!Number.isInteger(exitCode)) return;
      failed = exitCode !== 0;
    }
    row.results++;
    if (!failed) return;
    row.errors++;
    if (tool === "ego_browser") {
      if (/task space not found/i.test(text)) this.counts.spaceMissing++;
      if (text.includes("page.waitForTimeout is not a function")) this.counts.timeoutMethod++;
    }
    if (tool === "read" && args && typeof args === "object" && "path" in args && typeof args.path === "string" && args.path.startsWith("xd://")) this.counts.xdReadErrors++;
  }

  developer(text: string) {
    if (!this.awaitingHint) return;
    const hint = /^\[임시 스크립트 사전 확인\] 오류 문구로 추정한 안내입니다\. 해당한다면 (전체 검사를|감시를)/m.exec(text)?.[1];
    if (!hint) return;
    this.counts.scratchHints++;
    if (this.previousHint === hint) this.counts.scratchRepeats++;
    this.previousHint = hint;
    this.awaitingHint = false;
  }
}

function exact(value: unknown, shape: object): value is Record<string, unknown> {
  const keys = Object.keys(shape);
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

export function parseToolObservations(value: unknown): ToolObservations | undefined {
  const shape = empty();
  if (!exact(value, shape) && !exact(value, { ...shape, followup: null })) return;
  const count = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0;
  for (const [key, item] of Object.entries(value)) {
    if (key === "followup") {
      if (!exact(item, followup()) || !Object.values(item).every(count)) return;
    } else if (watched(key)) {
      if (!exact(item, shape[key]) || !Object.values(item).every(count)) return;
      if (Number(item.errors) > Number(item.results) || Number(item.results) > Number(item.calls)) return;
    } else if (!count(item)) return;
  }
  const o = value as ToolObservations;
  if (Math.max(o.spaceMissing, o.timeoutMethod) > o.ego_browser.errors || o.xdReadErrors > o.read.errors || o.scratchHints > o.bash.calls || o.scratchRepeats > Math.max(0, o.scratchHints - 1)) return;
  return o;
}

export function toolObservationBlock(o: ToolObservations | undefined, at: string): string {
  const title = `## 도구별 관찰 (${at} 직전 7일)`;
  if (!o) return `${title}\n\n집계가 없거나 불완전해 미측정입니다.`;
  const rows = tools.map((tool) => {
    const { calls, results, errors } = o[tool];
    return `- ${tool}: 호출 ${calls}, 판정 ${results}, ${results ? `오류 ${errors}` : "미측정"}`;
  });
  return [title, "", "호출 시각 기준입니다. bash는 종료 코드가 있는 결과 중 0이 아닌 건수입니다. 판정이 호출보다 적으면 일부만 측정했습니다.", ...rows,
    o.ego_browser.results ? `- task space not found ${o.spaceMissing}, page.waitForTimeout is not a function ${o.timeoutMethod}` : "- 브라우저 오류 유형 미측정",
    o.read.results ? `- xd:// 읽기 오류 ${o.xdReadErrors}` : "- 도움말 읽기 오류 미측정",
    o.followup && (o.read.results || o.followup.moduleReads) ? `- 설계 참고 자료(module-slop.md) 단독 읽기 성공 ${o.followup.moduleReads}건(결과 시각 기준)` : "- 설계 참고 자료 열람 미측정",
    o.followup ? `- Anthropic 응답 ${o.followup.anthropicReplies}건, prompt-prefix-ledger 기록 ${o.followup.prefixRecords}건(각각 집계, ${o.followup.anthropicReplies ? "요청별 대응은 미확인" : "응답 표본 없어 캐시 장부 빈도 미측정"})` : "- 캐시 장부 빈도 미측정",
    o.bash.results || o.scratchHints ? `- 임시 스크립트 안내 ${o.scratchHints}건, 같은 턴 다음 bash 결과 뒤 같은 안내 ${o.scratchRepeats}건(오류 감소 여부는 별도 판정)` : "- 임시 스크립트 안내 미측정",
  ].join("\n");
}
