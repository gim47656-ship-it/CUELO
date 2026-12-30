// Contract of lib/services/usage-service.mjs, the module the web server's /api/sidecars/resource/* route
// calls in-process. The route's own guards (API host check, fixed origin, body limits) are covered in
// lib/sidecar-proxy.test.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createControlFacade, matchCredential, startExpirySweep, claimResetAttempt, usageEntry, MANUAL_UNTIL_MS, shapeStats, modelCatalog, createSampleStore, applyDaySlots, readSdkUsage, handleUsageRequest, createCreditsService, validateCreditSetting, hiveRows, walletTotals, resolveOmpExecutable } from './usage-service.mjs';

// Serves handleUsageRequest over loopback HTTP so a test can send real headers and bodies; it adds no
// guard of its own, so what it answers is the service's own contract.
function startServer(port, controls, readUsage, creditService) {
    const server = http.createServer((req, res) => {
        handleUsageRequest({
            method: req.method,
            url: new URL(req.url, 'http://127.0.0.1'),
            origin: req.headers.origin,
            contentType: req.headers['content-type'],
            body: req,
        }, controls, readUsage, creditService).then((result) => {
            res.writeHead(result.status, result.headers);
            res.end(result.body);
        });
    });
    server.listen(port, '127.0.0.1');
    return server;
}

function fixture(provider = 'openai-codex') {
    const entries = [1, 2].map(id => ({
        id, provider,
        credential: { type: 'oauth', email: 'same@example.test', accountId: `workspace-${id}`,
            access: 'ACCESS_SECRET', refresh: 'REFRESH_SECRET', key: 'KEY_SECRET' },
    }));
    const now = Date.now();
    let blocks = [
        { credentialId: 1, providerKey: `${provider}:oauth`, blockScope: 'chat', blockedUntilMs: now + 60_000 },
        { credentialId: 1, providerKey: `${provider}:oauth`, blockScope: '', blockedUntilMs: now + 120_000 },
    ];
    let statuses = entries.map(entry => ({ provider, credentialId: entry.id, availableCount: 1,
        credits: [{ id: `credit-${entry.id}`, expiresAt: '2099-01-01T00:00:00Z', status: 'available' }] }));
    const calls = [];
    const queries = [];
    const storage = {
        reload: async () => {},
        credentials: { snapshot: () => ({ credentials: entries }) },
        blocks: {
            list: ids => blocks.filter(block => ids.includes(block.credentialId)),
            upsert: block => {
                const existing = blocks.find(value => value.credentialId === block.credentialId
                    && value.providerKey === block.providerKey && value.blockScope === block.blockScope);
                if (existing) existing.blockedUntilMs = Math.max(existing.blockedUntilMs, block.blockedUntilMs);
                else blocks.push({ ...block });
            },
            delete: (id, key, scope) => {
                blocks = blocks.filter(block => block.credentialId !== id || block.providerKey !== key || block.blockScope !== scope);
            },
        },
        usage: { providerFor: value => value === provider ? {} : undefined },
        resets: {
            list: async options => { queries.push(options.provider); return statuses; },
            redeem: async options => {
                calls.push(options);
                return { code: 'reset' };
            },
        },
    };
    const controls = createControlFacade(() => ({ storage }), () => {});
    return { controls, storage, calls, queries, entries, setStatuses: value => { statuses = value; } };
}

function report(id = 1, provider = 'openai-codex') {
    return { provider, fetchedAt: Date.now(),
        metadata: { email: 'same@example.test', accountId: `workspace-${id}` }, limits: [] };
}

test('identity join rejects ambiguous emails and conflicting single candidates', () => {
    const accounts = [1, 2].map(id => ({ provider: 'openai-codex', credentialId: id,
        email: 'same@example.test', accountId: `workspace-${id}`, projectId: 'project' }));
    assert.equal(matchCredential({ provider: 'openai-codex', metadata: { email: 'same@example.test' } }, accounts), null);
    assert.equal(matchCredential(report(2), [accounts[0]]), null);
    assert.equal(matchCredential({ ...report(), metadata: { ...report().metadata, projectId: 'other' } }, accounts), null);
    assert.equal(matchCredential({ provider: 'openai-codex' }, [accounts[0]]), null);
    assert.equal(matchCredential(report(2), accounts)?.credentialId, 2);
});

test('Anthropic reset redeems any usable grant, rejects unusable or absent grants, and retains mismatch evidence', async () => {
    const { controls, storage, calls, setStatuses } = fixture('anthropic');
    setStatuses([{ provider: 'anthropic', credentialId: 1, availableCount: 3, eligible: true, nextCreditId: 'next',
        credits: ['next', 'other', 'paused'].map(id => ({ id, expiresAt: '2099-01-01T00:00:00Z',
            status: id === 'paused' ? 'paused' : 'available', remainingCount: 1, usable: id !== 'paused' })) }]);
    await assert.rejects(controls.redeem(1, { confirm: true, creditId: 'absent' }), { code: 'credit_unavailable' });
    await assert.rejects(controls.redeem(1, { confirm: true, creditId: 'paused' }), { code: 'credit_unavailable' });
    assert.equal((await controls.redeem(1, { confirm: true, creditId: 'other' })).code, 'reset');
    assert.deepEqual(calls.map(call => call.target), [{ provider: 'anthropic', credentialId: 1, creditId: 'other' }]);
    storage.resets.redeem = async () => ({ code: 'reset', consumedCreditIds: ['other'] });
    const mismatch = await controls.redeem(1, { confirm: true, creditId: 'next' });
    assert.equal(mismatch.ok, true);
    assert.equal(mismatch.creditId, 'next');
    assert.deepEqual(mismatch.consumedCreditIds, ['other']);
    let retryCalls = 0;
    storage.resets.redeem = async () => { retryCalls++; return { code: 'reset' }; };
    assert.equal((await controls.redeem(1, { confirm: true, creditId: 'next' })).code, 'reset');
    assert.equal(retryCalls, 1, 'a new manual confirmation can redeem the still-unspent requested grant');
});

test('Anthropic HTTP rejection retains the provider reason', async () => {
    const { controls, storage, setStatuses } = fixture('anthropic');
    setStatuses([{ provider: 'anthropic', credentialId: 1, availableCount: 1, eligible: true,
        credits: [{ id: 'other', usable: true, remainingCount: 1 }] }]);
    storage.resets.redeem = async () => ({ code: 'http_400', reason: 'grant_not_allowed' });
    assert.equal((await controls.redeem(1, { confirm: true, creditId: 'other' })).reason, 'grant_not_allowed');
});

test('a rate-limited reset lookup keeps the last successful status instead of unavailable', async () => {
    const { controls, setStatuses } = fixture('anthropic');
    const ok = [1, 2].map(id => ({ provider: 'anthropic', credentialId: id, availableCount: 1, eligible: true, nextCreditId: `credit-${id}`,
        credits: [{ id: `credit-${id}`, expiresAt: '2099-01-01T00:00:00Z', status: 'available', remainingCount: 1 }] }));
    setStatuses(ok);
    assert.equal((await controls.enrich({ reports: [report(1, 'anthropic')] })).reports[0].savedReset.state, 'available');
    setStatuses(ok.map(status => ({ ...status, availableCount: 0, credits: [], error: 'Failed to load saved resets' })));
    controls.invalidate();
    assert.equal((await controls.enrich({ reports: [report(1, 'anthropic')] })).reports[0].savedReset.state, 'available');
    assert.equal((await controls.enrich({ reports: [report(1, 'anthropic')] })).reports[0].savedReset.eligible, true);
});
test('unmatched quota and local credential rows expose distinct non-joining roles', async () => {
    const { controls } = fixture('opencode-go');
    const result = await controls.enrich({
        reports: [{ provider: 'opencode-go', fetchedAt: Date.now(), metadata: { planType: 'OpenCode Go' }, limits: [] }],
    });
    assert.deepEqual(result.reports.map(value => ({
        accountRole: value.accountRole,
        credentialId: value.credentialId,
    })), [
        { accountRole: 'usage-only', credentialId: undefined },
        { accountRole: 'control-only', credentialId: 1 },
        { accountRole: 'control-only', credentialId: 2 },
    ]);
});

test('retired providers are never probed by the SDK or disclosed in quota rows', async () => {
    const google = 'google-antigravity';
    const codex = 'openai-codex';
    const { controls } = fixture(google);
    const queried = [];
    const signal = new AbortController().signal;
    const usage = await readSdkUsage({
        defaultUsageProviders: [{ id: google }, { id: codex }],
        storage: {
            reload: async () => {},
            credentials: { snapshot: () => ({ credentials: [
                { provider: google }, { provider: 'devin' }, { provider: 'down' }, { provider: 'unsupported' },
            ] }) },
            usage: {
                providerFor: provider => provider !== 'unsupported',
                reports: async ({ provider, signal: actual }) => {
                    assert.equal(actual, signal);
                    queried.push(provider);
                    if (provider === 'down') throw new Error('synthetic quota outage');
                    return [{ provider }];
                },
            },
        },
    }, signal);
    assert.deepEqual(queried, [codex, 'devin', 'down']);
    const visible = await controls.enrich({
        ...usage,
        reports: [...usage.reports, { provider: google }],
        accountsWithoutUsage: [{ provider: google }],
        disabledCredentials: [{ provider: google }],
        capacity: { [google]: [], [codex]: [] },
    });
    assert.deepEqual(visible.reports.map(row => row.provider), [codex, 'devin']);
    assert.deepEqual(visible.notes, ['Usage unavailable: down']);
    assert.deepEqual(visible.accountsWithoutUsage, []);
    assert.deepEqual(visible.disabledCredentials, []);
    assert.deepEqual(visible.capacity, { [codex]: [] });
});

test('credential-attributed quota joins an OAuth row without stored email and never binds a sibling', async () => {
    const { controls, entries } = fixture('devin');
    for (const entry of entries) {
        delete entry.credential.email;
        delete entry.credential.accountId;
    }
    const quota = { provider: 'devin', fetchedAt: Date.now(),
        metadata: { localCredentialId: 2, email: 'second@example.test', accountId: 'second-account' },
        limits: [{ id: 'devin:quota:daily', scope: { provider: 'devin' }, amount: { usedFraction: 0.2 } }] };
    const result = await controls.enrich({ reports: [quota] });
    assert.equal(result.reports[0].credentialId, 2);
    assert.equal(result.reports[0].accountRole, undefined);
    assert.equal(result.reports[0].limits[0].amount.usedFraction, 0.2);
    assert.deepEqual(result.reports.slice(1).map(row => [row.credentialId, row.accountRole]), [[1, 'control-only']]);
    const accounts = [{ provider: 'devin', credentialId: 2, email: 'different@example.test' }];
    assert.equal(matchCredential(quota, accounts), null);
    assert.equal(matchCredential({ ...quota, provider: 'other' }, accounts), null);
    assert.equal(matchCredential({ ...quota, metadata: { localCredentialId: 99 } }, accounts), null);
});


test('OFF then ON preserves default and scoped quota blocks across a service restart', async () => {
    const { controls, storage } = fixture();
    storage.blocks.upsert({ credentialId: 2, providerKey: 'openai-codex:oauth', blockScope: '', blockedUntilMs: MANUAL_UNTIL_MS });
    const normalized = () => storage.blocks.list([1, 2])
        .map(block => ({ ...block }))
        .sort((left, right) => left.credentialId - right.credentialId || left.blockScope.localeCompare(right.blockScope));
    const original = normalized();
    const expectedAutoUntil = Math.max(...original.filter(block => block.credentialId === 1)
        .map(block => block.blockedUntilMs));
    await controls.setDisabled(1, true);
    await controls.setDisabled(1, true);
    assert.equal((await controls.enrich({ reports: [report()] })).reports[0].disabled, true);
    const restarted = createControlFacade(() => ({ storage }), () => {});
    await restarted.setDisabled(1, false);
    await restarted.setDisabled(1, false);
    assert.deepEqual(normalized(), original);
    const readback = (await restarted.enrich({ reports: [report()] })).reports[0];
    assert.equal(readback.disabled, false);
    assert.equal(readback.autoBlockedUntilMs, expectedAutoUntil);
});

test('expired usage is served at once inside the stale window while one refresh runs; older or invalidated waits', async () => {
    const now = 1_000_000_000;
    const fresh = { at: now, body: 'next' };
    const calls = [];
    const refresh = () => { calls.push(1); return Promise.resolve(fresh); };
    const recent = { at: now - 30_000, body: 'recent' };
    assert.equal(await usageEntry(recent, refresh, now), recent);
    assert.equal(calls.length, 0);
    const expired = { at: now - 5 * 60_000, body: 'expired' };
    assert.equal(await usageEntry(expired, refresh, now), expired);
    assert.equal(calls.length, 1);
    assert.equal(await usageEntry({ at: now - 11 * 60_000, body: 'old' }, refresh, now), fresh);
    assert.equal(await usageEntry({ at: 0, body: 'invalidated' }, refresh, now), fresh);
    assert.equal(await usageEntry(null, refresh, now), fresh);
    assert.equal(calls.length, 4);
    // 뒤에서 도는 갱신의 실패는 직전 스냅샷 응답을 깨지 않는다.
    assert.equal(await usageEntry(expired, () => Promise.reject(new Error('offline')), now), expired);
    // SDK 경로는 짧은 신선 기간을 넘기면 바로 뒤에서 다시 읽는다(30초 묵은 값이 다음 폴링까지 그대로 가지 않는다).
    calls.length = 0;
    assert.equal(await usageEntry(recent, refresh, now, 5_000), recent);
    assert.equal(calls.length, 1);
    const sdkFresh = { at: now - 2_000, body: 'sdk-fresh' };
    assert.equal(await usageEntry(sdkFresh, refresh, now, 5_000), sdkFresh);
    assert.equal(calls.length, 1);
});

