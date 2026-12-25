// /btw-style ephemeral side chat for CUELO. The Next server's /api/sidecars/sidechat/ask route calls
// this module in-process with its omp SDK handle and live-model reader (lib/services/sidechat-runtime.ts).
// The UI lives in components/workspace/SideChatPanel.tsx.
//
// How it works: the panel POSTs { sessionPath, question, history? }. This service
// copies the session .jsonl to a temp file (SessionManager.open takes a single-writer
// lock, so the live file CUELO owns is never opened), builds an AgentSession over
// the copy, and calls session.runEphemeralTurn() — the same primitive the TUI's /btw
// uses: full session context, no tools, nothing persisted. Deltas stream back as
// NDJSON lines: {t:'d',v:delta} | {t:'done',v:full} | {t:'err',v:message}.
// Plain ESM without type syntax so Bun and Next webpack load the same file.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ALLOW_ORIGIN = 'http://127.0.0.1:' + (Number(process.env.PORT) || 30141);
const IDLE_DISPOSE_MS = 15 * 60_000;
const LIVE_MODEL_TIMEOUT_MS = 3000;
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), '.omp', 'agent');
const SESSIONS_ROOT = path.join(AGENT_DIR, 'sessions');
const TMP_DIR = path.join(os.tmpdir(), 'omp-btw');
// Session copies reach hundreds of MB; both header lookups only need the start. 64 KiB covers the
// first 16384 UTF-16 units sessionIdOf scans (at most 4 UTF-8 bytes per 2 units) and real header lines (~4 KB).
// headerCwd needs the whole first line, so it keeps doubling past 64 KiB until a newline or EOF.
const HEAD_BYTES = 64 * 1024;

function readHead(jsonlPath, wholeFirstLine = false) {
    const fd = fs.openSync(jsonlPath, 'r');
    try {
        let buf = Buffer.allocUnsafe(HEAD_BYTES);
        let length = 0;
        for (let n; (n = fs.readSync(fd, buf, length, buf.length - length, length)) > 0;) {
            length += n;
            if (length < buf.length) continue;
            if (!wholeFirstLine || buf.includes(10)) break;
            buf = Buffer.concat([buf], buf.length * 2);
        }
        return buf.toString('utf8', 0, length);
    } finally {
        fs.closeSync(fd);
    }
}

function headerCwd(jsonlPath) {
    try {
        const firstLine = readHead(jsonlPath, true).split('\n', 1)[0];
        const cwd = JSON.parse(firstLine).cwd;
        if (typeof cwd === 'string' && fs.existsSync(cwd)) return cwd;
    } catch { /* unreadable header: fall through to the default cwd */ }
    return undefined;
}

/** 세션 파일에서 sessionId 를 얻는다. 헤더 항목이 우선, 없으면 파일명에서 뽑는다. */
function sessionIdOf(jsonlPath, originalPath) {
    try {
        for (const line of readHead(jsonlPath).slice(0, 16384).split('\n')) {
            if (!line.trim()) continue;
            const entry = JSON.parse(line);
            if (entry.type === 'session' && typeof entry.id === 'string') return entry.id;
        }
    } catch { /* not a session header: fall back to the file name */ }
    const m = /_([0-9a-f]{8}-[0-9a-f-]+)\.jsonl$/i.exec(path.basename(originalPath));
    return m ? m[1] : undefined;
}

/**
 * 사본 위에 새로 만든 AgentSession 은 설정된 default 모델로 복원된다. 메인 세션이 자동
 * 폴백으로 다른 모델에서 돌고 있으면(주 모델 한도 소진 등) 사본은 소진된 모델을 그대로
 * 다시 호출하고, runEphemeralTurn 은 TurnRecovery 를 거치지 않으므로 429 가 그대로
 * 사용자에게 노출된다. 그래서 매 질문 전에 메인의 live state.model 로 맞춘다.
 * 조회는 호출자가 준 readLiveModel 이 한다(웹 서버는 프로세스 안의 live session 을 읽는다).
 * 조회가 실패하거나 LIVE_MODEL_TIMEOUT_MS 를 넘기거나 live session 이 없으면 사본이 처음 고른 모델로
 * 돌아간다. 그러지 않으면 한 번의 폴백이 공급자가 회복한 뒤에도 사본에 남는다. 적용 실패는 현재 모델을 유지한다.
 */
