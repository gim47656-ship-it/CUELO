import { spawn } from "node:child_process";
import { chmodSync, constants, mkdirSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { open, readdir } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Effort, Model } from "@oh-my-pi/pi-ai";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { isDirectMaker } from "./lib/maker-grant";
import { AFTER_CHANGES } from "./lib/call-order";
// 런타임 패키지는 legacy-pi 확장 loader가 host SDK 경로로 재작성하므로 아래에서 지연 import한다.
import {
  authorFamily,
  commandDirs,
  REVIEW_SYSTEM,
  REVIEW_TIMEOUT_MS,
  CrossReviewRefusal,
  ReviewerCallError,
  SLOT,
  ledgerPath,
  runResolve,
  runReview,
  snapshotRoot,
  spawnExec,
  type DeclaredCheck,
  type Lane,
  type ReviewerCompletion,
  type ReviewDeps,
  type ReviewInput,
  type ReviewProgress,
  type ResolveInput,
  type ResolveResult,
  type ReviewResult,
  type RunCheckout,
  type SessionRun,
  FULL_SHA,
  recordCheckouts,
} from "./lib/cross-review";
import { helperAttemptRecorder } from "./lib/helper-usage";
import { helperAuthSessionId } from "./lib/helper-auth";
import { parseAutoEffortConfig } from "./lib/auto-effort-policy";
import { messageText } from "./lib/message-text";
import { beforeModelAbort, directFallbackModel } from "./lib/model-routes";
import { JUDGED_EFFORTS, judgeLocalEffort } from "./lib/local-effort";
import { createRoutingLedger, readCrossReviewRecords } from "./lib/routing-ledger";
import { isHeavyBuildCommand } from "./command-guard/build-concurrency";
import { matchBlockedCommand } from "./command-guard/matcher";
import { liveRestartTarget } from "./command-guard/restart-notice";
import { decideOwnerWrite, matchUserEgoAppCdp, readUserEgoDevToolsPort, writerOwnersOf } from "./command-guard/task-guard";

/**
 * 계열 교차검증 도구. review(probe·delta 라운드 포함)는 Main과 Maker child(agents/maker.md tools 목록) 모두 부를 수 있고,
 * git_finalize가 믿는 통과 지문을 남기는 resolve는 Main 전용이라 subagent 세션에서는 거절한다. 모델 호출은 skim의
 * completeRole과 같은 경로(역할 slot 해석 → completeSimple → 비용 장부)이며 고정 system 한 줄과 심사 본문만 보낸다.
 * 첫 코드 검토의 심사 본문에는 현재 브랜치에서 가져온 제한된 USER REQUEST도 들어간다.
 */

const OPENAI_PROVIDERS: Record<string, true> = { "openai-codex": true, openai: true };
const LEGACY_REVIEWER_EFFORT = "high" as Effort;

const REVIEW_EFFORTS = JUDGED_EFFORTS;

export function reviewerEffort(model: Model, picked: Effort | undefined): Effort | undefined {
  if (!model.reasoning) return undefined;
  const supported = model.thinking?.efforts;
  const ceiling = REVIEW_EFFORTS.indexOf("high");
  const index = picked === undefined || picked === "max" ? ceiling : REVIEW_EFFORTS.indexOf(picked as typeof REVIEW_EFFORTS[number]);
  if (!supported?.length) return index >= 0 && index < ceiling ? picked : LEGACY_REVIEWER_EFFORT;
  let lowest: Effort | undefined;
  for (let i = ceiling; i >= 0; i--) {
    const effort = REVIEW_EFFORTS[i] as Effort;
    if (!supported.includes(effort)) continue;
    if (i <= index) return effort;
    lowest = effort;
  }
  return lowest;
}

async function resolveReviewer(lane: Lane, ctx: ExtensionContext): Promise<{ selector: string; model: Model }> {
  const slot = SLOT[lane];
  const { findScopedSettings } = await import("@oh-my-pi/pi-coding-agent/config/settings");
  const selector = findScopedSettings(ctx.cwd)?.getModelRole(slot);
  if (!selector) throw new ReviewerCallError(`modelRoles.${slot} is not configured.`, `@${slot}`);
  const model = ctx.models.resolve(`@${slot}`);
  if (!model) throw new ReviewerCallError(`Could not resolve modelRoles.${slot} (${selector}).`, selector);
  const ok = lane === "anthropic" ? model.provider === "anthropic" : Object.hasOwn(OPENAI_PROVIDERS, model.provider);
  if (!ok) {
    const name = `${model.provider}/${model.id}`;
    throw new ReviewerCallError(`modelRoles.${slot} resolved to ${name}, which is not a ${lane} model.`, name);
  }
  return { selector, model };
}

/** slop_check shares the reviewer slots and usage recorder, but keeps its fixed effort. */
export async function completeReviewer(
  lane: Lane, prompt: string, ctx: ExtensionContext, signal: AbortSignal,
  options: { system?: string; purpose?: string; effort?: Effort } = {},
): Promise<ReviewerCompletion> {
  const { model } = await resolveReviewer(lane, ctx);
  const effort = options.purpose === "slop-gate" ? LEGACY_REVIEWER_EFFORT : reviewerEffort(model, options.effort);
  return callReviewer(lane, prompt, ctx, signal, model, effort, options);
}

