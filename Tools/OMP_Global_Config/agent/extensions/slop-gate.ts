import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { completeReviewer } from "./cross-review";
import { agyAccountSetting, agySlug, journalAgy, runAgy, type AgyRun } from "./lib/agy-headless";
import { AFTER_CHANGES } from "./lib/call-order";
import { ReviewerCallError } from "./lib/cross-review";
import { modelRoleSelector } from "./lib/model-routes";
import { slopLedgerPath } from "./lib/slop-gate";
import { reviewFiles, resolveFindings, SlopCheckRefusal, type Judge, type Lang, type SlopDeps } from "./slop-gate/review";

/**
 * 밖에 보이는 산출물 AI 슬롭 게이트의 세션 쪽. `slop_check` 도구만 등록한다: 보이는 산출물만 모델로 심사하고 sha256 통과를 원장에 남긴다.
 * 쓰기 뒤 안내와 턴 끝 경고는 2026-12-25 사용자 결정으로 없앴다. 저장소 안 산출물은 git_finalize의 slop-gate가 맡는다
 * (가운뎃점 정규식 규칙만 커밋을 막는다). 무엇이 대상인지는 lib/slop-gate.ts의 classify가 정한다(공개 선언은 필요 없다).
 */

/** 판정 slot. 값이 `agy/<model>`일 때만 agy가 판정하고, 없거나 다른 형태면 기존 필수 reviewer가 판정한다. */
export const SLOP_JUDGE_ROLE = "slopJudge";
/**
 * agy 판정 상한. 2026-12-06 사용자 결정(「발주시간 걸려서 못받는 네온도구들은 좀 상한을 넉넉하게」)으로 300초에서 cross_review agy 자리와 같은
 * 480초로, 2026-12-07 네온 high 고정에 맞춰 720초로 올렸다. 2026-12-17 판정 모델이 Neon medium으로 내려와 300초로 줄였다. 이 시간이 지나야 기존 reviewer가 판정하므로
 * 그만큼 slop_check가 늦게 끝날 수 있다.
 */
const AGY_JUDGE_TIMEOUT_MS = 300_000;

/**
 * agy headless 판정자(2026-12-05 사용자 결정 「그리고 슬롭게이트를 바꿔버리자저걸로」). 도구가 전부 거부된 글 전용 실행으로 한 번 부르고,
 * schema로 강제한 structured_output만 판정으로 돌려준다. 자유 서술 응답은 읽지 않는다. 쓸 수 없으면 던져서 기존 reviewer가 판정하게 한다.
 */
export function agyJudge(slug: string, account: string | undefined, run: AgyRun = runAgy): Judge {
  return async ({ system, prompt, schema }, signal) => {
    const result = await run({ model: slug, account, prompt: `${system}\n\n${prompt}`, effortFrom: prompt, jsonSchema: schema, timeoutMs: AGY_JUDGE_TIMEOUT_MS, signal });
    if (!result.ok) throw new ReviewerCallError(`agy unavailable (${result.kind}): ${result.message}`, `agy/${slug}`);
    return { model: result.model, text: JSON.stringify(result.json) };
  };
}

/** 이 cwd의 설정이 고른 판정자. `modelRoles.slopJudge`가 `agy/<model>`일 때만 있다. */
export async function configuredJudge(cwd: string, run: AgyRun = runAgy): Promise<Judge | undefined> {
  const slug = agySlug(await modelRoleSelector(cwd, SLOP_JUDGE_ROLE));
  return slug === undefined ? undefined : agyJudge(slug, await agyAccountSetting(cwd), run);
}

/** "main" 저자를 풀 이 세션의 현재 모델 selector. */
function currentModel(ctx: ExtensionContext): string | undefined {
  const current = ctx.models.current() ?? ctx.model;
  return current ? `${current.provider}/${current.id}` : undefined;
}

export interface SlopCheckParams {
  action?: string;
  files?: string[];
  lang?: Lang;
  authors?: string[];
  reviewId?: string;
  resolutions?: { id: string; status: string; evidence: string }[];
}

type SlopCheckResult = { text: string; isError: boolean; details?: { refused: { by: "slop-gate" } } };

function slopRefusal(text: string): SlopCheckResult {
  return { text: `[refused by slop-gate] Not executed.\n${text}`, isError: false, details: { refused: { by: "slop-gate" } } };
}

/** Tool body with injectable reviewer dependencies. */
export async function executeSlopCheck(params: SlopCheckParams, ctx: Pick<ExtensionContext, "agent" | "cwd">, deps: SlopDeps, signal: AbortSignal): Promise<SlopCheckResult> {
  try {
    signal.throwIfAborted();
    return await checkSlop(params, ctx, deps, signal);
  } catch (error) {
    if (!(error instanceof SlopCheckRefusal) || signal.aborted) throw error;
    return slopRefusal(error.message);
  }
}

