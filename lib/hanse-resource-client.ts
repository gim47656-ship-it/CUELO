import {
  isApiCreditsSnapshot,
  type ApiCreditsSnapshot,
  type BalanceInput,
  type BalanceWallet,
  type CreditSettingInput,
  type CreditWalletId,
} from "./api-credits";

export const HANSE_RESOURCE_ORIGIN = "/api/sidecars/resource";
export const USAGE_POLL_INTERVAL_MS = 15_000;
export const MODEL_REQUEST_TIMEOUT_MS = 120_000;
export const CREDENTIAL_ACTION_TIMEOUT_MS = 20_000;
export const ACCOUNT_STATE_POLL_INTERVAL_MS = 2_500;
// Allow the server's 15s account lookup and the usage SDK plus per-provider
// status checks to finish. A hung request must still release its polling slot.
const ACCOUNT_READ_TIMEOUT_MS = 20_000;
const USAGE_READ_TIMEOUT_MS = 75_000;

export type ResourceLoadState<T> =
  | { status: "fresh"; data: T; error: null }
  | { status: "stale"; data: T; error: ResourceClientError }
  | { status: "error"; data: null; error: ResourceClientError };

/**
 * 리셋 시각에서 24시간씩 거꾸로 센 구간의 실측. 사용량 서비스가 남긴 표본에서 나온다. 구간 시작값이
 * 없으면 `estimate` 로 오고, 그때 `usedPct` 는 구간에서 처음 본 값부터 센 최소량이다. 하루 이하
 * 창은 창 자체가 구간이라 이 값이 아예 오지 않는다.
 */
export interface UsageDaySlot {
  slotStart: number;
  slotEnd: number;
  slotIndex: number;
  slotCount: number;
  slotsLeft: number;
  /** 구간 시작 시점의 누적 사용률(%). 기록이 없으면 null. */
  baselinePct: number | null;
  /** 이 구간에서 실제로 쓴 양(%). 기록이 없으면 null. */
  usedPct: number | null;
  /** 창을 구간 수로 나눈 균등 배분 기준(%). 실측이 아니라 계산값이다. */
  quotaPct: number | null;
  quality: "exact" | "approx" | "estimate" | "unknown";
  /** 구간 시작과 실제로 쓴 표본 사이의 거리(ms). */
  gapMs: number | null;
  /** `estimate` 일 때 최소량을 세기 시작한 관측 시각. */
  firstSeenAt?: number;
  /** `estimate` 일 때 창 누적 사용률이 이 구간 끝까지의 누적 몫 이상인지. */
  paceOver?: boolean;
}

/**
 * 한도가 무엇에 걸린 창인지. `shared: true` 는 계정 전체가 함께 쓰는 창이라 소진되면 그 계정이
 * 통째로 막히고, `tier`·`modelId` 가 붙은 창은 그 티어·모델만 막는다. 코어도 같은 기준으로
 * 계정 단위 차단을 판단한다(`@oh-my-pi/pi-ai` 의 UsageScope).
 */
export interface UsageScope {
  provider?: string;
  accountId?: string;
  modelId?: string;
  tier?: string;
  windowId?: string;
  shared?: boolean;
  [key: string]: unknown;
}

/** 브로커가 매긴 한도 판정. `warning` 은 한도에 가까운 것이지 소진이 아니다. */
export type UsageStatus = "ok" | "warning" | "exhausted" | "unknown";

export interface UsageLimit {
  id: string;
  label?: string;
  status?: UsageStatus;
  scope?: UsageScope;
  amount?: { usedFraction?: number; [key: string]: unknown };
  window?: { resetsAt?: number; durationMs?: number; [key: string]: unknown };
  daySlot?: UsageDaySlot;
  [key: string]: unknown;
}

/**
 * 한도가 소진됐는지. 코어와 같은 순서로 본다 — 브로커가 매긴 `status` 를 먼저 믿고, 그 값이
 * 없거나 `unknown` 일 때만 실측값으로 판단한다(`@oh-my-pi/pi-ai` 의 isUsageLimitExhausted 와
 * 같은 규칙). 표시용 백분율로 판단하지 않는 이유는 반올림이 99.6%를 100%로 만들기 때문이다.
 */
