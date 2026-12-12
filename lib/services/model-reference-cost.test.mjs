import { Database } from 'bun:sqlite';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'bun:test';
import { withReferenceCosts } from './model-reference-cost.mjs';
import { shapeStats, modelCatalog } from './usage-service.mjs';

const day = new Date(2026, 11, 10).getTime();
const next = new Date(2026, 11, 11).getTime();
async function estimates(entries, cards = [], change = () => {}) {
    const dir = mkdtempSync(join(tmpdir(), 'model-price-'));
    const file = join(dir, 'stats.db');
    try {
        const db = new Database(file);
        db.run(`CREATE TABLE messages (provider,model,timestamp,agent_type,purpose,service_tier,
            input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_total,cost_unpriced)`);
        const insert = db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
        for (const [provider, model, input, output, read, write, tier, at = day, purpose = null, cost = 0] of entries) {
            insert.run(provider, model, at, 'main', purpose, tier, input, output, read, write, cost, 0);
        }
        const byModel = db.query(`SELECT provider, model, count(*) totalRequests, sum(input_tokens) totalInputTokens,
            sum(output_tokens) totalOutputTokens, sum(cache_read_tokens) totalCacheReadTokens, sum(cache_write_tokens) totalCacheWriteTokens,
            sum(cost_total) totalCost FROM messages GROUP BY provider,model`).all();
        const raw = {
            overall: { firstTimestamp: day, lastTimestamp: next, totalCost: byModel.reduce((s, m) => s + m.totalCost, 0) },
            byModel, byAgentType: [{ agentType: 'main', totalCost: 0 }],
            costSeries: db.query('SELECT provider, model, timestamp, sum(cost_total) cost FROM messages GROUP BY 1,2,3').all(),
        };
        db.close();
        change(raw);
        const catalog = cards === null ? null : modelCatalog(JSON.stringify({ models: cards }));
        return shapeStats(await withReferenceCosts(raw, catalog, file), catalog);
    } finally {
        rmSync(dir, { recursive: true });
    }
}

const astra = 'gpt-6.3-astra';
test('Astra reference estimates reconcile Codex Fast, helper calls and both API context bands', async () => {
    const data = await estimates([
        ['openai-codex', astra, 100000, 10000, 200000, 0, 'priority'],
        ['openai-codex', astra, 100000, 0, 0, 0, 'default', next, 'title'],
        ['openai', astra, 100000, 10000, 162000, 10000, 'default'],
        ['openai', astra, 100001, 10000, 162000, 10000, 'default', next],
    ]);
    const codex = data.models.find(m => m.provider === 'openai-codex');
    const api = data.models.find(m => m.provider === 'openai');
    assert.equal(codex.referenceCost, true);
    assert.equal(codex.costPerRequest.toFixed(2), '1.68');
    assert.equal(api.cost.toFixed(6), '3.894416');
    assert.equal(data.overall.cost.toFixed(6), '7.254416');
    assert.equal(data.agents[0].cost.toFixed(6), '6.454416');
    assert.equal(data.daily[0].cost.toFixed(6), '3.329616');
    assert.equal(data.overall.unpricedModels, 0);
});

test('catalog failure never converts a potentially free entry to a charge', async () => {
    const data = await estimates([['codex', astra, 1000000, 0, 0, 0, 'default']], null);
    assert.equal(data.overall.cost, 0);
    assert.equal(data.models[0].pricing, 'unpriced');
});

test('a newly priced Astra request keeps its recorded amount alongside earlier missing prices', async () => {
    const data = await estimates([
        ['openai-codex', astra, 1000000, 0, 0, 0, 'default'],
        ['openai-codex', astra, 1000000, 0, 0, 0, 'default', day, 'title', 1.5],
    ]);
    assert.equal(data.models[0].cost, 9.5);
    assert.equal(data.daily[0].cost, 9.5);
    assert.equal(data.agents[0].cost, 8);
    assert.equal(data.overall.cost, 9.5);
});

test('reference rows use exact provider IDs and never overwrite recorded, free, unknown or stale values', async () => {
    const data = await estimates([
        ['vercel-ai-gateway', 'typesafe-ai/jev', 1000000, 2000, 0, 0, null],
        ['cursor', 'cursor-grok-4.6-high-fast', 0, 1000000, 0, 0, null],
        ['b-ai', 'deepseek-v4.1-flash', 1000, 1, 0, 0, null],
        ['a6api', 'kimi-k3', 1000, 1, 0, 0, null],
        ['local', astra, 1000, 0, 0, 0, null],
        ['openai', astra, 1000, 0, 0, 0, null, day, null, 7],
        ['codex', astra, 1000, 0, 0, 0, null],
        ['openai-codex', astra, 1000, 0, 0, 0, null],
    ], [{ provider: 'codex', id: astra, pricingStatus: 'free' }], raw => {
        raw.byModel.find(m => m.provider === 'openai-codex').totalInputTokens++;
    });
    const row = provider => data.models.find(m => m.provider === provider);
    assert.equal(row('vercel-ai-gateway').cost, 0.042);
    assert.equal(row('cursor').cost, 12);
    assert.ok(row('a6api').cost > 0 && row('b-ai').cost > 0);
    assert.equal(row('openai').cost, 7);
    assert.equal(row('codex').pricing, 'free');
    assert.equal(row('local').pricing, 'unpriced');
    assert.equal(row('openai-codex').pricing, 'unpriced');
    assert.equal(data.overall.costComplete, false);
});
