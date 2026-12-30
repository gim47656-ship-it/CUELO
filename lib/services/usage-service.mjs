// omp-web USAGE 패널용 서비스. Next 서버의 /api/sidecars/resource/* 라우트가 같은 프로세스 안에서 이 모듈을 부른다.
// Node·Bun·Next webpack 이 그대로 읽도록 타입 표기 없는 ESM 이다.
//
//   GET  /usage                        CLI 사용량 + 로컬 계정 제어/저장 리셋
//   GET  /models                       CLI 모델 집계 (기존 fallback 유지)
//   POST /credential/<id>/{enable,disable,reset}
//   GET  /credits                      Hive·Anthropic 추정 사용액과 현재 사용하는 API 결제 화면 잔액 기록
//   POST /credits/settings             Hive 총액·시작일 또는 잔액 기록 {kind:"balance", wallet, value|null}
// 추론 discovery/config는 건드리지 않는다. 관리 초기화 장애는 이 서비스에만 국한한다.
// 만료 1시간 전 리셋권 자동 사용은 agent 디렉터리의 cuelo-reset-expiry.json이 {"enabled":true}일 때만 돈다.
// 그 점검과 모델 집계 예열은 웹 서버(instrumentation.ts)가 띄운다.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets } from '../redact-secrets.mjs';

// omp 실행 파일. setup 은 PATH 에 있는 omp 도 허용하므로 기본 위치에만 의존하면
// 설치는 통과하고 USAGE 만 조용히 실패한다. 환경변수 -> Windows 기본 위치 -> 이 패키지가 설치한
// omp(Linux/macOS) -> PATH 순으로 쓴다. 마지막 단계가 없으면 Linux/macOS 새 설치는 'omp.exe'를
// 찾다 실패해 리소스 패널의 모델·통계가 비어 있었다(공개본 신규 설치 시험, 2026-10-28).
// 기본 root 는 CUELO_DIR(install.mjs start 가 넣는다) 또는 실행 cwd 다. 웹 서버 번들 안에서는 이 파일의
// 위치로 패키지 root 를 알 수 없다.
function resolveOmpExecutable({ platform = process.platform, env = process.env, root = env.CUELO_DIR || process.cwd(), exists = fs.existsSync } = {}) {
    if (env.OMP_EXE) return env.OMP_EXE;
    if (platform === 'win32') {
        const fixed = path.join(env.LOCALAPPDATA || '', 'omp', 'omp.exe');
        if (env.LOCALAPPDATA && exists(fixed)) return fixed;
        return 'omp.exe'; // Windows 는 실행 시 PATH 를 뒤진다
    }
    const owned = path.join(root, 'node_modules', '.bin', 'omp');
    return exists(owned) ? owned : 'omp';
}
const OMP = resolveOmpExecutable();
const ORIGIN = 'http://127.0.0.1:' + (Number(process.env.PORT) || 30141);
const CACHE_MS = 60_000;
// SDK 경로의 사용량 보고서는 SDK가 계정별로 이미 캐시한다(provider 조회는 SDK TTL과 응답 헤더 반영이 정한다).
// 여기서 다시 60초를 묵히면 화면이 최대 2분 넘게 늦었다(2026-11-13 실측: 보고서 2~7ms, 표시 나이 37~101초).
// 그래서 SDK 경로는 짧게 두고, 프로세스를 띄우는 CLI 경로만 CACHE_MS를 쓴다. 리셋권 목록은 provider를 부르므로 CACHE_MS 그대로다.
const SDK_REPORT_CACHE_MS = 5_000;
// 만료 뒤 이 나이까지는 직전 스냅샷을 바로 내고 뒤에서 새로 조회한다. 콜드 조회(0.25s~수 초)가
// maker_route의 2초 잔량 예산을 넘겨 발주 준비가 잔량 없이 끝나던 것을 막는다. 계정 차단 상태는
// enrich가 매 응답마다 새로 붙이므로 여기 걸리는 것은 provider 한도 수치뿐이고, 각 report의
// fetchedAt이 나이를 그대로 보여 준다. 무효화(at=0)된 캐시는 이 창과 무관하게 새 조회를 기다린다.
const STALE_MS = 10 * 60_000;
const CLI_TIMEOUT_MS = 30_000;

// Stored credentials and snapshots can outlive providers retired by the managed profile.
const RETIRED_USAGE_PROVIDERS = new Set(['aistudio', 'google', 'google-gemini-cli', 'google-vertex', 'google-antigravity']);
const activeUsageProvider = provider => !RETIRED_USAGE_PROVIDERS.has(provider);

async function readSdkUsage({ storage, baseUrlResolver, defaultUsageProviders = [] }, signal) {
    await storage.reload();
    const providers = new Set(defaultUsageProviders.map(provider => provider.id));
    for (const credential of storage.credentials.snapshot().credentials) providers.add(credential.provider);
    const active = [...providers].filter(provider => activeUsageProvider(provider) && storage.usage.providerFor(provider));
    const scoped = await Promise.allSettled(active.map(async provider =>
        storage.usage.reports({ provider, baseUrlResolver, signal })));
    signal.throwIfAborted();
    const reports = [];
    const unavailable = [];
    for (const [index, result] of scoped.entries()) {
        if (result.status === 'fulfilled' && Array.isArray(result.value)) {
            for (const report of result.value) reports.push(report);
        } else {
            unavailable.push(active[index]);
        }
    }
    if (scoped.length && scoped.length === unavailable.length) throw controlError(502, 'usage_unavailable');
    return { reports, ...(unavailable.length ? { notes: [`Usage unavailable: ${unavailable.join(', ')}`] } : {}) };
}

// Both the cached report and the in-flight read belong to one runtime's storage.
const usageSource = () => ({ cache: null, inflight: null, epoch: 0 });
let source = usageSource();

function omp(args) {
    return new Promise((resolve, reject) => {
        execFile(
            OMP,
            args,
            { maxBuffer: 8 * 1024 * 1024, windowsHide: true, timeout: CLI_TIMEOUT_MS },
            (err, stdout) => {
                if (err) return reject(err);
                resolve(String(stdout));
            },
        );
    });
}

function fetchUsage() {
    const owner = source;
    if (owner.inflight) return owner.inflight;
    owner.inflight = (async () => {
        const epoch = owner.epoch;
        try {
            let stdout;
            if (localControl) {
                const usage = await readSdkUsage(localControl, AbortSignal.timeout(CLI_TIMEOUT_MS));
                stdout = JSON.stringify({ generatedAt: Date.now(), ...usage });
            } else {
                stdout = await omp(['usage', '--json']);
                JSON.parse(stdout);
            }
            const entry = { at: epoch === owner.epoch ? Date.now() : 0, body: stdout };
            owner.cache = entry;
            return entry;
        } catch (error) {
            // The next read can still show these numbers, but must not recommend a switch from them.
            if (owner.cache) owner.cache.stale = true;
            throw error;
        } finally {
            owner.inflight = null;
        }
    })();
    return owner.inflight;
}

function invalidateUsage() {
    source.epoch += 1;
    if (source.cache) source.cache.at = 0;
}

/** 신선하면 그대로, STALE_MS 안의 만료분이면 즉시 돌려주고 뒤에서 갱신, 그보다 오래됐거나 무효화됐으면 새 조회를 기다린다. */
function usageEntry(entry, refresh, now = Date.now(), freshMs = localControl ? SDK_REPORT_CACHE_MS : CACHE_MS) {
    const age = entry ? now - entry.at : Infinity;
    if (age <= freshMs) return entry;
    if (age <= STALE_MS) {
        refresh().catch(() => { /* 다음 요청이 다시 시도한다. 직전 스냅샷은 그대로 둔다. */ });
        return entry;
    }
    return refresh();
}

const MANUAL_UNTIL_MS = 4102444800000;
const PRIOR_DEFAULT_BLOCK_SCOPE = 'ompweb:manual-off:prior-default';
const IDENTITY_KEYS = ['email', 'accountId', 'orgId', 'projectId'];
const CONTROL_TIMEOUT_MS = 15_000;
const RESET_PROVIDERS = ['openai-codex', 'anthropic'];
const EXPIRY_POLICY_FILE = 'cuelo-reset-expiry.json';
const RESET_LEDGER_FILE = 'cuelo-reset-expiry-attempts.json';
const EXPIRY_WINDOW_MS = 3_600_000;
const EXPIRY_SWEEP_MS = 60_000;
// 만료 창 근처의 리셋권이 없으면 점검은 이 시간 안의 성공 목록을 믿고 provider 조회를 건너뛴다(11-13: 매분 강제 조회가 Anthropic 429를 불렀다).
const EXPIRY_SKIP_MAX_AGE_MS = 10 * 60_000;
// 목록 조회가 실패(429 등)하면 그 provider의 자동 조회(만료 점검, 표시 캐시 갱신)를 이 시간 동안 쉰다. provider가 알려 준 대기가
// 더 길면 그만큼 쉰다. 12-11: 실패 뒤 최근 성공값이 없어 점검이 매분 강제 조회를 다시 보내 Anthropic 429가 풀리지 않았다.
// 사용자가 누른 리셋은 이 대기와 무관하게 바로 조회한다.
const LIST_FAILURE_BACKOFF_MS = 5 * 60_000;
// provider가 소비하지 않았다고 확정한 결과(SDK pi-ai auth/resets.ts·usage/claude-reset.ts·usage/openai-codex-reset.ts의 코드). 자동 점검은
// 즉시 다시 보내지 않고 다음 60초 점검에서 forced fresh 목록의 eligibility·쿨다운으로 다시 판단한다. 한도 거절도 여기 든다:
// Anthropic 429는 rate_limited(SDK가 새 claim의 pending을 지운다), 본문 code가 없는 Codex 429는 http_429다. 목록 조회가 한도에 걸린
// 계정(status.error, retryAfterMs)은 점검이 건너뛰므로 그 재시도 시점을 지킨다. 불확실(unknown_outcome·http_5xx·reset_unconfirmed·던짐),
// 이미 사용(already_redeemed), 인증(auth_error·http_401·http_403·no_account·account_unavailable)과 그 밖의 4xx는 자동으로 다시 보내지 않는다.
// cooldown은 Anthropic 목록이 쿨다운 동안 usable:false를 내므로 그 판정이 재시도 시점을 지킨다.
const DEFINITE_NOT_CONSUMED = ['nothing_to_reset', 'ineligible', 'cooldown', 'unavailable', 'offer_changed',
    'credit_list_failed', 'no_credit', 'rate_limited', 'http_429', 'not_sent'];
// 목록 조회가 429일 때 Anthropic 리셋의 근거로 쓰는 직전 성공값의 최대 나이.
const RESET_EVIDENCE_MAX_AGE_MS = 30 * 60_000;
const ATTEMPT_STATES = ['sending', 'reset', 'refused', 'unknown'];

function pick(source, keys) {
    return Object.fromEntries(keys.filter(key => source?.[key] !== undefined).map(key => [key, source[key]]));
}

// 단일 후보도 모순된 identity이면 결합하지 않는다. 증거 없는 결합 역시 금지한다.
function matchCredential(report, credentials) {
    const localId = report.metadata?.localCredentialId;
    const hasLocalId = Number.isSafeInteger(localId) && localId > 0;
    const candidates = credentials.filter(credential => {
        if (credential.provider !== report.provider) return false;
        if (hasLocalId && credential.credentialId !== localId) return false;
        let compared = hasLocalId;
        for (const key of IDENTITY_KEYS) {
            if (!report.metadata?.[key] || !credential[key]) continue;
            if (report.metadata[key] !== credential[key]) return false;
            compared = true;
        }
        return compared;
    });
    return candidates.length === 1 ? candidates[0] : null;
}

function safeReport(report) {
    return {
        ...pick(report, ['provider', 'fetchedAt', 'notes']),
        metadata: pick(report.metadata, [...IDENTITY_KEYS, 'orgName', 'planType', 'limitReached', 'localCredentialId']),
        limits: (report.limits || []).map(limit => ({
            ...pick(limit, ['id', 'label', 'status', 'notes']),
            scope: pick(limit.scope, ['provider', 'accountId', 'projectId', 'orgId', 'modelId', 'tier', 'windowId', 'shared']),
            amount: pick(limit.amount, ['used', 'limit', 'remaining', 'usedFraction', 'remainingFraction', 'unit']),
            ...(limit.window ? { window: pick(limit.window, ['id', 'label', 'durationMs', 'resetsAt', 'resetLabel']) } : {}),
        })),
        ...(report.resetCredits ? { resetCredits: {
            availableCount: report.resetCredits.availableCount,
            credits: (report.resetCredits.credits || []).map(credit => pick(credit, ['grantedAt', 'expiresAt', 'status'])),
        } } : {}),
    };
}

function savedReset(status, checkedAt = Date.now(), provider = 'openai-codex') {
    if (!status || status.error) return {
        state: 'unavailable', availableCount: null, checkedAt, credits: [], error: 'saved_reset_unavailable',
    };
    const credits = (status.credits || []).filter(credit => {
        const unexpired = !credit.expiresAt || !Number.isFinite(Date.parse(credit.expiresAt))
            || Date.parse(credit.expiresAt) > checkedAt;
        if (!unexpired) return false;
        return provider === 'anthropic'
            ? (credit.status ?? 'available') !== 'expired' && (credit.status ?? 'available') !== 'redeemed'
                && (credit.remainingCount ?? 0) > 0
            : (credit.status ?? 'available') === 'available';
    }).map(credit => ({
        ...pick(credit, ['program', 'remainingCount', 'usable', 'requiresLimit', 'clears', 'blocking', 'usedFractions', 'status']),
        id: credit.id, expiresAt: credit.expiresAt || null,
    }));
    const availableCount = provider === 'anthropic' && Number.isSafeInteger(status.availableCount)
        ? status.availableCount
        : credits.length;
    return {
        state: availableCount > 0 ? 'available' : 'empty',
        availableCount,
        checkedAt,
        credits,
        ...(provider === 'anthropic' ? pick(status, ['redeemableCount', 'nextCreditId', 'eligible', 'reason', 'cooldownUntil']) : {}),
        ...(status.unconfirmed ? { unconfirmed: true } : {}),
    };
}

// 보낸 리셋을 뺀 직전 목록. 확인 전 표시에만 쓰며 판정과 재사용에는 쓰지 않는다.
function withoutSpent(status, spentIds) {
    const spent = new Set(spentIds);
    let removed = 0;
    const credits = (status.credits || []).flatMap(credit => {
        if (!spent.has(credit.id)) return [credit];
        removed += 1;
        const left = (credit.remainingCount ?? 1) - 1;
        return left > 0 ? [{ ...credit, remainingCount: left }] : [];
    });
    const less = count => (Number.isSafeInteger(count) ? Math.max(0, count - removed) : count);
    const nextCreditId = credits.some(credit => credit.id === status.nextCreditId) ? status.nextCreditId : credits[0]?.id;
    return { ...status, credits, availableCount: less(status.availableCount), redeemableCount: less(status.redeemableCount),
        nextCreditId };
}

// 실패 원인을 로그에 남긴다. 토큰·이메일은 지운다.
function logResetFailure({ provider, credentialId, code, reason, error }) {
    const detail = [reason, error && (error.message || String(error))].filter(Boolean).map(redactSecrets).join(' | ') || code;
    console.warn(`[reset] failed provider=${provider ?? 'unknown'} credentialId=${credentialId} code=${code} reason=${detail}`);
}

