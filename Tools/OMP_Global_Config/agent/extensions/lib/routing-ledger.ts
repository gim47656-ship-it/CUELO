import { appendFileSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Effort } from "@oh-my-pi/pi-ai";
import type { DispatchRequiredSkills } from "./skill-evidence";

/**
 * 발주, 선택된 모델, 실행 상태와 Main 수용 판정을 append-only JSON Lines로 남긴다.
 * 과거 발주의 추천과 분류 필드는 기존 이력 분석을 위해 읽을 수 있다.
 *
 * 귀속은 name이 아니라 결정적 identity(sessionId·assignmentId·attemptId)로 한다. name은 표시용이다.
 * - assignment: 작업 단위. 같은 session에서 이름이 같아도 새 비재작업 발주면 새 assignment다.
 * - attempt: assignment 안의 시도. FINDING_ID 재작업은 assignmentId를 유지하고 attempt만 늘린다.
 *   실제 spawn identity를 관측하지 못한 행은 판정 대상이 아니다.
 */

/** 실제 task 호출 id, session, batch index와 spawn에서 관측한 child/job id를 잇는다. */
export interface AttemptIdentity {
  sessionId: string;
  assignmentId: string;
  /** assignment 안의 1부터 시작하는 시도 번호. */
  attempt: number;
  attemptId: string;
  /** spawn progress row의 canonical child id(= agent:// target). 관측하지 못하면 빈 문자열이며 추측으로 채우지 않는다. */
  agentId: string;
  /** 그 attempt가 실제로 settle한 async jobId. 관측하지 못하면 빈 문자열. */
  jobId: string;
}

/**
 * 실제 spawn으로 관측된 발주의 소유 계약. restart 뒤 owner 충돌 판정을 복원하는 근거다.
 * workspace는 core spawn의 격리 요청이다: isolated 요청은 격리 준비에 실패하면 공유 cwd로 fallback하지 않고 실패한다.
 */
export interface DispatchOwnership {
  primaryDeliverable: string;
  ownedPaths: string[];
  workspace: "shared" | "isolated";
}

export interface DispatchRecord extends AttemptIdentity {
  type: "dispatch";
  ts: string;
  /** child 실행 시작 ISO 시각. inline 결과처럼 ts가 완료 시점일 때만 있고, 없으면 ts가 발주(=시작) 시각이다. */
  startedAt?: string;
  /** 표시용 이름. 귀속에는 쓰지 않는다. */
  name: string;
  /** 과거 Jev 등급(NORMAL|HARD). 직접 발주에서는 null이며 TASK_GUARD WORK_CLASS가 아니다. */
  workClass: string | null;
  /** 과거 Jev HARD 분류. 직접 발주에서는 null. */
  focus: string | null;
  recommendedProfile: string | null;
  recommendedModel: string | null;
  recommendedEffort: string | null;
  /** Admission slot, not a recommendation. Older rows cannot disambiguate slots sharing a model. */
  chosenProfile?: string | null;
  chosenModel: string;
  chosenEffort: string;
  routingReason: boolean;
  /** ROUTING_REASON 줄의 본문(clip). 근거 줄이 없으면 null이고, 이 필드가 생기기 전 기록에는 없다. */
  routingReasonText?: string | null;
  /** Jev workClass 답의 confidence(0~1). Jev 불가·미제공·범위 밖이면 null이고, 이 필드가 생기기 전 기록에는 없다. */
  workClassConfidence?: number | null;
  /** Jev workClass 등급별 확률(각 0~1). 위와 같은 조건에서 null이거나 없다. */
  workClassProbabilities?: Record<string, number> | null;
  /**
   * Retained for historical dispatch rows only. Direct task admission does not produce delegation advice.
   */
  delegationAdvice?: { choice: string; confidence: number | null } | null;
  purpose: string | null;
  /** 이 필드가 생기기 전 기록에는 없다. 없으면 소유 미상이며 빈 소유가 아니다. */
  ownership?: DispatchOwnership;
  /**
   * 과거 발주에서 기록한 필수 스킬 기대값과 제외 신고. 없으면 기대값 미관측이다(필수 없음이 아니다).
   */
  requiredSkills?: DispatchRequiredSkills;
}

export interface OutcomeRecord extends AttemptIdentity {
  type: "outcome";
  ts: string;
  /** 실행 상태일 뿐 품질 판정이 아니다. */
  status: "completed" | "failed" | "cancelled";
  durationSec: number | null;
  /** Maker terminal report가 낸 원 revision. 관측한 경우에만 있다. 이 필드가 생기기 전 기록과 미관측은 미상이다. */
  sourceRevision?: string;
  /**
   * 실행 끝에 실제로 응답한 모델 selector. core 결과가 실어 보낸 경우에만 있고, 이 필드가 생기기 전 기록과 미관측은 미상이다.
   * dispatch의 chosenModel과 다르면 실행 중 대체 모델로 넘어갔다는 뜻이다(10-28 감사: 대체 전환 Maker가 발주 모델로만 남았다).
   */
  resolvedModel?: string;
  /** 위 모델이 core 대체 체인의 결과인지. inline 결과처럼 core가 알려 준 경우에만 있다. */
  resolvedModelIsFallback?: boolean;
}

/**
 * Main 검수 revision과 그 attempt의 Maker 원 revision의 관계. advisory 기록이며 수용 게이트가 아니다.
 * - same: 검수 revision이 원 revision과 같다.
 * - integrated: 다르지만 Main이 integratedFrom으로 이 attempt의 원 revision을 명시해 통합 검수로 연결했다.
 * - mismatch: 다르고 연결 주장이 없거나 그 주장이 원 revision과 다르다.
 * - unknown: 원 revision이 미관측이거나 검수 revision이 없다(held 등).
 */
export type RevisionRelation = "same" | "integrated" | "mismatch" | "unknown";

/**
 * revisionRelation이 그 값이 된 원인. 원장 한 행만으로 원인별 집계를 하려는 기록이며 판정이 아니다.
 * - exact: 두 revision 문자열이 공백·대소문자를 빼고 같다.
 * - same-commit: 같은 commit id(앞 7자 이상 일치)를 가리키고 작업 트리 여부도 같다.
 * - linked: 다르지만 integratedFrom이 원 revision과 이어진다(통합 검수).
 * - source-unobserved: 원 revision을 관측하지 못했다.
 * - no-review-revision: Main 검수 revision이 없다(held 등).
 * - unlinked: 다르고 integratedFrom이 없다.
 * - link-mismatch: 다르고 integratedFrom이 있지만 원 revision과 이어지지 않는다.
 */
export type RevisionRelationCause =
  | "exact" | "same-commit" | "linked" | "source-unobserved" | "no-review-revision" | "unlinked" | "link-mismatch";