async function syncModelFromMain(entry, requestedPath, readLiveModel) {
    const { session, copyPath, ownModel } = entry;
    const sessionId = readLiveModel && sessionIdOf(copyPath, requestedPath);
    let live;
    if (sessionId) {
        let timer;
        try {
            live = await Promise.race([
                readLiveModel(sessionId),
                new Promise(resolve => { timer = setTimeout(resolve, LIVE_MODEL_TIMEOUT_MS, undefined); }),
            ]);
        } catch { /* unreadable live session: use the copy's own model */ } finally { clearTimeout(timer); }
    }
    if (!live || typeof live.provider !== 'string' || typeof live.id !== 'string') live = ownModel;
    if (!live) return;
    const current = session.model;
    if (current && current.provider === live.provider && current.id === live.id) return;
    const target = session.modelRegistry.find(live.provider, live.id);
    if (!target) return;
    try {
        await session.setModel(target);
    } catch (err) { console.warn("[sidechat] setModel failed; keeping the current model:", err?.message ?? err); }
}

// --- 모델 폴백 --------------------------------------------------------------
// runEphemeralTurn 은 TurnRecovery 를 거치지 않으므로 retry.fallbackChains 가 적용되지
// 않는다(TUI /btw 와 같은 한계). 그래서 주 모델 한도가 소진되면 메인 세션은 폴백으로
// 멀쩡히 돌아가는데 사이드채팅만 429 를 그대로 뱉었다. 같은 설정을 직접 읽어 체인을 밟는다.

const CONFIG_PATH = path.join(AGENT_DIR, 'config.yml');
const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

// config.yml 은 omp 재시작 없이 바뀔 수 있으므로 mtime 이 달라질 때만 다시 읽는다.
let chainCache = { mtimeMs: -1, chains: {} };
function fallbackChains() {
    let st;
    try { st = fs.statSync(CONFIG_PATH); } catch { return {}; }
    if (st.mtimeMs !== chainCache.mtimeMs) {
        const chains = {};
        try {
            const raw = Bun.YAML.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))?.retry?.fallbackChains;
            for (const key of Object.keys(raw || {})) {
                if (Array.isArray(raw[key])) chains[key] = raw[key].filter(s => typeof s === 'string');
            }
        } catch { /* missing or malformed chain file: no fallback chains */ }
        chainCache = { mtimeMs: st.mtimeMs, chains };
    }
    return chainCache.chains;
}

/** omp 와 같은 우선순위: 정확한 모델 키 > provider/* > default. 역할 키는 여기 해당 없음. */
function chainFor(model) {
    if (!model) return [];
    const chains = fallbackChains();
    return chains[model.provider + '/' + model.id] ?? chains[model.provider + '/*'] ?? chains.default ?? [];
}

/**
 * "provider/id" 또는 "provider/id:thinking" 을 나눈다. provider 는 첫 구간이고 나머지가
 * id 다(hive/vendor/model 처럼 id 에 슬래시가 있을 수 있다). thinking 접미사는 레지스트리
 * 조회에 방해되므로 떼어내기만 하고 적용하지는 않는다 — 여기서 필요한 건 모델 교체다.
 */
function parseSelector(selector) {
    let base = selector;
    const colon = selector.lastIndexOf(':');
    // 모델 id 자체에 콜론이 있을 수 있어 알려진 thinking 값일 때만 접미사로 본다.
    if (colon > 0 && THINKING_LEVELS.has(selector.slice(colon + 1))) base = selector.slice(0, colon);
    const slash = base.indexOf('/');
    if (slash < 1 || slash === base.length - 1) return null;
    return { provider: base.slice(0, slash), id: base.slice(slash + 1) };
}

// 모델 교체로 풀릴 만한 실패를 넓게 잡는다. 사이드채팅에서 다른 모델로 한 번 더 시도하는
// 비용은 낮고, 놓치면 사용자에게 429 가 그대로 보인다.
const SWITCH_WORTHY =
    /\b(?:429|402)\b|rate.?limit|usage.?limit|quota|insufficient_quota|resource_exhausted|overloaded|over capacity|too many requests|service unavailable|bad gateway|gateway timeout|internal server error/i;