async function callReviewer(
  lane: Lane, prompt: string, ctx: ExtensionContext, signal: AbortSignal, model: Model,
  effort: Effort | undefined, options: { system?: string; purpose?: string } = {},
): Promise<ReviewerCompletion> {
  const slot = SLOT[lane];
  const name = `${model.provider}/${model.id}`;
  const sessionId = ctx.sessionManager.getSessionId();
  const attempt = AbortSignal.any([signal, AbortSignal.timeout(REVIEW_TIMEOUT_MS)]);
  const usage = helperAttemptRecorder(ctx, { purpose: options.purpose ?? "cross-review", role: slot, model });
  let response;
  try {
    response = await beforeModelAbort(attempt, async () => {
      if (!(await ctx.modelRegistry.getApiKey(model, helperAuthSessionId(ctx, model.provider), { signal: attempt }))) throw new ReviewerCallError(`No credentials for ${name}.`, name);
      attempt.throwIfAborted();
      return usage.complete(model, {
        systemPrompt: [options.system ?? REVIEW_SYSTEM],
        messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
      }, {
        apiKey: ctx.modelRegistry.resolver(model, helperAuthSessionId(ctx, model.provider)), sessionId, maxTokens: model.maxTokens ?? undefined,
        reasoning: effort,
        ...(model.provider === "anthropic" ? { cacheRetention: "none" as const } : {}),
        signal: attempt,
      });
    });
  } catch (error) {
    if (error instanceof ReviewerCallError) throw error;
    throw new ReviewerCallError(error instanceof Error ? error.message : String(error), name, undefined, { cause: error }, undefined, effort);
  }
  // 응답이 돌아온 시도는 오류·빈 답도 청구되므로 시도마다 onAttempt가 장부에 남겼다. 저장 실패는 여기서 알린다.
  usage.assertSaved();
  const text = response.content.filter((part) => part.type === "text").map((part) => part.text).join("").trim();
  const reported = response.usage;
  // The SDK initializes counters to zero even when the provider has not sent usage.
  const completionUsage = reported?.cost && (reported.totalTokens || reported.input || reported.output || reported.cacheRead || reported.cacheWrite)
    ? { input: reported.input, output: reported.output, cacheRead: reported.cacheRead, cacheWrite: reported.cacheWrite, totalTokens: reported.totalTokens, cost: reported.cost.total }
    : undefined;
  // Preserve partial output for diagnosis without treating it as a usable review.
  const attemptId = completionUsage ? usage.lastAttemptId : undefined;
  if (response.stopReason !== "stop") throw new ReviewerCallError(response.errorMessage ?? `Model stopped: ${response.stopReason}`, name, text || undefined, { cause: response }, completionUsage, effort, attemptId);
  if (!text) throw new ReviewerCallError(`${name} returned an empty answer.`, name, undefined, undefined, completionUsage, effort, attemptId);
  return { model: name, text, ...(completionUsage ? { usage: completionUsage } : {}), ...(attemptId ? { attemptId } : {}), ...(effort !== undefined ? { effort } : {}) };
}

const FORMAT_RETRY = REVIEW_SYSTEM + " The previous reply was not usable JSON. Correct the format: return exactly one JSON object with a findings array. Each finding needs a nonempty claim and severity blocker, major or minor (never advisory). Preserve real blockers, all requested verdicts and the original review criteria. Do not use markdown.";

const CHECK_RUN_TIMEOUT_MS = 30 * 60_000;
const MAX_CHECK_OUTPUT = 64 * 1024;

/** Runs a declared check like `git_integrate` runs its checks: screened by the command guard, in its own process group. */
export async function runDeclaredCheck({ command, cwd, checkBinding }: DeclaredCheck, signal: AbortSignal, timeoutMs = CHECK_RUN_TIMEOUT_MS): Promise<SessionRun | undefined> {
  const dirs = commandDirs(command, cwd);
  // The guard also admits these per call (one build at a time, a notice before the live server stops): leave them to the Bash tool.
  if (process.platform === "win32" || !dirs || liveRestartTarget(command) !== undefined || isHeavyBuildCommand(command, cwd)
    || matchUserEgoAppCdp(command, readUserEgoDevToolsPort) || matchBlockedCommand(command, { cwd, isSessionRepository: () => true })) return undefined;
  signal.throwIfAborted();
  const startedAt = Date.now();
  const child = spawn("bash", ["-c", command], { cwd, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (chunk: string) => { output = (output + chunk).slice(-MAX_CHECK_OUTPUT); });
  const kill = () => { try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ } };
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
  signal.addEventListener("abort", kill, { once: true });
  try {
    const { promise, resolve: closed, reject } = Promise.withResolvers<number | null>();
    child.once("error", reject).once("close", closed);
    const code = await promise;
    signal.throwIfAborted();
    // The shell may have exited 0 while a child it left behind held the output open until the limit.
    if (timedOut) output += `\nTimed out after ${timeoutMs / 1000} s.`;
    const exitCode = timedOut ? 124 : code ?? 1;
    return { tool: "bash", command, output, exitCode, isError: exitCode !== 0, startedAt, endedAt: Date.now(), dirs, checkBinding };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", kill);
  }
}

async function reviewDeps(ctx: ExtensionContext, signal: AbortSignal): Promise<ReviewDeps> {
  const path = ledgerPath();
  const ledger = createRoutingLedger(path);
  const current = ctx.models.current() ?? ctx.model;
  const sessionId = ctx.sessionManager.getSessionId();
  const parentFile = ctx.agent?.kind === "main" ? ctx.sessionManager.getSessionFile?.() : undefined;
  mkdirSync(snapshotRoot(), { recursive: true, mode: 0o700 });
  chmodSync(snapshotRoot(), 0o700);
  return {
    cwd: ctx.cwd, sessionId, mainModel: current ? `${current.provider}/${current.id}` : undefined,
    isDirectMaker: parentFile ? child => isDirectMaker(getAgentDir(), parentFile, sessionId, child, ctx.cwd) : undefined,
    exec: spawnExec(signal), readAll: () => readCrossReviewRecords(path), append: (record) => ledger.append(record),
    snapshotRoot: snapshotRoot(), reviewLedgerPath: path,
    chooseEffort: judgeLocalEffort,
    complete: (family, prompt, attempt, effort) => completeReviewer(family, prompt, ctx, attempt, { effort }),
    prepareReviewer: async (family, picked) => {
      const { selector, model } = await resolveReviewer(family, ctx);
      const effort = reviewerEffort(model, picked);
      const name = model.provider + "/" + model.id;
      // The configured crossReview*Fallback slot backs up an outage when it is another model of the same family.
      const alternate = await directFallbackModel(ctx, SLOT[family] + "Fallback").catch(() => undefined);
      const approved = alternate ? alternate.provider + "/" + alternate.id : "";
      const backup = alternate && approved !== name && authorFamily(approved) === family ? alternate : undefined;
      return {
        model: name, effort,
        fingerprint: createHash("sha256").update(JSON.stringify([selector, model, effort, backup, FORMAT_RETRY])).digest("hex"),
        complete: (prompt, attempt, _deadline, correctFormat) => callReviewer(family, prompt, ctx, attempt, model, effort,
          correctFormat ? { system: FORMAT_RETRY } : undefined),
        ...(backup ? { backup: { model: approved, complete: (prompt: string, attempt: AbortSignal) =>
          callReviewer(family, prompt, ctx, attempt, backup, reviewerEffort(backup, picked)) } } : {}),
      };
    },
  };
}