/**
 * Main의 명시 수용 판정. 실행 상태(outcome)와 따로 남기며 자동 추정으로 만들지 않는다.
 * - accepted: 그 attempt가 완료되었고 Main이 revision·evidence와 함께 수용했다.
 * - rework: 그 attempt를 다시 해야 한다고 Main이 reason·evidence로 판정했다.
 * - held: 검증이 아직 끝나지 않았다. revision·evidence가 없을 수 있다.
 */
export interface VerdictRecord extends AttemptIdentity {
  type: "verdict";
  ts: string;
  verdict: "accepted" | "rework" | "held";
  /** Main이 실제로 검수한 revision. */
  revision: string | null;
  evidenceLocators: string[];
  reason: string;
  /** 그 attempt가 실제로 적용한 교훈의 Mnemopi 기억 id. Main이 적용 근거(evidenceLocators)와 함께 남긴다. */
  appliedLessons?: string[];
  /** 판정 시점에 그 attempt에서 관측한 Maker 원 revision(미관측 null). 이 필드가 생기기 전 판정에는 없다. */
  sourceRevision?: string | null;
  /** revision과 sourceRevision의 관계. 이 필드가 생기기 전 판정에는 없으며 그 판정은 재작성하지 않는다. */
  revisionRelation?: RevisionRelation;
  /** revisionRelation이 그 값이 된 원인. 이 필드가 생기기 전 판정에는 없다. */
  revisionRelationCause?: RevisionRelationCause;
  /** Main이 통합 검수라고 명시한 원 revision. 연결 주장일 뿐이며 검수 근거는 reason·evidenceLocators다. */
  integratedFrom?: string;
}

// ---------------------------------------------------------------------------
// revision 관계 — 두 revision은 둘 다 자유 서술 문자열이라 문자열 동등 비교만으로는 같은 commit도 mismatch가 된다.
// ---------------------------------------------------------------------------

const HEX_TOKEN = /(?<![0-9A-Za-z])[0-9a-f]{7,64}(?![0-9A-Za-z])/gi;
const CLEAN_TREE = /(?:working[- ]?tree|worktree|워킹\s?트리|작업\s?트리)\s*(?:is\s+)?(?:clean|깨끗)/gi;
const WORKING_TREE = /working[- ]?tree|worktree|uncommitted|작업\s?트리|워킹\s?트리|미커밋|커밋\s?(?:안|전|없)/i;
const MIN_LINK_PREFIX = 8;
/** YYYYMMDD 또는 YYYYMMDDHHMMSS 모양의 날짜·시각은 commit id가 아니다. */
const DATE_LIKE = /^(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?:(?:[01]\d|2[0-3])[0-5]\d[0-5]\d)?$/;

interface RevisionFacts {
  /** 공백을 접고 소문자로 만든 문자열. */
  text: string;
  /** 문장 속 commit id 후보(7~64자 hex, 숫자와 a-f 문자를 모두 포함). 파일 해시도 같은 규칙으로 잡힌다. */
  commits: string[];
  /**
   * 숫자만이나 a-f 글자만으로 된 7자 이상 hex 토큰(날짜 모양 제외). 진짜 짧은 해시일 수 있지만 숫자·단어와 구분되지 않으므로
   * 다른 쪽의 commits 토큰과 앞부분이 맞을 때만 같은 commit 증거로 쓴다(weak끼리는 쓰지 않는다).
   */
  weak: string[];
  /** 커밋하지 않은 작업 트리를 가리키는가. "working tree clean"은 작업 트리 변경이 아니다. */
  workingTree: boolean;
}

function revisionFacts(revision: string): RevisionFacts {
  const text = revision.trim().replace(/\s+/g, " ").toLowerCase();
  const tokens = [...new Set(text.match(HEX_TOKEN) ?? [])];
  const mixed = (id: string) => /\d/.test(id) && /[a-f]/.test(id);
  return {
    text,
    commits: tokens.filter(mixed),
    weak: tokens.filter((id) => !mixed(id) && !DATE_LIKE.test(id)),
    workingTree: WORKING_TREE.test(text.replace(CLEAN_TREE, "")),
  };
}

const prefixRelated = (x: string, y: string) => x.startsWith(y) || y.startsWith(x);

/** 같은 revision인가: 문자열이 같거나, 같은 commit id(앞 7자 이상 일치)를 가리키고 작업 트리 여부가 같다. */
function sameFacts(a: RevisionFacts, b: RevisionFacts): "exact" | "same-commit" | null {
  if (a.text === b.text) return "exact";
  const sharesCommit = a.commits.some((x) => [...b.commits, ...b.weak].some((y) => prefixRelated(x, y)))
    || a.weak.some((x) => b.commits.some((y) => prefixRelated(x, y)));
  return sharesCommit && a.workingTree === b.workingTree ? "same-commit" : null;
}

/** integratedFrom이 원 revision과 이어지는가: 같은 revision이거나 한쪽이 다른 쪽의 앞부분이다(최소 8자). */
function linksTo(from: RevisionFacts, source: RevisionFacts): boolean {
  if (sameFacts(from, source)) return true;
  const [shorter, longer] = from.text.length <= source.text.length ? [from.text, source.text] : [source.text, from.text];
  return shorter.length >= MIN_LINK_PREFIX && longer.startsWith(shorter);
}

export interface RevisionRelationResult {
  relation: RevisionRelation;
  cause: RevisionRelationCause;
  /** mismatch일 때 Main이 integratedFrom에 그대로 넘기면 이 attempt의 원 revision으로 이어지는 값. */
  integratedFromHint?: string;
}

/**
 * Main 검수 revision과 Maker 원 revision의 관계를 정한다. 순수 함수이며 advisory 기록용이다(게이트가 아니다).
 * 문자열 동등 비교만 하지 않고 같은 commit id(앞 7자 이상)·작업 트리 여부를 함께 본다. commit이 다른 통합 검수는
 * 텍스트만으로 확인할 수 없으므로 여전히 integratedFrom 명시를 요구한다.
 */
export function deriveRevisionRelation(args: {
  sourceRevision?: string | null;
  revision?: string | null;
  integratedFrom?: string | null;
}): RevisionRelationResult {
  const source = (args.sourceRevision ?? "").trim();
  const revision = (args.revision ?? "").trim();
  const from = (args.integratedFrom ?? "").trim();
  if (!source) return { relation: "unknown", cause: "source-unobserved" };
  if (!revision) return { relation: "unknown", cause: "no-review-revision" };
  const sourceFacts = revisionFacts(source);
  const same = sameFacts(revisionFacts(revision), sourceFacts);
  const linked = Boolean(from) && linksTo(revisionFacts(from), sourceFacts);
  // Main이 명시한 통합 연결은 같은 commit 추정으로 덮지 않는다. 문자열이 똑같을 때만 same이 우선한다.
  if (same === "exact" || (same && !linked)) return { relation: "same", cause: same };
  if (linked) return { relation: "integrated", cause: "linked" };
  const hint = source.length <= 200 ? source : sourceFacts.commits[0] ?? sourceFacts.weak[0] ?? source.slice(0, 200);
  return { relation: "mismatch", cause: from ? "link-mismatch" : "unlinked", integratedFromHint: hint };
}