function isSwitchWorthy(err) {
    const status = err?.status ?? err?.statusCode;
    if (typeof status === 'number' && (status === 429 || status === 402 || status >= 500)) return true;
    return SWITCH_WORTHY.test(String(err?.message || err));
}

/**
 * 현재 모델로 먼저 시도하고, 모델 교체로 풀릴 실패면 체인을 순서대로 밟는다.
 * 이미 화면에 글자가 나간 뒤에는 교체하지 않는다 — 다른 모델로 다시 스트리밍하면 앞서 보낸
 * 내용과 뒤섞인다. TurnRecovery 의 replay-safety 와 같은 판단이다.
 */
async function runTurnWithFallback(session, args, onSwitch) {
    const chain = chainFor(session.model);
    const tried = new Set(session.model ? [session.model.provider + '/' + session.model.id] : []);
    let streamed = false;
    const turnArgs = { ...args, onTextDelta: d => { streamed = true; args.onTextDelta?.(d); } };
    let next = 0;
    for (;;) {
        try {
            return await session.runEphemeralTurn(turnArgs);
        } catch (err) {
            if (args.signal?.aborted || streamed || !isSwitchWorthy(err)) throw err;
            let switched;
            while (next < chain.length && !switched) {
                const parsed = parseSelector(chain[next++]);
                if (!parsed) continue;
                const key = parsed.provider + '/' + parsed.id;
                if (tried.has(key)) continue;
                tried.add(key);
                const model = session.modelRegistry.find(parsed.provider, parsed.id);
                if (!model) continue;
                try {
                    await session.setModel(model);
                    switched = model;
                } catch (err) { console.warn("[sidechat] fallback setModel failed:", err?.message ?? err); }
            }
            if (!switched) throw err;
            onSwitch?.(switched);
        }
    }
}


/**
 * 사이드챗은 도구가 없고 메인 세션 파일의 사본만 본다. 안내가 없으면 메인인 것처럼 진행 상태를
 * 단정하거나 메인 대신 작업을 약속한다. 그래서 매 질문 앞에 사본 시점과 자기 위치를 알린다.
 */
function buildPromptText(question, history, snapshotAt) {
    const lines = [
        '[사이드챗 안내] 너는 메인 세션의 사본(마지막 기록 ' + snapshotAt.toLocaleString('ko-KR', { hour12: false }) + ')을 읽는 사이드챗이다. '
            + '도구가 없고, 이 시각 이후 메인이 한 일이나 지금 진행 중인 턴은 모른다. '
            + '진행·완료 상태를 말할 때는 "사본 기준"이라고 밝히고 이후 바뀌었을 수 있다고 알린다. '
            + '메인 대신 작업을 약속하거나 한 것처럼 말하지 않는다. 메인이 해야 할 일이면 사용자에게 이 답의 "메인에 보내기"를 권한다.',
        '',
    ];
    if (Array.isArray(history) && history.length > 0) {
        lines.push('(참고: 이 사이드채팅의 이전 문답. 메인 대화 기록에는 없는 내용이다.)');
        for (const turn of history.slice(-6)) {
            if (turn && typeof turn.q === 'string' && typeof turn.a === 'string') {
                lines.push('Q: ' + turn.q, 'A: ' + turn.a, '');
            }
        }
    }
    lines.push(question);
    return lines.join('\n');
}

const CORS = {
    'Access-Control-Allow-Origin': ALLOW_ORIGIN,
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Cache-Control': 'no-store',
};

/**
 * @param {number} status
 * @param {unknown} body
 * @returns {Response}
 */
function json(status, body) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' },
    });
}

/**
 * One side chat service: its own session cache over temp copies, one SDK handle, one live-model reader.
 * The idle sweep is a method; the caller that owns background jobs runs it on a timer.
 * `sessionsRoot` is the only folder whose session files the service opens (tests point it elsewhere).
 * @param {{
 *   sdk: { createAgentSession: Function, SessionManager: { open: Function }, AgentRegistry: new () => unknown },
 *   readLiveModel?: (sessionId: string) => Promise<{ provider: string, id: string } | undefined>,
 *   sessionsRoot?: string,
 *   restoreText?: (text: string) => string,
 * }} deps `restoreText` puts company mode's hidden values back into a finished answer.
 */