test('quota and reset failures retain account rows without leaking raw credentials or errors', async t => {
    const { controls, setStatuses } = fixture();
    setStatuses([{ credentialId: 1, availableCount: 0, credits: [], error: 'REFRESH_SECRET' }]);
    const raw = report();
    raw.raw = { token: 'RAW_SECRET' };
    raw.metadata.accessToken = 'METADATA_SECRET';
    const server = startServer(0, controls, async () => ({ reports: [raw], credential: 'TOP_SECRET' }));
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/usage`);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.deepEqual(result.reports.map(value => value.credentialId), [1, 2]);
    assert.equal(result.reports[0].savedReset.state, 'unavailable');
    assert.equal(result.reports[0].savedReset.availableCount, null);
    assert.deepEqual(result.reports[1].limits, []);
    assert.equal(JSON.stringify(result).includes('SECRET'), false);
});

test('an auth-failed account keeps its seat as a re-login row; the other account keeps its seat and manual OFF', async () => {
    const { controls, storage, entries } = fixture('anthropic');
    // 자격 1(자리 0)이 refresh 만료로 비활성화됐다. core의 활성 snapshot에는 자격 2만 남는다.
    entries.splice(0, 1);
    storage.credentials.oauthSeatIds = provider => (provider === 'anthropic' ? [1, 2] : []);
    storage.credentials.listDisabled = async () => [
        { id: 1, provider: 'anthropic', type: 'oauth', email: 'same@example.test', accountId: 'workspace-1',
            cause: 'oauth refresh failed: Error: 400 {"error":"invalid_grant","error_description":"Refresh token expired REFRESH_SECRET"}' },
        // 교체·로그아웃 tombstone은 자리가 없어 화면에 나오지 않는다.
        { id: 7, provider: 'anthropic', type: 'oauth', accountId: 'replaced', cause: 'replaced by newer credential' },
    ];
    storage.blocks.upsert({ credentialId: 2, providerKey: 'anthropic:oauth', blockScope: '', blockedUntilMs: MANUAL_UNTIL_MS });
    const result = await controls.enrich({ reports: [report(2, 'anthropic')] });
    const rows = result.reports.map(row => pick(row));
    assert.deepEqual(rows, [
        { credentialId: 2, accountRole: undefined, oauthPosition: 1, disabled: true, authError: undefined, accountKey: 'anthropic:2' },
        { credentialId: 1, accountRole: 'auth-error', oauthPosition: 0, disabled: undefined, accountKey: 'anthropic:1',
            authError: { code: 'refresh_expired', message: '로그인이 만료되었습니다. 다시 로그인하세요.', reloginRequired: true } },
    ]);
    assert.deepEqual(result.reports[1].limits, []);
    assert.equal(JSON.stringify(result).includes('SECRET'), false);
    assert.equal(JSON.stringify(result).includes('invalid_grant'), false);
    function pick(row) {
        return { credentialId: row.credentialId, accountRole: row.accountRole, oauthPosition: row.oauthPosition,
            disabled: row.disabled, authError: row.authError, accountKey: row.accountKey };
    }
});

test('a profile can hide one expired login without hiding other warnings, later failures or active accounts', async t => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-hidden-'));
    t.after(() => fs.rmSync(agentDir, { recursive: true, force: true }));
    const provider = 'anthropic';
    const { storage } = fixture(provider);
    const controls = createControlFacade(() => ({ storage, agentDir }), () => {});
    const file = path.join(agentDir, 'usage-hidden-auth-errors.json');
    const disabledCredentials = [3, 4].map(id => ({
        id, provider, type: 'oauth', disabledAtMs: 1000, cause: 'invalid_grant',
    }));
    storage.credentials.oauthSeatIds = () => [1, 2, 3, 4];
    storage.credentials.listDisabled = async () => disabledCredentials;
    const read = () => controls.enrich({ reports: [report(1, provider), report(2, provider)], disabledCredentials });
    fs.writeFileSync(file, JSON.stringify({ 'anthropic:1': 1000, 'anthropic:3': 1000, 'other:4': 1000 }));
    const usage = await read();
    assert.deepEqual(usage.reports.map(row => [row.credentialId, row.oauthPosition]), [[1, 0], [2, 1], [4, 3]]);
    assert.equal(usage.reports[2].authError.code, 'refresh_expired');
    assert.deepEqual(usage.disabledCredentials.map(row => row.id), [4]);
    disabledCredentials[0].disabledAtMs = 2000;
    controls.invalidate();
    assert.deepEqual((await read()).reports.map(row => row.credentialId), [1, 2, 3, 4]);
    fs.writeFileSync(file, '{');
    disabledCredentials[0].disabledAtMs = 1000;
    controls.invalidate();
    assert.deepEqual((await read()).reports.map(row => row.credentialId), [1, 2, 3, 4]);
});

test('foreign and missing Origin are rejected before any credential operation', async t => {
    const { controls, calls } = fixture();
    const server = startServer(0, controls);
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const url = `http://127.0.0.1:${server.address().port}/credential/1/reset`;
    for (const origin of [undefined, 'https://attacker.test']) {
        const response = await fetch(url, { method: 'POST', headers: {
            'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}),
        }, body: JSON.stringify({ confirm: true, creditId: 'credit-1' }) });
        assert.equal(response.status, 403);
        assert.equal((await response.json()).code, 'untrusted_origin');
    }
    assert.equal(calls.length, 0);
});

test('reset requires explicit confirmation, an exact live credit, and an ON account', async () => {
    const { controls, calls } = fixture();
    await assert.rejects(controls.redeem(1, { creditId: 'credit-1' }), { code: 'confirmation_required' });
    await assert.rejects(controls.redeem(1, { confirm: true, creditId: 'credit-2' }), { code: 'credit_unavailable' });
    await controls.setDisabled(1, true);
    await assert.rejects(controls.redeem(1, { confirm: true, creditId: 'credit-1' }), { code: 'account_disabled' });
    assert.equal(calls.length, 0);
});

test('concurrent confirmed reset invokes core once and serializes the subsequent OFF', async () => {
    const { controls, storage } = fixture();
    let release;
    let entered;
    const started = new Promise(resolve => { entered = resolve; });
    const wait = new Promise(resolve => { release = resolve; });
    const calls = [];
    storage.resets.redeem = async options => { calls.push(options); entered(); await wait; return { code: 'reset' }; };
    const first = controls.redeem(1, { confirm: true, creditId: 'credit-1' });
    const second = controls.redeem(1, { confirm: true, creditId: 'credit-1' });
    await started;
    const off = controls.setDisabled(1, true);
    assert.equal(storage.blocks.list([1]).some(block => block.blockedUntilMs === MANUAL_UNTIL_MS), false);
    release();
    assert.deepEqual(await first, { ok: true, credentialId: 1, creditId: 'credit-1', code: 'reset' });
    assert.deepEqual(await second, await first);
    await off;
    assert.equal(calls.length, 1);
    // 18.3.0 resets.redeem은 provider·creditId를 target에서만 읽는다(pi-ai auth/resets.ts:86-87).
    assert.deepEqual(calls[0].target, { provider: 'openai-codex', credentialId: 1, creditId: 'credit-1' });
    assert.equal(storage.blocks.list([1]).some(block => block.blockedUntilMs === MANUAL_UNTIL_MS), true);
});

test('uncertain consume outcome is retained without retry or secret exposure', async () => {
    const { controls, storage } = fixture();
    let calls = 0;
    storage.resets.redeem = async () => { calls += 1; throw new Error('ACCESS_SECRET'); };
    const confirmed = { confirm: true, creditId: 'credit-1' };
    await assert.rejects(controls.redeem(1, confirmed), { code: 'reset_outcome_unknown', outcomeUnknown: true });
    await assert.rejects(controls.redeem(1, confirmed), { message: 'reset_outcome_unknown', outcomeUnknown: true });
    assert.equal(calls, 1);
});

test('confirmed manual retry after a definitely unconsumed result reaches the provider again', async () => {
    const { controls, storage } = fixture();
    const codes = ['credit_list_failed', 'reset'];
    let calls = 0;
    storage.resets.redeem = async () => ({ code: codes[calls++] });
    const confirmed = { confirm: true, creditId: 'credit-1' };
    assert.equal((await controls.redeem(1, confirmed)).code, 'credit_list_failed');
    assert.deepEqual(await controls.redeem(1, confirmed), { ok: true, credentialId: 1, creditId: 'credit-1', code: 'reset' });
    // 성공 결과는 보관되어 세 번째 호출은 provider에 가지 않는다.
    assert.equal((await controls.redeem(1, confirmed)).code, 'reset');
    assert.equal(calls, 2);
});

test('business non-success remains a typed result and refresh observes post-mutation credit state', async () => {
    const { controls, storage, setStatuses } = fixture();
    const before = await controls.enrich({ reports: [report()] });
    assert.equal(before.reports[0].savedReset.availableCount, 1);
    storage.resets.redeem = async () => {
        setStatuses([{ credentialId: 1, availableCount: 0, credits: [] }]);
        return { code: 'already_redeemed', raw: 'SECRET' };
    };
    assert.deepEqual(await controls.redeem(1, { confirm: true, creditId: 'credit-1' }), {
        ok: false, credentialId: 1, creditId: 'credit-1', code: 'already_redeemed',
    });
    assert.equal((await controls.enrich({ reports: [report()] })).reports[0].savedReset.state, 'empty');
});

test('right after an Anthropic reset a rate-limited list shows the prior list minus the spent reset as unconfirmed', async () => {
    // 11-13: the full reset vanished for minutes after a Fable reset because the post-send list read got 429.
    const { controls, storage, setStatuses } = fixture('anthropic');
    const grant = id => ({ id, expiresAt: '2099-01-01T00:00:00Z', status: 'available',
        program: 'cedar_ember', usable: true, remainingCount: 1 });
    const live = { provider: 'anthropic', credentialId: 1, availableCount: 2, redeemableCount: 2, eligible: true,
        nextCreditId: 'fable', credits: [grant('fable'), grant('full')] };
    setStatuses([live]);
    assert.equal((await controls.enrich({ reports: [report(1, 'anthropic')] })).reports[0].savedReset.availableCount, 2);
    storage.resets.redeem = async () => {
        setStatuses([{ provider: 'anthropic', credentialId: 1, availableCount: 0, credits: [],
            error: 'Failed to load saved resets', retryAfterMs: 227_000 }]);
        return { code: 'reset' };
    };
    assert.equal((await controls.redeem(1, { confirm: true, creditId: 'fable' })).code, 'reset');
    const shown = (await controls.enrich({ reports: [report(1, 'anthropic')] })).reports[0].savedReset;
    assert.deepEqual([shown.state, shown.unconfirmed, shown.availableCount, shown.nextCreditId, shown.credits.map(credit => credit.id)],
        ['available', true, 1, 'full', ['full']]);
    // A manual press while unconfirmed reads the live list again instead of trusting the shown one.
    await assert.rejects(controls.redeem(1, { confirm: true, creditId: 'full' }), { code: 'rate_limited' });
});

test('expired or unavailable credit entries do not inflate the actionable saved reset count', async () => {
    const { controls, setStatuses } = fixture();
    setStatuses([{ credentialId: 1, availableCount: 2, credits: [
        { id: 'expired', expiresAt: '2000-01-01T00:00:00Z', status: 'available' },
        { id: 'used', expiresAt: '2099-01-01T00:00:00Z', status: 'used' },
    ] }]);
    const reset = (await controls.enrich({ reports: [report()] })).reports[0].savedReset;
    assert.equal(reset.state, 'empty');
    assert.equal(reset.availableCount, 0);
    assert.deepEqual(reset.credits, []);
});

test('a pre-toggle credit snapshot cannot restore an old ON response', async () => {
    const { controls, storage } = fixture();
    const list = storage.resets.list;
    let release;
    let entered;
    const started = new Promise(resolve => { entered = resolve; });
    const wait = new Promise(resolve => { release = resolve; });
    let first = true;
    storage.resets.list = async (options) => {
        if (first) {
            first = false;
            entered();
            await wait;
        }
        return list(options);
    };
    const pending = controls.enrich({ reports: [report()] });
    await started;
    await controls.setDisabled(1, true);
    release();
    assert.equal((await pending).reports[0].disabled, true);
});

test('overlapping displays share one status read per provider until invalidation', async () => {
    const { controls, storage, calls, queries } = fixture();
    const release = Promise.withResolvers();
    const list = storage.resets.list;
    storage.resets.list = async options => {
        const result = await list(options);
        await release.promise;
        return result;
    };
    const read = () => controls.enrich({ reports: [report()] });
    const readers = [read(), read(), read()];
    await new Promise(resolve => setImmediate(resolve));
    release.resolve();
    for (const data of await Promise.all(readers)) {
        assert.equal(data.reports[0].savedReset.availableCount, 1);
    }
    assert.deepEqual(queries.sort(), ['anthropic', 'openai-codex']);
    controls.invalidate();
    assert.equal((await read()).reports[0].savedReset.availableCount, 1);
    assert.deepEqual(queries.sort(), ['anthropic', 'anthropic', 'openai-codex', 'openai-codex']);
    assert.deepEqual(calls, []);
});

test('a late display response cannot restore an old saved-reset count when the next read is rate limited', async () => {
    const { controls, storage, setStatuses } = fixture();
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const list = storage.resets.list;
    storage.resets.list = async options => {
        const previous = await list(options);
        if (options.provider === 'openai-codex') {
            storage.resets.list = list;
            started.resolve();
            await release.promise;
        }
        return previous;
    };
    const count = async () => (await controls.enrich({ reports: [report()] })).reports[0].savedReset.availableCount;
    const old = count();
    await started.promise;
    const empty = { credentialId: 1, availableCount: 0, credits: [] };
    setStatuses([empty]);
    controls.invalidate();
    assert.equal(await count(), 0);
    release.resolve();
    assert.equal(await old, 0);
    setStatuses([{ ...empty, error: 'rate limited', retryAfterMs: 30_000 }]);
    controls.invalidate();
    assert.equal(await count(), 0);
});

