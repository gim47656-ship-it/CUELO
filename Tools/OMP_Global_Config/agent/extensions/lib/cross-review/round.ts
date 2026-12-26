// review 동작: 한 라운드를 준비하고 검토자를 불러 원장에 기록한다.
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import type { Effort } from "@oh-my-pi/pi-ai";
import type {
  CrossReviewFile, CrossReviewFinding, CrossReviewPrecheckRecord, CrossReviewProbeResultMeta, CrossReviewRecord, CrossReviewResolution,
  CrossReviewReviewer, CrossReviewUsage, CrossReviewVerdict,
} from "../routing-ledger";
import { beforeModelAbort } from "../model-routes";
import {
  type ChangedFile, type ChangedLine, CrossReviewRefusal, DELETED_BLOB, LANE_TAG, type Lane, MAX_CONCURRENT_BATCHES, MAX_INPUT_BYTES,
  MAX_RECORDED_ROUNDS, MAX_REVIEW_ROUND_MS, RESULT_EXCERPT_CHARS, REVIEW_TIMEOUT_MS, type ReviewInput, ReviewerCallError, SLOT,
  type SessionRun, digest, pathKey, realOf, utf8,
} from "./common";
import {
  type LeadSource, detectHidingLeads, detectMarkers, isCodeFile, isDocFile, isTestFile, markBlockComments, parseChangedLines,
} from "./classify";
import {
  POLICY_SKIP_REASON, changedInputs, collectChanges, collectChangesSince, currentBlobs, currentInputBlobs, deltaDiff, hardSecretPath,
  hashBytes, numbered, policyGuidance, rawBlobId, readRoundEntry, readSnapshot, redactSecrets, repositoryId, resolveBaseRevision,
  resolveRepoTargets, rewrittenShare, secretPath, writeSnapshot,
} from "./git-inputs";
import {
  ACCEPTANCE_FILE, type CheckCwds, type CheckedRecord, type FindingEvidence, type RecordedPart, type ReviewPartResult, UncountedCheck,
  acceptanceBinding, acceptedChecks, blockerOf, chainPaths, checkOutcomes, classifiesFindings, criterionFound, deltaBlockReason,
  failedCheckNote, fileBinding, finalFixSlot, findReview, findingLane, findingPath, findingRound, lineRanges, narrowFinding, ownerConfirmed,
  potentialBlockerOf, probeBinding, probeWithdrawals, resolutionsHint, reviewedBlobs, reviewerClosures, roundBinding, staleProbeRounds,
  survivingChecks, uncountedCheck, verifiableBlockers,
} from "./records";
import {
  type AcceptedLimits, type CrossReviewAction, MAX_REVIEW_BATCHES, MIN_BATCH_CHANGE_BYTES, type ParsedVerdict, type PriorReviewEvidence,
  REVIEW_SYSTEM, type ReviewDeps, type ReviewPart, type ReviewProgress, type ReviewResult, type ReviewerCompletion, type ReviewerOutcome,
  type ReviewerProgressState, authorFamily, buildReviewPrompt, codeReviewLanes, continuedLanes, describeProgress, isReviewerLimit,
  limitRetryLanes, needsRun, parseReviewerOutput, planReviewPrompts, readReviewerOutcome, reviewerOutage, runBatches,
} from "./reviewer";
import {
  CAP_EXTENSION_QUOTE, CAP_EXTENSION_REASON, MAX_WORK_UNIT_REVIEWS, MAX_WORK_UNIT_REVIEW_SECONDS, acquirePrecheckLock, acquireReviewLock,
  attemptOf, chainFindingsOf, chainOf, concreteAuthors, describeNext, holdText, interruption, lateAdvisories, nextReview, openChainRefusal,
  openSessionChains, partFile, pendingPrechecks, pendingReview, reserveUnitSlot, retryDecision, retryHold, retryTime, reusedAnswer,
  reviewerRetryDeadline, unfinishedAttempt, unitSpent, workUnitHold, workUnitReviews,
} from "./budget";
import {
  MAX_REFERENCES, PREVIOUS_ROUND_MARK, attestProbeScopes, byteFacts, checkAcceptedLimits, collectContextFiles, collectNamedChanges,
  collectReferences, fixSubmissions, inputsUsedByChecks, markDuplicates, mentionsPath, planInputs, prepareProbeResults, prepareUserRequest,
  priorReviewEvidence, selectObservedRuns, verificationPrompt, withInputWarning, writeContextFiles,
} from "./review-inputs";
import { latestChange } from "./gate";

// Missing policy identity disables reuse. The installed producer and rules can change across restarts.
function reviewPolicyIdentity(): string | undefined {
  try {
    // Every module of this folder decides what a review means, so all of them share the first field.
    const modules = readdirSync(new URL("./", import.meta.url)).filter((name) => name.endsWith(".ts")).sort()
      .map((name) => digest(readFileSync(new URL(name, import.meta.url))));
    return [digest(modules.join(":")), ...[
      new URL("../../cross-review.ts", import.meta.url),
      new URL("../../../rules/harness-policy.json", import.meta.url),
      new URL("../../../rules/cross-review-procedure.md", import.meta.url),
    ].map((url) => digest(readFileSync(url)))].join(":");
  } catch { return undefined; }
}
const loadedReviewPolicy = reviewPolicyIdentity();

// Immediately preceding installation, for held reviews only. Recompute the full digest with
// current harness policy, model configuration and prompt bytes, never just the material key.
function priorRecoveryPolicy(policy: string): string {
  return [
    "2ab2ce8a1013265730e0dc8305f99dd1b5ab576b33b27dbe0250e1e4a82b607c",
    "a185deeb57921e99e6d65f7f652f90ce6ca680ce2f7b61b7898ceacb1aca1355",
    policy.split(":")[2],
    "9d4bbae1039ba233a20f2cc8eff28b41aedece5b18bb5936cd2e5b953598604d",
  ].join(":");
}

export async function runReview(input: ReviewInput, deps: ReviewDeps, signal: AbortSignal): Promise<ReviewResult> {
  const admission: (() => void)[] = [];
  try {
    return await reviewRound(input, deps, signal, admission);
  } catch (error) {
    if (!(error instanceof UncountedCheck) || !deps.runCheck) throw error;
    for (const release of admission.splice(0).reverse()) release();
    const run = await deps.runCheck(error.check);
    if (!run) throw error;
    if (run.exitCode !== 0) throw new CrossReviewRefusal(error.message + failedCheckNote(error.check, run));
    return await runReview({ ...input, sessionRuns: [...(input.sessionRuns ?? []), run] }, { ...deps, runCheck: undefined }, signal);
  } finally {
    for (const release of admission.reverse()) release();
  }
}