export function createSidechatService({ sdk, readLiveModel, sessionsRoot = SESSIONS_ROOT, restoreText = text => text }) {
    const { createAgentSession, SessionManager, AgentRegistry } = sdk;
    // Only the current generation is cached. A retired one stays alive until its last turn finishes.
    const cache = new Map();
    const loading = new Map();

    function removeCopy(copyPath) {
        try { fs.rmSync(copyPath, { force: true }); }
        catch (error) { console.warn('[sidechat] copy cleanup failed:', error); }
    }

    async function disposeEntry(entry) {
        // createAgentSession built this AuthStorage because the side chat passes none. Session dispose
        // leaves it open (the SDK closes a store it built only when startup fails), so each rebuilt copy
        // kept one more agent.db handle. The store is private to this copy, so closing it touches no
        // other session. Do not keep this close if the side chat ever passes a shared registry.
        const authStorage = entry.session.modelRegistry?.authStorage;
        try { await entry.session.dispose(); } catch { /* disposal is best effort; the cache entry is already gone */ }
        try { authStorage?.close(); } catch { /* already closed */ }
        removeCopy(entry.copyPath);
    }

    function retire(entry) {
        cache.delete(entry.sessionPath);
        entry.retired = true;
        if (!entry.active) void disposeEntry(entry);
    }

    // A refresh may race a rename or symlink swap. Verify the opened source and copy only
    // through that descriptor; COPYFILE_EXCL alone protects the destination, not the source.
    function copySnapshot(sessionPath, st, copyPath) {
        const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
        const fd = fs.openSync(sessionPath, flags);
        try {
            const opened = fs.fstatSync(fd);
            const descriptor = `/proc/self/fd/${fd}`;
            const hasProc = process.platform === 'linux' && fs.existsSync('/proc/self/fd');
            const actual = hasProc ? fs.readlinkSync(descriptor) : fs.realpathSync(sessionPath);
            if (actual !== sessionPath || !opened.isFile() || opened.ino !== st.ino || opened.dev !== st.dev) {
                throw Error('session file changed during snapshot');
            }
            if (hasProc) fs.copyFileSync(descriptor, copyPath, fs.constants.COPYFILE_EXCL);
            else fs.writeFileSync(copyPath, fs.readFileSync(fd), { flag: 'wx', mode: 0o600 });
        } finally {
            fs.closeSync(fd);
        }
    }

    async function loadEntry(sessionPath, st) {
        fs.mkdirSync(TMP_DIR, { recursive: true });
        const copyPath = path.join(TMP_DIR, `${randomUUID()}-${process.pid}.jsonl`);
        let copied = false;
        let sessionManager;
        try {
            copySnapshot(sessionPath, st, copyPath);
            copied = true;
            sessionManager = await SessionManager.open(copyPath, undefined, undefined, { suppressBreadcrumb: true });
            const { session } = await createAgentSession({
                cwd: headerCwd(copyPath),
                sessionManager,
                enableMCP: false,
                enableLsp: false,
                enableIrc: false,
                disableExtensionDiscovery: true,
                // Private registry: several cached sessions may coexist in this process.
                agentRegistry: new AgentRegistry(),
                // The copy keeps the main session's id. Never replace its saved account pin.
                persistCredentialPins: false,
                // A helper must not take over the main sessions' process state: otherwise this copy's
                // project settings and disabled LSP replace theirs while it is cached, and disposing
                // it drops their in-flight tiny-model requests.
                bindProcessState: false,
            });
            return { sessionPath, copyPath, session, ownModel: session.model, switched: false, st, lastUsed: Date.now(), active: 0, retired: false, tail: Promise.resolve() };
        } catch (error) {
            try { await sessionManager?.close?.(); }
            catch (closeError) { console.warn('[sidechat] manager cleanup failed:', closeError); }
            // An exclusive copy that hit EEXIST never owned the destination.
            if (copied || error?.code !== 'EEXIST') removeCopy(copyPath);
            throw error;
        }
    }

    async function acquireSession(requested) {
        if (typeof requested !== 'string' || !requested.endsWith('.jsonl')) return null;
        for (;;) {
            let sessionPath, st;
            try {
                const root = fs.realpathSync(sessionsRoot);
                sessionPath = fs.realpathSync(requested);
                const relative = path.relative(root, sessionPath);
                if (!relative || relative === '..' || relative.startsWith('..' + path.sep) ||
                    path.isAbsolute(relative) || !sessionPath.endsWith('.jsonl')) return null;
                st = fs.statSync(sessionPath);
                if (!st.isFile()) return null;
            } catch { return null; }

            const pending = loading.get(sessionPath);
            if (pending) {
                await pending;
                // The main session may have changed while the SDK opened the previous snapshot.
                continue;
            }
            let entry = cache.get(sessionPath);
            if (!entry || entry.st.ino !== st.ino || entry.st.dev !== st.dev ||
                entry.st.mtimeMs !== st.mtimeMs || entry.st.size !== st.size) {
                if (entry) retire(entry);
                const load = loadEntry(sessionPath, st);
                loading.set(sessionPath, load);
                try {
                    entry = await load;
                    cache.set(sessionPath, entry);
                } finally {
                    loading.delete(sessionPath);
                }
            }
            entry.active++;
            entry.lastUsed = Date.now();
            return entry;
        }
    }

    /** Dispose sessions idle for IDLE_DISPOSE_MS. */
    function sweepIdle(now = Date.now()) {
        for (const entry of cache.values()) {
            if (now - entry.lastUsed > IDLE_DISPOSE_MS) retire(entry);
        }
    }

    /**
     * Answer one ask. `bodyText` is the raw JSON request body; `signal` aborts the turn when the
     * client goes away. Returns NDJSON on success, a JSON error otherwise.
     * @param {string} bodyText
     * @param {AbortSignal} signal
     * @returns {Promise<Response>}
     */
    async function handleAsk(bodyText, signal) {
        let body;
        try { body = JSON.parse(bodyText); } catch { return json(400, { error: 'invalid JSON body' }); }
        const question = typeof body.question === 'string' ? body.question.trim() : '';
        if (!question) return json(400, { error: 'question required' });
        let entry;
        try { entry = await acquireSession(body.sessionPath); } catch (e) {
            return json(500, { error: 'session load failed: ' + String(e?.message || e) });
        }
        if (!entry) {
            return json(400, { error: 'sessionPath must be an existing .jsonl under ' + sessionsRoot });
        }

        // Model sync and fallback mutate the shared session. Queue only turns on this generation;
        // a refreshed copy can answer independently of a stream still reading the old one.
        const previous = entry.tail;
        const finished = Promise.withResolvers();
        entry.tail = finished.promise;
        const enc = new TextEncoder();
        const stream = new ReadableStream({
            async start(controller) {
                const send = obj => { try { controller.enqueue(enc.encode(JSON.stringify(obj) + '\n')); } catch { /* client disconnected; the stream is closed */ } };
                try {
                    await previous;
                    signal.throwIfAborted();
                    const previousModel = entry.session.model;
                    await syncModelFromMain(entry, body.sessionPath, readLiveModel);
                    const model = entry.session.model;
                    // The panel still shows the fallback it was told about; name the model that answers now.
                    if (entry.switched && model && model !== previousModel) {
                        entry.switched = false;
                        send({ t: 'm', v: model.provider + '/' + model.id });
                    }
                    const promptText = buildPromptText(question, body.history, entry.st.mtime);
                    const { replyText } = await runTurnWithFallback(
                        entry.session,
                        {
                            promptText,
                            // 웹 사이드챗은 긴 답을 읽는 자리다. 기본 4 KiB 제한은 이미 스트리밍한 답을
                            // done에서 잘라 바꿔 버리므로 푼다. 반복 줄 정리는 TUI /btw와 같이 둔다(이슈 #16).
                            replyMaxBytes: Infinity,
                            onTextDelta: d => send({ t: 'd', v: d }),
                            signal,
                        },
                        model => {
                            entry.switched = true;
                            send({ t: 'm', v: model.provider + '/' + model.id });
                        },
                    );
                    send({ t: 'done', v: restoreText(replyText) });
                } catch (e) {
                    if (!signal.aborted) send({ t: 'err', v: String(e?.message || e) });
                } finally {
                    finished.resolve();
                    entry.active--;
                    entry.lastUsed = Date.now();
                    if (entry.retired && !entry.active) await disposeEntry(entry);
                    try { controller.close(); } catch { /* already closed by the client */ }
                }
            },
        });
        return new Response(stream, {
            headers: { ...CORS, 'Content-Type': 'application/x-ndjson; charset=utf-8' },
        });
    }

    return { handleAsk, sweepIdle, cacheSize: () => cache.size };
}