test('Anthropic reset lookup is provider-specific and retains only reset-scope fields', async () => {
    const { controls, queries, setStatuses } = fixture('anthropic');
    setStatuses([1, 2].map(id => ({
        provider: 'anthropic', credentialId: id, availableCount: 2, redeemableCount: 1,
        nextCreditId: 'cedar-1', eligible: true, reason: 'cooldown', cooldownUntil: '2099-01-01T01:00:00Z',
        credits: [{ id: 'cedar-1', status: 'available', program: 'cedar_ember', remainingCount: 1,
            usable: true, requiresLimit: true, clears: ['anthropic:5h'], blocking: ['anthropic:5h'],
            usedFractions: { 'anthropic:5h': 1 }, title: 'private-unneeded', mystery: 'SECRET' }],
    })));
    const result = await controls.enrich({ reports: [report(1, 'anthropic')] });
    assert.deepEqual(queries.sort(), ['anthropic', 'openai-codex']);
    assert.equal(result.reports[0].savedReset.availableCount, 2);
    assert.equal(result.reports[0].savedReset.credits[0].program, 'cedar_ember');
    assert.deepEqual(result.reports[0].savedReset.credits[0].clears, ['anthropic:5h']);
    assert.equal(result.reports[0].savedReset.nextCreditId, 'cedar-1');
    assert.equal(result.reports[0].savedReset.eligible, true);
    console.log('R1-ANT-5: shaped Anthropic savedReset.eligible =', result.reports[0].savedReset.eligible);
    assert.equal(result.reports[0].savedReset.credits[0].mystery, undefined);
    assert.equal(JSON.stringify(result).includes('SECRET'), false);
});

test('missing Anthropic reset API keeps account rows and reports only that reset status unavailable', async () => {
    const { controls, storage } = fixture('anthropic');
    storage.resets.list = async options => {
        if (options.provider === 'anthropic') throw new Error('reset API unavailable');
        return [];
    };
    const result = await controls.enrich({ reports: [report(1, 'anthropic')] });
    assert.equal(result.brokerOk, true);
    assert.equal(result.reports[0].credentialId, 1);
    assert.equal(result.reports[0].savedReset.state, 'unavailable');
    assert.equal(result.reports[0].savedReset.availableCount, null);
});

const HOUR = 3_600_000;
const T0 = Date.parse('2099-01-01T00:00:00Z');
const iso = ms => new Date(ms).toISOString();
// bun에서는 실제 SDK 프로세스 간 잠금을 쓴다. node는 SDK .ts를 읽지 못하므로 같은 프로세스 안의 직렬 실행만 쓴다.
const SDK_UTILS = path.join(import.meta.dirname, '../../node_modules/@oh-my-pi/pi-utils/src/index.ts');
const sdkLock = async () => (process.versions.bun ? (await import(SDK_UTILS)).withFileLock : (file, fn) => fn());
const ledgerFile = dir => path.join(dir, 'cuelo-reset-expiry-attempts.json');
const ledgerOf = dir => JSON.parse(fs.readFileSync(ledgerFile(dir), 'utf8')).attempts;

function tempProfile(t, policy) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reset-expiry-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    if (policy != null) fs.writeFileSync(path.join(dir, 'cuelo-reset-expiry.json'), policy);
    return dir;
}

// 계정 하나에 권리 하나. accounts[i]가 credential id i+1이다. 실제 provider·SDK·자격 증명은 쓰지 않는다.
async function expiryFixture(t, accounts, policy = '{"enabled":true}') {
    const agentDir = tempProfile(t, policy);
    const entries = accounts.map((account, index) => ({ id: index + 1, provider: account.provider ?? 'openai-codex',
        credential: { type: 'oauth', accountId: `acct-${index + 1}` } }));
    const statusOf = (entry, { expiresAt, creditId = `credit-${entry.id}`, credit, status }) => (entry.provider === 'anthropic'
        ? { provider: 'anthropic', credentialId: entry.id, availableCount: 1, redeemableCount: 1, eligible: true, nextCreditId: creditId,
            credits: [{ id: creditId, expiresAt, status: 'available', remainingCount: 1, usable: true, ...credit }], ...status }
        : { provider: entry.provider, credentialId: entry.id, availableCount: 1,
            credits: [{ id: creditId, expiresAt, status: 'available', ...credit }], ...status });
    const fx = { agentDir, calls: [], lists: [], blocks: [], clock: { now: T0 } };
    fx.setAccounts = next => { fx.statuses = next.map((account, index) => statusOf(entries[index], account)); };
    fx.setAccounts(accounts);
    fx.storage = {
        reload: async () => {},
        credentials: { snapshot: () => ({ credentials: entries }) },
        blocks: { list: ids => fx.blocks.filter(block => ids.includes(block.credentialId)), upsert() {}, delete() {} },
        usage: { providerFor: () => ({}) },
        resets: {
            list: async options => { fx.lists.push(options.provider); return fx.statuses.filter(value => value.provider === options.provider); },
            redeem: async options => { fx.calls.push(options.target); return { code: 'reset' }; },
        },
    };
    fx.control = { storage: fx.storage, agentDir, withFileLock: await sdkLock() };
    fx.make = () => createControlFacade(() => fx.control, () => {}, { now: () => fx.clock.now });
    fx.controls = fx.make();
    return fx;
}

test('expiry sweep without an explicit enabled policy reads nothing and redeems nothing; default-off manual reset writes no record', async t => {
    for (const policy of [null, '', 'not json', 'null', '[true]', '{"enabled":false}', '{"enabled":"true"}']) {
        const fx = await expiryFixture(t, [{ expiresAt: iso(T0 + 30 * 60_000) }], policy);
        assert.deepEqual(await fx.controls.sweepExpiring(), { enabled: false, outcomes: [] });
        assert.deepEqual([fx.lists, fx.calls], [[], []]);
        assert.equal(fs.existsSync(ledgerFile(fx.agentDir)), false);
    }
    const fx = await expiryFixture(t, [{ expiresAt: iso(T0 + 30 * 60_000) }], null);
    assert.equal((await fx.controls.redeem(1, { confirm: true, creditId: 'credit-1' })).code, 'reset');
    assert.equal(fs.existsSync(ledgerFile(fx.agentDir)), false);
});

test('enabled sweep redeems every due credit by exact target and skips outside, expired, unknown, unusable and OFF accounts', async t => {
    const fx = await expiryFixture(t, [
        { expiresAt: iso(T0 + 30 * 60_000) },
        { expiresAt: iso(T0 + HOUR) },
        { expiresAt: iso(T0 + HOUR + 1) },
        { expiresAt: iso(T0 - 1) },
        { expiresAt: undefined },
        { expiresAt: 'not-a-date' },
        { provider: 'anthropic', expiresAt: iso(T0 + 10 * 60_000) },
        { provider: 'anthropic', expiresAt: iso(T0 + 10 * 60_000), credit: { usable: false } },
        { expiresAt: iso(T0 + 5 * 60_000) },
    ]);
    // 9번은 수동 OFF, 1번은 한도 소진 쿨다운 중이다. 쿨다운은 대상에서 빼지 않는다.
    fx.blocks.push({ credentialId: 9, providerKey: 'openai-codex:oauth', blockScope: '', blockedUntilMs: MANUAL_UNTIL_MS },
        { credentialId: 1, providerKey: 'openai-codex:oauth', blockScope: 'chat', blockedUntilMs: Date.now() + HOUR });
    const summary = await fx.controls.sweepExpiring();
    assert.deepEqual(fx.calls, [
        { provider: 'openai-codex', credentialId: 1, creditId: 'credit-1' },
        { provider: 'openai-codex', credentialId: 2, creditId: 'credit-2' },
        { provider: 'anthropic', credentialId: 7, creditId: 'credit-7' },
    ]);
    assert.deepEqual(summary.outcomes.map(outcome => [outcome.credentialId, outcome.code]), [[1, 'reset'], [2, 'reset'], [7, 'reset']]);
    assert.deepEqual(ledgerOf(fx.agentDir).map(entry => [entry.credentialId, entry.origin, entry.state, entry.code]),
        [[1, 'auto', 'reset', 'reset'], [2, 'auto', 'reset', 'reset'], [7, 'auto', 'reset', 'reset']]);
    await fx.controls.sweepExpiring();
    assert.equal(fx.calls.length, 3);
    // 재시작해 보관 결과가 없고 목록이 아직 같은 권리를 보여도 자동으로 다시 보내지 않는다.
    await fx.make().sweepExpiring();
    assert.equal(fx.calls.length, 3);
});

test('a rate-limited expiry sweep keeps the last good reset display, and a sent reset shows it spent until confirmed', async t => {
    const fx = await expiryFixture(t, [{ provider: 'anthropic', expiresAt: iso(T0 + 2 * HOUR) }]);
    const shown = async () => (await fx.controls.enrich({ reports: [{ provider: 'anthropic', fetchedAt: Date.now(),
        metadata: { accountId: 'acct-1' }, limits: [] }] })).reports[0].savedReset;
    const good = fx.statuses;
    const limited = good.map(status => ({ ...status, availableCount: 0, credits: [], error: 'Failed to load saved resets', retryAfterMs: 60_000 }));
    assert.equal((await shown()).state, 'available');
    fx.statuses = limited;
    assert.deepEqual(await fx.controls.sweepExpiring(), { enabled: true, outcomes: [] });
    assert.deepEqual([(await shown()).state, (await shown()).availableCount], ['available', 1]);
    fx.statuses = good;
    assert.equal((await fx.controls.redeem(1, { confirm: true, creditId: 'credit-1' })).code, 'reset');
    fx.statuses = limited;
    const after = await shown();
    assert.deepEqual([after.state, after.unconfirmed, after.availableCount], ['empty', true, 0]);
});

test('point-of-send recheck refuses when the fresh expiry moved, the policy went off, or the sweep stopped', async t => {
    const due = [{ expiresAt: iso(T0 + 30 * 60_000) }];
    const cases = {
        moved: fx => fx.setAccounts([{ expiresAt: iso(T0 + 2 * HOUR) }]),
        policyOff: fx => fs.rmSync(path.join(fx.agentDir, 'cuelo-reset-expiry.json')),
        stopped: fx => { fx.stop = true; },
    };
    for (const [name, change] of Object.entries(cases)) {
        const fx = await expiryFixture(t, due);
        const list = fx.storage.resets.list;
        fx.storage.resets.list = async options => { if (fx.lists.length === 1) change(fx); return list(options); };
        const summary = await fx.controls.sweepExpiring(() => fx.stop === true);
        assert.deepEqual([name, summary.outcomes.map(outcome => outcome.code), fx.calls], [name, ['expiry_not_due'], []]);
        assert.equal(fs.existsSync(ledgerFile(fx.agentDir)), false, name);
    }
    // 기록을 잡은 뒤 정책이 꺼지면 보내지 않고 그 기록을 미전송으로 닫는다.
    const fx = await expiryFixture(t, due);
    const lock = fx.control.withFileLock;
    fx.control.withFileLock = async (file, fn) => {
        const value = await lock(file, fn);
        fs.rmSync(path.join(fx.agentDir, 'cuelo-reset-expiry.json'), { force: true });
        return value;
    };
    assert.deepEqual((await fx.controls.sweepExpiring()).outcomes.map(outcome => outcome.code), ['expiry_not_due']);
    assert.deepEqual(fx.calls, []);
    assert.deepEqual(ledgerOf(fx.agentDir).map(entry => [entry.state, entry.code]), [['refused', 'not_sent']]);
});

test('an unknown outcome blocks manual and automatic sends after restart and policy OFF, but not a renewed grant', async t => {
    const fx = await expiryFixture(t, [{ expiresAt: iso(T0 + 30 * 60_000) }]);
    fx.storage.resets.redeem = async options => { fx.calls.push(options.target); throw new Error('ACCESS_SECRET'); };
    assert.deepEqual((await fx.controls.sweepExpiring()).outcomes, [
        { provider: 'openai-codex', credentialId: 1, code: 'reset_outcome_unknown', outcomeUnknown: true }]);
    assert.deepEqual(ledgerOf(fx.agentDir).map(entry => [entry.origin, entry.state]), [['auto', 'unknown']]);
    assert.equal(fs.readFileSync(ledgerFile(fx.agentDir), 'utf8').includes('SECRET'), false);
    const restarted = fx.make();
    assert.deepEqual((await restarted.sweepExpiring()).outcomes, []);
    await assert.rejects(restarted.redeem(1, { confirm: true, creditId: 'credit-1' }), { code: 'attempt_unresolved' });
    fs.rmSync(path.join(fx.agentDir, 'cuelo-reset-expiry.json'));
    await assert.rejects(fx.make().redeem(1, { confirm: true, creditId: 'credit-1' }), { code: 'attempt_unresolved' });
    assert.equal(fx.calls.length, 1);
    fx.storage.resets.redeem = async options => { fx.calls.push(options.target); return { code: 'reset' }; };
    fx.setAccounts([{ expiresAt: iso(T0 + 7 * 24 * HOUR) }]);
    assert.equal((await fx.make().redeem(1, { confirm: true, creditId: 'credit-1' })).code, 'reset');
    assert.deepEqual(ledgerOf(fx.agentDir).map(entry => [entry.origin, entry.state]), [['auto', 'unknown'], ['manual', 'reset']]);
    const renewed = { provider: 'openai-codex', credentialId: 1, creditId: 'credit-1', expiresAt: iso(T0 + 7 * 24 * HOUR), remainingCount: null };
    await assert.rejects(claimResetAttempt(ledgerFile(fx.agentDir), fx.control.withFileLock, renewed, 'auto', T0), { code: 'already_reset' });
});