export function limitExhausted(limit: UsageLimit): boolean {
  if (typeof limit.status === "string" && limit.status !== "unknown") {
    return limit.status === "exhausted";
  }
  const amount = limit.amount ?? {};
  const measured = (key: string): number | null => {
    const value = amount[key];
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  };
  const used = measured("usedFraction");
  if (used !== null && used >= 1) return true;
  const remainingFraction = measured("remainingFraction");
  if (remainingFraction !== null && remainingFraction <= 0) return true;
  const amountUsed = measured("used");
  const amountLimit = measured("limit");
  if (amountUsed !== null && amountLimit !== null && amountUsed >= amountLimit) return true;
  const remaining = measured("remaining");
  if (remaining !== null && remaining <= 0) return true;
  return amount.unit === "percent" && amountUsed !== null && amountUsed >= 100;
}

export interface SavedResetCredit {
  id: string;
  expiresAt: string | null;
  program?: string;
  remainingCount?: number;
  usable?: boolean;
  requiresLimit?: boolean;
  clears?: string[];
  blocking?: string[];
  usedFractions?: Record<string, number>;
  status?: string;
}

export interface SavedReset {
  state: "available" | "empty" | "unavailable";
  availableCount: number | null;
  checkedAt: number;
  credits: SavedResetCredit[];
  redeemableCount?: number;
  nextCreditId?: string;
  eligible?: boolean;
  reason?: string;
  cooldownUntil?: string;
  error?: string;
  /** Anthropic: right after a sent reset the live list could not be read yet; this is the prior list minus the spent reset. */
  unconfirmed?: boolean;
}

export interface UsageReport {
  provider: string;
  metadata?: {
    email?: string;
    accountId?: string;
    orgId?: string;
    projectId?: string;
    planType?: string;
    [key: string]: unknown;
  };
  limits?: UsageLimit[];
  /**
   * `auth-error`: 인증이 실패해 다시 로그인해야 쓸 수 있는 계정이다. 수동 OFF(`disabled`)나
   * 한도 대기(`autoBlockedUntilMs`)와 다른 상태이며, 사용량 수치는 없다(`limits: []`).
   */
  accountRole?: "usage-only" | "control-only" | "auth-error";
  credentialId?: number;
  disabled?: boolean;
  autoBlockedUntilMs?: number;
  savedReset?: SavedReset;
  /**
   * 계정 자리(0부터). core가 정하며 인증 실패로 비활성화돼도 재로그인 전까지 그대로이고, 다시
   * 로그인하면 같은 자리로 돌아온다. 계정 이름은 이 자리로 정한다.
   */
  oauthPosition?: number;
  /** 화면 순서를 기억할 안정 키(`provider:credentialId` 또는 `provider:acct:<accountId>`). email은 쓰지 않는다. */
  accountKey?: string;
  /** 인증 실패 사유. 원문 오류 대신 화면용 코드와 문장만 온다. */
  authError?: { code: string; message: string; reloginRequired: boolean };
  [key: string]: unknown;
}

export interface ResetRecommendation {
  credentialId: number;
  reason: "blocked-account" | "expiring-credit";
  naturalResetAt?: number;
  expiresAt?: string;
  usedFraction?: number;
  window?: "5h" | "weekly";
  scope?: string;
}

export interface SessionAccountState {
  sessionId: string;
  observedAt: number;
  state: "resolved" | "unresolved" | "not-running" | "unsupported";
  provider?: string;
  modelId?: string;
  credentialId?: number;
  source?: "session-pin";
  resetRecommendations: ResetRecommendation[];
}

export interface UsageSnapshot {
  generatedAt?: number;
  reports: UsageReport[];
  /** A provider refresh failed and the service returned the last known usage. */
  stale?: boolean;
  brokerOk?: boolean;
  brokerError?: string;
  [key: string]: unknown;
}

/** 화면에서 계정 하나를 부르는 값. 아이콘은 `provider`가, 글자는 `alias`가 정한다. */
export interface AccountLabel {
  provider: string;
  /** 계정 이름(`Claude 1`). 이메일은 들어가지 않는다. */
  alias: string;
}

/**
 * 계정 표시 identity.
 *
 * 계정을 구별하는 일과 계정 주소를 띄워 두는 일은 다르다. 화면에 상시 필요한 것은 앞의
 * 것뿐이라 표시를 세 겹으로 나눈다: 서비스 아이콘과 계정 이름이 앞이고, 가려진 식별자가 보조이며,
 * 원문은 사용자가 「이메일 보기」를 눌렀을 때만 나온다.
 */
