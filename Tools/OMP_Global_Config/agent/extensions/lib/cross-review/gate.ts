// 게시 게이트: 통과가 덮는 범위, 검토 요구 조건, 예외와 거절.
import type { AuthorizeWaiver } from "../../../tools/git-finalizer/waiver-origin";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import {
  type AnyLedgerRecord, type CrossReviewFile, type CrossReviewLedgerRecord, type CrossReviewRecord, type CrossReviewResolveRecord,
  type CrossReviewWaiverRecord, readCrossReviewRecords,
} from "../routing-ledger";
import { type ChangedFile, CrossReviewRefusal, DELETED_BLOB, type Exec, NOT_REGULAR_BLOB, type SessionRun, pathKey, spawnExec } from "./common";
import {
  GENERATED_FILE, type HidingLeadKind, RECORD_PATH, type TsParser, commentOnlyEdit, detectHidingLeads, detectMarkers, isCodeFile, isDocFile,
  isGateTarget, isTestFile, loadTypeScript, markBlockComments, parseChangedLines, versionOnlyChange,
} from "./classify";
import {
  type BaseRange, POLICY_SKIP_REASON, type TreeIndex, changedInputs, changedLinesBetween, collectChanges, copyOrigin, currentInputBlobs,
  hardSecretPath, headBlobs, markMoves, policyGuidance, readSnapshot, repositoryId, resolveRepoTargets, treeIndex,
} from "./git-inputs";
import {
  type CheckFailures, type CheckedRecord, type CheckedResolveRecord, type GateEvidence, type UnreviewedAcknowledgement, acceptanceBinding,
  acceptedCheckEvidence, blockerOf, chainPaths, checkOutcomes, leadingCd, matchesDeclaredOrigin, matchingFailureCutoff, ownerConfirmed,
  probeBinding, recordedCheckOutcomes, recordedFailuresInRoot, reviewedBlobs, survivingChecks,
} from "./records";
import { chainFindingsOf, chainNextStep, chainOf, openSessionChains, publicationHold, workUnitHold } from "./budget";

export interface RequiredFile { path: string; blob: string; reasons: string[]; exactReview?: true; priorReview?: true }
export interface GateDecision {
  /** 이 커밋에서 검토가 필요한 코드 파일과 그 이유. */
  required: RequiredFile[];
  /**
   * required 중 통과가 덮지 못하는 파일. 비어 있으면 게이트를 통과한다. reviewInputs는 통과가 있는데 그 통과에 묶인 의존
   * 입력이 바뀌어서 덮이지 않는 파일에만 붙고, 다시 검토할 때 같은 입력을 선언하도록 그 통과의 입력 경로 전체를 담는다.
   */
  uncovered: (RequiredFile & { note?: string; reviewInputs?: string[] })[];
}

/** (경로, blob)을 덮는 통과 기록 하나. inputs는 그 기록에 묶인 의존 입력이며 선언하지 않았으면 빈 목록이다. */
export interface CoveringPass { reviewId: string; inputs: readonly CrossReviewFile[]; symlink?: true }

export function reviewRoots(records: readonly CrossReviewLedgerRecord[]): Map<string, string | null> {
  const rootOf = new Map<string, string | null>();
  for (const record of records) {
    if (record.type !== "cross-review") continue;
    const next = typeof record.root === "string" && record.root ? pathKey(record.root) : null;
    rootOf.set(record.reviewId, rootOf.has(record.reviewId) && rootOf.get(record.reviewId) !== next ? null : next);
  }
  return rootOf;
}

export type ResolvePass = CrossReviewResolveRecord & { unreviewedAcknowledgements?: UnreviewedAcknowledgement[] };

// Live check failures mask a pass for this gate call; unlike a ledger resolve, they do not revoke earlier rows.
const maskedPass = Symbol("maskedPass");
type ResolveCoverage = { record: ResolvePass; files: CrossReviewFile[]; evidence?: ReturnType<typeof acceptedCheckEvidence> };

function confirmedBindings(records: readonly CrossReviewLedgerRecord[], row: CrossReviewRecord): CrossReviewFile[][] {
  if (!row.passable || !row.verdicts?.some((verdict) => ownerConfirmed(row, verdict))) return [];
  const lineage = chainOf(records, row.reviewId);
  if (!lineage?.length || !lineage.every(({ root }) => pathKey(root) === pathKey(row.root))) return [];
  const paths = chainPaths(lineage);
  const blobs = reviewedBlobs(lineage);
  const findings = new Map(chainFindingsOf(records, lineage).map((finding) => [finding.id, finding]));
  const entries: CrossReviewFile[][] = [];
  for (const verdict of row.verdicts) {
    if (!ownerConfirmed(row, verdict)) continue;
    const finding = findings.get(verdict.id);
    if (!finding || !blockerOf(paths, row.root, new Set([finding.id]))(finding)) continue;
    const bound = probeBinding(finding.file, paths, row.root, [...blobs.keys()]);
    if (!bound.length || bound.some((path) => !blobs.has(path))) continue;
    entries.push(bound.map((path) => ({ path, blob: blobs.get(path)! })));
  }
  return entries;
}