test('a failed reset list pauses automatic list reads for five minutes, or for the longer wait the provider asks', async t => {
    // 12-11: after a 429 the sweep had no recent good list and re-read every minute, so Anthropic kept refusing.
    const failing = retryAfterMs => ({ provider: 'anthropic', expiresAt: iso(T0 + 30 * 60_000),
        status: { error: 'Failed to load saved resets', retryAfterMs } });
    const fx = await expiryFixture(t, [failing(0)]);
    for (const at of [T0, T0 + 60_000, T0 + 4 * 60_000]) {
        fx.clock.now = at;
        await fx.controls.sweepExpiring();
    }
    assert.deepEqual(fx.lists, ['anthropic']);
    fx.clock.now = T0 + 5 * 60_000 + 1;
    await fx.controls.sweepExpiring();
    assert.deepEqual(fx.lists, ['anthropic', 'anthropic']);
    assert.deepEqual(fx.calls, []);

    const slow = await expiryFixture(t, [failing(8 * 60_000)]);
    await slow.controls.sweepExpiring();
    slow.clock.now = T0 + 6 * 60_000;
    await slow.controls.sweepExpiring();
    assert.deepEqual(slow.lists, ['anthropic']);
    // A manual press still reads the live list right away.
    await assert.rejects(slow.controls.redeem(1, { confirm: true, creditId: 'credit-1' }));
    assert.deepEqual(slow.lists, ['anthropic', 'anthropic']);
});

test('a retained result answers only the same grant: a renewed juniper week and the next cedar unit are really sent', async t => {
    const fx = await expiryFixture(t, [{ provider: 'anthropic', creditId: 'juniper_tide', expiresAt: iso(T0 + 30 * 60_000) }]);
    const redeem = () => fx.controls.redeem(1, { confirm: true, creditId: fx.statuses[0].nextCreditId });
    assert.equal((await redeem()).code, 'reset');
    assert.equal((await redeem()).code, 'reset');
    assert.equal(fx.calls.length, 1);
    fx.setAccounts([{ provider: 'anthropic', creditId: 'juniper_tide', expiresAt: iso(T0 + 7 * 24 * HOUR) }]);
    assert.equal((await redeem()).code, 'reset');
    assert.equal(fx.calls.length, 2);
    fx.setAccounts([{ provider: 'anthropic', creditId: 'cedar-1', expiresAt: iso(T0 + 30 * 60_000), credit: { remainingCount: 2 } }]);
    await redeem();
    fx.setAccounts([{ provider: 'anthropic', creditId: 'cedar-1', expiresAt: iso(T0 + 30 * 60_000), credit: { remainingCount: 1 } }]);
    await redeem();
    assert.equal(fx.calls.length, 4);
});

test('concurrent manual and automatic requests share one send, and a second facade on the profile is refused', async t => {
    const fx = await expiryFixture(t, [{ expiresAt: iso(T0 + 30 * 60_000) }]);
    let release;
    let entered;
    const started = new Promise(resolve => { entered = resolve; });
    const hold = new Promise(resolve => { release = resolve; });
    fx.storage.resets.redeem = async options => { fx.calls.push(options.target); entered(); await hold; return { code: 'reset' }; };
    const sweeping = fx.controls.sweepExpiring();
    await started;
    const manual = fx.controls.redeem(1, { confirm: true, creditId: 'credit-1' });
    const other = fx.make();
    assert.deepEqual((await other.sweepExpiring()).outcomes, []);
    await assert.rejects(other.redeem(1, { confirm: true, creditId: 'credit-1' }), { code: 'attempt_unresolved' });
    release();
    assert.equal((await manual).code, 'reset');
    assert.deepEqual((await sweeping).outcomes.map(outcome => outcome.code), ['reset']);
    assert.equal(fx.calls.length, 1);
    assert.deepEqual(ledgerOf(fx.agentDir).map(entry => [entry.origin, entry.state]), [['auto', 'reset']]);
});

test('definite non-consumption, including rate limits, is re-evaluated on the next sweep; auth refusals never resend', async t => {
    const due = { expiresAt: iso(T0 + 30 * 60_000) };
    // 같은 프로세스 경로: 1 nothing_to_reset, 2 auth_error(Anthropic 401/403), 3 rate_limited(Anthropic 429), 4 http_429(본문 없는 Codex 429), 5 http_403(Codex).
    const fx = await expiryFixture(t, [due, due, due, due, due]);
    const first = { 1: 'nothing_to_reset', 2: 'auth_error', 3: 'rate_limited', 4: 'http_429', 5: 'http_403' };
    const refuseOnce = target => {
        fx.calls.push(target);
        return fx.calls.filter(call => call.credentialId === target.credentialId).length === 1 ? first[target.credentialId] : 'reset';
    };
    fx.storage.resets.redeem = async options => ({ code: refuseOnce(options.target) });
    await fx.controls.sweepExpiring();
    assert.deepEqual(fx.calls.map(call => call.credentialId), [1, 2, 3, 4, 5]);
    fx.clock.now += 60_000;
    assert.deepEqual((await fx.controls.sweepExpiring()).outcomes.map(outcome => [outcome.credentialId, outcome.code]),
        [[1, 'reset'], [3, 'reset'], [4, 'reset']]);
    await fx.make().sweepExpiring();
    assert.deepEqual(fx.calls.map(call => call.credentialId), [1, 2, 3, 4, 5, 1, 3, 4]);
    // 수동은 예전처럼 같은 권리의 보관 결과를 받는다.
    assert.equal((await fx.controls.redeem(2, { confirm: true, creditId: 'credit-2' })).code, 'auth_error');
    assert.equal(fx.calls.length, 8);
});

test('after restart a recorded rate-limit refusal is re-evaluated on the next sweep while an auth refusal stays blocked', async t => {
    const due = { expiresAt: iso(T0 + 30 * 60_000) };
    // 한도 거절 기록만 남은 profile을 새 프로세스가 다음 점검에서 다시 판단한다. 인증 거절 기록은 계속 막는다.
    const restart = await expiryFixture(t, [due, due, due]);
    const firstRestart = { 1: 'rate_limited', 2: 'http_429', 3: 'auth_error' };
    restart.storage.resets.redeem = async options => {
        restart.calls.push(options.target);
        const tries = restart.calls.filter(call => call.credentialId === options.target.credentialId).length;
        return { code: tries === 1 ? firstRestart[options.target.credentialId] : 'reset' };
    };
    await restart.controls.sweepExpiring();
    restart.clock.now += 60_000;
    assert.deepEqual((await restart.make().sweepExpiring()).outcomes.map(outcome => [outcome.credentialId, outcome.code]),
        [[1, 'reset'], [2, 'reset']]);
    assert.deepEqual(ledgerOf(restart.agentDir).map(entry => [entry.credentialId, entry.state, entry.code]), [
        [1, 'refused', 'rate_limited'], [2, 'refused', 'http_429'], [3, 'refused', 'auth_error'],
        [1, 'reset', 'reset'], [2, 'reset', 'reset'],
    ]);
});

test('a credit that becomes usable with under ten minutes left is sent on the next sweep', async t => {
    const expiresAt = iso(T0 + 8 * 60_000);
    const fx = await expiryFixture(t, [{ provider: 'anthropic', expiresAt, credit: { usable: false } }]);
    assert.deepEqual((await fx.controls.sweepExpiring()).outcomes, []);
    fx.setAccounts([{ provider: 'anthropic', expiresAt }]);
    fx.clock.now += 60_000;
    assert.deepEqual((await fx.controls.sweepExpiring()).outcomes.map(outcome => outcome.code), ['reset']);
});

test('quiet sweeps reuse a recent list and read again only near expiry; a manual reset reuses a fresh list', async t => {
    // 11-13: the per-minute forced sweep list plus the button's own forced list hit Anthropic 429 before any send.
    const expiresAt = iso(T0 + 30 * 24 * HOUR);
    const fx = await expiryFixture(t, [{ provider: 'anthropic', expiresAt }]);
    await fx.controls.sweepExpiring();
    fx.clock.now += 60_000;
    await fx.controls.sweepExpiring();
    assert.deepEqual([fx.lists, fx.calls], [['anthropic'], []]);
    assert.equal((await fx.controls.redeem(1, { confirm: true, creditId: 'credit-1' })).code, 'reset');
    assert.deepEqual([fx.lists, fx.calls.length], [['anthropic'], 1]);
    // A sent grant is read again before the next manual answer (it may have been renewed).
    assert.equal((await fx.controls.redeem(1, { confirm: true, creditId: 'credit-1' })).code, 'reset');
    assert.deepEqual([fx.lists, fx.calls.length], [['anthropic', 'anthropic'], 1]);

    const near = await expiryFixture(t, [{ provider: 'anthropic', expiresAt }]);
    await near.controls.sweepExpiring();
    near.clock.now = Date.parse(expiresAt) - 30 * 60_000;
    assert.deepEqual((await near.controls.sweepExpiring()).outcomes.map(outcome => outcome.code), ['reset']);
    assert.deepEqual(near.lists, ['anthropic', 'anthropic', 'anthropic']);
});

test('a manual reset whose live list hit a rate limit says rate_limited and sends nothing', async t => {
    const failed = { error: 'Failed to load saved resets', availableCount: 0, credits: [] };
    const fx = await expiryFixture(t, [{ provider: 'anthropic', expiresAt: iso(T0 + 30 * 24 * HOUR),
        status: { ...failed, retryAfterMs: 0 } }], null);
    await assert.rejects(fx.controls.redeem(1, { confirm: true, creditId: 'credit-1' }), { code: 'rate_limited' });
    fx.setAccounts([{ provider: 'anthropic', expiresAt: iso(T0 + 30 * 24 * HOUR), status: failed }]);
    await assert.rejects(fx.controls.redeem(1, { confirm: true, creditId: 'credit-1' }), { code: 'credit_list_failed' });
    assert.deepEqual(fx.calls, []);
});

// 12-25: Anthropic 목록 조회가 계속 429라, 남은 리셋이 있는데도 누를 때마다 전송 전에 거절됐다.
async function throttledClaude(t, { credit, expiresAt = iso(T0 + 30 * 60_000) } = {}) {
    const fx = await expiryFixture(t, [{ provider: 'anthropic', expiresAt, credit }]);
    const good = fx.statuses[0];
    fx.statuses = [{ provider: 'anthropic', credentialId: 1, availableCount: 0, credits: [], error: 'Failed to load saved resets', retryAfterMs: 0 }];
    // 재시작 직후: 메모리의 목록은 없고 SDK가 디스크에 보관한 사용량 보고서만 있다.
    const { credentialId: _id, provider: _provider, ...resetCredits } = good;
    fx.storage.usage.reports = async () => [{ provider: 'anthropic', fetchedAt: Date.now() - (fx.reportAge ?? 60_000),
        metadata: { accountId: 'acct-1' }, limits: [], resetCredits }];
    fx.storage.resets.redeem = async options => { fx.calls.push(options.target); return { code: 'credit_list_failed' }; };
    fx.storage.oauth = { accessById: async () => ({ ok: true, accessToken: 'ACCESS_SECRET', orgId: 'org-1' }) };
    fx.sent = [];
    fx.answer = { ok: true, code: 'reset', status: 200 };
    fx.control.consumeClaudeReset = async options => { fx.sent.push(options); return fx.answer; };
    return fx;
}

test('while the Anthropic list is rate-limited a manual reset sends the last confirmed grant exactly once', async t => {
    const fx = await throttledClaude(t);
    const press = () => fx.controls.redeem(1, { confirm: true, creditId: 'credit-1' });
    assert.deepEqual(await press(), { ok: true, credentialId: 1, creditId: 'credit-1', code: 'reset' });
    const [row] = ledgerOf(fx.agentDir);
    assert.deepEqual([row.origin, row.state, fx.sent.length, fx.sent[0].credit.id, fx.sent[0].orgId, fx.sent[0].redeemRequestId],
        ['manual', 'reset', 1, 'credit-1', 'org-1', row.id]);
    await press().catch(() => {});
    assert.equal(fx.sent.length, 1);
});

test('after a restart a rate-limited list still shows the saved grant from the stored usage report', async t => {
    // 12-25: 재시작 직후 「확인 불가」로 보여 웹과 데스크톱에서 리셋 버튼이 사라졌다.
    const shown = async fx => (await fx.controls.enrich({ reports: [{ provider: 'anthropic', fetchedAt: Date.now(),
        metadata: { accountId: 'acct-1' }, limits: [] }] })).reports[0].savedReset;
    const fx = await throttledClaude(t);
    const reset = await shown(fx);
    assert.deepEqual([reset.state, reset.availableCount, reset.eligible, reset.credits.map(credit => [credit.id, credit.usable])],
        ['available', 1, true, [['credit-1', true]]]);
    assert.equal((await fx.controls.redeem(1, { confirm: true, creditId: 'credit-1' })).code, 'reset');
    const after = await shown(fx);
    assert.deepEqual([after.state, after.unconfirmed], ['empty', true]);
    const old = await throttledClaude(t);
    old.reportAge = 31 * 60_000;
    assert.equal((await shown(old)).state, 'unavailable');
});

test('while the list stays rate-limited the expiry sweep still sends a due grant, also during the list backoff', async t => {
    const fx = await throttledClaude(t, { expiresAt: iso(T0 + HOUR + 60_000) });
    assert.deepEqual((await fx.controls.sweepExpiring()).outcomes, []);
    fx.clock.now += 2 * 60_000;
    assert.deepEqual((await fx.controls.sweepExpiring()).outcomes.map(outcome => outcome.code), ['reset']);
    await fx.controls.sweepExpiring();
    assert.equal(fx.sent.length, 1);
    assert.deepEqual(fx.lists, ['anthropic']);
});