/**
 * mismatch·unknown 기록에 붙이는 설명. mismatch는 관측한 원 revision과 그대로 넘길 integratedFrom 값을 알려 준다.
 * 원 revision 미관측(unknown)은 attempt 번호가 1보다 크면 연속 보고가 prose였을 수 있음을 함께 말한다.
 * 검수 revision이 없는 unknown(held 등)과 same·integrated는 설명이 없다.
 */
export function revisionRelationDiagnostic(
  result: RevisionRelationResult,
  args: { sourceRevision?: string | null; revision?: string | null; integratedFrom?: string | null; attempt?: number },
): string | undefined {
  const revision = (args.revision ?? "").trim();
  const hint = result.integratedFromHint;
  if (result.cause === "link-mismatch" && hint) {
    return `integratedFrom '${(args.integratedFrom ?? "").trim()}'이 이 attempt에서 관측한 Maker 원 revision '${(args.sourceRevision ?? "").trim()}'과 이어지지 않습니다. 검수 revision '${revision}'은 mismatch로 기록했습니다. 이 attempt의 원 revision을 통합한 검수라면 integratedFrom='${hint}'로 다시 기록하고, 다른 attempt의 결과라면 그 attempt identity로 기록하세요.`;
  }
  if (result.cause === "unlinked" && hint) {
    return `Maker 원 revision '${(args.sourceRevision ?? "").trim()}'과 검수 revision '${revision}'이 다르고 연결 주장이 없어 mismatch로 기록했습니다. 통합·커밋 뒤 새 revision을 직접 검수했다면 integratedFrom='${hint}'로 연결을 명시하고 그 검수 근거를 reason·evidenceLocators에 남기세요.`;
  }
  if (result.cause === "source-unobserved" && revision) {
    const continuation = (args.attempt ?? 1) > 1 ? " 재작업·연속 attempt의 보고가 구조화 JSON이 아니면 revision을 읽지 못합니다." : "";
    return `이 attempt의 terminal report revision이 미관측이라 검수 revision '${revision}'과의 관계를 unknown으로 기록했습니다. terminal report의 최상위 revision 문자열만 읽으며 원 revision을 추정해 채우지 않습니다.${continuation}`;
  }
  return undefined;
}

/**
 * report 객체가 revision을 object로 낼 때 먼저 찾는 대표 문자열 필드(대소문자 무시). 실제 보고의 `HEAD`·`base`·`id` 모양을 따른다.
 * 이 목록에 없는 object(파일 해시 묶음 등)는 아래 압축 JSON으로 읽는다.
 */
const REVISION_OBJECT_KEYS = ["id", "revision", "commit", "sha", "head", "base_head", "base"];
/** revision 대신 같은 뜻으로 쓰인 key. alembic_revision 같은 다른 뜻의 key는 넣지 않는다. */
const REVISION_ALIAS_KEYS = ["sourceRevision", "source_revision"];

/**
 * Maker terminal report 객체에서 원 revision 문자열을 읽는다. 순서: 최상위 `revision` 문자열 → revision object의
 * 대표 필드 → `sourceRevision`·`source_revision` 별칭 → revision object 압축 JSON(500자까지).
 * 압축 JSON은 object 안에 `*revision*` key가 하나라도 있으면 쓰지 않는다(alembic_revision 같은 뜻이 다른 값을 원 revision으로 읽지 않는다).
 * 읽을 수 없으면 undefined이며 추정으로 채우지 않는다.
 */
export function pickReportRevision(record: Record<string, unknown>): string | undefined {
  const str = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
  const direct = str(record.revision);
  if (direct) return direct;
  const object = record.revision && typeof record.revision === "object" && !Array.isArray(record.revision)
    ? record.revision as Record<string, unknown> : undefined;
  if (object) {
    const lower = new Map(Object.entries(object).map(([key, value]) => [key.toLowerCase(), value]));
    for (const key of REVISION_OBJECT_KEYS) { const found = str(lower.get(key)); if (found) return found; }
  }
  for (const key of REVISION_ALIAS_KEYS) { const found = str(record[key]); if (found) return found; }
  if (object && !Object.keys(object).some((key) => /revision/i.test(key))) {
    const json = JSON.stringify(object);
    if (json !== "{}") return json.length > 500 ? json.slice(0, 500) : json;
  }
  return undefined;
}

/**
 * 한 알림에 task-result 블록이 jobs보다 적거나 순서가 다를 수 있다(블록 없는 재개 job이 섞인다).
 * 먼저 블록의 id를 job의 jobId·agentId·label과 맞춘다. id로 못 맞춘 job은 id로 소비되지 않은 블록을 순서대로 받는다.
 */
export function assignTaskResultBlocks(
  blocks: readonly string[],
  jobs: ReadonlyArray<{ jobId: string; agentId?: string; label?: string }>,
): Array<string | undefined> {
  const idOf = (block: string) => /<task-result\b[^>]*?\bid="([^"]*)"/i.exec(block)?.[1];
  const used = new Set<number>();
  const assigned = jobs.map((job) => {
    const keys = [job.jobId, job.agentId, job.label].filter((key): key is string => Boolean(key));
    for (const key of keys) {
      const index = blocks.findIndex((block, i) => !used.has(i) && idOf(block) === key);
      if (index >= 0) { used.add(index); return blocks[index]; }
    }
    return undefined;
  });
  const leftover = blocks.filter((_, i) => !used.has(i));
  return assigned.map((block) => block ?? leftover.shift());
}

export type LedgerRecord = DispatchRecord | OutcomeRecord | VerdictRecord;

/**
 * 계열 교차검증(cross_review) 기록. 발주 이력과 같은 append-only 파일에 남기지만 read()의 이력 요약에는
 * 섞이지 않고, git_finalize 게이트가 readCrossReviewRecords로 전체 파일에서 따로 읽는다(꼬리 창 밖의 통과도 잃지 않게).
 */
