// Sidecar: /btw-style ephemeral side chat for CUELO at http://127.0.0.1:30143/ask.
// MUST run under Bun (the omp SDK is TS sources importing bun: builtins); install.mjs
// starts it with bun. The logic is lib/services/sidechat-service.mjs, which the web server
// also calls in-process for /api/sidecars/sidechat/ask; this file wraps the same module in
// HTTP so the health contract and direct calls keep answering as before.
'use strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createSidechatService, sidechatJson, SIDECHAT_CORS_HEADERS } from '../../../lib/services/sidechat-service.mjs';

const PORT = Number(process.env.OMP_BTW_PORT) || 30143;
const APP_ORIGIN = 'http://127.0.0.1:' + (Number(process.env.PORT) || 30141);

// omp SDK out of CUELO's own node_modules, so both always share one SDK version.
// npm global prefix 를 바꿔 쓰는 PC 도 있으므로 기본 위치가 없으면 `npm root -g` 로 찾는다.
function resolveCueloDir() {
    const candidates = [];
    if (process.env.CUELO_DIR) candidates.push(process.env.CUELO_DIR);
    // 공식 fallback 설치본은 upstream 이름(omp-web)으로 들어간다.
    for (const name of ['cuelo', 'omp-web']) candidates.push(path.join(process.env.APPDATA || '', 'npm', 'node_modules', name));
    try {
        // 명령이 고정 문자열이라 주입 여지가 없다. execFileSync + shell:true 는
        // Node 가 deprecation 경고를 내므로 execSync 를 쓴다.
        const root = require('node:child_process')
            .execSync('npm root -g', { encoding: 'utf8', windowsHide: true })
            .trim();
        if (root) for (const name of ['cuelo', 'omp-web']) candidates.push(path.join(root, name));
    } catch { /* npm 이 없으면 기본 후보만 쓴다 */ }
    const hit = candidates.find(dir => dir && fs.existsSync(path.join(dir, 'node_modules', '@oh-my-pi', 'pi-coding-agent', 'src', 'index.ts')));
    return hit || candidates[candidates.length - 1];
}
const cueloDir = resolveCueloDir();
const sdkEntry = path.join(cueloDir, 'node_modules', '@oh-my-pi', 'pi-coding-agent', 'src', 'index.ts');
if (!fs.existsSync(sdkEntry)) {
    console.error('omp SDK not found: ' + sdkEntry + '\nSet CUELO_DIR to the CUELO folder (the one with node_modules/@oh-my-pi), for example by starting it with `node install.mjs start`.');
    process.exit(1);
}
const sdk = await import(pathToFileURL(sdkEntry).href);

// This process is outside the web server, so it can only ask the web API for the live model.
// The web server's own side chat reads the live session in-process instead.
async function readLiveModelOverHttp(sessionId) {
    const res = await fetch(APP_ORIGIN + '/api/agent/' + sessionId, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return undefined;
    return (await res.json())?.state?.model;
}

// The idle-session sweep is owned by the web server (instrumentation.ts) for its own service;
// this sidecar does not start background jobs.
const service = createSidechatService({ sdk, readLiveModel: readLiveModelOverHttp });

Bun.serve({
    port: PORT,
    hostname: '127.0.0.1',
    idleTimeout: 0, // ephemeral turns on big contexts can exceed the 10 s default
    async fetch(req) {
        const url = new URL(req.url);
        if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: SIDECHAT_CORS_HEADERS });
        if (url.pathname === '/health') return sidechatJson(200, { ok: true, cached: service.cacheSize() });
        if (url.pathname === '/ask' && req.method === 'POST') return service.handleAsk(await req.text(), req.signal);
        return sidechatJson(404, { error: 'not found' });
    },
});
console.log('btw sidecar on http://127.0.0.1:' + PORT + '/ask');
