import { execFile, spawn } from "node:child_process";
import { statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext, SessionManager } from "@oh-my-pi/pi-coding-agent";
import type {} from "@oh-my-pi/pi-coding-agent/tools/context";
import { JUDGED_EFFORTS, judgeLocalEffort } from "./local-effort";

/**
 * 공식 Antigravity CLI(`agy`)를 headless 하위 프로세스로 한 번 부른다(2026-12-05 사용자 결정, B′). omp 공급자(`antigravity-cli`,
 * `agy acp`)가 아니며 그 공급자는 `disabledProviders`에 남는다. draft, slop 게이트 판정, 발주 전 플래너가 모두 이 함수를 거친다.
 *
 * 호출 형태는 공식 headless 문서의 stdin 형식이다: `agy --input-format stream-json --output-format stream-json`에 프롬프트를 NDJSON
 * user 메시지 한 줄로 넣는다. `-p <prompt>`는 프롬프트를 argv로만 받아(stdin은 읽지 않는다) Linux의 인자 하나 128 KiB 상한에 걸린다.
 * 계정은 호출자가 준 고정 계정과 같은지 실행마다 확인한다. agy는 시작할 때 실행 로그(`--log-file`)에 로그인
 * 줄을 남기고 그 뒤에 stdin의 프롬프트를 읽으므로, 그 줄이 고정 계정을 가리킬 때만 프롬프트를 보낸다. 다른 계정이거나 줄 없이 끝나면 아무것도
 * 보내지 않고 `account`로 돌려주며, 실행 뒤에 로그를 다시 읽어 다른 계정 줄이 생겼으면 답을 버린다. 다른 계정을 한 번 본 프로필은 이
 * 프로세스에서 다시 띄우지 않는다.
 *
 * 고정 계정은 쉼표로 여러 개를 순서대로 줄 수 있다(2026-12-08 사용자 결정: 두 번째 계정 추가). 앞 계정이 사용량 거절(`quota`)이나
 * 인증 거절(`auth`)로 답하지 못하면 같은 호출 안에서 다음 계정으로 한 번씩 더 시도한다. 계정마다 프로필이 따로다: `~/.omp/agent/agy-profiles/<계정>`
 * 폴더가 있으면 그 폴더를 HOME으로 쓰고 시스템 키링을 막아 토큰을 그 폴더의 파일에서만 읽는다(agy는 키링에 계정 하나만 둔다). 폴더가 없으면 첫 계정만
 * agy 기본 로그인을 쓰고, 두 번째 이후 계정은 건너뛴다. 그래서 순서를 바꿔도 각 계정은 자기 로그인을 쓴다.
 * 호출마다 계정당 프로세스 하나, 한 번에 하나만 실행한다. 실패는 던지지 않고 `ok: false`로 돌려주며 호출한 역할이 기존 모델로 대체한다.
 */

export const AGY_SELECTOR_PREFIX = "agy/";
/** `agy models`가 내는 모델 slug의 모양. */
export const AGY_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/**
 * 강도를 로컬 판별기에 맡기는 모델 표기(`agy/gemini-4-neon:auto`). 실행할 때 판별기 강도를 접미사로 붙여 `gemini-4-neon-high`처럼
 * 실제 slug로 바꾼다. 판별기가 꺼져 있거나 쓸 수 없으면 medium이다(2026-12-06 사용자 결정 「그 네온쪽도 판별기따라 추론강도해줬으면좋겠는데」).
 */
export const AGY_AUTO_SUFFIX = ":auto";
/** 설정에 둘 수 있는 agy 모델: 고정 slug 또는 판별기 표기. */
export const AGY_MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]*(?::auto)?$/;
/** 판별기가 읽는 요청 글의 상한. 판별기는 강도만 고르므로 앞부분이면 충분하다. */
const MAX_JUDGED_CHARS = 8_000;
/**
 * Google이 429로 거절하던 정체성 문장들(doc/history/2026/11/26-hikari-429: omp 문장과 Claude Code 문장 모두 거절됐다). 이 문장이 든
 * 프롬프트는 보내지 않는다. 검토 자료·문서·소스가 이 문장을 인용하면(이 파일도 그렇다) 보내기 전에 문장마다 다른 표식으로 가리고, 답에서는
 * 원래 문장으로 되돌린다. 문장과 표식은 조각을 이어 붙여 만든다. 그래야 이 소스를 검토 자료로 보낼 때 표식이 그대로 실리지 않는다.
 */