const { noticePrefixes } = parseAutoEffortConfig(undefined);

function collectReviewRequest(branch: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>, maker: boolean) {
  const messages: string[] = [];
  for (const entry of branch) {
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const message = entry.message;
    if (message.synthetic || "customType" in message) continue;
    // Core dispatches the first Maker assignment as an agent-attributed user message, not a steer.
    if (message.attribution === "agent" && !(maker && messages.length === 0 && !message.steering && !message.parentIrc)) continue;
    const text = messageText(message);
    const trimmed = text.trim();
    if (!trimmed || noticePrefixes.some((prefix) => trimmed.startsWith(prefix)) || /^<system-reminder(?:\s[^>]*)?>[\s\S]*<\/system-reminder>$/.test(trimmed)) continue;
    messages.push(text);
  }
  return { messages };
}

/** User-authored messages of this session with their times, for the capExtension grant: agent, IRC, synthetic, custom and notice text never count. */
function collectUserMessages(ctx: ExtensionContext): { text: string; at: number }[] {
  const out: { text: string; at: number }[] = [];
  for (const entry of ctx.sessionManager?.getBranch?.() ?? []) {
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const message = entry.message;
    if (message.synthetic || "customType" in message || message.attribution === "agent" || message.parentIrc || !Number.isSafeInteger(message.timestamp)) continue;
    const text = messageText(message).trim();
    if (!text || noticePrefixes.some((prefix) => text.startsWith(prefix)) || /^<system-reminder(?:\s[^>]*)?>[\s\S]*<\/system-reminder>$/.test(text)) continue;
    out.push({ text, at: message.timestamp });
  }
  return out;
}

async function* jsonLines(path: string): AsyncGenerator<string> {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await file.stat()).isFile()) throw new Error("Not a regular JSONL file");
    const stream = file.createReadStream({ autoClose: false });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      yield* lines;
    } finally {
      lines.close();
      stream.destroy();
    }
  } finally {
    await file.close();
  }
}

/** Find session files once per review, only below the shared artifacts directory. */
async function childTranscripts(dir: string, agents: ReadonlySet<string>, maxDepth = 4): Promise<Map<string, string | null>> {
  const found = new Map<string, string | null>();
  const walk = async (folder: string, depth: number) => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const agent = entry.name.slice(0, -6);
        if (!agents.has(agent)) continue;
        // Prefer the ordinary direct layout; nested duplicates have no unambiguous writer.
        if (depth === 0) found.set(agent, path);
        else if (!found.has(agent)) found.set(agent, path);
        else if (found.get(agent) !== join(dir, entry.name)) found.set(agent, null);
      } else if (depth < maxDepth && entry.isDirectory() && entry.name !== "blobs") {
        await walk(path, depth + 1);
      }
    }
  };
  await walk(dir, 0);
  return found;
}