/** 같은 저장소의 원장을 역순으로 읽고, 같은 체인의 뒤쪽 실패가 기록한 경로와 blob만 앞쪽 통과에서 뺀다. */
function* resolveCoverageInRoot(
  records: readonly CrossReviewLedgerRecord[],
  root: string,
  rootOf = reviewRoots(records),
  failures = recordedFailuresInRoot(records, rootOf, pathKey(root)),
): Generator<ResolveCoverage> {
  const wanted = pathKey(root);
  const legacyRevoked = new Map<string, Set<string>>();
  const revoked = new Map<string, Set<string>>();
  const inputEditCutoffs = new Map<string, Map<string, number>>();
  const fileKey = ({ path, blob }: CrossReviewFile) => `${blob}:${path}`;
  const confirmations: CrossReviewFile[][] = [];
  for (let index = records.length - 1; index >= 0; index--) {
    const row = records[index]!;
    if (row.type === "cross-review" && row.verdicts?.length && pathKey(row.root) === wanted) {
      confirmations.push(...confirmedBindings(records, row));
      continue;
    }
    if (row.type !== "cross-review-resolve" || rootOf.get(row.reviewId) !== wanted) continue;
    const record = row as CheckedResolveRecord & { [maskedPass]?: true };
    const chain = record.chain?.[0] ?? record.reviewId;
    if (record.invalidatedAcceptance && !recordedCheckOutcomes(record)?.some(run => !run.passed)) {
      const binding = acceptanceBinding(record);
      const chains = legacyRevoked.get(binding) ?? new Set<string>();
      chains.add(chain);
      legacyRevoked.set(binding, chains);
    }
    if (record.pass === true && record.testInputEditAfter !== undefined) {
      const binding = acceptanceBinding(record);
      const cutoffs = inputEditCutoffs.get(chain) ?? new Map<string, number>();
      cutoffs.set(binding, Math.max(record.testInputEditAfter, cutoffs.get(binding) ?? -Infinity));
      inputEditCutoffs.set(chain, cutoffs);
    }
    if (record[maskedPass]) continue;
    const revokedFiles = revoked.get(chain);
    if (record.pass === false) {
      const files = revokedFiles ?? new Set<string>();
      for (const file of record.files) files.add(fileKey(file));
      if (!revokedFiles) revoked.set(chain, files);
      continue;
    }
    if (record.pass !== true || record.invalidatedAcceptance) continue;
    const cutoffs = inputEditCutoffs.get(chain);
    const binding = failures.size || legacyRevoked.size || cutoffs ? acceptanceBinding(record) : "";
    if (legacyRevoked.get(binding)?.has(chain)) continue;
    const recorded = failures.get(binding);
    let evidence: ResolveCoverage["evidence"];
    // A documentation-only pass may report a check, but its coverage does not depend on it.
    if (record.testInputEditAfter !== undefined || record.files.some(({ path }) => isCodeFile(path))) {
      evidence = acceptedCheckEvidence(record, root, cutoffs?.get(binding));
      const { accepted, legacy, hasEvidence } = evidence;
      if (hasEvidence && !accepted.length && !legacy.length) continue;
      if (recorded && hasEvidence) {
        const surviving = survivingChecks(root, accepted, legacy, recorded);
        if (!surviving.outcomes.length && !surviving.legacy.length) continue;
      }
    }
    // Owner confirmations bind to code, not the inputs of an earlier passing review.
    const blocked = confirmations.filter((bound) => bound.every(({ path, blob }) =>
      record.files.some((file) => file.path === path && file.blob === blob)));
    const files = revokedFiles || blocked?.length ? record.files.filter((file) =>
      !revokedFiles?.has(fileKey(file)) && !blocked?.some((bound) =>
        bound.some(({ path, blob }) => file.path === path && file.blob === blob))) : record.files;
    if (files.length) yield { record, files, evidence };
  }
}

/** 같은 저장소에서 현재 유효한 통과와 각 통과가 여전히 덮는 파일. 반환 순서는 원장 순서다. */
export function passedResolvesInRoot(records: readonly CrossReviewLedgerRecord[], root: string): ResolvePass[] {
  const passes: ResolvePass[] = [];
  for (const { record, files } of resolveCoverageInRoot(records, root)) {
    passes.push(files === record.files ? record : { ...record, files });
  }
  return passes.reverse();
}

/** 같은 저장소(root)에서 통과한 resolve 기록이 덮는 (경로, blob) 쌍과 그 쌍을 덮는 기록들. 다른 저장소의 같은 경로·blob은 덮지 않는다. */
export function coveredBlobs(records: readonly CrossReviewLedgerRecord[], root: string): Map<string, Map<string, CoveringPass[]>> {
  const covered = new Map<string, Map<string, CoveringPass[]>>();
  for (const record of passedResolvesInRoot(records, root)) {
    const pass: CoveringPass = { reviewId: record.reviewId, inputs: record.inputs ?? [] };
    for (const { path, blob, symlink } of record.files) {
      const blobs = covered.get(path) ?? new Map<string, CoveringPass[]>();
      blobs.set(blob, [...(blobs.get(blob) ?? []), symlink ? { ...pass, symlink } : pass]);
      covered.set(path, blobs);
    }
  }
  return covered;
}

/**
 * 같은 저장소에서 통과한 resolve 기록이 덮은 blob → 그 blob을 덮은 (경로, 통과) 목록. 경로가 달라도 같은 바이트면 그 통과가 덮은 것으로 본다.
 * 저장소 구분은 passedResolvesInRoot를 따른다. 커밋된 파일의 사본은 통과 기록과 무관하게 copyOrigin이 게이트에서 뺀다(2026-11-30 사용자 결정이
 * 2026-11-19의 「통과 기록이 있는 같은 바이트만, HEAD에 있다는 것만으로는 아님」을 대체했다).
 */
export function passedBlobsInRoot(records: readonly CrossReviewLedgerRecord[], root: string): Map<string, { path: string; pass: CoveringPass }[]> {
  const byBlob = new Map<string, { path: string; pass: CoveringPass }[]>();
  for (const record of passedResolvesInRoot(records, root)) {
    const pass: CoveringPass = { reviewId: record.reviewId, inputs: record.inputs ?? [] };
    for (const { path, blob, symlink } of record.files)
      byBlob.set(blob, [...(byBlob.get(blob) ?? []), { path, pass: symlink ? { ...pass, symlink } : pass }]);
  }
  return byBlob;
}

/**
 * 게이트가 지금 blob을 확인해야 하는 의존 입력 경로: 바뀐 파일의 (경로, blob)을 덮는 통과 기록에 묶인 입력. anyBlob이면 그 경로의 옛 내용을 덮은
 * 통과(버전 문자열만 바뀐 내용으로 이어받을 후보)의 입력도 넣는다. root를 주면 같은 저장소에서 같은 blob을 통과시킨 다른 경로의 기록에 묶인 입력도 넣는다.
 * 입력 없는 통과만 있으면 비어 있다.
 */