test('the rate-limit fallback refuses old evidence and grants with several uses, and keeps an uncertain send blocked', async t => {
    const old = await throttledClaude(t);
    old.reportAge = 31 * 60_000;
    await assert.rejects(old.controls.redeem(1, { confirm: true, creditId: 'credit-1' }), { code: 'rate_limited' });
    const several = await throttledClaude(t, { credit: { remainingCount: 2 } });
    await assert.rejects(several.controls.redeem(1, { confirm: true, creditId: 'credit-1' }), { code: 'rate_limited' });
    assert.deepEqual([old.sent, several.sent], [[], []]);
    // 같은 프로세스에서도 30분 안의 새 보고서가 생기면 다시 쓴다.
    old.reportAge = 60_000;
    assert.equal((await old.controls.redeem(1, { confirm: true, creditId: 'credit-1' })).code, 'reset');

    const warnings = [];
    const warn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    t.after(() => { console.warn = warn; });
    const lost = await throttledClaude(t);
    lost.answer = { ok: false, code: 'network_error', status: 0, raw: new Error('socket closed for user@example.test Bearer ACCESS_SECRET') };
    const result = await lost.controls.redeem(1, { confirm: true, creditId: 'credit-1' });
    assert.deepEqual([result.code, result.outcomeUnknown], ['unknown_outcome', true]);
    assert.equal(ledgerOf(lost.agentDir)[0].state, 'unknown');
    await assert.rejects(lost.make().redeem(1, { confirm: true, creditId: 'credit-1' }), { code: 'attempt_unresolved' });
    assert.equal(lost.sent.length, 1);
    assert.match(warnings.join('\n'), /provider=anthropic credentialId=1 code=unknown_outcome\(network_error\) reason=socket closed/);
    assert.doesNotMatch(warnings.join('\n'), /SECRET|user@example/);
});

test('the fallback sends only for a rate-limited list, and a failure before the send leaves the grant retryable', async t => {
    const confirmed = { confirm: true, creditId: 'credit-1' };
    const offline = await throttledClaude(t);
    offline.setAccounts([{ provider: 'anthropic', expiresAt: iso(T0 + 30 * 60_000) }]);
    assert.equal((await offline.controls.redeem(1, confirmed)).code, 'credit_list_failed');
    assert.deepEqual(offline.sent, []);

    // 목록은 1분 안에 성공했고, 누른 순간부터 한도에 걸린 경우.
    const late = await throttledClaude(t);
    const limited = late.statuses;
    late.setAccounts([{ provider: 'anthropic', expiresAt: iso(T0 + 2 * HOUR) }]);
    await late.controls.sweepExpiring();
    late.statuses = limited;
    assert.equal((await late.controls.redeem(1, confirmed)).code, 'reset');
    assert.equal(late.sent.length, 1);

    const access = await throttledClaude(t);
    const { accessById } = access.storage.oauth;
    access.storage.oauth.accessById = async () => { throw new Error('Refresh token expired opaqueRefreshValue0123456789'); };
    const warnings = [];
    const warn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    t.after(() => { console.warn = warn; });
    assert.equal((await access.controls.redeem(1, confirmed)).code, 'credit_list_failed');
    assert.match(warnings.join('\n'), /provider=anthropic credentialId=1 code=credit_list_failed reason=Refresh token expired/);
    assert.doesNotMatch(warnings.join('\n'), /opaqueRefresh/);
    access.storage.oauth.accessById = accessById;
    assert.equal((await access.controls.redeem(1, confirmed)).code, 'reset');
    assert.deepEqual(ledgerOf(access.agentDir).map(entry => entry.state), ['refused', 'reset']);
});

test('a ledger row with a malformed identity or state fails closed for manual and automatic sends and is kept', async t => {
    const valid = { id: 'a1', provider: 'openai-codex', credentialId: 1, creditId: 'credit-1', expiresAt: iso(T0 + 30 * 60_000),
        remainingCount: null, origin: 'auto', state: 'unknown', code: 'reset_outcome_unknown', claimedAt: iso(T0) };
    for (const row of [{ state: 'sending ' }, { credentialId: undefined }, { creditId: 7 }, { origin: 'cli' }]) {
        const fx = await expiryFixture(t, [{ expiresAt: valid.expiresAt }]);
        const text = JSON.stringify({ version: 1, attempts: [{ ...valid, ...row }] });
        fs.writeFileSync(ledgerFile(fx.agentDir), text);
        await assert.rejects(fx.controls.sweepExpiring(), { code: 'attempt_record_unavailable' });
        await assert.rejects(fx.controls.redeem(1, { confirm: true, creditId: 'credit-1' }), { code: 'attempt_record_unavailable' });
        assert.deepEqual(fx.calls, []);
        assert.equal(fs.readFileSync(ledgerFile(fx.agentDir), 'utf8'), text);
    }
});

test('a transient policy read failure at any point of an automatic send never lets a send out without a durable claim', async t => {
    const realRead = fs.readFileSync;
    t.after(() => { fs.readFileSync = realRead; });
    for (let failAt = 1; failAt <= 4; failAt += 1) {
        const fx = await expiryFixture(t, [{ expiresAt: iso(T0 + 30 * 60_000) }]);
        const policy = path.join(fx.agentDir, 'cuelo-reset-expiry.json');
        let armed = false;
        let reads = 0;
        fs.readFileSync = function (file, ...rest) {
            if (armed && file === policy && ++reads === failAt) throw Object.assign(new Error('EIO'), { code: 'EIO' });
            return realRead.call(this, file, ...rest);
        };
        // 점검의 목록 조회 다음, 전송 직전 fresh 조회부터 정책 읽기 하나를 실패시킨다.
        const list = fx.storage.resets.list;
        fx.storage.resets.list = async options => { if (fx.lists.length === 1) armed = true; return list(options); };
        let unclaimed = 0;
        fx.storage.resets.redeem = async options => {
            fx.calls.push(options.target);
            if (!fs.existsSync(ledgerFile(fx.agentDir)) || !ledgerOf(fx.agentDir).some(entry => entry.state === 'sending')) unclaimed += 1;
            return { code: 'reset' };
        };
        await fx.controls.sweepExpiring();
        fs.readFileSync = realRead;
        assert.equal(unclaimed, 0, `failAt=${failAt}`);
    }
});

(process.versions.bun ? test : test.skip)('simultaneous claims from separate processes on one profile admit exactly one', async t => {
    const dir = tempProfile(t);
    const script = path.join(dir, 'claim.js');
    fs.writeFileSync(script, `const { claimResetAttempt } = require(${JSON.stringify(path.join(import.meta.dirname, 'usage-service.mjs'))});
(async () => {
    const { withFileLock } = await import(${JSON.stringify(SDK_UTILS)});
    await Bun.sleep(Math.max(0, Number(process.argv[3]) - Date.now()));
    const grant = { provider: 'openai-codex', credentialId: 1, creditId: 'credit-1', expiresAt: null, remainingCount: null };
    try { await claimResetAttempt(process.argv[2], withFileLock, grant, 'auto', Date.now()); console.log('claimed'); }
    catch (error) { console.log(error.code); }
})();
`);
    const startAt = String(Date.now() + 2000);
    const results = await Promise.all(Array.from({ length: 8 }, () => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [script, ledgerFile(dir), startAt], { stdio: ['ignore', 'pipe', 'inherit'] });
        let out = '';
        child.stdout.on('data', chunk => { out += chunk; });
        child.on('error', reject);
        child.on('exit', () => resolve(out.trim()));
    })));
    assert.deepEqual(results.sort(), [...Array(7).fill('attempt_unresolved'), 'claimed']);
    assert.equal(ledgerOf(dir).length, 1);
});

test('the expiry sweep runs at once, never overlaps, and stops when stopped', async () => {
    let runs = 0;
    let active = 0;
    let peak = 0;
    const controls = { sweepExpiring: async () => {
        runs += 1;
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setTimeout(resolve, 20));
        active -= 1;
        return { enabled: true, outcomes: [] };
    } };
    const sweep = startExpirySweep(controls, 5);
    assert.equal(runs, 1);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.ok(runs >= 3, `runs=${runs}`);
    assert.equal(peak, 1);
    sweep.stop();
    await sweep.settled();
    const stoppedAt = runs;
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(runs, stoppedAt);
});

// `omp stats --json` 원본 한 줄. core 의 cacheRate 는 cacheWrite 를 분모에서 뺀 값이라 일부러 그 값을 싣는다.
function statRow(provider, model, { input = 0, output = 0, read = 0, write = 0, cost = 0, requests = 10, unpriced = 0 } = {}) {
    return {
        provider, model, totalRequests: requests, totalInputTokens: input, totalOutputTokens: output,
        totalCacheReadTokens: read, totalCacheWriteTokens: write, totalCost: cost, unpricedRequests: unpriced,
        cacheRate: input + read > 0 ? read / (input + read) : 0,
    };
}

function statsFixture(rows, costSeries = []) {
    const sum = key => rows.reduce((total, row) => total + row[key], 0);
    const overall = {
        totalRequests: sum('totalRequests'), totalInputTokens: sum('totalInputTokens'),
        totalOutputTokens: sum('totalOutputTokens'), totalCacheReadTokens: sum('totalCacheReadTokens'),
        totalCacheWriteTokens: sum('totalCacheWriteTokens'), totalCost: sum('totalCost'),
        unpricedRequests: sum('unpricedRequests'), cacheRate: 0.999, cacheSavings: 0.9,
    };
    return { overall, byModel: rows, byAgentType: [{ agentType: 'main', totalRequests: 1, totalCost: overall.totalCost }], costSeries };
}

// `omp models --json --kind all` 의 실제 모양. pricingStatus 는 core getModelPricingStatus 가 낸다.
const catalog = modelCatalog(JSON.stringify({ models: [
    { provider: 'anthropic', id: 'claude-opus-5-5', kind: 'chat', pricingStatus: 'fixed' },
    { provider: 'openai-codex', id: 'gpt-6-astra', kind: 'chat', pricingStatus: 'fixed' },
    { provider: 'b-ai', id: 'deepseek-v4.1-flash', kind: 'chat', pricingStatus: 'unknown' },
    { provider: 'openrouter', id: 'typesafe/jev-1.14', kind: 'judge', pricingStatus: 'fixed' },
    { provider: 'local', id: 'free-model', kind: 'chat', pricingStatus: 'free' },
] }));

test('cache rate counts cache writes as prompt input for every model and the overall row', () => {
    const stats = shapeStats(statsFixture([
        statRow('anthropic', 'claude-opus-5-5', { input: 600, read: 85_000, write: 14_400, cost: 30 }),
        statRow('openai-codex', 'gpt-6-astra', { input: 2_800, read: 97_200, cost: 20 }),
    ]), catalog);
    const opus = stats.models.find(model => model.model === 'claude-opus-5-5');
    const astra = stats.models.find(model => model.model === 'gpt-6-astra');
    assert.equal(opus.cacheRate, 0.85);
    assert.equal(opus.cacheStatus, 'reported');
    assert.equal(astra.cacheRate, 0.972);
    assert.equal(stats.overall.cacheRate, (85_000 + 97_200) / 200_000);
    assert.equal(stats.overall.cacheExcludedModels, 0);
});

test('a judge model whose wire cannot report cache shows no cache rate and leaves the overall rate', () => {
    const stats = shapeStats(statsFixture([
        statRow('openai-codex', 'gpt-6-astra', { input: 10, read: 90, cost: 1 }),
        statRow('openrouter', 'typesafe/jev-1.14', { input: 900, cost: 0.01 }),
    ]), catalog);
    const jev = stats.models.find(model => model.model === 'typesafe/jev-1.14');
    assert.equal(jev.cacheStatus, 'not-reported');
    assert.equal(jev.cacheRate, undefined);
    assert.equal(stats.overall.cacheRate, 0.9);
    assert.equal(stats.overall.cacheExcludedModels, 1);
});

test('a model without a rate card is unpriced, not free, and the totals say they are incomplete', () => {
    const stats = shapeStats(statsFixture([
        statRow('anthropic', 'claude-opus-5-5', { input: 10, read: 90, cost: 3 }),
        statRow('b-ai', 'deepseek-v4.1-flash', { input: 100, read: 900 }),
        statRow('local', 'free-model', { input: 50 }),
    ], [
        { timestamp: 2, provider: 'b-ai', model: 'deepseek-v4.1-flash', cost: 0, requests: 4, unpricedRequests: 0 },
        { timestamp: 2, provider: 'anthropic', model: 'claude-opus-5-5', cost: 3, requests: 1, unpricedRequests: 0 },
        { timestamp: 1, provider: 'local', model: 'free-model', cost: 0, requests: 2, unpricedRequests: 0 },
    ]), catalog);
    const bai = stats.models.find(model => model.provider === 'b-ai');
    const free = stats.models.find(model => model.provider === 'local');
    assert.equal(bai.pricing, 'unpriced');
    assert.equal(bai.costPerRequest, null);
    assert.equal(bai.cacheRate, 0.9, 'an unpriced model still reports its real cache hits');
    assert.equal(free.pricing, 'free');
    assert.equal(free.cost, 0);
    assert.equal(free.costPerRequest, 0);
    assert.equal(stats.overall.costComplete, false);
    assert.equal(stats.overall.unpricedModels, 1);
    assert.equal(stats.agents[0].costComplete, false);
    const [recent, older] = stats.daily;
    assert.equal(recent.costComplete, false);
    assert.equal(recent.models.find(model => model.provider === 'b-ai').pricing, 'unpriced');
    assert.equal(older.costComplete, true);
});