const REJECTED_IDENTITIES = [
  { head: "You are omp", tail: "'s trusted coding assistant", mask: ["⟦omp", "identity", "sentence⟧"].join("-") },
  { head: "You are Claude Code", tail: ", Anthropic's official CLI for Claude", mask: ["⟦claude", "code", "identity", "sentence⟧"].join("-") },
].map((entry) => ({ ...entry, sentence: entry.head + entry.tail }));

function carriesIdentity(prompt: string): boolean {
  return REJECTED_IDENTITIES.some((entry) => prompt.includes(entry.sentence));
}

type RejectedIdentity = (typeof REJECTED_IDENTITIES)[number];

/**
 * 인용된 정체성 문장을 표식으로 가린 프롬프트와 실제로 가린 문장들. 원래 글에 그 문장의 표식이 이미 있으면 되돌릴 때 구분할 수 없으므로 가리지
 * 않는다. 되돌릴 때는 가린 문장의 표식만 바꾼다. 원래 글에 다른 문장의 표식이 적혀 있으면 그대로 둔다.
 */
function maskIdentity(prompt: string): { prompt: string; masked: RejectedIdentity[] } {
  const quoted = REJECTED_IDENTITIES.filter((entry) => prompt.includes(entry.sentence));
  if (quoted.length === 0 || quoted.some((entry) => prompt.includes(entry.mask))) return { prompt, masked: [] };
  const notes = quoted.map((entry) => `${entry.mask} stands for one literal English sentence in the text above: the words "${entry.head}" immediately followed by "${entry.tail}". Read each ${entry.mask} as that exact text, and write ${entry.mask} wherever you would quote it.`);
  const body = quoted.reduce((text, entry) => text.replaceAll(entry.sentence, entry.mask), prompt);
  return { prompt: `${body}\n\nTransport note: some sentences were replaced only for transport. ${notes.join(" ")}`, masked: quoted };
}

function unmaskIdentity(value: unknown, masked: RejectedIdentity[]): unknown {
  if (typeof value === "string") return masked.reduce((text, entry) => text.replaceAll(entry.mask, entry.sentence), value);
  if (Array.isArray(value)) return value.map((item) => unmaskIdentity(item, masked));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [unmaskIdentity(key, masked) as string, unmaskIdentity(item, masked)]));
  return value;
}

const TEXT_ONLY_DENY = ["read_file(*)", "write_file(*)", "command(*)", "mcp(*)", "read_url(*)", "execute_url(*)", "download_url(*)"];
const PLAN_DENY = ["write_file(*)", "command(*)", "mcp(*)", "read_url(*)", "execute_url(*)", "download_url(*)"];
/** agy가 다른 계정·키·엔드포인트로 가게 하는 변수와 비밀로 보이는 이름은 넘기지 않는다. 키링 접근에 쓰는 세션 변수(DBUS_*, GNOME_KEYRING_*)는 남긴다. */
const DROPPED_ENV = /^(?:GEMINI|GOOGLE|ANTIGRAVITY|AGY|CLOUDSDK)_|(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)$/i;
const QUOTA = /RESOURCE_EXHAUSTED|\b429\b|quota|rate.?limit|too many requests|limit (?:reached|exceeded)/i;
const AUTH = /authentication required|unauthenticated|not (?:signed|logged) in|sign.?in|log.?in required|\b40[13]\b|terms of service|has been disabled/i;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const KILL_GRACE_MS = 2_000;
/** agy가 끝난 뒤에도 출력 파이프를 쥔 자식 프로세스를 기다리는 시간. 지나면 파이프를 닫고 받은 출력으로 판정한다. */
const EXIT_DRAIN_MS = 1_000;
const MAX_DETAIL_CHARS = 400;

/**
 * agy가 실행마다 자기 로그에 남기는 로그인 줄(`server_oauth.go: OAuth: authenticated successfully as <email>`, agy 1.5.25).
 * 이 줄로만 계정을 확인한다. agy 갱신으로 이 줄이 바뀌면 모든 역할이 `account`로 대체되므로 이 패턴을 고쳐야 한다.
 */
const SIGNED_IN = /OAuth: authenticated successfully as (\S+@\S+)/g;
const MAX_LOG_BYTES = 8 * 1024 * 1024;
/**
 * 고정 계정을 담는 config.yml 최상위 키(2026-12-10 P2-3 1단계에서 `modelRoles` 밖으로 옮겼다). 역할이 아니라 계정 주소다. 쉼표로 여러 개면
 * 앞에서부터 쓴다.
 */
export const AGY_ACCOUNT_KEY = "agyAccount";