export function boundInputPaths(changes: readonly ChangedFile[], records: readonly CrossReviewLedgerRecord[], anyBlob = false, root?: string): string[] {
  const covered = root === undefined ? new Map<string, Map<string, CoveringPass[]>>() : coveredBlobs(records, root);
  const elsewhere = root === undefined ? undefined : passedBlobsInRoot(records, root);
  const paths = new Set<string>();
  for (const change of changes) {
    const blobs = covered.get(change.path);
    const passes = [...(anyBlob ? [...(blobs?.values() ?? [])].flat() : blobs?.get(change.blob) ?? []), ...(elsewhere?.get(change.blob) ?? []).map((item) => item.pass)];
    for (const pass of passes) for (const input of pass.inputs) paths.add(input.path);
  }
  return [...paths];
}

/**
 * 통과한 옛 내용에 사소한 수정만 더한 지금 내용을 덮는 통과. kind는 그 수정이다: version은 버전 문자열만(2026-10-27 사용자 결정), comment는
 * TypeScript 파서로 증명한 주석·공백만(2026-10-28 사용자 결정) 바뀐 것이다. 게이트가 HEAD에 대해 면제하는 수정과 같은 범위다.
 */
export interface CarriedPass { path: string; blob: string; fromBlob: string; reviewId: string; kind: "version" | "comment" }

/** 같은 저장소에서 같은 바이트를 통과시킨 다른 경로(fromPath)의 통과가 덮은 파일. 그 통과가 HEAD에 있다는 사실이 아니라 통과 기록이 근거다. */
export interface ReusedPass { path: string; blob: string; fromPath: string; reviewId: string }

/**
 * 통과한 옛 내용 → 지금 내용이 게이트가 HEAD에 대해 면제하는 사소한 수정인가: 버전 문자열만 바뀜(versionOnlyChange), 또는 TS/JS에서 주석·공백만
 * 바뀜(commentOnlyEdit). 둘이 섞였거나 다른 언어의 주석 수정, 순서만 바꾼 수정은 코드로 본다(undefined).
 */
export function trivialSincePass(path: string, before: string, after: string, parser: TsParser | null = loadTypeScript()): CarriedPass["kind"] | undefined {
  if (versionOnlyChange(before, after)) return "version";
  if (/\.[cm]?[jt]sx?$/i.test(path) && commentOnlyEdit(path, before, after, changedLinesBetween(before, after), parser)) return "comment";
  return undefined;
}

function reviewSize(changes: readonly ChangedFile[]) {
  let files = 0;
  let lines = 0;
  for (const change of changes) {
    if (!isGateTarget(change)) continue;
    files++;
    lines += change.changedLineCount ?? change.changedLines.length;
  }
  return { files, lines };
}

export function reviewRequirements(changes: readonly ChangedFile[], highRisk: Iterable<string>): RequiredFile[] {
  const declared = new Set(highRisk);
  const signals = new Map<string, Set<HidingLeadKind>>();
  for (const lead of detectHidingLeads(changes.filter((change) => !isDocFile(change.path) && !change.binary && !change.copyOnly)
    .map(({ path, status, changedLines, text }) => ({ path, status, changedLines, diff: status === "modified" ? text : undefined })))) {
    const kinds = signals.get(lead.path);
    if (kinds) kinds.add(lead.kind); else signals.set(lead.path, new Set([lead.kind]));
  }
  const required: RequiredFile[] = [];
  for (const change of changes) {
    const reasons: string[] = [];
    if (change.path === ".finalize-checks.json" && !change.checksOnlyAdded) reasons.push("root check configuration");
    for (const kind of signals.get(change.path) ?? []) reasons.push(`review signal: ${kind}`);
    const exactReview = reasons.length !== 0;
    if (isGateTarget(change)) {
      if (declared.has(change.path)) reasons.push("declared high-risk (crossReviewHighRisk)");
      for (const hit of detectMarkers(change.path, change.changedLines).slice(0, 3)) {
        reasons.push(`marker ${hit.trigger}${hit.line ? ` at ${hit.removed ? "removed " : ""}L${hit.line}` : ""}: ${hit.text}`);
      }
    }
    if (reasons.length > 0) required.push({ path: change.path, blob: change.blob, reasons, ...(exactReview ? { exactReview: true } : {}) });
  }
  return required;
}

/** Decide which required files are covered by recorded passes for the current content. */
export function decideGate(changes: readonly ChangedFile[], highRisk: Iterable<string>, records: readonly CrossReviewLedgerRecord[], inputBlobs: ReadonlyMap<string, string> = new Map(), passedContent: ReadonlyMap<string, string> = new Map(), root?: string): GateDecision & { carried?: CarriedPass[]; reused?: ReusedPass[] } {
  return decideCoverage(changes, reviewRequirements(changes, highRisk), records, inputBlobs, passedContent, root);
}