function controlError(status, code, outcomeUnknown = false) {
    return Object.assign(new Error(code), { status, code, outcomeUnknown });
}

// 파일 없음·읽기 실패·잘못된 형식·enabled가 true가 아니면 모두 꺼짐이다.
function expiryPolicyEnabled(agentDir) {
    try {
        const policy = JSON.parse(fs.readFileSync(path.join(agentDir, EXPIRY_POLICY_FILE), 'utf8'));
        return policy !== null && typeof policy === 'object' && policy.enabled === true;
    } catch {
        return false;
    }
}

// 정책을 켰거나 예전에 켜서 기록이 남은 profile만 전송 기록을 쓴다. 기본 OFF 설치는 파일을 만들지 않는다.
function resetLedgerFile(control) {
    if (!control.agentDir) return null;
    const file = path.join(control.agentDir, RESET_LEDGER_FILE);
    return expiryPolicyEnabled(control.agentDir) || fs.existsSync(file) ? file : null;
}

// 권리 하나의 실체. 같은 id라도 만료(juniper 주간 재발급)나 남은 횟수(cedar)가 다르면 다른 권리다.
function resetGrant(provider, credentialId, credit) {
    return { provider, credentialId, creditId: credit.id,
        expiresAt: credit.expiresAt ?? null, remainingCount: credit.remainingCount ?? null };
}
const grantKey = grant => JSON.stringify([grant.provider, grant.credentialId, grant.creditId, grant.expiresAt, grant.remainingCount]);
// 같은 권리 실체의 미해결 시도는 수동·자동 모두 막는다. 자동은 그 밖에 이미 리셋됐거나 다시 보내면 안 되는 거절로 끝난
// 같은 권리도 다시 보내지 않는다(provider 목록이 늦게 반영돼도 재시작 뒤 중복 전송하지 않는다).
const blockingAttempt = (ledger, grant, origin) => ledger.attempts.find(entry => grantKey(entry) === grantKey(grant)
    && (entry.state === 'sending' || entry.state === 'unknown' || (origin === 'auto'
        && (entry.state === 'reset' || !DEFINITE_NOT_CONSUMED.includes(entry.code)))));
const blockingCode = entry => (entry.state === 'reset' ? 'already_reset'
    : entry.state === 'refused' ? 'attempt_settled' : 'attempt_unresolved');
// 같은 프로세스에 보관된 결과가 자동 재전송을 막는가. 소비하지 않았다고 확정한 결과만 막지 않는다.
const autoFinal = retained => !!retained && !(retained.result && DEFINITE_NOT_CONSUMED.includes(retained.result.code));

// 사용량·예비량은 보지 않는다. 만료가 양수로 남고 1시간 이내이며 provider가 지금 쓸 수 있다고 한 권리만 대상이다.
function expiryDue(provider, status, credit, now) {
    const left = (typeof credit.expiresAt === 'string' ? Date.parse(credit.expiresAt) : NaN) - now;
    if (!(left > 0 && left <= EXPIRY_WINDOW_MS)) return false;
    // SDK도 이 조건이면 보내지 않고 ineligible을 낸다(pi-ai auth/resets.ts). 쓸 수 없는 동안 시도를 소모하지 않는다.
    return provider !== 'anthropic' || (status.eligible === true && credit.usable === true
        && (status.redeemableCount ?? 0) >= 1 && status.nextCreditId === credit.id);
}

function readResetLedger(file) {
    let ledger;
    try {
        ledger = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        if (error.code === 'ENOENT') return { version: 1, attempts: [] };
        ledger = null;
    }
    // 행 하나라도 신원·상태가 깨졌으면 그 행이 막아야 할 권리를 알 수 없으므로 전체를 읽지 못한 것으로 본다(버리지 않는다).
    if (ledger?.version !== 1 || !Array.isArray(ledger.attempts) || !ledger.attempts.every(validAttempt)) {
        throw controlError(503, 'attempt_record_unavailable');
    }
    return ledger;
}

function validAttempt(entry) {
    return entry !== null && typeof entry === 'object' && typeof entry.id === 'string' && entry.id !== ''
        && RESET_PROVIDERS.includes(entry.provider) && Number.isSafeInteger(entry.credentialId) && entry.credentialId > 0
        && typeof entry.creditId === 'string' && entry.creditId !== ''
        && (entry.expiresAt === null || typeof entry.expiresAt === 'string')
        && (entry.remainingCount === null || Number.isFinite(entry.remainingCount))
        && (entry.origin === 'auto' || entry.origin === 'manual') && ATTEMPT_STATES.includes(entry.state)
        && (entry.state === 'sending' || typeof entry.code === 'string');
}

