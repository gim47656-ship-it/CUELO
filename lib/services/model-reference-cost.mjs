import { Database } from 'bun:sqlite';
import { getStatsDbPath } from '@oh-my-pi/pi-utils';
import { calculateUsageCost, getBundledModel } from '@oh-my-pi/pi-catalog/models';

// Public-equivalent USD per million tokens, not subscription debits. 2026-12-12.
// https://developers.openai.com/api/docs/models/gpt-6.3-astra
// https://learn.chatgpt.com/docs/pricing (Codex: no separate cache write)
const codex = { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 0 };
const api = { ...codex, cacheWrite: 10, longContext: {
    inputThreshold: 272000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20,
} };
// https://cursor.com/docs/models/grok-4-6 and https://typesafe.ai/pricing
const grokFast = { input: 4, output: 12, cacheRead: 1, cacheWrite: 0 };
const rates = new Map([
    ['openai-codex/gpt-6.3-astra', codex], ['codex/gpt-6.3-astra', codex], ['openai/gpt-6.3-astra', api],
    ['cursor/cursor-grok-4.6-high-fast', grokFast], ['cursor/cursor-grok-4.6-xhigh-fast', grokFast],
    ['vercel-ai-gateway/typesafe-ai/jev', { input: 0.042, output: 0, cacheRead: 0, cacheWrite: 0 }],
]);

// Reseller invoices are unknown. Use only explicit matches to a first-party reference card.
const peers = new Map([
    ['b-ai/deepseek-v4.1-flash', ['deepseek', 'deepseek-flash']],
    ['b-ai/deepseek-v4-flash', ['deepseek', 'deepseek-v4-flash']],
    ['a6api/deepseek-v4-flash', ['deepseek', 'deepseek-v4-flash']],
    ['b-ai/gemini-4-hydrogen', ['google', 'gemini-4-hydrogen']],
    ['a6api/gemini-3.7-flash', ['google', 'gemini-3.7-flash']],
    ['a6api/glm-5.2', ['zai', 'glm-5.2']],
    ['a6api/kimi-k3', ['moonshot', 'kimi-k3']],
]);

function rateFor(key, meta) {
    if (meta?.pricingStatus === 'free') return null;
    if (rates.has(key)) return rates.get(key);
    if (meta?.pricingStatus === 'fixed' && meta.cost?.input > 0 && !meta.cost.timeBased) return meta.cost;
    const peer = peers.get(key);
    return peer ? getBundledModel(...peer)?.cost : null;
}

// The CLI totals omit service tiers and token counts by day. Reconcile the same
// snapshot before applying any estimate. Never edit the index or the caller's data.
export async function withReferenceCosts(raw, catalog, dbPath = getStatsDbPath()) {
    // A failed catalog lookup cannot distinguish missing prices from an explicit free card.
    if (!catalog) return raw;
    const missing = new Map();
    for (const model of raw.byModel ?? []) {
        if (model.unpricedRequests > 0) continue;
        const key = `${model.provider}/${model.model}`;
        if (model.totalCost > 0 && !rates.has(key) && !peers.has(key)) continue;
        const rate = rateFor(key, catalog.get(key));
        if (rate && model.totalInputTokens + model.totalOutputTokens + model.totalCacheReadTokens + model.totalCacheWriteTokens > 0) {
            missing.set(key, { model, rate, count: 0, input: 0, output: 0, read: 0, write: 0, cost: 0, recorded: 0,
                agents: new Map(), days: new Map() });
        }
    }
    if (!missing.size) return raw;
    const db = new Database(dbPath, { readonly: true });
    const byModel = new Map(), byAgent = new Map(), byDay = new Map();
    let total = 0;
    try {
        const query = db.query(`SELECT provider, model, timestamp, service_tier, agent_type, purpose, cost_total,
            input_tokens AS input, output_tokens AS output, cache_read_tokens AS cacheRead, cache_write_tokens AS cacheWrite
            FROM messages WHERE cost_unpriced = 0 AND timestamp BETWEEN ? AND ?`);
        let scanned = 0;
        for (const row of query.iterate(raw.overall.firstTimestamp, raw.overall.lastTimestamp)) {
            if (++scanned % 1024 === 0) await new Promise(resolve => setImmediate(resolve));
            const group = missing.get(`${row.provider}/${row.model}`);
            if (!group || row.timestamp <= 0) continue;
            const { rate, agents, days } = group;
            group.count++;
            group.input += row.input;
            group.output += row.output;
            group.read += row.cacheRead;
            group.write += row.cacheWrite;
            if (row.cost_total !== 0) {
                group.recorded += row.cost_total;
                continue;
            }
            const fast = (rate === codex || rate === api) && row.service_tier === 'priority';
            const amount = calculateUsageCost(rate, { ...row, cost: {} }, row.timestamp).total * (fast ? 2 : 1);
            group.cost += amount;
            // omp-stats groups epoch hours by local date, including in half-hour zones.
            const hour = Math.floor(row.timestamp / 3_600_000) * 3_600_000;
            const day = new Date(hour).setHours(0, 0, 0, 0);
            days.set(day, (days.get(day) ?? 0) + amount);
            // omp-stats sideChannelCategory excludes helper calls from byAgentType.
            if (row.purpose == null || row.purpose.split(':', 1)[0] === 'discarded-turn') {
                const agent = row.agent_type ?? 'main';
                agents.set(agent, (agents.get(agent) ?? 0) + amount);
            }
        }
        for (const [key, { model, count, cost, recorded, input, output, read, write, agents, days }] of missing) {
            if (count !== model.totalRequests || !Number.isFinite(cost) || cost <= 0 ||
                Math.abs(recorded - model.totalCost) > 1e-8 ||
                input !== model.totalInputTokens || output !== model.totalOutputTokens ||
                read !== model.totalCacheReadTokens || write !== model.totalCacheWriteTokens) continue;
            total += cost;
            byModel.set(key, cost);
            byDay.set(key, days);
            for (const [agent, amount] of agents) byAgent.set(agent, (byAgent.get(agent) ?? 0) + amount);
        }
    } finally {
        db.close();
    }
    if (!total) return raw;
    return {
        ...raw,
        overall: { ...raw.overall, totalCost: raw.overall.totalCost + total },
        byModel: raw.byModel.map(row => {
            const amount = byModel.get(`${row.provider}/${row.model}`);
            return amount === undefined ? row : { ...row, totalCost: row.totalCost + amount, referenceCost: true };
        }),
        byAgentType: (raw.byAgentType ?? []).map(row => ({ ...row, totalCost: row.totalCost + (byAgent.get(row.agentType) ?? 0) })),
        costSeries: (raw.costSeries ?? []).map(row => {
            const amount = byDay.get(`${row.provider}/${row.model}`)?.get(row.timestamp);
            return amount === undefined ? row : { ...row, cost: row.cost + amount };
        }),
    };
}