export interface CrossReviewFinding {
  /** 도구가 붙인 안정 id(R1-OAI-1, R2-ANT-2 ...). 모델이 준 id는 쓰지 않는다. */
  id: string;
  severity: "blocker" | "major" | "minor";
  file: string;
  line?: number;
  claim: string;
  why: string;
  /** 이 지적을 낸 reviewer 모델(provider/id). */
  reviewer: string;
  /**
   * reviewer가 붙인 재현 방법(저자가 실제 코드에 돌릴 명령·테스트·스크립트와 결함이 있으면 보일 출력). 2026-11-03부터 모든 지적에 요구하며,
   * 그 전 지적은 코드만으로 가릴 수 없는 의심에만 붙었다. 없으면 코드 읽기만으로 낸 지적이다.
   */
  probe?: CrossReviewProbe;
  /**
   * reviewer가 밝힌 증명 수준(2026-11-03 도입, 옛 기록에는 없다). cited-line: 인용한 줄만으로 결함이 보인다. reasoned: 인용한 코드를 따라
   * 실패 경로를 한 단계씩 짚었다. needs-run: 재현 방법을 실제로 돌려야만 가려진다. 없는데 probe가 있으면 needs-run으로 읽는다.
   */
  proof?: CrossReviewProofLevel;
  /**
   * 2라운드부터만: reviewer가 이 지적을 앞 라운드 지적의 수정이 만든 회귀로 표시했을 때 그 앞 지적의 id. 같은 체인에 있는 id일 때만 남는다
   * (2026-11-22 사용자 결정 「2번」: 2라운드부터는 blocker와 앞 수정이 만든 회귀만 고치고 나머지는 limit로 닫는다).
   */
  regressionOf?: string;
  /** reviewer가 이 결함은 변경 전부터 있던 코드에 있다고 밝혔다(`origin:"pre-existing"`). */
  origin?: "pre-existing";
  /**
   * 2026-12-05 사용자 결정(「1-3번을고친후」): 이 라운드가 바꾼 줄 밖의 지적. pre-existing은 reviewer가 기존 결함으로 밝혔고 바뀐 줄에 걸리지 않았다.
   * unanchored는 2회차 이후·수정 확인·이어받은 delta 라운드의 새 지적이 바뀐 줄을 가리키지 않았다. 둘 다 통과를 막지 않는 참고용이다.
   */
  outsideChange?: "pre-existing" | "unanchored";
  /** Legacy advisory finding (R<n>-ADV-k). Resolve still has to close it. */
  advisory?: true;
  /**
   * 2026-12-05: the same defect another reviewer, batch or earlier round already reported (same path, nearby line, mostly the
   * same claim words). It keeps its own id, reviewer, severity and evidence; resolve closes it with the earlier finding's
   * accepted resolution when that resolution also holds for this id.
   */
  duplicateOf?: string;
  /**
   * 2026-12-07 사용자 결정(교차검수 = 독립 게시 차단 검증): reviewer가 밝힌 차단 근거. request = 명시 요구 누락, regression = 이번 변경이
   * 실제 호출자·API·데이터·상태 계약을 깨는 회귀, safety = 데이터 손실·잘못된 대상 변경·권한 경계 위반·실패를 성공으로 처리.
   * defect = 셋 어디에도 들지 않는 일반 결함(막지 않는다). 옛 기록과 이 필드를 주지 않은 답에는 없다.
   */
  basis?: "request" | "regression" | "safety" | "defect";
  /** 실패 조건(언제 깨지는가). */
  trigger?: string;
  /** 사용자·호출자 영향. */
  impact?: string;
  /** basis request이고 바뀐 줄을 찍을 수 없을 때: 수용 조건·사용자 요청·입력에서 그대로 옮긴 조건 문장. */
  criterion?: string;
  /** basis request이고 바뀐 줄을 찍을 수 없을 때: 그 요구를 구현해야 할 검토 파일 안의 함수·심벌. */
  symbol?: string;
  /**
   * 2026-12-07: 도구가 새 답을 받을 때 막지 않는 지적으로 분류한 이유. 이 표시가 있는 지적만 새 기준으로 풀리며, 표시가 없는 옛 기록은
   * 기록 당시 기준 그대로 막는다(소급 해제 없음). no-path = 어느 검토 파일인지 모르는 minor·evidence·style 또는 근거 칸 없는 major,
   * general-defect = reviewer가 세 차단 근거 밖이라고 밝힌 결함, no-failure-chain = 실패 조건·영향이 빠진 차단 지적,
   * unbound-request = 줄 없는 요구 누락 지적의 조건 문장이 수용 조건에 없거나 담당 파일·심벌이 검토 내용에 없다.
   */
  notBlocking?: "no-path" | "general-defect" | "no-failure-chain" | "unbound-request";
  /** 2026-12-07: 실행해야 가려지는(needs-run) safety 지적. 확인 전까지 막고, probe 철회·수정·확인 중 하나로만 닫힌다. */
  mustSettle?: true;
}

/** Read-only metadata from rounds recorded before the 2026-11-21 advisory reviewer removal. */
export interface CrossReviewAdvisoryOutcome {
  status: "ok" | "late" | "truncated" | "error" | "unparsable" | "skipped";
  /** 해석한 provider/id(못 풀면 selector). 미설정으로 건너뛰었으면 없다. */
  model?: string;
  /** 호출 시작부터 답·실패·끊김까지. 부르지 않았으면 없다. */
  elapsedMs?: number;
  /** ok일 때 합친 지적 수. */
  findings?: number;
  /** ok가 아닐 때 이유. */
  reason?: string;
  /** 답 원문 파일(사본 디렉터리의 raw-advisory.txt). 부분 답이라도 있으면 남긴다. */
  rawFile?: string;
  /**
   * 2026-11-11 사용자 결정: 설정된 보조 모델이 공급자 한도로 실패해 같은 모델의 다른 공급자 경로가 대신 불렸을 때만 있다. 실패한 원래 경로와 그 오류이며,
   * 이때 model·status·reason은 대신 불린 경로의 결과다.
   */
  limited?: { model: string; error: string };
  fallback?: { model: string; error: string };
}

export type CrossReviewProofLevel = "cited-line" | "reasoned" | "needs-run";

/** reviewer가 제안한 재현 방법. Main(또는 기존 Maker)이 돌려 결과를 probeResults로 되돌리거나 resolve 근거로 쓴다. */
export interface CrossReviewProbe {
  /** 실제 코드에 돌릴 구체적 재현 절차(명령·테스트·스크립트, 입력·이벤트 순서). */
  steps: string;
  /** 지적이 사실이면 관찰될 결과. */
  expectIfReal: string;
  /** 지적이 틀렸다면 관찰될 결과(선택). */
  expectIfNot?: string;
}

/** probe 라운드에서 reviewer가 finding 하나에 내린 판단. 자문일 뿐이며 어떤 finding도 자동으로 닫지 않는다. */
export interface CrossReviewVerdict {
  /** probe 결과를 받은 finding id. */
  id: string;
  /**
   * preexisting·platform은 범위 판단이다(2026-12-04): 같은 결함이 기준 버전에도 있고 diff가 건드리거나 넓히지 않았다, 또는 harness가 돌지 않는
   * 비 Linux 플랫폼에만 있고 거기서 닫힌 채 실패한다. 그 범위 증거(baseline·platform)가 붙은 probe 결과에만 유효하다.
   */
  verdict: "confirmed" | "withdrawn" | "unresolved" | "preexisting" | "platform";
  why: string;
  /** 판단한 reviewer 모델(provider/id). 답에 판단이 없어 도구가 채운 unresolved는 그 reviewer 모델이다. */
  reviewer: string;
}

