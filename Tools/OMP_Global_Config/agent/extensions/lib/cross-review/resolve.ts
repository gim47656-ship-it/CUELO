// resolve 동작: 지적의 종결과 검사 증거를 확인해 통과를 기록한다.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AnyLedgerRecord, CrossReviewFile, CrossReviewFinding, CrossReviewLedgerRecord, CrossReviewRecord, CrossReviewResolution, CrossReviewVerdict,
} from "../routing-ledger";
import { CrossReviewRefusal, DELETED_BLOB, type Exec, type SessionRun, digest, pathKey } from "./common";
import { isCodeFile, isTestFile } from "./classify";
import { changedInputs, currentBlobs, currentInputBlobs } from "./git-inputs";
import {
  ACCEPTANCE_FILE, type AcceptanceRun, type AcceptedOutcome, type CheckOutcome, type CheckedRecord, type CheckedResolveRecord,
  type ReviewFinding, type RunDeclaredCheck, type ScopedOutcome, type UnreviewedAcknowledgement, acceptanceBinding, acceptedChecks, blockerOf,
  chainPaths, checkOutcomes, failedCheckNote, fileBinding, findReview, findingLane, findingPath, leadingCd, matchesDeclaredOrigin,
  matchingFailureCutoff, ownerConfirmed, probeBinding, probeWithdrawals, recordedFailuresInRoot, reviewedBlobs, reviewerClosures,
  roundBinding, staleProbeRounds, survivingChecks, uncountedCheck,
} from "./records";
import type { CrossReviewAction } from "./reviewer";
import { MAIN_ACCEPTANCE_EVIDENCE, attemptOf, chainFindingsOf, chainOf, lateAdvisories, mainAcceptanceBlock, nextReview, retryHold } from "./budget";
import { evidenceCodeFiles, inputsUsedByChecks, submissionMatches } from "./review-inputs";
import { FS_TIME_GRANULARITY_MS, type ResolvePass, latestChange, reviewRoots } from "./gate";

export interface ResolveInput {
  reviewId: string;
  resolutions: { id: string; status: string; evidence: string }[];
  /** 마지막 라운드 뒤에 바뀐 코드나 묶인 테스트 입력마다 현재 내용에 실행한 검사를 적는다. 더 돌릴 non-probe 라운드가 없을 때 받는다. */
  unreviewedAcknowledgements?: { path: string; evidence: string }[];
  /** 검토 라운드가 선언한 check만 통과 근거가 된다. 여기에는 그중 하나만 줄 수 있고 새 check는 거절한다(reviewer가 그 check를 판단한 적이 없다). */
  checks?: string[];
  /** resolve를 부른 세션 branch에 하네스가 남긴 실행(실행할 때 잡은 디렉터리 포함). 저자가 타이핑한 결과가 아니다. */
  sessionRuns?: readonly SessionRun[];
  /**
   * 2026-12-09 user decision: once the work unit's code reviews are spent, Main (only Main) closes the chain itself. Every open
   * blocking finding then needs a resolution with evidence of MAIN_ACCEPTANCE_EVIDENCE characters; a confirmed finding may be
   * closed this way. Changed files and the declared check are required exactly as in any resolve. No model is called.
   */
  mainAcceptance?: boolean;
}
export interface ResolveDeps {
  exec: Exec;
  gitFor?: (root: string) => Promise<string>;
  readAll(): CrossReviewLedgerRecord[];
  append(record: AnyLedgerRecord): boolean;
  runCheck?: RunDeclaredCheck;
  now?: () => Date;
}
export interface ResolveResult {
  action: CrossReviewAction;
  reviewId: string;
  pass: boolean;
  open: string[];
  rejected: { id: string; reason: string }[];
  unusable?: string;
  files: CrossReviewFile[];
  /** 선택. 이 pass 기록에 묶인 의존 입력(체인 마지막 라운드가 본 blob). */
  inputs?: CrossReviewFile[];
  /** 안내: resolve 시점 내용이 reviewer가 그 파일에서 마지막으로 본 내용(체인에서 그 경로를 가장 늦게 기록한 blob, 검토한 삭제 포함)과 다른 파일. 있으면 그 수정은 reviewer가 보지 못했다. 코드 파일이면 unreviewedBlocking이 통과를 막는다. */
  unreviewedChanges?: { path: string; state: "changed" | "deleted" }[];
  unreviewedNote?: string;
  /** unreviewedChanges 중 통과를 막는 코드 파일(확인 응답이 받아들여지지 않은 것). 있으면 pass는 false다. */
  unreviewedBlocking?: string[];
  /** 입력에 unreviewedAcknowledgements가 있을 때만: 거절된 확인 응답과 이유. */
  rejectedAcknowledgements?: { path: string; reason: string }[];
  /** 받아들인 확인 응답(경로, 확인 시점 blob, 근거). resolve 기록에도 남는다. */
  acknowledgedUnreviewed?: UnreviewedAcknowledgement[];
  /** 체인의 probe 라운드 판단(정보). withdrawn이어도 finding은 여전히 resolve로 닫아야 하며 pass 규칙에는 쓰이지 않는다. */
  verdicts?: CrossReviewVerdict[];
  /** 코드 체인의 통과 근거가 된 정답 기준 실행. from은 그 실행을 기록한 라운드 reviewId 또는 resolve-session이다. */
  acceptanceRun?: AcceptanceRun & { from: string };
  /** 코드 체인에 현재 내용을 덮는 통과 실행이 없을 때만: 이유와 다음 한 걸음. 있으면 pass는 false다. */
  acceptanceMissing?: string;
  /** 통과를 막지 않아 판정이 필요 없는 지적 중 아직 판정이 없는 것. */
  advisoryOpen?: string[];
  /** Only with action HOLD: why no further review of this work unit can run. */
  hold?: string;
  /** Only after a Main acceptance: the findings Main closed without a reviewer verdict, to report to the user. */
  mainAcceptance?: { closed: { id: string; status: CrossReviewResolution["status"] }[]; note: string };
}