test('core-marked unpriced requests make a priced model a lower bound', () => {
    const stats = shapeStats(statsFixture([
        statRow('anthropic', 'claude-opus-5-5', { input: 10, read: 90, cost: 3, unpriced: 2 }),
    ]), catalog);
    assert.equal(stats.models[0].pricing, 'partial');
    assert.equal(stats.overall.costComplete, false);
    assert.equal(stats.overall.unpricedModels, 1);
});

test('rows the catalog does not know never turn into a measured zero', () => {
    const stats = shapeStats(statsFixture([
        statRow('a6api', 'kimi-k3', { input: 100 }),
        statRow('devin', 'swe-2', { input: 100, read: 900, cost: 4 }),
    ]), catalog);
    const kimi = stats.models.find(model => model.model === 'kimi-k3');
    const swe = stats.models.find(model => model.model === 'swe-2');
    assert.equal(kimi.pricing, 'unpriced');
    assert.equal(kimi.cacheStatus, 'unknown');
    assert.equal(kimi.cacheRate, undefined);
    assert.equal(swe.pricing, 'partial', 'a recorded cost without a current card is only a lower bound');
    assert.equal(stats.overall.costComplete, false);
    assert.equal(swe.cacheRate, 0.9);

    const blind = shapeStats(statsFixture([statRow('local', 'free-model', { input: 50 })]), null);
    assert.equal(blind.models[0].pricing, 'unpriced', 'without metadata a zero cost cannot be called free');
    assert.equal(blind.models[0].cacheStatus, 'unknown');
    assert.equal(blind.overall.costComplete, false);
});

// ---------------------------------------------------------------------------
// API 크레딧 추정

const CREDIT_NOW = new Date(2026, 9, 26, 10, 30).getTime(); // 로컬 2026-10-26 10:30
const at = (y, m, d, h = 12, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

function creditFixture(t, { now = () => CREDIT_NOW, apiKeyProviders } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credits-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const settingsFile = path.join(dir, 'cuelo-api-credits.json');
    const service = createCreditsService({ agentDir: () => dir, settingsFile: () => settingsFile, now, apiKeyProviders });
    return { dir, settingsFile, service };
}

test('Hive prices recompute from the official table per model and purpose; days before the start are excluded', () => {
    const events = [
        { ts: at(2026, 10, 9), model: 'deepseek-ai/deepseek-v4.1-flash-1017', purpose: 'skim', input: 9e6, output: 0, cacheRead: 0, cacheWrite: 0 },
        { ts: at(2026, 10, 10, 0, 0), model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017', purpose: 'skim', input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 0 },
        { ts: at(2026, 10, 11), model: 'deepseek-ai/deepseek-v4.1-flash-1017', purpose: 'session', input: 0, output: 0, cacheRead: 0, cacheWrite: 1e6 },
        { ts: at(2026, 10, 12), model: 'zai-org/glm-5.3-flash', purpose: 'session', input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 0 },
        { ts: at(2026, 10, 12), model: 'acme/new-model', purpose: 'memory', input: 5, output: 5, cacheRead: 0, cacheWrite: 0 },
    ];
    const rows = hiveRows(events, at(2026, 10, 10, 0, 0));
    const deepseek = rows.find(row => row.model.toLowerCase().startsWith('deepseek'));
    assert.equal(deepseek.requests, 2, 'the 10-09 call is before the start date');
    near(deepseek.costUsd, 0.10 + 0.35 + 0.003 + 0.10);
    near(deepseek.purposes.find(p => p.purpose === 'skim').costUsd, 0.10 + 0.35 + 0.003);
    near(rows.find(row => row.model === 'zai-org/glm-5.3-flash').costUsd, 0.05 + 0.17 + 0.01);
    const unknown = rows.find(row => row.model === 'acme/new-model');
    assert.equal(unknown.costUsd, null);
    assert.equal(unknown.purposes[0].costUsd, null);

    const totals = walletTotals(rows, { totalUsd: 10 });
    assert.equal(totals.spentComplete, false);
    assert.equal(totals.remainingUpperBound, true, 'unpriced usage makes the remaining amount an upper bound');
    near(totals.remainingUsd, 10 - totals.spentUsd);
});

test('remaining = total - spent, no total means no remaining', () => {
    const rows = [{ costUsd: 12.5, pricing: 'exact' }, { costUsd: 7.5, pricing: 'upper-bound' }];
    const totals = walletTotals(rows, { totalUsd: 300 });
    assert.deepEqual([totals.spentUsd, totals.remainingUsd, totals.spentComplete, totals.remainingUpperBound, totals.upperBoundRows],
        [20, 280, true, false, true]);
    assert.equal(walletTotals(rows, null).remainingUsd, null);
    const mixed = walletTotals([{ costUsd: 3, pricing: 'upper-bound' }, { costUsd: null, pricing: 'unknown' }], { totalUsd: 300 });
    assert.equal(mixed.spentComplete, false);
    assert.equal(mixed.remainingUpperBound, false, 'an upper-bound subtotal plus unknown usage bounds neither side');
});

test('Hive credit settings reject bad totals and dates', () => {
    const today = '2026-10-26';
    assert.deepEqual(validateCreditSetting({ totalUsd: 20, startDate: '2026-10-18' }, today),
        { totalUsd: 20, startDate: '2026-10-18' });
    assert.equal(validateCreditSetting(null, today), null);
    const cases = [
        [{ totalUsd: 0, startDate: '2026-10-01' }, 'invalid_total'],
        [{ totalUsd: '300', startDate: '2026-10-01' }, 'invalid_total'],
        [{ totalUsd: Number.NaN, startDate: '2026-10-01' }, 'invalid_total'],
        [{ totalUsd: 2e6, startDate: '2026-10-01' }, 'invalid_total'],
        [{ totalUsd: 300, startDate: '2026-02-30' }, 'invalid_start_date'],
        [{ totalUsd: 300, startDate: '10/01/2026' }, 'invalid_start_date'],
        [{ totalUsd: 300, startDate: '2026-10-27' }, 'start_date_in_future'],
    ];
    for (const [value, code] of cases) assert.throws(() => validateCreditSetting(value, today), { code });
});

// Saves go through the usage service the web route calls.
async function postSettings(service, body, origin = 'http://127.0.0.1:30141') {
    const result = await handleUsageRequest({
        method: 'POST', url: new URL('http://127.0.0.1/credits/settings'), origin,
        contentType: 'application/json', body: [JSON.stringify(body)],
    }, undefined, undefined, service);
    return new Response(result.body, { status: result.status, headers: result.headers });
}

test('credit settings persist through the usage service as a private file; bad input and foreign Origin leave it unchanged', async t => {
    const { settingsFile, service } = creditFixture(t);
    const server = startServer(0, undefined, undefined, service);
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (body, origin) => postSettings(service, body, origin);

    let response = await post({ wallet: 'hive', value: { totalUsd: 25, startDate: '2026-10-18' } });
    assert.deepEqual((await response.json()).settings, { hive: { totalUsd: 25, startDate: '2026-10-18' } });
    assert.equal(fs.statSync(settingsFile).mode & 0o777, 0o600);
    const saved = fs.readFileSync(settingsFile, 'utf8');

    response = await post({ wallet: 'hive', value: { totalUsd: -1, startDate: '2026-10-01' } });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 'invalid_total');
    response = await post({ wallet: 'hive', value: null }, 'https://attacker.test');
    assert.equal(response.status, 403);
    response = await post({ wallet: 'bitcoin', value: { totalUsd: 300, startDate: '2026-10-01' } });
    assert.equal((await response.json()).code, 'invalid_wallet');
    assert.equal(fs.readFileSync(settingsFile, 'utf8'), saved, 'rejected requests never touch the file');
    assert.deepEqual(fs.readdirSync(path.dirname(settingsFile)).filter(name => name.endsWith('.tmp')), []);

    const body = await (await fetch(`${base}/credits`)).json();
    assert.deepEqual(body.settings, { hive: { totalUsd: 25, startDate: '2026-10-18' } });
    assert.equal(body.hive.wallet, 'hive');

    fs.writeFileSync(settingsFile, '{broken');
    const broken = await (await fetch(`${base}/credits`)).json();
    assert.equal(broken.settingsError, 'settings_unreadable');
    assert.equal(broken.settings.hive, null);

    // Retired wallet data stays on disk, but isn't returned or editable.
    const google = { totalUsd: 300, startDate: '2026-10-01', expiryDate: '2026-12-30' };
    fs.writeFileSync(settingsFile, JSON.stringify({ version: 1, google, hive: { totalUsd: 25, startDate: '2026-10-18' } }));
    const legacy = await (await fetch(`${base}/credits`)).json();
    assert.equal(legacy.settingsError, null);
    assert.deepEqual(legacy.settings, { hive: { totalUsd: 25, startDate: '2026-10-18' } });
    assert.equal(Object.hasOwn(legacy, 'google'), false);
    response = await post({ wallet: 'hive', value: { totalUsd: 30, startDate: '2026-10-18' } });
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), { version: 1, google, hive: { totalUsd: 30, startDate: '2026-10-18' } });
    response = await post({ wallet: 'google', value: { totalUsd: 300, startDate: '2026-10-24', expiryDate: '2027-01-24' } });
    assert.equal(response.status, 400);
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).google, google);

    // 파일을 읽을 수 없으면(일시적 I/O 실패) 저장이 덮어쓰지 않는다.
    if (process.getuid?.() === 0) return;
    const before = fs.readFileSync(settingsFile, 'utf8');
    fs.chmodSync(settingsFile, 0o000);
    try {
        response = await post({ wallet: 'hive', value: { totalUsd: 300, startDate: '2026-10-01' } });
    } finally {
        fs.chmodSync(settingsFile, 0o600);
    }
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, 'settings_unreadable');
    assert.equal(fs.readFileSync(settingsFile, 'utf8'), before);
});

test('two processes sharing the day-slot sample file keep each other\'s observations', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-samples-shared-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'samples.json');
    const web = createSampleStore(file);
    const other = createSampleStore(file);
    const start = Date.now();
    // One poll each, in turn, as applyDaySlots runs them: refresh, read the series, append, flush.
    // Every replacement keeps one modification time, as two writes inside one timestamp tick would.
    const tick = new Date(start);
    for (const [i, store] of [[1, web], [2, other], [3, web]]) {
        store.refresh();
        const record = store.series('k');
        record.samples.push([start + i, i]);
        record.at = start + i;
        store.flush(start + i);
        fs.utimesSync(file, tick, tick);
    }
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(saved.series.k.samples.map(sample => sample[1]), [1, 2, 3]);
    assert.deepEqual(fs.readdirSync(dir), ['samples.json'], 'no temp file is left behind');
});

test('a poll whose re-read fails keeps the samples it already had instead of flushing an empty history', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-samples-unreadable-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'samples.json');
    const store = createSampleStore(file);
    const start = Date.now();
    const poll = i => {
        store.refresh();
        const record = store.series('k');
        record.samples.push([start + i, i]);
        record.at = start + i;
        store.flush(start + i);
    };
    poll(1);
    fs.writeFileSync(file, '{"version":1,"series":');
    poll(2);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(saved.series.k.samples.map(sample => sample[1]), [1, 2]);
});

test('a settings file with a UTF-8 BOM is read, so saving one wallet keeps the others', async t => {
    const { settingsFile, service } = creditFixture(t);
    fs.writeFileSync(settingsFile, `\uFEFF${JSON.stringify({ version: 1, hive: { totalUsd: 25, startDate: '2026-10-01' } })}`);
    const balance = { amountUsd: 30, observedAt: CREDIT_NOW };
    await service.saveSettings({ kind: 'balance', wallet: 'exa', value: balance });
    const saved = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    assert.deepEqual(saved.hive, { totalUsd: 25, startDate: '2026-10-01' });
    assert.deepEqual(saved.balances.exa, balance);
});

test('Hive session scan counts this PC records once across appends and defers a half-written line', async t => {
    const fixture = creditFixture(t);
    const dir = path.join(fixture.dir, 'sessions', '--home-작업 폴더--', 'artifacts');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'sub agent.jsonl');
    const usage = (input, output) => ({ input, output, cacheRead: 0, cacheWrite: 0, cost: { total: 99 } });
    const lines = [
        { type: 'model_usage', provider: 'hive', model: 'deepseek-ai/deepseek-v4.1-flash-1017', purpose: 'skim', timestamp: '2026-10-20T01:00:00Z', usage: usage(1e6, 0) },
        { type: 'message', timestamp: '2026-10-20T02:00:00Z', message: { role: 'assistant', provider: 'hive', model: 'zai-org/glm-5.3-flash', usage: usage(0, 1e6) } },
        { type: 'message', timestamp: '2026-10-20T02:00:00Z', message: { role: 'toolResult', provider: 'hive', content: 'hive' } },
        { type: 'model_usage', provider: 'openai', model: 'x', purpose: 'hive', timestamp: '2026-10-20T02:00:00Z', usage: usage(5, 5) },
    ];
    fs.writeFileSync(file, `${lines.map(line => JSON.stringify(line)).join('\n')}\n`);
    let hive = (await fixture.service.snapshot({ refresh: true })).hive;
    assert.deepEqual(hive.rows.map(row => [row.model, row.requests]), [['deepseek-ai/deepseek-v4.1-flash-1017', 1], ['zai-org/glm-5.3-flash', 1]]);
    near(hive.spentUsd, 0.10 + 0.17);

    const next = JSON.stringify({ ...lines[0], timestamp: '2026-10-21T01:00:00Z' });
    fs.appendFileSync(file, next.slice(0, 40));
    hive = (await fixture.service.snapshot({ refresh: true })).hive;
    assert.equal(hive.rows[0].requests, 1, 'a line without its newline is not read yet');
    fs.appendFileSync(file, `${next.slice(40)}\n`);
    hive = (await fixture.service.snapshot({ refresh: true })).hive;
    assert.equal(hive.rows.find(row => row.model.startsWith('deepseek')).requests, 2, 'appended records are counted once');
    assert.equal(hive.scope, 'this-pc');
});