function decideCoverage(changes: readonly ChangedFile[], required: RequiredFile[], records: readonly CrossReviewLedgerRecord[], inputBlobs: ReadonlyMap<string, string>, passedContent: ReadonlyMap<string, string>, root?: string): GateDecision {
  if (required.length === 0) return { required, uncovered: [] };
  // root를 모르면 같은 경로의 통과도 어느 저장소의 것인지 알 수 없으므로 덮지 않는다(fail-closed).
  const covered = root === undefined ? new Map<string, Map<string, CoveringPass[]>>() : coveredBlobs(records, root);
  // 같은 저장소에서 같은 바이트를 통과시킨 다른 경로의 기록(root를 모르면 쓰지 않는다). 같은 경로의 통과가 우선한다.
  const elsewhere = root === undefined ? new Map<string, { path: string; pass: CoveringPass }[]>() : passedBlobsInRoot(records, root);
  const current = new Map(changes.map((change) => [change.path, change] as const));
  const carried: CarriedPass[] = [];
  const reused: ReusedPass[] = [];
  const uncovered = required.flatMap((file) => {
    const blobs = covered.get(file.path);
    const symlink = current.get(file.path)?.symlink;
    const candidates = blobs?.get(file.blob)?.filter((pass) => pass.symlink === symlink) ?? [];
    const same = file.exactReview ? candidates.filter((pass) => {
      const chain = chainOf(records, pass.reviewId);
      const seen = chain?.findLast((round) => round.files.some(({ path }) => path === file.path))?.files.find(({ path }) => path === file.path);
      return chain?.every((round) => round.root === root) && seen?.blob === file.blob && seen.symlink === symlink;
    }) : candidates;
    // 같은 내용을 덮는 통과가 여러 개면 하나라도 묶인 입력이 모두 그대로일 때 덮인다. 입력을 선언하지 않은 통과는 묶인 입력이 없다.
    const checked = [
      ...same.map((pass) => ({ path: file.path, pass })),
      ...(file.exactReview || file.priorReview ? [] : (elsewhere.get(file.blob) ?? []).filter((item) => item.path !== file.path && item.pass.symlink === symlink)),
    ].map((item) => ({ ...item, changed: changedInputs(item.pass.inputs, inputBlobs) }));
    const hit = checked.find(({ changed }) => changed.length === 0);
    if (hit) {
      if (hit.path !== file.path) reused.push({ path: file.path, blob: file.blob, fromPath: hit.path, reviewId: hit.pass.reviewId });
      return [];
    }
    if (same.length) {
      const latest = checked[same.length - 1];
      const names = latest.changed.map(({ path, state }) => `${path} (${state})`).join(", ");
      return [{ ...file, note: `a passed review covers this exact content, but input(s) that review was bound to changed after the pass: ${names}; the change was not checked against their current content, so rerun the review`, reviewInputs: latest.pass.inputs.map((input) => input.path) }];
    }
    if (file.exactReview) return [{ ...file, note: "this obligation requires review of this exact path and blob" }];
    if (file.priorReview) return [{ ...file, note: "earlier review evidence no longer covers this exact path and blob" }];
    const now = current.get(file.path)?.content;
    if (blobs && now && !symlink) {
      const text = now.toString("utf8");
      for (const [fromBlob, older] of blobs) {
        const content = passedContent.get(`${file.path}\0${fromBlob}`);
        const kind = content === undefined ? undefined : trivialSincePass(file.path, content, text);
        const pass = kind ? older.find((item) => !item.symlink && changedInputs(item.inputs, inputBlobs).length === 0) : undefined;
        if (pass && kind) { carried.push({ path: file.path, blob: file.blob, fromBlob, reviewId: pass.reviewId, kind }); return []; }
      }
    }
    return [{ ...file, note: blobs ? "a passed review exists for an older version of this file; the content changed after the pass by more than version strings or TS/JS comments and whitespace, so the new code needs a review (a later round of the same chain shows only the delta)" : undefined }];
  });
  return { required, uncovered, ...(carried.length > 0 ? { carried } : {}), ...(reused.length > 0 ? { reused } : {}) };
}

/**
 * 통과한 옛 blob의 내용. git 객체(`git cat-file blob`)에 있으면 그것을, 없으면 그 blob을 기록한 검토 라운드의 사본(manifest)에서 읽는다.
 * 둘 다 없으면 undefined이며 그 통과는 사소한 수정(trivialSincePass)만 더한 지금 내용을 덮지 못한다.
 */
async function passedBlobContent(exec: Exec, git: string, root: string, path: string, blob: string, records: readonly CrossReviewLedgerRecord[]): Promise<string | undefined> {
  const shown = await exec(git, ["cat-file", "blob", blob], { cwd: root });
  if (shown.code === 0) return shown.stdout;
  for (const record of records) {
    if (record.type !== "cross-review" || !record.files.some((file) => file.path === path && file.blob === blob)) continue;
    try {
      const file = readSnapshot(record.snapshotDir).get(path)?.file;
      if (file) return readFileSync(file).toString("utf8");
    } catch { /* 사본이 지워졌으면 다음 기록을 본다. */ }
  }
  return undefined;
}

async function decideCurrentCoverage(exec: Exec, git: string, root: string, changes: readonly ChangedFile[], required: RequiredFile[], records: readonly CrossReviewLedgerRecord[], readInputs: (paths: string[]) => Promise<ReadonlyMap<string, string>>): Promise<GateDecision> {
  if (required.length === 0) return { required, uncovered: [] };
  let inputBlobs = await readInputs(boundInputPaths(changes, records, false, root));
  const decision = decideCoverage(changes, required, records, inputBlobs, new Map(), root);
  const older = decision.uncovered.filter((file) => file.note?.startsWith("a passed review exists for an older version"));
  if (older.length === 0) return decision;
  const covered = coveredBlobs(records, root);
  const passedContent = new Map<string, string>();
  for (const file of older) {
    for (const blob of covered.get(file.path)?.keys() ?? []) {
      const content = await passedBlobContent(exec, git, root, file.path, blob, records);
      if (content !== undefined) passedContent.set(`${file.path}\0${blob}`, content);
    }
  }
  if (passedContent.size === 0) return decision;
  inputBlobs = await readInputs(boundInputPaths(changes, records, true, root));
  return decideCoverage(changes, required, records, inputBlobs, passedContent, root);
}

export interface GateOptions {
  cwd: string;
  /** git_finalize에 넘긴 cwd 기준 파일 목록. */
  files: string[];
  /** high-risk로 선언한 파일(files에 적은 그대로 또는 저장소 상대 경로). files에 없는 경로가 있으면 거절한다. */
  highRisk?: readonly string[];
  waiver?: string;
  authorizeWaiver?: AuthorizeWaiver;
  /** Only a publication host can supply this pinned base and candidate. Never accept range paths from a caller. */
  committedRange?: BaseRange;
  ledgerPath: string;
  /** Trusted bash results from the calling session, if the host has a transcript. */
  sessionRuns?: readonly SessionRun[];
  exec?: Exec;
  /** 기본은 "git". Windows 드라이브 저장소는 호출자가 "git.exe"를 고른다. */
  gitFor?: (root: string) => Promise<string>;
  now?: () => Date;
  append?: (record: AnyLedgerRecord) => boolean;
}

export interface GateOutcome {
  checked: boolean;
  decision?: GateDecision;
  waived?: boolean;
  reviewSize?: ReturnType<typeof reviewSize>;
  /** 게이트가 본 바뀐 코드 파일의 (저장소 상대 경로 → blob). finalizer가 stage된 내용이 이 blob과 같은지 잠금 안에서 다시 확인한다. */
  gateBlobs?: Record<string, string>;
}