/** 계정 값의 출처. `legacy`는 SDK가 합친 옛 위치 `modelRoles.agyAccount` 값이고 `legacySource`는 그 값을 낸 층이다. */
export interface AgyAccountSources {
  project: Record<string, unknown>;
  global: Record<string, unknown>;
  legacy?: string;
  legacySource?: string;
}

const account = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined);
const topLevelAccount = (layer: Record<string, unknown>): string | undefined => account(layer[AGY_ACCOUNT_KEY]);
const oldPlaceAccount = (layer: Record<string, unknown>): string | undefined => {
  const roles = layer.modelRoles;
  return roles && typeof roles === "object" ? account((roles as Record<string, unknown>)[AGY_ACCOUNT_KEY]) : undefined;
};

/**
 * 고정 계정 값을 고른다. 층은 예전 `modelRoles` 순서(실행 중 덮어쓰기, 프로젝트, 전역)를 따르고, 한 층 안에서는 최상위 `agyAccount`가
 * 옛 위치 `modelRoles.agyAccount`보다 앞선다. 옛 위치는 갱신을 거치지 않은 프로필(공개 설치, 전화 프로필)을 위해 계속 읽는다.
 * 실행 중 덮어쓰기는 파일 층에 없어서 SDK가 합친 값과 출처로만 알 수 있다. 빈 값은 어느 자리에서든 건너뛴다.
 */
export function pickAgyAccount({ project, global, legacy, legacySource }: AgyAccountSources): string | undefined {
  const merged = account(legacy);
  return (legacySource === "runtime" || legacySource === "overlay" ? merged : undefined)
    ?? topLevelAccount(project) ?? oldPlaceAccount(project)
    ?? topLevelAccount(global) ?? oldPlaceAccount(global)
    ?? merged;
}

/**
 * 세션 설정에서 고정 계정 값을 읽는다. 코어 스키마에 없는 최상위 키라 공개된 두 층(`getProjectSettings`, `getGlobalSettings`)에서 읽고,
 * 옛 위치는 main과 같이 SDK가 합친 역할 값(`getModelRole`)과 그 출처로 읽는다.
 */
export async function agyAccountSetting(cwd: string): Promise<string | undefined> {
  const { findScopedSettings } = await import("@oh-my-pi/pi-coding-agent/config/settings");
  const settings = findScopedSettings(cwd);
  if (!settings) return undefined;
  return pickAgyAccount({
    project: settings.getProjectSettings(),
    global: settings.getGlobalSettings(),
    legacy: settings.getModelRole(AGY_ACCOUNT_KEY),
    legacySource: settings.getModelRoleProvenance(AGY_ACCOUNT_KEY),
  });
}
/** 두 번째 이후 계정의 별도 agy 프로필이 놓이는 폴더. 계정 주소가 하위 폴더 이름이다. */
const PROFILES_DIR = [".omp", "agent", "agy-profiles"];
/** 고정 계정과 다른 로그인 계정을 본 프로필(기본 프로필은 ""). 그 프로필로는 이 프로세스에서 프롬프트를 보내지 않는다. 로그인 줄이 없던 실행은 세우지 않는다. */
const foreignAccountSeen = new Set<string>();
/** 테스트 사이에 위 표시를 지운다. 실제 세션에서는 로그인을 고친 뒤 세션을 다시 시작해야 풀린다. */
export function forgetAgyAccountMismatch(): void {
  foreignAccountSeen.clear();
}

export type AgyUnavailableKind = "missing" | "refused" | "timeout" | "cancelled" | "exit" | "quota" | "auth" | "account" | "empty" | "schema" | "protocol";

interface AgyTiming {
  queueMs?: number;
  attempts: number;
  sends: number;
  inputBytes: number;
  usage?: Record<string, number>;
}