export interface AccountIdentity extends AccountLabel {
  /** 가려진 식별자. 원문이 없으면 빈 문자열. */
  masked: string;
  /** 원문 식별자. 명시적으로 펼쳤을 때만 화면에 넣는다. */
  raw: string;
}

/** 계정을 여럿 두고 세션마다 골라 쓰는 서비스. 계정이 하나여도 자리 번호를 붙인다. */
const NUMBERED_SERVICES: ReadonlyMap<string, string> = new Map([
  ["anthropic", "Claude"],
  ["openai-codex", "Codex"],
]);

/** 계정이 구조적으로 하나뿐인 서비스. 사용량 보고서나 pin이 없어도 어느 계정인지 정해져 있다. */
const SINGLE_ACCOUNT_LABELS: ReadonlyMap<string, AccountLabel> = new Map(
  ["deepseek", "hive"].map((provider) => [provider, { provider, alias: accountName(provider, 0) }]),
);

/** 계정 이름. core의 OAuth 계정 자리(0부터)로 정하므로 표시 순서나 다른 계정의 상태에 따라 바뀌지 않는다. */
export function accountName(provider: string, position: number): string {
  const service = NUMBERED_SERVICES.get(provider);
  if (service) return `${service} ${position + 1}`;
  const name = providerDisplayName(provider);
  return position === 0 ? name : `${name} ${position + 1}`;
}

/** 계정이 하나뿐인 서비스의 이름. 그 밖에는 `null`이다. 같은 provider에는 늘 같은 객체를 돌려준다. */
export function singleAccountLabel(provider: string): AccountLabel | null {
  return SINGLE_ACCOUNT_LABELS.get(provider) ?? null;
}

export interface MainPreset extends AccountLabel {
  model: string;
  oauthPosition?: 0 | 1;
}

/**
 * Main 프리셋 후보. 이 표의 자리는 모두 이 대화의 Main이 될 수 있다. 같은 모델의 다른 계정은
 * `oauthPosition`까지 지정해야 구분된다.
 */
export const MAIN_PRESETS: readonly MainPreset[] = ([
  { provider: "openai-codex", model: "gpt-6.3-astra", oauthPosition: 0 },
  { provider: "openai-codex", model: "gpt-6.3-astra", oauthPosition: 1 },
  { provider: "anthropic", model: "claude-opus-5-6", oauthPosition: 0 },
  { provider: "anthropic", model: "claude-opus-5-6", oauthPosition: 1 },
  { provider: "deepseek", model: "deepseek-flash" },
  { provider: "hive", model: "zai-org/glm-5.3-flash" },
] satisfies Omit<MainPreset, "alias">[]).map((entry) => ({ ...entry, alias: accountName(entry.provider, entry.oauthPosition ?? 0) }));

/** 프리셋 하나를 이 대화의 Main에 적용할 때 넘기는 값. */
export interface MainPresetSelection {
  alias: string;
  provider: string;
  modelId: string;
  oauthPosition?: 0 | 1;
}

/** 프리셋 자리에서 선택 값을 만든다. */
export function mainPresetSelection(entry: MainPreset): MainPresetSelection {
  return {
    alias: entry.alias,
    provider: entry.provider,
    modelId: entry.model,
    ...(entry.oauthPosition !== undefined ? { oauthPosition: entry.oauthPosition } : {}),
  };
}

/** 첫 글자와 끝 글자만 남긴다. 1~2 글자는 끝 글자도 남기지 않는다. */
function maskSegment(value: string): string {
  if (value.length === 0) return "";
  if (value.length === 1) return "•••";
  if (value.length === 2) return `${value[0]}•••`;
  return `${value[0]}•••${value[value.length - 1]}`;
}

/**
 * 계정 두 개를 같은 문자열로 만들면 가린 것이 아니라 지운 것이다. 로컬 파트의 첫·끝 글자와
 * 최상위 도메인은 남겨 서로 다른 계정이 서로 다르게 보이게 한다.
 */