function writeResetLedger(file, ledger) {
    const temp = `${file}.${process.pid}.tmp`;
    const fd = fs.openSync(temp, 'w');
    try {
        fs.writeSync(fd, `${JSON.stringify(ledger, null, 2)}\n`);
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
}

// 전송 전 기록. 미해결 확인과 추가는 SDK의 프로세스 간 배타 잠금(withFileLock) 안에서 한 번에 한다.
async function claimResetAttempt(file, withFileLock, grant, origin, at) {
    if (typeof withFileLock !== 'function') throw controlError(503, 'attempt_record_unavailable');
    const id = randomUUID();
    try {
        await withFileLock(file, async () => {
            const ledger = readResetLedger(file);
            const blocking = blockingAttempt(ledger, grant, origin);
            if (blocking) throw controlError(409, blockingCode(blocking));
            ledger.attempts.push({ id, ...grant, origin, state: 'sending', claimedAt: new Date(at).toISOString() });
            writeResetLedger(file, ledger);
        });
    } catch (error) {
        throw error.status ? error : controlError(503, 'attempt_record_unavailable');
    }
    return id;
}

// 기록을 고치지 못하면 sending으로 남아 그 권리를 계속 막는다.
async function settleResetAttempt(file, withFileLock, id, state, code, at) {
    await withFileLock(file, async () => {
        const ledger = readResetLedger(file);
        const entry = ledger.attempts.find(value => value.id === id && value.state === 'sending');
        if (!entry) return;
        Object.assign(entry, { state, code, settledAt: new Date(at).toISOString() });
        writeResetLedger(file, ledger);
    });
}

function ledgerState(result, error) {
    if (error || result.outcomeUnknown || result.code === 'reset_unconfirmed') return 'unknown';
    return result.code === 'reset' ? 'reset' : 'refused';
}

// 인증 실패 tombstone의 사유를 화면용 코드로 줄인다. core의 원문 사유(provider 응답 조각)는 내보내지 않는다.
// 자리를 지키는 tombstone은 모두 인증 실패이므로 다시 로그인해야 쓸 수 있다.
function authError(cause) {
    const text = String(cause ?? '');
    if (/invalid_grant|refresh token (?:expired|not found|invalid)/i.test(text)) {
        return { code: 'refresh_expired', message: '로그인이 만료되었습니다. 다시 로그인하세요.', reloginRequired: true };
    }
    if (/invalidated|revoked|unauthorized|\b401\b/i.test(text)) {
        return { code: 'token_revoked', message: '인증이 취소되었습니다. 다시 로그인하세요.', reloginRequired: true };
    }
    return { code: 'auth_failed', message: '인증에 실패해 이 계정을 쓸 수 없습니다. 다시 로그인하세요.', reloginRequired: true };
}

// 계정 자리는 유지하고, 이 프로필에서 숨긴 인증 실패 건만 사용량에서 뺀다.
function hiddenAuthErrors(agentDir) {
    if (!agentDir) return {};
    try {
        const settings = JSON.parse(fs.readFileSync(path.join(agentDir, 'usage-hidden-auth-errors.json'), 'utf8'));
        return settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : {};
    } catch {
        return {};
    }
}

function isHiddenAuthError(hidden, provider, id, disabledAtMs) {
    return Number.isSafeInteger(disabledAtMs) && disabledAtMs > 0 && hidden[`${provider}:${id}`] === disabledAtMs;
}

// 동일 storage의 reload/cache도 함께 직렬화한다. 외부 CLI의 mutation까지 잠그지는 않는다.
function createControlFacade(getControl, invalidate = invalidateUsage, { now = Date.now } = {}) {
    let tail = Promise.resolve();
    let epoch = 0;
    let snapshot;
    let resets = new Map();
    let pendingDisplay;
    const lastGoodResets = new Map();
    const listBackoffUntil = new Map(); // provider -> 자동 조회를 다시 할 수 있는 시각. 무효화와 무관하게 유지한다.
    const listBackingOff = provider => now() < (listBackoffUntil.get(provider) ?? 0);
    const resetRequests = new Map(); // 진행 중인 `${id}:${creditId}` 요청. 끝나면 지운다.
    const settledResets = new Map(); // grantKey -> 전송한 권리의 결과. 같은 권리 실체에만 다시 돌려준다.
    const invalidateAll = () => {
        epoch += 1;
        snapshot = undefined;
        resets = new Map();
        pendingDisplay = undefined;
        invalidate();
    };
    const serialize = work => {
        invalidateAll();
        const result = tail.then(work);
        tail = result.catch(() => {}).finally(invalidateAll);
        return result;
    };
    const control = () => {
        const value = getControl();
        if (!value) throw controlError(503, 'management_unavailable');
        return value;
    };
    async function credentials(force = false) {
        await tail;
        if (!force && snapshot && Date.now() - snapshot.at < 5_000) return snapshot.credentials;
        const currentEpoch = epoch;
        const { storage } = control();
        await storage.reload();
        const entries = storage.credentials.snapshot().credentials;
        const blocks = storage.blocks.list(entries.map(entry => entry.id));
        // 계정 자리(oauthPosition)는 core가 정한다. 인증 실패로 비활성화된 계정도 재로그인 전까지 자기 자리를
        // 지키므로, 그 tombstone을 오류 행으로 함께 낸다. 자리 API가 없는 core에서는 자리·오류 행을 내지 않는다.
        const hasSeats = typeof storage.credentials.oauthSeatIds === 'function';
        const tombstones = hasSeats && typeof storage.credentials.listDisabled === 'function'
            ? await storage.credentials.listDisabled() : [];
        const seats = new Map();
        const seatOf = (provider, id) => {
            if (!seats.has(provider)) seats.set(provider, storage.credentials.oauthSeatIds(provider));
            const position = seats.get(provider).indexOf(id);
            return position >= 0 ? { oauthPosition: position } : {};
        };
        const result = entries.map(entry => {
            const providerKey = `${entry.provider}:${entry.credential.type}`;
            const own = blocks.filter(block => block.credentialId === entry.id);
            const manual = own.find(block => block.providerKey === providerKey
                && block.blockScope === '' && block.blockedUntilMs === MANUAL_UNTIL_MS);
            const auto = own.filter(block => block !== manual && block.blockScope !== PRIOR_DEFAULT_BLOCK_SCOPE
                && block.blockedUntilMs > Date.now());
            return {
                credentialId: entry.id, provider: entry.provider, credentialType: entry.credential.type,
                ...pick(entry.credential, IDENTITY_KEYS),
                disabled: !!manual,
                autoBlockedUntilMs: auto.length ? Math.max(...auto.map(block => block.blockedUntilMs)) : null,
                ...(hasSeats && entry.credential.type === 'oauth' ? seatOf(entry.provider, entry.id) : {}),
            };
        });
        for (const tombstone of tombstones) {
            if (tombstone.type !== 'oauth') continue;
            const seat = seatOf(tombstone.provider, tombstone.id);
            // 자리가 없는 tombstone은 교체·로그아웃으로 자리를 반납한 행이다. 사용자에게 할 일이 없다.
            if (seat.oauthPosition === undefined) continue;
            result.push({
                credentialId: tombstone.id, provider: tombstone.provider, credentialType: 'oauth',
                disabledAtMs: tombstone.disabledAtMs,
                ...pick(tombstone, IDENTITY_KEYS), ...seat, authError: authError(tombstone.cause),
            });
        }
        if (currentEpoch !== epoch) return credentials(true);
        snapshot = { at: Date.now(), credentials: result };
        return result;
    }
    async function creditStatuses(provider, force = false, signal) {
        const cached = resets.get(provider);
        if (!force && cached && (Date.now() - cached.at < CACHE_MS || listBackingOff(provider))) return cached;
        const currentEpoch = epoch;
        const { storage, baseUrlResolver } = control();
        const fetched = await storage.resets.list({
            provider, baseUrlResolver, signal: signal ?? AbortSignal.timeout(CONTROL_TIMEOUT_MS),
        });
        // 조회 한도(429 등)로 한 계정이 실패하면 30분 안의 직전 성공값을 표시에 유지한다. "확인 불가"로 깜빡이지 않게 한다.
        // 무효화와 무관한 별도 map이다. 강제(force) 조회의 호출자(리딤 확인·만료 점검)는 받은 그대로를 판정에 쓰고,
        // 표시 캐시에는 직전 성공값을 채운 결과만 넣는다. 강제 결과를 그대로 넣으면 60초 만료 점검이 429를 한 번
        // 맞을 때마다 다음 점검까지 표시가 "확인 불가"로 덮인다.
        const failed = fetched.filter(status => status.error);
        if (failed.length) {
            listBackoffUntil.set(provider, now() + Math.max(LIST_FAILURE_BACKOFF_MS, ...failed.map(status => status.retryAfterMs ?? 0)));
        } else if (currentEpoch === epoch) {
            listBackoffUntil.delete(provider);
        }
        const seenAt = Date.now();
        // 재시작 직후에는 메모리에 직전 성공값이 없다. 디스크 보고서로 채우지 않으면 「확인 불가」가 되어 리셋 버튼이 사라진다.
        for (const status of failed) {
            if (status.retryAfterMs !== undefined) await resetEvidence(provider, status.credentialId);
        }
        const shown = fetched.map(status => {
            const key = `${provider}:${status.credentialId}`;
            if (!status.error) {
                // A late display read must not restore the pre-refresh count on the next 429.
                if (currentEpoch === epoch) lastGoodResets.set(key, { at: seenAt, status });
                return status;
            }
            const prior = lastGoodResets.get(key);
            // 리셋 뒤 '확인 중' 목록은 다음 성공 조회가 대신할 때까지 둔다(30분 제한을 받지 않는다).
            return prior && (prior.unconfirmed || seenAt - prior.at < 30 * 60_000)
                ? (prior.unconfirmed ? { ...prior.status, unconfirmed: true } : prior.status) : status;
        });
        const at = Date.now();
        if (currentEpoch === epoch) resets.set(provider, { at, statuses: shown });
        return { at, statuses: force ? fetched : shown };
    }
    // 목록 조회가 한도에 걸렸을 때 쓸 직전 성공값. 메모리에 없으면(재시작 직후) SDK가 디스크에 보관한 사용량 보고서에서 읽는다.
    // 보고서의 리셋 목록은 그 조회가 실패하면 SDK가 이전 값을 이어 붙이므로 fetchedAt보다 오래됐을 수 있다. 그래서 남은 횟수가 1인
    // 권리만 인정한다. 이미 쓴 권리면 provider가 거절하므로 두 번 쓰이지 않는다.
    async function resetEvidence(provider, id) {
        if (provider !== 'anthropic') return undefined;
        const key = `${provider}:${id}`;
        const fresh = value => value && !value.unconfirmed && Date.now() - value.at < RESET_EVIDENCE_MAX_AGE_MS;
        // 메모리 값이 30분을 넘겼으면 그사이 갱신된 보고서가 있는지 다시 본다. 리셋 뒤 '확인 중' 값은 바꾸지 않는다.
        const replaceable = value => !value || (!value.unconfirmed && !fresh(value));
        if (replaceable(lastGoodResets.get(key))) {
            const { storage, baseUrlResolver } = control();
            const reports = await Promise.resolve(storage.usage.reports?.({ provider, baseUrlResolver,
                signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS) })).catch(() => null);
            const accounts = storage.credentials.snapshot().credentials
                .filter(entry => entry.provider === provider && entry.credential.type === 'oauth')
                .map(entry => ({ credentialId: entry.id, provider, ...pick(entry.credential, IDENTITY_KEYS) }));
            for (const report of reports ?? []) {
                const account = report.resetCredits && matchCredential(report, accounts);
                if (!account || !replaceable(lastGoodResets.get(`${provider}:${account.credentialId}`))) continue;
                lastGoodResets.set(`${provider}:${account.credentialId}`, { at: report.fetchedAt,
                    status: { ...report.resetCredits, provider, credentialId: account.credentialId, orgId: account.orgId } });
            }
        }
        const known = lastGoodResets.get(key);
        if (!fresh(known)) return undefined;
        return { at: known.at, status: { ...known.status,
            credits: (known.status.credits || []).filter(credit => credit.remainingCount === 1) } };
    }
    // SDK redeem은 보내기 직전 목록을 다시 읽어, 조회가 막히면 아무것도 보내지 않고 credit_list_failed를 낸다.
    // 그 원인이 조회 한도(429)일 때만 이미 확인한 권리 하나를 SDK의 전송 함수로 한 번 보낸다.
    // undefined나 credit_list_failed를 돌려주면 아무것도 보내지 않은 것이다.
    async function sendConfirmedClaudeReset(ctl, id, { status, checkedAt, limited }, creditId, requestId, signal) {
        const credit = status.credits?.find(value => value.id === creditId);
        if (!ctl.consumeClaudeReset || credit?.remainingCount !== 1) return undefined;
        let access;
        try {
            if (!limited) {
                const listed = (await creditStatuses('anthropic', true, signal)).statuses.find(value => value.credentialId === id);
                if (!listed?.error || listed.retryAfterMs === undefined) return undefined;
            }
            access = await ctl.storage.oauth.accessById('anthropic', id, { signal });
        } catch (cause) {
            return { code: 'credit_list_failed', cause };
        }
        if (!access?.ok) return { code: access ? 'account_unavailable' : 'no_account' };
        if (signal.aborted || Date.now() - checkedAt >= RESET_EVIDENCE_MAX_AGE_MS) return undefined;
        const sent = await ctl.consumeClaudeReset({
            accessToken: access.accessToken, orgId: status.orgId ?? access.orgId,
            baseUrl: status.baseUrl ?? ctl.baseUrlResolver?.('anthropic'),
            fetch: globalThis.fetch, signal, credit, redeemRequestId: requestId,
        });
        if (sent.ok) await Promise.resolve(ctl.storage.usage.invalidate?.('anthropic')).catch(() => {});
        return { code: sent.code, reason: sent.reason
            ?? (/^http_4/.test(sent.code) && sent.raw !== undefined ? JSON.stringify(sent.raw).slice(0, 1000) : undefined),
            ...(sent.raw instanceof Error ? { cause: sent.raw } : {}) };
    }
    // mutation 내부에서는 tail을 기다리는 조회 helper를 호출하지 않는다.
    async function mutationCredential(id) {
        const { storage } = control();
        await storage.reload();
        const entry = storage.credentials.snapshot().credentials.find(value => value.id === id);
        if (!entry) throw controlError(404, 'credential_not_found');
        const providerKey = `${entry.provider}:${entry.credential.type}`;
        const blocks = storage.blocks.list([id]).filter(block => block.providerKey === providerKey);
        const manual = blocks.find(block => block.blockScope === '' && block.blockedUntilMs === MANUAL_UNTIL_MS);
        const priorDefault = blocks.find(block => block.blockScope === PRIOR_DEFAULT_BLOCK_SCOPE);
        const defaultAuto = blocks.find(block => block.blockScope === ''
            && block.blockedUntilMs !== MANUAL_UNTIL_MS && block.blockedUntilMs > Date.now());
        return { storage, entry, providerKey, manual, priorDefault, defaultAuto };
    }
    // Only display reads share a pass. Redemption and expiry checks need their own live evidence.
    function displayCreditStatuses() {
        const { storage } = control();
        if (pendingDisplay?.storage === storage) return pendingDisplay.promise;
        const statuses = new Map();
        const promise = Promise.all(RESET_PROVIDERS.map(async provider => {
            try { statuses.set(provider, await creditStatuses(provider)); } catch {
                // One unavailable provider must not hide the other's status.
            }
        })).then(() => statuses).finally(() => {
            if (pendingDisplay?.promise === promise) pendingDisplay = undefined;
        });
        pendingDisplay = { storage, promise };
        return promise;
    }
    async function enrich(raw) {
        const usage = {
            ...pick(raw, ['generatedAt', 'notes']),
            reports: (raw.reports || []).filter(report => activeUsageProvider(report.provider)).map(safeReport),
            ...(raw.accountsWithoutUsage ? { accountsWithoutUsage: raw.accountsWithoutUsage.filter(account => activeUsageProvider(account.provider)).map(account =>
                pick(account, ['provider', 'type', ...IDENTITY_KEYS, 'orgName', 'enterpriseUrl', 'authorizedAt'])) } : {}),
            ...(raw.disabledCredentials ? { disabledCredentials: raw.disabledCredentials.filter(account => activeUsageProvider(account.provider)).map(account => ({
                ...pick(account, ['id', 'provider', 'type', ...IDENTITY_KEYS, 'orgName', 'disabledAtMs']),
                cause: 'credential_disabled',
            })) } : {}),
            ...(raw.capacity ? { capacity: Object.fromEntries(Object.entries(raw.capacity).filter(([provider]) => activeUsageProvider(provider)).map(([provider, stats]) => [
                provider, stats.map(stat => pick(stat, ['window', 'durationMs', 'meter', 'accounts', 'usedAccounts', 'remainingAccounts'])),
            ])) } : {}),
        };
        try {
            const startEpoch = epoch;
            const all = await credentials();
            const hidden = usage.disabledCredentials?.length || all.some(account => account.authError)
                ? hiddenAuthErrors(control().agentDir) : {};
            if (usage.disabledCredentials) {
                usage.disabledCredentials = usage.disabledCredentials.filter(account =>
                    !isHiddenAuthError(hidden, account.provider, account.id, account.disabledAtMs));
            }
            usage.brokerOk = true;
            const creditsByProvider = await displayCreditStatuses();
            if (startEpoch !== epoch) return enrich(raw);
            const joined = new Set();
            // 인증 실패 행은 사용량 보고서와 결합하지 않는다. 같은 identity의 활성 계정 보고서를 가져가면 안 된다.
            const usable = all.filter(credential => !credential.authError);
            for (const report of usage.reports) {
                const credential = matchCredential(report, usable);
                if (!credential) {
                    report.accountRole = 'usage-only';
                    if (RESET_PROVIDERS.includes(report.provider)) report.savedReset = savedReset(undefined, Date.now(), report.provider);
                    continue;
                }
                Object.assign(report, pick(credential, ['credentialId', 'disabled', 'autoBlockedUntilMs', 'oauthPosition']));
                joined.add(credential.credentialId);
                if (RESET_PROVIDERS.includes(report.provider)) {
                    const credits = creditsByProvider.get(report.provider);
                    report.savedReset = savedReset(
                        credits?.statuses.find(status => status.credentialId === credential.credentialId),
                        credits?.at, report.provider);
                }
            }
            for (const credential of all) {
                if (!activeUsageProvider(credential.provider) || joined.has(credential.credentialId) || !control().storage.usage.providerFor(credential.provider)) continue;
                if (credential.authError) {
                    if (isHiddenAuthError(hidden, credential.provider, credential.credentialId, credential.disabledAtMs)) continue;
                    // 수동 OFF·쿨다운 상태와 섞지 않는다. 그 id의 block은 재로그인 뒤 다시 보인다.
                    usage.reports.push({
                        provider: credential.provider, fetchedAt: 0, limits: [],
                        accountRole: 'auth-error',
                        metadata: pick(credential, IDENTITY_KEYS),
                        ...pick(credential, ['credentialId', 'oauthPosition', 'authError']),
                    });
                    continue;
                }
                usage.reports.push({
                    provider: credential.provider, fetchedAt: 0, limits: [],
                    accountRole: 'control-only',
                    metadata: pick(credential, IDENTITY_KEYS),
                    ...pick(credential, ['credentialId', 'disabled', 'autoBlockedUntilMs', 'oauthPosition']),
                    ...(RESET_PROVIDERS.includes(credential.provider) ? { savedReset: savedReset(
                        creditsByProvider.get(credential.provider)?.statuses.find(status => status.credentialId === credential.credentialId),
                        creditsByProvider.get(credential.provider)?.at, credential.provider) } : {}),
                });
            }
        } catch {
            usage.brokerOk = false;
            usage.brokerError = 'management_unavailable';
            for (const report of usage.reports) {
                delete report.credentialId;
                delete report.disabled;
                delete report.autoBlockedUntilMs;
                delete report.oauthPosition;
                if (RESET_PROVIDERS.includes(report.provider)) report.savedReset = savedReset(undefined, Date.now(), report.provider);
            }
        }
        // 화면이 순서를 기억할 안정 키. credential id(없으면 provider 계정 id)로 만들고 email은 쓰지 않는다.
        for (const report of usage.reports) {
            if (Number.isSafeInteger(report.credentialId) && report.credentialId > 0) report.accountKey = `${report.provider}:${report.credentialId}`;
            else if (report.metadata?.accountId) report.accountKey = `${report.provider}:acct:${report.metadata.accountId}`;
        }
        return usage;
    }
    function setDisabled(id, disabled) {
        return serialize(async () => {
            const { storage, providerKey, manual, priorDefault, defaultAuto } = await mutationCredential(id);
            if (disabled && !manual) {
                if (defaultAuto) storage.blocks.upsert({
                    credentialId: id, providerKey, blockScope: PRIOR_DEFAULT_BLOCK_SCOPE,
                    blockedUntilMs: defaultAuto.blockedUntilMs,
                });
                storage.blocks.upsert({
                    credentialId: id, providerKey, blockScope: '', blockedUntilMs: MANUAL_UNTIL_MS,
                });
            }
            if (!disabled) {
                if (manual) storage.blocks.delete(id, providerKey, '');
                if (priorDefault?.blockedUntilMs > Date.now()) storage.blocks.upsert({
                    credentialId: id, providerKey, blockScope: '', blockedUntilMs: priorDefault.blockedUntilMs,
                });
                if (priorDefault) storage.blocks.delete(id, providerKey, PRIOR_DEFAULT_BLOCK_SCOPE);
            }
            const actual = storage.blocks.list([id]).some(block => block.providerKey === providerKey
                && block.blockScope === '' && block.blockedUntilMs === MANUAL_UNTIL_MS);
            if (actual !== disabled) throw controlError(502, 'credential_update_failed');
            return { ok: true, credentialId: id, disabled: actual };
        });
    }
    function redeem(id, body) {
        if (body?.confirm !== true || typeof body.creditId !== 'string' || !body.creditId.trim()
            || body.creditId.length > 512 || Object.keys(body).some(key => key !== 'confirm' && key !== 'creditId')) {
            return Promise.reject(controlError(400, 'confirmation_required'));
        }
        return requestReset(id, body.creditId, null);
    }
    // 같은 계정·권리의 수동/자동 요청은 진행 중인 하나를 함께 기다린다.
    function requestReset(id, creditId, auto) {
        const key = `${id}:${creditId}`;
        const pending = resetRequests.get(key);
        if (pending) {
            // 자동 요청이 전송 직전 재확인에서 멈췄으면 수동 요청은 자기 확인 절차로 다시 시작한다.
            return auto ? pending : pending.catch(error => error.code === 'expiry_not_due'
                ? requestReset(id, creditId, null) : Promise.reject(error));
        }
        const request = serialize(() => sendReset(id, creditId, auto));
        resetRequests.set(key, request);
        const forget = () => { if (resetRequests.get(key) === request) resetRequests.delete(key); };
        request.then(forget, forget);
        return request;
    }
    async function sendReset(id, creditId, auto) {
        const target = await mutationCredential(id);
        try {
            return await sendCredentialReset(id, creditId, auto, target);
        } catch (error) {
            error.provider = target.entry.provider; // 실패 로그용. 응답에는 싣지 않는다.
            throw error;
        }
    }
    async function sendCredentialReset(id, creditId, auto, { storage, entry, manual }) {
        if (!RESET_PROVIDERS.includes(entry.provider) || entry.credential.type !== 'oauth') {
            throw controlError(400, 'unsupported_provider');
        }
        if (manual) throw controlError(409, 'account_disabled');
        const signal = AbortSignal.timeout(CONTROL_TIMEOUT_MS);
        // 수동 요청은 1분 안의 성공 목록에 그 권리가 있고 아직 결과를 보관하지 않은 권리면 다시 조회하지 않는다.
        // 전송 직전 SDK가 그 계정 목록을 새로 읽어 다시 확인한다. 보관한 권리를 가리키면 갱신됐을 수 있으니 새로 읽는다.
        // 자동 전송은 만료 시각과 정책 재확인을 위해 늘 새 목록을 읽는다.
        const recent = auto ? undefined : lastGoodResets.get(`${entry.provider}:${id}`);
        const recentCredit = recent && !recent.unconfirmed && Date.now() - recent.at < CACHE_MS
            ? savedReset(recent.status, recent.at, entry.provider).credits.find(value => value.id === creditId) : undefined;
        let status;
        let checkedAt;
        let limited = false;
        if (recentCredit && !settledResets.has(grantKey(resetGrant(entry.provider, id, recentCredit)))) {
            ({ status, at: checkedAt } = recent);
        } else {
            // 자동 전송은 조회 대기 중이면 목록을 다시 두드리지 않는다. 수동은 늘 한 번 읽는다.
            const live = auto && listBackingOff(entry.provider) ? undefined : await creditStatuses(entry.provider, true, signal);
            status = live?.statuses.find(value => value.credentialId === id);
            checkedAt = live?.at;
            if (!live || (status?.error && status.retryAfterMs !== undefined)) {
                const known = await resetEvidence(entry.provider, id);
                if (known?.status.credits.some(value => value.id === creditId)) {
                    ({ status, at: checkedAt } = known);
                    limited = true;
                } else if (!live) throw controlError(429, 'rate_limited');
            }
        }
        if (status?.error && status.retryAfterMs !== undefined) throw controlError(429, 'rate_limited');
        if (!status || status.error) throw controlError(502, 'credit_list_failed');
        const credit = savedReset(status, checkedAt, entry.provider).credits.find(value => value.id === creditId);
        if (!credit || (entry.provider === 'anthropic' && (status.eligible !== true || credit.usable !== true))) {
            throw controlError(409, 'credit_unavailable');
        }
        // 전송한 결과는 그 권리 실체에 묶어 보관한다. 불확실한 결과를 다시 보내지 않고,
        // 새로 발급된 같은 id의 권리나 남은 다음 회차에는 지난 결과를 돌려주지 않는다.
        const grant = resetGrant(entry.provider, id, credit);
        const retained = settledResets.get(grantKey(grant));
        // A confirmed mismatch may leave the requested grant untouched. A new manual confirmation
        // may try it again; automatic expiry sweeps must never repeat that mutation.
        if (retained && autoFinal(retained) && (auto || !retained.result?.consumedCreditIds?.length)) {
            if (retained.error) throw retained.error;
            return retained.result;
        }
        const ctl = control();
        const autoAllowed = () => !auto.stopped() && expiryPolicyEnabled(ctl.agentDir)
            && expiryDue(entry.provider, status, credit, now());
        if (auto && !autoAllowed()) throw controlError(409, 'expiry_not_due');
        // 자동 전송은 항상 durable 기록을 잡은 뒤에만 나간다. 정책 파일을 다시 읽은 결과로 기록을 건너뛰지 않는다.
        const ledger = auto ? path.join(ctl.agentDir, RESET_LEDGER_FILE) : resetLedgerFile(ctl);
        const attempt = ledger && await claimResetAttempt(ledger, ctl.withFileLock, grant, auto ? 'auto' : 'manual', now());
        if (auto && !autoAllowed()) {
            await settleResetAttempt(ledger, ctl.withFileLock, attempt, 'refused', 'not_sent', now());
            throw controlError(409, 'expiry_not_due');
        }
        let result;
        let error;
        try {
            let outcome = await storage.resets.redeem({
                target: { provider: entry.provider, credentialId: id, creditId },
                baseUrlResolver: ctl.baseUrlResolver,
                signal,
            });
            if (entry.provider === 'anthropic' && outcome.code === 'credit_list_failed') {
                outcome = await sendConfirmedClaudeReset(ctl, id, { status, checkedAt, limited }, creditId,
                    attempt || randomUUID(), signal) ?? outcome;
            }
            const known = ['reset', 'already_redeemed', 'no_credit', 'nothing_to_reset',
                'no_account', 'account_unavailable', 'credit_list_failed',
                'ineligible', 'offer_changed', 'reset_unconfirmed', 'cooldown', 'rate_limited', 'auth_error', 'unavailable'];
            const code = known.includes(outcome.code) || /^http_[1-5]\d\d$/.test(outcome.code)
                ? outcome.code : 'unknown_outcome';
            result = { ok: code === 'reset', credentialId: id, creditId, code,
                ...(code === 'unknown_outcome' || /^http_5/.test(code) ? { outcomeUnknown: true } : {}),
                ...(entry.provider === 'anthropic' && typeof outcome.reason === 'string' ? { reason: outcome.reason } : {}),
                ...(entry.provider === 'anthropic' && Array.isArray(outcome.consumedCreditIds)
                    ? { consumedCreditIds: outcome.consumedCreditIds } : {}) };
            if (code !== 'reset') {
                logResetFailure({ provider: entry.provider, credentialId: id,
                    code: code === outcome.code ? code : `${code}(${outcome.code})`, reason: outcome.reason, error: outcome.cause });
            }
        } catch (cause) {
            logResetFailure({ provider: entry.provider, credentialId: id, code: 'reset_outcome_unknown', error: cause });
            error = controlError(502, 'reset_outcome_unknown', true);
        }
        settledResets.set(grantKey(grant), error ? { error } : { result });
        // 보낸 뒤에는 provider 쪽 잔량이 바뀌었을 수 있어 보내기 전 성공값을 그대로 쓰지 않는다. 성공한 Anthropic 리셋만
        // 쓴 리셋을 뺀 직전 목록을 다음 성공 조회 전까지 '확인 중'으로 표시한다(11-13 사용자 결정: 리셋 직후 조회가
        // 429로 몇 분 막혀 남은 리셋이 안 보였다). 이 값은 수동 재사용과 만료 점검 건너뛰기에 쓰지 않는다.
        // 기준은 전송 직전 확인한 목록이다. 전송 중 다른 조회가 바꾼 lastGood 값을 쓰면 쓴 리셋을 두 번 뺄 수 있다.
        // 조회·전송 한도로 거절된 것은 잔량을 바꾸지 않으므로 다음 시도의 근거로 남긴다.
        const goodKey = `${entry.provider}:${id}`;
        if (entry.provider !== 'anthropic' || !['rate_limited', 'credit_list_failed'].includes(result?.code)) lastGoodResets.delete(goodKey);
        if (entry.provider === 'anthropic' && result?.code === 'reset') {
            lastGoodResets.set(goodKey, { at: Date.now(), unconfirmed: true,
                status: withoutSpent(status, result.consumedCreditIds?.length ? result.consumedCreditIds : [creditId]) });
        }
        if (ledger) {
            await settleResetAttempt(ledger, ctl.withFileLock, attempt, ledgerState(result, error), (result ?? error).code, now())
                .catch(() => console.warn('[reset-expiry] attempt record not settled; it keeps blocking that credit'));
        }
        if (error) throw error;
        return result;
    }
    // 만료 임박 리셋권 점검 한 번. 정책이 꺼져 있으면 계정도 provider도 조회하지 않는다.
    async function sweepExpiring(stopped = () => false) {
        const ctl = getControl();
        if (!ctl?.agentDir || !expiryPolicyEnabled(ctl.agentDir)) return { enabled: false, outcomes: [] };
        const outcomes = [];
        const accounts = (await credentials(true)).filter(account => RESET_PROVIDERS.includes(account.provider)
            && account.credentialType === 'oauth' && !account.disabled && !account.authError);
        const ledger = readResetLedger(path.join(ctl.agentDir, RESET_LEDGER_FILE));
        for (const provider of RESET_PROVIDERS) {
            const ids = new Set(accounts.filter(account => account.provider === provider).map(account => account.credentialId));
            if (!ids.size) continue;
            const backingOff = listBackingOff(provider);
            if (backingOff && provider !== 'anthropic') continue;
            const recentlyQuiet = [...ids].every(credentialId => {
                const prior = lastGoodResets.get(`${provider}:${credentialId}`);
                return prior && !prior.unconfirmed && Date.now() - prior.at < EXPIRY_SKIP_MAX_AGE_MS
                    && !savedReset(prior.status, prior.at, provider).credits.some(credit => {
                        const left = (typeof credit.expiresAt === 'string' ? Date.parse(credit.expiresAt) : NaN) - now();
                        return !(left > EXPIRY_WINDOW_MS + EXPIRY_SWEEP_MS);
                    });
            });
            if (recentlyQuiet) continue;
            // 만료 창 근처면 목록을 새로 읽는다(쿨다운·usable 변화를 만료 창 안에서 놓치지 않는다). 전송 직전 확인은 따로 한다.
            let statuses;
            try {
                statuses = backingOff ? [...ids].map(credentialId => ({ credentialId, error: 'backing_off', retryAfterMs: 0 }))
                    : (await creditStatuses(provider, true)).statuses;
            } catch { continue; }
            for (const listed of statuses) {
                // 조회가 한도에 막힌 동안에도 직전 성공값으로 만료 직전 권리를 놓치지 않는다.
                const status = ids.has(listed.credentialId) && listed.error && listed.retryAfterMs !== undefined
                    ? (await resetEvidence(provider, listed.credentialId))?.status ?? listed : listed;
                if (!ids.has(status.credentialId) || status.error) continue;
                for (const credit of savedReset(status, now(), provider).credits) {
                    const grant = resetGrant(provider, status.credentialId, credit);
                    if (!expiryDue(provider, status, credit, now()) || autoFinal(settledResets.get(grantKey(grant)))
                        || blockingAttempt(ledger, grant, 'auto')) continue;
                    if (stopped() || !expiryPolicyEnabled(ctl.agentDir)) return { enabled: true, outcomes };
                    try {
                        const result = await requestReset(status.credentialId, credit.id, { stopped });
                        outcomes.push({ provider, credentialId: status.credentialId, code: result.code });
                    } catch (error) {
                        outcomes.push({ provider, credentialId: status.credentialId, code: error.code || 'management_unavailable',
                            ...(error.outcomeUnknown ? { outcomeUnknown: true } : {}) });
                    }
                }
            }
        }
        return { enabled: true, outcomes };
    }
    // /credits가 "그 API를 키로 쓰고 있는가"만 묻는다. 공급자 이름만 내고 자격 증명 내용은 내지 않는다.
    async function apiKeyProviders() {
        const list = await credentials();
        return new Set(list.filter(account => account.credentialType === 'api_key' && !account.disabled).map(account => account.provider));
    }
    return { enrich, setDisabled, redeem, sweepExpiring, invalidate: invalidateAll, apiKeyProviders };
}