const STATUSES = new Set<CrossReviewResolution["status"]>(["fixed", "refuted", "limit", "preexisting", "platform"]);
/** head 라운드가 reviewer에게 보일 수 없어 건너뛴 파일의 skipped 이유(바이너리·개인키 블록·정책상 제외 경로). 이런 경로는 다음 라운드도 보지 못한다. 옛 기록의 이유 문구도 받는다. */
const UNSHOWABLE_SKIP = /^(?:binary file|private key block excluded|secret-looking path excluded|cannot be reviewed by policy)/;

/**
 * 차단 지적의 판정은 여러 번에 나눠 보낼 수 있고 같은 id는 나중 것이 이긴다. 실패한 resolve는 같은 경로와 blob을 기록한
 * 이 체인의 이전 통과를 거둔다. 통과는 resolve 시점의 git blob과 확인한 입력에 묶인다.
 */
export async function runResolve(input: ResolveInput, deps: ResolveDeps): Promise<ResolveResult> {
  const records = deps.readAll();
  const incomplete = findReview(records, input.reviewId);
  if (incomplete && attemptOf(incomplete)) {
    // Follow its retries: the latest attempt is the one to retry or resolve.
    let latest = incomplete as CheckedRecord;
    for (let next = latest; next; next = records.find((row) => row.type === "cross-review" && (row as CheckedRecord).retryOf === latest.reviewId) as CheckedRecord) latest = next;
    const stop = latest.passable ? undefined : retryHold(records, latest);
    return {
      action: latest.passable ? "RESOLVE" : stop ? "HOLD" : "RETRY", reviewId: input.reviewId, pass: false, open: [], rejected: [], files: [],
      unusable: latest.passable ? `This incomplete attempt was retried successfully; resolve the chain of ${latest.reviewId} instead.`
        : stop ?? `This incomplete review attempt can never pass. Retry with previousReviewId "${latest.reviewId}" and resolve the completed review instead.`,
      ...(stop ? { hold: stop } : {}),
    };
  }
  const chain = chainOf(records, input.reviewId);
  if (!chain) throw new Error(`reviewId ${input.reviewId} is unknown or its chain is broken.`);
  const head = chain.at(-1)!;
  const successor = records.find((record): record is CrossReviewRecord => record.type === "cross-review" && record.previousReviewId === head.reviewId);
  if (successor) throw new Error(`${head.reviewId} was followed by round ${successor.round} (${successor.reviewId}); resolve that review instead.`);
  // 2026-10-29 전 원장의 늦게 붙은 자문 finding(chainFindingsOf)은 다른 finding처럼 닫아야 하고, 끝내 답하지 않은 옛 pending 자문은 막지 않는다.

  const findings = chainFindingsOf(records, chain);
  const known = new Map(findings.map((finding) => [finding.id, finding]));
  const reviewedPaths = chainPaths(chain);
  const confirmed = new Set<string>();
  const blocks = blockerOf(reviewedPaths, head.root, confirmed);
  const lastSeen = reviewedBlobs(chain);
  const paths = [...lastSeen.keys()];
  const root = head.root;
  const git = (await deps.gitFor?.(root)) ?? "git";
  // The entry type comes from the same read that produced each blob: a link and a regular file holding the same bytes share a blob id.
  const kinds = new Map<string, "file" | "link">();
  const blobs = await currentBlobs(deps.exec, git, root, paths, kinds);
  const files: CrossReviewFile[] = paths.map((path) => ({ path, blob: blobs.get(path)!, ...(kinds.get(path) === "link" ? { symlink: true } : {}) }));
  const lastKinds = new Map(chain.flatMap(({ files }) => files.map(({ path, symlink }) => [path, symlink] as const)));
  // 코드 체인은 검토 라운드가 선언한 check가 현재 내용에 exit 0으로 돈 실행이 있어야 통과한다: 검토 라운드가 기록한 실행(그 뒤 내용이 그대로일 때)이나 이 세션의 실행.
  // resolve는 check를 더하지 못한다: reviewer가 판단하지 않은 더 약한 명령으로 바꿔 통과시키는 것을 막는다.
  const checks = acceptedChecks(undefined, chain.filter((item) => !item.probeResults?.length).flatMap((item) => (item as CheckedRecord).checks ?? []));
  const checkCwds = (head as CheckedRecord).checkCwds;
  if ((input.checks ?? []).some((check) => !checks.includes(check.replace(/^[ \t]+|[ \t]+$/g, "")))) {
    throw new CrossReviewRefusal(`resolve cannot add acceptance checks: only checks declared on a review round of this chain count, because the reviewer judged them. ${checks.length > 0 ? `Reviewed checks: ${checks.map((check) => `\`${check}\``).join(", ")}. Run one of them after the last edit and resolve without new checks.` : "No review round of this chain declared a check: declare it on a new review."}`);
  }
  const boundInputs = head.inputs ?? [];
  const inputPaths = boundInputs.map(({ path }) => path);
  const currentInputs = inputPaths.length ? await currentInputBlobs(deps.exec, git, root, inputPaths) : new Map<string, string>();
  const testInputChanges = new Map<string, string>();
  for (const { path, blob } of boundInputs) {
    const current = currentInputs.get(path);
    if (current !== blob && current && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(current) && isTestFile(path)) testInputChanges.set(path, current);
  }

  const unreviewedChanges = files.filter(({ path, blob, symlink }) => lastSeen.get(path) !== blob || (blob !== DELETED_BLOB && lastKinds.get(path) !== symlink))
    .map(({ path, blob }) => ({ path, state: blob === DELETED_BLOB ? "deleted" as const : "changed" as const }));
  const unusable = chain.every(({ passable }) => passable) ? undefined : "A required reviewer answer in this chain was unusable. Hold publication; the chain cannot pass.";
  // The shared decision: a delta is offered only when this chain and its work unit can still run one.
  const slot = nextReview(records, chain);
  if (input.mainAcceptance) {
    const block = mainAcceptanceBlock(chain, slot);
    if (block) throw new CrossReviewRefusal(`Main acceptance refused, nothing recorded: ${block}`);
    const short = input.resolutions.filter((item) => (typeof item.evidence === "string" ? item.evidence.trim().length : 0) < MAIN_ACCEPTANCE_EVIDENCE).map(({ id }) => id);
    if (short.length) throw new CrossReviewRefusal(`Main acceptance refused, nothing recorded: the evidence of ${short.join(", ")} is shorter than ${MAIN_ACCEPTANCE_EVIDENCE} characters. Say what you checked and why the finding is settled.`);
  }
  const roundLeft = !unusable && slot.next === "delta";
  const reviewNeeded = new Set<string>();
  const checkNeeded = new Set<string>();
  const codeHead = chain.findLast((record) => record.files.length > 0) ?? head;
  const unshowable = new Set(codeHead.skipped.filter((item) => UNSHOWABLE_SKIP.test(item.reason)).map((item) => item.path));
  const codeUnreviewed = unreviewedChanges.filter(({ path }) => isCodeFile(path)).map(({ path }) => path);
  const candidates = new Map([...testInputChanges, ...codeUnreviewed.map(path => [path, blobs.get(path)!] as const)]);
  // Main acceptance: a reviewed test file changed after the last round can be acknowledged too; the check after the last edit still applies.
  if (input.mainAcceptance) for (const { path } of unreviewedChanges) if (isTestFile(path) && !candidates.has(path)) candidates.set(path, blobs.get(path)!);
  const acknowledgements = new Map<string, UnreviewedAcknowledgement>();
  const chainIds = new Set(chain.map(record => record.reviewId));
  const canAcknowledge = (path: string) => !slot.failedAttempt && (blobs.get(path) === DELETED_BLOB || (kinds.get(path) === "link") === !!lastKinds.get(path)) &&
    (!roundLeft || unshowable.has(path));
  for (const row of records) {
    if (row.type !== "cross-review-resolve" || !chainIds.has(row.reviewId)) continue;
    for (const ack of (row as ResolvePass).unreviewedAcknowledgements ?? []) {
      if (ack.evidence && canAcknowledge(ack.path) && candidates.get(ack.path) === ack.blob) acknowledgements.set(ack.path, ack);
    }
  }
  const rejectedAcknowledgements: { path: string; reason: string }[] = [];
  for (const item of input.unreviewedAcknowledgements ?? []) {
    const path = item.path?.trim() ?? "";
    const evidence = item.evidence?.trim() ?? "";
    const blob = candidates.get(path);
    if (!blob) rejectedAcknowledgements.push({ path, reason: "not a changed code file the reviewer never saw or a changed regular bound test input" });
    else if (!evidence) rejectedAcknowledgements.push({ path, reason: "evidence is required and must not be empty" });
    else if (slot.failedAttempt) rejectedAcknowledgements.push({ path, reason: `The failed review ${slot.failedAttempt} cannot be replaced with an acknowledgement.` });
    else if (!canAcknowledge(path)) rejectedAcknowledgements.push({ path, reason: `round(s) are left in this chain: run cross_review review with previousReviewId=${head.reviewId} so the reviewer sees this change; an acknowledgement is allowed only when no further non-probe round can be run` });
    else acknowledgements.set(path, { path, blob, evidence });
  }
  const candidateInputs = boundInputs.map(input =>
    testInputChanges.has(input.path) && acknowledgements.has(input.path) ? { path: input.path, blob: acknowledgements.get(input.path)!.blob } : input);
  const reboundInputs = candidateInputs.filter((input, index) => input !== boundInputs[index]);
  const testInputPaths = inputPaths.filter(isTestFile);
  const newestInputEdit = testInputPaths.length ? latestChange(root, testInputPaths) : -Infinity;
  const inputBinding = fileBinding(candidateInputs);
  const staleInputs = changedInputs(candidateInputs, currentInputs).length > 0;
  const binding = acceptanceBinding({ files, inputs: candidateInputs });
  const checkBinding = digest(binding);
  let own: CheckOutcome[] = [];
  const outcomes: ScopedOutcome[] = [];
  const legacy: AcceptedOutcome[] = [];
  if (checks.length && !staleInputs) {
    // A single Bash receipt can appear in the review, previous resolves and this session. Keep its first source.
    const receipts = new Set<string>();
    const addOutcome = (run: CheckOutcome, from: string) => {
      const key = JSON.stringify(run);
      if (receipts.has(key)) return;
      receipts.add(key);
      outcomes.push({ ...run, from });
    };
    const binding = fileBinding(files);
    const seen = new Map<string, string>();
    for (const item of chain as CheckedRecord[]) {
      for (const file of item.files) seen.set(file.path, file.blob);
      if (pathKey(item.root) !== pathKey(root) || fileBinding(item.inputs ?? []) !== inputBinding
        || !files.every(file => seen.get(file.path) === file.blob)) continue;
      const runs = item.checkOutcomes ?? [];
      // Cumulative review coverage does not establish all of those blobs were present during a failed round.
      const sameFailureBinding = runs.some(run => !run.passed) && fileBinding(item.files) === binding;
      for (const run of runs) {
        if ((run.passed || sameFailureBinding) && checks.includes(run.command) && matchesDeclaredOrigin(run.command, run.dirs, root)) addOutcome(run, item.reviewId);
      }
      for (const run of item.acceptanceRuns ?? []) if (checks.includes(run.command) && !leadingCd(run.command, root)) legacy.push({ ...run, from: item.reviewId });
    }
    for (const item of records) {
      if (item.type !== "cross-review-resolve" || !chainIds.has(item.reviewId) || fileBinding(item.files) !== binding) continue;
      const row = item as CheckedResolveRecord;
      if (fileBinding(row.checkInputs ?? row.inputs ?? []) !== inputBinding) continue;
      if (!row.checkOutcomes && !row.acceptedOutcomes && !row.acceptedLegacy && row.pass === true && row.acceptanceRun
          && checks.includes(row.acceptanceRun.command) && !leadingCd(row.acceptanceRun.command, root)) legacy.push(row.acceptanceRun);
      for (const run of row.checkOutcomes ?? []) if (checks.includes(run.command) && matchesDeclaredOrigin(run.command, run.dirs, root)) addOutcome(run, "resolve-session");
    }
    const after = latestChange(root, [...paths, ...inputPaths]);
    own = checkOutcomes(input.sessionRuns ?? [], checks, after, root, matchingFailureCutoff(after, outcomes, legacy), checkCwds, checkBinding);
    for (const run of own) addOutcome(run, "resolve-session");
  }
  const localSurviving = survivingChecks(root, outcomes, legacy);
  const recorded = localSurviving.outcomes.length || localSurviving.legacy.length
    ? recordedFailuresInRoot(records, reviewRoots(records), pathKey(root), binding).get(binding)
    : undefined;
  const surviving = recorded ? survivingChecks(root, localSurviving.outcomes, localSurviving.legacy, recorded) : localSurviving;
  const freshOutcomes = surviving.outcomes.filter(run => Date.parse(run.startedAt) > newestInputEdit);
  const freshLegacy = surviving.legacy.filter(run => Date.parse(run.startedAt) > newestInputEdit);
  const acceptanceRun = [...freshLegacy, ...freshOutcomes].reduce<AcceptedOutcome | undefined>(
    (best, { command, startedAt, from }) => !best || Date.parse(startedAt) > Date.parse(best.startedAt) ? { command, startedAt, from } : best, undefined);
  const first = chain[0] as CheckedRecord;
  const ownerConfirmations = new Map<string, number>();
  for (const [index, row] of chain.entries()) {
    for (const verdict of row.verdicts ?? []) {
      if (!ownerConfirmed(row, verdict)) continue;
      ownerConfirmations.set(verdict.id, index);
      if (known.get(verdict.id)?.proof === "needs-run") confirmed.add(verdict.id);
    }
  }
  // Carry remaps IDs by predecessor finding order, including on older ledger rows
  // and full-review fallbacks. Read the original evidence instead of losing it at R0.
  const carriedHistory = new Map<string, { row: CheckedRecord; id: string }[]>();
  const visited = new Set(chainIds);
  let origin = first;
  const carriedIds = new Map(Object.keys(first.carriedBindings ?? {}).map((id) => [id, id]));
  while (carriedIds.size && Object.keys(origin.carriedBindings ?? {}).length) {
    const predecessor = origin.carriedFrom ?? (origin.supersedes?.length === 1 ? origin.supersedes[0]?.reviewId : undefined);
    if (!predecessor || visited.has(predecessor)) break;
    const prior = chainOf(records, predecessor) as CheckedRecord[] | undefined;
    if (!prior?.length || prior.some((row) => row.root !== root || row.sessionId !== head.sessionId || visited.has(row.reviewId))) break;
    for (const row of prior) visited.add(row.reviewId);
    const priorFindings = chainFindingsOf(records, prior);
    for (const [id, remappedId] of carriedIds) {
      const original = origin.carriedBindings?.[remappedId] && priorFindings[Number(remappedId.split("-")[2]) - 1];
      if (!original) { carriedIds.delete(id); continue; }
      carriedIds.set(id, original.id);
      carriedHistory.set(id, [...prior.map((row) => ({ row, id: original.id })), ...(carriedHistory.get(id) ?? [])]);
      if (known.get(id)?.proof === "needs-run" && prior.some((row) => row.verdicts?.some((verdict) =>
        verdict.id === original.id && ownerConfirmed(row, verdict)))) confirmed.add(id);
    }
    origin = prior[0]!;
  }
  const withdrawn = probeWithdrawals(chain, known, reviewedPaths, root, blobs, files.map((file) => file.path), await staleProbeRounds(deps.exec, git, root, chain));
  // 2026-12-04 「기준 버전과 나란히 비교한 증거가 있으면 기록을 남기고 닫는다」: a pre-existing or non-Linux-only finding closes only on the
  // owning reviewer's matching probe verdict, bound like a withdrawal to the finding's file and the probe's inputs as they are now.
  const scopes = new Map<string, { status: "preexisting" | "platform"; baseline?: string; platform?: string }>();
  for (const [index, probe] of chain.entries()) {
    if (!probe.probeResults?.length || !probe.passable || probe.files.length || staleInputs) continue;
    const attested = probe.verdicts?.filter((verdict) => verdict.verdict === "preexisting" || verdict.verdict === "platform") ?? [];
    if (!attested.length) continue;
    if (probe.inputs?.length && changedInputs(probe.inputs, await currentInputBlobs(deps.exec, git, root, probe.inputs.map((input) => input.path))).length) continue;
    const seen = new Map<string, CrossReviewFile>();
    for (let i = 0; i < index; i++) for (const file of chain[i]!.files) seen.set(file.path, file);
    // The owner judged the whole diff. Equal blob bytes do not establish the same entry kind.
    if (files.some(({ path, blob }) => {
      const reviewed = seen.get(path);
      return !reviewed || reviewed.blob !== blob ||
        (blob !== DELETED_BLOB && kinds.get(path) !== (reviewed.symlink ? "link" : "file"));
    })) continue;
    for (const verdict of attested) {
      const meta = probe.probeResults.find((result) => result.findingId === verdict.id);
      const scope = verdict.verdict === "preexisting" ? meta?.baseline?.revision : meta?.platform;
      if (!scope || (ownerConfirmations.get(verdict.id) ?? -1) > index) continue;
      if (!probe.reviewers.some((r) => r.status === "ok" && r.family === findingLane(verdict.id) && r.model === verdict.reviewer)) continue;
      const bound = probeBinding(known.get(verdict.id)?.file, reviewedPaths, root, files.map((file) => file.path));
      // A symlink's blob can equal the reviewed regular file's; scope binds only to an entry that was a regular file when hashed.
      if (bound.some((path) => kinds.get(path) !== "file")) continue;
      scopes.set(verdict.id, verdict.verdict === "preexisting" ? { status: "preexisting", baseline: scope } : { status: "platform", platform: scope });
    }
  }
  const verification = chain.find((row) => (row as CheckedRecord).verifyFixes) as CheckedRecord | undefined;
  const verificationIndex = verification ? chain.indexOf(verification) : -1;
  // 2026-12-06: a code-round verdict binds per finding (its files, related code, inputs and criteria), not to every reviewed file.
  let headAcceptance: string | undefined;
  try { headAcceptance = readFileSync(join(codeHead.snapshotDir, ACCEPTANCE_FILE), "utf8"); } catch { /* No saved criteria: no code-round verdict carries. */ }
  const { stands: roundStands } = await roundBinding(deps.exec, git, chain, files, staleInputs ? undefined : candidateInputs, headAcceptance);
  const closures = reviewerClosures(chain, findings, roundStands);
  const evidenceFix = (index: number, evidence: string): boolean => {
    if (index < 0 || staleInputs) return false;
    const original = chain[index] as CheckedRecord;
    const oldChecks = new Set(chain.slice(0, index + 1).flatMap((row) => (row as CheckedRecord).checks ?? []));
    const editedInputs = candidateInputs.filter(({ path, blob }) => isTestFile(path) && evidence.includes(path)
      && original.inputs?.find((old) => old.path === path)?.blob !== blob);
    return freshOutcomes.some(({ command, startedAt }) => Date.parse(startedAt) > Date.parse(original.ts)
      && evidence.includes(command) && (!oldChecks.has(command) || inputsUsedByChecks(editedInputs, [command], root, join(root, checkCwds?.[command] ?? ""), false).length > 0));
  };
  const ownerWithdrawn = Symbol("current owner probe withdrawal");
  const ownerReviewProblem = (finding: CrossReviewFinding, status: string, evidence: string) => {
    const id = finding.id;
    const history = carriedHistory.get(id);
    if ((!history && !ownerConfirmations.has(id)) || !blocks(finding) || (status !== "fixed" && status !== "refuted")) return;
    const rounds = [...(history ?? []), ...chain.map((row) => ({ row: row as CheckedRecord, id }))];
    const confirmation = rounds.findLastIndex(({ row, id }) => row.verdicts?.some((verdict) =>
      verdict.id === id && ownerConfirmed(row, verdict)));
    if (confirmation < 0) return;
    // The owner's later withdrawal in a code round, still bound to the current content, is that review.
    const closedAt = closures.get(id);
    if (closedAt !== undefined && (closedAt !== verificationIndex || submissionMatches(verification!.verifyFixes!.submissions.find((item) => item.id === id), status, evidence))) return;
    const bound = probeBinding(finding.file, reviewedPaths, root, paths);
    const seen = new Map<string, string>();
    for (const { row } of rounds.slice(0, confirmation + 1))
      for (const file of row.files) seen.set(file.path, file.blob);
    let reviewed = false;
    for (const { row, id: reviewedId } of rounds.slice(confirmation + 1)) {
      const lane = findingLane(reviewedId);
      const owner = row.reviewers.find((r) => r.status === "ok" && r.family === lane);
      const judgment = row.verdicts?.find((v) => v.id === reviewedId && v.reviewer === owner?.model);
      // A code round can list unchanged snapshots, even when reopening as a full review.
      const shown = bound.every((path) => row.files.some((file) =>
        file.path === path && file.blob === blobs.get(path) && file.blob !== seen.get(path)));
      for (const file of row.files) seen.set(file.path, file.blob);
      if (!row.passable || !owner || staleInputs || fileBinding(row.inputs ?? []) !== inputBinding) continue;
      if (row.probeResults?.length) {
        if (judgment?.verdict === "withdrawn" && row.probeResults.some((result) => result.findingId === reviewedId)
          && bound.every((path) => seen.get(path) === blobs.get(path))) return ownerWithdrawn;
      } else if (row.verifyFixes) {
        if (judgment?.verdict === "withdrawn" && submissionMatches(row.verifyFixes.submissions.find((s) => s.id === reviewedId), status, evidence)
          && files.every(({ path, blob }) => seen.get(path) === blob)) reviewed = true;
      } else if (shown && (!judgment || judgment.verdict === "withdrawn")) reviewed = true;
    }
    if (reviewed) return;
    reviewNeeded.add(finding.id);
    return `The owning reviewer confirmed this finding. An acknowledgement cannot close it. ${slot.next === "delta"
      ? `Run a delta review with previousReviewId=${head.reviewId} on the fix.`
      : slot.next === "verify" ? `No delta round remains for previousReviewId=${head.reviewId}; review the fix with verifyFixes:true.`
        : slot.hold ?? `No delta round remains for previousReviewId=${head.reviewId}. Hold publication and report the unverified fix.`}`;
  };
  // 2026-12-06 user decision: an unresolved fixes-only verdict (insufficient evidence, e.g. the fix was not in the delta) closes
  // under the ordinary fixed rules once a declared check passes again after that round. A confirmed verdict still blocks.
  const rerunProblem = (id: string): string | undefined => {
    if (acceptanceRun && Date.parse(acceptanceRun.startedAt) > Date.parse(verification!.ts)) return;
    checkNeeded.add(id);
    return `The fixes-only reviewer left this resolution unresolved (insufficient evidence), not confirmed: run ${checks.length > 0 ? checks.map((check) => `\`${check}\``).join(" or ") : "a declared check"} again in bash after the fixes-only round ${verification!.reviewId} (exit 0), then resolve with the same resolution.`;
  };
  const dispositionProblem = (id: string, status: string, evidence: string) => {
    const finding = known.get(id);
    if (!finding) return;
    if (status === "preexisting" || status === "platform") {
      return scopes.get(id)?.status === status ? undefined
        : `${status} closes a finding only on the owning reviewer's ${status} verdict in this chain's probe round, given on a probe result with ${status === "preexisting" ? "baseline-revision" : "platform"} evidence and still bound to the current content and inputs. The author's text alone does not close it.`;
    }
    const ownerDecision = ownerReviewProblem(finding, status, evidence);
    if (typeof ownerDecision === "string") return ownerDecision;
    const roundIndex = chain.findIndex((round) => round.findings.some((f) => f.id === id));
    const confirmation = ownerConfirmations.get(id);
    const withdrawal = withdrawn.get(id) ?? -1;
    const hasWithdrawal = ownerDecision === ownerWithdrawn || withdrawal > (confirmation ?? -1);
    const submitted = verification?.verifyFixes?.submissions.find((item) => item.id === id);
    let verifiedClosure = false;
    let unverified = false;
    if (submitted && roundStands(verificationIndex, finding) && !(status === "refuted" && hasWithdrawal && withdrawal > verificationIndex && confirmation !== undefined)) {
      // 12-05: 4 of 11 refused fix resolves had rewritten the submitted text; the next call copied it back and got past this check.
      if (!submissionMatches(submitted, status, evidence))
        return `Resolve with the disposition and evidence submitted to the fixes-only reviewer in ${verification!.reviewId}, copied unchanged (the reviewer judged that text): status ${submitted.status}, evidence ${JSON.stringify(submitted.evidence)}.`;
      const judgments = verification!.verdicts?.filter((item) => item.id === id) ?? [];
      if (!judgments.length || judgments.some(({ verdict }) => verdict !== "withdrawn" && verdict !== "unresolved"))
        return "The fixes-only reviewer did not verify this resolution on the current code and inputs.";
      if (judgments.every(({ verdict }) => verdict === "withdrawn")) verifiedClosure = true;
      else unverified = true;
    }
    // A withdrawal of an earlier code round counts the same while it stands.
    else if (closures.has(id) && closures.get(id) !== verificationIndex) verifiedClosure = true;
    if (verifiedClosure && status === "fixed" && evidenceFix(roundIndex, evidence)) return;
    if (status === "fixed" && (finding as ReviewFinding).kind === "evidence") {
      if (!evidenceFix(roundIndex, evidence)) return "An evidence fix needs a cited new check or added or changed bound input and a declared passing run after the finding.";
      return unverified ? rerunProblem(id) : undefined;
    }
    if (status === "refuted" && finding.proof === "needs-run" && !hasWithdrawal &&
        chain.some((row) => row.probeResults?.some((probe) => probe.findingId === id) &&
          row.verdicts?.some((item) => item.id === id && item.verdict === "withdrawn"))) {
      return "The earlier independent probe withdrawal is not bound to the current content and inputs.";
    }
    if (!blocks(finding)) return;
    if (status === "refuted") return hasWithdrawal ? undefined : "a blocking refutation requires an independent probe withdrawal bound to the current content and inputs";
    if (status === "limit") return "the round limit does not resolve a blocking finding";
    const path = findingPath(finding.file, reviewedPaths, root);
    const carried = (chain[roundIndex] as CheckedRecord | undefined)?.carriedBindings?.[id];
    const original = carried ? carried.blob : path && roundIndex >= 0 ? reviewedBlobs(chain.slice(0, roundIndex + 1)).get(path) : undefined;
    const observedAt = Date.parse(carried?.observedAt ?? chain[roundIndex]?.ts ?? "");
    // File times come from the kernel's coarse clock (and 1-2 s units on some filesystems), so an edit made right after the
    // finding was recorded can carry an mtime/ctime slightly before it. The changed blob already proves the content moved.
    const movedSince = (at: string, before: string | undefined) => before !== blobs.get(at) && latestChange(root, [at]) + FS_TIME_GRANULARITY_MS >= observedAt;
    const ownMoved = !!path && path !== "unknown" && !!original && movedSince(path, original);
    // 2026-12-06: a fix the owning reviewer saw (fixes-only round without a confirmation, or a standing earlier-round
    // withdrawal) may live in another reviewed code file its evidence names, e.g. the runner a flagged caller uses.
    // A test file alone never stands in for a code fix.
    const atFinding = reviewedBlobs(chain.slice(0, roundIndex + 1));
    const seenFix = verifiedClosure || unverified;
    const moved = ownMoved ? path : seenFix
      ? evidenceCodeFiles(submitted?.evidence ?? evidence, reviewedPaths, checks).find((at) => at !== path && movedSince(at, atFinding.get(at))) : undefined;
    if (!moved)
      return `a blocking fix requires a changed blob on the identified finding path${path && path !== "unknown" && original === blobs.get(path) ? ` (${path} is unchanged since the finding)` : ""}${seenFix ? " or on a reviewed code file its evidence names" : ""}`;
    // 12-01: a chain was abandoned for a new one when only this step was missing.
    if (!acceptanceRun || !(Date.parse(acceptanceRun.startedAt) > observedAt)) {
      checkNeeded.add(id);
      return `${moved} changed, but no declared check passed on the current content after the finding: run ${checks.length > 0 ? checks.map((check) => `\`${check}\``).join(" or ") : "a declared check"} in bash (exit 0, after your last edit), then resolve this chain again`;
    }
    if (unverified && status === "fixed") return rerunProblem(id);
  };
  const state = new Map<string, CrossReviewResolution>();
  if (first.carriedResolutions?.length && fileBinding(first.files) === fileBinding(files) && fileBinding(first.inputs ?? []) === inputBinding && !staleInputs)
    for (const resolution of first.carriedResolutions) {
      // A scoped closure is attested in its own chain's probe round; a successor chain attests it again.
      if (resolution.status === "preexisting" || resolution.status === "platform") continue;
      const finding = known.get(resolution.id);
      if (finding && typeof ownerReviewProblem(finding, resolution.status, resolution.evidence) !== "string")
        state.set(resolution.id, resolution);
    }
  const currentFileBinding = fileBinding(files);
  for (const record of records) {
    if (record.type !== "cross-review-resolve" || !chainIds.has(record.reviewId)
        || fileBinding(record.files) !== currentFileBinding || fileBinding(record.inputs ?? []) !== inputBinding) continue;
    for (const resolution of record.resolutions) if (!dispositionProblem(resolution.id, resolution.status, resolution.evidence)) state.set(resolution.id, resolution);
  }
  const accepted: CrossReviewResolution[] = [];
  const rejected: { id: string; reason: string }[] = [];
  const mainClosed: CrossReviewResolution[] = [];
  for (const item of input.resolutions) {
    const id = item.id?.trim() ?? "";
    const problem = dispositionProblem(id, item.status, item.evidence ?? "");
    if (!known.has(id)) rejected.push({ id, reason: "no such finding in this review chain" });
    else if (!STATUSES.has(item.status as CrossReviewResolution["status"])) rejected.push({ id, reason: "status must be fixed, refuted, limit, preexisting or platform" });
    else if (!item.evidence?.trim()) rejected.push({ id, reason: "evidence is required and must not be empty" });
    else if (problem && !input.mainAcceptance) rejected.push({ id, reason: problem });
    else {
      const scope = item.status === "preexisting" || item.status === "platform" ? scopes.get(id) : undefined;
      const resolution: CrossReviewResolution = { id, status: item.status as CrossReviewResolution["status"], evidence: item.evidence.trim(),
        ...(scope?.baseline ? { baseline: scope.baseline } : {}), ...(scope?.platform ? { platform: scope.platform } : {}) };
      accepted.push(resolution);
      state.set(id, resolution);
      // Without a reviewer's verdict this closure is Main's own decision.
      if (problem) mainClosed.push(resolution);
    }
  }
  const unresolved = findings.filter((finding) => !state.has(finding.id));
  const open = unresolved.filter(blocks).map((finding) => finding.id);
  const advisoryOpen = unresolved.filter((finding) => !open.includes(finding.id)).map((finding) => finding.id);
  const blocking = codeUnreviewed.filter((path) => !acknowledgements.has(path));
  const acknowledged = [...acknowledgements.values()].filter(({ path }) => acceptanceRun || !testInputChanges.has(path));
  const requiresCheck = paths.some(isCodeFile) || reboundInputs.length > 0;
  let acceptanceMissing = staleInputs ? (slot.hold
    ? slot.failedAttempt ? "The failed review did not cover the changed input. Hold publication."
      : "A bound input changed and no review remains. Only a tested change to a regular test input can be acknowledged; otherwise hold publication."
    : "A bound input changed after the review, so no acceptance run covers the reviewed input and current content. Review the current inputs and run a declared check again, or acknowledge a changed regular test input if no further round can be run.")
    : !requiresCheck || acceptanceRun ? undefined : checks.length > 0
      // 2026-12-05~06: 10 of 22 failed resolves were this refusal, retried after running the check piped through `| tail`
      // (exit status becomes tail's, so it never counts) or in the same tool batch as the resolve (still running). Name both.
      ? `No passing run of a declared check covers the current content of the reviewed files: no pass is recorded. Run \`${checks[0]}\`${checks.length > 1 ? ` (or another declared check: ${checks.slice(1).map((check) => `\`${check}\``).join(", ")})` : ""} in this session after the last edit; it must exit 0. Only that exact command string counts: a run piped or filtered (\`| tail\`, \`2>&1 | grep\`) or prefixed differently is not recorded. Let it finish before calling resolve, not in the same tool batch. Then resolve again.`
      : slot.hold ? "No review round declared an acceptance check and no further review can run. Hold publication."
      : "This chain requires acceptance evidence but no review round declared an acceptance check, so it can never pass. Start a new review with checks:[\"<the command that proves the acceptance criteria: test, tolerance check or execution>\"], run that command after the last edit, then resolve.";
  // Only a passing check is missing, for the chain or for the submitted fixes, and none of its recorded runs failed: run it now
  // instead of asking for the same call twice. The second pass judges every resolution again on the run and the current content.
  if (deps.runCheck && (acceptanceMissing || open.length) && !staleInputs && !unusable && !blocking.length
    && open.every((id) => checkNeeded.has(id)) && rejected.every(({ id }) => checkNeeded.has(id)) && !recorded && outcomes.every(({ passed }) => passed)) {
    const again = uncountedCheck(checks, input.sessionRuns ?? [], root, checkCwds);
    const run = again && await deps.runCheck({ ...again, checkBinding });
    if (run?.exitCode === 0) return runResolve({ ...input, sessionRuns: [...(input.sessionRuns ?? []), run] }, { ...deps, runCheck: undefined });
    if (run) {
      const note = failedCheckNote(again, run);
      if (acceptanceMissing) acceptanceMissing += note;
      else for (const item of rejected) item.reason += note;
    }
  }
  const pass = !unusable && open.length === 0 && blocking.length === 0 && !acceptanceMissing;
  // Main acceptance binds what it records: a reviewed test file changed since the last round needs its acknowledgement like code.
  const unackedTests = input.mainAcceptance ? unreviewedChanges.filter(({ path }) => isTestFile(path) && !acknowledgements.has(path)).map(({ path }) => path) : [];
  if (input.mainAcceptance && (!pass || rejected.length || rejectedAcknowledgements.length || unackedTests.length)) {
    throw new CrossReviewRefusal(`Main acceptance refused, nothing recorded: ${[
      ...rejected.map(({ id, reason }) => `${id}: ${reason}.`),
      ...(open.length ? [`Open blocking finding(s) without a resolution: ${open.join(", ")}.`] : []),
      ...rejectedAcknowledgements.map(({ path, reason }) => `${path}: ${reason}.`),
      ...(blocking.length ? [`Changed code without an accepted unreviewedAcknowledgement: ${blocking.join(", ")}.`] : []),
      ...(unackedTests.length ? [`Changed test file(s) without an accepted unreviewedAcknowledgement: ${unackedTests.join(", ")}.`] : []),
      ...(acceptanceMissing ? [acceptanceMissing] : []),
      ...(unusable ? [unusable] : []),
    ].join(" ")}`);
  }
  // A changed input that is not a regular test input cannot be acknowledged; with no round left it needs a review.
  const staleReview = changedInputs(candidateInputs, currentInputs).some(({ path }) => !testInputChanges.has(path));
  const action: CrossReviewAction = pass ? "PASS" : unusable || (slot.failedAttempt && (blocking.length || staleInputs)) ? "HOLD"
    : blocking.length ? (roundLeft ? "DELTA" : staleReview ? "HOLD" : "RESOLVE")
    : open.some((id) => reviewNeeded.has(id)) ? (slot.next === "delta" ? "DELTA" : slot.next === "verify" ? "VERIFY" : "HOLD")
    : open.length ? (open.every((id) => checkNeeded.has(id)) ? "RESOLVE" : "FIX")
    // A changed input that is not a regular test input, with no delta allowed, can neither be acknowledged nor reviewed here.
    : staleInputs ? (roundLeft ? "DELTA" : staleReview ? "HOLD" : "RESOLVE")
    : checks.length ? "RESOLVE" : slot.hold ? "HOLD" : "FIX";
  const failedOutcomes = outcomes.flatMap(({ from: _from, ...run }) => run.passed ? [] : [run]);
  const invalidatedAcceptance = acceptanceMissing && failedOutcomes.length > 0
    && !localSurviving.outcomes.length && !localSurviving.legacy.length
    && (legacy.length > 0 || outcomes.some(run => run.passed));

  const record: CheckedResolveRecord & { unreviewedAcknowledgements?: UnreviewedAcknowledgement[]; checks?: string[] } = {
    type: "cross-review-resolve", ts: (deps.now?.() ?? new Date()).toISOString(), reviewId: input.reviewId,
    chain: chain.map((item) => item.reviewId), resolutions: accepted, open, pass, files,
    // 묶인 경로는 그대로 두고, 확인 응답을 받은 테스트 입력만 실제 검사한 blob을 기록한다.
    ...(boundInputs.length ? { inputs: acceptanceRun ? candidateInputs : boundInputs } : {}),
    ...(!acceptanceRun && !staleInputs && reboundInputs.length && (own.length || failedOutcomes.length) ? { checkInputs: candidateInputs } : {}),
    ...(acknowledged.length > 0 ? { unreviewedAcknowledgements: acknowledged } : {}),
    ...(checks.length > 0 ? { checks, checkCwds } : {}), ...(acceptanceRun ? { acceptanceRun } : {}),
    ...(own.length > 0 ? { checkOutcomes: own } : {}),
    ...(failedOutcomes.length > 0 ? { failedOutcomes } : {}),
    ...(invalidatedAcceptance ? { invalidatedAcceptance: true } : {}),
    ...(pass && requiresCheck && acceptanceRun && testInputPaths.length ? { testInputEditAfter: newestInputEdit } : {}),
    ...(pass && freshOutcomes.length ? { acceptedOutcomes: freshOutcomes.map(({ from: _from, ...run }) => run) } : {}),
    ...(pass && freshLegacy.length ? { acceptedLegacy: freshLegacy } : {}),
    ...(input.mainAcceptance ? { acceptedBy: "main" as const, mainClosed: mainClosed.map(({ id }) => id) } : {}),
  };
  const last = !pass && slot.hold && records.findLast(row => row.type === "cross-review-resolve" && row.reviewId === record.reviewId);
  const repeated = last && JSON.stringify({ ...record, ts: last.ts }) === JSON.stringify(last);
  if (!repeated && !deps.append(record)) throw new Error("The resolution could not be recorded in the routing ledger; nothing was saved. Retry.");
  const lateByReview = lateAdvisories(records);
  const verdicts = chain.flatMap((item) => [...(item.verdicts ?? []), ...(lateByReview.get(item.reviewId)?.verdicts ?? [])]);
  const unreviewedNote = blocking.length > 0 && slot.failedAttempt ? `The failed review ${slot.failedAttempt} did not cover the changed code. Hold publication.`
    : blocking.length > 0
    ? (roundLeft
      ? `${blocking.length} code file(s) changed after the last reviewed round (${codeHead.reviewId}) and the reviewer never saw them (${blocking.join(", ")}): no pass is recorded. Run cross_review review with previousReviewId=${head.reviewId} so the reviewer sees the change, then resolve the new round.`
      : `${blocking.length} code file(s) changed after the last reviewed round (${codeHead.reviewId}) and no further code review can be run (${blocking.join(", ")}): no pass is recorded. Resolve again with unreviewedAcknowledgements:[{path, evidence}] for each path, naming the check you ran on that exact content.`)
    : `${unreviewedChanges.length} file(s) changed after the last reviewed round (${codeHead.reviewId}); the resolve records their current content although the reviewer never saw it${acknowledged.length > 0 ? ` (acknowledged with evidence: ${acknowledged.map((item) => item.path).join(", ")})` : " (documents/tests/generated files only)"}.`;
  return {
    action: repeated ? "HOLD" : action, reviewId: input.reviewId, pass, open, rejected, ...(unusable ? { unusable } : {}), files, ...(record.inputs ? { inputs: record.inputs } : {}), ...(verdicts.length > 0 ? { verdicts } : {}),
    ...((repeated || action === "HOLD") && !unusable && slot.hold ? { hold: slot.hold } : {}),
    ...(unreviewedChanges.length > 0 ? { unreviewedChanges, unreviewedNote } : {}),
    ...(blocking.length > 0 ? { unreviewedBlocking: blocking } : {}),
    ...(rejectedAcknowledgements.length > 0 || (input.unreviewedAcknowledgements?.length ?? 0) > 0 ? { rejectedAcknowledgements } : {}),
    ...(acknowledged.length > 0 ? { acknowledgedUnreviewed: acknowledged } : {}),
    ...(acceptanceRun ? { acceptanceRun } : {}), ...(acceptanceMissing ? { acceptanceMissing } : {}), ...(advisoryOpen.length > 0 ? { advisoryOpen } : {}),
    ...(input.mainAcceptance ? { mainAcceptance: { closed: mainClosed.map(({ id, status }) => ({ id, status })),
      note: `Main accepted this chain after the work unit's review budget was spent. In your user report, list every finding closed this way with its status${mainClosed.length ? ` (${mainClosed.map(({ id, status }) => `${id} ${status}`).join(", ")})` : ""}.` } } : {}),
  };
}