test('session model names never reach Object.prototype prices', () => {
    const rows = hiveRows([
        { ts: at(2026, 10, 20, 12), model: 'constructor', purpose: 'session', input: 9, output: 0, cacheRead: 0, cacheWrite: 0 },
        { ts: at(2026, 10, 20, 12), model: 'toString', purpose: 'session', input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
    ], at(2026, 8, 1));
    for (const row of rows) assert.equal(row.costUsd, null, row.model);
});

test('unreadable session folders make Hive a partial error that keeps what was read; an earlier start waits for a fresh scan', async t => {
    const fixture = creditFixture(t);
    const sessions = path.join(fixture.dir, 'sessions');
    const record = (day) => `${JSON.stringify({ type: 'model_usage', provider: 'hive', model: 'zai-org/glm-5.3-flash', purpose: 'skim',
        timestamp: `${day}T01:00:00Z`, usage: { input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0 } })}\n`;
    fs.mkdirSync(path.join(sessions, 'old'), { recursive: true });
    fs.mkdirSync(path.join(sessions, 'locked'), { recursive: true });
    fs.writeFileSync(path.join(sessions, 'old', 'a.jsonl'), record('2026-10-05'));
    fs.utimesSync(path.join(sessions, 'old', 'a.jsonl'), new Date(2026, 9, 5), new Date(2026, 9, 5));
    fs.writeFileSync(path.join(sessions, 'locked', 'b.jsonl'), record('2026-10-20'));
    await fixture.service.saveSettings({ wallet: 'hive', value: { totalUsd: 10, startDate: '2026-10-18' } });

    const late = fixture.service.snapshot({ refresh: true });
    await fixture.service.saveSettings({ wallet: 'hive', value: { totalUsd: 10, startDate: '2026-10-01' } });
    const early = fixture.service.snapshot();
    assert.equal((await late).hive.rows[0]?.requests ?? 0, 1);
    const earlyHive = (await early).hive;
    assert.equal(earlyHive.since, '2026-10-01');
    assert.equal(earlyHive.rows[0].requests, 2, 'the earlier start rescans files older than the previous floor');

    if (process.getuid?.() === 0) return; // root는 권한을 무시한다
    fs.chmodSync(path.join(sessions, 'locked'), 0o000);
    let partial;
    let earlier;
    try {
        partial = (await fixture.service.snapshot({ refresh: true })).hive;
        await fixture.service.saveSettings({ wallet: 'hive', value: { totalUsd: 10, startDate: '2026-09-01' } });
        earlier = (await fixture.service.snapshot()).hive;
    } finally {
        fs.chmodSync(path.join(sessions, 'locked'), 0o755);
    }
    assert.equal(earlier.rows[0].requests, 2, 'moving the start earlier while a folder is unreadable keeps its known records');
    assert.equal(earlier.error, 'session_scan_partial');
    assert.equal(partial.status, 'error');
    assert.equal(partial.error, 'session_scan_partial');
    assert.equal(partial.rows[0].requests, 2, 'records already read under the locked folder are kept');
    assert.equal(partial.spentComplete, false);
    assert.equal(partial.remainingUpperBound, true);
});

function writeSessionLines(fixture, name, lines) {
    const dir = path.join(fixture.dir, 'sessions', '--home-proj--');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), `${lines.map(line => JSON.stringify(line)).join('\n')}\n`);
    return dir;
}

const anthropicUsageOf = (credentialKind, tokens, cost) => ({
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...tokens, ...(cost === undefined ? {} : { cost }),
    ...(credentialKind === undefined ? {} : { credentialKind }),
});
const anthropicMessage = (timestamp, usage, model = 'claude-opus-5-5') =>
    ({ type: 'message', timestamp, message: { role: 'assistant', provider: 'anthropic', api: 'anthropic-messages', model, usage } });

test('Anthropic paid usage counts only api-key records with recorded cost per cache category; OAuth and unattributed stay out', async t => {
    const fixture = creditFixture(t);
    const paidCost = { input: 0.01, output: 0.5, cacheRead: 0.2, cacheWrite: 1.25, total: 1.96 };
    writeSessionLines(fixture, 'a.jsonl', [
        anthropicMessage('2026-10-20T01:00:00Z', anthropicUsageOf(undefined, { input: 900, output: 900 }, { total: 5 })),
        anthropicMessage('2026-10-21T01:00:00Z', anthropicUsageOf('oauth', { input: 10, output: 20, cacheWrite: 30 }, { total: 3 })),
        anthropicMessage('2026-10-22T01:00:00Z', anthropicUsageOf('api-key', { input: 2_000, output: 20_000, cacheRead: 400_000, cacheWrite: 200_000 }, paidCost)),
        { type: 'model_usage', provider: 'anthropic', api: 'anthropic-messages', model: 'claude-opus-5-5', purpose: 'cross-review',
            timestamp: '2026-10-23T01:00:00Z', usage: anthropicUsageOf('api-key', { input: 4, output: 100, cacheWrite: 1_000 }, { input: 0.00002, output: 0.0025, cacheRead: 0, cacheWrite: 0.00625, total: 0.00877 }) },
        // core가 가격을 못 찾아 0을 남긴 요청: 토큰이 있으니 미상이다.
        anthropicMessage('2026-10-24T01:00:00Z', anthropicUsageOf('api-key', { input: 50, output: 5 }, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }), 'claude-new-model'),
        // 한도 거절처럼 토큰이 없는 응답은 요청으로 세지 않지만, 자격 종류가 적혔으니 기록 시작 시각에는 들어간다.
        anthropicMessage('2026-10-20T12:00:00Z', anthropicUsageOf('api-key', {}, { total: 0 })),
        // 범주 하나가 빠지면 total이 있어도 그 요청은 미상이고, 아는 범주만 하한에 들어간다.
        anthropicMessage('2026-10-24T02:00:00Z', anthropicUsageOf('api-key', { input: 10, output: 10 }, { input: 1, total: 1 }), 'claude-partial'),
        anthropicMessage('2026-10-24T03:00:00Z', anthropicUsageOf('Api-Key', { input: 1 }, { total: 1 })),
        // 30일 밖, 다른 provider, Hive 기록.
        anthropicMessage('2026-09-01T01:00:00Z', anthropicUsageOf('api-key', { input: 1 }, { total: 9 })),
        { type: 'message', timestamp: '2026-10-22T01:00:00Z', message: { role: 'assistant', provider: 'openrouter', model: 'anthropic', usage: anthropicUsageOf('api-key', { input: 1 }, { total: 7 }) } },
        { type: 'model_usage', provider: 'hive', model: 'zai-org/glm-5.3-flash', purpose: 'skim', timestamp: '2026-10-20T01:00:00Z', usage: { input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0 } },
    ]);
    const snapshot = await fixture.service.snapshot({ refresh: true });
    const paid = snapshot.anthropic;
    assert.equal(paid.wallet, 'anthropic');
    assert.equal(paid.status, 'ok');
    assert.equal(paid.since, '2026-09-26');
    assert.equal(paid.coverageSince, Date.parse('2026-10-20T12:00:00Z'), 'first record that names its credential kind, even without tokens');
    assert.equal(paid.oauthRequests, 1);
    assert.equal(paid.unattributedRequests, 2, 'a missing or unknown credential kind is never treated as paid');
    assert.deepEqual(paid.rows.map(row => [row.model, row.requests, row.unpricedRequests]),
        [['claude-opus-5-5', 2, 0], ['claude-new-model', 1, 1], ['claude-partial', 1, 1]]);
    const opus = paid.rows[0];
    assert.deepEqual([opus.inputTokens, opus.outputTokens, opus.cacheReadTokens, opus.cacheWriteTokens], [2_004, 20_100, 400_000, 201_000]);
    near(opus.costUsd, 1.96 + 0.00877);
    near(opus.costs.cacheWrite, 1.25 + 0.00625);
    near(opus.costs.cacheRead, 0.2);
    assert.deepEqual(opus.purposes.map(item => [item.purpose, item.requests]), [['session', 1], ['cross-review', 1]]);
    const unpriced = paid.rows[1];
    assert.equal(unpriced.costUsd, null);
    assert.deepEqual(unpriced.costs, { input: null, output: null, cacheRead: 0, cacheWrite: 0 });
    near(paid.rows[2].costUsd, 1);
    assert.deepEqual(paid.rows[2].costs, { input: 1, output: null, cacheRead: null, cacheWrite: null }, 'an absent category field is unknown, not $0');
    near(paid.spentUsd, 1.96 + 0.00877 + 1);
    assert.equal(paid.spentComplete, false, 'an unpriced paid request makes the known spend a lower bound');
    assert.deepEqual(snapshot.hive.rows.map(row => [row.model, row.requests]), [['zai-org/glm-5.3-flash', 1]], 'Hive totals are unchanged');
});

test('Anthropic usage with no credential records shows no coverage instead of a measured zero; a failed scan is an error', async t => {
    const fixture = creditFixture(t);
    const dir = writeSessionLines(fixture, 'a.jsonl', [
        anthropicMessage('2026-10-20T01:00:00Z', anthropicUsageOf(undefined, { input: 10, output: 10 }, { total: 1 })),
    ]);
    let paid = (await fixture.service.snapshot({ refresh: true })).anthropic;
    assert.deepEqual([paid.coverageSince, paid.rows.length, paid.unattributedRequests, paid.oauthRequests], [null, 0, 1, 0]);

    // 유료 요청이 있는데 금액을 하나도 모르면 사용액은 0이 아니라 미상이다.
    fs.writeFileSync(path.join(dir, 'b.jsonl'), `${JSON.stringify(anthropicMessage('2026-10-21T01:00:00Z', anthropicUsageOf('api-key', { input: 10 })))}\n`);
    paid = (await fixture.service.snapshot({ refresh: true })).anthropic;
    assert.deepEqual([paid.rows.length, paid.rows[0].costUsd, paid.spentUsd, paid.spentComplete], [1, null, null, false]);

    if (process.getuid?.() === 0) return;
    fs.mkdirSync(path.join(dir, 'locked'));
    fs.chmodSync(path.join(dir, 'locked'), 0o000);
    try {
        paid = (await fixture.service.snapshot({ refresh: true })).anthropic;
    } finally {
        fs.chmodSync(path.join(dir, 'locked'), 0o755);
    }
    assert.equal(paid.status, 'error');
    assert.equal(paid.error, 'session_scan_partial');
    assert.equal(paid.spentComplete, false);
});

test('dashboard balances: zero is a recorded value; saves keep every other entry, run in order, and failed saves leave the file alone', async t => {
    const { settingsFile, service } = creditFixture(t);
    const retired = { totalUsd: 300, startDate: '2026-10-01', expiryDate: '2027-01-24' };
    const hive = { totalUsd: 106, startDate: '2026-10-12' };
    fs.writeFileSync(settingsFile, JSON.stringify({ version: 1, retired, hive, balances: { openrouter: { amountUsd: 4, observedAt: 1 } } }));
    const post = body => postSettings(service, body);
    const exa = { amountUsd: 0, observedAt: CREDIT_NOW - 3_600_000 };
    const typesafe = { amountUsd: 12.5, observedAt: CREDIT_NOW - 60_000 };
    const [first, second] = await Promise.all([
        post({ kind: 'balance', wallet: 'exa', value: exa }),
        post({ kind: 'balance', wallet: 'typesafe', value: typesafe }),
    ]);
    assert.deepEqual([first.status, second.status], [200, 200]);
    assert.deepEqual((await first.json()).balance, { wallet: 'exa', recorded: exa });
    const stored = () => JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    assert.deepEqual(stored(), { version: 1, retired, hive, balances: { openrouter: { amountUsd: 4, observedAt: 1 }, exa, typesafe } },
        'both concurrent saves land and untouched entries stay as they were');
    assert.equal(fs.statSync(settingsFile).mode & 0o777, 0o600);

    // 새로 읽어도 기록 시각은 그대로다(저장한 시각이나 새로고침 시각으로 바뀌지 않는다).
    const keyed = creditFixture(t, { apiKeyProviders: async () => new Set(['exa']) });
    fs.copyFileSync(settingsFile, keyed.settingsFile);
    fs.writeFileSync(path.join(keyed.dir, 'config.yml'), 'modelRoles:\n  web: web/exa\n');
    writeSessionLines(keyed, 'a.jsonl', [{ type: 'message', timestamp: '2026-10-25T01:00:00Z',
        message: { role: 'toolResult', toolName: 'web_search', details: { response: { provider: 'exa', requestId: 'r1' } } } }]);
    for (const refresh of [false, true]) {
        const { balances } = await keyed.service.snapshot({ refresh });
        assert.deepEqual(balances.map(item => [item.wallet, item.recorded]), [['exa', exa]], 'a recorded zero is shown as zero');
    }

    const before = fs.readFileSync(settingsFile, 'utf8');
    const rejected = [
        [{ kind: 'balance', wallet: 'exa', value: { amountUsd: -1, observedAt: CREDIT_NOW } }, 'invalid_balance'],
        [{ kind: 'balance', wallet: 'exa', value: { amountUsd: '5', observedAt: CREDIT_NOW } }, 'invalid_balance'],
        [{ kind: 'balance', wallet: 'exa', value: { amountUsd: 5, observedAt: 'yesterday' } }, 'invalid_observed_at'],
        [{ kind: 'balance', wallet: 'exa', value: { amountUsd: 5, observedAt: CREDIT_NOW + 3_600_000 } }, 'observed_at_in_future'],
        [{ kind: 'balance', wallet: 'unknown', value: { amountUsd: 5, observedAt: CREDIT_NOW } }, 'invalid_wallet'],
    ];
    for (const [body, code] of rejected) {
        const response = await post(body);
        assert.equal(response.status, 400);
        assert.equal((await response.json()).code, code);
    }
    assert.equal(fs.readFileSync(settingsFile, 'utf8'), before, 'rejected balances never touch the file');

    const cleared = await post({ kind: 'balance', wallet: 'exa', value: null });
    assert.equal(cleared.status, 200);
    assert.deepEqual(stored().balances, { openrouter: { amountUsd: 4, observedAt: 1 }, typesafe });

    if (process.getuid?.() === 0) return;
    const kept = fs.readFileSync(settingsFile, 'utf8');
    fs.chmodSync(settingsFile, 0o000);
    let response;
    try {
        response = await post({ kind: 'balance', wallet: 'hive', value: { amountUsd: 98, observedAt: CREDIT_NOW } });
    } finally {
        fs.chmodSync(settingsFile, 0o600);
    }
    assert.equal(response.status, 503);
    assert.equal(fs.readFileSync(settingsFile, 'utf8'), kept);
});