/** 원장에 남기는 probe 결과 요약. 출력 발췌 전문은 사본 디렉터리의 probe-results.json에 있다. baseline은 기준 버전에서 같은 명령을 돌린 결과, platform은 그 결과가 보이는 비 Linux 플랫폼이다. */
export interface CrossReviewProbeResultMeta {
  findingId: string; command: string; exitCode: number; outputBytes: number; truncated: boolean;
  baseline?: { revision: string; command: string; exitCode: number; outputBytes: number; truncated: boolean };
  platform?: string;
}

export interface CrossReviewUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
}

export interface CrossReviewReviewer {
  /** New rounds use openai and anthropic. The other lanes are read-only for historical records. */
  family: "openai" | "anthropic" | "advisory" | "google";
  /** 실제 응답한 모델 provider/id. 호출 전에 실패했으면 slot이 가리킨 selector. */
  model: string;
  /** Legacy substitute's actual provider/id; the required lane itself did not change. */
  resolvedModel?: string;
  /** Legacy provider-limit substitution details. New rounds do not use a substitute. */
  limitSubstitute?: { primaryModel: string; primaryError: string; skippedReason?: string; hydrogenFailure?: { model: string; error: string } };
  /** ok만 통과 후보다. unparsable은 원문(raw)을 남기고 어떤 경우에도 통과할 수 없다. pending은 2026-10-29 전 기록에서 필수 reviewer가 끝났을 때 아직 답하지 않은 자문 자리다. */
  status: "ok" | "unparsable" | "error" | "pending";
  elapsedMs: number;
  /** Final model responses across all batches, only when every batch reported usage. Metrics only. */
  usage?: CrossReviewUsage;
  /** Session model_usage entry ids counted in this row's usage (excludes reused calls). */
  accountedAttemptIds?: string[];
  /** Requested effort, or one entry per batch in prompt order when the review was split. */
  effort?: Effort | (Effort | null)[];
  /** 앞 20 KB 발췌. 전문은 rawFile에 있다. */
  raw?: string;
  /** reviewer 답 전문 파일(사본 디렉터리의 raw-<계열>.txt). */
  rawFile?: string;
  error?: string;
  /** Required call failed the host's provider-limit classification; absence is not evidence of a limit. */
  providerLimit?: true;
  /** 2026-10-29 전 기록의 자문 자리만 true. 읽기 전용이며 새 라운드는 쓰지 않는다. 그 finding은 resolve에서 똑같이 닫아야 한다. */
  advisory?: true;
}

export interface CrossReviewFile { path: string; blob: string; symlink?: true }

export interface CrossReviewRecord {
  type: "cross-review";
  ts: string;
  reviewId: string;
  sessionId: string;
  /** 파일 경로의 기준이 되는 저장소 루트(호출 cwd 이름공간). */
  root: string;
  /** 1부터 시작. 최대 MAX_ROUNDS(probe 라운드 하나 포함 가능). 옛 체인은 최대 3이었다. */
  round: number;
  previousReviewId?: string;
  authors: string[];
  /** The model `"main"` in authors stood for when this round ran (the session's model then). Older records lack it. */
  mainModel?: string;
  highRisk: boolean;
  /** 변경 줄이 걸린 trigger marker id 목록(정보용). */
  triggers: string[];
  /** 검토한 파일과 검토 시점의 git blob. */
  files: CrossReviewFile[];
  /** 선택. 변경이 일관돼야 하는 의존 입력(명세·계약·호출자)과 reviewer가 본 시점의 git blob. 심사 대상이 아니고 files에 들지 않지만 통과에 묶인다. */
  inputs?: CrossReviewFile[];
  /** 안전 필터·변경 없음 등으로 검토에서 빠진 파일과 이유. 이 파일은 통과가 덮지 않는다. */
  skipped: { path: string; reason: string }[];
  /** 비밀로 보여 값을 가린 채 검토한 파일과 가린 횟수. */
  redacted?: { path: string; matches: number }[];
  reviewers: CrossReviewReviewer[];
  findings: CrossReviewFinding[];
  /** probe 라운드(probeResults를 받은 라운드)에서만 있다. 이 필드가 비어 있지 않으면 그 라운드가 체인의 probe 라운드다. */
  probeResults?: CrossReviewProbeResultMeta[];
  /** probe 라운드에서 reviewer가 결과를 받은 finding마다 내린 판단(자문). resolve 규칙에는 영향이 없다. */
  verdicts?: CrossReviewVerdict[];
  /** 2회차 diff의 기준이 되는 검토 시점 내용 사본 위치. */
  snapshotDir: string;
  /** A round can pass only if all required reviewers answered successfully. */
  passable: boolean;
  /** Read-only advisory outcome from the old record format. */
  advisory?: CrossReviewAdvisoryOutcome;
  /** A new chain started while this session's earlier chains over the same files were still open: their tips and why they could not close. */
  supersedes?: { reviewId: string; reason: string }[];
  /** First high-risk round only: the structural pre-check(s) of the same code files it relied on (2026-12-09), whether any of
   *  those files changed since, and whether the pre-check call failed (then no structural opinion was given). */
  precheck?: { ids: string[]; contentChanged: boolean; failed: boolean; omitted?: string[] };
  /** Limits the author declared accepted, shown to the reviewers (2026-12-09). Carried along the chain. */
  acceptedLimits?: string[];
  /** The one user-approved full review after the code-review cap of the work unit (2026-12-09). */
  capExtension?: { reason: string; userQuote: string; userQuoteAt?: string };
}

export interface CrossReviewResolution {
  id: string;
  /** preexisting·platform은 담당 reviewer가 probe 라운드에서 같은 판단을 내렸을 때만 받는다. */
  status: "fixed" | "refuted" | "limit" | "preexisting" | "platform";
  evidence: string;
  /** preexisting으로 닫을 때 reviewer가 확인한 기준 커밋(전체 sha). */
  baseline?: string;
  /** platform으로 닫을 때 그 플랫폼. */
  platform?: string;
}

export interface CrossReviewResolveRecord {
  type: "cross-review-resolve";
  ts: string;
  reviewId: string;
  /** 1회차부터 reviewId까지의 체인. */
  chain: string[];
  /** 이번 호출이 받아들인 판정만. 이전 호출의 판정은 같은 체인의 앞선 resolve 기록에 있다. */
  resolutions: CrossReviewResolution[];
  /** 체인 전체에서 아직 판정이 없는 finding id. */
  open: string[];
  pass: boolean;
  /** resolve 시점의 파일 내용(git blob). pass일 때만 게이트가 덮는 내용으로 쓴다. */
  files: CrossReviewFile[];
  /** 선택. 체인 마지막 라운드가 본 의존 입력의 blob. pass일 때 게이트가 이 입력이 그대로인 동안만 files를 덮는 것으로 본다. */
  inputs?: CrossReviewFile[];
  /** Main acceptance after the review budget was spent (2026-12-09): Main closed these blocking findings without a reviewer verdict. */
  acceptedBy?: "main";
  mainClosed?: string[];
}

