/**
 * 계열 교차검증. Anthropic·DeepSeek 모델이 쓴 코드는 OpenAI reviewer(Astra)가, OpenAI 모델이 쓴 코드는 Anthropic reviewer(Opus)가,
 * 그 밖의 저자는 Anthropic reviewer가 보고, 지적이 모두 닫혀야 git_finalize가 커밋한다
 * (발동 조건은 cross-review-procedure.md를 따른다).
 *
 * 이 파일은 공개 진입점이다. 순수 논리와 git 수집 helper는 `cross-review/`의 책임별 모듈에 있고, 폴더 밖에서 쓰는 이름만
 * 여기서 내보낸다. 모델 호출과 소스 및 규칙 연결은 ../cross-review.ts와 cross-review-procedure.md를 따른다.
 *
 * 한계: 이 게이트는 한 프로세스 규율이지 보안 경계가 아니다. 셸이 있는 agent는 raw git이나 원장 편집으로 우회할 수
 * 있고, 그것을 막는 것은 command-guard와 규칙의 몫이다. marker는 정규식이라 난독화·간접 호출은 못 잡는다.
 */
export {
  type ChangedFile, CrossReviewRefusal, DELETED_BLOB, type Exec, FULL_SHA, LANE_TAG, type Lane, MAX_INPUT_BYTES, MAX_PROBE_TEXT_CHARS,
  REVIEW_TIMEOUT_MS, type ReviewInput, ReviewerCallError, type RunCheckout, SLOT, type SessionRun, ledgerPath, recordCheckouts, snapshotRoot,
  spawnExec,
} from "./cross-review/common";
export {
  type HidingLead, commentOnlyEdit, detectHidingLeads, detectMarkers, isCodeFile, isGateTarget, isTestFile, markBlockComments,
  parseChangedLines, typeScriptFrom,
} from "./cross-review/classify";
export {
  MAX_REFERENCE_FILE_BYTES, type ReferenceRead, collectChanges, collectStatus, currentBlobs, currentInputBlobs, hardSecretPath, hashBytes,
  headBlobs, readReferenceFile, readRoundEntry, redactSecrets, resolveRepoTargets,
} from "./cross-review/git-inputs";
export { type DeclaredCheck, type RunDeclaredCheck, acceptedChecks, blocksPass, commandDirs, passingCheckRuns } from "./cross-review/records";
export {
  REVIEW_SYSTEM, type ReviewDeps, type ReviewProgress, type ReviewResult, type ReviewerCompletion, authorFamily, buildReviewPrompt,
  codeReviewLanes, needsRun, parseReviewerOutput,
} from "./cross-review/reviewer";
export {
  MAX_WORK_UNIT_CALLS, MAX_WORK_UNIT_REVIEW_SECONDS, type NextReview, chainOf, nextReview, openSessionChains, publicationHold, runPrecheck,
  workUnitReviews,
} from "./cross-review/budget";
export { markDuplicates, selectObservedRuns } from "./cross-review/review-inputs";
export {
  type GateOutcome, type RequiredFile, boundInputPaths, coveredBlobs, decideGate, passedBlobsInRoot, passedResolvesInRoot,
  retainReviewObligations, reviewRequirements, runGate,
} from "./cross-review/gate";
export { runReview } from "./cross-review/round";
export { type ResolveInput, type ResolveResult, runResolve } from "./cross-review/resolve";