async function reviewRound(input: ReviewInput, deps: ReviewDeps, signal: AbortSignal, admission: (() => void)[]): Promise<ReviewResult> {
  const now = deps.now ?? (() => new Date());
  let records = deps.readAll();
  const requested = input.previousReviewId;
  const prior = requested ? findReview(records, requested) as CheckedRecord | undefined : undefined;
  const failed = requested && prior?.passable ? pendingReview(records, requested, !!input.probeResults?.length) : prior;
  const retry = attemptOf(failed);
  const requestedId = retry ? failed!.reviewId : requested;
  const logicalParent = retry?.parent ?? requestedId;
  let recovery: string | undefined;
  let promptRuns = input.sessionRuns ?? [];
  if (logicalParent) {
    admission.push(acquireReviewLock(deps, logicalParent, `The next review of ${logicalParent} is still running. Wait for its result instead of continuing twice.`));
    // Serialize the ledger successor read and append across processes.
    records = deps.readAll();
    if (retry && !attemptOf(findReview(records, requestedId!))) {
      throw new CrossReviewRefusal("The incomplete attempt could not be reread from the review ledger. No reviewer was called.");
    }
  }
  if (retry) {
    if (pathKey(retry.cwd) !== pathKey(deps.cwd)) {
      throw new CrossReviewRefusal(`Retry the failed review from its original cwd (${retry.cwd}).`);
    }
    if (records.some((record) => record.type === "cross-review" && (record as CheckedRecord).retryOf === requestedId)) {
      throw new CrossReviewRefusal("That attempt already has a retry. Use its latest reviewId.");
    }
    const decision = retryDecision(records, findReview(records, requestedId!) as CheckedRecord);
    if (decision.hold) {
      if (!decision.recovery || requested !== requestedId || input.maker || !deps.confirmRecovery ||
          failed!.sessionId !== deps.sessionId || (retry.parent && findReview(records, retry.parent)?.sessionId !== deps.sessionId))
        throw new CrossReviewRefusal(decision.hold);
      recovery = decision.recovery;
      // Freeze only the evidence sent to reviewers. All later checks still count for resolve.
      if (deps.promptAt) {
        const before = Date.parse(failed!.ts) - Math.max(0, ...failed!.reviewers.map(r => r.elapsedMs));
        const prompt = deps.promptAt(failed!.promptEntries, before);
        if (failed!.round === 1) input = { ...input, userRequest: prompt.request };
        promptRuns = prompt.runs;
      }
    }
    if (!!failed!.probeResults?.length !== !!input.probeResults?.length) {
      throw new CrossReviewRefusal(failed!.probeResults?.length
        ? "To retry a verdict-only probe, submit probeResults again."
        : "Retry the failed code review without probeResults.");
    }
    input = {
      ...input, previousReviewId: retry.parent, base: input.base || retry.base,
      files: [...new Set([...retry.files, ...input.files])],
      authors: [...new Set([...concreteAuthors(failed!.authors, failed!.mainModel), ...input.authors])],
      highRisk: failed!.highRisk || input.highRisk,
      inputs: input.inputs ?? retry.inputs, references: input.references ?? retry.references,
      verifyFixes: input.verifyFixes ?? !!failed!.verifyFixes,
      resolutions: input.resolutions ?? failed!.verifyFixes?.submissions ?? failed!.submittedResolutions,
      acceptance: input.acceptance.trim() ? input.acceptance : readFileSync(join(failed!.snapshotDir, ACCEPTANCE_FILE), "utf8"),
      supersedes: input.supersedes,
      acceptedLimits: input.acceptedLimits ?? failed!.acceptedLimits,
      capExtension: input.capExtension ?? failed!.capExtension,
    };
  }
  const given = [...new Set(input.files.map((file) => file.trim()).filter(Boolean))];
  if (!input.previousReviewId) {
    // 둘을 따로 알리면 한 번에 하나씩 두 번 거절됐다(10-24 01:36).
    const missing = [
      ...(given.length === 0 ? ["files must list at least one cwd-relative path."] : []),
      ...(!input.acceptance.trim() ? ["acceptance must state the criteria the change is reviewed against."] : []),
    ];
    if (missing.length > 0) throw new Error(missing.join(" "));
  }

  const probeRound = (input.probeResults?.length ?? 0) > 0;
  const verifyFixes = input.verifyFixes === true;
  if (verifyFixes && (!input.previousReviewId || probeRound || input.references?.length || input.capExtension !== undefined)) {
    const known = input.previousReviewId ? chainOf(records, input.previousReviewId) : undefined;
    throw new CrossReviewRefusal(`verifyFixes requires previousReviewId after the code cap, without probeResults, references or capExtension. Fix this call: ${[
      ...(!input.previousReviewId ? ["add previousReviewId"] : []),
      ...(probeRound ? ["drop probeResults and put what each probe ran and printed in that finding's resolutions[].evidence"] : []),
      ...(input.references?.length ? ["drop references"] : []),
      ...(input.capExtension !== undefined ? ["drop capExtension"] : []),
      ...(!input.resolutions?.length ? [`add ${resolutionsHint(known ? verifiableBlockers(known, chainFindingsOf(records, known)) : new Set())}`] : []),
    ].join("; ")}.`);
  }
  if (probeRound && !input.previousReviewId) throw new Error("probeResults need previousReviewId: a probe round answers findings of an earlier round in the same chain.");
  if (input.acceptedLimits !== undefined) input = { ...input, acceptedLimits: checkAcceptedLimits(input.acceptedLimits) };
  // 2026-12-09 M4: the one user-approved full review after the code-review cap. Checked before anything is read or spent.
  const extension = input.capExtension !== undefined;
  if (extension) {
    const reason = typeof input.capExtension?.reason === "string" ? input.capExtension.reason.trim() : "";
    if (input.previousReviewId || probeRound || verifyFixes)
      throw new CrossReviewRefusal("capExtension refused: it applies to a new review that supersedes the capped chain(s), not to a later round, a probe or verifyFixes. Nothing was spent.");
    if (!retry && !input.supersedes?.length)
      throw new CrossReviewRefusal("capExtension refused: name the capped chain(s) in supersedes:[{reviewId, reason}]. Nothing was spent.");
    if (reason.length < CAP_EXTENSION_REASON)
      throw new CrossReviewRefusal(`capExtension refused: the reason must be at least ${CAP_EXTENSION_REASON} characters and say why the structure must change and that the user approved it. Nothing was spent.`);
    // The grant is tied to what Main cannot write: the user's own words, said after the cap (checked under the unit lock).
    const quote = typeof input.capExtension?.userQuote === "string" ? input.capExtension.userQuote.trim() : "";
    if (quote.length < CAP_EXTENSION_QUOTE)
      throw new CrossReviewRefusal(`capExtension refused: userQuote must quote at least ${CAP_EXTENSION_QUOTE} characters of the user's approval verbatim. Nothing was spent.`);
    if (!input.userMessages?.length)
      throw new CrossReviewRefusal("capExtension refused: no user-authored message of this session is available, so the user's approval cannot be shown. Nothing was spent.");
    const said = input.userMessages.filter(({ text }) => text.includes(quote)).sort((a, b) => b.at - a.at)[0];
    if (!said)
      throw new CrossReviewRefusal("capExtension refused: the quote was not found verbatim in any user-authored message of this session (assistant, tool and system text do not count). Nothing was spent.");
    input = { ...input, capExtension: { reason, userQuote: quote, userQuoteAt: new Date(said.at).toISOString() } };
  }
  // 빈 문자열은 base를 주지 않은 것으로 읽는다. 그 밖의 값은 다듬지 않고 그대로 검사한다(공백뿐인 값·앞뒤 공백은 resolveBaseRevision이 거절한다).
  const suppliedBase = input.base || undefined;
  if (suppliedBase !== undefined && input.previousReviewId) throw new Error("base applies to the first round only: a later round compares the current content with the previous round's snapshot, so a committed fix is reviewed by simply continuing the chain with previousReviewId.");
  let resolvedBase: string | undefined;
  let round = 1;
  let previous: CrossReviewRecord | undefined;
  let chain: CrossReviewRecord[] = [];
  let families: Lane[];
  if (input.previousReviewId) {
    const found = chainOf(records, input.previousReviewId);
    if (!found) throw new Error(`previousReviewId ${input.previousReviewId} is unknown or its chain is broken.`);
    chain = found;
    previous = chain.at(-1)!;
    const usedProbe = chain.find((record) => record.probeResults?.length);
    if (!previous.passable) throw new CrossReviewRefusal(`${previous.reviewId} has an unusable reviewer answer and can never pass. Start a new review without previousReviewId.`);
    const successor = records.find((record) => record.type === "cross-review" && record.previousReviewId === previous!.reviewId);
    if (successor?.type === "cross-review") throw new CrossReviewRefusal(`${previous.reviewId} already has a round ${successor.round} (${successor.reviewId}).`);
    const pending = pendingReview(records, previous.reviewId, probeRound);
    if (pending && pending.reviewId !== requestedId) {
      throw new CrossReviewRefusal(`Round ${pending.round} is incomplete. Retry with previousReviewId "${pending.reviewId}".`);
    }
    if (probeRound) {
      if (usedProbe) throw new CrossReviewRefusal(`Round limit: this chain already used its one probe round (${usedProbe.reviewId}).`);
      if (chain.length >= MAX_RECORDED_ROUNDS) throw new CrossReviewRefusal("Round limit: this historical chain is full; close it with cross_review resolve.");
    }
    round = previous.round + 1;
    families = continuedLanes(previous.reviewers);
    if (retry && input.authors.length && codeReviewLanes(input.authors, deps.mainModel).some((lane) => !families.includes(lane))) {
      throw new CrossReviewRefusal("A retry author needs a reviewer outside this chain. Start a new review for the current files.");
    }
  } else {
    families = codeReviewLanes(input.authors, deps.mainModel);
    if (retry) families = [...new Set([...families, ...continuedLanes(failed!.reviewers)])].sort();
  }
  if (retry && !previous && input.maker) {
    if (!deps.mainModel) throw new CrossReviewRefusal("The retrying Maker's model could not be resolved.");
    const ownerFamily = authorFamily(deps.mainModel);
    if (!input.authors.some((author) => authorFamily(author) === ownerFamily)) {
      input = { ...input, authors: [...input.authors, deps.mainModel] };
      families = [...new Set([...families, ...codeReviewLanes([deps.mainModel], deps.mainModel)])].sort();
    }
  }
  // Old probes could record changes. New verdict-only probes record no reviewed files.
  const codePrevious = chain.findLast((record) => record.files.length > 0) ?? previous;
  // 이어지는 라운드가 files·acceptance를 생략하면 체인에서 이어받는다(2026-10-28 사용자 결정: 이어받지 않아 거절된 호출 4건). files는 체인의 모든
  // 라운드가 본 파일, acceptance는 직전 코드 검토가 사본에 남긴 기준이다. 주면 준 값이 그대로 쓰인다(files는 앞 라운드 파일에 더해진다).
  const carriedOver: ("files" | "acceptance")[] = [];
  let files = given;
  let acceptance = input.acceptance;
  if (previous) {
    if (files.length === 0) {
      const from = previous.root;
      files = [...new Set(chain.flatMap((record) => record.files.map((file) => file.path)))].map((path) => relative(deps.cwd, join(from, ...path.split("/"))).split(sep).join("/"));
      if (files.length > 0) carriedOver.push("files");
    }
    if (!acceptance.trim()) {
      try { acceptance = readFileSync(join(codePrevious!.snapshotDir, ACCEPTANCE_FILE), "utf8"); } catch { /* 2026-10-28 전 라운드는 남기지 않았다 */ }
      if (acceptance.trim()) carriedOver.push("acceptance");
    }
    const missing = [
      ...(files.length === 0 ? [`files must list at least one cwd-relative path: the chain of ${previous.reviewId} has no reviewed file to carry over.`] : []),
      ...(!acceptance.trim() ? [`acceptance must state the criteria the change is reviewed against: round ${codePrevious!.round} (${codePrevious!.reviewId}) has no stored acceptance to carry over (rounds recorded before 2026-10-28 did not keep it), so send it again.`] : []),
    ];
    if (missing.length > 0) throw new Error(missing.join(" "));
  }
  const targets = await resolveRepoTargets(deps.cwd, files, deps.exec);
  if ("failure" in targets) {
    const message = `files must be cwd-relative paths of existing parents inside ONE git repository (like git_finalize): ${targets.detail}\nSession cwd: ${deps.cwd}. Spell each path from that directory, not from the repository root.`;
    if (targets.failure === "invalid") throw new CrossReviewRefusal(message);
    throw new Error(message);
  }
  const { root } = targets;
  const priorRoot = failed?.root ?? previous?.root;
  if (priorRoot && pathKey(priorRoot) !== pathKey(root)) throw new Error(`The previous attempt reviewed ${priorRoot}, not ${root}; later rounds must stay in the same repository.`);
  if (previous && !probeRound) {
    // Report the whole work unit's cap before its per-chain limit.
    records = reserveUnitSlot(deps, admission, [previous.reviewId], { root,
      paths: new Set([...chainPaths(chain), ...targets.targets.map(({ path }) => path)]) });
    if (verifyFixes) {
      if (!finalFixSlot(chain)) throw new CrossReviewRefusal("One fixes-only round is allowed after the second code review.");
    } else {
      const blocked = deltaBlockReason(chain);
      if (blocked) throw new CrossReviewRefusal(`Round limit: ${blocked} Close the chain with cross_review resolve; include unreviewedAcknowledgements for tested code changes.`);
    }
  } else if (previous) {
    // A probe adds no code round but spends reviewer calls.
    records = reserveUnitSlot(deps, admission, [previous.reviewId], { root, paths: chainPaths(chain) }, false);
  }
  // 앞 라운드에 늦게 붙은 자문 finding도 체인의 지적이다(프롬프트의 앞 지적·probe 대상·resolve 모두 같은 목록을 쓴다).
  const chainFindings = chainFindingsOf(records, chain);
  let submittedFixes = input.resolutions?.length ? fixSubmissions(input.resolutions, chainFindings) : [];
  const priorEvidence = previous ? priorReviewEvidence(records, chain, submittedFixes) : undefined;
  const verifyBlocking = verifyFixes ? verifiableBlockers(chain, chainFindings) : new Set<string>();
  if (verifyFixes) {
    if (!submittedFixes.some(({ id }) => verifyBlocking.has(id)))
      throw new CrossReviewRefusal(`Submit a checked proposed resolution for at least one earlier blocking finding: add ${resolutionsHint(verifyBlocking)} to this same call.`);
  }
  // probe 결과는 코드를 읽기 전에 거른다: 잘못된 입력이 git 수집과 사본 쓰기 뒤에야 드러나지 않게 한다.
  // Scope runs must start after the round that reviewed the current content.
  const contentRound = chain.findLast((row) => !row.probeResults?.length);
  const preparedProbes = probeRound ? prepareProbeResults(input.probeResults!, chainFindings, input.sessionRuns, contentRound ? Date.parse(contentRound.ts) : undefined) : [];
  if (probeRound) {
    const spent = preparedProbes.find(({ finding }) => (chain[0] as CheckedRecord).carriedBindings?.[finding.id]?.probeUsed);
    if (spent) throw new CrossReviewRefusal(`${spent.finding.id} already used its probe in a predecessor chain. Use a code review or resolve with the existing evidence.`);
    // 막지 않는 지적(자문)은 probe 라운드를 쓰지 않는다: reviewer를 부르기 전에 거절한다.
    const blocks = potentialBlockerOf(chainPaths(chain), previous!.root);
    const advisory = preparedProbes.filter((result) => !blocks(result.finding)).map((result) => result.finding.id);
    if (advisory.length > 0) throw new CrossReviewRefusal(`probeResults for ${advisory.join(", ")}: advisory finding(s) (minor, style or evidence kind, or outside the reviewed files) do not block a pass and get no probe round. Submit results only for blocking findings, or none.`);
  }

  const git = (await deps.gitFor?.(root)) ?? "git";
  const suppliedRange = suppliedBase === undefined ? undefined : await resolveBaseRevision(deps.exec, git, root, suppliedBase);
  // HEAD..HEAD holds no committed change, so naming the current HEAD can only mean the ordinary working-tree review.
  const baseRange = suppliedRange?.baseSha === suppliedRange?.headSha ? undefined : suppliedRange;
  // 문서(마크다운·HANDOFF·맨 위 doc/ 기록)는 게이트 대상이 아니고 통과가 덮지도 않는다. 심사할 코드가 실제로 실리면 문서는 심사 대상에서 빼 참고(맥락)로만 보낸다
  // (측정 7일: 기록 문서를 files에 넣은 체인이 지적 115건·추가 라운드 25회를 만들었다). 코드가 하나도 실리지 않으면(문서뿐인 요청·바뀐 코드 없음) 문서를 그대로 심사한다.
  // 이미 inputs로 준 문서는 어느 경우에나 files에서 빠져 입력으로만 남는다.
  const docTargets = targets.targets.filter((target) => isDocFile(target.path));
  const explicitReferences = [...new Set((input.references ?? []).map((item) => item.trim()).filter(Boolean))];
  const explicitInputs = [...new Set((input.inputs ?? []).map((item) => item.trim()).filter(Boolean))];
  if (probeRound && (explicitInputs.length || explicitReferences.length)) throw new Error("A probe round only judges probeResults. Do not supply inputs or references.");
  // 이미 입력·참고인 문서는 철자(./a.md)가 달라도 저장소 경로로 알아본다. 이어받은 입력(앞 라운드가 묶은 것)도 입력이다. 해석하지 못하면 뒤 단계가 그 이유로 거절한다.
  const repoPathsOf = async (asked: string[]): Promise<Set<string>> => {
    if (asked.length === 0) return new Set();
    const resolved = await resolveRepoTargets(deps.cwd, asked, deps.exec);
    return "failure" in resolved ? new Set() : new Set(resolved.targets.map((target) => target.path));
  };
  const inputPaths = new Set([...(previous?.inputs ?? []).map((item) => item.path), ...await repoPathsOf(explicitInputs)]);
  const referencePaths = await repoPathsOf(explicitReferences);
  // 참고·입력 파일이 있으면 정식 저장소 루트를 첫 비동기 수집 전에 고정한다. 이후 루트가 바뀌어도 이 문자열이 기준이며 다시 풀지 않는다.
  let pinnedRoot: string | undefined;
  if (!probeRound && (explicitReferences.length || docTargets.length > 0 || input.inputs?.length || previous?.inputs?.length)) {
    try { pinnedRoot = realpathSync(root); } catch (error) { throw new Error(`references/inputs: repository root ${root} could not be resolved: ${error instanceof Error ? error.message : String(error)}`); }
  }
  if (probeRound) await attestProbeScopes(deps.exec, git, root, preparedProbes, chain);
  // 새 체인은 이 세션의 열린 체인을 버리지 못한다: 닫는 길을 알려 주고, 닫을 수 없을 때만 이유와 함께 supersedes로 넘긴다.
  let supersedes: { reviewId: string; reason: string }[] | undefined;
  let carryCandidate: CheckedRecord | undefined;
  let carryChain: CrossReviewRecord[] = [];
  /** 지정한 supersedes 하나를 이어받는다: 파일 묶음이 달라도 되고, 수용 기준이 바뀌었으면 이전 기준을 함께 보인다. */
  let looseCarry = false;
  let priorAcceptance: string | undefined;
  /** supersedes로 대체하는 체인들. delta 기준이 될 수 없어도(전체 재검토) 남은 지적은 모두 이어받는다(2026-12-05 교차검토 R1-OAI-1). */
  let inheritChains: CrossReviewRecord[][] = [];
  if (!previous) {
    const named = (input.supersedes ?? []).map((item) => ({ reviewId: item.reviewId?.trim() ?? "", reason: item.reason?.trim() ?? "" }));
    if (named.some((item) => !item.reviewId || item.reason.length < 10)) throw new CrossReviewRefusal("supersedes needs a reviewId and a reason of at least 10 characters for each chain.");
    // 지정한 체인의 파일도 함께 찾는다: 이전 체인에 없던 파일만 넘겨도 그 체인을 이름으로 잇는다(R1-OAI-2).
    const paths = new Set([...targets.targets.map((target) => target.path), ...named.flatMap((item) => [...reviewedBlobs(chainOf(records, item.reviewId) ?? []).keys()])]);
    // Only a user-approved extension may take over a named direct Maker's chain.
    // Lock both sessions in the same order as ordinary first-round admission.
    const children = new Set<string>();
    if (extension && !input.maker && deps.isDirectMaker) {
      for (const { reviewId } of named) {
        const owner = chainOf(records, reviewId)?.[0]?.sessionId;
        if (owner && owner !== deps.sessionId && deps.isDirectMaker(owner)) children.add(owner);
      }
    }
    const sessions = [...new Set([deps.sessionId, ...children, ...(retry ? [failed!.sessionId] : [])])].sort();
    const firstRoundRoot = pathKey(realpathSync(root));
    const firstRoundPaths = [...new Set([...paths].map(pathKey))].sort();
    for (const session of sessions) for (const path of firstRoundPaths) {
      admission.push(acquireReviewLock(deps, `initial\0${session}\0${firstRoundRoot}\0${path}`,
        "Another round-1 review of these files is still running in this session. Wait for its result, then continue or close that chain instead of starting another."));
    }
    const current = deps.readAll();
    const open = openSessionChains(current, deps.sessionId, root, paths);
    for (const child of children) {
      for (const candidate of openSessionChains(current, child, root, paths)) {
        if (!named.some(item => item.reviewId === candidate.tip)) continue;
        const prior = chainOf(current, candidate.tip);
        if (!prior?.every(row => row.sessionId === child && row.root === root)) continue;
        const authors = prior.flatMap(row => concreteAuthors(row.authors, row.mainModel));
        input = { ...input, authors: [...new Set([...input.authors, ...authors])], highRisk: input.highRisk || prior.some(row => row.highRisk) };
        families = [...new Set([...families, ...codeReviewLanes(authors, deps.mainModel)])].sort();
        open.push(candidate);
      }
    }
    // Only a single predecessor can serve as a delta baseline: the exact-scope open chain, or (2026-12-05) the one open chain a
    // superseding review names, when the same reviewers would read it. Incompatible cached context causes a full review, never partial coverage.
    const asked = named.length ? named : retry?.supersedes ?? [];
    const namedOpen = asked.length === 1 && open.length === 1 && open[0]!.ids.includes(asked[0]!.reviewId);
    if (!extension && (namedOpen || !named.length) && !baseRange && open.length === 1 && !docTargets.length) {
      const source = findReview(current, open[0]!.tip) as CheckedRecord | undefined;
      const sourceChain = source && chainOf(current, source.reviewId);
      const bindingRound = sourceChain?.findLast((row) => !row.probeResults?.length) as CheckedRecord | undefined;
      if (source && bindingRound?.carryScope && bindingRound.carryCwd === realOf(deps.cwd) &&
          sourceChain?.every((row) => row.passable && row.sessionId === deps.sessionId && row.root === root)) {
        const priorFiles = reviewedBlobs(sourceChain);
        if (namedOpen || (priorFiles.size === paths.size && [...paths].every((path) => priorFiles.has(path)))) {
          admission.push(acquireReviewLock(deps, source.reviewId, `The review of ${source.reviewId} is still running.`));
          const latest = deps.readAll();
          if (!openSessionChains(latest, deps.sessionId, root, paths).some(({ tip }) => tip === source.reviewId))
            throw new CrossReviewRefusal("The earlier review changed while preparing its successor. Run the review again.");
          carryCandidate = { ...source, carryScope: bindingRound.carryScope, carryRequest: bindingRound.carryRequest };
          carryChain = sourceChain;
          records = latest;
          looseCarry = namedOpen;
          if (namedOpen) try { priorAcceptance = readFileSync(join(bindingRound.snapshotDir, ACCEPTANCE_FILE), "utf8"); }
          catch { /* A missing saved acceptance cannot justify a changed-acceptance delta. */ }
        }
      }
    }
    const inheritedSupersedes = retry?.supersedes?.filter(({ reviewId }) => {
      const owner = chainOf(current, reviewId)?.[0]?.sessionId;
      return owner && (owner === deps.sessionId ? open : openSessionChains(current, owner, root, paths)).some(({ tip }) => tip === reviewId);
    }) ?? [];
    if (carryCandidate && !inheritedSupersedes.some(({ reviewId }) => reviewId === carryCandidate!.reviewId))
      inheritedSupersedes.push({ reviewId: carryCandidate.reviewId, reason: "Replaced overlapping open chain with a successor review." });
    const namedOrInherited = [...named, ...inheritedSupersedes.filter((item) => !named.some(({ reviewId }) => reviewId === item.reviewId))];
    // Each entry must identify one open chain: a round shared by two open branches would let one entry drop both while
    // the ledger records only one of them.
    const chainsOf = (item: { reviewId: string }) => open.filter((chain) => chain.ids.includes(item.reviewId));
    const ambiguous = named.filter((item) => chainsOf(item).length > 1);
    if (ambiguous.length > 0) throw new CrossReviewRefusal(ambiguous.map((item) => `supersedes names ${item.reviewId}, which is shared by open branches ${chainsOf(item).map((chain) => chain.tip).join(", ")}: name each branch tip instead.`).join(" "));
    const unnamed = open.filter((chain) => !namedOrInherited.some((item) => chain.ids.includes(item.reviewId)));
    if (unnamed.length > 0) throw new CrossReviewRefusal(openChainRefusal(unnamed, workUnitHold(current, unnamed.map(({ tip }) => tip), { root, paths })));
    const stray = named.filter((item) => chainsOf(item).length === 0);
    if (stray.length > 0) throw new CrossReviewRefusal(`supersedes names ${stray.map((item) => item.reviewId).join(", ")}, which is not an open chain of this session over these files. Drop it.`);
    if (namedOrInherited.length) supersedes = namedOrInherited.map((item) => ({ reviewId: chainsOf(item)[0]?.tip ?? item.reviewId, reason: item.reason }));
    // Lock named predecessors and check the budget shared by all intersecting work, even without supersedes.
    for (const { reviewId } of supersedes ?? []) if (reviewId !== carryCandidate?.reviewId)
      admission.push(acquireReviewLock(deps, reviewId, `The review of ${reviewId} is still running.`));
    const locked = reserveUnitSlot(deps, admission, [...(retry ? [requestedId!] : []), ...(supersedes?.map(({ reviewId }) => reviewId) ?? [])], { root, paths }, true, extension ? { quotedAt: Date.parse(input.capExtension!.userQuoteAt!) } : undefined);
    if (supersedes) {
      const taken = supersedes.filter(({ reviewId }) => locked.some((row) => row.type === "cross-review" && row.passable &&
        (row.previousReviewId === reviewId || row.supersedes?.some((item) => item.reviewId === reviewId))));
      if (taken.length > 0) throw new CrossReviewRefusal(`${taken.map(({ reviewId }) => reviewId).join(", ")} was continued or superseded while preparing this review. Run the review again.`);
      inheritChains = supersedes.map(({ reviewId }) => chainOf(locked, reviewId)).filter((chain): chain is CrossReviewRecord[] => !!chain);
    }
    records = locked;
  } else if (input.supersedes?.length) {
    throw new Error("supersedes applies to a new review only, not to a later round of a chain.");
  }
  const skipped: { path: string; reason: string }[] = [];
  let paths = targets.targets.map((target) => target.path);
  if (codePrevious) paths = [...new Set([...codePrevious.files.map((file) => file.path), ...paths])];
  else if (inheritChains.length > 0) {
    // 대체한 체인의 파일은 자동으로 묶는다. 호출자가 주지 않은 경로는 심볼릭 링크면 따라가 읽지 않고 거절한다(R1-OAI-3).
    const auto = [...new Set(inheritChains.flatMap((chain) => [...reviewedBlobs(chain).keys()]))].filter((path) => !paths.includes(path));
    // 마지막 이름뿐 아니라 상위 폴더가 링크라 저장소 밖으로 나가는 경로도 거절한다(R2-OAI-1).
    const realRoot = realOf(root) ?? root;
    const linked = auto.filter((path) => {
      const absolute = join(root, ...path.split("/"));
      try { if (lstatSync(absolute).isSymbolicLink()) return true; } catch { /* 지워진 파일은 delta가 삭제로 보인다 */ }
      const parent = realOf(dirname(absolute));
      if (parent === undefined) return false;
      return parent !== join(realRoot, ...dirname(path).split("/").filter((part) => part !== "."));
    });
    if (linked.length > 0) throw new CrossReviewRefusal(`${linked.join(", ")}: a file of the superseded chain now goes through a symbolic link, so it is not read automatically. List it in files explicitly or restore it.`);
    paths = [...auto, ...paths];
  }
  // 이미 입력인 문서는 앞 라운드가 files로 심사한 적이 있어도 files에 되돌리지 않는다(입력은 심사 대상이 아니다).
  paths = paths.filter((path) => !(isDocFile(path) && inputPaths.has(path)));
  const inputPlan = probeRound ? undefined : await planInputs(deps, root, input.inputs ?? [], previous, paths);
  // 2026-12-06: the owning reviewer's withdrawal in an earlier code round stays in force while it is bound to the current
  // content, so a later round neither asks for it again nor judges it without its code (xr-20261205093747-ba14c5).
  const standing = new Map<string, number>();
  /** Fixes-only evidence per path: the snapshot of the round that raised the earliest still-open finding bound to it. A file
   *  that joined the review after that round (a new test, a new module) has no such snapshot and is shown whole. */
  const evidenceFrom = new Map<string, { round: number; content: Buffer; absent?: true }>();
  /** Reviewed files each submission's evidence names: a split round sends the submission wherever one of them is shown. */
  const evidencePaths = new Map<string, string[]>();
  /** Paths whose submissions were raised in different rounds: the previous round's delta is shown beside the earliest baseline. */
  const mixedBaselines = new Set<string>();
  /** Saved copies that are not the bytes their round hashed: those paths keep the plain delta and the reviewer is told. */
  const evidenceGaps: string[] = [];
  let alreadyVerified: string[] = [];
  if (previous && !probeRound) {
    const chainFiles = [...chainPaths(chain)];
    // A file this call adds to the review is changed code for every earlier verdict.
    const filesNow = [...new Set([...chainFiles, ...paths])];
    const kindsNow = new Map<string, "file" | "link">();
    const blobsNow = await currentBlobs(deps.exec, git, root, filesNow, kindsNow);
    const boundInputs = previous.inputs ?? [];
    const inputsNow = boundInputs.length ? await currentInputBlobs(deps.exec, git, root, boundInputs.map(({ path }) => path)) : new Map<string, string>();
    const binding = await roundBinding(deps.exec, git, chain, filesNow.map((path) => ({ path, blob: blobsNow.get(path)!, ...(kindsNow.get(path) === "link" ? { symlink: true as const } : {}) })),
      inputPlan!.paths.length === boundInputs.length && !inputPlan!.promoted.length ? boundInputs.map(({ path }) => ({ path, blob: inputsNow.get(path) ?? "" })) : undefined, acceptance);
    for (const [id, index] of reviewerClosures(chain, chainFindings, binding.stands)) standing.set(id, index);
    // The owner's probe withdrawal on the current content stands the same way unless the owner confirmed the finding afterwards.
    const probed = probeWithdrawals(chain, new Map(chainFindings.map((finding) => [finding.id, finding])), chainPaths(chain), root, blobsNow, filesNow,
      await staleProbeRounds(deps.exec, git, root, chain));
    for (const [id, index] of probed)
      if (!standing.has(id) && !chain.slice(index + 1).some((row) => row.verdicts?.some((verdict) => verdict.id === id && ownerConfirmed(row, verdict)))) standing.set(id, index);
    if (verifyFixes) {
      alreadyVerified = submittedFixes.filter(({ id }) => standing.has(id)).map(({ id }) => id);
      submittedFixes = submittedFixes.filter(({ id }) => !standing.has(id));
      if (!submittedFixes.some(({ id }) => verifyBlocking.has(id)))
        throw new CrossReviewRefusal(`${alreadyVerified.join(", ")} already carry the owning reviewer's withdrawal on the current content, so no verification round is needed and none was spent. Resolve the chain with those dispositions.`);
      const declared = [...new Set([...chain.flatMap((row) => (row as CheckedRecord).checks ?? []), ...(input.checks ?? [])])].filter((command) => command.trim());
      const names = (text: string, path: string) => mentionsPath(text, path, true) || mentionsPath(text, posix.basename(path), true);
      for (const { id, evidence } of submittedFixes) {
        const finding = chainFindings.find((item) => item.id === id)!;
        const raised = Math.max(0, chain.findIndex((row) => row.findings.some((item) => item.id === id)));
        // A file named only inside a declared check command is where the check runs, not where the fix is. A test file named
        // there is the evidence itself.
        const prose = declared.reduce((text, command) => text.split(command).join(" "), evidence);
        // Include reviewed dependencies that changed with the fix, even when the submission
        // names only the caller. The last-round delta still controls fresh finding anchors.
        const own = probeBinding(finding.file, chainPaths(chain), root, chainFiles);
        const named = new Set(filesNow.filter((path) => names(prose, path) || (isTestFile(path) && names(evidence, path))));
        for (const path of binding.relatedChanges(raised, own)) if (chainFiles.includes(path)) named.add(path);
        evidencePaths.set(id, [...named]);
        for (const path of new Set([...own, ...named])) {
          const row = chain.slice(0, raised + 1).findLast((item) => item.files.some((file) => file.path === path && file.blob !== DELETED_BLOB));
          const from = row?.round ?? chain[raised]!.round;
          const had = evidenceFrom.get(path);
          if (had && had.round !== from) mixedBaselines.add(path);
          if (had && had.round <= from) continue;
          if (!row) { evidenceFrom.set(path, { round: from, content: Buffer.alloc(0), absent: true }); continue; }
          let content: Buffer | undefined;
          try {
            const saved = readSnapshot(row.snapshotDir).get(path);
            const file = row.files.find((item) => item.path === path)!;
            const bytes = saved?.file && saved.blob === file.blob ? readFileSync(saved.file) : undefined;
            // Only the bytes that round hashed are what its reviewer saw.
            if (bytes && (file.symlink ? rawBlobId(bytes, file.blob) : await hashBytes(deps.exec, git, root, path, bytes)) === file.blob) content = bytes;
          } catch { /* Reported as a gap below. */ }
          if (content) evidenceFrom.set(path, { round: row.round, content });
          else if (!evidenceGaps.includes(`${path} (round ${row.round})`)) evidenceGaps.push(`${path} (round ${row.round})`);
        }
      }
    }
  }
  const policyExcluded: string[] = [];
  const safe = paths.filter((path) => {
    if (!hardSecretPath(path)) return true;
    policyExcluded.push(path);
    skipped.push({ path, reason: POLICY_SKIP_REASON });
    return false;
  });

  const parts: ReviewPart[] = [];
  const reviewedFiles: CrossReviewFile[] = [];
  /** Reviewed paths whose bytes hash to their blob unconverted (pre-existing scope compares those raw bytes). */
  const unconverted: string[] = [];
  const snapshot: { path: string; blob: string; content: Buffer | null }[] = [];
  const triggers = new Set<string>();
  const redacted: { path: string; matches: number }[] = [];
  const leadSources: LeadSource[] = [];
  /** 이 라운드가 보인 바뀐 줄(파일마다). 새 지적이 바뀐 줄에 걸렸는지 가린다(2026-12-05). */
  const changedLineSets = new Map<string, Set<number>>();
  /** 본문에서 비밀로 보이는 값을 가린 뒤 싣는다. 개인키 블록이 든 파일은 빠지고 어떤 통과도 덮지 않는다. */
  const addPart = (path: string, kind: ReviewPart["kind"], text: string, lines: readonly ChangedLine[], status: ChangedFile["status"], facts?: string, evidence?: { since: number; fresh: string; lead?: string }): boolean => {
    const safe = redactSecrets(text);
    if (safe.blocked) { skipped.push({ path, reason: "private key block excluded by the safety filter; it is NOT covered by any pass" }); return false; }
    if (safe.count > 0) redacted.push({ path, matches: safe.count });
    parts.push({ path, kind, text: safe.text, ...(facts ? { facts } : {}), ...(evidence ? { since: evidence.since, fresh: evidence.fresh } : {}) });
    changedLineSets.set(path, new Set(lines.map(({ line }) => line)));
    for (const hit of detectMarkers(path, lines)) triggers.add(hit.trigger);
    const leadDiff = evidence ? evidence.lead : kind === "diff" || kind === "delta" ? text : undefined;
    leadSources.push({ path, status, changedLines: [...lines], ...(leadDiff ? { diff: leadDiff } : {}) });
    return true;
  };
  /** 이름만 걸린 파일은 diff에 머리가 안 보여도 파일 전체에 개인키 블록이 있으면 싣지 않는다(diff만 검사하면 블록 한가운데 수정이 새어 나간다). */
  const holdsKeyBlock = (path: string, content: Buffer | null): boolean => {
    if (content === null || !secretPath(path) || !redactSecrets(content.toString("utf8")).blocked) return false;
    skipped.push({ path, reason: "private key block excluded by the safety filter; it is NOT covered by any pass" });
    return true;
  };
  const wholeFile = (path: string, content: Buffer): { text: string; lines: ChangedLine[] } => {
    const raw = content.toString("utf8").replace(/^\uFEFF/, "");
    return { text: numbered(raw), lines: markBlockComments(path, raw.replace(/\r\n/g, "\n").split("\n").map((line, index) => ({ line: index + 1, text: line })), raw, null) };
  };

  const codeSafe = safe.filter((path) => !isDocFile(path));
  const docSafe = safe.filter((path) => isDocFile(path));
  const carryPolicy = reviewPolicyIdentity();
  const carryCwd = realOf(deps.cwd);
  const reviewerStamp = (lanes: readonly Lane[], configs: readonly { reviewer?: { fingerprint: string } }[]) =>
    loadedReviewPolicy && carryPolicy && configs.every((item) => item.reviewer?.fingerprint)
      ? digest(JSON.stringify([loadedReviewPolicy, carryPolicy, REVIEW_SYSTEM, deps.policyFingerprint?.(),
        lanes.map((lane, index) => [lane, configs[index]!.reviewer!.fingerprint])])) : undefined;
  const carryRequest = input.userRequest ? digest(JSON.stringify(prepareUserRequest(input.userRequest)))
    : (chain[0] as CheckedRecord | undefined)?.carryRequest;
  const contextForCarry = (stamp: string | undefined, refs: readonly CrossReviewFile[], bound: readonly CrossReviewFile[], checks: readonly string[], request: string | undefined, criterion = acceptance) =>
    stamp && carryCwd ? digest(JSON.stringify([carryCwd, stamp, criterion, checks, fileBinding(refs),
      fileBinding(bound), input.highRisk === true, request])) : undefined;
  const prepare = async (lanes: readonly Lane[]) => {
    const roundEffort = !signal.aborted ? await deps.chooseEffort?.(acceptance) : undefined;
    const configs = await Promise.all(lanes.map(async (family) => {
      try { return { reviewer: !signal.aborted ? await deps.prepareReviewer?.(family, roundEffort) : undefined }; }
      catch (error) { return { error }; }
    }));
    return { configs, roundEffort };
  };
  const carryContext = carryCandidate && safe.length === paths.length
    ? await (async () => {
      const observed = await deps.observedAuthors?.(new Set(paths.map((path) => resolve(root, path))));
      const lanes = [...new Set([...families, ...(observed?.unresolved ? ["anthropic", "openai"] as const
        : observed?.authors.length ? codeReviewLanes(observed.authors, deps.mainModel) : [])])].sort();
      const prepared = await prepare(lanes);
      const budget = { used: 0 };
      const ins = inputPlan?.paths.length ? await collectContextFiles(deps, git, root, pinnedRoot!, inputPlan.paths, new Set(), "input", budget) : { entries: [], skipped: [] };
      const refs = explicitReferences.length ? await collectReferences(deps, git, root, pinnedRoot!, explicitReferences, new Set(paths), budget) : { references: [], skipped: [] };
      const stamp = reviewerStamp(lanes, prepared.configs);
      const checks = acceptedChecks(input.checks, [], { root, cwd: deps.cwd });
      const complete = !ins.skipped.length && !refs.skipped.length;
      const scope = complete ? contextForCarry(stamp, refs.references, ins.entries, checks, carryRequest) : undefined;
      const priorScope = complete && priorAcceptance !== undefined
        ? contextForCarry(stamp, refs.references, ins.entries, checks, carryCandidate.carryRequest, priorAcceptance) : undefined;
      return { scope, priorScope, ...prepared, lanes, observed, ins, refs };
    })() : undefined;
  const carrySnapshots = new Map<string, { blob: string; content: Buffer | null }>();
  const roundKinds = new Map<string, boolean>();
  const roundRoot = realpathSync(root);
  const matchesPrior = !!carryContext?.priorScope && carryContext.priorScope === carryCandidate?.carryScope;
  const exactCarry = !!carryContext?.scope && carryContext.scope === carryCandidate?.carryScope && (!looseCarry || matchesPrior);
  const carriedAcceptance = matchesPrior && priorAcceptance!.trim() !== acceptance.trim() ? priorAcceptance : undefined;
  let carrying = exactCarry || (looseCarry && matchesPrior);
  if (carrying) {
    try {
      const saved = new Map<string, { blob: string; file: string | null; raw: boolean }>();
      for (const row of carryChain as CheckedRecord[]) if (row.files.length) {
        const prior = readSnapshot(row.snapshotDir);
        const rawPaths = new Set(row.unconverted);
        for (const { path, blob, symlink } of row.files) {
          roundKinds.set(path, symlink === true);
          const entry = prior.get(path);
          if (!entry || entry.blob !== blob) throw new Error("Unbound snapshot entry");
          saved.set(path, { ...entry, raw: !!symlink || rawPaths.has(path) });
        }
      }
      for (const [path, { file, blob, raw }] of saved) {
        const content = file === null ? null : readFileSync(file);
        if (content === null ? blob !== DELETED_BLOB : !raw || rawBlobId(content, blob) !== blob)
          throw new Error("Unbound snapshot bytes");
        carrySnapshots.set(path, { blob, content });
      }
    } catch { carrying = false; }
    // Snapshot reuse is optional. Verification of the live entry is not.
    if (carrying) for (const path of carrySnapshots.keys()) {
      const content = readRoundEntry(roundRoot, path, roundKinds.get(path) === true);
      if (content && (content.includes(0) || redactSecrets(content.toString("utf8")).blocked))
        throw new CrossReviewRefusal(`Unreviewable current file ${path}; start a new chain.`);
    }
  }
  let docsDeferred = false;
  let diffBase = carrying ? (carryChain[0] as CheckedRecord | undefined)?.diffBase : undefined;
  const takeChange = (change: ChangedFile, canAttestBase = !!diffBase): void => {
    if (change.binary) { skipped.push({ path: change.path, reason: "binary file" }); return; }
    if (holdsKeyBlock(change.path, change.content)) return;
    if (!addPart(change.path, change.status === "added" ? "new-file" : "diff", change.text, change.changedLines, change.status, byteFacts(change.content))) return;
    reviewedFiles.push({ path: change.path, blob: change.blob, ...(change.symlink ? { symlink: true } : {}) });
    // Only the chain's actual diff base can support a pre-existing disposition.
    if (canAttestBase && !change.symlink && change.content && rawBlobId(change.content, change.blob) === change.blob) unconverted.push(change.path);
    snapshot.push({ path: change.path, blob: change.blob, content: change.content });
  };
  if (!previous && !carrying) {
    // Read before collecting and pin the diff to it, so the recorded base is the commit the diff actually used.
    const head = baseRange ? undefined : await deps.exec(git, ["rev-parse", "--verify", "-q", "HEAD"], { cwd: root });
    diffBase = baseRange?.baseSha ?? (head?.code === 0 ? head.stdout.trim() || undefined : undefined);
    const { changed, unchanged } = baseRange ? await collectChangesSince(deps.exec, git, root, safe, baseRange) : await collectChanges(deps.exec, git, root, safe, undefined, diffBase);
    const skipUnchanged = (path: string) => { skipped.push({ path, reason: baseRange ? `no changes against ${suppliedBase} (${baseRange.baseSha.slice(0, 12)}); nothing to review` : "no changes against HEAD; nothing to review" }); };
    resolvedBase = baseRange?.baseSha;
    const inherited = new Map(inheritChains.flatMap((chain) => chain.flatMap((row: CheckedRecord) =>
      row.files.map((file) => [file.path, { ...file, raw: file.symlink || row.unconverted?.includes(file.path) }] as const))));
    const showInherited = (path: string, blob: string, content: Buffer | null, symlink?: true) => {
      if (content?.includes(0) || (content && redactSecrets(content.toString("utf8")).blocked))
        throw new CrossReviewRefusal(`Unreviewable current file ${path}; the successor cannot omit a changed predecessor path.`);
      const shown = content ? wholeFile(path, content) : { text: "The predecessor reviewed this path, but it is now deleted.", lines: [] };
      takeChange({ path, blob, content, symlink, status: content ? "added" : "deleted",
        binary: false, text: shown.text, changedLines: shown.lines });
    };
    const takeUnchanged = async (path: string) => {
      const old = inherited.get(path);
      if (!old) { skipUnchanged(path); return; }
      // The old change may already be in HEAD, so compare with the recorded review, not Git status alone.
      const content = readRoundEntry(roundRoot, path, !!old.symlink);
      const blob = content === null ? DELETED_BLOB : old.symlink ? rawBlobId(content, old.blob) : await hashBytes(deps.exec, git, root, path, content);
      if (blob === old.blob && (content === null || (old.raw && rawBlobId(content, blob) === blob))) { skipUnchanged(path); return; }
      showInherited(path, blob, content, old.symlink);
    };
    const takeFullChange = (change: ChangedFile) => {
      // Show the full current file: a HEAD-relative diff alone could omit a predecessor edit that was already committed.
      if (!inherited.has(change.path)) { takeChange(change); return; }
      if (change.binary) throw new CrossReviewRefusal(`Unreviewable current file ${change.path}; the successor cannot omit a changed predecessor path.`);
      showInherited(change.path, change.blob, change.content, change.symlink);
    };
    for (const path of unchanged.filter((item) => !isDocFile(item))) await takeUnchanged(path);
    for (const change of changed.filter((item) => !isDocFile(item.path))) takeFullChange(change);
    docsDeferred = parts.length > 0;
    if (!docsDeferred) {
      for (const path of unchanged.filter((item) => isDocFile(item))) await takeUnchanged(path);
      for (const change of changed.filter((item) => isDocFile(item.path))) takeFullChange(change);
    }
  } else if (probeRound) {
    const seen = reviewedBlobs(chain);
    const added = targets.targets.filter(({ path }) => !seen.has(path)).map(({ path }) => path);
    if (added.length > 0) throw new CrossReviewRefusal(`A probe round cannot add review files: ${added.join(", ")}.`);
    const filesNow = await currentBlobs(deps.exec, git, root, [...seen.keys()]);
    const inputs = previous.inputs ?? [];
    const inputsNow = await currentInputBlobs(deps.exec, git, root, inputs.map(({ path }) => path));
    // Only the probed findings' own files must be unchanged (each verdict binds to its finding's file at resolve): fixing a
    // different finding first no longer forfeits the probe. Bound inputs stay whole.
    const probed = new Set(preparedProbes.flatMap((result) => probeBinding(result.finding.file, chainPaths(chain), root, [...seen.keys()])));
    const changed = [...seen].filter(([path, blob]) => probed.has(path) && filesNow.get(path) !== blob).map(([path]) => path);
    for (const { path } of changedInputs(inputs, inputsNow)) changed.push(path);
    if (changed.length > 0) throw new CrossReviewRefusal(`A probe round requires the probed findings' files and the bound inputs unchanged: ${changed.join(", ")}. Use the probe output as resolution evidence instead.`);
  } else {
    const before = carrying ? undefined : readSnapshot(codePrevious!.snapshotDir);
    /** 2026-12-09 M2: code files a later round rewrote instead of fixing. */
    const rewrites: string[] = [];
    const take = async (path: string): Promise<void> => {
      const link = carrying ? roundKinds.get(path) === true : codePrevious!.files.find(item => item.path === path)?.symlink === true;
      const content = readRoundEntry(roundRoot, path, link);
      const saved = before?.get(path);
      const verified = carrying ? carrySnapshots.get(path) : undefined;
      const blob = content ? (link ? rawBlobId(content, (verified ?? saved)!.blob) : await hashBytes(deps.exec, git, root, path, content)) : DELETED_BLOB;
      const oldContent = verified ? verified.content : saved?.file ? readFileSync(saved.file) : null;
      if (content?.includes(0)) { skipped.push({ path, reason: "binary file" }); return; }
      if (holdsKeyBlock(path, content)) return;
      if (!carrying && isCodeFile(path) && content && oldContent && !oldContent.equals(content)) {
        const share = await rewrittenShare(deps.exec, git, root, path, oldContent, content);
        if (share && share.removed * 2 > share.lines)
          rewrites.push(`${path}: ${Math.round((share.removed / share.lines) * 100)}% (${share.removed} of the ${share.lines} lines reviewed in round ${codePrevious!.round}) changed or removed`);
      }
      let ok = true;
      if (content === null && oldContent === null) {
        skipped.push({ path, reason: "absent in the previous round and now" });
        return;
      } else if (content !== null && oldContent === null) {
        const whole = wholeFile(path, content);
        ok = addPart(path, "new-since-last-round", whole.text, whole.lines, "added");
      } else if (content === null) {
        ok = addPart(path, "deleted", `The file was deleted after the previous round (it had ${oldContent!.length} bytes).`, [], "deleted");
      } else if (evidenceFrom.has(path) && !evidenceFrom.get(path)!.content.equals(oldContent!) && !evidenceFrom.get(path)!.content.equals(content)) {
        // The fix of a finding raised before the previous round: show it from that finding's snapshot, and anchor new findings to
        // the lines changed since the previous round only.
        const origin = evidenceFrom.get(path)!;
        const last = oldContent!.equals(content) ? undefined : await deltaDiff(deps.exec, git, root, path, oldContent!, content);
        const since = await deltaDiff(deps.exec, git, root, path, origin.content, content,
          origin.absent ? `not under review in round ${origin.round}, when the finding was raised` : `round ${origin.round} snapshot, when the finding was raised`);
        const lines = last ? markBlockComments(path, parseChangedLines(last), content.toString("utf8"), oldContent!.toString("utf8")) : [];
        // A later round's finding on this file may be fixed by undoing that round's change, which the diff above cannot show.
        const evidence = last && mixedBaselines.has(path) ? `${since}\n${PREVIOUS_ROUND_MARK}\n${last}` : since;
        ok = addPart(path, "delta", evidence, lines, "modified", byteFacts(content), { since: origin.round, fresh: lineRanges(lines), lead: last });
      } else if (!oldContent!.equals(content)) {
        const delta = await deltaDiff(deps.exec, git, root, path, oldContent!, content);
        ok = addPart(path, "delta", delta, markBlockComments(path, parseChangedLines(delta), content.toString("utf8"), oldContent!.toString("utf8")), "modified", byteFacts(content));
      }
      if (!ok) return;
      reviewedFiles.push({ path, blob, ...(content && link ? { symlink: true } : {}) });
      if (content && !link && rawBlobId(content, blob) === blob) unconverted.push(path);
      snapshot.push({ path, blob, content });
    };
    // 이어받는 체인이 본 적 없는 파일은 첫 회차처럼 HEAD와 비교한다(2026-12-05).
    const fresh = carrying ? codeSafe.filter((path) => !carrySnapshots.has(path)) : [];
    if (fresh.length > 0) {
      const head = await deps.exec(git, ["rev-parse", "--verify", "-q", "HEAD"], { cwd: root });
      const headSha = head.code === 0 ? head.stdout.trim() || undefined : undefined;
      const { changed, unchanged } = await collectChanges(deps.exec, git, root, fresh, undefined, headSha);
      for (const path of unchanged) skipped.push({ path, reason: "no changes against HEAD; nothing to review" });
      for (const change of changed) takeChange(change, !!diffBase && headSha === diffBase);
    }
    for (const path of codeSafe) if (!fresh.includes(path)) await take(path);
    docsDeferred = parts.length > 0;
    if (!docsDeferred) for (const path of docSafe) await take(path);
    if (rewrites.length) throw new CrossReviewRefusal(`Rewrite guard: ${rewrites.join("; ")}. A later round checks fixes of the listed findings; it does not review a rewrite. Make the minimal fix for those findings and run this round again. If the structure really must change, close this chain instead: resolve it (once the work unit's code reviews are spent, Main closes it with mainAcceptance:true), or ask the user about the one capExtension review after the cap. No round and no reviewer call was spent.`);
  }
  if (carrying && [...carrySnapshots.keys()].some((path) => paths.includes(path) && !reviewedFiles.some((file) => file.path === path)))
    throw new CrossReviewRefusal("The reviewed files changed while preparing the carried delta. Retry with stable files.");
  // probe 라운드는 코드가 그대로여도 실험 결과만으로 판단받을 수 있다. 그 밖의 이어지는 라운드는 바뀐 것이 있어야 한다.
  if (parts.length === 0 && !probeRound && !verifyFixes && !carrying) {
    const why = codePrevious ? `nothing changed since round ${codePrevious.round} in the listed files` : skipped.map((item) => `${item.path}: ${item.reason}`).join("; ") || "no reviewable change";
    const prefix = relative(root, deps.cwd).split(sep).join("/");
    // Suggest the exact cwd prefix correction, but never choose which file to send for the caller.
    const suggestions = !previous && prefix ? targets.targets.flatMap(({ input }) => {
      const path = input.split(sep).join("/").replace(/^\.\//, "");
      const rest = path.startsWith(`${prefix}/`) ? path.slice(prefix.length + 1) : "";
      if (!rest || rest.split("/").some((part) => part === "..") || existsSync(resolve(deps.cwd, input))) return [];
      try {
        return statSync(resolve(deps.cwd, rest)).isFile() ? [`${JSON.stringify(input)} → ${JSON.stringify(rest)}`] : [];
      } catch { return []; }
    }) : [];
    const pathHint = suggestions.length ? ` The paths below include the session cwd's repository prefix twice. If these are the intended files, use their cwd-relative spelling: ${suggestions.join("; ")}.` : "";
    throw new CrossReviewRefusal(`Nothing to review (${why}).${pathHint}${policyExcluded.length > 0 ? ` ${policyGuidance(policyExcluded)}` : ""}`);
  }
  // Round 0 is optional. Preserve the scope and result of an explicit structural check.
  let precheck: CrossReviewRecord["precheck"];
  if (!previous && !probeRound && input.highRisk === true) {
    const code = reviewedFiles.filter(({ path, blob }) => isCodeFile(path) && blob !== DELETED_BLOB);
    const paths = new Set(code.map(({ path }) => path));
    const release = acquirePrecheckLock(deps, root, paths);
    let found: CrossReviewPrecheckRecord[];
    try { found = pendingPrechecks(deps.readAll(), root, paths); }
    finally { release(); }
    if (found.length > 1) throw new CrossReviewRefusal(`Round 0 covers one review: this high-risk review spans structural pre-checks ${found.map(({ precheckId, files }) => `${precheckId} (${files.map(({ path }) => path).join(", ")})`).join("; ")}. Review those file groups as separate reviews, each with its own pre-check. Nothing was spent.`);
    const row = found[0];
    if (row) {
      const covered = (path: string) => row.files.find((file) => file.path === path);
      const uncovered = code.filter(({ path }) => !covered(path)).map(({ path }) => path);
      if (uncovered.length) throw new CrossReviewRefusal(`Round 0 covers one review: structural pre-check ${row.precheckId} did not cover ${uncovered.join(", ")}. Review exactly the pre-checked files (${row.files.map(({ path }) => path).join(", ")}); pre-check and review the other files as a separate review. Nothing was spent.`);
      precheck = { ids: [row.precheckId],
        contentChanged: code.some(({ path, blob }) => covered(path)!.blob !== blob),
        ...(row.omitted?.length ? { omitted: row.omitted } : {}),
        failed: row.status !== "ok" };
    }
  }

  // 입력(통과에 묶이는 계약)을 참고보다 먼저 맥락 예산에 싣는다. 이어받은 입력은 그중에서도 앞에 있다(planInputs).
  const contextBudget = { used: 0 };
  const inputResult = carrying ? carryContext!.ins : inputPlan?.paths.length
    ? await collectContextFiles(deps, git, root, pinnedRoot!, inputPlan.paths, new Set(), "input", contextBudget)
    : { entries: [], skipped: [] };
  const { entries: inputEntries, skipped: skippedInputs } = inputResult;
  // 앞 라운드가 묶은 입력은 계속 reviewer에게 보일 수 있어야 한다. 조용히 빠지면 통과가 그 입력을 더는 묶지 않게 된다.
  const lostInputs = skippedInputs.filter((item) => inputPlan?.carried.has(item.path));
  if (lostInputs.length > 0) {
    throw new CrossReviewRefusal(`${lostInputs.map((item) => `input ${item.path} (${item.reason})`).join("; ")}: bound by an earlier round of this chain but it cannot be shown to the reviewer now. A pass keeps every input it was reviewed against, so it cannot be dropped silently. Restore it, or start a new review without previousReviewId and without this input.`);
  }
  // An input moved to files must really be reviewed there, or the pass would bind it as neither.
  const unreviewed = (inputPlan?.promoted ?? []).filter((path) => !reviewedFiles.some((file) => file.path === path));
  if (unreviewed.length > 0) {
    throw new CrossReviewRefusal(`${unreviewed.map((path) => `${path} (${skipped.find((item) => item.path === path)?.reason ?? "not shown to the reviewer"})`).join("; ")}: bound as an input by an earlier round of this chain and listed in files now, but it cannot be reviewed as a change. Leave it out of files to keep it as an input, or restore it.`);
  }
  const movable = docsDeferred ? [...new Map(docTargets.map((target) => [target.path, target] as const)).values()].filter((target) => !inputPaths.has(target.path) && !referencePaths.has(target.path)) : [];
  const movedDocs = movable.slice(0, Math.max(0, MAX_REFERENCES - explicitReferences.length));
  const droppedDocs = movable.slice(movedDocs.length).map((target) => target.path);
  const referenceRequests = [...explicitReferences, ...movedDocs.map((target) => target.input)];
  const referenceResult = carrying ? carryContext!.refs : referenceRequests.length
    ? await collectReferences(deps, git, root, pinnedRoot!, referenceRequests, new Set(reviewedFiles.map((file) => file.path)), contextBudget)
    : { references: [], skipped: [] };
  const { references } = referenceResult;
  const sentDocs = movedDocs.filter((target) => references.some((reference) => reference.path === target.path));
  const skippedReferences = [...referenceResult.skipped, ...droppedDocs.map((path) => ({ path, reason: `references limit (${MAX_REFERENCES}) reached; the doc was removed from files but not sent as context` }))];
  const policyReferences = skippedReferences.filter((item) => item.reason === POLICY_SKIP_REASON).map((item) => item.path);
  const changedVerifyInputs = verifyFixes ? inputEntries.filter(({ path, blob }) => !previous!.inputs?.some((old) => old.path === path && old.blob === blob)) : [];
  const canProbe = !probeRound && !chain.some((record) => record.probeResults?.length);
  // Limit and redact the excerpts sent to reviewers. The gate itself reports only lead kinds.
  const hidingLeads = detectHidingLeads(leadSources).map((lead) => {
    const safeText = redactSecrets(lead.text);
    return { ...lead, text: safeText.blocked ? "" : safeText.text.slice(0, 100) };
  });
  const requestContext = round === 1 && input.userRequest ? prepareUserRequest(input.userRequest) : undefined;
  // 첫 라운드만: 세션이 이미 돌린 실행과 acceptance가 부른 다른 미커밋 변경을 맥락으로 싣는다. 둘 다 통과가 덮지 않는다.
  const firstRound = round === 1 && !previous;
  // Record completed outcomes, not just successes, so a later resolve can compare them on the same content.
  // check는 reviewer가 보는 코드 라운드에서만 선언한다. probe 라운드의 reviewer는 check를 보지 않는다.
  const inheritedChecks = [...chain, ...(retry ? [failed!] : [])].flatMap((record) => (record as CheckedRecord).checks ?? []);
  if (probeRound && (input.checks ?? []).some((check) => !inheritedChecks.includes(check.replace(/^[ \t]+|[ \t]+$/g, "")))) {
    throw new CrossReviewRefusal("A probe round cannot declare new checks: the reviewer judges checks only on a code review round. Declare them on a new review.");
  }
  const checks = acceptedChecks(input.checks, inheritedChecks, { root, cwd: deps.cwd });
  const checkCwds: CheckCwds = Object.assign(Object.create(null),
    (retry ? failed : chain.at(-1) as CheckedRecord | undefined)?.checkCwds,
    Object.fromEntries(checks.filter(check => !inheritedChecks.includes(check))
      .map(check => [check, relative(root, realOf(deps.cwd) ?? deps.cwd)])));
  const allPaths = new Set([...chainPaths(chain), ...reviewedFiles.map((file) => file.path)]);
  deps.assertReviewScope?.(root, allPaths);
  const observed = carryContext ? carryContext.observed : await deps.observedAuthors?.(new Set([...allPaths].map((path) => resolve(root, path))));
  const authors = [...new Set([...input.authors, ...(observed?.authors ?? [])])];
  if (observed?.unresolved || observed?.authors.length) {
    const needed: Lane[] = observed.unresolved ? ["anthropic", "openai"] : codeReviewLanes(observed.authors, deps.mainModel);
    if (!previous) families = [...new Set([...families, ...needed])].sort();
    else if (needed.some((lane) => !families.includes(lane)))
      throw new CrossReviewRefusal("An observed editor needs a reviewer outside this chain. Start a new review for the current files.");
  }
  const codeGate = classifiesFindings(allPaths);
  // Every still-open blocking finding of the earlier rounds gets an explicit verdict in a later code round (2026-12-06).
  const verdictFindings = previous && !probeRound && !verifyFixes
    ? chainFindings.filter((finding) => potentialBlockerOf(allPaths, root)(finding) && !standing.has(finding.id)).map(({ id }) => id) : [];
  const checkBinding = digest(acceptanceBinding({ files: reviewedFiles, inputs: inputEntries }));
  const checkPaths = [...allPaths, ...inputEntries.map(({ path }) => path)];
  const checkCutoff = !probeRound && checks.length ? latestChange(root, checkPaths) : undefined;
  const outcomesFor = (runs: readonly SessionRun[] | undefined) => checkCutoff !== undefined && runs?.length
    ? checkOutcomes(runs, checks, checkCutoff, root, undefined, checkCwds, checkBinding) : [];
  let outcomes = outcomesFor(input.sessionRuns);
  const mtimeOf = (path: string): number | undefined => { try { return statSync(join(root, ...path.split("/"))).mtimeMs; } catch { return undefined; } };
  if (verifyFixes && !survivingChecks(root, outcomes).outcomes.length) {
    const refusal = `Run a declared check successfully on the current code and inputs before verifyFixes. Run it in bash exactly as declared${checks.length ? ` (${checks.map((check) => `\`${check}\``).join(" or ")})` : ""}: a pipe, redirect, timeout or trailing echo makes it a different command, and its exit code does not count.`;
    const again = outcomes.length ? undefined : uncountedCheck(checks, input.sessionRuns ?? [], root, checkCwds);
    throw again ? new UncountedCheck(refusal, { ...again, checkBinding }) : new CrossReviewRefusal(refusal);
  }
  // Later code rounds see the runs made since the previous round, and declared checks whenever they ran (2026-12-06). A declared
  // check is recognised the way acceptance recognises it, so `cd sub && ./verify` run as `./verify` in sub counts.
  const roundStart = codePrevious && !firstRound ? Date.parse(codePrevious.ts) : undefined;
  const declaredRun = (run: SessionRun) => checks.includes(run.command) || checkOutcomes([run], checks, -1, root, undefined, checkCwds).length > 0;
  const candidateRuns = probeRound ? [] : roundStart === undefined ? (firstRound ? promptRuns : [])
    : promptRuns.filter((run) => declaredRun(run) || (run.startedAt !== undefined && run.startedAt >= roundStart));
  const observedRuns = selectObservedRuns(candidateRuns, [...reviewedFiles, ...changedVerifyInputs].map(({ path }) => ({ path, mtimeMs: mtimeOf(path) })), root, deps.cwd, declaredRun);
  const namedChanges = firstRound
    ? await collectNamedChanges(deps.exec, git, root, deps.cwd, acceptance, new Set([...paths, ...inputPaths, ...referencePaths, ...references.map((reference) => reference.path)]), contextBudget)
    : [];
  const carriedBindings: NonNullable<CheckedRecord["carriedBindings"]> = Object.create(null);
  const carriedFindings: CrossReviewFinding[] = [];
  const remapped = new Map<string, string>();
  const carriedEvidence = carrying ? priorReviewEvidence(records, carryChain, []) : undefined;
  for (const sourceChain of inheritChains) {
    const oldFiles = new Set(reviewedBlobs(sourceChain).keys());
    const oldConfirmed = new Set(sourceChain.flatMap((row) => (row.verdicts ?? []).filter((verdict) => ownerConfirmed(row, verdict)).map(({ id }) => id)));
    const usedProbes = new Set(sourceChain.filter(({ passable }) => passable)
      .flatMap(({ probeResults }) => (probeResults ?? []).map(({ findingId }) => findingId)));
    for (const finding of chainFindingsOf(records, sourceChain)) {
      const lane = findingLane(finding.id);
      const id = `R0-${lane ? LANE_TAG[lane] : "ADV"}-${carriedFindings.length + 1}`;
      const path = findingPath(finding.file, oldFiles, root);
      const index = sourceChain.findIndex((row) => row.findings.some((item) => item.id === finding.id));
      const row = sourceChain[index] as CheckedRecord | undefined;
      const inherited = row?.carriedBindings?.[finding.id];
      const binding = inherited ?? {
        blob: path && path !== "unknown" ? reviewedBlobs(sourceChain.slice(0, index + 1)).get(path) : undefined,
        observedAt: row?.ts ?? sourceChain.at(-1)!.ts,
      };
      carriedBindings[id] = needsRun(finding) && usedProbes.has(finding.id) ? { ...binding, probeUsed: true } : binding;
      remapped.set(finding.id, id);
      carriedFindings.push({ ...finding, id, ...(finding.proof === "needs-run" && oldConfirmed.has(finding.id) ? { proof: "reasoned" as const } : {}) });
    }
  }
  if (carriedEvidence) {
    for (const row of [...carriedEvidence.resolutions, ...carriedEvidence.verdicts]) row.id = remapped.get(row.id) ?? row.id;
    for (const row of carriedEvidence.probes) row.findingId = remapped.get(row.findingId) ?? row.findingId;
  }
  const carriedResolutions = new Map<string, CrossReviewResolution>();
  // 2026-12-05 사용자 결정: 2회차 이후·수정 확인·같은 기준의 이어받은 delta는 새 지적이 바뀐 줄에 걸려야 통과를 막는다.
  const anchorRequired = verifyFixes || (round > 1 && !probeRound) || (carrying && carriedAcceptance === undefined);
  if (exactCarry && carrying && reviewedFiles.every(({ path, blob }) => carrySnapshots.get(path)?.blob === blob)) {
    const ids = new Set(carryChain.map(({ reviewId }) => reviewId));
    for (const row of records) if (row.type === "cross-review-resolve" && ids.has(row.reviewId) &&
      fileBinding(row.files) === fileBinding(reviewedFiles) && fileBinding(row.inputs ?? []) === fileBinding(inputEntries)) {
      for (const resolution of row.resolutions) {
        const id = remapped.get(resolution.id);
        if (id && resolution.status !== "limit") carriedResolutions.set(id, { ...resolution, id });
      }
    }
  }
  // A split fixes-only round sends each batch only the submissions whose finding path it shows (unplaced ones go to batch 1),
  // so no batch judges a fix whose code it cannot see. The sizing call (no parts) still carries every submission.
  const partPaths = new Set(parts.map(({ path }) => path));
  const placed = (id: string) => {
    const finding = chainFindings.find((item) => item.id === id);
    const path = finding && findingPath(finding.file, partPaths, root);
    return path && partPaths.has(path) ? path : undefined;
  };
  // Narrow only a cited-line finding anchored to the actual old blob. A shifted, reasoned or split-hunk
  // finding keeps its conservative file-wide assignment rather than losing part of its evidence.
  const assigned = new Map<string, number>();
  const verifyIds = new Map<number, Set<string>>();
  const priorFor = (ids: ReadonlySet<string>): PriorReviewEvidence => ({
    resolutions: priorEvidence!.resolutions.filter(({ id }) => ids.has(id)), probes: priorEvidence!.probes.filter(({ findingId }) => ids.has(findingId)),
    verdicts: priorEvidence!.verdicts.filter(({ id }) => ids.has(id)),
  });
  const acceptedLimits = input.acceptedLimits ?? previous?.acceptedLimits ?? [];
  const limitsShown: AcceptedLimits = { items: acceptedLimits, changed: !!previous && JSON.stringify(acceptedLimits) !== JSON.stringify(previous.acceptedLimits ?? []) };
  const verifyBatch = (shownParts: ReviewPart[], batch?: { index: number }, groups?: ReviewPart[][]) => {
    if (!batch || shownParts.length === 0) return verificationPrompt(shownParts, chainFindings, submittedFixes, changedVerifyInputs, observedRuns, priorFor(new Set(submittedFixes.map(({ id }) => id))), codePrevious?.round, evidenceGaps, limitsShown);
    if (batch.index === 1 && groups) for (const { id } of submittedFixes) {
      const path = placed(id);
      // Two diffs of the file in one block have two sets of old-file coordinates: keep the file-wide assignment.
      if (path && mixedBaselines.has(path)) continue;
      const finding = chainFindings.find(item => item.id === id);
      if (!path || !finding?.line || finding.proof !== "cited-line" ||
          !groups.some(group => group.some(piece => piece.path === path && piece.part))) continue;
      const delta = parts.find(part => part.path === path && part.kind === "delta");
      // Old-file coordinates of the shown diff: the previous round's snapshot, or the finding's own round for fix evidence.
      const old = (delta?.since === undefined ? codePrevious : chain.find(row => row.round === delta.since))?.files.find(file => file.path === path);
      if (!old || !chain.some(row => row.findings.some(item => item.id === id) && row.files.some(file => file.path === path && file.blob === old.blob))) continue;
      const hunk = delta?.text.split(/(?=^@@ )/m).find(text => {
        const header = /^@@ -(\d+)(?:,(\d+))? \+/.exec(text);
        return header && finding.line! >= +header[1]! && finding.line! < +header[1]! + Number(header[2] ?? 1);
      })?.replace(/\n$/, "");
      if (!hunk) continue;
      const index = groups.findIndex(group => group.some(piece => piece.path === path && piece.text.includes(hunk)));
      if (index >= 0) assigned.set(id, index + 1);
    }
    const shown = new Set(shownParts.map(({ path }) => path));
    const fixes = submittedFixes.filter(({ id }) => {
      const own = placed(id);
      // The reviewed files its evidence names carry the submission too, so the batch showing a cited test judges it with that test.
      const cited = (evidencePaths.get(id) ?? []).filter((path) => path !== own && partPaths.has(path));
      if (!own && !cited.length) return batch.index === 1;
      return (own !== undefined && (assigned.has(id) ? assigned.get(id) === batch.index : shown.has(own))) || cited.some((path) => shown.has(path));
    });
    const ids = new Set(fixes.map(({ id }) => id));
    verifyIds.set(batch.index, ids);
    return verificationPrompt(shownParts, chainFindings, fixes, changedVerifyInputs, observedRuns, priorFor(ids), codePrevious?.round, evidenceGaps, limitsShown);
  };
  const lanesBeforeLimit = families;
  if (retry) families = limitRetryLanes(families, failed!);
  const droppedOnRetry = lanesBeforeLimit.filter((lane) => !families.includes(lane));
  const { configs: prepared, roundEffort } = carryContext ?? await prepare(families);
  const plan = planReviewPrompts(parts, verifyFixes ? [] : hidingLeads, (shownParts, shownLeads, batch, groups) => verifyFixes
    ? verifyBatch(shownParts, batch, groups)
    : buildReviewPrompt({
    acceptance, acceptedLimits: limitsShown, checks, codeGate, ...requestContext, round, previousCodeRound: codePrevious?.round, parts: shownParts,
    carriedFrom: carrying ? carryCandidate!.reviewId : undefined, carriedAcceptance: carrying ? carriedAcceptance : undefined, anchorRequired,
    priorEvidence: carriedEvidence ?? priorEvidence,
    inputs: inputEntries.map(({ path, text }) => ({ path, text })),
    previousFindings: inheritChains.length ? carriedFindings : previous ? chainFindings : undefined,
    references: references.map(({ path, text }) => ({ path, text })),
    probeResults: preparedProbes,
    probeAvailable: canProbe,
    hidingLeads: shownLeads, batch, observedRuns, namedChanges,
    verdictFindings, settledFindings: new Set(standing.keys()),
  }));
  if ("refused" in plan) {
    // 전체 바이트만 알리면 작은 파일을 빼도 줄지 않는 이유를 Main이 직접 재야 했다(10-23, 13→6→5개 파일에 490KB→472KB).
    const pieces = [
      ...parts.map((part) => ({ label: `${part.path} (${part.kind})`, bytes: utf8(part.text) })),
      ...inputEntries.map((entry) => ({ label: `${entry.path} (input)`, bytes: utf8(entry.text) })),
      ...references.map((reference) => ({ label: `${reference.path} (reference)`, bytes: utf8(reference.text) })),
      { label: "acceptance", bytes: utf8(acceptance) },
      ...(requestContext ? [{ label: "user request", bytes: utf8(requestContext.userRequest) }] : []),
      ...namedChanges.map((change) => ({ label: `${change.path} (named change)`, bytes: utf8(change.text) })),
      ...(observedRuns.length > 0 ? [{ label: `observed runs (${observedRuns.length})`, bytes: observedRuns.reduce((sum, run) => sum + utf8(run.command) + utf8(run.output), 0) }] : []),
      // 앞 지적·probe 결과도 모든 호출에 실린다. 공통 부분 때문에 거절될 때 무엇을 줄일지 보이게 함께 센다.
      ...(previous && chainFindings.length > 0 ? [{ label: `earlier findings (${chainFindings.length})`, bytes: utf8(chainFindings.map((finding) => `${finding.id} ${finding.file} ${finding.claim}`).join("\n")) }] : []),
      ...(preparedProbes.length > 0 ? [{ label: `probe results (${preparedProbes.length})`, bytes: preparedProbes.reduce((sum, result) => sum + utf8(result.command) + utf8(result.output), 0) }] : []),
    ].sort((a, b) => b.bytes - a.bytes);
    const largest = pieces.slice(0, 5).map((piece) => `${piece.label} ${piece.bytes} bytes`).join(", ");
    const more = pieces.length > 5 ? `, and ${pieces.length - 5} more` : "";
    const total = pieces.reduce((sum, piece) => sum + piece.bytes, 0);
    const why = plan.refused === "too-many-batches"
      ? `the change would need ${plan.batches} calls per reviewer, above the limit of ${MAX_REVIEW_BATCHES} (each call holds at most ${MAX_INPUT_BYTES} bytes, about 75k-100k tokens, so one model call finishes within the ${REVIEW_TIMEOUT_MS / 60000} minute timeout)`
      : `the part shared by every call (acceptance, user request, earlier findings, inputs, references, probe results) leaves less than ${MIN_BATCH_CHANGE_BYTES} of the ${MAX_INPUT_BYTES} bytes one call can hold for the change, so splitting the change cannot help`;
    throw new CrossReviewRefusal(`Review input is about ${total} bytes and cannot be reviewed: ${why}. Nothing was sent. Split the change into separate reviews by file or topic, or trim the inputs and references. Largest pieces: ${largest}${more}.`);
  }
  const { prompts } = plan;
  // 검토 본문을 모은 뒤 파일이 바뀌었으면 reviewer가 본 내용과 사본이 어긋나므로 쓰지 않고 다시 하게 한다.
  const settledBlobs = await currentBlobs(deps.exec, git, root, reviewedFiles.map((file) => file.path));
  const moved = reviewedFiles.filter((file) => settledBlobs.get(file.path) !== file.blob).map((file) => file.path);
  if (moved.length > 0) throw new CrossReviewRefusal(`${moved.join(", ")} changed while the review input was being prepared; run the review again once the files are stable.`);
  const stamp = reviewerStamp(families, prepared);
  const currentCarryScope = contextForCarry(stamp, references, inputEntries, checks, carryRequest);
  const carryScope = !probeRound && !skippedInputs.length && !skippedReferences.length && !namedChanges.length &&
    (!previous || (codePrevious as CheckedRecord | undefined)?.carryScope === currentCarryScope)
    ? currentCarryScope : undefined;
  if (retry) {
    const time = now().getTime();
    const waiting = (failed!.parts ?? []).filter((part) => families.includes(part.family) && (part.retryAfter ?? 0) > time);
    if (waiting.length > 0) throw new CrossReviewRefusal(waiting.map((part) =>
      `Required reviewer ${part.model}, batch ${part.batch}: ${retryTime(part.retryAfter!, time)}.`).join(" "));
  }
  const policy = reviewPolicyIdentity();
  const fingerprintFor = (loaded: string, active: string) => digest(JSON.stringify({
      policy: [loaded, active, REVIEW_SYSTEM, deps.policyFingerprint?.()], round, parent: previous?.reviewId, root,
      base: resolvedBase, highRisk: input.highRisk === true, authors: [...new Set(concreteAuthors(authors, deps.mainModel))].sort(),
      reviewers: families.map((family, index) => [family, prepared[index]!.reviewer!.fingerprint]),
      files: reviewedFiles, inputs: probeRound ? previous?.inputs : inputEntries.map(({ path, blob }) => [path, blob]),
      references: references.map(({ path, blob }) => [path, blob]), checks, checkCwds,
      probe: preparedProbes.map(({ finding, command, exitCode, output, outputBytes, truncated }) => [finding.id, command, exitCode, output, outputBytes, truncated]),
      batches: prompts.map(digest),
    }));
  const fingerprint = loadedReviewPolicy && policy && prepared.every((entry) => entry.reviewer?.fingerprint)
    ? fingerprintFor(loadedReviewPolicy, policy) : undefined;
  const priorPolicy = policy && loadedReviewPolicy === policy ? priorRecoveryPolicy(policy) : undefined;
  // Unlike the answer cache, admission ignores acceptance prose, session and prompt partition.
  const materialFields = [root, resolvedBase, fileBinding(reviewedFiles), fileBinding(inputEntries),
    fileBinding(references), checks, checkCwds, input.highRisk === true];
  const materialKey = (legacy: boolean, loaded = loadedReviewPolicy, active = policy) => digest(JSON.stringify([...materialFields, loaded, active, deps.policyFingerprint?.(), families.map((lane, i) => {
    const reviewer = prepared[i]?.reviewer;
    return legacy ? [lane, reviewer?.model] : [lane, reviewer?.model, reviewer?.fingerprint, reviewer?.effort];
  })]));
  const materialPlan = materialKey(false);
  if (!requested) {
    const legacyPlan = materialKey(true);
    const priorPlan = priorPolicy && materialKey(false, priorPolicy, priorPolicy);
    const latest = records.findLast((row): row is CheckedRecord => row.type === "cross-review" && row.root === root &&
      ((row as CheckedRecord).materialPlan === materialPlan || (row as CheckedRecord).materialPlan === legacyPlan ||
        (!!priorPlan && (row as CheckedRecord).materialPlan === priorPlan && !!(row as CheckedRecord).retryOf) ||
        (!!fingerprint && (row as CheckedRecord).planFingerprint === fingerprint)));
    if (latest && unfinishedAttempt(records, latest)) {
      const stop = retryHold(records, latest);
      const time = now().getTime();
      const deadline = Math.max(0, ...(latest.parts ?? []).map(part => part.retryAfter ?? 0));
      throw new CrossReviewRefusal(stop ?? `Retry the existing incomplete attempt with previousReviewId "${latest.reviewId}".${deadline > time ? ` ${retryTime(deadline, time)}.` : ""}`);
    }
  }
  const samePlan = retry && fingerprint !== undefined && (fingerprint === failed!.planFingerprint ||
    (!!recovery && !!priorPolicy && fingerprintFor(priorPolicy, priorPolicy) === failed!.planFingerprint));
  const sameSession = failed?.sessionId === deps.sessionId;
  const owner = previous?.sessionId;
  const mixedHandoff = retry && owner !== undefined && (owner !== deps.sessionId || owner !== failed!.sessionId);
  // A pending continuation cannot change its plan in either direction across a handoff.
  // A later probe that belongs to the completed tip's owner is a separate round.
  if (mixedHandoff && (!samePlan || probeRound)) {
    throw new CrossReviewRefusal("A replacement session cannot retry this continuation with a different or unverifiable plan, or retry a verdict-only probe. Retry from the original session or supersede the chain; no round was recorded.");
  }
  const reusable = samePlan && sameSession && !mixedHandoff ? failed : undefined;
  const unit = workUnitReviews(records, [requestedId, ...(supersedes ?? []).map(row => row.reviewId)].filter((id): id is string => !!id), { root, paths: allPaths });
  const savedAnswers = prepared.map((config, index) => prompts.map((_, part) => reusable && config.reviewer
    ? reusedAnswer(reusable, families[index]!, part, [config.reviewer.model, config.reviewer.first]) : undefined));
  const planned = savedAnswers.reduce((sum, lane, index) => sum + ("error" in prepared[index]! ? 0 : lane.filter(text => text === undefined).length), 0);
  const spent = unitSpent(unit, !probeRound, planned, extension);
  if (spent) throw new CrossReviewRefusal(holdText(unit, spent));
  if (recovery) {
    const parts = failed!.parts!;
    if (!reusable || !policy || policy !== loadedReviewPolicy || !planned || parts.length !== families.length * prompts.length ||
        families.some((family, i) => savedAnswers[i]!.some((saved, j) => {
          const part = parts.find(p => p.family === family && p.batch === j + 1);
          return !part || (part.status === "ok" ? !saved : part.model !== prepared[i]!.reviewer?.model);
        }))) throw new CrossReviewRefusal(`HOLD: ${requestedId} requires the identical review plan and every successful saved answer. No reviewer was called.`);
    signal.throwIfAborted();
    const approved = await deps.confirmRecovery!(requestedId!, recovery);
    signal.throwIfAborted();
    if (approved !== true) throw new CrossReviewRefusal(`HOLD: Retry of ${requestedId} was not approved. No reviewer was called.`);
    const bound = [...reviewedFiles, ...inputEntries, ...references];
    const current = await currentBlobs(deps.exec, git, root, bound.map(file => file.path));
    const latest = deps.readAll();
    const held = findReview(latest, requestedId!) as CheckedRecord | undefined;
    if (!held || retryDecision(latest, held).recovery !== recovery || held.planFingerprint !== failed!.planFingerprint ||
        reviewPolicyIdentity() !== policy || bound.some(file => current.get(file.path) !== file.blob))
      throw new CrossReviewRefusal(`HOLD: ${requestedId} changed during confirmation. No reviewer was called.`);
    deps.assertReviewScope?.(root, allPaths);
  }
  const repo = await repositoryId(deps.exec, git, root);
  const reviewId = deps.newId?.() ?? `xr-${now().toISOString().replace(/\D/g, "").slice(0, 14)}-${randomBytes(3).toString("hex")}`;
  const snapshotDir = join(deps.snapshotRoot, reviewId);
  writeSnapshot(snapshotDir, snapshot);
  writeFileSync(join(snapshotDir, ACCEPTANCE_FILE), acceptance, { mode: 0o600 });
  writeContextFiles(snapshotDir, references, "ref", "references.json");
  writeContextFiles(snapshotDir, inputEntries, "in", "inputs.json");
  if (observedRuns.length > 0) writeFileSync(join(snapshotDir, "observed-runs.json"), JSON.stringify(observedRuns), { mode: 0o600 });
  if (namedChanges.length > 0) writeFileSync(join(snapshotDir, "named-changes.json"), JSON.stringify(namedChanges), { mode: 0o600 });
  if (probeRound) {
    writeFileSync(join(snapshotDir, "probe-results.json"), JSON.stringify(preparedProbes.map((result) => ({ findingId: result.finding.id, command: result.command, exitCode: result.exitCode, outputBytes: result.outputBytes, truncated: result.truncated, output: result.output,
      ...(result.baseline ? { baseline: result.baseline } : {}), ...(result.platform ? { platform: result.platform } : {}) }))), { mode: 0o600 });
  }

  const progress: ReviewProgress["reviewers"] = families.map((family) => ({ family, state: "waiting" }));
  const report = () => deps.onProgress?.({ round, reviewers: progress.map((item) => ({ ...item })), text: describeProgress(round, progress) });
  report();
  const remainingMs = Math.max(0, Math.floor((MAX_WORK_UNIT_REVIEW_SECONDS - unit.seconds) * 1000));
  const unitDeadline = Date.now() + remainingMs;
  const roundDeadline = Math.min(unitDeadline, Date.now() + (deps.roundTimeoutMs ?? MAX_REVIEW_ROUND_MS));
  const runs = families.map(async (family, index) => {
    const started = Date.now();
    let usage: CrossReviewUsage | undefined;
    let usageBatches = 0;
    const accountedAttemptIds: string[] = [];
    const efforts = new Array<Effort | null>(prompts.length).fill(null);
    const addUsage = (batch: CrossReviewUsage | undefined, attemptId?: string) => {
      if (!batch) return;
      if (attemptId !== undefined) accountedAttemptIds.push(attemptId);
      usageBatches++;
      if (!usage) {
        usage = { ...batch };
        return;
      }
      usage.input += batch.input;
      usage.output += batch.output;
      usage.cacheRead += batch.cacheRead;
      usage.cacheWrite += batch.cacheWrite;
      usage.totalTokens += batch.totalTokens;
      usage.cost += batch.cost;
    };
    const finish = (state: ReviewerProgressState) => {
      progress[index] = { ...progress[index]!, state, elapsedSec: Math.round((Date.now() - started) / 1000) };
      report();
    };
    const config = prepared[index]!;
    const prior = failed?.parts?.filter((part) => part.family === family);
    // Verdict ownership is per lane. Never mix a backup with successful batches from the primary.
    const backup = samePlan && !failed?.retryOf && prior?.length === prompts.length && config.reviewer?.backup
      && prior.every((part) => part.model === config.reviewer!.model && part.status === "error" && part.outage)
      ? config.reviewer.backup : undefined;
    const fallback = backup ? { model: config.reviewer!.model, kind: "outage" } : undefined;
    // A fast sibling must not drain the queue while a provider error is being classified.
    let classifying = 0;
    let resume: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    let failures = 0;
    let succeeded = false;
    let stop: "limit" | "outage" | "failed" | undefined;
    const observe = (ok: boolean, reason?: "limit" | "outage") => {
      if (ok) succeeded = true;
      else failures++;
      stop ??= reason ?? (!succeeded && failures >= MAX_CONCURRENT_BATCHES ? "failed" : undefined);
      if (stop || (succeeded && !classifying)) {
        resume?.resolve();
        resume = undefined;
      }
    };
    const results = await runBatches(prompts, async (prompt, part) => {
      const batch = part + 1;
      const saved = savedAnswers[index]![part];
      while (saved === undefined && part >= MAX_CONCURRENT_BATCHES && !stop && (!succeeded || classifying)) {
        resume ??= Promise.withResolvers<void>();
        await resume.promise;
      }
      let startedCall = false;
      const start = Date.now();
      const windowMs = Math.min(REVIEW_TIMEOUT_MS, Math.max(0, roundDeadline - start));
      const callDeadline = start + windowMs;
      const callSignal = AbortSignal.any([signal, AbortSignal.timeout(windowMs)]);
      try {
        if ("error" in config) throw config.error;
        if (saved === undefined) {
          if (!windowMs) throw new Error(roundDeadline < unitDeadline ? "Review round time limit reached" : "Review time budget exhausted");
          signal.throwIfAborted();
          if (stop) return {
            meta: { family, batch, model: backup?.model ?? config.reviewer?.model ?? `@${SLOT[family]}`, status: "error", reused: false, notCalled: true, ...(stop === "outage" ? { outage: true as const } : {}) } satisfies ReviewPartResult,
            text: "", error: `Review lane stopped: ${stop}`, limit: stop === "limit",
          };
        }
        const answer = saved === undefined
          ? await beforeModelAbort(callSignal, () => {
            startedCall = true;
            if (backup) return backup.complete(prompt, callSignal);
            const correctFormat = prior?.some((part) => part.batch === batch && part.status === "unparsable");
            return config.reviewer ? config.reviewer.complete(prompt, callSignal, callDeadline, correctFormat) : deps.complete(family, prompt, callSignal, roundEffort, callDeadline);
          })
          : { model: saved.model, text: saved.text, ...(saved.model === config.reviewer!.model ? { effort: config.reviewer!.effort } : {}) } as ReviewerCompletion;
        addUsage(answer.usage, answer.attemptId);
        efforts[part] = answer.effort ?? null;
        const parsed = parseReviewerOutput(answer.text);
        const required = verifyIds.get(batch);
        if (parsed.ok && required) {
          parsed.verdicts = (parsed.verdicts ?? []).filter(({ id, verdict }) => required.has(id) || verdict === "confirmed");
          for (const id of required) if (!parsed.verdicts.some(verdict => verdict.id === id))
            parsed.verdicts.push({ id, verdict: "unresolved", why: "No verification verdict in the assigned batch." });
        }
        observe(parsed.ok);
        return { meta: { family, batch, model: answer.model, status: parsed.ok ? "ok" : "unparsable", reused: saved !== undefined, ...(fallback ? { fallback } : answer.fallback ? { fallback: answer.fallback } : {}) } satisfies ReviewPartResult, text: answer.text, parsed };
      } catch (error) {
        const called = error instanceof ReviewerCallError ? error : undefined;
        addUsage(called?.usage, called?.attemptId);
        efforts[part] = called?.effort ?? null;
        const message = error instanceof Error ? error.message : String(error);
        const observedAt = now().getTime();
        classifying++;
        const limit = !signal.aborted && await isReviewerLimit(error);
        const outage = startedCall && !limit && !callSignal.aborted && called && await reviewerOutage(called);
        classifying--;
        observe(false, limit ? "limit" : outage ? "outage" : undefined);
        const retryAfter = limit ? reviewerRetryDeadline(error, message, observedAt) : undefined;
        const cause = called?.cause;
        const restricted = cause && typeof cause === "object" && (("stopDetails" in cause && cause.stopDetails) ||
          ("errorStatus" in cause && cause.errorStatus !== undefined && cause.errorStatus !== 408));
        const interrupted = !signal.aborted && !limit && !restricted && interruption(message);
        return {
          meta: { family, batch, model: called?.model ?? backup?.model ?? config.reviewer?.model ?? `@${SLOT[family]}`, status: "error", reused: false, interruption: interrupted, ...(!startedCall ? { notCalled: true as const } : {}), ...(retryAfter !== undefined ? { retryAfter } : {}), ...(outage ? { outage: true as const } : {}), ...(fallback ? { fallback } : called?.fallback ? { fallback: called.fallback } : {}) } satisfies ReviewPartResult,
          text: called?.partial ?? "", error: message, limit,
        };
      }
    });
    const diagnostic = results.find((item) => item.error !== undefined && !item.limit)
      ?? results.find((item) => item.meta.status === "unparsable")
      ?? results.find((item) => item.error !== undefined);
    // A malformed sibling rules out a provider-limit-only diagnosis, even when another batch hit a limit.
    const error = diagnostic?.error ?? (diagnostic?.meta.status === "unparsable" && results.some((item) => item.limit)
      ? "A required review batch did not return the expected JSON." : undefined);
    const outcome: ReviewerOutcome = {
      family, model: diagnostic?.meta.model ?? results[0]!.meta.model,
      text: diagnostic?.text ?? "", elapsedMs: Date.now() - started,
      answers: results.flatMap((item) => item.parsed ? [item.parsed] : []),
      ...(error !== undefined ? { error, ...(diagnostic?.limit ? { providerLimit: true } : {}) } : {}),
    };
    finish(signal.aborted ? "cancelled" : diagnostic ? "failed" : "answered");
    const effort = efforts.length === 1 ? efforts[0] ?? undefined : efforts.some(Boolean) ? efforts : undefined;
    // Reused completions incurred no provider call; never count their usage twice.
    return { outcome, results, effort, ...(usageBatches === results.filter(({ meta }) => !meta.reused && !("notCalled" in meta && meta.notCalled)).length ? { usage, accountedAttemptIds } : { accountedAttemptIds: [] }) };
  });
  const settled = await Promise.all(runs);

  const reviewers: (CrossReviewReviewer & { family: Lane })[] = [];
  const parsedByFamily = new Map<Lane, ParsedVerdict[]>();
  const findings: CrossReviewFinding[] = [];
  const rawChars: Partial<Record<Lane, number>> = {};
  for (const { outcome: item, usage, effort, accountedAttemptIds } of settled) {
    const read = readReviewerOutcome(item, round, snapshotDir);
    if (usage) read.reviewer.usage = usage;
    read.reviewer.accountedAttemptIds = accountedAttemptIds;
    if (effort !== undefined) read.reviewer.effort = effort;
    if (item.providerLimit && !signal.aborted && read.reviewer.status === "error") read.reviewer.providerLimit = true;
    reviewers.push(read.reviewer);
    findings.push(...read.findings);
    if (read.rawChars !== undefined) rawChars[item.family] = read.rawChars;
    if (read.verdicts) parsedByFamily.set(item.family, read.verdicts);
  }
  // 바뀐 줄 밖의 새 지적은 참고용이다: reviewer가 기존 결함이라고 밝혔거나, 바뀐 줄을 요구하는 라운드에서 바뀐 줄을 가리키지 않았다.
  const shownPaths = new Set(reviewedFiles.map(({ path }) => path));
  for (const finding of findings) {
    const path = findingPath(finding.file, shownPaths, root);
    if (path && path !== "unknown" && finding.line !== undefined && changedLineSets.get(path)?.has(finding.line)) continue;
    if (finding.origin === "pre-existing") finding.outsideChange = "pre-existing";
    else if (anchorRequired) finding.outsideChange = "unanchored";
  }
  // 2026-12-07: 새 답만 차단 근거로 분류해 원장에 남긴다(앞 라운드·옛 기록은 다시 분류하지 않는다).
  const evidence: FindingEvidence = {
    reviewed: allPaths, root,
    criteria: [acceptance, ...(requestContext ? [requestContext.userRequest] : []), ...inputEntries.map(({ text }) => text)],
    contents: new Map(snapshot.flatMap(({ path, content }) => content ? [[path, content.toString("utf8")] as const] : [])),
  };
  // 문서만 있는 체인은 지적을 가르지 않는다(potentialBlockerOf): 그 체인에는 표시를 붙이지 않는다.
  if (classifiesFindings(allPaths)) for (const finding of findings) {
    Object.assign(finding, narrowFinding(finding, evidence));
    if (round > 1 && anchorRequired && !probeRound && finding.basis === "request"
      && !finding.outsideChange && !finding.notBlocking && !criterionFound(finding.criterion, evidence.criteria)) {
      finding.notBlocking = "unbound-request";
    }
  }
  markDuplicates(findings, inheritChains.length ? carriedFindings : chainFindings, allPaths, root);
  const blocks = blockerOf(allPaths, root);
  const blocking = findings.filter(blocks);
  // 결과를 받은 finding마다 판단을 모은다. finding을 낸 reviewer가 판단을 안 냈거나 모양이 틀리면 unresolved로 채운다(답 전체를 버리지 않는다).
  const verdicts: CrossReviewVerdict[] = [];
  if (probeRound) {
    for (const result of preparedProbes) {
      // A historical advisory finding has no live owner, so every required reviewer can judge its probe.
      const found = findingLane(result.finding.id);
      const owner = found !== undefined && reviewers.some((reviewer) => reviewer.family === found) ? found : undefined;
      for (const reviewer of reviewers) {
        const given = reviewer.status === "ok" ? parsedByFamily.get(reviewer.family)?.find((verdict) => verdict.id === result.finding.id) : undefined;
        const filler = reviewer.status === "ok" ? "The reviewer gave no usable verdict for this probe result." : `The reviewer's answer was unusable (${reviewer.status}), so it gave no verdict for this probe result.`;
        // A scope verdict counts only on a result that carries that scope's evidence; anything else is no usable judgment.
        const scopeless = given && ((given.verdict === "preexisting" && !result.baseline) || (given.verdict === "platform" && !result.platform));
        if (given && !scopeless) verdicts.push({ id: given.id, verdict: given.verdict, why: given.why, reviewer: reviewer.model });
        else if (scopeless) verdicts.push({ id: given.id, verdict: "unresolved", why: `The reviewer answered ${given.verdict}, but this result carries no ${given.verdict === "preexisting" ? "baseline" : "platform"} evidence.`, reviewer: reviewer.model });
        else if (owner === undefined || owner === reviewer.family) verdicts.push({ id: result.finding.id, verdict: "unresolved", why: filler, reviewer: reviewer.model });
      }
    }
  }
  // The owner's explicit verdict on an earlier finding is recorded; a finding it gives no verdict for gets no record (2026-12-06).
  if (!probeRound && !verifyFixes && previous) for (const finding of chainFindings) {
    const owner = findingLane(finding.id);
    const reviewer = reviewers.find((item) => item.family === owner && item.status === "ok");
    if (!owner || !reviewer) continue;
    const judgments = parsedByFamily.get(owner)?.filter(({ id }) => id === finding.id) ?? [];
    // Split batches: a part that still sees the defect outranks one that sees the fix, which outranks one that sees neither.
    const judgment = judgments.find(({ verdict }) => verdict === "confirmed") ?? judgments.find(({ verdict }) => verdict === "withdrawn") ?? judgments[0];
    if (judgment) verdicts.push(judgment.verdict === "preexisting" || judgment.verdict === "platform"
      ? { id: judgment.id, verdict: "unresolved", why: `A ${judgment.verdict} scope is judged only in a probe round with that evidence.`, reviewer: reviewer.model }
      : { ...judgment, reviewer: reviewer.model });
  }
  if (verifyFixes) for (const submission of submittedFixes) {
    const owner = findingLane(submission.id);
    for (const reviewer of reviewers.filter((item) => !owner || item.family === owner)) {
      const judgments = parsedByFamily.get(reviewer.family)?.filter(({ id }) => id === submission.id) ?? [];
      // A submission sent to several batches (its file and its cited evidence are shown apart): a batch that still sees the
      // defect outranks one that verified the fix, which outranks one that could not judge it. One batch keeps the strict rule.
      const spread = [...verifyIds.values()].filter((ids) => ids.has(submission.id)).length > 1;
      const verdict = spread
        ? judgments.find((item) => item.verdict === "confirmed") ?? judgments.find((item) => item.verdict === "withdrawn") ?? judgments[0]
        : judgments.find((item) => item.verdict !== "withdrawn") ?? judgments[0];
      const scoped = verdict?.verdict === "preexisting" || verdict?.verdict === "platform";
      verdicts.push({ id: submission.id, verdict: !verdict || scoped ? "unresolved" : verdict.verdict, why: scoped ? `A ${verdict!.verdict} scope is judged only in a probe round with that evidence.` : verdict?.why || "No usable verification verdict.", reviewer: reviewer.model });
    }
  }
  const probeMeta: CrossReviewProbeResultMeta[] = preparedProbes.map((result) => ({ findingId: result.finding.id, command: result.command, exitCode: result.exitCode, outputBytes: result.outputBytes, truncated: result.truncated,
    ...(result.baseline ? { baseline: { revision: result.baseline.revision, command: result.baseline.command, exitCode: result.baseline.exitCode, outputBytes: result.baseline.outputBytes, truncated: result.baseline.truncated } } : {}),
    ...(result.platform ? { platform: result.platform } : {}) }));
  const partsResult = settled.flatMap(({ results }) => results);
  // A lane whose every call hit a provider limit is skipped when every other lane answered completely (2026-12-15).
  const limitSkipped = signal.aborted ? [] : settled.flatMap(({ outcome, results }) =>
    results.every((item) => item.error !== undefined && item.limit) ? [outcome.family] : []);
  const answered = settled.filter(({ results }) => results.every(({ meta }) => meta.status === "ok"));
  const passable = !signal.aborted && answered.length > 0
    && settled.every((run) => answered.includes(run) || limitSkipped.includes(run.outcome.family));
  const recordedParts: RecordedPart[] = partsResult.map(({ meta, text }) => {
    if (passable || !fingerprint || meta.status !== "ok") return meta;
    writeFileSync(partFile(snapshotDir, meta.family, meta.batch - 1), text, { mode: 0o600 });
    return { ...meta, answerHash: digest(text) };
  });
  const boundInputs = probeRound ? previous?.inputs : inputEntries.map(({ path, blob }) => ({ path, blob }));
  // Only the acceptance receipt can advance. An intervening edit could bind a new check to the previous snapshot.
  const completed = checkCutoff !== undefined ? deps.completedRuns?.() : undefined;
  if (completed && latestChange(root, checkPaths) === checkCutoff) outcomes = outcomesFor(completed);
  const acceptanceRuns = survivingChecks(root, outcomes).outcomes.map(({ command, startedAt }) => ({ command, startedAt }));
  const record: CheckedRecord = {
    type: "cross-review", ts: now().toISOString(), reviewId, sessionId: deps.sessionId, root, repo, materialPlan, round,
    ...(passable && previous ? { previousReviewId: previous.reviewId } : {}),
    ...(!passable ? { attempt: { parent: previous?.reviewId, cwd: deps.cwd, files, inputs: explicitInputs, references: explicitReferences, base: resolvedBase, supersedes } } : {}),
    ...(!passable && deps.promptEntries !== undefined ? { promptEntries: deps.promptEntries } : {}),
    ...(retry ? { retryOf: requestedId } : {}), ...(fingerprint ? { planFingerprint: fingerprint } : {}), parts: recordedParts,
    ...(recovery ? { approvedRecovery: true } : {}),
    ...(carryScope ? { carryScope, carryRequest, carryCwd } : {}),
    ...(passable && inheritChains.length ? { ...(carrying ? { carriedFrom: carryCandidate!.reviewId } : {}), carriedBindings, carriedResolutions: [...carriedResolutions.values()] } : {}),
    ...(verifyFixes ? { verifyFixes: { submissions: submittedFixes }, verdicts } : {}),
    ...(passable && (droppedOnRetry.length || limitSkipped.length) ? { limitSkipped: [...new Set([...droppedOnRetry, ...limitSkipped])].sort() } : {}),
    ...(!verifyFixes && verdicts.length && !probeRound ? { verdicts } : {}),
    ...(submittedFixes.length ? { submittedResolutions: submittedFixes } : {}),
    authors, ...(deps.mainModel && authors.some((author) => author.trim().toLowerCase() === "main") ? { mainModel: deps.mainModel } : {}),
    highRisk: input.highRisk === true, triggers: [...triggers].sort(),
    files: reviewedFiles, ...(boundInputs?.length ? { inputs: boundInputs } : {}), skipped, ...(redacted.length > 0 ? { redacted } : {}), reviewers, findings: passable && inheritChains.length ? [...carriedFindings, ...findings] : findings, ...(probeRound ? { probeResults: probeMeta, verdicts } : {}), snapshotDir, passable,
    ...(!previous && diffBase ? { diffBase } : {}), ...(!probeRound && reviewedFiles.length ? { unconverted } : {}),
    ...(checks.length > 0 ? { checks, checkCwds } : {}), ...(outcomes.length > 0 ? { checkOutcomes: outcomes } : {}), ...(passable && supersedes ? { supersedes } : {}),
    ...(precheck ? { precheck } : {}), ...(acceptedLimits.length ? { acceptedLimits } : {}), ...(extension ? { capExtension: input.capExtension } : {}),
  };
  if (!deps.append(record)) throw new Error(`The review ran but could not be recorded in the routing ledger (${reviewId}); it cannot be resolved. Re-run it.`);
  // 2026-10-29 전 자문이 앞 라운드에 늦게 붙은 옛 체인의 자문 finding. 이번 라운드 프롬프트의 앞 지적에도 들어갔고, resolve에서 다른 finding처럼 닫아야 한다.
  const lateEarlier = lateAdvisories(records);
  const earlierAdvisoryFindings = chain.flatMap((item) => lateEarlier.get(item.reviewId)?.findings ?? []);
  // Waive only actual provider limits; never turn a failed review into a pass.
  const limitFailures: string[] = [];
  const uncoveredFailures: string[] = [];
  const excerpt = (text: string) => text.length > 300 ? `${text.slice(0, 300)}…` : text;
  for (const [index, reviewer] of reviewers.entries()) {
    if (reviewer.status === "ok") continue;
    if (settled[index]?.outcome.providerLimit && !signal.aborted) {
      limitFailures.push(`Required reviewer ${reviewer.model} hit a provider rate or usage limit (${excerpt(reviewer.error!)})`);
    } else {
      uncoveredFailures.push(`${reviewer.family} (${reviewer.status}${reviewer.error ? `: ${reviewer.error.slice(0, 120)}` : ""})`);
    }
  }
  const retryTimes = partsResult.flatMap(({ meta }) => meta.retryAfter === undefined ? [] :
    [`Required reviewer ${meta.model}, batch ${meta.batch}: ${retryTime(meta.retryAfter, now().getTime())}.`]);
  const mutableInputs = inputsUsedByChecks(boundInputs ?? [], checks, root, deps.cwd);
  const advisoryFindings = record.findings.filter((finding) => !blocks(finding)).map(({ id }) => id);
  const preExistingFindings = findings.filter((finding) => finding.outsideChange === "pre-existing").map(({ id }) => id);
  const slot = passable ? nextReview([...records, record], [...chain, record]) : undefined;
  // Use the owner's current verdict for both the next action and the list of held findings.
  const confirmed = new Set(chain.flatMap((row) => (row.verdicts ?? []).filter((verdict) => ownerConfirmed(row, verdict)).map(({ id }) => id)));
  for (const verdict of verdicts) if (verdict.verdict === "confirmed" && ownerConfirmed(record, verdict)) {
    confirmed.add(verdict.id);
    standing.delete(verdict.id);
  }
  const withdrawnNow = new Set(!passable || probeRound ? [] : verdicts.filter(({ id, verdict }) => verdict === "withdrawn" && !verdicts.some((other) => other.id === id && other.verdict !== "withdrawn")).map(({ id }) => id));
  const chainBlocking = chainFindings.filter(blockerOf(allPaths, root, confirmed));
  const remaining = chainBlocking.filter(({ id }) => !standing.has(id) && !withdrawnNow.has(id));
  const roundCap = round > 1 ? { heldFindings: [
    ...remaining.filter(({ id }) => findingRound(id) > 1).map(({ id }) => id),
    ...blocking.map(({ id }) => id),
  ] } : undefined;
  const blockingLeft = blocking.length > 0 || remaining.length > 0;
  // A failed attempt that may not be retried (same failure, second retry, spent budget) ends in HOLD instead of RETRY.
  const stop = passable ? undefined : retryHold([...records, record], record);
  // 2026-12-06 user decision: an unresolved (insufficient evidence) fixes-only verdict does not block; a confirmed one does,
  // and so does an earlier owner confirmation, which only a withdrawal or a later review closes.
  const rerunNeeded = verifyFixes && blocking.length === 0 && remaining.length > 0 && remaining.every(({ id }) => {
    const given = verdicts.filter((verdict) => verdict.id === id);
    return !confirmed.has(id) && submittedFixes.some((fix) => fix.id === id && fix.status === "fixed")
      && given.length > 0 && given.every(({ verdict }) => verdict !== "confirmed");
  });
  const action: CrossReviewAction = !passable ? (stop ? "HOLD" : "RETRY") : blockingLeft && !rerunNeeded ? "FIX" : "RESOLVE";
  // A cap stops another review, not an ordinary resolve. Don't suggest taking over a verified fix.
  const deltaBlocked = slot?.capped && action === "RESOLVE"
    ? `This work unit used all ${MAX_WORK_UNIT_REVIEWS} code reviews. The cap is not a pass.` : slot?.reason;
  const duplicates = record.findings.filter((finding) => finding.duplicateOf).map(({ id, duplicateOf }) => `${id}=${duplicateOf}`);
  return {
    action,
    reviewId, round, reviewers: reviewers.map((reviewer, index) => {
      const engines = [...new Set(settled[index]!.results.flatMap(({ meta }) => meta.status === "ok" ? [meta.model] : []))];
      return {
        family: reviewer.family, model: reviewer.model, status: reviewer.status, elapsedSec: Math.round(reviewer.elapsedMs / 1000),
        ...(engines.length > 1 ? { engines } : {}),
        ...(reviewer.raw !== undefined ? { raw: reviewer.raw.slice(0, RESULT_EXCERPT_CHARS), rawChars: rawChars[reviewer.family], rawFile: reviewer.rawFile } : {}),
        ...(reviewer.error ? { error: reviewer.error } : {}),
      };
    }),
    parts: partsResult.map(({ meta }) => meta), ...(retry ? { retryOf: requestedId } : {}),
    ...(earlierAdvisoryFindings.length > 0 ? { earlierAdvisoryFindings } : {}),
    triggers: record.triggers, highRisk: record.highRisk, findings: record.findings, skipped, redacted,
    ...(record.carriedFrom ? { carriedFrom: record.carriedFrom } : {}),
    references: references.map(({ path, bytes, blob, redacted: matches }) => ({ path, bytes, blob, ...(matches ? { redacted: matches } : {}) })),
    ...(inputEntries.length > 0 || skippedInputs.length > 0 ? { inputs: inputEntries.map(({ path, bytes, blob, redacted: matches }) => ({ path, bytes, blob, ...(matches ? { redacted: matches } : {}) })), skippedInputs } : {}),
    skippedReferences, passable, snapshotDir, ...(resolvedBase ? { base: resolvedBase } : {}), ...(probeRound ? { probeResults: probeMeta, verdicts } : {}), ...(hidingLeads.length > 0 ? { hidingLeads } : {}),
    ...(sentDocs.length > 0 ? { docsMovedToReferences: sentDocs.map((target) => target.path) } : {}),
    ...(verdicts.length && !probeRound ? { verdicts } : {}),
    ...(alreadyVerified.length ? { alreadyVerified } : {}),
    ...(carriedOver.length > 0 ? { carriedOver } : {}), ...(prompts.length > 1 ? { batches: prompts.length } : {}), ...(roundCap ? { roundCap } : {}),
    ...(precheck ? { precheck } : {}), ...(acceptedLimits.length ? { acceptedLimits } : {}), ...(limitsShown.changed ? { acceptedLimitsChanged: true as const } : {}),
    ...(extension ? { capExtension: input.capExtension } : {}),
    ...(checks.length > 0 ? { checks } : {}), ...(acceptanceRuns.length > 0 ? { acceptanceRuns } : {}),
    ...(advisoryFindings.length ? { advisoryFindings } : {}),
    ...(preExistingFindings.length ? { preExistingFindings } : {}),
    nextStep: [`ACTION ${action}:`,
      ...(action === "RESOLVE" && checks.length && !acceptanceRuns.length && !rerunNeeded
        ? [`Before resolve, run one declared Bash check exactly as given and wait for exit 0. For example:\n    ${checks[0]}\n`] : []),
      withInputWarning(stop ?? describeNext({
      canProbe: canProbe && !slot?.hold, deltaBlocked, maker: input.maker === true,
      limitFailures,
      passable, findings: blocking.length, runFindings: findings.filter((finding) => needsRun(finding) && potentialBlockerOf(allPaths, root)(finding)).map((finding) => finding.id), recipeFindings: round === 1 ? blocking.filter((finding) => finding.probe).length : 0, probeRound, verdicts,
      uncoveredFailures,
      heldFindings: rerunNeeded ? [] : roundCap?.heldFindings ?? [],
      chainFindings: chainBlocking.length,
    }), skippedInputs), ...(slot?.next === "verify" && blockingLeft
      ? ["For one final fixes-only verification, pass verifyFixes:true, previousReviewId and proposed resolutions after the declared check passes."] : []), ...(!stop ? retryTimes : []),
    ...(passable && rerunNeeded ? ["The fixes-only reviewer confirmed no defect; unresolved verdicts mean insufficient evidence and do not block. Run a declared check again in bash now (exit 0, after this round), then resolve with the same resolutions; resolve still requires each fix's changed code file."] : []),
    ...(verifyFixes && passable ? ["Resolve each submitted finding with its submitted status and evidence text copied unchanged: the reviewer judged that text, and resolve refuses an edited one."] : []),
    ...(previous && !probeRound && verdicts.length ? [`Earlier-finding verdicts: ${(["withdrawn", "confirmed", "unresolved"] as const).map((kind) => `${kind} ${verdicts.filter(({ verdict }) => verdict === kind).map(({ id }) => id).join(", ") || "none"}`).join("; ")}. A withdrawal stands while that finding's files, the code related to them, the bound inputs and the criteria stay unchanged; a confirmed finding needs a fix the reviewer then sees.`] : []),
    ...(alreadyVerified.length ? [`NOTE: ${alreadyVerified.join(", ")} already carry the owning reviewer's withdrawal on the current content and were not sent again; resolve them with the same dispositions.`] : []),
    ...(precheck?.failed ? [`NOTE: the structural pre-check (round 0) ${precheck.ids.join(", ")} of this work unit failed, so no structural opinion was given before this review.`] : []),
    ...(precheck?.omitted?.length ? [`NOTE: partial structural input: ${precheck.omitted.join("; ")}.`] : []),
    ...(duplicates.length ? [`NOTE: possible duplicate finding(s) ${duplicates.join(", ")} (id=earlier finding). A shared fix may address both; submit evidence for each id.`] : []),
    ...(preExistingFindings.length ? [`NOTE: ${preExistingFindings.join(", ")} report pre-existing defect(s) in code this change does not touch. They do not block; report them to the user as separate work.`] : []),
    ...(findings.some(({ notBlocking }) => notBlocking) ? [`NOTE: ${findings.filter(({ notBlocking }) => notBlocking).map(({ id, notBlocking }) => `${id} (${notBlocking})`).join(", ")} do not meet the blocking criteria (missing requirement, contract regression or safety failure, with its failure condition, impact and evidence in the reviewed files). They are advisory: no fix, probe or extra round is required.`] : []),
    ...(findings.some(({ mustSettle }) => mustSettle) ? [`NOTE: ${findings.filter(({ mustSettle }) => mustSettle).map(({ id }) => id).join(", ")} report a concrete safety failure that only a run can settle: each blocks until its probe result settles it in a probe round or the code is fixed. If you cannot run its recipe, publication stays on hold for that case only.`] : []),
    ...(!passable && !stop ? [`This attempt adds no code round but its calls count against the work-unit budget; it cannot pass. Retry once when ready: call cross_review with action:"review", previousReviewId:"${reviewId}"${probeRound ? " and the same probeResults" : ""}. Answers of successful batches are reused only if the whole review plan still matches.`] : []),
    ...(mutableInputs.length > 0 ? [`WARNING: bound inputs (${mutableInputs.join(", ")}) normally cannot be edited after review. Put tests and other files you may change for a declared check in files instead.`] : []), ...(earlierAdvisoryFindings.length > 0 ? [`NOTE: earlier rounds of this chain also carry late advisory finding(s) ${earlierAdvisoryFindings.map((item) => item.id).join(", ")} recorded before the advisory reviewer was removed (see earlierAdvisoryFindings); resolve must close them like any other finding.`] : []), ...(sentDocs.length > 0 ? [`NOTE: doc file(s) ${sentDocs.map((target) => target.path).join(", ")} are not gate targets (docs and records are never covered by a pass), so they were taken out of files and sent as reference context only (docsMovedToReferences). Reviewers report no findings on them.`] : []), ...(policyExcluded.length > 0 ? [`WARNING: ${policyGuidance(policyExcluded)}`] : []), ...(policyReferences.length > 0 ? [`NOTE: reference(s) excluded by policy and never sent: ${policyReferences.join(", ")}.`] : [])].join(" "),
  };
}