let localControl;
let controlLoader;
let credentialChangeHook;
const facade = createControlFacade(() => localControl);
let controlRequest = 0;
let boundRequest = 0;

function bindControl(next, request) {
    if (request < boundRequest) return;
    boundRequest = request;
    if (localControl?.storage !== next?.storage) {
        facade.invalidate();
        source = usageSource();
    }
    localControl = next;
}

/**
 * 웹 서버는 control 을 고정 handle 로 쥐지 않는다. 요청과 점검마다 loader 를 다시 불러 지금의 omp runtime 에서
 * 만든다(runtime 이 무효화되면 다음 호출이 새 것을 받는다).
 */
function useControlLoader(loader) {
    controlLoader = loader;
    if (!loader) bindControl(undefined, ++controlRequest);
}
async function refreshControl() {
    if (!controlLoader) return;
    const request = ++controlRequest;
    try {
        bindControl(await controlLoader(), request);
    } catch {
        if (localControl) console.warn('usage account management unavailable; CLI usage/models remain available');
        bindControl(undefined, request);
    }
}
/** 계정 ON/OFF·리셋이 control 에 닿은 뒤 부른다. 웹 서버는 여기서 자기 runtime·모델 캐시를 무효화한다. */
function onCredentialChange(hook) {
    credentialChangeHook = hook;
}
function notifyCredentialChange() {
    try { credentialChangeHook?.(); } catch (error) {
        console.warn(`[usage] credential change hook failed: ${error && error.message ? error.message : error}`);
    }
}
// ---------------------------------------------------------------------------
// 구간(24시간 슬롯) 실측.
//
// `omp usage --json` 은 계정→한도 축의 현재 스냅샷만 주고 시계열이 없다. 그래서 패널의
// "하루 몫"은 창 길이를 날짜 수로 나눈 정적 상수였고(7일 창이면 계정이 무엇을 하든 항상
// 14.3%), 사용자가 계정을 바꿀 근거가 되지 못했다. 여기서 폴링마다 표본을 남겨 리셋 시각
// 기준 24시간 구간의 실제 소비량을 낸다.
//
// 기록은 최소다. 표본은 (관측 시각, 사용률) 두 값뿐이고, 계열 키는 이메일이 아니라
// provider + credentialId(없으면 accountId/orgId) + limit.id 다. 파일이 없거나 깨졌으면
// quality 를 estimate 로 낮출 뿐이고, 어떤 경우에도 서버 프로세스를 죽이지 않는다
// (2026-09-16: 처리되지 않은 rejection 하나가 프로세스를 끝내 모든 페이지가 502 를 받았다).
const DAY_MS = 86_400_000;
const SAMPLE_FILE = process.env.OMP_USAGE_SAMPLE_FILE
    || path.join(os.homedir(), '.omp', 'ompweb-usage-samples.json');
// 표본은 "구간 경계 직전의 마지막 표본"을 찾을 때만 쓴다. 경계가 지난 첫 폴링에서 기준선을
// 고정하므로 그 뒤로는 오래된 표본이 필요 없다. 고정은 항상 정리보다 먼저 일어난다.
const SAMPLE_RETENTION_MS = 3 * 3_600_000;
const MAX_SAMPLES = 400; // 3시간 × 60초 폴링 = 180. 이상 폴링까지 감안한 상한이다
const MAX_SERIES = 64; // 계정×한도. 실제는 한 자릿수다
const SERIES_TTL_MS = 30 * DAY_MS;
// 경계 표본이 이 안에 있으면 실측(exact), 더 오래됐으면 추정(approx)이다.
const SLOT_EXACT_GAP_MS = CACHE_MS;
// resetsAt 이 이만큼 움직이면 다른 창이다(실제로는 창 길이만큼 움직인다). 초 단위 흔들림으로
// 창 identity 가 깨져 기록이 매번 버려지는 것을 막는 여유값이다.
const SAME_WINDOW_MS = 600_000;
// 이보다 작은 하락은 provider 반올림 잡음으로 본다. 기록을 버리지 않고 0 으로 바닥만 잡는다.
const DROP_EPSILON_PCT = 0.5;

// 같은 profile 을 쓰는 웹 서버 두 개(포트가 다른 CUELO)가 같은 파일에 쓸 수 있다. 그래서 폴링마다
// 파일을 새로 읽고(수정 시각은 연달아 쓴 두 교체를 가르지 못한다), 임시 파일 이름에 pid 를 넣어 서로의 임시 파일을 덮지 않는다.
function createSampleStore(file = SAMPLE_FILE) {
    let state;
    /** 파일의 기록. 없거나 읽을 수 없거나 깨졌으면 undefined 다. */
    function readFile() {
        try {
            const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (parsed?.version === 1 && parsed.series && typeof parsed.series === 'object') {
                return { version: 1, series: parsed.series };
            }
        } catch { /* 아래에서 처리한다 */ }
        return undefined;
    }
    function load() {
        if (state) return state;
        // 처음 읽을 때 없거나 깨진 파일은 빈 기록과 같다. 그 결과는 quality: estimate 다.
        state = readFile() ?? { version: 1, series: {} };
        return state;
    }
    return {
        /**
         * 한 폴링의 시작. 다른 프로세스의 최근 기록까지 파일에서 다시 읽는다. 다시 읽지 못하면 가진 기록을
         * 그대로 쓴다. 빈 기록으로 바꾸면 이번 flush 가 파일의 유효한 기록을 지운다.
         */
        refresh() {
            if (!state) return;
            const fresh = readFile();
            if (fresh) state = fresh;
        },
        series(key) {
            const all = load().series;
            const record = all[key];
            if (record && Array.isArray(record.samples)) return record;
            all[key] = { resetsAt: 0, samples: [], baseline: null, first: null, offset: 0, at: 0 };
            return all[key];
        },
        flush(now = Date.now()) {
            if (!state) return;
            const all = state.series;
            for (const [key, record] of Object.entries(all)) {
                if (!(now - record.at < SERIES_TTL_MS)) delete all[key];
            }
            const keys = Object.keys(all);
            if (keys.length > MAX_SERIES) {
                for (const key of keys.sort((left, right) => all[right].at - all[left].at).slice(MAX_SERIES)) {
                    delete all[key];
                }
            }
            try {
                fs.mkdirSync(path.dirname(file), { recursive: true });
                const temp = `${file}.${process.pid}.tmp`;
                fs.writeFileSync(temp, JSON.stringify(state));
                fs.renameSync(temp, file); // 교체는 원자적이다. 반쯤 쓰인 파일을 읽는 일이 없다
            } catch { /* 기록은 편의 기능이다. 쓰지 못해도 응답은 그대로 나간다 */ }
        },
    };
}

// 구간은 리셋 시각에서 24시간씩 거꾸로 센다. 자정 기준이 아니다. 하루 이하 창(5시간 등)은
// 창 자체가 구간이라 나눌 것이 없으므로 구간을 내지 않는다.
function slotBounds(window, now) {
    const resetsAt = Number(window?.resetsAt);
    const durationMs = Number(window?.durationMs);
    if (!Number.isFinite(resetsAt) || !Number.isFinite(durationMs) || durationMs <= DAY_MS) return null;
    const remainingMs = resetsAt - now;
    if (remainingMs <= 0) return null;
    const slotCount = Math.max(1, Math.ceil(durationMs / DAY_MS));
    const slotsLeft = Math.min(slotCount, Math.max(1, Math.ceil(remainingMs / DAY_MS)));
    const slotEnd = resetsAt - (slotsLeft - 1) * DAY_MS;
    return {
        slotStart: slotEnd - DAY_MS,
        slotEnd,
        slotIndex: slotCount - slotsLeft,
        slotCount,
        slotsLeft,
        windowStart: resetsAt - durationMs,
        quotaPct: 100 / slotCount,
    };
}