export function maskAccountIdentifier(value: string): string {
  const at = value.lastIndexOf("@");
  if (at <= 0) return maskSegment(value);
  const domain = value.slice(at + 1);
  const dot = domain.lastIndexOf(".");
  const head = dot < 0 ? domain : domain.slice(0, dot);
  const tld = dot < 0 ? "" : domain.slice(dot);
  return `${maskSegment(value.slice(0, at))}@${head.length === 0 ? "" : `${head[0]}•••`}${tld}`;
}

/**
 * provider id 를 사람이 읽는 이름으로. 사용량 패널의 계정 헤더와 대화창의 메시지 헤더가
 * 같은 계정을 같은 이름으로 불러야 하므로 라벨 표도 한 벌만 둔다. 표에 없는 id 는 대시를
 * 끊어 읽는 일반 규칙으로 떨어지므로, 새 provider 가 와도 표시가 깨지지 않는다.
 */
export function providerDisplayName(provider: string): string {
  const known: Record<string, string> = {
    "openai-codex": "OpenAI Codex",
    anthropic: "Anthropic",
    deepseek: "DeepSeek",
    "github-copilot": "GitHub Copilot",
    "opencode-go": "OpenCode Go",
    devin: "Devin",
    // 일반 규칙이라면 「B Ai」가 된다. 사용량·설정에서 이미 부르는 이름으로 맞춘다.
    "b-ai": "B.AI",
  };
  return known[provider] ?? provider.replace(/(^|-)(\w)/g, (_match, separator: string, character: string) => (
    `${separator ? " " : ""}${character.toUpperCase()}`
  ));
}

/**
 * 보고서 목록 전체에 계정 이름을 붙인다. 이름은 **계정 자리**(`oauthPosition`)를 따른다. 자리는 core가
 * 정하므로 다른 계정이 인증 실패로 빠지거나 화면 표시 순서를 바꿔도 이름이 옮겨 가지 않는다.
 * 자리를 모르는 보고서(사용량만 있는 계정 등)는 그 provider에서 아직 비어 있는 다음 자리를 목록
 * 순서대로 받는다. 사이드바와 패널이 같은(필터 이전) 목록을 넘겨야 두 곳의 표시가 같다.
 */
export function accountIdentities(reports: readonly UsageReport[]): AccountIdentity[] {
  const seated = new Map<string, Set<number>>();
  for (const report of reports) {
    if (!Number.isSafeInteger(report.oauthPosition) || report.oauthPosition! < 0) continue;
    const taken = seated.get(report.provider) ?? new Set<number>();
    taken.add(report.oauthPosition!);
    seated.set(report.provider, taken);
  }
  return reports.map((report) => {
    const email = report.metadata?.email;
    const accountId = report.metadata?.accountId;
    const raw = typeof email === "string" && email.length > 0
      ? email
      : typeof accountId === "string" ? accountId : "";
    const masked = raw.length > 0 ? maskAccountIdentifier(raw) : "";

    const single = singleAccountLabel(report.provider);
    if (single) return { ...single, masked, raw };

    let position = report.oauthPosition!;
    if (!Number.isSafeInteger(position) || position < 0) {
      const taken = seated.get(report.provider) ?? new Set<number>();
      position = 0;
      while (taken.has(position)) position++;
      taken.add(position);
      seated.set(report.provider, taken);
    }
    return { provider: report.provider, alias: accountName(report.provider, position), masked, raw };
  });
}

/**
 * How complete an estimated token-price cost is (rate card × recorded tokens; never an invoice or
 * subscription spend). "unpriced" is a zero that means "no rate card", not free; "partial" is only
 * a lower bound of the estimate. Absent on older sidecars.
 */
export type CostPricing = "priced" | "free" | "unpriced" | "partial";

/** "not-reported": the wire cannot report cache hits; "unknown": no metadata to tell a real 0 apart. */
export type CacheStatus = "reported" | "not-reported" | "unknown";

export interface ModelAggregate {
  model: string;
  provider: string;
  requests: number;
  cost: number;
  pricing?: CostPricing;
  referenceCost?: boolean;
  costShare: number;
  costPerRequest: number | null;
  tokens: number;
  tokensPerRequest: number | null;
  outputPerRequest: number | null;
  /** cacheRead / (input + cacheRead + cacheWrite); omitted unless cacheStatus is "reported". */
  cacheRate?: number;
  cacheStatus?: CacheStatus;
  avgTtft?: number;
  avgTokensPerSecond?: number;
  errorRate?: number;
}