export interface CrossReviewWaiverRecord {
  type: "cross-review-waiver";
  ts: string;
  root: string;
  /** 사용자의 명시 지시를 근거로 Main이 적은 사유. */
  reason: string;
  files: { path: string; blob: string; reasons: string[] }[];
}

/**
 * 2026-10-29 전 원장에만 있는 기록: 필수 reviewer가 끝난 뒤에 끝난 자문 reviewer의 결과(2026-10-27 도입, 같은 날 사용자 결정으로 자문 자리 제거). 그 라운드
 * 기록(reviewId)에 붙으며 findings(R<n>-ADV-*)는 그 체인의 열린 지적이다. 한 reviewId에 처음 기록된 것만 유효하다. 새 기록은 쓰지 않고 읽기만 한다.
 */
export interface CrossReviewAdvisoryRecord {
  type: "cross-review-advisory";
  ts: string;
  reviewId: string;
  round: number;
  reviewer: CrossReviewReviewer;
  findings: CrossReviewFinding[];
  /** probe 라운드에 늦게 답한 자문의 판단(자문). 라운드 기록의 verdicts와 같은 규칙으로 채운다. */
  verdicts?: CrossReviewVerdict[];
}

/**
 * One structural pre-check (round 0) of code files before the first high-risk review (2026-12-09). Recorded once the call was
 * made, also when it failed; at most one per work unit. It is not a review and never covers a pass.
 */
export interface CrossReviewPrecheckRecord {
  type: "cross-review-precheck";
  ts: string;
  precheckId: string;
  sessionId: string;
  root: string;
  repo?: string;
  files: CrossReviewFile[];
  model?: string;
  /** started: appended before the call; a pre-check whose last row is still started was spent without an opinion. */
  status: "started" | "ok" | "failed";
  omitted?: string[];
  error?: string;
}

export type CrossReviewLedgerRecord = CrossReviewRecord | CrossReviewResolveRecord | CrossReviewWaiverRecord | CrossReviewAdvisoryRecord | CrossReviewPrecheckRecord;

/**
 * 시작 거절 Maker 자동 재발주 기록(2026-11-18 사용자 결정, lib/start-reject-fallback.ts). 같은 child 안에서 첫 요청이 공급자에서
 * 거절돼 다음 모델로 한 번 바뀐 일과 그 끝을 남긴다. read()의 이력 요약에는 섞이지 않는다.
 * - redispatched: 다음 모델로 자동 재발주했다.
 * - no-replacement: 쓸 수 있는 다음 모델이 없어 재발주하지 않았다.
 * - replacement-rejected: 대체 모델도 첫 요청에서 거절돼 멈췄다.
 */
export interface StartRejectRecord {
  type: "start-reject";
  ts: string;
  /** 부모(발주한) 세션 id. */
  sessionId: string;
  /** child canonical agent id. */
  agentId: string;
  stage: "redispatched" | "no-replacement" | "replacement-rejected";
  fromModel: string;
  /** 원 공급자 오류 원문. */
  error: string;
  toModel?: string;
  replacementError?: string;
  /** 이 세션에서 같은 모델이 앞서 같은 식으로 거절됐는가. */
  repeat: boolean;
}

export type AnyLedgerRecord = LedgerRecord | CrossReviewLedgerRecord | StartRejectRecord;

export interface RoutingLedger {
  /** 실패해도 던지지 않는다. 기록 실패가 발주를 막으면 안 된다. 저장 성공 여부를 돌려준다. */
  append(record: AnyLedgerRecord): boolean;
  /** 실패하면 빈 목록. 깨진 줄은 건너뛴다. sessionId를 주면 복원·재작업용으로 파일 전체에서 그 세션만 읽는다. */
  read(sessionId?: string): LedgerRecord[];
}

/** 실행 프로필의 agent 루트. prompt-compact의 AGENT_DIR과 같은 관례이며 CUELO의 steering-received.jsonl과 같은 자리다. */
export const DEFAULT_LEDGER_PATH = join(import.meta.dir, "..", "..", "routing-ledger.jsonl");

// 요약은 최근 기록만 쓴다. 파일 전체를 매 route마다 읽지 않도록 꼬리만 읽는다.
// dispatch 한 줄은 약 400B라 1MiB면 수천 건이고 최근 30건 창에는 충분하다.
const TAIL_BYTES = 1 << 20;

export function createRoutingLedger(path: string, onError?: (error: unknown) => void): RoutingLedger {
  return {
    append(record) {
      try {
        mkdirSync(dirname(path), { recursive: true });
        appendFileSync(path, `${JSON.stringify(record)}\n`, "utf8");
        return true;
      } catch (error) {
        onError?.(error);
        return false;
      }
    },
    read(sessionId) {
      let fd: number | undefined;
      try {
        fd = openSync(path, "r");
        const size = fstatSync(fd).size;
        const start = sessionId === undefined ? Math.max(0, size - TAIL_BYTES) : 0;
        const bytes = new Uint8Array(size - start);
        readSync(fd, bytes, 0, bytes.length, start);
        let text = new TextDecoder().decode(bytes);
        // 꼬리 읽기의 첫 줄은 잘렸을 수 있다.
        if (start > 0) text = text.slice(text.indexOf("\n") + 1);
        return text.split("\n").flatMap((line) => {
          if (!line.trim()) return [];
          try {
            const parsed = JSON.parse(line) as LedgerRecord;
            return parsed && (parsed.type === "dispatch" || parsed.type === "outcome" || parsed.type === "verdict")
              && (sessionId === undefined || parsed.sessionId === sessionId) ? [parsed] : [];
          } catch {
            return [];
          }
        });
      } catch (error) {
        if ((error as { code?: string } | null)?.code !== "ENOENT") onError?.(error);
        return [];
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    },
  };
}

/** Read all review records. Publication treats errors other than a missing ledger as unknown evidence. */
export function readCrossReviewRecords(path: string, strict = false): CrossReviewLedgerRecord[] {
  let text: string;
  try {
    if (strict) {
      const entry = lstatSync(path, { throwIfNoEntry: false, bigint: true });
      if (!entry) return [];
      if (!entry.isFile()) throw new Error("Review ledger is not a regular file.");
      const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
      try {
        const opened = fstatSync(fd, { bigint: true });
        if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino) {
          throw new Error("Review ledger was replaced while opening it.");
        }
        // Only newline-terminated rows are complete; the unterminated tail is an append in progress, as if read just
        // before it. Completed rows must be valid UTF-8: a replacement character could hide a path or type. A BOM is
        // kept, so a BOM-prefixed row fails to parse as it is written.
        const bytes = readFileSync(fd);
        const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
        const complete = bytes.subarray(0, bytes.lastIndexOf(0x0a) + 1);
        try { text = decoder.decode(complete); }
        catch {
          let start = 0, number = 1;
          for (let end = complete.indexOf(10); end >= 0; end = complete.indexOf(10, start), number++) {
            try { decoder.decode(complete.subarray(start, end)); }
            catch { throw unreadableLedgerLine(number); }
            start = end + 1;
          }
          throw new Error("Review ledger could not be decoded.");
        }
      } finally { closeSync(fd); }
    } else text = readFileSync(path, "utf8");
  } catch (error) {
    if (!strict) return [];
    throw error;
  }
  const records: CrossReviewLedgerRecord[] = [];
  const lines = text.split("\n");
  // A strict text ends with its last newline, so its final segment is empty and not a row.
  if (strict) lines.pop();
  for (const [index, line] of lines.entries()) {
    // A blank separator cannot carry review evidence. Never discard a BOM as whitespace.
    if (strict && !line.includes("\uFEFF") && !line.trim()) continue;
    if (!strict && !line.includes("cross-review") && !line.includes("\\u")) continue;
    try {
      const parsed = JSON.parse(line) as CrossReviewLedgerRecord;
      if (strict && (parsed?.type === "cross-review" || parsed?.type === "cross-review-resolve" || parsed?.type === "cross-review-precheck") &&
          (!Array.isArray(parsed.files) || parsed.files.some((file) => !file || typeof file.path !== "string" ||
            /^[A-Za-z]:[/\\]|^\\/.test(file.path) || file.path.includes("\0") ||
            file.path.split("/").some((part) => !part || part === "." || part === "..") || typeof file.blob !== "string" || !file.blob ||
            (file.symlink !== undefined && file.symlink !== true)))) throw unreadableLedgerLine(index + 1);
      if (parsed && (parsed.type === "cross-review" || parsed.type === "cross-review-resolve" || parsed.type === "cross-review-waiver" || parsed.type === "cross-review-advisory" || parsed.type === "cross-review-precheck")) records.push(parsed);
    } catch {
      if (strict) throw unreadableLedgerLine(index + 1);
    }
  }
  return records;
}