// 표본 하나를 반영하고 현재 구간의 실측을 낸다. 기준선은 세 경로로만 정해진다.
//   1) 구간 시작이 창 시작보다 앞이면(창의 첫 구간) 기준선은 정의상 0 이다 → exact, 표본 불필요
//   2) 그 구간에 대해 이미 고정해 둔 기준선
//   3) 같은 창의 표본 중 구간 시작 이하의 최신 것. 이때 고정한다
// 기준선이 없으면(구간 시작 무렵 서버가 꺼져 있었다 등) 두 보조 계산을 함께 낸다
// (2026-11-09 사용자 결정 「A, B 둘 다」). quality 는 estimate 다.
//   A) usedPct: 이 구간에서 처음 본 값부터 늘어난 양. 실제보다 적을 수는 있어도 많지는 않다
//   B) paceOver: 창의 누적 사용률이 오늘 구간 끝까지의 누적 몫((slotIndex+1)×quotaPct) 이상이다
// 표본과 기준선은 provider 값에 하락 보정값(offset)을 더한 연속 척도로 저장한다.
function trackSlot(record, bounds, resetsAt, pct, observedAt) {
    // 창 identity. resetsAt 이 다르면 다른 창의 표본이고 비교 대상이 아니다.
    if (!(Math.abs(record.resetsAt - resetsAt) <= SAME_WINDOW_MS)) {
        Object.assign(record, { resetsAt, samples: [], baseline: null, first: null, offset: 0 });
    }
    const last = record.samples[record.samples.length - 1];
    let level = pct + (record.offset || 0);
    if (last && level < last[1] - DROP_EPSILON_PCT) {
        // 같은 창에서 사용률이 줄었다(provider 반올림·보정, 창을 유지한 리셋). 이미 쓴 양은 그대로
        // 쓴 것이므로 기록을 버리지 않고, 줄어든 만큼을 보정값에 쌓아 이전 표본·기준선과 같은 척도로
        // 이어 센다. 예전처럼 기록을 버리면 그 구간이 끝날 때까지 quality 가 unknown 으로 남았다
        // (2026-11-09: 1포인트 반올림 하락 하나로 계정의 하루 몫 판정이 하루 종일 꺼졌다).
        record.offset = (record.offset || 0) + (last[1] - level);
        level = last[1];
    }
    let baseline = null;
    if (bounds.slotStart <= bounds.windowStart) {
        baseline = { i: bounds.slotIndex, p: 0, t: bounds.slotStart };
    } else if (record.baseline && record.baseline.i === bounds.slotIndex) {
        baseline = record.baseline;
    } else {
        const candidate = record.samples.findLast(([at]) => at <= bounds.slotStart);
        if (candidate) {
            baseline = { i: bounds.slotIndex, p: candidate[1], t: candidate[0] };
            record.baseline = baseline;
        }
    }
    // 보조 계산 A 의 출발점. 이 구간에서 처음 본 값을 고정한다(보존 3시간보다 오래 이어져도 남는다).
    let first = null;
    if (!baseline) {
        if (!(record.first && record.first.i === bounds.slotIndex)) {
            const seen = record.samples.find(([at]) => at >= bounds.slotStart);
            record.first = { i: bounds.slotIndex, p: seen ? seen[1] : level, t: seen ? seen[0] : observedAt };
        }
        first = record.first;
    }
    const appended = !last || last[0] !== observedAt;
    if (appended) {
        record.samples.push([observedAt, level]);
        record.at = observedAt;
        const cutoff = observedAt - SAMPLE_RETENTION_MS;
        if (record.samples[0][0] <= cutoff) record.samples = record.samples.filter(([at]) => at > cutoff);
        if (record.samples.length > MAX_SAMPLES) record.samples = record.samples.slice(-MAX_SAMPLES);
    }
    const gapMs = baseline ? Math.max(0, bounds.slotStart - baseline.t) : null;
    return {
        appended,
        daySlot: {
            slotStart: bounds.slotStart,
            slotEnd: bounds.slotEnd,
            slotIndex: bounds.slotIndex,
            slotCount: bounds.slotCount,
            slotsLeft: bounds.slotsLeft,
            baselinePct: baseline ? baseline.p : null,
            usedPct: baseline ? Math.max(0, level - baseline.p) : Math.max(0, level - first.p),
            quotaPct: bounds.quotaPct,
            quality: !baseline ? 'estimate' : gapMs <= SLOT_EXACT_GAP_MS ? 'exact' : 'approx',
            gapMs,
            ...(baseline ? {} : {
                firstSeenAt: first.t,
                paceOver: pct >= (bounds.slotIndex + 1) * bounds.quotaPct,
            }),
        },
    };
}

// 계열 키. 안정 식별자가 없으면 기록하지 않는다 — 이메일은 키로 쓰지 않는다.
function seriesKey(report, limit) {
    const identity = Number.isSafeInteger(report.credentialId) && report.credentialId > 0
        ? `c${report.credentialId}`
        : report.metadata?.accountId ? `a${report.metadata.accountId}`
            : report.metadata?.orgId ? `g${report.metadata.orgId}` : null;
    return identity && limit.id ? `${report.provider}|${identity}|${limit.id}` : null;
}

function applyDaySlots(usage, store, now = Date.now()) {
    let appended = false;
    store.refresh?.();
    for (const report of usage.reports || []) {
        // 관측 시각은 provider 가 답한 시점이다. 60초 캐시를 두 번 서빙해도 표본은 하나다.
        const fetchedAt = Number(report.fetchedAt);
        const observedAt = Number.isFinite(fetchedAt) && fetchedAt > 0 ? Math.min(fetchedAt, now) : now;
        for (const limit of report.limits || []) {
            const usedFraction = limit.amount?.usedFraction;
            if (!Number.isFinite(usedFraction) || usedFraction < 0) continue;
            const bounds = slotBounds(limit.window, now);
            const key = bounds && seriesKey(report, limit);
            if (!key) continue;
            const tracked = trackSlot(store.series(key), bounds, Number(limit.window.resetsAt),
                usedFraction * 100, observedAt);
            limit.daySlot = tracked.daySlot;
            appended = appended || tracked.appended;
        }
    }
    if (appended) store.flush(now);
    return usage;
}

const sampleStore = createSampleStore();

async function buildUsageBody(controls = facade, readUsage) {
    // 주입된 readUsage는 테스트 경로다. 표본은 실제 provider 스냅샷만 남긴다.
    if (readUsage) return JSON.stringify(await controls.enrich(await readUsage()));
    const owner = source;
    let entry;
    try {
        entry = await usageEntry(owner.cache, fetchUsage);
    } catch {
        entry = owner.cache;
    }
    // A replacement can finish while the provider or the account status is loading.
    // Never join the old provider's numbers to the new runtime's account rows.
    if (owner !== source) return buildUsageBody(controls);
    if (!entry) {
        if (!localControl) throw controlError(502, 'usage_unavailable');
        // Keep account controls available without treating a failed first read as fresh usage.
        entry = { body: '{"reports":[]}', stale: true };
    }
    const usage = await controls.enrich(JSON.parse(entry.body));
    if (owner !== source) return buildUsageBody(controls);
    if (entry.stale || entry.at === 0) usage.stale = true;
    // 구간 실측은 편의 기능이다. 실패해도 사용량 응답 자체는 그대로 나가야 한다.
    try { applyDaySlots(usage, sampleStore); } catch { /* daySlot 없이 내보낸다 = 기록 부족 */ }
    return JSON.stringify(usage);
}


// ---------------------------------------------------------------------------
// 모델별 집계. `omp usage` 는 계정·한도 축만 있어서 "이번 주 토큰을 어느 모델이 먹었나"를
// 답하지 못한다. 그 데이터는 `omp stats` 쪽에 있다.
//
// `omp stats --json` 은 호출할 때마다 세션 JSONL 을 stats.db 로 재인덱싱한다(그래서 DB 를
// 직접 읽지 않는다 — 직접 읽으면 마지막 동기화 시점의 낡은 스냅샷이 나온다). 대신 stdout
// 앞에 "Syncing session files..." 같은 진행 문구가 붙으므로 첫 '{' 부터 잘라 쓴다.
//
// 재인덱싱이 있어 /usage 보다 무겁다. 캐시를 길게 잡고 패널이 자동 폴링하지 않게 한다.
const STATS_CACHE_MS = 120_000;
// 콜드 실행 실측이 133s(세션 파일 동기화 포함)라 90s 는 항상 죽었다. 실측의 2배 남짓으로 둔다.
const STATS_TIMEOUT_MS = 300_000;
const DAILY_DAYS = 14; // 일별 표는 최근 구간만 낸다. 전체를 내면 payload 가 계속 커진다.
let statsCache = null; // { at, body }
let statsInflight = null;

function ompStats() {
    return new Promise((resolve, reject) => {
        execFile(
            OMP,
            ['stats', '--json'],
            { maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: STATS_TIMEOUT_MS },
            (err, stdout) => {
                if (err) return reject(err);
                const text = String(stdout);
                const at = text.indexOf('{');
                if (at < 0) return reject(new Error('omp stats --json 에 JSON 이 없다'));
                try {
                    resolve(JSON.parse(text.slice(at)));
                } catch (e) {
                    reject(new Error(`omp stats --json 파싱 실패: ${e.message}`));
                }
            },
        );
    });
}

// `omp models --json --kind all` 의 provider/id 별 메타데이터. 가격이 없다는 것과 무료라는 것,
// 캐시를 보고하지 못하는 wire 라는 것은 비용 0·캐시 0 숫자로는 가를 수 없고 이 카드로만 가른다.
function modelCatalog(text) {
    const at = text.indexOf('{');
    if (at < 0) throw new Error('omp models --json 에 JSON 이 없다');
    const catalog = new Map();
    for (const model of JSON.parse(text.slice(at)).models || []) {
        if (!model || typeof model.provider !== 'string' || typeof model.id !== 'string') continue;
        catalog.set(`${model.provider}/${model.id}`, { kind: model.kind, pricingStatus: model.pricingStatus, cost: model.cost });
    }
    return catalog;
}

// 0 나눗셈을 피하면서 비율을 낸다. 분모가 0 이면 값 자체를 만들지 않는다(null).
function per(total, count) {
    return count > 0 ? total / count : null;
}

// 캐시율 분모는 prompt 입력 전부(input + cacheRead + cacheWrite)다. core cacheRate 는 cacheWrite 를
// 빼서 Anthropic 처럼 새 prefix 를 cacheWrite 로 보고하는 provider 만 높게 보였다.
// 판정 wire(kind judge)는 core judgment tokenUsage 가 cacheRead/cacheWrite 를 0 으로 고정해 캐시를
// 보고할 수 없다(not-reported). 카탈로그에 없는 모델의 캐시 0 은 미지원인지 실제 0 인지 알 수 없다
// (unknown). 둘 다 0% 로 내지 않는다.
function cacheOf(m, meta) {
    const read = m.totalCacheReadTokens || 0;
    const write = m.totalCacheWriteTokens || 0;
    const prompt = (m.totalInputTokens || 0) + read + write;
    if (meta && meta.kind === 'judge') return { cacheStatus: 'not-reported', read: 0, prompt: 0 };
    if (!meta && read + write === 0) return { cacheStatus: 'unknown', read: 0, prompt: 0 };
    return { cacheStatus: 'reported', cacheRate: prompt > 0 ? read / prompt : undefined, read, prompt };
}

// 비용 0 은 무료일 수도, 가격표가 없을 수도 있다. 카드의 pricingStatus 로만 가른다.
//   priced: 가격표로 매긴 비용 / free: 카드가 무료라고 밝힘 / unpriced: 매길 가격이 없음(0 은 미상) /
//   partial: 기록된 비용은 있으나 일부 요청이 미가격이거나 지금 카드가 그 비용을 보증하지 못함(하한).
function pricingOf(cost, unpricedRequests, meta) {
    const status = meta && meta.pricingStatus;
    if (cost > 0) return unpricedRequests > 0 || status !== 'fixed' ? 'partial' : 'priced';
    if (unpricedRequests > 0) return 'unpriced';
    if (status === 'free') return 'free';
    if (status === 'fixed') return 'priced';
    return 'unpriced';
}

const COMPLETE_PRICING = new Set(['priced', 'free']);