export interface AgyOptions {
  /** `agy models`가 내는 slug(`gemini-4-hydrogen-high`) 또는 판별기 표기(`gemini-4-hydrogen:auto`). selector의 `agy/` 접두는 agySlug가 뗀다. */
  model: string;
  prompt: string;
  /** 판별기 표기일 때 이미 고른 강도(교차 검토는 그 라운드의 판별 강도를 넘긴다). 주면 판별기를 다시 부르지 않는다. */
  effort?: string;
  /** 판별기 표기일 때 판별기가 읽을 요청 글. 비우면 prompt를 읽는다. */
  effortFrom?: string;
  /**
   * 이 실행이 써야 하는 Google 계정. 쉼표로 여러 개를 주면 앞 계정이 사용량·인증 거절일 때 다음 계정으로 넘어간다. 비어 있으면 실행하지 않는다.
   * agy의 실행 로그가 다른 계정을 적었거나 계정을 적지 않았으면 답을 버리고 `account`로 돌려준다.
   */
  account: string | undefined;
  /** "plan"은 읽기 전용 계획 모드(cwd 필수, 읽기 도구 허용). 비우면 도구가 전부 거부된 글 전용 실행이며 빈 임시 폴더에서 돈다. */
  mode?: "plan";
  cwd?: string;
  /** plan 모드에서 읽기를 막을 경로. 쓰기·명령·MCP·URL은 항상 거부한다. */
  denyRead?: readonly string[];
  /** 주면 `--json-schema`로 강제하고 `structured_output`을 json으로 돌려준다. */
  jsonSchema?: Record<string, unknown>;
  timeoutMs: number;
  signal: AbortSignal;
  timing?: AgyTiming;
}

export type AgyResult =
  | { ok: true; model: string; text: string; json?: unknown; durationMs: number }
  | { ok: false; kind: AgyUnavailableKind; message: string; exitCode?: number; durationMs: number };

export type AgyRun = (options: AgyOptions) => Promise<AgyResult>;

/** CLI usage is optional. Keep unreported tokens out of the billed SDK ledger. */
export function journalAgy(ctx: ExtensionContext, purpose: string, run: AgyRun = runAgy): AgyRun {
  const manager = ctx.sessionManager as Partial<SessionManager>;
  const sessionId = manager?.getSessionId?.();
  if (!sessionId || !manager.appendCustomEntry) return run;
  const call = ctx.toolContext?.toolCall;
  const toolCallId = call?.toolCalls[call.index]?.id;
  return async (options) => {
    const timing: AgyTiming = { attempts: 0, sends: 0, inputBytes: 0 };
    const startedAt = Date.now();
    const result = await run({ ...options, timing });
    try {
      if (manager.getSessionId?.() === sessionId) {
        const model = result.ok ? result.model : `${AGY_SELECTOR_PREFIX}${options.model}`;
        manager.appendCustomEntry?.("cuelo-agy-usage", {
          purpose, toolCallId, startedAt, duration: result.durationMs, ...timing,
          model: model.startsWith(AGY_SELECTOR_PREFIX) && AGY_MODEL.test(model.slice(AGY_SELECTOR_PREFIX.length)) ? model : undefined,
          status: result.ok ? "ok" : result.kind,
        });
      }
    } catch { /* Timing must not trigger a second paid call or change an accepted result. */ }
    return result;
  };
}

/** `agy/<model>` selector면 모델 slug를, 아니면 undefined를 돌려준다. 이 형태는 공급자 모델 해석기에 넘기지 않는다. */
export function agySlug(selector: string | undefined): string | undefined {
  const value = selector?.trim();
  return value?.startsWith(AGY_SELECTOR_PREFIX) ? value.slice(AGY_SELECTOR_PREFIX.length) : undefined;
}

/** 판별기 표기에 강도를 붙인 실제 slug. 고정 slug면 그대로다. agy가 받는 강도는 low..xhigh뿐이라 그 밖의 값(off, minimal, max 등)은 가까운 끝으로 맞춘다. */
export function agyModelForEffort(model: string, effort: string): string {
  if (!model.endsWith(AGY_AUTO_SUFFIX)) return model;
  const level = (JUDGED_EFFORTS as readonly string[]).includes(effort) ? effort : effort === "max" ? "xhigh" : "low";
  return `${model.slice(0, -AGY_AUTO_SUFFIX.length)}-${level}`;
}

/** 판별기 표기면 강도를 골라 실제 slug로 바꾼다. 강도는 effort를 먼저 쓰고, 없으면 request로 로컬 판별기를 부르며, 그것도 없으면 medium이다. */
export async function agyEffortSlug(model: string, request: string, effort?: string, judge: (request: string) => Promise<string | undefined> = judgeLocalEffort): Promise<string> {
  if (!model.endsWith(AGY_AUTO_SUFFIX)) return model;
  return agyModelForEffort(model, effort ?? (await judge(request.slice(0, MAX_JUDGED_CHARS)).catch(() => undefined)) ?? "medium");
}

function detail(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= MAX_DETAIL_CHARS ? flat : `${flat.slice(0, MAX_DETAIL_CHARS)}…`;
}

function field(value: unknown, name: string): unknown {
  return value && typeof value === "object" ? (value as Record<string, unknown>)[name] : undefined;
}