test('official DeepSeek has a balance before first use and excludes Hive DeepSeek requests', async t => {
    const fixture = creditFixture(t, { apiKeyProviders: async () => new Set(['deepseek']) });
    fs.writeFileSync(path.join(fixture.dir, 'config.yml'), 'modelRoles: { default: openai-codex/gpt-6.3-astra }');
    const usage = { type: 'model_usage', timestamp: '2026-10-20T01:00:00Z', purpose: 'session', usage: { input: 12, output: 3 } };
    writeSessionLines(fixture, 'legacy.jsonl', [{ ...usage, provider: 'hive', model: 'deepseek-ai/deepseek-v4.1-flash-1017' }]);
    const read = () => fixture.service.snapshot({ refresh: true });
    const initial = await read();
    assert.equal(initial.balances[0].wallet, 'deepseek');
    assert.equal(initial.balances[0].requests, 0);
    const value = { amountUsd: 7, observedAt: CREDIT_NOW - 60_000 };
    await fixture.service.saveSettings({ kind: 'balance', wallet: 'deepseek', value });
    writeSessionLines(fixture, 'official.jsonl', [{ ...usage, provider: 'deepseek', model: 'deepseek-flash' }]);
    const current = await read();
    assert.equal(current.balances[0].requests, 1);
    assert.deepEqual(current.balances[0].recorded, value);
    assert.deepEqual(current.hive.rows, initial.hive.rows);
    assert.equal(current.hive.rows[0].requests, 1);
});

test('balance cards are the routed wallets with paid use in the usage window; keyless Exa, OAuth-only and old use stay out', async t => {
    let keys = new Set(['exa', 'typesafe']);
    const apiKeyProviders = async () => {
        if (keys === 'fail') throw new Error('management_unavailable');
        return keys;
    };
    const exaSearch = timestamp => ({ type: 'message', timestamp,
        message: { role: 'toolResult', toolName: 'web_search', details: { response: { provider: 'exa', requestId: 'r' } } } });
    const hiveUse = { type: 'model_usage', provider: 'hive', model: 'zai-org/glm-5.3-flash', purpose: 'memory', timestamp: '2026-10-20T01:00:00Z', usage: { input: 5, output: 5 } };
    const typesafeUse = timestamp => ({ type: 'model_usage', provider: 'typesafe', model: 'jev-1.14.0', purpose: 'judge', timestamp, usage: { input: 5, output: 1 } });
    const allRoutes = '  default: anthropic/claude-opus-5-5\n  memory: hive/zai-org/glm-5.3-flash\n  web: "web/exa"  # 검색\n  judge: typesafe/jev-1.14.0';
    // 세션 기록은 덧붙기만 하므로(스캐너가 이어 읽는다) 경우마다 새 agent 디렉터리를 만든다.
    const setup = (roles, lines) => {
        const fixture = creditFixture(t, { apiKeyProviders });
        fixture.config = path.join(fixture.dir, 'config.yml');
        fs.writeFileSync(fixture.config, `defaultThinkingLevel: high\nmodelRoles:\n${roles}\nlater:\n  web: web/other\n`);
        fs.writeFileSync(path.join(fixture.dir, 'anthropic-fallback-api-key'), 'k');
        fixture.sessions = writeSessionLines(fixture, 'a.jsonl', lines);
        return fixture;
    };
    const wallets = async fixture => {
        const body = await fixture.service.snapshot({ refresh: true });
        return { error: body.balancesError, list: body.balances.map(item => [item.wallet, item.evidence, item.lastPaidUseAt]) };
    };
    const used = setup(allRoutes, [hiveUse, typesafeUse('2026-10-21T01:00:00Z'), exaSearch('2026-10-22T01:00:00Z'),
        anthropicMessage('2026-10-23T01:00:00Z', anthropicUsageOf('api-key', { input: 10, output: 10 }))]);
    assert.deepEqual(await wallets(used), { error: null, list: [
        ['hive', 'recent-paid-use', Date.parse('2026-10-20T01:00:00Z')],
        ['exa', 'recent-paid-use', Date.parse('2026-10-22T01:00:00Z')],
        ['typesafe', 'recent-paid-use', Date.parse('2026-10-21T01:00:00Z')],
        ['anthropic', 'recent-paid-use', Date.parse('2026-10-23T01:00:00Z')],
    ] });

    // 키 없이 공개 MCP로 검색한 Exa는 유료 사용이 아니다. 키 목록을 못 읽으면 숨기지 않고 확인 못 함으로 낸다.
    keys = new Set(['typesafe']);
    assert.deepEqual((await wallets(used)).list.map(row => row[0]), ['hive', 'typesafe', 'anthropic']);
    keys = 'fail';
    assert.deepEqual((await wallets(used)).list.find(row => row[0] === 'exa'), ['exa', 'unverified', Date.parse('2026-10-22T01:00:00Z')]);
    keys = new Set(['exa', 'typesafe']);

    // 경로에서 뺀 Exa는 기록이 있어도 보이지 않는다.
    fs.writeFileSync(used.config, 'modelRoles:\n  memory: hive/zai-org/glm-5.3-flash\n  web: web/brave\n  judge: typesafe/jev-1.14.0\n');
    assert.deepEqual((await wallets(used)).list.map(row => row[0]), ['hive', 'typesafe', 'anthropic']);

    // 설정은 core와 같은 YAML 해석기로 읽는다: 다른 들여쓰기·주석·흐름 매핑도 같은 경로다.
    fs.writeFileSync(used.config, '# top\nmodelRoles:\n    memory: hive/zai-org/glm-5.3-flash\n# note\n    web: \'web/exa\' # 검색\n\n    judge: typesafe/jev-1.14.0\n');
    assert.deepEqual((await wallets(used)).list.map(row => row[0]), ['hive', 'exa', 'typesafe', 'anthropic']);
    fs.writeFileSync(used.config, 'modelRoles: { "web": web/exa, judge: typesafe/jev-1.14.0 }\n');
    assert.deepEqual((await wallets(used)).list.map(row => row[0]), ['exa', 'typesafe', 'anthropic']);
    // YAML로 읽히지 않거나 modelRoles가 매핑이 아니거나 없는 설정은 지어내지 않고 읽지 못함이다.
    for (const text of [
        'broken: [unterminated\nmodelRoles:\n  web: web/exa\n',
        'modelRoles: web/exa\n',
        'defaultThinkingLevel: high\n',
    ]) {
        fs.writeFileSync(used.config, text);
        assert.deepEqual(await wallets(used), { error: 'routes_unreadable', list: [] }, text);
    }
    fs.rmSync(used.config);
    assert.deepEqual(await wallets(used), { error: 'routes_unreadable', list: [] }, 'a missing config is not read as "no routes"');

    // 구독(OAuth)·토큰 없는 실패만 남은 Anthropic, 기간 밖 TypeSafe는 보이지 않는다.
    const idle = setup(allRoutes, [hiveUse, typesafeUse('2026-09-01T01:00:00Z'),
        anthropicMessage('2026-10-23T01:00:00Z', anthropicUsageOf('oauth', { input: 10, output: 10 })),
        anthropicMessage('2026-10-24T01:00:00Z', anthropicUsageOf('api-key', {}))]);
    assert.deepEqual((await wallets(idle)).list.map(row => row[0]), ['hive']);
    const { config, sessions } = idle;

    // 기록 일부를 못 읽으면, 경로는 있는데 기록을 찾지 못한 지갑을 확인 못 함으로 낸다(0이나 사용 안 함으로 바꾸지 않는다).
    if (process.getuid?.() !== 0) {
        fs.mkdirSync(path.join(sessions, 'locked'));
        fs.chmodSync(path.join(sessions, 'locked'), 0o000);
        let partial;
        try {
            partial = await wallets(idle);
        } finally {
            fs.chmodSync(path.join(sessions, 'locked'), 0o755);
        }
        assert.deepEqual(partial.list.map(row => row.slice(0, 2)),
            [['hive', 'recent-paid-use'], ['exa', 'unverified'], ['typesafe', 'unverified'], ['anthropic', 'unverified']]);
    }

    // 설정을 읽지 못하면 어느 지갑도 지어내지 않고 오류로 알린다.
    fs.rmSync(config);
    fs.mkdirSync(config);
    assert.deepEqual(await wallets(idle), { error: 'routes_unreadable', list: [] });
});

test('the omp CLI is found without OMP_EXE: the package-owned binary on Linux/macOS, the default install or omp.exe on Windows', () => {
    const root = path.join(path.sep, 'pkg');
    const owned = path.join(root, 'node_modules', '.bin', 'omp');
    const has = (...files) => (file) => files.includes(file);
    assert.equal(resolveOmpExecutable({ platform: 'linux', env: {}, root, exists: has(owned) }), owned);
    assert.equal(resolveOmpExecutable({ platform: 'linux', env: {}, root, exists: has() }), 'omp');
    assert.equal(resolveOmpExecutable({ platform: 'darwin', env: { OMP_EXE: '/opt/omp' }, root, exists: has(owned) }), '/opt/omp');
    const fixed = path.join('C:\\FixtureLocalAppData', 'omp', 'omp.exe');
    assert.equal(resolveOmpExecutable({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\FixtureLocalAppData' }, root, exists: has(fixed) }), fixed);
    assert.equal(resolveOmpExecutable({ platform: 'win32', env: {}, root, exists: has(owned) }), 'omp.exe');
});

test('a same-window usage drop keeps counting the day slot instead of blanking it', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-slot-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = createSampleStore(path.join(dir, 'samples.json'));
    const DAY = 86_400_000;
    const WEEK = 7 * DAY;
    const resetsAt = Date.UTC(2026, 10, 13, 20);
    const slotStart = resetsAt - 5 * DAY; // 7일 창의 세 번째 구간
    const poll = (at, used, reset = resetsAt) => applyDaySlots({ reports: [{
        provider: 'anthropic', credentialId: 11, fetchedAt: at,
        limits: [{ id: 'anthropic:7d', amount: { usedFraction: used / 100 }, window: { durationMs: WEEK, resetsAt: reset } }],
    }] }, store, at).reports[0].limits[0].daySlot;

    const shown = slot => [slot.usedPct === null ? null : Math.round(slot.usedPct * 10) / 10, slot.quality];
    poll(slotStart - 30_000, 50);
    assert.deepEqual(shown(poll(slotStart + 3_600_000, 55)), [5, 'exact']);
    assert.equal(poll(slotStart + 3_700_000, -10), undefined, 'a negative reading must not create a reset offset');
    const dropped = poll(slotStart + 2 * 3_600_000, 54); // provider 반올림으로 1포인트 내려간 응답
    assert.deepEqual(shown(dropped), [5, 'exact'], 'a drop is not new consumption and does not erase what was used');
    assert.deepEqual(shown(poll(slotStart + 3 * 3_600_000, 57)), [8, 'exact'], 'usage after the drop adds to the slot total');

    const next = poll(resetsAt + 3_600_000, 2, resetsAt + WEEK); // 새 창의 첫 구간은 보정값 없이 0부터 센다
    assert.deepEqual(shown(next), [2, 'exact']);
});

test('without a slot-start sample the day slot reports a lower bound and the weekly pace instead of unknown', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-slot-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = createSampleStore(path.join(dir, 'samples.json'));
    const HOUR = 3_600_000;
    const DAY = 24 * HOUR;
    const resetsAt = Date.UTC(2026, 10, 13, 20);
    const slotStart = resetsAt - 5 * DAY; // 세 번째 구간: 오늘까지 누적 몫 3/7 ≈ 42.9%
    const poll = (at, used) => applyDaySlots({ reports: [{
        provider: 'anthropic', credentialId: 11, fetchedAt: at,
        limits: [{ id: 'anthropic:7d', amount: { usedFraction: used / 100 }, window: { durationMs: 7 * DAY, resetsAt } }],
    }] }, store, at).reports[0].limits[0].daySlot;
    const shown = slot => [Math.round(slot.usedPct * 10) / 10, slot.quality, slot.paceOver];

    const firstAt = slotStart + 4 * HOUR; // 구간 시작 무렵 서버가 꺼져 있었다
    const opened = poll(firstAt, 30);
    assert.deepEqual(shown(opened), [0, 'estimate', false]);
    assert.equal(opened.firstSeenAt, firstAt);
    assert.deepEqual(shown(poll(slotStart + 8 * HOUR, 40)), [10, 'estimate', false]);
    // 표본 보존(3시간)이 지나도 처음 본 값은 고정돼 최소량이 줄지 않는다
    assert.deepEqual(shown(poll(slotStart + 12 * HOUR, 45)), [15, 'estimate', true], 'A and B both cross once usage passes the shares');

    const next = poll(slotStart + DAY + HOUR, 50); // 다음 구간은 경계 전 표본(12시간 전)이 있어 시작값 기반 추정으로 돌아온다
    assert.equal(next.quality, 'approx');
    assert.equal(Math.round(next.usedPct), 5);
    assert.equal(next.paceOver, undefined);
});