// stats 원본은 크고(모델×시간 시계열 두 개) 패널이 쓰지 않는 필드가 많다. 필요한 축만
// 남겨 보낸다. 축은 세 개다: 모델 / agent 종류 / 최근 일별 모델 비용.
// catalog 은 modelCatalog() 결과이고, 조회에 실패하면 null 이다. 그때는 아무 0 도 확정하지 않는다.
function shapeStats(raw, catalog) {
    const overall = raw.overall || {};
    const totalCost = overall.totalCost || 0;
    const metaOf = (provider, model) => (catalog ? catalog.get(`${provider}/${model}`) : undefined);

    let cacheRead = 0;
    let cachePrompt = 0;
    let cacheExcludedModels = 0;
    const pricingByModel = new Map();
    const models = (raw.byModel || []).map(m => {
        const tokens = (m.totalInputTokens || 0) + (m.totalOutputTokens || 0)
            + (m.totalCacheReadTokens || 0) + (m.totalCacheWriteTokens || 0);
        const meta = metaOf(m.provider, m.model);
        const cache = cacheOf(m, meta);
        if (cache.cacheStatus === 'reported') {
            cacheRead += cache.read;
            cachePrompt += cache.prompt;
        } else {
            cacheExcludedModels += 1;
        }
        const pricing = m.referenceCost ? 'priced' : pricingOf(m.totalCost || 0, m.unpricedRequests || 0, meta);
        pricingByModel.set(`${m.provider}/${m.model}`, pricing);
        return {
            model: m.model,
            provider: m.provider,
            requests: m.totalRequests || 0,
            cost: m.totalCost || 0,
            pricing,
            ...(m.referenceCost ? { referenceCost: true } : {}),
            costShare: totalCost > 0 ? (m.totalCost || 0) / totalCost : 0,
            costPerRequest: pricing === 'unpriced' ? null : per(m.totalCost || 0, m.totalRequests || 0),
            tokens,
            tokensPerRequest: per(tokens, m.totalRequests || 0),
            outputPerRequest: per(m.totalOutputTokens || 0, m.totalRequests || 0),
            cacheRate: cache.cacheRate,
            cacheStatus: cache.cacheStatus,
            avgTtft: m.avgTtft,
            avgTokensPerSecond: m.avgTokensPerSecond,
            errorRate: m.errorRate,
        };
    }).sort((a, b) => b.cost - a.cost);
    const unpricedModels = models.filter(model => !COMPLETE_PRICING.has(model.pricing)).length;
    const costComplete = unpricedModels === 0;

    // byAgentType 에는 모델별 분해가 없어 미가격 요청이 어느 종류에 속했는지 모른다. 전체에 하나라도
    // 미가격이 있으면 모든 종류의 비용을 하한으로 둔다(보수적).
    const agents = (raw.byAgentType || []).map(a => {
        const tokens = (a.totalInputTokens || 0) + (a.totalOutputTokens || 0)
            + (a.totalCacheReadTokens || 0) + (a.totalCacheWriteTokens || 0);
        return {
            agentType: a.agentType,
            requests: a.totalRequests || 0,
            cost: a.totalCost || 0,
            costComplete,
            costShare: totalCost > 0 ? (a.totalCost || 0) / totalCost : 0,
            costPerRequest: per(a.totalCost || 0, a.totalRequests || 0),
            tokensPerRequest: per(tokens, a.totalRequests || 0),
        };
    }).sort((a, b) => b.cost - a.cost);

    // costSeries 는 (일자, 모델) 단위 비용이다. 날짜로 묶어 최근 것부터 낸다. 그날 그 모델의 비용이
    // 완전한지는 모델 전체 판정에 그날의 core 미가격 표시와 기록 비용을 겹쳐 가른다.
    const byDay = new Map();
    for (const point of raw.costSeries || []) {
        if (!point || typeof point.timestamp !== 'number') continue;
        let day = byDay.get(point.timestamp);
        if (!day) byDay.set(point.timestamp, (day = { timestamp: point.timestamp, cost: 0, models: [] }));
        const cost = point.cost || 0;
        const modelPricing = pricingByModel.get(`${point.provider}/${point.model}`);
        const pricing = COMPLETE_PRICING.has(modelPricing) && !(point.unpricedRequests > 0)
            ? modelPricing
            : cost > 0 ? 'partial' : 'unpriced';
        day.cost += cost;
        day.models.push({ model: point.model, provider: point.provider, cost, pricing });
    }
    const daily = [...byDay.values()]
        .sort((a, b) => b.timestamp - a.timestamp)
        .slice(0, DAILY_DAYS)
        .map(day => ({
            timestamp: day.timestamp,
            cost: day.cost,
            costComplete: day.models.every(model => COMPLETE_PRICING.has(model.pricing)),
            models: day.models.sort((a, b) => b.cost - a.cost),
        }));

    return {
        generatedAt: Date.now(),
        range: { from: overall.firstTimestamp, to: overall.lastTimestamp },
        overall: {
            requests: overall.totalRequests || 0,
            failedRequests: overall.failedRequests || 0,
            errorRate: overall.errorRate,
            cost: totalCost,
            costComplete,
            unpricedModels,
            tokens: (overall.totalInputTokens || 0) + (overall.totalOutputTokens || 0)
                + (overall.totalCacheReadTokens || 0) + (overall.totalCacheWriteTokens || 0),
            // 보고한 모델만의 비율이다. cacheExcludedModels > 0 이면 전체 provider 비율이 아니다.
            cacheRate: cachePrompt > 0 ? cacheRead / cachePrompt : undefined,
            cacheExcludedModels,
            // core 값: 가격이 있는 요청만으로 계산된다. costComplete 가 false 면 그 부분집합의 절감률이다.
            cacheSavings: overall.cacheSavings,
            avgTtft: overall.avgTtft,
            avgDuration: overall.avgDuration,
        },
        models,
        agents,
        daily,
    };
}

function ompModels() {
    return omp(['models', '--json', '--kind', 'all']).then(modelCatalog);
}

function fetchStats() {
    if (statsInflight) return statsInflight;
    statsInflight = (async () => {
        try {
            // 카드 조회가 실패해도 집계는 낸다. catalog=null 이면 모든 0 이 미상으로 표시된다.
            const [raw, catalog] = await Promise.all([
                ompStats(),
                ompModels().catch((error) => {
                    console.error(`[models catalog] ${error && error.message ? error.message : error}`);
                    return null;
                }),
            ]);
            // A valid empty history reports zero requests and an empty model list.
            if (!Number.isFinite(raw?.overall?.totalRequests) || !Array.isArray(raw.byModel)) {
                throw new Error('omp stats --json: missing request count or model list');
            }
            let priced = raw;
            try {
                const { withReferenceCosts } = await import('./model-reference-cost.mjs');
                priced = await withReferenceCosts(raw, catalog);
            } catch (error) {
                // An older or unavailable read-only index must not hide the recorded totals.
                console.warn('[models] reference prices unavailable:', error.message);
            }
            const body = JSON.stringify(shapeStats(priced, catalog));
            statsCache = { at: Date.now(), body };
            return statsCache;
        } finally {
            statsInflight = null;
        }
    })();
    return statsInflight;
}

async function buildStatsBody() {
    let entry = statsCache;
    if (!entry || Date.now() - entry.at > STATS_CACHE_MS) entry = await fetchStats();
    return entry.body;
}

// ---------------------------------------------------------------------------
// API 크레딧 추정(GET /credits, POST /credits/settings).
//
// Hive에는 잔액 API도 사용량 API도 없다. 사용자가 한 번 입력한 총액·시작일에서 이 PC의 세션 jsonl
// (model_usage provider hive + provider hive assistant 메시지)로 센 추정 사용액을 빼서 추정 잔액을 낸다(2026-10-26 사용자 결정).
// 금액은 모두 추정이다. 단가를 모르는 모델·토큰 종류는 0이 아니라 미상(null)이고, 그때 잔액은 상한(≤)이다.
//
// 잔액(balances, 2026-11-03 사용자 요청 "현재쓰이는것들만"): 이 PC가 선불 크레딧으로 쓰는 API 중 지금 설정된 경로가 가리키고
// 기간 안에 유료(키) 사용 기록이 있는 것만 낸다. 잔액을 읽는 공식 API가 지금 가진 키로는 없어서(Exa는 별도 Team Management
// 서비스 키, TypeSafe·Hive는 콘솔뿐, Anthropic 비용 API는 admin 키) 결제 화면에서 보고 적은 값과 그 확인 시각만 저장한다.
// 공급자에 요청을 보내지 않는다. 지금 보이지 않는 지갑의 기록은 파일에 그대로 둔다.
const CREDITS_FILE_NAME = 'cuelo-api-credits.json';
const USAGE_SCAN_MS = 30_000;
const DEFAULT_WINDOW_DAYS = 30; // 시작일을 입력하기 전에 보여 줄 기간
const MAX_CREDIT_USD = 1_000_000;
const SCAN_CHUNK_BYTES = 8 * 1024 * 1024;

// 단가: USD / 1M tokens. Hive — https://thehive.ai/pricing (2026-10-26). cacheWrite는 DeepSeek의 cache miss 입력이라 입력 단가로 매긴다.
const HIVE_PRICES = {
    'deepseek-ai/deepseek-v4.1-flash-1017': { input: 0.10, output: 0.35, cacheRead: 0.003 },
    'zai-org/glm-5.3-flash': { input: 0.05, output: 0.17, cacheRead: 0.01 },
};
const CREDIT_PRICE_SOURCES = {
    hive: ['https://thehive.ai/pricing'],
    checked: '2026-10-26',
};

// 단가 표는 고정 키만 쓴다. 세션 기록에서 온 이름(예: "constructor")이 Object.prototype을 집지 않게 한다.
const own = (table, key) => (Object.hasOwn(table, key) ? table[key] : null);

function creditError(status, code) {
    return Object.assign(new Error(code), { status, code });
}

const pad2 = value => String(value).padStart(2, '0');
function localDay(ms) {
    const date = new Date(ms);
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}
function dayStartMs(day) {
    const [y, m, d] = day.split('-').map(Number);
    return new Date(y, m - 1, d).getTime();
}
function addDays(day, count) {
    const [y, m, d] = day.split('-').map(Number);
    return localDay(new Date(y, m - 1, d + count).getTime());
}
function parseDay(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const [y, m, d] = value.split('-').map(Number);
    const date = new Date(y, m - 1, d);
    return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d ? value : null;
}

/** 지갑 설정 하나를 검사한다. today가 있으면 미래 시작일을 거절한다(저장할 때만). */
function validateCreditSetting(value, today) {
    if (value === null) return null;
    if (value === undefined || typeof value !== 'object' || Array.isArray(value)) throw creditError(400, 'invalid_credit_settings');
    const totalUsd = value.totalUsd;
    if (typeof totalUsd !== 'number' || !Number.isFinite(totalUsd) || totalUsd <= 0 || totalUsd > MAX_CREDIT_USD) {
        throw creditError(400, 'invalid_total');
    }
    const startDate = parseDay(value.startDate);
    if (!startDate) throw creditError(400, 'invalid_start_date');
    if (today && startDate > today) throw creditError(400, 'start_date_in_future');
    return { totalUsd, startDate };
}

const BALANCE_WALLETS = ['deepseek', 'hive', 'exa', 'typesafe', 'anthropic'];
const BALANCE_MIN_OBSERVED_MS = Date.UTC(2020, 0, 1);
const BALANCE_CLOCK_SKEW_MS = 5 * 60_000;

/** 결제 화면에서 본 잔액 하나를 검사한다. 0은 확인한 잔액이다. nowMs가 있으면 미래 시각을 거절한다(저장할 때만). */
function validateBalance(value, nowMs) {
    if (value === null) return null;
    if (value === undefined || typeof value !== 'object' || Array.isArray(value)) throw creditError(400, 'invalid_balance');
    const { amountUsd, observedAt } = value;
    if (typeof amountUsd !== 'number' || !Number.isFinite(amountUsd) || amountUsd < 0 || amountUsd > MAX_CREDIT_USD) {
        throw creditError(400, 'invalid_balance');
    }
    if (!Number.isSafeInteger(observedAt) || observedAt < BALANCE_MIN_OBSERVED_MS) throw creditError(400, 'invalid_observed_at');
    if (nowMs !== undefined && observedAt > nowMs + BALANCE_CLOCK_SKEW_MS) throw creditError(400, 'observed_at_in_future');
    return { amountUsd, observedAt };
}

/**
 * raw를 함께 반환해 기존 파일의 알 수 없는 항목과 다른 지갑의 잔액을 보존한다.
 * 파일을 읽는 것 자체가 실패하면(ENOENT 제외) ioError로 알려 저장이 덮어쓰지 않게 한다.
 * 한 항목이 깨져도 다른 항목은 읽고, 깨진 항목은 미상(null)과 settings_unreadable로 알린다.
 */
function readCreditSettings(file) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    } catch (error) {
        return error.code === 'ENOENT'
            ? { hive: null, balances: {}, raw: null }
            : { hive: null, balances: {}, raw: null, error: 'settings_unreadable', ioError: true };
    }
    let raw = null;
    try { raw = JSON.parse(text); } catch { /* 문법이 깨진 파일은 되살릴 내용이 없다 */ }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== 1) {
        return { hive: null, balances: {}, raw: null, error: 'settings_unreadable' };
    }
    let error;
    let hive = null;
    try { hive = validateCreditSetting(raw.hive ?? null); } catch { error = 'settings_unreadable'; }
    const balances = {};
    const stored = raw.balances ?? {};
    if (typeof stored !== 'object' || Array.isArray(stored)) error = 'settings_unreadable';
    else {
        for (const wallet of BALANCE_WALLETS) {
            if (!Object.hasOwn(stored, wallet)) continue;
            try { balances[wallet] = validateBalance(stored[wallet]); } catch { error = 'settings_unreadable'; }
        }
    }
    return { hive, balances, raw, ...(error ? { error } : {}) };
}

/**
 * 지금 설정된 경로. `<agentDir>/config.yml`을 core와 같은 해석기(Bun.YAML)로 읽어 최상위 modelRoles를 본다.
 * 파일이 없거나, YAML로 읽히지 않거나, modelRoles가 매핑이 아니거나, Bun이 아닌 런타임(node 대체 실행)이면 지어내지 않고
 * null(읽지 못함)이다. 설정이 없을 때의 core 기본값과 프로젝트별 설정 덮어쓰기는 보지 않는다(전역 설정 기준).
 * Anthropic API 대체는 core가 쓰는 키 파일이 있는지만 본다(내용은 읽지 않는다).
 */
function readCreditRoutes(dir) {
    const yaml = globalThis.Bun?.YAML;
    if (typeof yaml?.parse !== 'function') return null;
    let config;
    try {
        config = yaml.parse(fs.readFileSync(path.join(dir, 'config.yml'), 'utf8'));
    } catch {
        return null;
    }
    const roles = config?.modelRoles;
    if (!roles || typeof roles !== 'object' || Array.isArray(roles)) return null;
    let fallbackKey = false;
    try {
        fallbackKey = fs.statSync(path.join(dir, 'anthropic-fallback-api-key')).size > 0;
    } catch (error) {
        if (error.code !== 'ENOENT') return null;
    }
    const values = Object.values(roles).filter(value => typeof value === 'string');
    return {
        hive: values.some(value => value.startsWith('hive/')),
        exa: roles.web === 'web/exa',
        typesafe: typeof roles.judge === 'string' && roles.judge.startsWith('typesafe/'),
        anthropic: fallbackKey,
    };
}

// PC-local 파일. 0600으로 새 임시 파일을 만든 뒤 rename한다(쓰다 끊겨도 원본이 반쯤 바뀌지 않는다).
function writePrivateJson(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
        try {
            fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        fs.renameSync(temp, file);
    } catch (error) {
        fs.rmSync(temp, { force: true });
        throw error;
    }
}

function hivePrice(model) {
    return own(HIVE_PRICES, String(model).toLowerCase());
}

function hiveCost(price, usage) {
    return (usage.input * price.input + usage.output * price.output + usage.cacheRead * price.cacheRead
        + usage.cacheWrite * price.input) / 1e6;
}