/** 계정의 별도 프로필 폴더. 없으면 agy 기본 로그인을 쓴다. */
function profileFor(account: string): string | undefined {
  const dir = join(process.env.HOME || homedir(), ...PROFILES_DIR, account);
  try {
    return statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? dir : undefined;
  } catch {
    // An unreadable profiles folder is no profile: the first account keeps its default login.
    return undefined;
  }
}

function childEnv(profile: string | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) if (!DROPPED_ENV.test(name)) env[name] = value;
  if (profile !== undefined) {
    env.HOME = profile;
    // A reachable session bus lets agy load the default login's token from the system keyring; this address never connects, so it reads the profile's file.
    env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${join(profile, ".no-keyring")}`;
  }
  return env;
}

function settingsFor(options: AgyOptions): string {
  return JSON.stringify(options.mode === "plan"
    ? { toolPermission: "request-review", permissions: { deny: [...PLAN_DENY, ...(options.denyRead ?? []).map((path) => `read_file(${path})`)] } }
    : { agentMode: "", toolPermission: "strict", permissions: { deny: TEXT_ONLY_DENY } });
}

/** 이 실행의 로그가 적은 로그인 계정들(소문자). 로그의 다른 내용은 읽어 내지 않는다. */
async function signedInAccounts(logPath: string): Promise<string[]> {
  let text = "";
  try {
    const file = Bun.file(logPath);
    text = await file.slice(0, Math.min(file.size, MAX_LOG_BYTES)).text();
  } catch { /* 로그가 없으면 계정을 모른다 */ }
  return [...new Set([...text.matchAll(SIGNED_IN)].map((match) => match[1]!.toLowerCase()))];
}

interface Exit { code: number | null; stdout: string; stderr: string; startError?: NodeJS.ErrnoException; stopped?: "timeout" | "cancelled" | "overflow" }

function abortKind(signal: AbortSignal): "timeout" | "cancelled" {
  return signal.reason instanceof DOMException && signal.reason.name === "TimeoutError" ? "timeout" : "cancelled";
}

/**
 * exit는 호출자에게 줄 결과, gone은 agy 프로세스가 실제로 끝난 때다. 다음 실행은 gone 뒤에만 시작한다. 프롬프트는 send로만 들어가고
 * 그 전에는 stdin이 열린 채로 있다. stop은 프롬프트를 보내지 않은 채 프로세스를 끝낸다.
 */
interface Spawned { exit: Promise<Exit>; gone: Promise<void>; send(input: string): void; stop(): void }

function spawnAgy(args: string[], cwd: string, signal: AbortSignal, timeoutMs: number, profile: string | undefined): Spawned {
  // An abort that arrived while this call was being prepared must not start agy at all.
  if (signal.aborted) return { exit: Promise.resolve({ code: null, stdout: "", stderr: "", stopped: abortKind(signal) }), gone: Promise.resolve(), send: () => {}, stop: () => {} };
  const win = process.platform === "win32";
  const { promise, resolve } = Promise.withResolvers<Exit>();
  const { promise: gone, resolve: left } = Promise.withResolvers<void>();
  const child = spawn(process.env.CUELO_AGY_BIN?.trim() || "agy", args, { cwd, env: childEnv(profile), stdio: ["pipe", "pipe", "pipe"], detached: !win, windowsHide: true });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  let bytes = 0;
  let stopped: Exit["stopped"];
  let settled = false;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const signalTree = (name: NodeJS.Signals) => {
    const pid = child.pid;
    // The numeric process group is only ours while its leader is still our live child.
    if (!pid || child.exitCode !== null || child.signalCode !== null) return;
    if (win) { execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 5_000 }, (error) => { if (error) child.kill("SIGKILL"); }); return; }
    try { process.kill(-pid, name); } catch { child.kill(name); }
  };
  const onAbort = () => stop(abortKind(signal));
  const finish = (exit: Omit<Exit, "stdout" | "stderr" | "stopped">) => {
    if (settled) return;
    settled = true;
    for (const timer of timers) clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    // A descendant that outlived agy may still hold these pipes; the result never waits for it.
    child.stdout.destroy();
    child.stderr.destroy();
    resolve({ ...exit, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), stopped });
  };
  function stop(reason: NonNullable<Exit["stopped"]>): void {
    if (stopped || settled) return;
    stopped = reason;
    signalTree("SIGTERM");
    timers.push(setTimeout(() => signalTree("SIGKILL"), KILL_GRACE_MS));
    // Whatever the process tree does, the caller has its answer shortly after the kill grace. The turn stays held until the process is gone.
    timers.push(setTimeout(() => finish({ code: child.exitCode }), KILL_GRACE_MS + EXIT_DRAIN_MS));
  }
  timers.push(setTimeout(() => stop("timeout"), timeoutMs));
  signal.addEventListener("abort", onAbort, { once: true });
  // Only a failed start means there is no process. A later error (a kill that failed) leaves the child alive: the turn stays held until exit or close.
  child.on("error", (error) => { if (child.pid === undefined) { left(); finish({ code: null, startError: error }); } });
  child.once("close", (code) => { left(); finish({ code }); });
  child.once("exit", (code) => { left(); if (!settled) timers.push(setTimeout(() => finish({ code }), EXIT_DRAIN_MS)); });
  child.stdout.on("data", (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > MAX_OUTPUT_BYTES) stop("overflow"); else out.push(chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => { if (err.length < 64) err.push(chunk); });
  // 일찍 끝난 프로세스의 EPIPE는 종료 코드가 말한다.
  child.stdin.on("error", () => undefined);
  if (signal.aborted) onAbort();
  return { exit: promise, gone, send: (input) => { child.stdin.end(input); }, stop: () => stop("cancelled") };
}

const SIGN_IN_POLL_MS = 50;
/** agy가 로그인 줄을 적을 때까지 기다리는 상한. 2026-12-06 실측에서 agy 1.5.25는 시작 1초 안에 적었다. */
const SIGN_IN_WAIT_MS = 20_000;

/** agy가 프롬프트를 읽기 전에 로그에 적은 로그인 계정. 상한 안에 적지 않았거나 그 전에 끝나면 빈 목록이다. */
async function accountsBeforeSend(logPath: string, exit: Promise<Exit>): Promise<string[]> {
  const deadline = Date.now() + SIGN_IN_WAIT_MS;
  let ended = false;
  void exit.then(() => { ended = true; });
  for (;;) {
    const accounts = await signedInAccounts(logPath);
    if (accounts.length > 0) return accounts;
    if (ended || Date.now() >= deadline) return [];
    await Promise.race([exit, Bun.sleep(SIGN_IN_POLL_MS)]);
  }
}

type Fail = (kind: AgyUnavailableKind, message: string, exitCode?: number) => AgyResult;

/** 이 실패면 다음 계정으로 넘어간다: 이 계정이 프롬프트를 받고 사용량이나 인증으로 거절했다. */
const NEXT_ACCOUNT_KINDS: readonly AgyUnavailableKind[] = ["quota", "auth"];

async function execute(requested: AgyOptions, started: number, fail: Fail, hold: (gone: Promise<void>) => void): Promise<AgyResult> {
  if (!AGY_MODEL.test(requested.model)) return fail("refused", `not an agy model slug: ${JSON.stringify(requested.model)}`);
  if (!requested.prompt.trim()) return fail("refused", "empty prompt");
  const masked = maskIdentity(requested.prompt);
  // The judge's time counts against the caller's deadline, which started when the caller asked.
  const options = { ...requested, prompt: masked.prompt, model: await agyEffortSlug(requested.model, requested.effortFrom ?? requested.prompt, requested.effort) };
  if (carriesIdentity(options.prompt)) return fail("refused", "the prompt carries an identity sentence Google rejects (omp or Claude Code); nothing was sent");
  if (options.mode === "plan" && (!options.cwd || options.prompt.trimStart().startsWith("/"))) return fail("refused", "plan mode needs a cwd and a prompt that is not a slash command");
  const accounts = [...new Set((options.account ?? "").split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean))];
  if (accounts.length === 0) return fail("account", `no pinned agy account is configured (top-level ${AGY_ACCOUNT_KEY} in config.yml); nothing was sent`);
  let schema: string | undefined;
  if (options.jsonSchema !== undefined) {
    try { schema = JSON.stringify(options.jsonSchema); } catch { /* reported below */ }
    if (typeof schema !== "string") return fail("refused", "jsonSchema is not serializable JSON");
  }
  const restore = <T>(value: T): T => (masked.masked.length > 0 ? unmaskIdentity(value, masked.masked) as T : value);
  const refusals: string[] = [];
  let last: AgyResult | undefined;
  for (const [index, account] of accounts.entries()) {
    const profile = profileFor(account);
    // Only the first account may use agy's default login; a later one without its own profile would reach that same login and latch it as foreign.
    if (index > 0 && profile === undefined) continue;
    const attempt = foreignAccountSeen.has(profile ?? "")
      ? fail("account", "agy was signed in to a different account earlier in this process; nothing was sent. Fix the agy login, then restart the session")
      : await attemptAccount(options, account, profile, schema, restore, started, fail, hold);
    if (attempt.ok) return attempt;
    last = attempt;
    if (!NEXT_ACCOUNT_KINDS.includes(attempt.kind)) break;
    refusals.push(`${account}: ${attempt.kind}`);
  }
  if (!last || last.ok || refusals.length < 2) return last ?? fail("account", "no agy account was tried");
  return { ...last, message: detail(`every pinned agy account refused (${refusals.join(", ")}); last: ${last.message}`) };
}

async function attemptAccount(options: AgyOptions, account: string, profile: string | undefined, schema: string | undefined, restore: <T>(value: T) => T,
  started: number, fail: Fail, hold: (gone: Promise<void>) => void): Promise<AgyResult> {
  // The deadline started when the caller asked, so time spent waiting for the previous run is not granted again.
  const remaining = options.timeoutMs - (Date.now() - started);
  if (remaining <= 0) return fail("timeout", `agy did not start within ${Math.round(options.timeoutMs / 1_000)}s`);
  // 실행마다 빈 임시 폴더를 만든다. agy 로그는 여기에 받고, 글 전용 실행은 이 폴더에서 돈다.
  const scratch = await mkdtemp(join(tmpdir(), "cuelo-agy-"));
  const logPath = join(scratch, "agy.log");
  const args = [
    "--input-format", "stream-json", "--output-format", "stream-json", "--model", options.model,
    "--print-timeout", `${Math.max(1, Math.ceil(remaining / 1_000))}s`, "--settings", settingsFor(options), "--log-file", logPath,
    // `--mode plan`은 slash 명령 확장이 켜져 있어야 동작한다. 글 전용 실행은 프롬프트를 적힌 그대로 보낸다.
    ...(options.mode === "plan" ? ["--mode", "plan"] : ["--disable-slash-commands"]),
    ...(schema === undefined ? [] : ["--json-schema", schema]),
  ];
  try {
    const cwd = options.mode === "plan" ? options.cwd! : scratch;
    if (options.timing) options.timing.attempts++;
    const spawned = spawnAgy(args, cwd, options.signal, remaining, profile);
    hold(spawned.gone);
    // agy names the signed-in account in its run log at start-up and only then reads the prompt from stdin (observed on agy 1.5.25,
    // 2026-12-06). The prompt is written only after that line names the pinned account, so another account never receives it.
    const before = await accountsBeforeSend(logPath, spawned.exit);
    if (before.length === 0 || before.some((email) => email !== account)) {
      spawned.stop();
      const stopped = await spawned.exit;
      if (stopped.startError) return fail(stopped.startError.code === "ENOENT" ? "missing" : "exit", `agy could not start: ${stopped.startError.message}`);
      if (before.length === 0) {
        if (options.signal.aborted) return fail(stopped.stopped === "timeout" ? "timeout" : "cancelled", "the call ended before agy named its account; nothing was sent");
        const said = stopped.stderr.trim();
        if (AUTH.test(said)) return fail("auth", said, stopped.code ?? undefined);
        return fail("account", "agy's run log did not name the signed-in account before the prompt; nothing was sent");
      }
      // 다른 계정이 보이면 이 프로세스에서는 그 프로필로 agy를 다시 띄우지 않는다.
      foreignAccountSeen.add(profile ?? "");
      return fail("account", "agy is signed in to a different account than the pinned one; nothing was sent");
    }
    spawned.send(`${JSON.stringify({ event: "user", message: { content: options.prompt } })}\n`);
    if (options.timing) {
      options.timing.sends++;
      options.timing.inputBytes += Buffer.byteLength(options.prompt);
    }
    const exit = await spawned.exit;
    if (exit.startError) return fail(exit.startError.code === "ENOENT" ? "missing" : "exit", `agy could not start: ${exit.startError.message}`);
    // The log is read again after the run: a second sign-in line for another account still discards the answer.
    const signedIn = await signedInAccounts(logPath);
    if (signedIn.some((email) => email !== account)) {
      foreignAccountSeen.add(profile ?? "");
      return fail("account", "agy is signed in to a different account than the pinned one; the answer was discarded");
    }
    if (exit.stopped === "cancelled") return fail("cancelled", "cancelled while agy was running");
    if (exit.stopped === "timeout") return fail("timeout", `agy did not answer within ${Math.round(options.timeoutMs / 1_000)}s`);
    if (exit.stopped === "overflow") return fail("protocol", `agy output exceeded ${MAX_OUTPUT_BYTES} bytes`);
    let model = options.model;
    let result: unknown;
    for (const line of exit.stdout.split("\n")) {
      if (!line.trim()) continue;
      let event: unknown;
      try { event = JSON.parse(line); } catch { continue; }
      const kind = field(event, "event");
      if (kind === "init" && typeof field(field(event, "init"), "model") === "string") model = field(field(event, "init"), "model") as string;
      else if (kind === "result") result = field(event, "result");
    }
    const status = field(result, "status");
    if (options.timing) {
      const usage = field(result, "usage");
      for (const key of ["input_tokens", "output_tokens", "total_tokens", "cached_tokens", "reasoning_tokens"]) {
        const value = field(usage, key);
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) continue;
        const counters = options.timing.usage ??= {};
        counters[key] = (counters[key] ?? 0) + value;
      }
    }
    const reported = typeof field(result, "error") === "string" ? (field(result, "error") as string) : "";
    if (exit.code !== 0 || status !== "SUCCESS") {
      const text = `${reported} ${exit.stderr}`.trim();
      const kind = QUOTA.test(text) ? "quota" : AUTH.test(text) ? "auth" : result === undefined && exit.code === 0 ? "protocol" : "exit";
      // The next account starts only after this process is really gone, so two agy runs never overlap.
      await spawned.gone;
      return fail(kind, text || `agy exited ${exit.code} with status ${String(status ?? "none")}`, exit.code ?? undefined);
    }
    if (signedIn.length === 0) return fail("account", "agy's run log did not name the signed-in account; the answer was discarded");
    const response = field(result, "response");
    const text = typeof response === "string" ? response.trim() : "";
    const name = `${AGY_SELECTOR_PREFIX}${model}`;
    if (schema !== undefined) {
      // The schema answer is structured_output; `response` only repeats it as text and may be empty. A present null is a value.
      if (!result || typeof result !== "object" || !("structured_output" in result)) return fail("schema", "agy returned no structured_output for the requested schema");
      const json = field(result, "structured_output");
      return { ok: true, model: name, text: restore(text || JSON.stringify(json)), json: restore(json), durationMs: Date.now() - started };
    }
    if (!text) return fail("empty", "agy returned an empty response");
    return { ok: true, model: name, text: restore(text), durationMs: Date.now() - started };
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** 앞선 실행이 끝나기를 기다린다. 기다리는 동안에도 호출자의 기한과 취소가 그대로 적용된다. */
async function waitTurn(turn: Promise<void>, options: AgyOptions): Promise<"go" | "timeout" | "cancelled"> {
  if (options.signal.aborted) return abortKind(options.signal);
  const { promise: gaveUp, resolve } = Promise.withResolvers<"timeout" | "cancelled">();
  const timer = setTimeout(() => resolve("timeout"), options.timeoutMs);
  const onAbort = () => resolve(abortKind(options.signal));
  options.signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([turn.then(() => "go" as const), gaveUp]);
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener("abort", onAbort);
  }
}

// Resolves when the run holding the turn has finished; it never rejects.
let queue: Promise<void> = Promise.resolve();

/** agy를 한 번 실행한다. 앞선 호출이 끝난 뒤에 시작하며, 어떤 실패도 던지지 않는다. 기한은 호출한 순간부터 센다. */
export const runAgy: AgyRun = async (options) => {
  const started = Date.now();
  const fail: Fail = (kind, message, exitCode) =>
    ({ ok: false, kind, message: detail(message), ...(exitCode === undefined ? {} : { exitCode }), durationMs: Date.now() - started });
  const turn = queue;
  const { promise: done, resolve: release } = Promise.withResolvers<void>();
  queue = turn.then(() => done);
  // The caller gets its answer at its deadline, but the next run waits until this run's processes have really gone.
  const held: { gone: Promise<void>[] } = { gone: [] };
  try {
    const waited = await waitTurn(turn, options);
    if (options.timing) options.timing.queueMs = Math.max(0, Date.now() - started);
    if (waited !== "go") return fail(waited, `${waited === "timeout" ? "timed out" : "cancelled"} before agy started`);
    return await execute(options, started, fail, (gone) => { held.gone.push(gone); });
  } catch (error) {
    return fail("protocol", error instanceof Error ? error.message : String(error));
  } finally {
    void Promise.all(held.gone).then(() => release());
  }
};