export interface AgentAggregate {
  agentType: string;
  requests: number;
  cost: number;
  /** false: some usage has no price; agent rows carry no model split, so every row is a lower bound. */
  costComplete?: boolean;
  costShare: number;
  costPerRequest: number | null;
  tokensPerRequest: number | null;
}

export interface DailyModelCost {
  timestamp: number;
  cost: number;
  costComplete?: boolean;
  models: Array<{ model: string; provider: string; cost: number; pricing?: CostPricing }>;
}

export interface ModelStatsSnapshot {
  generatedAt: number;
  stale?: boolean;
  range: { from?: number; to?: number };
  overall: {
    requests: number;
    failedRequests: number;
    errorRate?: number;
    cost: number;
    costComplete?: boolean;
    unpricedModels?: number;
    tokens: number;
    /** Rate over models that report cache; a subset when cacheExcludedModels > 0. */
    cacheRate?: number;
    cacheExcludedModels?: number;
    cacheSavings?: number;
    avgTtft?: number;
    avgDuration?: number;
  };
  models: ModelAggregate[];
  agents: AgentAggregate[];
  daily: DailyModelCost[];
}

export type ResourceClientErrorKind = "http" | "invalid-response" | "network" | "aborted" | "timeout";

export class ResourceClientError extends Error {
  public readonly code?: string;
  public readonly outcomeUnknown?: boolean;

  constructor(
    message: string,
    public readonly kind: ResourceClientErrorKind,
    public readonly status?: number,
    options?: ErrorOptions & { code?: string; outcomeUnknown?: boolean },
  ) {
    super(message, options);
    this.name = "ResourceClientError";
    this.code = options?.code;
    this.outcomeUnknown = options?.outcomeUnknown;
  }
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
type TimerHandle = number | NodeJS.Timeout;
type SetIntervalLike = (callback: () => void, delay: number) => TimerHandle;
type ClearIntervalLike = (handle: TimerHandle | undefined) => void;

export interface ResourceRequestOptions<T> {
  refresh?: boolean;
  previous?: T | null;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

function resourceUrl(path: "/usage" | "/models", refresh: boolean): string {
  return `${HANSE_RESOURCE_ORIGIN}${path}${refresh ? "?refresh=1" : ""}`;
}

function toClientError(error: unknown, timedOut: boolean, aborted = false): ResourceClientError {
  if (error instanceof ResourceClientError) return error;
  if (timedOut) return new ResourceClientError("요청 시간이 초과되었습니다.", "timeout", undefined, { cause: error });
  if (aborted || (error instanceof DOMException && error.name === "AbortError")) {
    return new ResourceClientError("요청이 취소되었습니다.", "aborted", undefined, { cause: error });
  }
  return new ResourceClientError(
    error instanceof Error ? error.message : String(error),
    "network",
    undefined,
    { cause: error },
  );
}

function fallback<T>(previous: T | null | undefined, error: ResourceClientError): ResourceLoadState<T> {
  return previous == null
    ? { status: "error", data: null, error }
    : { status: "stale", data: previous, error };
}

async function requestJson<T>(
  url: string,
  options: { signal?: AbortSignal; fetchImpl?: FetchLike; timeoutMs?: number },
): Promise<T> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  let timedOut = false;
  let timeout: TimerHandle | undefined;

  const abortFromCaller = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) abortFromCaller();
  else options.signal?.addEventListener("abort", abortFromCaller, { once: true });

  if (options.timeoutMs != null) {
    timeout = setTimeout(() => {
      timedOut = true;
      controller.abort(new DOMException("Timeout", "TimeoutError"));
    }, options.timeoutMs);
  }

  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      throw new ResourceClientError("리소스 서버 응답이 JSON이 아닙니다.", "invalid-response", response.status, { cause: error });
    }
    const record = body && typeof body === "object" ? body as Record<string, unknown> : null;
    const message = typeof record?.error === "string" ? record.error : null;
    if (!response.ok || message) {
      throw new ResourceClientError(message ?? `HTTP ${response.status}`, "http", response.status, {
        code: typeof record?.code === "string" ? record.code : undefined,
        outcomeUnknown: record?.outcomeUnknown === true,
      });
    }
    return body as T;
  } catch (error) {
    throw toClientError(error, timedOut, controller.signal.aborted);
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", abortFromCaller);
  }
}