/** Read the published objects, not checkout bytes or a caller-supplied list of files. */
async function committedGate(options: GateOptions, exec: Exec, range: BaseRange): Promise<GateOutcome> {
  const { cwd: root } = options;
  const git = (await options.gitFor?.(root)) ?? "git";
  const read = async (args: string[]) => {
    const result = await exec(git, ["--literal-pathspecs", ...args], { cwd: root });
    if (result.code !== 0) throw new CrossReviewRefusal(`Cannot verify committed review scope: git ${args[0]} failed (${result.code}).`);
    return result.stdout;
  };
  const { baseSha, headSha } = range;
  if (options.files.length || ![baseSha, headSha].every((id) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)))
    throw new CrossReviewRefusal("Committed review requires two pinned commit IDs and no file selection.");
  if ((await read(["rev-parse", "--show-prefix"])).trim()) throw new CrossReviewRefusal("Committed review requires the repository root.");
  await read(["merge-base", "--is-ancestor", baseSha, headSha]);
  const diff = ["diff", "--no-color", "--no-renames", "--no-textconv", "--no-ext-diff", "--ignore-submodules=none"];
  const entries = (await read([...diff, "--raw", "-z", "--no-abbrev", baseSha, headSha, "--"])).split("\0");
  if (entries.pop() !== "" || entries.length % 2) throw new CrossReviewRefusal("Incomplete committed change inventory.");
  const changes: ChangedFile[] = [];
  const deletedBlobs = new Map<string, string>();
  const excludedAdded: string[] = [];
  let baseTree: TreeIndex | undefined;
  for (let i = 0; i < entries.length; i += 2) {
    const path = entries[i + 1]!;
    const meta = /^:(\d{6}) (\d{6}) ([a-f0-9]+) ([a-f0-9]+) ([AMDT])$/.exec(entries[i]!);
    if (!path || path.includes("\uFFFD") || !meta) throw new CrossReviewRefusal("Unrecognised path or delta in committed change inventory.");
    if (isDocFile(path) || GENERATED_FILE.test(path)) {
      if (meta[5] === "A") excludedAdded.push(meta[4]!);
      continue;
    }
    if (hardSecretPath(path)) throw new CrossReviewRefusal("A committed change is excluded from review by the sensitive-path policy.");
    const [, oldMode, newMode, old, next, kind] = meta;
    const patch = await read([...diff, "-U12", baseSha, headSha, "--", path]);
    const status = kind === "D" ? "deleted" : kind === "A" ? "added" : "modified";
    const binary = /^Binary files /m.test(patch);
    const regular = ["000000", "100644", "100755"].includes(oldMode!) && ["000000", "100644", "100755"].includes(newMode!);
    const text = async (id: string) => !regular || binary || /^0+$/.test(id) ? null : read(["cat-file", "blob", id]);
    const [before, after] = await Promise.all([text(old!), text(next!)]);
    const origin = status === "added" && regular
      ? await copyOrigin(exec, git, root, baseTree ??= await treeIndex(exec, git, root, baseSha), path, next!, binary || after === null ? null : after.replace(/^\uFEFF/, ""))
      : undefined;
    if (status === "deleted") deletedBlobs.set(path, old!);
    const changedLines = origin ? origin.changedLines : markBlockComments(path, parseChangedLines(patch), after, before);
    const trivial = oldMode === newMode && before !== null && after !== null && !before.includes("\uFFFD") && !after.includes("\uFFFD");
    changes.push({ path, status, blob: status === "deleted" ? DELETED_BLOB : next!, binary, changedLines, text: patch, content: null,
      ...(newMode === "120000" ? { symlink: true as const } : {}),
      ...(origin?.exact ? { copyOnly: true as const } : {}), ...(origin ? { copiedFrom: origin.from } : {}),
      ...(trivial && versionOnlyChange(before!, after!) ? { versionOnly: true } : {}),
      ...(trivial && /\.[cm]?[jt]sx?$/i.test(path) && commentOnlyEdit(path, before!, after!, changedLines) ? { commentOnly: true } : {}) });
  }
  markMoves(changes, (path) => deletedBlobs.get(path), excludedAdded);
  const required = reviewRequirements(changes, options.highRisk ?? []);
  const size = reviewSize(changes);
  const inputs = new Map<string, string>();
  const readInputs = async (paths: string[]) => {
    for (const path of paths) {
      if (inputs.has(path)) continue;
      const row = await read(["ls-tree", "-z", headSha, "--", path]);
      const match = /^(?:100644|100755) blob ([a-f0-9]+)\t/.exec(row);
      inputs.set(path, row === "" ? DELETED_BLOB : match && row.slice(match[0].length) === `${path}\0` ? match[1]! : NOT_REGULAR_BLOB);
    }
    return inputs;
  };
  const ledger = changes.length ? readCrossReviewRecords(options.ledgerPath, true) : [];
  const { records, retry } = await retainReviewObligations(changes, required, root, ledger, options.sessionRuns, readInputs);
  if (required.length) await readInputs(boundInputPaths(changes, records, false, root));
  const decision = decideCoverage(changes, required, records, inputs, new Map(), root);
  if (!decision.uncovered.length) return { checked: true, decision, reviewSize: size };
  if (options.waiver?.trim()) return { ...await applyGateWaiver(options, root, decision), reviewSize: size };
  if (retry && decision.uncovered.some(({ path }) => retry.paths.has(path))) throw new CrossReviewRefusal(retry.message);
  throw new CrossReviewRefusal(decision.uncovered.map(file => publicationHold(records, root, file) ??
    `Committed review required for base ${baseSha}: ${file.path}: ${file.reasons.join("; ")}`).join("\n"));
}

async function applyGateWaiver(options: GateOptions, root: string, decision: GateDecision, gateBlobs?: Record<string, string>): Promise<GateOutcome> {
  const reason = options.waiver!.trim();
  const files = decision.uncovered.map(({ path, blob, reasons }) => ({ path, blob, reasons }));
  if (await options.authorizeWaiver?.({ gate: "cross-review", reason, root, files: files.map(({ path, blob }) => ({ path, fingerprint: blob })) }) !== true)
    throw new CrossReviewRefusal("Cross-review waiver needs a stated reason for this content.");
  const repo = await repositoryId(options.exec ?? spawnExec(), await options.gitFor?.(root) ?? "git", root);
  const waiver: CrossReviewWaiverRecord & { repo?: string } = { type: "cross-review-waiver", ts: (options.now?.() ?? new Date()).toISOString(), root, repo, reason, files };
  const append = options.append ?? ((record) => { try { mkdirSync(dirname(options.ledgerPath), { recursive: true }); writeFileSync(options.ledgerPath, `${JSON.stringify(record)}\n`, { flag: "a" }); return true; } catch { return false; } });
  if (!append(waiver)) throw new Error("cross-review waiver could not be recorded in the routing ledger; refusing to commit without a record.");
  return { checked: true, decision, waived: true, gateBlobs };
}