async function journalAuthors(dir: string, matches: (path?: string) => boolean, authors: Set<string>): Promise<boolean> {
  const changes = new Map<string, number[]>();
  let unresolved = false;
  try {
    for await (const line of jsonLines(join(dir, "changes.jsonl"))) {
      if (!line.trim()) continue;
      let entry: { type?: unknown; path?: unknown; agent?: unknown; at?: unknown } | null;
      try { entry = JSON.parse(line); } catch {
        const quotedPath = /"path"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(line)?.[1];
        let path: string | undefined;
        try { if (quotedPath) path = JSON.parse(quotedPath); } catch { /* no reliable path */ }
        if (!path || matches(path)) unresolved = true;
        continue;
      }
      if (entry?.type !== "change") continue;
      if (typeof entry.path !== "string" || !entry.path) { unresolved = true; continue; }
      if (!matches(entry.path)) continue;
      if (typeof entry.agent !== "string" || !entry.agent || typeof entry.at !== "number" || !Number.isFinite(entry.at)) {
        unresolved = true;
        continue;
      }
      const agent = /^Main(?:#\d+)?$/.test(entry.agent) ? "" : entry.agent;
      const times = changes.get(agent);
      if (times) times.push(entry.at); else changes.set(agent, [entry.at]);
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT" || changes.size !== 0 || unresolved;
  }
  if (changes.size === 0) return unresolved;
  const children = new Set([...changes.keys()].filter(Boolean));
  let transcripts = new Map<string, string | null>();
  try { if (children.size) transcripts = await childTranscripts(dir, children); } catch { unresolved = true; }
  for (const [agent, times] of changes) {
    const path = agent ? transcripts.get(agent) : `${dir}.jsonl`;
    if (!path) { unresolved = true; continue; }
    const models: { at: number; author: string }[] = [];
    try {
      for await (const line of jsonLines(path)) {
        if (!/"role"\s*:\s*"assistant"/.test(line)) continue;
        const entry = JSON.parse(line) as { type?: string; timestamp?: string; message?: { role?: string; provider?: string; model?: string } } | null;
        const message = entry?.message;
        if (entry?.type !== "message" || message?.role !== "assistant" || !message.provider || !message.model) continue;
        const at = Date.parse(entry.timestamp ?? "");
        if (Number.isFinite(at)) models.push({ at, author: `${message.provider}/${message.model}` });
        else unresolved = true;
      }
    } catch { unresolved = true; }
    models.sort((a, b) => a.at - b.at);
    times.sort((a, b) => a - b);
    let index = 0;
    for (const at of times) {
      while (index < models.length && models[index]!.at <= at) index++;
      if (index) authors.add(models[index - 1]!.author);
      else unresolved = true;
    }
  }
  return unresolved;
}

/** A dispatch, a tool request, or a rejected edit is not authorship. Join the actual assistant turn
 * to the host's successful file result; never parse the human-readable output or patch body. */
async function observedAuthors(ctx: ExtensionContext, wanted: ReadonlySet<string>): Promise<{ authors: string[]; unresolved: boolean }> {
  const pending = new Map<string, { tool: string; author: string }>();
  const authors = new Set<string>();
  const canonical = new Map<string, string | null>();
  const real = (path: string) => {
    if (!canonical.has(path)) {
      try { canonical.set(path, realpathSync.native(path)); } catch { canonical.set(path, null); }
    }
    return canonical.get(path) ?? null;
  };
  const identities = new Set([...wanted].map(real));
  const matches = (path?: string) => {
    if (typeof path !== "string" || !path) return false;
    const absolute = resolve(ctx.cwd, path);
    if (wanted.has(absolute)) return true;
    const current = real(absolute);
    // A missing path or a historical alias with a different current referent cannot rule out authorship.
    return !current || identities.has(null) || identities.has(current) || current !== absolute;
  };
  for (const entry of ctx.sessionManager?.getBranch?.() ?? []) {
    if (entry.type !== "message") continue;
    const msg = entry.message;
    if (msg.role === "assistant" && msg.provider && msg.model) {
      for (const part of msg.content) if (part.type === "toolCall" && (part.name === "edit" || part.name === "write"))
        pending.set(part.id, { tool: part.name, author: `${msg.provider}/${msg.model}` });
    } else if (msg.role === "toolResult") {
      const call = pending.get(msg.toolCallId);
      pending.delete(msg.toolCallId);
      if (!call || call.tool !== msg.toolName || msg.isError !== false || !msg.details) continue;
      type FileResult = { path?: string; sourcePath?: string; diff?: string; isError?: boolean; op?: string };
      const details = msg.details as FileResult & { perFileResults?: FileResult[]; resolvedPath?: string; touchesNoFiles?: boolean };
      if (call.tool === "write" ? !details.touchesNoFiles && matches(details.resolvedPath)
        : (details.perFileResults ?? [details]).some((file) => !file.isError && (file.diff || file.op === "create" || file.op === "delete" || file.sourcePath) && (matches(file.path) || matches(file.sourcePath)))) authors.add(call.author);
    }
  }
  const dir = ctx.sessionManager?.getArtifactsDir?.();
  const unresolved = dir ? await journalAuthors(dir, matches, authors) : false;
  return { authors: [...authors], unresolved };
}

/** bash 실행이 도는 실제 디렉터리(시작 cwd와 cd·-C 대상)를 실행할 때 잡아 두는 세션 항목. 나중에 바뀐 링크가 판정을 바꾸지 못한다. */
export const RUN_DIRS_ENTRY = "cross-review-run-dirs";
/** 전체 sha를 적은 bash 실행의 시작·끝 체크아웃 상태(phase start|end). 기준 실행 증명은 이 기록만 쓴다. */
export const RUN_CHECKOUTS_ENTRY = "cross-review-run-checkouts";

/**
 * 이 세션 branch에서 하네스가 기록한 bash·eval 실행(명령, 종료 코드, 출력, 시작 시각, 실행 디렉터리). reviewer가 저자에게 같은 실행을 다시 요구하지 않도록
 * 1라운드에 넘긴다. 시작 시각은 tool_execution_start 기록, 없으면 호출을 담은 assistant 항목이 끝난 시각(도구는 그 뒤에 시작한다)이다.
 * 실행 디렉터리는 실행을 시작할 때 잡은 RUN_DIRS_ENTRY 기록에서만 읽는다(지금 경로를 다시 풀면 그 사이 바뀐 링크가 판정을 바꾼다).
 */
export const GATE_CHECK_RECEIPT = "cuelo-agy-gate/check-result-v1";

function gateRuns(entries: readonly unknown[], sessionId: string, root: string): SessionRun[] {
  const runs: SessionRun[] = [];
  for (const value of entries) {
    const entry = value as { type?: string; customType?: string; data?: Record<string, unknown>; timestamp?: string };
    if (entry?.type !== "custom" || entry.customType !== GATE_CHECK_RECEIPT) continue;
    const d = entry.data;
    if (!d || !sessionId || d.sessionId !== sessionId || d.cwd !== root || typeof d.toolCallId !== "string" || !d.toolCallId ||
        typeof d.command !== "string" || d.cancelled !== false || typeof d.exitCode !== "number" || !Number.isInteger(d.exitCode) ||
        typeof d.startedAt !== "number" || typeof d.endedAt !== "number" || !Number.isSafeInteger(d.startedAt) ||
        !Number.isSafeInteger(d.endedAt) || d.startedAt > d.endedAt || !(d.endedAt <= Date.parse(entry.timestamp ?? ""))) continue;
    const dirs = commandDirs(d.command, root);
    if (!dirs || dirs.some(dir => dir !== root)) continue;
    runs.push({ tool: "bash", command: d.command, output: "", isError: d.exitCode !== 0, exitCode: d.exitCode, startedAt: d.startedAt, endedAt: d.endedAt, dirs });
  }
  return runs;
}

/** A declared check this tool ran itself. Pass or fail, it stays in the session, so a failed one is not tried again on the same content. */
export const OWN_CHECK_ENTRY = "cross-review-own-check";

// The errexit-reset plugin puts `set +e` in front of a call (after a leading cd). It changes neither what runs nor the exit code of a check.
const ERREXIT_PREFIX = /^(cd [^\s&|;<>()]+[ \t]*&&[ \t]*)?set \+e ?(?:;|&&) /;

export function collectSessionRuns(entries: readonly unknown[]): SessionRun[] {
  const calls = new Map<string, { tool: SessionRun["tool"]; command: string; at?: number }>();
  const started = new Map<string, number>();
  const dirsOf = new Map<string, string[]>();
  const checkoutsOf = new Map<string, { start?: Record<string, RunCheckout>; end?: Record<string, RunCheckout> }>();
  const jobRuns = new Map<string, number>();
  const runs: SessionRun[] = [];
  for (const raw of entries) {
    const entry = raw as { type?: string; customType?: string; data?: { toolCallId?: unknown; startedAt?: unknown; dirs?: unknown }; timestamp?: unknown; message?: { role?: string; content?: unknown; toolCallId?: string; timestamp?: unknown; isError?: boolean; details?: { exitCode?: unknown; cancelled?: unknown; jobId?: unknown } } };
    if (entry.type === "custom" && entry.customType === "tool_execution_start" && typeof entry.data?.toolCallId === "string") {
      const at = Date.parse(String(entry.data.startedAt));
      if (Number.isFinite(at)) started.set(entry.data.toolCallId, at);
      continue;
    }
    if (entry.type === "custom" && entry.customType === RUN_DIRS_ENTRY && typeof entry.data?.toolCallId === "string") {
      const dirs = entry.data.dirs;
      if (Array.isArray(dirs) && dirs.length > 0 && dirs.every((dir) => typeof dir === "string")) dirsOf.set(entry.data.toolCallId, dirs);
      continue;
    }
    if (entry.type === "custom" && entry.customType === RUN_CHECKOUTS_ENTRY && typeof entry.data?.toolCallId === "string") {
      const { phase, checkouts } = entry.data as { phase?: unknown; checkouts?: unknown };
      if ((phase === "start" || phase === "end") && checkouts && typeof checkouts === "object") {
        const known = checkoutsOf.get(entry.data.toolCallId) ?? {};
        known[phase] = checkouts as Record<string, RunCheckout>;
        checkoutsOf.set(entry.data.toolCallId, known);
      }
      continue;
    }
    if (entry.type === "custom" && entry.customType === OWN_CHECK_ENTRY && entry.data) {
      runs.push(entry.data as unknown as SessionRun);
      continue;
    }
    // A bash call that moved to the background reports its exit code later: the job delivery (async-result, keyed by
    // jobId, finished when delivered) or a wait snapshot (keyed by id, finished at its settledAtMs).
    const delivery = entry.type === "custom_message" && entry.customType === "async-result";
    const completed = delivery
      ? (entry as { details?: { jobs?: unknown } }).details?.jobs
      : entry.type === "message" && entry.message?.role === "toolResult" && (entry.message as { toolName?: string }).toolName === "wait"
        ? (entry.message.details as { jobs?: unknown } | undefined)?.jobs
        : undefined;
    if (Array.isArray(completed)) {
      for (const value of completed) {
        if (!value || typeof value !== "object") continue;
        const job = value as { jobId?: unknown; id?: unknown; type?: unknown; status?: unknown; exitCode?: unknown; settledAtMs?: unknown };
        const id = delivery ? job.jobId : job.id;
        const index = typeof id === "string" ? jobRuns.get(id) : undefined;
        if (index === undefined || job.type !== "bash" || job.status !== "completed" || !Number.isInteger(job.exitCode)) continue;
        const run = runs[index]!;
        if (run.exitCode !== undefined || run.cancelled) continue;
        const endedAt = delivery ? Date.parse(String(entry.timestamp)) : Number.isSafeInteger(job.settledAtMs) ? job.settledAtMs as number : Number.NaN;
        if (!Number.isFinite(endedAt)) continue;
        runs[index] = { ...run, exitCode: job.exitCode as number, isError: job.exitCode !== 0, endedAt };
      }
      if (delivery) continue;
    }
    const message = entry.type === "message" ? entry.message : undefined;
    if (message?.role === "assistant" && Array.isArray(message.content)) {
      const at = Date.parse(String(entry.timestamp));
      for (const part of message.content as { type?: string; id?: string; name?: string; arguments?: { command?: unknown; code?: unknown } }[]) {
        if (part.type !== "toolCall" || typeof part.id !== "string" || (part.name !== "bash" && part.name !== "eval")) continue;
        const command = part.name === "bash" ? part.arguments?.command : part.arguments?.code;
        if (typeof command === "string") calls.set(part.id, { tool: part.name, command: part.name === "bash" ? command.replace(ERREXIT_PREFIX, "$1") : command, ...(Number.isFinite(at) ? { at } : {}) });
      }
    } else if (message?.role === "toolResult" && typeof message.toolCallId === "string") {
      const call = calls.get(message.toolCallId);
      if (!call) continue;
      const exitCode = message.details?.exitCode;
      const startedAt = started.get(message.toolCallId) ?? call.at;
      // The core timestamps completion before flushing result messages in invocation order.
      const endedAt = typeof message.timestamp === "number" && Number.isSafeInteger(message.timestamp) ? message.timestamp : undefined;
      const dirs = call.tool === "bash" ? dirsOf.get(message.toolCallId) : undefined;
      const states = call.tool === "bash" ? checkoutsOf.get(message.toolCallId) : undefined;
      const jobId = (message.details as { async?: { jobId?: unknown } } | undefined)?.async?.jobId;
      if (call.tool === "bash" && typeof jobId === "string") jobRuns.set(jobId, runs.length);
      runs.push({
        tool: call.tool, command: call.command, isError: message.isError === true, output: messageText(message as Parameters<typeof messageText>[0]),
        ...(typeof exitCode === "number" && !message.details?.jobId && endedAt !== undefined ? { exitCode } : {}),
        ...(startedAt !== undefined ? { startedAt } : {}), ...(endedAt !== undefined ? { endedAt } : {}),
        ...(message.details?.cancelled === true ? { cancelled: true } : {}), ...(dirs ? { dirs } : {}),
        ...(states?.start ? { checkouts: { start: states.start, ...(states.end ? { end: states.end } : {}) } } : {}),
      });
    }
  }
  return runs;
}

export interface CrossReviewParams {
  action: string;
  files?: string[];
  acceptance?: string;
  authors?: string[];
  highRisk?: boolean;
  previousReviewId?: string;
  base?: string;
  inputs?: string[];
  references?: string[];
  probeResults?: { findingId: string; command: string; exitCode: number; output: string; baseline?: { revision: string; command: string; exitCode: number; output: string }; platform?: string }[];
  verifyFixes?: boolean;
  reviewId?: string;
  resolutions?: { id: string; status: string; evidence: string }[];
  unreviewedAcknowledgements?: { path: string; evidence: string }[];
  checks?: string[];
  supersedes?: { reviewId: string; reason: string }[];
  acceptedLimits?: string[];
  capExtension?: { reason: string; userQuote: string };
  mainAcceptance?: boolean;
}

function assertMainReviewOwnership(ctx: ExtensionContext, root: string, paths: ReadonlySet<string>): void {
  const id = ctx.agent.id;
  const ownerView = id ? writerOwnersOf(id) : undefined;
  if (!ownerView?.cwd) return;
  const base = realpathSync(ownerView.cwd);
  const checkout = realpathSync(root);
  const outside = (path: string) => path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path);
  if (outside(relative(checkout, base))) return;
  const targets = [...paths].map((path) => relative(base, join(checkout, path))).filter((path) => !outside(path));
  if (!targets.length) return;
  const conflict = decideOwnerWrite(ownerView, null, targets)?.conflict;
  if (conflict) {
    throw new CrossReviewRefusal(
      `[Thin Main] ${JSON.stringify(conflict.path)} belongs to active shared Maker ${JSON.stringify(conflict.owner)}. ` +
      "No reviewer was called. Tell that Maker to run its own cross_review review, explicitly reversing any earlier instruction not to review, " +
      "and resolve the reviewId it reports; or send it the line REVIEW: main and review after it finishes. To review Main's own changes now, list only files outside the active Maker's scope.",
    );
  }
}

/** 진행 알림을 받는 도구 update 콜백(core의 onUpdate와 같은 모양). review는 reviewer 상태를 보낸다. */
export type CrossReviewUpdate = (partial: { content: { type: "text"; text: string }[]; details: { progress: ReviewProgress } }) => void;

export async function executeCrossReview(
  params: CrossReviewParams, ctx: ExtensionContext, signal: AbortSignal,
  makeDeps: (ctx: ExtensionContext, signal: AbortSignal) => ReviewDeps | Promise<ReviewDeps> = reviewDeps,
  onUpdate?: CrossReviewUpdate,
  gateSessionId?: string,
): Promise<ReviewResult | ResolveResult> {
  const sub = ctx.agent?.kind === "sub";
  if (sub && params.action === "resolve") throw new CrossReviewRefusal("cross_review resolve is Main-only: the pass git_finalize trusts is recorded only by Main. Report the reviewId chain with a proposed status (fixed|refuted|limit|preexisting|platform) and evidence for every finding; Main checks it and resolves the chain.");
  // Like crossReviewWaiver, the user's approval of the one extension is evidenced by the recorded reason (user decision 2026-12-05: no confirmation dialogs).
  if (sub && params.capExtension !== undefined) throw new CrossReviewRefusal("capExtension refused: only Main may pass it, and only after the user approved the one extension review. Report the capped chain to Main. Nothing was spent.");
  // subagent 세션에서 "main"은 Main이 아니라 이 child의 현재 모델로 풀리므로 뜻이 모호하다. 저자 selector를 직접 받는다.
  if (sub && params.action === "review" && (params.authors ?? []).some((author) => author.trim().toLowerCase() === "main")) {
    throw new CrossReviewRefusal("authors \"main\" is ambiguous in a subagent session; pass your own model selector (the provider/model you run as, e.g. anthropic/claude-sonnet-...) instead.");
  }
  // subagent 세션의 1회차는 선언한 저자를 그대로 믿지 않는다: 자기 계열 저자를 빼고 다른 계열만 적으면 같은 계열
  // reviewer가 붙어 교차검증이 무너진다. 후속 라운드의 reviewer 계열은 1회차에서 정해지므로 1회차만 본다.
  if (sub && params.action === "review" && !params.previousReviewId) {
    const current = ctx.models?.current?.() ?? ctx.model;
    if (!current) throw new CrossReviewRefusal("This subagent session's own model could not be resolved, so the declared authors cannot be checked against it; refusing rather than guessing.");
    const own = `${current.provider}/${current.id}`;
    const family = authorFamily(own);
    if (!(params.authors ?? []).some((author) => author.trim() !== "" && authorFamily(author.trim()) === family)) {
      throw new CrossReviewRefusal(`authors must include this session's own model: it runs ${own} (${family} family), but authors ${JSON.stringify(params.authors ?? [])} list no ${family} model. List your own model selector so the reviewer is the other family.`);
    }
  }
  const made = await makeDeps(ctx, signal);
  // reviewer 시작·끝을 도구의 진행 채널로 알린다. runReview는 결과를 돌려준 뒤에는 부르지 않는다.
  const deps: ReviewDeps = onUpdate ? { ...made, onProgress: (progress) => onUpdate({ content: [{ type: "text", text: progress.text }], details: { progress } }) } : made;
  if (params.action === "review") {
    if (params.mainAcceptance !== undefined) throw new CrossReviewRefusal("mainAcceptance is a resolve-only option.");
    const branch = ctx.sessionManager?.getBranch?.() ?? [];
    const input: ReviewInput = {
      files: params.files ?? [], acceptance: params.acceptance ?? "", authors: params.authors ?? [],
      highRisk: params.highRisk, previousReviewId: params.previousReviewId, base: params.base, inputs: params.inputs, references: params.references, probeResults: params.probeResults, maker: sub,
      verifyFixes: params.verifyFixes, resolutions: params.resolutions,
      // Round-one retries read the current branch. A changed request changes the
      // exact batch prompts, so no reviewer answer from the old branch is reused.
      userRequest: !params.previousReviewId || deps.readAll().some((row) => row.type === "cross-review" && row.reviewId === params.previousReviewId && !row.passable && row.round === 1)
        ? collectReviewRequest(branch, sub) : undefined,
      sessionRuns: collectSessionRuns(branch), checks: params.checks, supersedes: params.supersedes,
      acceptedLimits: params.acceptedLimits, capExtension: params.capExtension, userMessages: collectUserMessages(ctx),
    };
    return runReview(input, {
      ...deps, observedAuthors: (paths) => observedAuthors(ctx, paths),
      ...(ctx.agent?.kind === "main" ? { assertReviewScope: (root, paths) => assertMainReviewOwnership(ctx, root, paths) } : {}),
      promptEntries: branch.length,
      // A sibling Bash check may finish while the reviewers are answering. Never borrow another branch's result.
      completedRuns: () => {
        const anchor = branch.at(-1)?.id;
        const manager = ctx.sessionManager;
        if (!anchor || manager.getSessionId() !== deps.sessionId || manager.getLeafId() === anchor) return;
        const current = manager.getBranch();
        if (current.length > branch.length && current[branch.length - 1]?.id === anchor) return collectSessionRuns(current);
      },
      promptAt: (entries, before) => {
        // Older attempts didn't store the branch boundary. The full prompt digest must still match.
        const original = entries === undefined ? branch.filter(e => Date.parse(e.timestamp) < before) : branch.slice(0, entries);
        return { request: collectReviewRequest(original, sub), runs: collectSessionRuns(original) };
      },
      confirmRecovery: ctx.agent?.kind === "main" && ctx.hasUI && ctx.ui?.select ? async (id, failures) => {
        const active = () => ctx.agent?.kind === "main" && ctx.hasUI && ctx.sessionManager.getSessionId() === deps.sessionId;
        if (!active()) return false;
        // The terminal's confirm dialog puts Yes first. Put refusal first on every host instead.
        const grant = "실패한 호출만 1회 재시도";
        const answer = await ctx.ui.select(`검토 ${id} · ${failures}\n같은 내용으로 한 번 더 요청할까? 검토 통과나 게시 승인은 아니야.`, ["거부", grant], { signal });
        return answer === grant && active();
      } : undefined,
    }, signal);
  }
  if (params.action === "resolve") {
    // Models fill unused options with false or blanks. Those request nothing here, so only a real value is refused.
    if (params.verifyFixes) throw new CrossReviewRefusal("verifyFixes is a review-only option.");
    if (params.acceptedLimits?.length || params.capExtension?.reason.trim() || params.capExtension?.userQuote.trim()) throw new CrossReviewRefusal("acceptedLimits and capExtension are review-only options.");
    if (!params.reviewId) throw new Error("resolve requires reviewId.");
    const branch = ctx.sessionManager?.getBranch?.() ?? [];
    const review = gateSessionId && gateSessionId === deps.sessionId
      ? deps.readAll().find(record => record.type === "cross-review" && record.reviewId === params.reviewId) : undefined;
    const input: ResolveInput = {
      reviewId: params.reviewId, resolutions: params.resolutions ?? [], unreviewedAcknowledgements: params.unreviewedAcknowledgements, mainAcceptance: params.mainAcceptance === true,
      checks: params.checks, sessionRuns: [...collectSessionRuns(branch), ...(review?.type === "cross-review" && review.root === ctx.cwd
        ? gateRuns(branch, deps.sessionId, review.root) : [])],
    };
    return runResolve(input, deps);
  }
  const round = typeof params.action === "string" && ["initial", "delta", "probe"].includes(params.action);
  throw new Error(round
    ? `${JSON.stringify(params.action)} is a review round, not an action: call action "review" (initial: files, acceptance, authors; delta: previousReviewId; probe: previousReviewId and probeResults).`
    : `Unknown action ${JSON.stringify(params.action)}; use "review" or "resolve".`);
}

export default function crossReview(pi: ExtensionAPI): void {
  registerCrossReview(pi);
}

/** Supplied by the embedding host when it creates its gate session, never read from the transcript. */
export function gateReviewExtension(sessionId: string) {
  return (pi: ExtensionAPI) => registerCrossReview(pi, sessionId);
}

/**
 * What the model reads. `details` and the ledger keep the whole result; the text leaves out what the caller sent or an earlier round already
 * said: bound file blobs, its own checks, limits and evidence, and the verdicts of a closed chain. Four fifths of a passing resolve were such
 * blobs and verdicts.
 */
export function resultText(result: ReviewResult | ResolveResult): string {
  const shown = "pass" in result ? {
    ...result, files: result.files.length, inputs: result.inputs?.length, acknowledgedUnreviewed: undefined,
    verdicts: result.pass ? undefined : result.verdicts && Object.fromEntries(result.verdicts.map(({ id, verdict }) => [id, verdict])),
    acceptanceRun: result.acceptanceRun && { ...result.acceptanceRun, command: undefined },
  } : {
    ...result, parts: result.parts.filter(({ status }) => status !== "ok"),
    findings: result.findings.map((finding) => ({ ...finding, reviewer: undefined })),
    verdicts: result.verdicts?.map((verdict) => ({ ...verdict, reviewer: undefined })),
    // A declared check is repeated only while none has passed on this content.
    checks: result.acceptanceRuns?.length ? undefined : result.checks,
    acceptanceRuns: result.acceptanceRuns?.map(({ startedAt }) => startedAt),
    acceptedLimits: result.acceptedLimitsChanged && result.acceptedLimits,
    references: result.references.filter(({ redacted }) => redacted), inputs: result.inputs?.filter(({ redacted }) => redacted),
  };
  return JSON.stringify(shown, (key, value) => Array.isArray(value) && value.length === 0 && key !== "findings" && key !== "open" ? undefined : value, 2);
}

function registerCrossReview(pi: ExtensionAPI, gateSessionId?: string): void {
  // check 실행의 증거가 될 수 있도록 bash 실행마다 실제 실행 디렉터리를 시작할 때 세션에 남긴다. 남기지 못한 실행은 증거가 되지 않을 뿐이다.
  // 전체 sha를 적은 실행은 기준 실행 증거가 될 수 있어 실행 디렉터리의 HEAD와 추적 파일 변경 여부를 시작과 끝에 함께 남긴다(디렉터리당 git 2회).
  const shaRuns = new Map<string, string[]>();
  const noteCheckouts = (toolCallId: string, phase: "start" | "end", dirs: readonly string[]) => {
    try { pi.appendEntry(RUN_CHECKOUTS_ENTRY, { toolCallId, phase, checkouts: recordCheckouts("git", dirs) }); } catch { /* 증거가 없을 뿐 실행은 막지 않는다 */ }
  };
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "bash") return;
    const input = (event.input ?? {}) as { command?: unknown; cwd?: unknown };
    if (typeof input.command !== "string") return;
    const dirs = commandDirs(input.command, resolve(ctx.cwd, typeof input.cwd === "string" ? input.cwd : "."));
    if (!dirs) return;
    try { pi.appendEntry(RUN_DIRS_ENTRY, { toolCallId: event.toolCallId, dirs }); } catch { /* 증거가 없을 뿐 실행은 막지 않는다 */ }
    if (!FULL_SHA.test(input.command)) return;
    shaRuns.set(event.toolCallId, dirs);
    noteCheckouts(event.toolCallId, "start", dirs);
  });
  pi.on("tool_result", (event) => {
    const dirs = shaRuns.get(event.toolCallId);
    if (!dirs) return;
    shaRuns.delete(event.toolCallId);
    noteCheckouts(event.toolCallId, "end", dirs);
  });
  const z = pi.zod;
  pi.registerTool({
    name: "cross_review", label: "Cross Review", loadMode: "essential", approval: "read", ...AFTER_CHANGES,
    // 요청마다 실리는 정의라 짧게 둔다(2026-12-11: 0.10.462의 3,027B가 0.10.475에서 4,527B로 늘었다). 필드별 규칙과 한도의 정본은 rule://cross-review-procedure다.
    // 앞부분만 가리킨다. 나머지 절은 재시도, 상한, HOLD처럼 그 상태가 된 뒤에 쓰고, 그때 `nextStep`과 거절문이 할 일을 알려 준다.
    description: "Read rule://cross-review-procedure:1-68 first. review sends cwd-relative files to reviewers: give acceptance, authors, checks run in Bash after edits; tests in files, contracts in inputs, context in references. Continue via previousReviewId. Main-only resolve: reviewId and resolutions[{id,status,evidence}]. Omit unused options. Follow refusal guidance.",
    parameters: z.object({
      action: z.string(),
      files: z.array(z.string()).optional(),
      acceptance: z.string().optional(),
      authors: z.array(z.string()).optional(),
      highRisk: z.boolean().optional(),
      previousReviewId: z.string().optional(),
      base: z.string().optional(),
      inputs: z.array(z.string()).optional(),
      references: z.array(z.string()).optional(),
      probeResults: z.array(z.object({ findingId: z.string(), command: z.string(), exitCode: z.number(), output: z.string(),
        baseline: z.object({ revision: z.string(), command: z.string(), exitCode: z.number(), output: z.string() }).optional(), platform: z.string().optional() })).optional(),
      verifyFixes: z.boolean().nullable().optional().transform(value => value ?? undefined),
      reviewId: z.string().optional(),
      resolutions: z.array(z.object({ id: z.string(), status: z.string(), evidence: z.string() })).optional(),
      unreviewedAcknowledgements: z.array(z.object({ path: z.string(), evidence: z.string() })).optional(),
      checks: z.array(z.string()).optional(),
      supersedes: z.array(z.object({ reviewId: z.string(), reason: z.string() })).optional(),
      acceptedLimits: z.array(z.string()).nullable().optional().transform(value => value ?? undefined),
      capExtension: z.object({ reason: z.string(), userQuote: z.string() }).nullable().optional().transform(value => value ?? undefined),
      mainAcceptance: z.boolean().nullable().optional().transform(value => value ?? undefined).describe("Omit for normal resolve. Only true when HOLD explicitly offers Main takeover after the code review cap."),
    }).refine((params) => !params.verifyFixes || params.action === "review", { message: "verifyFixes is a review-only option.", path: ["verifyFixes"] }) as never,
    async execute(_id, params, signal, onUpdate, ctx) {
      const abort = signal ?? new AbortController().signal;
      try {
        abort.throwIfAborted();
        const makeDeps = async (reviewCtx: ExtensionContext, reviewSignal: AbortSignal): Promise<ReviewDeps> => ({
          ...await reviewDeps(reviewCtx, reviewSignal),
          runCheck: async (check) => {
            const run = await runDeclaredCheck(check, reviewSignal);
            if (run) pi.appendEntry(OWN_CHECK_ENTRY, { ...run, output: run.output.slice(-4_000) });
            return run;
          },
        });
        const result = await executeCrossReview(params as CrossReviewParams, ctx, abort, makeDeps, onUpdate as CrossReviewUpdate | undefined, gateSessionId);
        const text = resultText(result);
        if ("passable" in result ? !result.passable : !!result.unusable) {
          return { content: [{ type: "text", text }], details: result, isError: true as const };
        }
        if ("pass" in result && !result.pass && (result.rejected.length || result.rejectedAcknowledgements?.length || result.unreviewedBlocking?.length || result.acceptanceMissing)) {
          return { content: [{ type: "text", text: `[refused by cross-review] Not executed.\n${text}` }], details: { ...result, refused: { by: "cross-review" } }, isError: false as const };
        }
        return { content: [{ type: "text", text }], details: result };
      } catch (error) {
        if (!(error instanceof CrossReviewRefusal) || abort.aborted) throw error;
        return { content: [{ type: "text", text: `[refused by cross-review] Not executed.\n${error.message}` }], details: { refused: { by: "cross-review" } }, isError: false as const };
      }
    },
  });
}