export async function loadUsage(
  options: ResourceRequestOptions<UsageSnapshot> = {},
): Promise<ResourceLoadState<UsageSnapshot>> {
  try {
    const data = await requestJson<UsageSnapshot>(resourceUrl("/usage", options.refresh === true), options);
    if (!data || !Array.isArray(data.reports)) {
      throw new ResourceClientError("사용량 응답 형식이 올바르지 않습니다.", "invalid-response");
    }
    if (data.stale) {
      return { status: "stale", data, error: new ResourceClientError("제공자의 새 한도 정보를 받지 못했습니다.", "network") };
    }
    return { status: "fresh", data, error: null };
  } catch (error) {
    return fallback(options.previous, toClientError(error, false));
  }
}

export async function loadSessionAccount(
  sessionId: string,
  options: ResourceRequestOptions<SessionAccountState> = {},
): Promise<ResourceLoadState<SessionAccountState>> {
  if (!sessionId) {
    return fallback<SessionAccountState>(undefined, new ResourceClientError("세션 id가 올바르지 않습니다.", "invalid-response"));
  }
  try {
    const data = await requestJson<SessionAccountState>(
      `/api/agent/${encodeURIComponent(sessionId)}/account`,
      options,
    );
    const validState = data?.state === "resolved"
      || data?.state === "unresolved"
      || data?.state === "not-running"
      || data?.state === "unsupported";
    if (!data
      || data.sessionId !== sessionId
      || typeof data.observedAt !== "number"
      || !validState
      || !Array.isArray(data.resetRecommendations)) {
      throw new ResourceClientError("현재 계정 응답 형식이 올바르지 않습니다.", "invalid-response");
    }
    return { status: "fresh", data, error: null };
  } catch (error) {
    return fallback<SessionAccountState>(undefined, toClientError(error, false));
  }
}

function hasModelStats(data: ModelStatsSnapshot): boolean {
  return Number.isFinite(data?.generatedAt) && Number.isFinite(data.overall?.requests)
    && Number.isFinite(data.overall.cost) && Number.isFinite(data.overall.tokens)
    && Array.isArray(data.models) && data.models.every(model =>
      typeof model?.model === "string" && typeof model.provider === "string")
    && Array.isArray(data.agents) && data.agents.every(agent => typeof agent?.agentType === "string")
    && Array.isArray(data.daily) && data.daily.every(day => Number.isFinite(day?.timestamp)
      && Array.isArray(day.models) && day.models.every(model => typeof model?.model === "string"));
}

export async function loadModelStats(
  options: ResourceRequestOptions<ModelStatsSnapshot> = {},
): Promise<ResourceLoadState<ModelStatsSnapshot>> {
  try {
    const data = await requestJson<ModelStatsSnapshot>(resourceUrl("/models", options.refresh === true), {
      ...options,
      timeoutMs: options.timeoutMs ?? MODEL_REQUEST_TIMEOUT_MS,
    });
    if (!hasModelStats(data)) {
      throw new ResourceClientError("모델 집계 응답 형식이 올바르지 않습니다.", "invalid-response");
    }
    if (data.stale) {
      return fallback(data, new ResourceClientError("모델 통계를 다시 집계하지 못했습니다.", "network"));
    }
    return { status: "fresh", data, error: null };
  } catch (error) {
    return fallback(options.previous, toClientError(error, false));
  }
}

export const API_CREDITS_TIMEOUT_MS = 60_000;

/** API 크레딧 추정. 지갑별 실패는 본문의 status/error로 오고, 여기서 실패하는 것은 요청 자체의 실패다. */
export async function loadApiCredits(
  options: ResourceRequestOptions<ApiCreditsSnapshot> = {},
): Promise<ResourceLoadState<ApiCreditsSnapshot>> {
  try {
    const data = await requestJson<ApiCreditsSnapshot>(
      `${HANSE_RESOURCE_ORIGIN}/credits${options.refresh === true ? "?refresh=1" : ""}`,
      { ...options, timeoutMs: options.timeoutMs ?? API_CREDITS_TIMEOUT_MS },
    );
    if (!isApiCreditsSnapshot(data)) {
      throw new ResourceClientError("API 크레딧 응답 형식이 올바르지 않습니다.", "invalid-response");
    }
    return { status: "fresh", data, error: null };
  } catch (error) {
    return fallback(options.previous, toClientError(error, false));
  }
}