/**
 * git_finalize가 커밋 전에 부르는 게이트. 새로 커밋할 변경이 없는 파일(resume-push)과 문서·테스트만의 커밋은 대상이 아니다.
 * 통과 기록이 없으면 CrossReviewRefusal을 던진다. waiver가 있으면 기록을 남기고 통과시킨다. 저장소 상태를 git으로 읽지
 * 못하면 열어 두지 않고 거절하며, 입력 모양이 잘못된 경우(절대 경로 등)만 finalizer.ps1의 판정에 맡긴다.
 */
export async function runGate(options: GateOptions): Promise<GateOutcome> {
  const exec = options.exec ?? spawnExec();
  if (options.committedRange) return committedGate(options, exec, options.committedRange);
  const resolved = await resolveRepoTargets(options.cwd, options.files, exec);
  if ("failure" in resolved) {
    if (resolved.failure === "git") throw new Error(`the repository state could not be read, so the review requirement cannot be checked: ${resolved.detail}`);
    const listed = new Set(options.files.map((file) => file.trim()));
    const strays = (options.highRisk ?? []).map((path) => path.trim()).filter((path) => path && !listed.has(path));
    if (strays.length > 0) throw new CrossReviewRefusal(`crossReviewHighRisk must list only files of this commit (as written in files); not in files: ${strays.join(", ")}.`);
    return { checked: false };
  }
  const git = (await options.gitFor?.(resolved.root)) ?? "git";
  // high-risk 선언은 이번 files에 든 경로에만 걸린다. files에 적은 그대로나 그 파일의 저장소 상대 경로로 적을 수 있다.
  const declaredInputs = [...new Set((options.highRisk ?? []).map((path) => path.trim()).filter(Boolean))];
  const highRiskPaths = new Set<string>();
  const strays: string[] = [];
  for (const entry of declaredInputs) {
    const target = resolved.targets.find((item) => item.input.trim() === entry || item.path === entry);
    if (target) highRiskPaths.add(target.path); else strays.push(entry);
  }
  if (strays.length > 0) throw new CrossReviewRefusal(`crossReviewHighRisk must list only files of this commit (as written in files, or their repository-relative path); not in files: ${strays.join(", ")}.`);
  const paths = resolved.targets.map((target) => target.path);
  // 코드 파일이 하나라도 있으면 요청한 모든 경로(바뀌지 않은 것 포함)의 blob을 finalizer에 넘긴다. 게이트가 본 뒤에 바뀐 파일을 잠금 안에서
  // 잡으려면 바뀌지 않았던 파일도 기준값이 있어야 한다. HEAD is read before status (see headBlobs).
  const clean = resolved.targets.some((target) => isCodeFile(target.path) || isTestFile(target.path)) ? await headBlobs(exec, git, resolved.root, paths) : undefined;
  const { changed, unchanged } = await collectChanges(exec, git, resolved.root, paths);
  const gateBlobs = clean && Object.fromEntries([...changed.map(({ path, blob }) => [path, blob] as const), ...unchanged.map((path) => [path, clean.get(path)!] as const)]);
  const required = reviewRequirements(changed, highRiskPaths);
  const size = reviewSize(changed);
  const inputs = new Map<string, string>();
  const readInputs = async (paths: string[]) => {
    for (const [path, blob] of await currentInputBlobs(exec, git, resolved.root, paths.filter((path) => !inputs.has(path)))) {
      if (gateBlobs && Object.hasOwn(gateBlobs, path) && gateBlobs[path] !== blob) {
        throw new CrossReviewRefusal(`${path} changed between publication and bound-input reads; retry once stable.`);
      }
      inputs.set(path, blob);
    }
    return inputs;
  };
  const ledger = changed.length ? readCrossReviewRecords(options.ledgerPath, true) : [];
  const { records, retry } = await retainReviewObligations(changed, required, resolved.root, ledger, options.sessionRuns, readInputs);
  const decision = await decideCurrentCoverage(exec, git, resolved.root, changed, required, records, readInputs);
  if (decision.uncovered.length === 0) return { checked: true, decision, gateBlobs, reviewSize: size };

  if (options.waiver?.trim()) return { ...await applyGateWaiver(options, resolved.root, decision, gateBlobs), reviewSize: size };
  if (retry && decision.uncovered.some(({ path }) => retry.paths.has(path))) throw new CrossReviewRefusal(retry.message);

  const inputOf = new Map(resolved.targets.map((target) => [target.path, target.input]));
  const nameOf = (path: string) => inputOf.get(path) ?? path;
  // 정책상 심사할 수 없는 파일은 어떤 라운드도 통과를 줄 수 없으므로, 같은 reason으로 알리고 심사 명령 대상에서 뺀다.
  const blocked = decision.uncovered.filter((file) => hardSecretPath(file.path));
  const reviewable = decision.uncovered.filter((file) => !hardSecretPath(file.path));
  const list = decision.uncovered.map((file) => `- ${nameOf(file.path)}: ${file.reasons.join("; ")}${hardSecretPath(file.path) ? ` [${POLICY_SKIP_REASON}]` : file.note ? ` [${file.note}]` : ""}`);
  const reviewPaths = new Set(reviewable.map(({ path }) => path));
  // 의존 입력이 바뀌어 덮이지 않은 파일이 있으면, 다시 검토할 때 같은 입력을 선언하도록 cwd 기준 경로로 알려 준다.
  const reviewInputs = [...new Set(reviewable.flatMap((file) => file.reviewInputs ?? []))].map((path) => relative(options.cwd, join(resolved.root, ...path.split("/"))).split(sep).join("/"));
  // Never offer a review its work unit can no longer run. Paths an open chain covers go back to that chain; other paths are
  // judged one by one, because disjoint work units must not add up, and are split into separate reviews if they only add up together.
  const scopeOf = (paths: string[]) => ({ root: resolved.root, paths: new Set(paths) });
  const open = reviewable.length === 0 ? [] : openSessionChains(records, undefined, resolved.root, reviewPaths, Date.now(), true);
  const chained = new Set(open.flatMap(({ overlap }) => overlap));
  const held = new Map(reviewable.filter(({ path }) => !chained.has(path)).flatMap(file => {
    const { path } = file;
    const hold = publicationHold(records, resolved.root, file);
    return hold ? [[path, hold] as const] : [];
  }));
  const fresh = reviewable.filter(({ path }) => !chained.has(path) && !held.has(path));
  const freshGroups = fresh.length > 1 && workUnitHold(records, [], scopeOf(fresh.map(({ path }) => path))) ? fresh.map((file) => [file]) : fresh.length ? [fresh] : [];
  const freshCommand = (group: typeof fresh) => `Next: run cross_review {action:"review", files:${JSON.stringify(group.map((file) => nameOf(file.path)))}${reviewInputs.length > 0 ? `, inputs:${JSON.stringify(reviewInputs)}` : ""}, acceptance:"<criteria>", authors:[<author model selectors or "main">]${group.some((file) => file.reasons.some((reason) => reason.startsWith("declared"))) ? ", highRisk:true" : ""}} and follow its resolution guidance. Then call git_finalize again with the same files${declaredInputs.length > 0 ? ` (and the same crossReviewHighRisk:${JSON.stringify(declaredInputs)})` : ""}. Do not edit these files after resolve: the pass is tied to their exact git blob${reviewInputs.length > 0 ? ", and to the exact content of the inputs it was reviewed against" : ""}.`;
  throw new CrossReviewRefusal([
    `cross-family review required before this commit (ordinary tests and documentation are excluded; changed tests with review signals and the root check configuration require review). ${decision.uncovered.length} file(s) have no passed review for their current content:`,
    ...list,
    ...(() => {
      const records = decision.uncovered.filter((file) => RECORD_PATH.test(file.path));
      // 2026-11-12 사용자 결정 「세개는고쳐줘라」: 기록으로만 남긴 검증 스크립트는 검토하지 말고 `.txt`로 보존한다(rule://docs-handoff).
      return records.length > 0 ? [`NOTE: ${records.length} of these are under a doc/history record folder. If they are verification scripts kept only as evidence (no product build or CI runs them), rename them to <name>.<ext>.txt (rule://docs-handoff) and finalize again instead of reviewing them: a .txt file is a record, not a gate target. Review only what the product actually runs.`] : [];
    })(),
    ...open.map((chain) => chain.next.hold ? `${chain.next.hold} (${chain.overlap.map(nameOf).join(", ")})`
      : `Open review chain ${chain.tip} covers ${chain.overlap.map(nameOf).join(", ")}: ${chainNextStep(chain.next)} (reviewId ${chain.tip}) instead of a fresh review.`),
    ...[...new Set(held.values())].map((hold) => `${hold} (${[...held].filter(([, reason]) => reason === hold).map(([path]) => nameOf(path)).join(", ")})`),
    ...freshGroups.map(freshCommand),
    ...(blocked.length > 0 ? [policyGuidance(blocked.map((file) => nameOf(file.path)))] : []),
    "Or commit with a crossReviewWaiver stating the reason; it passes without a dialog and the reason is recorded for these exact files.",
  ].join("\n"), { root: resolved.root, changes: changed, inputs: inputOf });
}