async function checkSlop(params: SlopCheckParams, ctx: Pick<ExtensionContext, "agent" | "cwd">, deps: SlopDeps, signal: AbortSignal): Promise<SlopCheckResult> {
  const action = params.action ?? "review";
  if (action === "resolve") {
    if (ctx.agent?.kind === "sub") throw new SlopCheckRefusal("slop_check resolve is Main-only: a pass by refutation is recorded only by Main. Report the reviewId and your proposed refutation with evidence per finding; Main checks it and resolves.");
    if (!params.reviewId) throw new Error("resolve requires reviewId.");
    const result = resolveFindings(params.reviewId, params.resolutions ?? [], deps);
    const done = result.open.length === 0 && result.stale.length === 0 && result.rejected.length === 0;
    const next = result.stale.length > 0 ? "Some files changed after the review; run slop_check on them again (a changed file needs a new review)."
      : result.open.length > 0 ? "Findings without an accepted refutation remain open: fix the file and run slop_check again, or refute them with evidence."
        : result.rejected.length > 0 ? "Some resolutions were rejected (see rejected[])." : "All findings are closed; the passes are recorded for the exact reviewed bytes.";
    const text = JSON.stringify({ ...result, next }, null, 2);
    return !done && !signal.aborted ? slopRefusal(text) : { text, isError: signal.aborted };
  }
  if (action !== "review") throw new Error(`Unknown action ${JSON.stringify(action)}; use "review" or "resolve".`);
  if (!params.files || params.files.length === 0) throw new Error("review requires files.");
  const outcome = await reviewFiles(params.files, params.lang, { ...deps, authors: params.authors ?? deps.authors }, signal);
  const open = outcome.files.filter((file) => file.status === "findings");
  const errors = outcome.files.filter((file) => file.status === "error");
  const skipped = outcome.files.filter((file) => file.status === "internal");
  const reviewed = outcome.files.length - skipped.length;
  const next = errors.length > 0 ? "Some files could not be reviewed (see error); none of them has a pass. For a required reviewer failure read reviewers[].error and raw: it says whether the answer was invalid JSON (with the parser error) or valid JSON in the wrong shape. Do not retry with unchanged input or change the artifact's punctuation as a protocol workaround. diagnosticFindings do not count as a pass."
    : open.length > 0 ? "Fix each finding in the file (then run slop_check again on the new content), or, for a false positive, have Main close it with slop_check {action:\"resolve\", reviewId, resolutions:[{id, status:\"refuted\", evidence}]}. A changed file needs a new review."
      : reviewed > 0 ? "Every visible artifact reviewed has a pass for its exact content." : "No visible artifact was reviewed.";
  const note = skipped.length === 0 ? "" : ` ${skipped.length} file(s) are not visible artifacts or are raw data (markdown not declared in .slop-gate.json visible, internal record, code, test, generated, not a visible format, or a csv over 400000 bytes; see reason): they were not read, not sent to a reviewer and have no pass; the slop gate does not apply to them.`;
  const text = JSON.stringify({ ...outcome, next: next + note }, null, 2);
  if (!signal.aborted && errors.length > 0 && outcome.files.every((file) => file.refused || file.status === "internal" || file.status === "already-passed")) {
    return slopRefusal(text);
  }
  return { text, isError: signal.aborted || errors.length > 0 };
}

export default function slopGate(pi: ExtensionAPI): void {
  const z = pi.zod;
  pi.registerTool({
    name: "slop_check", label: "Slop Check", loadMode: "discoverable", approval: "read", ...AFTER_CHANGES,
    description: "Review visible artifacts, not source/internal files or undeclared Markdown (.slop-gate.json visible adds targets). files + authors; text goes to one reviewer selected by author family (Anthropic author → OpenAI slot, else Anthropic slot). Only when modelRoles.slopJudge is agy/<model> does the agy judge (Google) go first, with that reviewer as fallback. Only detected Korean/English gets style passes. Re-review changed bytes. Main-only resolve: reviewId + resolutions[{id,status:\"refuted\",evidence}]. Advisory on-demand review: it never blocks commit or turn end (only the deterministic middle-dot rule blocks git_finalize); never bypass errors.",
    parameters: z.object({
      action: z.string().optional().describe("review(default) or resolve"),
      files: z.array(z.string()).optional().describe("cwd or home,/mnt/<drive>; excludes /tmp,~/.omp,~/.cache,node_modules,.git"),
      lang: z.enum(["ko", "en", "both"]).optional().describe("Short-text hint, not language override"),
      authors: z.array(z.string()).optional().describe("Author selectors; default main"),
      reviewId: z.string().optional(),
      resolutions: z.array(z.object({ id: z.string(), status: z.string(), evidence: z.string() })).optional(),
    }) as never,
    async execute(_id, params, signal, _onUpdate, ctx) {
      const abort = signal ?? new AbortController().signal;
      const judge = await configuredJudge(ctx.cwd, journalAgy(ctx, "slop-gate"));
      const result = await executeSlopCheck(params as SlopCheckParams, ctx, {
        cwd: ctx.cwd, ledgerPath: slopLedgerPath(), mainModel: currentModel(ctx),
        complete: (lane, system, prompt, attempt) => completeReviewer(lane, prompt, ctx, attempt, { system, purpose: "slop-gate" }),
        ...(judge ? { judge } : {}),
      }, abort);
      return { content: [{ type: "text", text: result.text }], isError: result.isError, ...(result.details ? { details: result.details } : {}) };
    },
  });
}