/** Hive의 총액과 시작일을 저장한다. value가 null이면 지운다. */
export async function saveApiCreditSetting(
  wallet: CreditWalletId,
  value: CreditSettingInput | null,
  options: CredentialActionOptions = {},
): Promise<void> {
  await postCreditSettings({ wallet, value }, options);
}

/** 결제 화면에서 본 잔액과 그 시각을 지갑 하나에만 저장한다. value가 null이면 그 기록을 지운다. */
export async function saveApiCreditBalance(
  wallet: BalanceWallet,
  value: BalanceInput | null,
  options: CredentialActionOptions = {},
): Promise<void> {
  await postCreditSettings({ kind: "balance", wallet, value }, options);
}

async function postCreditSettings(body: object, options: CredentialActionOptions): Promise<void> {
  await requestJson<{ ok: true }>(`${HANSE_RESOURCE_ORIGIN}/credits/settings`, {
    ...options,
    timeoutMs: options.timeoutMs ?? CREDENTIAL_ACTION_TIMEOUT_MS,
    fetchImpl: async (url, init) => {
      const headers = new Headers(init?.headers);
      headers.set("Content-Type", "application/json");
      return (options.fetchImpl ?? fetch)(url, { ...init, method: "POST", headers, body: JSON.stringify(body) });
    },
  });
}

export interface CredentialActionResult {
  ok: true;
  credentialId: number;
  disabled: boolean;
}

export interface CredentialActionOptions {
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

export async function setCredentialEnabled(
  credentialId: number,
  enabled: boolean,
  options: CredentialActionOptions = {},
): Promise<CredentialActionResult> {
  if (!Number.isSafeInteger(credentialId) || credentialId <= 0) {
    throw new ResourceClientError("credential id가 올바르지 않습니다.", "invalid-response");
  }
  const result = await requestJson<CredentialActionResult>(
    `${HANSE_RESOURCE_ORIGIN}/credential/${credentialId}/${enabled ? "enable" : "disable"}`,
    {
      ...options,
      timeoutMs: options.timeoutMs ?? CREDENTIAL_ACTION_TIMEOUT_MS,
      fetchImpl: async (url, init) => (options.fetchImpl ?? fetch)(url, { ...init, method: "POST" }),
    },
  );
  if (!result || result.ok !== true || result.credentialId !== credentialId || result.disabled !== !enabled) {
    throw new ResourceClientError("계정 전환 응답 형식이 올바르지 않습니다.", "invalid-response");
  }
  return result;
}

export interface CredentialResetResult {
  ok: boolean;
  credentialId: number;
  creditId: string;
  code: string;
  outcomeUnknown?: boolean;
  reason?: string;
  consumedCreditIds?: string[];
}

export async function redeemCredentialReset(
  credentialId: number,
  creditId: string,
  options: CredentialActionOptions = {},
): Promise<CredentialResetResult> {
  if (!Number.isSafeInteger(credentialId) || credentialId <= 0) {
    throw new ResourceClientError("credential id가 올바르지 않습니다.", "invalid-response");
  }
  if (!creditId) {
    throw new ResourceClientError("credit id가 올바르지 않습니다.", "invalid-response");
  }
  const result = await requestJson<CredentialResetResult>(
    `${HANSE_RESOURCE_ORIGIN}/credential/${credentialId}/reset`,
    {
      ...options,
      timeoutMs: options.timeoutMs ?? CREDENTIAL_ACTION_TIMEOUT_MS,
      fetchImpl: async (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set("Content-Type", "application/json");
        return (options.fetchImpl ?? fetch)(url, {
          ...init,
          method: "POST",
          headers,
          body: JSON.stringify({ confirm: true, creditId }),
        });
      },
    },
  );
  if (!result
    || typeof result.ok !== "boolean"
    || result.credentialId !== credentialId
    || result.creditId !== creditId
    || typeof result.code !== "string"
    || result.ok !== (result.code === "reset")) {
    throw new ResourceClientError("리셋 사용 응답 형식이 올바르지 않습니다.", "invalid-response");
  }
  return result;
}

export function acquireCredentialAction(
  pendingCredentialIds: Set<number>,
  credentialId: number,
): (() => void) | null {
  if (pendingCredentialIds.has(credentialId)) return null;
  pendingCredentialIds.add(credentialId);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    pendingCredentialIds.delete(credentialId);
  };
}