function gateCheckEvidence(records: readonly CrossReviewLedgerRecord[], runs: readonly SessionRun[] | undefined, root: string, changes: readonly ChangedFile[]): GateEvidence {
  if (!runs?.length) return { records };
  const failed = runs.filter(run => run.exitCode !== 0 || run.isError);
  if (failed.length === 0) return { records };
  const revoked = new Set<CrossReviewResolveRecord>();
  const paths = new Set<string>();
  const commands = new Set<string>();
  const affected = new Map(changes.map(({ path, blob }) => [path, blob]));
  const rootOf = reviewRoots(records);
  const recorded = recordedFailuresInRoot(records, rootOf, pathKey(root));
  for (const { record, files: covered, evidence } of resolveCoverageInRoot(records, root, rootOf, recorded)) {
    if (!evidence?.hasEvidence) continue;
    const files = covered.filter(({ path, blob }) => affected.get(path) === blob);
    if (!files.length) continue;
    const { accepted, legacy } = evidence;
    const checks = [...new Set([...accepted, ...legacy].map(({ command }) => command))];
    const after = latestChange(root, [...record.files, ...(record.inputs ?? [])].map(({ path }) => path));
    const failures = checkOutcomes(failed, checks, after, root, matchingFailureCutoff(after, accepted, legacy), (record as CheckedResolveRecord).checkCwds).filter(run => !run.passed);
    if (failures.length === 0) continue;
    const surviving = survivingChecks(root, [...accepted, ...failures], legacy, recorded.get(acceptanceBinding(record)));
    if (surviving.outcomes.length || surviving.legacy.length) continue;
    revoked.add(record);
    for (const file of files) paths.add(file.path);
    for (const outcome of failures) commands.add(outcome.command);
  }
  if (revoked.size === 0) return { records };
  return {
    // Drop coverage without discarding failures this row recorded for other passes.
    records: records.map(record => record.type === "cross-review-resolve" && revoked.has(record) ? { ...record, [maskedPass]: true } : record),
    retry: { paths, message: `A declared cross-review check failed after the previous success. Rerun ${[...commands].map(command => `\`${command}\``).join(" or ")} in bash (exit 0), then resolve the existing cross_review chain again before publishing.` },
  };
}

/**
 * An otherwise ordinary change can still have negative evidence for its exact path and blob.
 * Use the same revocation rules as coverage; never turn unrelated old reviews or file size into a gate.
 */
export async function retainReviewObligations(
  changes: readonly ChangedFile[],
  required: RequiredFile[],
  root: string,
  ledger: readonly CrossReviewLedgerRecord[],
  runs: readonly SessionRun[] | undefined,
  readInputs: (paths: string[]) => Promise<ReadonlyMap<string, string>>,
): Promise<GateEvidence> {
  if (!ledger.length) return { records: ledger };
  const { records, retry } = gateCheckEvidence(ledger, runs, root, changes);
  const current = new Map(changes.map(({ path, blob }) => [path, blob]));
  const rootOf = reviewRoots(records);
  const wanted = pathKey(root);
  const previous = new Map<string, string>();
  const staleReason = "a bound review input changed";
  const blockerReason = "an earlier reviewer confirmed a blocking finding";
  const checkReason = "a declared review check failed after a previous success";
  const failedReason = "an earlier resolve of this file failed";
  const inputChecks: { paths: string[]; inputs: readonly CrossReviewFile[]; matchingReason?: string }[] = [];
  const openPaths = new Set<string>();
  for (const row of records) {
    if (row.type !== "cross-review-resolve" || rootOf.get(row.reviewId) !== wanted) continue;
    if (row.pass) {
      for (const { path } of row.files) openPaths.delete(path);
      continue;
    }
    for (const { path } of row.files) if (current.has(path)) openPaths.add(path);
    const paths = row.files.filter(({ path, blob }) => current.get(path) === blob).map(({ path }) => path);
    if (!paths.length) continue;
    // A failed resolve keeps its files under review, whether its check failed or a blocker stayed open.
    const reason = (row as CheckedResolveRecord).invalidatedAcceptance ? checkReason : failedReason;
    const inputs = (row as CheckedResolveRecord).checkInputs ?? row.inputs;
    if (inputs?.length) inputChecks.push({ paths, inputs, matchingReason: reason });
    else for (const path of paths) previous.set(path, reason);
  }
  for (const path of openPaths) previous.set(path, failedReason);
  const rawPasses = records.filter((record): record is CrossReviewResolveRecord => record.type === "cross-review-resolve" && record.pass === true &&
    rootOf.get(record.reviewId) === wanted && record.files.some(({ path, blob }) => current.get(path) === blob));
  if (rawPasses.length) {
    const surviving = new Map<ResolvePass, Set<string>>();
    for (const { record, files } of resolveCoverageInRoot(records, root, rootOf)) {
      surviving.set(record, new Set(files.map(({ path }) => path)));
    }
    for (const row of rawPasses) {
      const alive = surviving.get(row);
      for (const { path, blob } of row.files) {
        if (current.get(path) !== blob) continue;
        if (!alive?.has(path)) previous.set(path, "previous review pass was invalidated");
        else if (row.inputs?.length) inputChecks.push({ paths: [path], inputs: row.inputs });
      }
    }
  }
  let recordedFailures: Map<string, CheckFailures> | undefined;
  for (const row of records) {
    if (row.type !== "cross-review" || !row.passable || pathKey(row.root) !== wanted) continue;
    const paths = row.files.filter(({ path, blob }) => current.get(path) === blob).map(({ path }) => path);
    if (paths.length) {
      const checked: CheckedRecord = row;
      const accepted = (checked.checkOutcomes ?? []).filter((run) => run.passed && matchesDeclaredOrigin(run.command, run.dirs, root));
      const legacy = accepted.length ? [] : (checked.acceptanceRuns ?? []).filter((run) => !leadingCd(run.command, root)).map((run) => ({ ...run, from: row.reviewId }));
      let matchingReason: string | undefined;
      if (accepted.length || legacy.length) {
        recordedFailures ??= recordedFailuresInRoot(records, rootOf, wanted);
        const recorded = recordedFailures.get(acceptanceBinding(row));
        const checks = [...new Set([...accepted, ...legacy].map(({ command }) => command))];
        const after = latestChange(root, [...row.files, ...(row.inputs ?? [])].map(({ path }) => path));
        const live = checkOutcomes(runs ?? [], checks, after, root, matchingFailureCutoff(after, accepted, legacy), checked.checkCwds).filter((run) => !run.passed);
        const surviving = survivingChecks(root, [...accepted, ...live], legacy, recorded);
        if (!surviving.outcomes.length && !surviving.legacy.length) matchingReason = checkReason;
      }
      if (row.inputs?.length) inputChecks.push({ paths, inputs: row.inputs, matchingReason });
      else if (matchingReason) for (const path of paths) previous.set(path, matchingReason);
    }
    if (!row.verdicts?.length) continue;
    for (const binding of confirmedBindings(records, row)) {
      const affected = binding.filter(({ path, blob }) => current.get(path) === blob).map(({ path }) => path);
      if (!affected.length) continue;
      if (row.inputs?.length) inputChecks.push({ paths: affected, inputs: row.inputs, matchingReason: blockerReason });
      else for (const path of affected) previous.set(path, blockerReason);
    }
  }
  if (inputChecks.length) {
    const inputs = await readInputs([...new Set(inputChecks.flatMap(({ inputs: files }) => files.map(({ path }) => path)))]);
    for (const check of inputChecks) {
      if (changedInputs(check.inputs, inputs).length) {
        for (const path of check.paths) if (!previous.has(path)) previous.set(path, staleReason);
      } else if (check.matchingReason) {
        for (const path of check.paths) previous.set(path, check.matchingReason);
      }
    }
  }
  if (previous.size) {
    const byPath = new Map(required.map((file) => [file.path, file]));
    for (const [path, reason] of previous) {
      const file = byPath.get(path);
      if (file) { file.priorReview = true; file.reasons.push(reason); }
      else required.push({ path, blob: current.get(path)!, reasons: [reason], priorReview: true });
    }
  }
  return { records, retry };
}

/** Largest file-timestamp lag behind the wall clock that comparisons with recorded times tolerate. */
export const FS_TIME_GRANULARITY_MS = 2_000;

/**
 * 검토 파일의 가장 늦은 변경 시각: mtime과 ctime 중 늦은 것. ctime은 cp -p·touch로 되돌릴 수 없어, 옛 mtime을 지닌 채 덮인 내용도 덮인 시각으로 본다.
 * 지운 파일은 남아 있는 가장 가까운 상위 디렉터리의 시각(지운 시점 이후)으로 본다.
 */
export function latestChange(root: string, paths: Iterable<string>): number {
  let latest = 0;
  for (const path of paths) {
    for (let at = join(root, ...path.split("/")); ; at = dirname(at)) {
      try { const stat = statSync(at); latest = Math.max(latest, stat.mtimeMs, stat.ctimeMs); break; } catch { if (at === root || dirname(at) === at) break; }
    }
  }
  return latest;
}