function unreadableLedgerLine(number: number): Error {
  return new Error(`Review ledger has an unreadable review row at line ${number}; the user must repair or remove this ledger line.`);
}

/** identity(sessionId·assignmentId·attemptId)와 관측된 canonical agentId가 모두 있어야 귀속 대상이다. */
export function hasIdentity(record: { sessionId?: unknown; assignmentId?: unknown; attemptId?: unknown; agentId?: unknown }): boolean {
  return typeof record.sessionId === "string" && record.sessionId.length > 0
    && typeof record.assignmentId === "string" && record.assignmentId.length > 0
    && typeof record.attemptId === "string" && record.attemptId.length > 0
    // agentId를 관측하지 못한 발주는 unobserved이며 정상 품질 기록이 아니다.
    && typeof record.agentId === "string" && record.agentId.length > 0;
}

/**
 * ok=명시 수용, rework=명시 재작업, held=수용 미확인, pending=판정 전,
 * aborted=운영 중단(failed/cancelled)이며 품질 실패가 아니다.
 */
export interface HistoryBucket { ok: number; rework: number; held: number; pending: number; aborted: number }
export interface RoutingHistory {
  workClass: string;
  focus: string | null;
  /** 요약에 쓴 attempt 수(최대 HISTORY_WINDOW). */
  attempts: number;
  /** identity가 없어 집계에서 뺀 발주 수. 과거 name-only 기록이 여기 든다. */
  unobserved: number;
  followed: HistoryBucket;
  switched: Record<string, HistoryBucket>;
  /** 관측 건수와 불확실성만 적는 중립 안내. 우열 판정도 자동 변경도 하지 않는다. */
  observation: string | null;
}

/** 같은 등급(HARD면 분야 포함)의 최근 발주만 본다. 오래된 배치 결과가 현재 후보 표를 대변하지 않게 한다. */
export const HISTORY_WINDOW = 30;

const emptyBucket = (): HistoryBucket => ({ ok: 0, rework: 0, held: 0, pending: 0, aborted: 0 });
/** 성공률 분모는 품질 판정이 끝난 attempt뿐이다. held·pending·운영 중단은 뺀다. */
const decided = (bucket: HistoryBucket) => bucket.ok + bucket.rework;

interface AttemptSample { dispatch: DispatchRecord; outcome: OutcomeRecord | null; verdict: VerdictRecord | null }

/** 같은 session에서 이름이 단 하나의 assignment를 가리킬 때만 명시 FINDING_ID 재발주를 연결한다. */
export function assignmentsByName(
  records: readonly LedgerRecord[],
  sessionId: string,
): Map<string, { assignmentId: string; lastAttempt: number }> {
  const known = new Map<string, { assignmentId: string; lastAttempt: number }>();
  const ambiguous = new Set<string>();
  if (!sessionId) return known;
  for (const record of records) {
    if (record.type !== "dispatch" || record.sessionId !== sessionId || !hasIdentity(record) || ambiguous.has(record.name)) continue;
    const previous = known.get(record.name);
    if (previous && previous.assignmentId !== record.assignmentId) {
      ambiguous.add(record.name);
      known.delete(record.name);
    } else {
      known.set(record.name, { assignmentId: record.assignmentId, lastAttempt: Math.max(previous?.lastAttempt ?? 0, record.attempt) });
    }
  }
  return known;
}

/** 기록된 ownership이 기대 형태일 때만 쓴다. 과거·손상 row는 null(미상)이며 빈 소유로 바꾸지 않는다. */
function ownershipOf(record: DispatchRecord): DispatchOwnership | null {
  const value = record.ownership;
  if (!value || typeof value.primaryDeliverable !== "string" || !Array.isArray(value.ownedPaths)
    || !value.ownedPaths.every((path) => typeof path === "string")
    || (value.workspace !== "shared" && value.workspace !== "isolated")) return null;
  return { primaryDeliverable: value.primaryDeliverable, ownedPaths: [...value.ownedPaths], workspace: value.workspace };
}

export interface ScopedAttempt {
  identity: AttemptIdentity;
  name: string;
  status: OutcomeRecord["status"] | "running";
  hasVerdict?: true;
  /** 그 attempt dispatch의 소유 계약. dispatch가 없거나 과거 형식이면 null(미상). */
  ownership: DispatchOwnership | null;
  /** 최신 outcome이 남긴 Maker 원 revision. 없거나 과거 형식이면 null(미상)이며 추정으로 채우지 않는다. */
  sourceRevision: string | null;
}