/** Hive 사용 기록을 모델 행(용도별 내역 포함)으로 모은다. sinceMs 이전 기록은 뺀다. */
function hiveRows(events, sinceMs) {
    const rows = new Map();
    const blank = () => ({ requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
    for (const event of events) {
        if (event.ts < sinceMs) continue;
        const key = String(event.model).toLowerCase();
        let row = rows.get(key);
        if (!row) {
            const price = hivePrice(event.model);
            row = { model: event.model, ...blank(), costUsd: price ? 0 : null, pricing: price ? 'exact' : 'unknown', purposes: new Map() };
            rows.set(key, row);
        }
        let purpose = row.purposes.get(event.purpose);
        if (!purpose) {
            purpose = { purpose: event.purpose, ...blank(), costUsd: row.costUsd === null ? null : 0 };
            row.purposes.set(event.purpose, purpose);
        }
        for (const target of [row, purpose]) {
            target.requests += 1;
            target.inputTokens += event.input;
            target.outputTokens += event.output;
            target.cacheReadTokens += event.cacheRead;
            target.cacheWriteTokens += event.cacheWrite;
        }
        const price = hivePrice(event.model);
        if (price) {
            const cost = hiveCost(price, event);
            row.costUsd += cost;
            purpose.costUsd += cost;
        }
    }
    return [...rows.values()]
        .map(row => ({ ...row, purposes: [...row.purposes.values()].sort((a, b) => b.requests - a.requests) }))
        .sort((a, b) => b.requests - a.requests);
}

/**
 * 지갑 합계: 추정 사용액, 총액이 있으면 추정 잔액. 미상 행·관측 안 된 날이 있으면 사용액은 하한, 잔액은 상한이다.
 * 상한 단가 행이 섞이면 알려진 합계 자체가 실제보다 클 수 있어 그 하한·상한이 성립하지 않으므로 표시하지 않는다.
 */
function walletTotals(rows, setting, complete = true) {
    const spentUsd = rows.reduce((sum, row) => sum + (row.costUsd ?? 0), 0);
    const spentComplete = complete && rows.every(row => row.costUsd !== null);
    const upperBoundRows = rows.some(row => row.pricing === 'upper-bound');
    const totalUsd = setting?.totalUsd ?? null;
    return {
        spentUsd, spentComplete, totalUsd,
        remainingUsd: totalUsd === null ? null : totalUsd - spentUsd,
        remainingUpperBound: totalUsd !== null && !spentComplete && !upperBoundRows,
        upperBoundRows,
    };
}

/**
 * Anthropic 유료 API 사용: core가 api-key로 나갔다고 적은 기록만 모델·용도별로 모은다. 금액은 core가 그 요청에 남긴
 * usage.cost(공개 단가 추정)이고 청구서·잔액이 아니다. oauth 기록과 자격이 적히지 않은 기록은 세기만 하고 빼며,
 * coverageSince는 이 기간 안에서 자격 종류가 처음 적힌 기록의 시각이다(그 뒤로 빠짐없이 적혔다는 보증은 아니다).
 * 토큰이 하나도 없는 응답(한도 거절·오류)은 요청 수에 넣지 않는다.
 */
function anthropicUsage(events, sinceMs) {
    const rows = new Map();
    const blank = () => ({ requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
        costUsd: null, unpricedRequests: 0 });
    const blankCosts = () => Object.fromEntries(COST_CATEGORIES.map(key => [key, { usd: 0, known: true }]));
    let coverageSince = null;
    let oauthRequests = 0;
    let unattributedRequests = 0;
    for (const event of events) {
        if (event.provider !== 'anthropic' || event.ts < sinceMs) continue;
        // 토큰 없는 응답도 자격 종류가 적혔다면 기록이 남고 있다는 근거다. 요청 수에만 넣지 않는다.
        if (event.credentialKind !== null) coverageSince = coverageSince === null ? event.ts : Math.min(coverageSince, event.ts);
        if (event.input + event.output + event.cacheRead + event.cacheWrite === 0) continue;
        if (event.credentialKind === 'oauth') { oauthRequests += 1; continue; }
        if (event.credentialKind !== 'api-key') { unattributedRequests += 1; continue; }
        const key = event.model.toLowerCase();
        let row = rows.get(key);
        if (!row) {
            row = { model: event.model, ...blank(), costs: blankCosts(), purposes: new Map() };
            rows.set(key, row);
        }
        let purpose = row.purposes.get(event.purpose);
        if (!purpose) {
            purpose = { purpose: event.purpose, ...blank() };
            row.purposes.set(event.purpose, purpose);
        }
        // 요청 금액은 검증한 범주 금액의 합이다. 한 범주라도 미상이면 그 요청은 미상으로 세고, 아는 부분만 하한에 더한다.
        const knownParts = COST_CATEGORIES.map(category => event.cost[category]).filter(value => value !== null);
        const eventComplete = knownParts.length === COST_CATEGORIES.length;
        const eventKnownUsd = knownParts.reduce((sum, value) => sum + value, 0);
        for (const target of [row, purpose]) {
            target.requests += 1;
            target.inputTokens += event.input;
            target.outputTokens += event.output;
            target.cacheReadTokens += event.cacheRead;
            target.cacheWriteTokens += event.cacheWrite;
            if (!eventComplete) target.unpricedRequests += 1;
            if (eventComplete || eventKnownUsd > 0) target.costUsd = (target.costUsd ?? 0) + eventKnownUsd;
        }
        for (const category of COST_CATEGORIES) {
            const value = event.cost[category];
            if (value === null) row.costs[category].known = false;
            else row.costs[category].usd += value;
        }
    }
    // 범주 금액은 그 범주의 모든 요청 값이 있을 때만 낸다. 일부만 알면 미상(null)이다.
    const list = [...rows.values()]
        .map(row => ({
            ...row,
            costs: Object.fromEntries(COST_CATEGORIES.map(key => [key, row.costs[key].known ? row.costs[key].usd : null])),
            purposes: [...row.purposes.values()].sort((a, b) => b.requests - a.requests),
        }))
        .sort((a, b) => b.requests - a.requests);
    // 유료 요청이 있는데 아는 금액이 하나도 없으면 사용액도 미상(null)이다. 요청이 없을 때만 0이다.
    const priced = list.filter(row => row.costUsd !== null);
    return {
        coverageSince, oauthRequests, unattributedRequests, rows: list,
        spentUsd: list.length > 0 && priced.length === 0 ? null : priced.reduce((sum, row) => sum + row.costUsd, 0),
        spentComplete: list.every(row => row.unpricedRequests === 0),
    };
}

// 세션 기록에서 읽는 provider. Anthropic은 core가 요청마다 남긴 usage.credentialKind("oauth"|"api-key")로만
// 유료 API를 가른다(2026-10-29 Main·CoreRemaining 합의). 이 값이 없는 기록은 어느 자격으로 나갔는지 모르는 것이다.
// typesafe는 직통 키 판정(Jev)이라 기록 자체가 유료 사용이다. Exa는 web_search 결과(details.response.provider)로만 남는다.
const USAGE_PROVIDERS = new Set(['deepseek', 'hive', 'anthropic', 'typesafe']);
const CREDENTIAL_KINDS = new Set(['oauth', 'api-key']);
const COST_CATEGORIES = ['input', 'output', 'cacheRead', 'cacheWrite'];

// fork·branch 세션은 원본 entry를 id·시각까지 그대로 복사한다. 요청은 하나이므로 이 키로 한 번만 센다.
const entryKey = entry => (entry.id ? `${entry.id}:${entry.timestamp}` : null);

function usageEvent(line) {
    let entry;
    try { entry = JSON.parse(line); } catch { return null; }
    let usage;
    let model;
    let purpose;
    let provider;
    if (entry?.type === 'model_usage' && USAGE_PROVIDERS.has(entry.provider)) {
        provider = entry.provider;
        usage = entry.usage;
        model = entry.model;
        purpose = typeof entry.purpose === 'string' && entry.purpose ? entry.purpose : 'model_usage';
    } else if (entry?.type === 'message' && entry.message?.role === 'assistant' && USAGE_PROVIDERS.has(entry.message.provider)) {
        provider = entry.message.provider;
        usage = entry.message.usage;
        model = entry.message.model;
        purpose = 'session';
    } else if (entry?.type === 'message' && entry.message?.role === 'toolResult' && entry.message.toolName === 'web_search'
        && entry.message.details?.response?.provider === 'exa') {
        const ts = Date.parse(entry.timestamp);
        return Number.isFinite(ts) ? { provider: 'exa', ts, model: 'web_search', purpose: 'web_search', input: 0, output: 0, cacheRead: 0, cacheWrite: 0, key: entryKey(entry) } : null;
    } else {
        return null;
    }
    const ts = Date.parse(entry.timestamp);
    if (!Number.isFinite(ts) || typeof model !== 'string' || !usage || typeof usage !== 'object') return null;
    const count = value => (Number.isFinite(value) && value > 0 ? value : 0);
    const event = { provider, ts, model, purpose, input: count(usage.input), output: count(usage.output),
        cacheRead: count(usage.cacheRead), cacheWrite: count(usage.cacheWrite), key: entryKey(entry) };
    if (provider === 'anthropic') {
        event.credentialKind = CREDENTIAL_KINDS.has(usage.credentialKind) ? usage.credentialKind : null;
        event.cost = recordedCost(usage.cost, event);
    }
    return event;
}

/**
 * core가 기록한 비용(usage.cost)을 범주별로 읽는다. 값이 없거나 숫자가 아니면 미상(null)이다. 토큰이 있는데 0으로
 * 적힌 범주도 미상이다: core는 가격표를 못 찾으면 0을 남기므로 0을 무료로 볼 수 없다. 요청 합계는 이 범주 값에서만
 * 만든다(usage.cost.total은 범주가 빠져도 숫자일 수 있어 쓰지 않는다).
 */
function recordedCost(cost, tokens) {
    const known = (value, used) => (Number.isFinite(value) && value >= 0 && (value > 0 || used === 0) ? value : null);
    const source = cost && typeof cost === 'object' ? cost : {};
    return Object.fromEntries(COST_CATEGORIES.map(key => [key, known(source[key], tokens[key])]));
}

const USAGE_MARKERS = [...USAGE_PROVIDERS, 'exa'].map(provider => Buffer.from(`"${provider}"`));

/**
 * 세션 jsonl 증분 스캐너. 파일마다 읽은 바이트 위치와 뽑은 기록을 기억해, 다음 스캔은 늘어난 부분만 읽는다.
 * 마지막 줄이 아직 쓰이는 중이면(개행 없음) 그 줄은 다음 스캔으로 미룬다. floor보다 오래전에 수정된 새 파일은 건너뛰고,
 * floor가 앞당겨지면(시작일을 더 이르게 바꿈) 그때 건너뛰었던 파일만 새로 읽는다. 이미 읽은 파일은 처음부터 끝까지 읽은 것이라 버리지 않는다.
 */
function createUsageScanner() {
    let root = null;
    let floorMs = Infinity;
    let files = new Map();

    // 읽지 못한 디렉터리·파일이 있으면 incomplete를 세운다. 그 아래 이미 모은 기록은 지우지 않는다.
    async function walk(dir, out, state, isRoot = false) {
        let entries;
        try {
            entries = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch (error) {
            // sessions 디렉터리가 아직 없으면 기록이 없는 것이다.
            if (!(isRoot && error.code === 'ENOENT')) state.failedDirs.push(dir + path.sep);
            return;
        }
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) await walk(full, out, state);
            else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
        }
    }

    async function readFrom(file, record, size) {
        const handle = await fs.promises.open(file, 'r');
        try {
            let position = record.offset;
            let carry = Buffer.alloc(0);
            while (position < size) {
                const length = Math.min(SCAN_CHUNK_BYTES, size - position);
                const chunk = Buffer.allocUnsafe(length);
                const { bytesRead } = await handle.read(chunk, 0, length, position);
                if (bytesRead === 0) break;
                position += bytesRead;
                const data = carry.length ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
                let start = 0;
                for (let newline = data.indexOf(10); newline !== -1; newline = data.indexOf(10, start)) {
                    const line = data.subarray(start, newline);
                    if (USAGE_MARKERS.some(marker => line.includes(marker))) {
                        const event = usageEvent(line.toString('utf8'));
                        if (event) record.events.push(event);
                    }
                    start = newline + 1;
                }
                carry = Buffer.from(data.subarray(start));
                record.offset = position - carry.length;
            }
        } finally {
            await handle.close();
        }
    }

    async function scan(sessionsDir, sinceMs) {
        if (sessionsDir !== root) {
            root = sessionsDir;
            files = new Map();
            floorMs = Infinity;
        }
        floorMs = Math.min(floorMs, sinceMs);
        const list = [];
        const state = { failedDirs: [], failedFiles: 0 };
        await walk(sessionsDir, list, state, true);
        const seen = new Set();
        for (const file of list) {
            let stat;
            try {
                stat = await fs.promises.stat(file);
            } catch (error) {
                if (error.code !== 'ENOENT') state.failedFiles += 1;
                if (files.has(file) && error.code !== 'ENOENT') seen.add(file);
                continue;
            }
            let record = files.get(file);
            if (!record) {
                if (stat.mtimeMs < floorMs) continue;
                record = { offset: 0, size: -1, mtimeMs: -1, events: [] };
                files.set(file, record);
            }
            seen.add(file);
            if (stat.size === record.size && stat.mtimeMs === record.mtimeMs) continue;
            if (stat.size < record.offset) {
                record.offset = 0;
                record.events = [];
            }
            try {
                await readFrom(file, record, stat.size);
                record.size = stat.size;
                record.mtimeMs = stat.mtimeMs;
            } catch {
                // 다음 스캔에서 같은 위치부터 다시 읽는다. 이번 결과는 덜 센 것이다.
                state.failedFiles += 1;
            }
        }
        for (const file of files.keys()) {
            if (!seen.has(file) && !state.failedDirs.some(dir => file.startsWith(dir))) files.delete(file);
        }
        const events = [];
        const counted = new Set();
        for (const record of files.values()) {
            for (const event of record.events) {
                if (event.key !== null) {
                    if (counted.has(event.key)) continue;
                    counted.add(event.key);
                }
                events.push(event);
            }
        }
        return { events, incomplete: state.failedDirs.length > 0 || state.failedFiles > 0 };
    }

    return { scan };
}

/**
 * /credits 서비스. 의존성은 주입한다(테스트는 임시 agent 디렉터리를 쓴다).
 *   agentDir(): agent 디렉터리. settingsFile(): 설정 파일 경로.
 *   apiKeyProviders(): API 키 자격 증명이 있는 공급자 Set(관리 기능을 못 쓰면 null). Exa는 키가 없어도 무료 MCP로 검색되므로
 *   검색 기록만으로는 유료 사용이라 할 수 없어 이 값을 함께 본다.
 */
function createCreditsService({ agentDir, settingsFile, now = Date.now, apiKeyProviders = async () => null }) {
    const scanner = createUsageScanner();
    let scanCache = null; // { at, events, sinceMs, error }
    let scanInflight = null;

    async function usageEvents(sinceMs, refresh) {
        const at = now();
        if (!refresh && scanCache && at - scanCache.at < USAGE_SCAN_MS && scanCache.sinceMs <= sinceMs) return scanCache;
        // 더 늦은 시작일로 도는 스캔은 더 이른 기록을 읽지 않았을 수 있다. 끝나기를 기다렸다가 새로 훑는다.
        while (scanInflight && scanInflight.sinceMs > sinceMs) await scanInflight.promise;
        if (!scanInflight) {
            const promise = (async () => {
                try {
                    const result = await scanner.scan(path.join(agentDir(), 'sessions'), sinceMs);
                    scanCache = { at, events: result.events, sinceMs, error: result.incomplete ? 'session_scan_partial' : null };
                } catch {
                    scanCache = { at, events: [], sinceMs, error: 'session_scan_failed' };
                } finally {
                    scanInflight = null;
                }
                return scanCache;
            })();
            scanInflight = { sinceMs, promise };
        }
        return scanInflight.promise;
    }

    function hiveWallet(setting, sinceDay, cached) {
        const rows = hiveRows(cached.events.filter(event => event.provider === 'hive'), dayStartMs(sinceDay));
        return {
            wallet: 'hive', scope: 'this-pc', source: 'session-logs', since: sinceDay,
            sinceSource: setting ? 'start-date' : 'default', status: cached.error ? 'error' : 'ok', error: cached.error,
            observedAt: cached.at, rows, priceSources: CREDIT_PRICE_SOURCES.hive,
            // 일부만 읽었으면 사용액은 하한·잔액은 상한이고, 전혀 못 읽었으면 잔액을 내지 않는다.
            ...walletTotals(rows, setting, !cached.error),
            ...(cached.error === 'session_scan_failed' ? { remainingUsd: null, remainingUpperBound: false } : {}),
        };
    }

    function anthropicWallet(sinceDay, cached) {
        const usage = anthropicUsage(cached.events, dayStartMs(sinceDay));
        return {
            wallet: 'anthropic', scope: 'this-pc', source: 'session-logs', since: sinceDay, sinceSource: 'default',
            status: cached.error ? 'error' : 'ok', error: cached.error, observedAt: cached.at, ...usage,
            spentComplete: !cached.error && usage.spentComplete,
        };
    }

    // 예상하지 못한 throw도 그 지갑의 오류로만 끝낸다.
    function failedWallet(setting, sinceDay, at) {
        return {
            wallet: 'hive', scope: 'this-pc', source: 'session-logs',
            since: sinceDay, sinceSource: setting ? 'start-date' : 'default',
            status: 'error', error: 'internal', observedAt: at, rows: [], priceSources: CREDIT_PRICE_SOURCES.hive,
            ...walletTotals([], setting, false), remainingUsd: null, remainingUpperBound: false,
        };
    }

    function failedAnthropicWallet(sinceDay, at) {
        return {
            wallet: 'anthropic', scope: 'this-pc', source: 'session-logs', since: sinceDay, sinceSource: 'default',
            status: 'error', error: 'internal', observedAt: at, ...anthropicUsage([], 0), spentComplete: false,
        };
    }

    /**
     * 잔액 칸에 보일 지갑. 설정된 경로가 가리키고(readCreditRoutes) 사용 기간(DEFAULT_WINDOW_DAYS) 안에 유료 사용 기록이 있는 것만 낸다.
     * 경로는 있는데 기록을 다 읽지 못해 판단할 수 없으면 숨기지도 지어내지도 않고 evidence 'unverified'로 낸다.
     */
    async function balanceWallets(stored, cached, at) {
        const routes = readCreditRoutes(agentDir());
        if (!routes) return { balances: [], balancesError: 'routes_unreadable' };
        const sinceMs = dayStartMs(addDays(localDay(at), -DEFAULT_WINDOW_DAYS));
        const keys = await apiKeyProviders().catch(() => null);
        const complete = Boolean(cached) && !cached.error;
        const balances = [];
        for (const wallet of BALANCE_WALLETS) {
            // 공식 DeepSeek 경로는 modelRoles가 아니라 Main 프리셋에 있다.
            if (wallet !== 'deepseek' && !routes[wallet]) continue;
            let requests = 0;
            let lastPaidUseAt = null;
            for (const event of cached?.events ?? []) {
                if (event.provider !== wallet || event.ts < sinceMs) continue;
                // Anthropic은 구독(OAuth) 요청이 대부분이다. 토큰이 기록된 API 키 요청만 유료 사용이다.
                if (wallet === 'anthropic' && (event.credentialKind !== 'api-key'
                    || event.input + event.output + event.cacheRead + event.cacheWrite === 0)) continue;
                if (wallet === 'deepseek' && event.input + event.output + event.cacheRead + event.cacheWrite === 0) continue;
                requests++;
                lastPaidUseAt = Math.max(lastPaidUseAt ?? event.ts, event.ts);
            }
            if (wallet === 'deepseek') {
                if (!requests && !keys?.has(wallet) && !stored[wallet]) continue;
                balances.push({
                    wallet, source: 'dashboard-record', lastPaidUseAt, recorded: stored[wallet] ?? null,
                    evidence: !complete ? 'unverified' : requests ? 'recent-paid-use' : 'no-recent-use',
                    requests: complete ? requests : null,
                });
                continue;
            }
            let evidence = lastPaidUseAt !== null ? 'recent-paid-use' : complete ? null : 'unverified';
            if (wallet === 'exa' && evidence) evidence = keys === null ? 'unverified' : keys.has('exa') ? evidence : null;
            if (!evidence) continue;
            balances.push({ wallet, source: 'dashboard-record', evidence, lastPaidUseAt, recorded: stored[wallet] ?? null });
        }
        return { balances, balancesError: null };
    }

    async function snapshot({ refresh = false } = {}) {
        const settings = readCreditSettings(settingsFile());
        const at = now();
        const hiveSince = settings.hive?.startDate ?? addDays(localDay(at), -DEFAULT_WINDOW_DAYS);
        const anthropicSince = addDays(localDay(at), -DEFAULT_WINDOW_DAYS);
        // 두 지갑이 한 번 훑은 기록을 같이 쓴다. 더 이른 시작일까지 읽어야 둘 다 빠짐없이 센다.
        const cached = await usageEvents(Math.min(dayStartMs(hiveSince), dayStartMs(anthropicSince)), refresh).catch(() => null);
        const build = (make, fail) => {
            try { return cached ? make() : fail(); } catch { return fail(); }
        };
        const hive = build(() => hiveWallet(settings.hive, hiveSince, cached), () => failedWallet(settings.hive, hiveSince, at));
        const anthropic = build(() => anthropicWallet(anthropicSince, cached), () => failedAnthropicWallet(anthropicSince, at));
        const wallets = await balanceWallets(settings.balances, cached, at).catch(() => ({ balances: [], balancesError: 'internal' }));
        return { generatedAt: now(), settings: { hive: settings.hive },
            settingsError: settings.error ?? null, priceCheckedAt: CREDIT_PRICE_SOURCES.checked, hive, anthropic, ...wallets };
    }

    // 읽기·계산·쓰기를 모두 이 줄 안에서 한다. 서로 다른 지갑을 동시에 저장해도 앞 저장이 쓴 파일을 다시 읽고 고친다.
    let writing = Promise.resolve();
    function saveSettings(body) {
        const run = writing.then(() => {
            if (body === null || typeof body !== 'object') throw creditError(400, 'invalid_wallet');
            const balance = body.kind === 'balance';
            if (balance ? !BALANCE_WALLETS.includes(body.wallet) : body.wallet !== 'hive') throw creditError(400, 'invalid_wallet');
            const value = balance ? validateBalance(body.value, now()) : validateCreditSetting(body.value, localDay(now()));
            const file = settingsFile();
            const current = readCreditSettings(file);
            if (current.ioError) throw creditError(503, 'settings_unreadable');
            // 바꾸는 항목 말고는 파일에 있던 그대로 둔다(다른 지갑, 지금 안 보이는 지갑의 잔액).
            const next = { ...(current.raw ?? {}), version: 1 };
            if (!balance) {
                next[body.wallet] = value;
                writePrivateJson(file, next);
                return { ok: true, settings: { [body.wallet]: value } };
            }
            const stored = next.balances !== null && typeof next.balances === 'object' && !Array.isArray(next.balances) ? { ...next.balances } : {};
            if (value === null) delete stored[body.wallet];
            else stored[body.wallet] = value;
            next.balances = stored;
            writePrivateJson(file, next);
            return { ok: true, balance: { wallet: body.wallet, recorded: value } };
        });
        writing = run.catch(() => {});
        return run;
    }

    return { snapshot, saveSettings };
}

const defaultAgentDir = () => localControl?.agentDir || process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.omp', 'agent');
const credits = createCreditsService({
    agentDir: defaultAgentDir,
    settingsFile: () => process.env.CUELO_API_CREDITS_FILE || path.join(defaultAgentDir(), CREDITS_FILE_NAME),
    apiKeyProviders: () => facade.apiKeyProviders(),
});

function corsHeaders(extra) {
    return {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': ORIGIN,
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Cache-Control': 'no-store',
        ...extra,
    };
}

const reply = (status, body, headers) => ({ status, headers: corsHeaders(headers), body });

// The 4 KiB mutation limit counts the bytes the client sent: decoding first would count an invalid
// UTF-8 byte as a three-byte U+FFFD and refuse a body within the limit.
async function readLimitedBody(source, tooLarge) {
    const chunks = [];
    let total = 0;
    for await (const chunk of source ?? []) {
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk)
            : chunk instanceof ArrayBuffer ? Buffer.from(chunk) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        total += bytes.byteLength;
        if (total > 4096) throw tooLarge();
        chunks.push(bytes);
    }
    return Buffer.concat(chunks, total).toString('utf8');
}