export interface UsagePoller {
  start(): void;
  refresh(): Promise<ResourceLoadState<UsageSnapshot>>;
  setPaused(paused: boolean): void;
  stop(): void;
}

export interface UsagePollerOptions {
  onResult: (result: ResourceLoadState<UsageSnapshot>) => void;
  initialData?: UsageSnapshot | null;
  fetchImpl?: FetchLike;
  intervalMs?: number;
  setIntervalImpl?: SetIntervalLike;
  clearIntervalImpl?: ClearIntervalLike;
}

export interface SessionAccountPoller {
  setSessionId(sessionId: string | null): void;
  stop(): void;
}

export interface SessionAccountPollerOptions {
  onClear: (sessionId: string | null) => void;
  onResult: (result: ResourceLoadState<SessionAccountState>) => void;
  fetchImpl?: FetchLike;
  intervalMs?: number;
  setIntervalImpl?: SetIntervalLike;
  clearIntervalImpl?: ClearIntervalLike;
}

export function createSessionAccountPoller(options: SessionAccountPollerOptions): SessionAccountPoller {
  const intervalMs = options.intervalMs ?? ACCOUNT_STATE_POLL_INTERVAL_MS;
  const setIntervalImpl = options.setIntervalImpl ?? setInterval;
  const clearIntervalImpl = options.clearIntervalImpl ?? clearInterval;
  let sessionId: string | null = null;
  let interval: TimerHandle | undefined;
  let controller: AbortController | null = null;
  let stopped = false;

  const clearTimer = () => {
    clearIntervalImpl(interval);
    interval = undefined;
  };
  const load = async (targetSessionId: string) => {
    const request = new AbortController();
    controller = request;
    const result = await loadSessionAccount(targetSessionId, {
      signal: request.signal,
      timeoutMs: ACCOUNT_READ_TIMEOUT_MS,
      fetchImpl: options.fetchImpl,
    });
    if (controller !== request) return;
    controller = null;
    options.onResult(result);
  };

  return {
    setSessionId(nextSessionId) {
      if (stopped || nextSessionId === sessionId) return;
      controller?.abort();
      controller = null;
      clearTimer();
      sessionId = nextSessionId;
      options.onClear(nextSessionId);
      if (!nextSessionId) return;
      void load(nextSessionId);
      interval = setIntervalImpl(() => {
        if (sessionId && !controller) void load(sessionId);
      }, intervalMs);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      controller?.abort();
      controller = null;
      clearTimer();
      sessionId = null;
    },
  };
}

export function createUsagePoller(options: UsagePollerOptions): UsagePoller {
  const intervalMs = options.intervalMs ?? USAGE_POLL_INTERVAL_MS;
  const setIntervalImpl = options.setIntervalImpl ?? setInterval;
  const clearIntervalImpl = options.clearIntervalImpl ?? clearInterval;
  let previous = options.initialData ?? null;
  let interval: TimerHandle | undefined;
  let controller: AbortController | null = null;
  let running = false;
  let paused = false;

  const load = async (refresh: boolean): Promise<ResourceLoadState<UsageSnapshot>> => {
    controller?.abort();
    const request = new AbortController();
    controller = request;
    const result = await loadUsage({
      refresh,
      previous,
      signal: request.signal,
      timeoutMs: USAGE_READ_TIMEOUT_MS,
      fetchImpl: options.fetchImpl,
    });
    if (controller === request) {
      controller = null;
      if (result.data) previous = result.data;
      options.onResult(result);
    }
    return result;
  };

  return {
    start() {
      if (running) return;
      running = true;
      void load(false);
      interval = setIntervalImpl(() => {
        if (running && !paused && !controller) void load(false);
      }, intervalMs);
    },
    refresh() {
      if (!running) {
        return Promise.resolve(fallback(previous, new ResourceClientError("사용량 폴링이 중지되었습니다.", "aborted")));
      }
      return load(true);
    },
    setPaused(nextPaused) {
      paused = nextPaused;
    },
    stop() {
      running = false;
      controller?.abort();
      controller = null;
      clearIntervalImpl(interval);
      interval = undefined;
    },
  };
}