/** 같은 session에서 identity가 있는 attempt를 원장에서 복원한다. dispatch·outcome·verdict 어느 것으로도 등록된다. */
export function scopedAttempts(records: readonly LedgerRecord[], sessionId: string): ScopedAttempt[] {
  if (!sessionId) return [];
  const byAttempt = new Map<string, ScopedAttempt>();
  const order: string[] = [];
  for (const record of records) {
    if (!hasIdentity(record) || record.sessionId !== sessionId) continue;
    const key = attemptKey(record);
    const entry = byAttempt.get(key) ?? {
      identity: {
        sessionId: record.sessionId,
        assignmentId: record.assignmentId,
        attempt: record.attempt,
        attemptId: record.attemptId,
        agentId: record.agentId,
        jobId: record.jobId,
      },
      name: "",
      status: "running",
      ownership: null,
      sourceRevision: null,
    };
    if (record.type === "dispatch") {
      entry.name = record.name;
      entry.ownership = ownershipOf(record);
    } else if (record.type === "outcome") {
      entry.status = record.status;
      entry.sourceRevision = typeof record.sourceRevision === "string" && record.sourceRevision.trim() ? record.sourceRevision.trim() : null;
    } else if (record.type === "verdict") {
      entry.hasVerdict = true;
    }
    if (!byAttempt.has(key)) order.push(key);
    byAttempt.set(key, entry);
  }
  return order.map((key) => byAttempt.get(key)!);
}

export interface OpenHeldVerdict {
  identity: AttemptIdentity;
  name: string;
}

/**
 * 같은 session에서 마지막 판정이 held로 남은 assignment. 같은 assignment의 뒤 판정(재개 attempt의 수용 등)이 있으면 닫힌 것이다.
 * 다른 발주가 같은 일을 대신했는지는 원장이 모른다. 닫을지와 어떤 판정으로 닫을지는 Main이 정한다.
 */
export function openHeldVerdicts(records: readonly LedgerRecord[], sessionId: string): OpenHeldVerdict[] {
  if (!sessionId) return [];
  const names = new Map<string, string>();
  const latest = new Map<string, VerdictRecord>();
  for (const record of records) {
    if (!hasIdentity(record) || record.sessionId !== sessionId) continue;
    if (record.type === "dispatch") names.set(record.assignmentId, record.name);
    else if (record.type === "verdict") latest.set(record.assignmentId, record);
  }
  return [...latest.values()]
    .filter((record) => record.verdict === "held")
    .map((record) => ({
      identity: {
        sessionId: record.sessionId,
        assignmentId: record.assignmentId,
        attempt: record.attempt,
        attemptId: record.attemptId,
        agentId: record.agentId,
        jobId: record.jobId,
      },
      name: names.get(record.assignmentId) ?? "",
    }));
}

/** 정확한 triple로만 잇는다. sessionId·assignmentId·attemptId 중 하나라도 다른 기록은 붙이지 않는다. */
const attemptKey = (record: AttemptIdentity) => `${record.sessionId}\u0000${record.assignmentId}\u0000${record.attemptId}`;

/** 정확한 identity triple로 dispatch·outcome·verdict를 묶는다. identity 없는 발주는 버리지 않고 따로 모은다. */
function samplesOf(records: readonly LedgerRecord[]): { samples: AttemptSample[]; unscopedDispatches: DispatchRecord[] } {
  const byAttempt = new Map<string, AttemptSample>();
  const order: string[] = [];
  const unscopedDispatches: DispatchRecord[] = [];
  for (const record of records) {
    if (!hasIdentity(record)) {
      if (record.type === "dispatch") unscopedDispatches.push(record);
      continue;
    }
    const key = attemptKey(record);
    if (record.type === "dispatch") {
      // 같은 triple이 다시 오면 첫 dispatch를 유지한다. 재발행 기록이 앞선 시도를 이중 집계하지 않게 한다.
      if (!byAttempt.has(key)) {
        byAttempt.set(key, { dispatch: record, outcome: null, verdict: null });
        order.push(key);
      }
      continue;
    }
    const sample = byAttempt.get(key);
    if (!sample) continue;
    if (record.type === "outcome") sample.outcome = record;
    else sample.verdict = record;
  }
  return { samples: order.map((key) => byAttempt.get(key)!), unscopedDispatches };
}

/** attempt 하나를 품질 버킷에 넣는다. 실행 상태만으로 품질을 정하지 않는다. */
function classify(sample: AttemptSample): keyof HistoryBucket {
  const status = sample.outcome?.status ?? null;
  switch (sample.verdict?.verdict) {
    case "accepted":
      // 수용은 그 attempt가 실제로 완료됐을 때만 성공이다.
      return status === "completed" ? "ok" : "pending";
    case "rework":
      // 재작업 판정은 운영 상태와 무관한 품질 실패다.
      return "rework";
    case "held":
      return "held";
    default:
      // 운영 실패·취소는 Main이 구현 결함을 evidence와 함께 판정하기 전까지 품질 실패가 아니다.
      return status === "failed" || status === "cancelled" ? "aborted" : "pending";
  }
}

const counts = (bucket: HistoryBucket) =>
  `판정 ${decided(bucket)}건(수용 ${bucket.ok}·재작업 ${bucket.rework}), 보류 ${bucket.held}·대기 ${bucket.pending}·운영중단 ${bucket.aborted}`;

export function summarizeHistory(records: readonly LedgerRecord[], workClass: string, focus: string | null): RoutingHistory {
  const inScope = (dispatch: DispatchRecord) =>
    dispatch.workClass === workClass && (workClass !== "HARD" || dispatch.focus === focus);
  const { samples, unscopedDispatches } = samplesOf(records);
  const unobserved = unscopedDispatches.filter(inScope).length;
  const scoped = samples
    .filter((sample) => inScope(sample.dispatch) && sample.dispatch.recommendedModel !== null)
    .slice(-HISTORY_WINDOW);
  const followed = emptyBucket();
  const switched: Record<string, HistoryBucket> = {};
  for (const sample of scoped) {
    const { dispatch } = sample;
    const same = dispatch.chosenModel === dispatch.recommendedModel && dispatch.chosenEffort === dispatch.recommendedEffort;
    const bucket = same ? followed : (switched[`${dispatch.chosenModel}:${dispatch.chosenEffort}`] ??= emptyBucket());
    bucket[classify(sample)] += 1;
  }
  let observation: string | null = null;
  if (scoped.length > 0) {
    const parts = [`추천 따름 ${counts(followed)}`];
    for (const [value, bucket] of Object.entries(switched)) parts.push(`대체 ${value} ${counts(bucket)}`);
    const excluded = unobserved > 0 ? ` identity 없는 과거 발주 ${unobserved}건은 집계에서 제외했습니다.` : "";
    observation = `최근 ${scoped.length}건: ${parts.join("; ")}. 건수와 불확실성만 적으며 우열 판정이나 기준 자동 변경은 하지 않습니다.${excluded}`;
  }
  return { workClass, focus, attempts: scoped.length, unobserved, followed, switched, observation };
}