/**
 * 요청 하나를 처리한다. 상태·헤더·본문을 돌려주며 처리 중 예상 못 한 오류만 던진다(호출자가 internalErrorResult 로 바꾼다).
 * `origin`·`contentType` 은 요청 헤더 값, `body` 는 문자열이나 Buffer 조각의 (async) iterable 이다.
 * Host 검사와 Origin 고정은 이 함수 앞에서 웹 라우트(lib/sidecar-proxy.ts)가 한다.
 * @param {{ method: string, url: URL, origin?: string | null, contentType?: string | null, body?: AsyncIterable<string | Uint8Array> | Iterable<string | Uint8Array> }} req
 * @param {ReturnType<typeof createControlFacade>} [controls]
 * @param {() => Promise<unknown>} [readUsage]
 * @param {ReturnType<typeof createCreditsService>} [creditService]
 * @returns {Promise<{ status: number, headers: Record<string, string>, body: string }>}
 */
async function handleUsageRequest(req, controls = facade, readUsage, creditService = credits) {
    const { url } = req;
    await refreshControl();

    if (req.method === 'OPTIONS') return reply(204, '');

    if (req.method === 'GET' && url.pathname === '/usage') {
        try {
            if (url.searchParams.get('refresh') === '1') controls.invalidate();
            return reply(200, await buildUsageBody(controls, readUsage));
        } catch {
            return reply(500, '{"error":"usage_unavailable","code":"usage_unavailable"}');
        }
    }

    // 모델별 집계. /usage 와 같은 규칙을 쓴다: refresh=1 이면 캐시를 만료시키고, 실패하면
    // 오류보다 오래된 본문을 낸다.
    if (req.method === 'GET' && url.pathname === '/models') {
        try {
            if (url.searchParams.get('refresh') === '1' && statsCache) {
                statsCache = { at: 0, body: statsCache.body };
            }
            return reply(200, await buildStatsBody());
        } catch (e) {
            // 원인을 삼키지 않는다. 캐시가 있으면 오류보다 오래된 본문을 낸다.
            console.error(`[models] ${e && e.message ? e.message : e}`);
            if (statsCache) return reply(200, JSON.stringify({ ...JSON.parse(statsCache.body), stale: true }));
            return reply(500, '{"error":"models_unavailable","code":"models_unavailable"}');
        }
    }

    // API 크레딧 추정. 지갑별 오류는 본문 안의 status/error로 내고, 응답 전체는 실패시키지 않는다.
    if (req.method === 'GET' && url.pathname === '/credits') {
        try {
            return reply(200, JSON.stringify(await creditService.snapshot({ refresh: url.searchParams.get('refresh') === '1' })));
        } catch {
            return reply(500, '{"error":"credits_unavailable","code":"credits_unavailable"}');
        }
    }

    if (req.method === 'POST' && url.pathname === '/credits/settings') {
        if (req.origin !== ORIGIN) return reply(403, '{"error":"untrusted_origin","code":"untrusted_origin"}');
        try {
            if (req.contentType?.split(';')[0].trim() !== 'application/json') throw creditError(415, 'json_required');
            const body = await readLimitedBody(req.body, () => creditError(413, 'body_too_large'));
            let parsed;
            try { parsed = JSON.parse(body); } catch { throw creditError(400, 'invalid_json'); }
            return reply(200, JSON.stringify(await creditService.saveSettings(parsed)));
        } catch (error) {
            const code = error?.status ? error.code : 'settings_write_failed';
            return reply(error?.status || 500, JSON.stringify({ error: code, code }));
        }
    }

    const mutation = url.pathname.match(/^\/credential\/([1-9]\d*)\/(disable|enable|reset)$/);
    if (req.method === 'POST' && mutation) {
        if (req.origin !== ORIGIN) return reply(403, '{"error":"untrusted_origin","code":"untrusted_origin"}');
        let reached = false;
        try {
            const id = Number(mutation[1]);
            if (!Number.isSafeInteger(id)) throw controlError(400, 'invalid_credential_id');
            if (mutation[2] === 'reset' && req.contentType?.split(';')[0].trim() !== 'application/json') {
                throw controlError(415, 'json_required');
            }
            const body = await readLimitedBody(req.body, () => controlError(413, 'body_too_large'));
            let outcome;
            if (mutation[2] === 'reset') {
                let parsed;
                try { parsed = JSON.parse(body); } catch { throw controlError(400, 'invalid_json'); }
                reached = true;
                outcome = await controls.redeem(id, parsed);
            } else {
                if (body) throw controlError(400, 'body_not_allowed');
                reached = true;
                outcome = await controls.setDisabled(id, mutation[2] === 'disable');
            }
            return reply(200, JSON.stringify(outcome));
        } catch (error) {
            // 결과 미상은 전송한 자리에서 원인과 함께 이미 남겼다.
            if (mutation[2] === 'reset' && error.code !== 'reset_outcome_unknown') {
                logResetFailure({ provider: error.provider, credentialId: mutation[1], code: error.code || 'management_unavailable', error });
            }
            return reply(error.status || 502, JSON.stringify({
                error: error.code || 'management_unavailable', code: error.code || 'management_unavailable',
                ...(error.outcomeUnknown ? { outcomeUnknown: true } : {}),
            }));
        } finally {
            // 실패한 시도도 계정 상태를 바꿨을 수 있다(결과 미상 포함). control 에 닿았으면 항상 알린다.
            if (reached) notifyCredentialChange();
        }
    }

    return reply(404, '{"error":"not found"}');
}

/** 처리 중 예상 못 한 오류의 응답. */
function internalErrorResult() {
    return reply(500, '{"error":"internal","code":"internal"}');
}

// 만료 임박 리셋권 점검. 첫 점검은 바로, 이후 앞 점검이 끝난 뒤 interval마다 한 번씩만 돈다(겹치지 않는다).
// 브라우저가 열려 있지 않아도 돌고, 돌려준 `stop` 을 부르면 멈춘다. 서버가 꺼져 있던 동안의 만료는 보장하지 못한다.
function startExpirySweep(controls = facade, intervalMs = EXPIRY_SWEEP_MS) {
    let stopped = false;
    let timer;
    let enabled = false;
    let running = Promise.resolve();
    const run = () => {
        // loader 가 없으면(시험) 곧바로 점검한다. 있으면 지금의 runtime 으로 control 을 먼저 읽는다.
        const sweep = () => controls.sweepExpiring(() => stopped);
        running = (controlLoader ? refreshControl().then(sweep) : sweep()).then(summary => {
            if (summary.enabled !== enabled) {
                enabled = summary.enabled;
                console.log(`[reset-expiry] policy ${enabled ? 'enabled' : 'off'}`);
            }
            for (const outcome of summary.outcomes) {
                console.log(`[reset-expiry] ${outcome.provider} credential ${outcome.credentialId}: ${outcome.code}`);
            }
            if (summary.outcomes.length) notifyCredentialChange();
        }, error => {
            console.warn(`[reset-expiry] sweep skipped: ${error?.code || 'management_unavailable'}`);
        }).finally(() => {
            if (stopped) return;
            timer = setTimeout(run, intervalMs);
            timer.unref?.();
        });
    };
    const stop = () => {
        stopped = true;
        clearTimeout(timer);
    };
    run();
    return { stop, settled: () => running };
}

// `omp stats --json` 은 세션 파일 동기화 때문에 콜드 실행이 2분을 넘는다(실측 133s).
// 패널이 처음 열릴 때 그 비용을 물면 클라이언트(120s)가 먼저 끊긴다. 기동 시 한 번
// 데워 두고, 실패는 로그로만 남긴다.
function warmModels() {
    return fetchStats().then(() => undefined, (error) => {
        console.error(`[models warm] ${error && error.message ? error.message : error}`);
    });
}

export {
    corsHeaders as usageCorsHeaders,
    handleUsageRequest,
    internalErrorResult,
    useControlLoader,
    onCredentialChange,
    warmModels,
    resolveOmpExecutable,
    startExpirySweep,
    readSdkUsage,
    claimResetAttempt,
    createControlFacade,
    matchCredential,
    MANUAL_UNTIL_MS,
    createSampleStore,
    applyDaySlots,
    usageEntry,
    shapeStats,
    modelCatalog,
    createCreditsService,
    validateCreditSetting,
    hiveRows,
    walletTotals,
    localDay,
    addDays,
};
