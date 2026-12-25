// Real AgentSession and Codex serializer; no provider requests. Only the judge
// completion time and assistant replies are scripted. The ONNX parity suite
// independently exercises the real host, including unavailable and timeout cases.
import assert from 'node:assert/strict';
import * as childProcesses from 'node:child_process';
import { spyOn } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { decideAutoEffort, parseAutoEffortConfig } from '../agent/extensions/lib/auto-effort-policy';
import * as runtime from '../effort-judge/session';
import type { Input, Verdict } from '../effort-judge/index';
import { cache, names, release } from '../effort-judge/release';

const target = process.env.OMP_CORE_PATCH_TARGET;
assert.ok(target, 'Set OMP_CORE_PATCH_TARGET to the isolated patched SDK');
const src = join(resolve(target), 'src');
const piAi = join(resolve(target, '..'), 'pi-ai', 'src');
const { createAgentSession } = await import(join(src, 'sdk.ts'));
const { Settings } = await import(join(src, 'config/settings.ts'));
const { Agent } = await import(join(resolve(target, '..'), 'pi-agent-core', 'src/agent.ts'));
const { SessionManager } = await import(join(src, 'session/session-manager.ts'));
const { ChainJudge } = await import(join(src, 'judgment/index.ts'));
const { streamSimple } = await import(join(piAi, 'stream.ts'));
const { streamOpenAIResponses } = await import(join(piAi, 'providers/openai-responses.ts'));
const { getBundledModel } = await import(join(resolve(target, '..'), 'pi-catalog', 'src/models.ts'));
const { createAssistantMessageEventStream } = await import(join(piAi, 'utils/event-stream.ts'));
const { buildTransformedCodexRequestBody } = await import(join(piAi, 'providers/openai-codex-responses.ts'));
const model = getBundledModel('openai-codex', 'gpt-6.2-sol');
assert.equal(model.compat.supportsConfigurationUpdate, true);
const root = mkdtempSync(join(tmpdir(), 'cuelo-effort-wire-'));
const policyKey = Symbol.for('cuelo.autoThinkingPolicy');
const answerKey = Symbol.for('cuelo.answerRoute');
const policy = parseAutoEffortConfig('autoEffort:\n  localJudge: true\n  escalateMainTools: 1\n  escalateMainErrors: 1\n');
const request = 'Fix the failing parser test and check the exact result.';
const toolResult = 'parser result: no errors';
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
type Payload = { reasoning?: { effort?: string }; output_config?: { effort?: string }; messages?: Array<{ output_config?: { effort?: string } }>; input: Array<{ id?: string; type?: string; reasoning?: { effort?: string } }>; instructions?: string; tools?: unknown };
type Decision = { phase?: string; call?: string; branch?: string; raw?: string; applied?: string; skipped?: string; late?: boolean; changed?: boolean; waitMs?: number };

function judged(effort: Verdict['effort']): Verdict {
  return { effort, raw: effort, level: 0, probabilities: [0, 0, 0, 1] };
}
type DispatchBoundary = (messages: unknown, model: unknown, signal?: AbortSignal) => unknown;
const setBeforeReasoning = Agent.prototype.setBeforeReasoning;
let atGrace: ((wait: Promise<unknown>) => void) | undefined;
let observeDeadline = false;
const deadlineTimers: Array<{ delay: number; beforeArm: number; delivered?: number; sentinel?: number }> = [];
const realSetTimeout = globalThis.setTimeout;
const observeGrace = spyOn(Agent.prototype, 'setBeforeReasoning').mockImplementation(function (this: unknown, boundary: DispatchBoundary) {
  setBeforeReasoning.call(this, (messages: unknown, selected: unknown, signal?: AbortSignal) => {
    let wait: unknown;
    const capture = observeDeadline;
    const entered = capture ? performance.now() : 0;
    if (capture) {
      // Only instrument timers armed inside the real dispatch boundary.
      globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay: number, ...args: unknown[]) => {
        const started = performance.now();
        const timer: typeof deadlineTimers[number] = { delay, beforeArm: started - entered };
        deadlineTimers.push(timer);
        realSetTimeout(() => { timer.sentinel = performance.now() - started; }, delay).unref();
        return realSetTimeout(() => {
          timer.delivered = performance.now() - started;
          fn(...args);
        }, delay);
      }) as typeof globalThis.setTimeout;
    }
    try { wait = boundary(messages, selected, signal); }
    finally { if (capture) globalThis.setTimeout = realSetTimeout; }
    if (wait instanceof Promise) atGrace?.(wait);
    return wait;
  });
});
const controller: { mode: 'ready' | 'missing' | 'late'; calls: Input[]; pending?: (value: Verdict) => void } = { mode: 'ready', calls: [] };
const ask = spyOn(runtime, 'judge').mockImplementation(input => {
  controller.calls.push(input);
  if (controller.mode === 'missing') return Promise.resolve(null);
  return Promise.resolve(judged(controller.mode === 'late' || input.request.startsWith('Raise') ? 'high' : 'low'));
});
const askStep = spyOn(runtime, 'startStep').mockImplementation(build => {
  if (controller.mode === 'missing') return undefined;
  controller.calls.push(build());
  if (controller.mode === 'late' && controller.calls.some(input => 'step' in input && input.step > 1)) return Promise.resolve(null);
  return new Promise(resolve => { controller.pending = resolve; });
});

async function open(name: string, auto: boolean, mode: typeof controller.mode, opts: { saved?: string; model?: typeof model; text?: string } = {}) {
  controller.mode = mode;
  controller.calls.length = 0;
  controller.pending = undefined;
  observeDeadline = name === 'late' || name === 'late-stall';
  deadlineTimers.length = 0;
  let graceEntered = false;
  let invalidated = false;
  atGrace = wait => {
    graceEntered = true;
    if (name === 'late') return;
    const finish = controller.pending;
    controller.pending = undefined;
    const invalidateAnchor = () => {
      session.sessionManager.appendMessage({
        role: 'toolResult', toolCallId: 'newer_result', toolName: 'parser_probe',
        content: [{ type: 'text', text: 'Newer branch result' }], isError: false, timestamp: Date.now(),
      });
      invalidated = true;
    };
    // Register before the loop's continuation. This runs after the wait has
    // settled, but before the reasoning snapshot reaches the dispatch caller.
    if (name === 'settled-anchor') void wait.then(invalidateAnchor);
    if (name === 'settled-state') void wait.then(() => {
      session.agent.providerSessionState = undefined;
      invalidated = true;
    });
    if (name === 'late-stall') {
      // A blocked JS thread cannot deliver a timeout. Resolve the pending
      // verdict in the first microtask after the deadline instead.
      queueMicrotask(() => {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 450);
        finish?.(judged('xhigh'));
      });
      return;
    }
    queueMicrotask(() => {
      if (name === 'stale-anchor') invalidateAnchor();
      finish?.(judged('xhigh'));
    });
  };
  const agentDir = join(root, name, 'agent');
  mkdirSync(agentDir, { recursive: true });
  const selected = opts.model ?? model;
  const legacyFloor = name === 'main-low' || name === 'maker-local' || name === 'maker-unavailable' ? '  autoThinkingMinEffort: high\n' : '';
  writeFileSync(join(agentDir, 'config.yml'), `modelRoles:\n  default: ${selected.provider}/${selected.id}\nretry:\n  enabled: false\nproviders:\n  cacheWarming: off\n${legacyFloor}features:\n  unexpectedStopDetection: none\nmagicKeywords:\n  ultrathink: true\n  chillax: true\n`);
  const maker = name.startsWith('maker-');
  // SDK defaults share a workspace settings object; task metadata belongs only to the child overlay.
  const makerSettings = maker ? Settings.isolated({
    'providers.autoThinkingMinEffort': 'high', 'providers.cacheWarming': 'off', 'retry.enabled': false,
  }) : undefined;
  if (makerSettings) Reflect.set(makerSettings, Symbol.for('cuelo.makerEffort'), { start: 'high', max: 'xhigh' });
  let queued = false;
  let requests = 0;
  let toolFinishedAt: number | undefined;
  const toolToDispatchMs: number[] = [];
  let dispatchWithJudgePending = false;
  const { session } = await createAgentSession({
    cwd: root, agentDir, model: selected, thinkingLevel: auto ? 'auto' : 'low',
    ...(makerSettings ? { settings: makerSettings } : {}),
    sessionManager: opts.saved ? await SessionManager.open(opts.saved) : SessionManager.create(root, join(root, name, 'sessions')),
    disableExtensionDiscovery: true, enableMCP: false, enableLsp: false, skipPythonPreflight: true,
    skills: [], rules: [], contextFiles: [],
    getApiKey: async () => {
      // A normal asynchronous preparation slot. Let any queued background
      // work start, but never make the resolver dependent on its verdict.
      if (name === 'onnx' && requests === 1) await Bun.sleep(120);
      else if (name !== 'hot-onnx' && requests > 0) await new Promise<void>(resolve => setImmediate(resolve));
      if (requests === 1 && name === 'lost-state') {
        session.agent.providerSessionState = undefined;
        invalidated = true;
      }
      return 'fixture-key';
    },
    customTools: [{ name: 'parser_probe', label: 'Parser probe', description: 'Check the parser fixture',
      parameters: { type: 'object', properties: {} }, execute: async () => {
        toolFinishedAt = performance.now();
        if (!queued && (name === 'follow-up-down' || name === 'steer-down')) {
          queued = true;
          await session.prompt('Keep the parser fixture unchanged.', { streamingBehavior: name === 'steer-down' ? 'steer' : 'followUp' });
          await new Promise<void>(resolve => setImmediate(resolve));
        }
        return { content: [{ type: 'text', text: toolResult }], details: null };
      } }],
  });
  if (maker) assert.equal(session.thinkingLevel, 'high', 'profile effort is provisional before the first judgment');
  session.modelRegistry.getApiKey = async () => 'fixture-key';
  if (name === 'both-judges') session.modelRegistry.getAvailable = () => [selected];
  if (name === 'no-state') session.agent.providerSessionState = undefined;
  if (name === 'append-error') {
    const append = session.sessionManager.appendCustomEntry.bind(session.sessionManager);
    session.sessionManager.appendCustomEntry = (type: string, data: Decision) => {
      if (type === 'auto-thinking-decision' && data.phase === 'local-step') throw Error('fixture transcript append failure');
      return append(type, data);
    };
  }
  const payloads: Payload[] = [];
  let scriptPhase = 0;
  async function bodyFor(m: typeof model, context: unknown, options: Record<string, unknown>): Promise<{ body: Payload; requestControls?: unknown }> {
    if (m.api === 'openai-codex-responses') return { body: await buildTransformedCodexRequestBody(m, context, options) };
    const capture = Promise.withResolvers<Payload>();
    const serialize = m.api === 'anthropic-messages' ? streamSimple : streamOpenAIResponses;
    const s = await serialize(m, context, { ...options, apiKey: 'fixture-key',
      onPayload: (payload: Payload) => { capture.resolve(payload); throw Error('captured before transport'); } });
    const result = await s.result();
    if (!result.errorMessage?.includes('captured before transport')) {
      throw Error(`Provider ${m.api} did not reach its payload hook: ${result.errorMessage}`);
    }
    return { body: await capture.promise, requestControls: result.requestControls };
  }
  session.agent.streamFn = (m: typeof model, context: unknown, options: Record<string, unknown>) => {
    const stream = createAssistantMessageEventStream();
    requests++;
    scriptPhase++;
    if (toolFinishedAt !== undefined) {
      toolToDispatchMs.push(performance.now() - toolFinishedAt);
      toolFinishedAt = undefined;
    }
    if (scriptPhase === 2) dispatchWithJudgePending = controller.pending !== undefined;
    if (scriptPhase >= 2 && controller.pending) {
      const finishLate = controller.pending;
      controller.pending = undefined;
      finishLate(judged('xhigh')); // deliberately finishes after dispatch
    }
    const tools = !opts.saved && (name === 'mixed' ? scriptPhase === 2 :
      name === 'hot-onnx' ? scriptPhase <= 8 : scriptPhase === 1 || (name === 'late' && scriptPhase === 2));
    const rejected = name === 'rejected' && scriptPhase === 2;
    void bodyFor(m, context, options).then(({ body, requestControls }) => {
      payloads.push(body);
      const content = tools ? [{ type: 'text', text: 'Run the parser probe.' }, { type: 'toolCall', id: scriptPhase === 1 ? 'call_parser' : `call_parser_${scriptPhase}`, name: 'parser_probe', arguments: {} }]
        : [{ type: 'text', text: 'The parser probe passed.' }];
      const message = { role: 'assistant', content: rejected ? [] : content, api: m.api, provider: m.provider, model: m.id, stopReason: rejected ? 'error' : tools ? 'toolUse' : 'stop',
        ...(rejected ? { errorMessage: 'Invalid request: configuration_update is unsupported', errorStatus: 400 } : {}),
        requestControls, usage, timestamp: Date.now() };
      stream.push({ type: 'start', partial: message });
      stream.push(rejected ? { type: 'error', reason: 'error', error: message } : { type: 'done', reason: message.stopReason, message });
      stream.end(message);
    }, (error: unknown) => { stream.end(); throw error; });
    return stream;
  };
  try {
    await session.prompt(opts.text ?? request, maker ? { attribution: 'agent', solutionSpace: 'Use the existing parser fixtures.' } : undefined);
    await session.waitForRunEnd();
    if (maker) {
      await session.prompt('Parent runtime delivery that must not be classified.', { attribution: 'agent' });
      await session.waitForRunEnd();
    }
    if (name === 'weights-removed') {
      controller.mode = 'missing';
      await session.prompt('Check after the judge weights were removed.');
      await session.waitForRunEnd();
    }
    if (name === 'mixed' || name === 'anthropic' || name === 'proxy') {
      await session.prompt('Raise the reasoning effort while checking the parser.');
      await session.waitForRunEnd();
    }
    if (name === 'ready' || name === 'rejected' || name === 'mixed') {
      if (name !== 'rejected') {
        session.providerSessionState.clear();
        controller.mode = 'missing';
      }
      await session.prompt('Confirm the recorded parser result in one sentence.');
      await session.waitForRunEnd();
    }
    const decisions: Decision[] = session.sessionManager.getBranch().filter((item: { type: string; customType?: string }) => item.type === 'custom' && item.customType === 'auto-thinking-decision')
      .map((entry: { data: Decision }) => entry.data);
    const journal = session.providerSessionState ? Reflect.get(session.providerSessionState, Symbol.for('cuelo.localEffortJournal'))?.(selected) : undefined;
    await session.sessionManager.flush();
    const file = session.sessionManager.getSessionFile() as string;
    const branch = session.sessionManager.getBranch() as Array<{ id: string; type: string; message?: { role?: string } }>;
    let fork: string | undefined;
    if (name === 'ready') {
      fork = session.sessionManager.createBranchedSession(branch.at(-1)!.id);
      await session.sessionManager.flush();
    }
    return { payloads, dispatchWithJudgePending, decisions, file, fork, branch, toolToDispatchMs, journal,
      graceEntered, invalidated, timers: [...deadlineTimers], calls: [...controller.calls] };
  } finally { await session.dispose(); }
}

const wireEfforts = (bodies: Awaited<ReturnType<typeof open>>['payloads']) => bodies.map(body => [body.reasoning?.effort, ...body.input.filter(item => item.type === 'configuration_update').map(item => item.reasoning?.effort)]);
const anthropicEfforts = (bodies: Awaited<ReturnType<typeof open>>['payloads']) => bodies.map(body => [body.output_config?.effort,
  ...(body.messages ?? []).filter(message => message.output_config).map(message => message.output_config?.effort)]);
const promptBytes = (body: Awaited<ReturnType<typeof open>>['payloads'][number]) =>
  Buffer.from(JSON.stringify({ instructions: body.instructions,
    input: body.input.filter(item => item.type !== 'configuration_update').map(({ id: _nativeItemId, ...item }) => item), tools: body.tools }));

function traceJudgeStartup() {
  const fork = childProcesses.fork;
  const events: string[] = [];
  let diagnostic = '';
  let closed: Promise<void> | undefined;
  const spy = spyOn(childProcesses, 'fork').mockImplementation((...call:
    [file: string | URL, options?: childProcesses.ForkOptions] |
    [file: string | URL, args?: readonly string[], options?: childProcesses.ForkOptions]) => {
    if (call.length !== 3 || !String(call[0]).endsWith(join('effort-judge', 'host.ts')) || !call[2]) {
      return Reflect.apply(fork, undefined, call);
    }
    const [file, args, options] = call;
    events.push(`host=${String(file)} exec=${options.execPath}`);
    diagnostic = '';
    try {
      const child = fork(file, args, { ...options, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
      child.stderr?.setEncoding('utf8').on('data', (text: string) => { diagnostic += text.slice(0, 4096 - diagnostic.length); });
      child.once('message', message => { if (message === 'ready' || message === 'compact') child.stderr?.destroy(); });
      child.on('error', error => events.push(`spawn error: ${error.message}`));
      child.on('disconnect', () => events.push('IPC disconnected'));
      child.on('exit', (code, signal) => events.push(`exit=${code} signal=${signal}`));
      closed = new Promise(resolve => child.once('close', () => resolve()));
      return child;
    } catch (error) {
      events.push(`fork error: ${String(error)}`);
      throw error;
    }
  });
  return {
    restore: () => spy.mockRestore(),
    async failure() {
      if (closed) await Promise.race([closed, Bun.sleep(250)]);
      const dir = join(cache, release);
      const missing = names.filter(name => !existsSync(join(dir, name)));
      return ['actual v7 model did not warm', `HOME=${process.env.HOME} cache=${dir}`,
        `missing assets: ${missing.join(', ') || 'none'}`, ...(events.length ? events : ['host was not forked']),
        ...(diagnostic ? [diagnostic.trim()] : [])].join('\n');
    },
  };
}

const startup = process.env.MIXDOG_LIVE_MEASURE === '1' ? traceJudgeStartup() : undefined;
// Scripted sessions must not start a real child or leave it in retry backoff
// before the live probe restores the actual runtime methods.
const warmup = spyOn(runtime, 'warmup').mockResolvedValue(false);
const hasWeights = spyOn(runtime, 'hasWeights').mockReturnValue(true);
try {
  Reflect.set(globalThis, policyKey, (input: Parameters<typeof decideAutoEffort>[0]) => decideAutoEffort(input, policy));
  const regressions = [
    ['Main low ignores the legacy high floor', async () => {
      const run = await open('main-low', true, 'ready');
      assert.equal(wireEfforts(run.payloads)[0]?.[0], 'low');
      assert.ok(run.decisions.some(d => d.phase === 'local-turn' && d.raw === 'low' && d.applied === 'low'));
    }],
    ['Maker first task applies low; later injected parent delivery holds', async () => {
      const run = await open('maker-local', true, 'ready');
      assert.deepEqual(run.calls.filter(call => !('step' in call)).map(call => call.request), [request]);
      assert.equal(wireEfforts(run.payloads)[0]?.[0], 'low');
      assert.ok(run.decisions.some(d => d.phase === 'local-turn' && d.raw === 'low' && d.applied === 'low'));
      assert.ok(run.decisions.some(d => d.phase === 'local-turn' && d.skipped === 'agent' && d.raw === null));
    }],
    ['Local in-turn follow-up can lower a high judgment', async () => {
      const run = await open('follow-up-down', true, 'ready', { text: 'Raise the effort for the first request.' });
      assert.equal(wireEfforts(run.payloads)[0]?.[0], 'high');
      assert.ok(run.calls.some(call => call.request === 'Keep the parser fixture unchanged.'), 'queued follow-up is judged');
      assert.ok(run.decisions.some(d => d.phase === 'local-turn' && d.raw === 'low' && d.applied === 'low'), JSON.stringify(run.decisions));
    }],
    ['Local in-turn steer can lower a high judgment', async () => {
      const run = await open('steer-down', true, 'ready', { text: 'Raise the effort for the first request.' });
      assert.equal(wireEfforts(run.payloads)[0]?.[0], 'high');
      assert.ok(run.calls.some(call => call.request === 'Keep the parser fixture unchanged.'), 'queued steer is judged');
      assert.ok(run.decisions.some(d => d.phase === 'local-turn' && d.raw === 'low' && d.applied === 'low'), JSON.stringify(run.decisions));
    }],
    ['Unavailable Maker judge uses medium, not the high profile start', async () => {
      const run = await open('maker-unavailable', true, 'missing');
      assert.equal(wireEfforts(run.payloads)[0]?.[0], 'medium');
      assert.ok(run.decisions.some(d => d.phase === 'local-turn' && d.skipped === 'unavailable' && d.applied === 'medium'));
    }],
    ['Missing weights use medium instead of an earlier high judgment', async () => {
      hasWeights.mockReturnValue(false);
      try {
        const run = await open('weights-removed', true, 'ready', { text: 'Raise the effort for the first request.' });
        assert.equal(wireEfforts(run.payloads)[0]?.[0], 'high');
        assert.ok(run.decisions.some(d => d.phase === 'local-turn' && d.skipped === 'unavailable' && d.applied === 'medium'));
      } finally { hasWeights.mockReturnValue(true); }
    }],
  ] as const;
  const failed: unknown[] = [];
  for (const [name, run] of regressions) {
    try { await run(); console.log(`PASS ${name}`); }
    catch (error) { console.error(`FAIL ${name}: ${error}`); failed.push(error); }
  }
  assert.equal(failed.length, 0, 'local effort policy regressions');
  const baseline = await open('baseline', false, 'ready');
  assert.equal(baseline.calls.length, 0, 'manual effort never calls the local judge');
  const ready = await open('ready', true, 'ready');
  assert.deepEqual(wireEfforts(ready.payloads), [['low'], ['low', 'xhigh'], ['low', 'xhigh']]);
  assert.equal(ready.payloads[1]!.input.at(-1)?.type, 'configuration_update');
  assert.ok(ready.journal, 'the Responses step route exposes its wire journal');
  assert.equal(ready.calls.length, 3);
  assert.equal(ready.calls.filter(call => 'step' in call).length, 1, 'the cold provider replay did not infer the recorded step');
  const step = ready.calls[1]!;
  assert.ok('step' in step);
  assert.deepEqual(step.calls, [{ name: 'parser_probe', args: '{}', result: toolResult }]);
  assert.equal(step.request, request);
  assert.equal(step.plan, 'Run the parser probe.');
  assert.ok(ready.decisions.some(entry => entry.phase === 'local-step' && entry.branch && entry.call && entry.raw === 'xhigh' && entry.applied === 'xhigh'));
  for (const [index, body] of baseline.payloads.entries()) assert.deepEqual(promptBytes(ready.payloads[index]!), promptBytes(body), `prompt + tool schema bytes at request ${index}`);
  console.log('wire: initial=low; next=configuration_update xhigh; added prompt/tool bytes=0; cold provider replay retained xhigh without inference');

  const rejected = await open('rejected', true, 'ready');
  assert.deepEqual(wireEfforts(rejected.payloads), [['low'], ['low', 'xhigh'], ['low']]);
  assert.equal(rejected.calls.length, 2);
  assert.ok(rejected.decisions.some(entry => entry.phase === 'local-rejection' && entry.applied === 'low'));
  console.log('rejected route: rolled back to low; no further auto judge or configuration update');
  const reopenedRejected = await open('reopened-rejected', true, 'ready', { saved: rejected.file });
  assert.deepEqual(wireEfforts(reopenedRejected.payloads), [['low']]);
  assert.equal(reopenedRejected.calls.length, 0);
  const reopened = await open('reopened', true, 'missing', { saved: ready.file });
  assert.deepEqual(wireEfforts(reopened.payloads), [['low', 'xhigh']]);
  assert.equal(reopened.calls.filter(call => 'step' in call).length, 0);
  assert.ok(ready.fork);
  const fork = await open('fork', true, 'missing', { saved: ready.fork });
  assert.deepEqual(wireEfforts(fork.payloads), [['low', 'xhigh']]);
  const compacted = await SessionManager.open(ready.fork);
  const keepFrom = ready.branch.findLast(item => item.type === 'message' && item.message?.role === 'user')!;
  compacted.appendCompaction('The parser probe had no errors.', undefined, keepFrom.id, 10_000);
  await compacted.flush();
  const resumedCompaction = await open('compacted', true, 'missing', { saved: ready.fork });
  assert.deepEqual(wireEfforts(resumedCompaction.payloads), [['xhigh']], 'compaction drops old anchors, retains effective effort');
  assert.equal(resumedCompaction.calls.filter(call => 'step' in call).length, 0);
  const sibling = await SessionManager.open(ready.file);
  const siblingPath = sibling.createBranchedSession(ready.branch.find(item => item.type === 'message' && item.message?.role === 'user')!.id);
  await sibling.flush();
  const other = await open('sibling', true, 'missing', { saved: siblingPath });
  assert.deepEqual(wireEfforts(other.payloads), [['low']]);
  const mixed = await open('mixed', true, 'ready');
  assert.deepEqual(wireEfforts(mixed.payloads), [['low'], ['low', 'high'], ['low', 'high', 'xhigh'], ['low', 'high', 'xhigh']]);
  console.log('reopen/fork/compaction: effort retained; sibling excluded it; mixed user+tool transitions retained');

  const appendFailed = await open('append-error', true, 'ready');
  assert.deepEqual(wireEfforts(appendFailed.payloads), [['low'], ['low']]);
  const chillax = await open('chillax', true, 'ready', { text: request + ' chillax' });
  const ultrathink = await open('ultrathink', true, 'ready', { text: request + ' '.repeat(30) + 'more detail '.repeat(70) + ' ultrathink' });
  assert.deepEqual(wireEfforts(chillax.payloads), [['low'], ['low']]);
  assert.equal(chillax.calls.length, 0);
  assert.deepEqual(wireEfforts(ultrathink.payloads), [['max'], ['max']]);
  assert.equal(ultrathink.calls.length, 0);
  console.log('magic hold and failed step persistence: no step override');

  const questions: Array<{ questions: Record<string, unknown>; state: unknown }> = [];
  ChainJudge.prototype.withCandidate = async (run: (candidate: unknown, kind: string) => unknown) => run({
    judge: async (spec: typeof questions[number]) => { questions.push(spec); return { answers: { answer: { choice: 'work' }, level: { choice: 'medium' } } }; },
  }, 'native');
  Reflect.set(globalThis, answerKey, () => ({ model: 'openai-codex/gpt-6.3-astra', question: { type: 'choice', question: 'Answer or work?', criteria: { work: 'Work', answer: 'Answer' } } }));
  const both = await open('both-judges', true, 'ready');
  assert.deepEqual(wireEfforts(both.payloads), [['low'], ['low', 'xhigh']]);
  assert.deepEqual(questions.map(spec => Object.keys(spec.questions)), [['answer']]);
  assert.ok(!JSON.stringify(questions).includes(toolResult));
  Reflect.deleteProperty(globalThis, answerKey);
  const noState = await open('no-state', true, 'ready');
  assert.deepEqual(noState.calls.map(call => 'step' in call), [false], 'without provider state only the message verdict runs');
  assert.deepEqual(wireEfforts(noState.payloads), [['low'], ['low']], 'without provider state Jev never takes the effort question');

  const platform = await open('platform', true, 'ready', { model: getBundledModel('openai', 'gpt-6.2-sol') });
  assert.deepEqual(wireEfforts(platform.payloads), [['low'], ['low', 'xhigh']]);
  const anthropic = await open('anthropic', true, 'ready', { model: getBundledModel('anthropic', 'claude-opus-5-5') });
  assert.deepEqual(anthropic.calls.map(call => 'step' in call), [false, true, false]);
  assert.deepEqual(anthropicEfforts(anthropic.payloads), [['low'], ['low', 'xhigh'], ['low', 'xhigh', 'high']]);
  assert.ok(anthropic.decisions.some(entry => entry.phase === 'local-step' && entry.applied === 'xhigh'));
  const opusMaker = await open('maker-opus', true, 'ready', { model: getBundledModel('anthropic', 'claude-opus-5-5') });
  assert.deepEqual(opusMaker.calls.map(call => 'step' in call), [false], 'Opus Makers keep one verdict per task');
  assert.ok(anthropicEfforts(opusMaker.payloads).every(efforts => efforts.length === 1));
  const sonnet = await open('sonnet', true, 'ready', { model: getBundledModel('anthropic', 'claude-sonnet-5-5') });
  assert.deepEqual(sonnet.calls.map(call => 'step' in call), [false], 'other Claude models keep one verdict per message');
  const opusMissing = await open('opus-missing', true, 'missing', { model: getBundledModel('anthropic', 'claude-opus-5-5') });
  assert.deepEqual(anthropicEfforts(opusMissing.payloads), [['medium'], ['medium']]);
  const opusLate = await open('late', true, 'late', { model: getBundledModel('anthropic', 'claude-opus-5-5') });
  assert.deepEqual(anthropicEfforts(opusLate.payloads), [['high'], ['high'], ['high']], 'a late verdict keeps the effort in force');
  console.log('official Responses and Anthropic serializers exercised; Jev received only answer routing; no state skips local');

  // Routes outside the official step routes still take a per-message local verdict; Jev never gets the level question.
  const judged0 = questions.length;
  const proxy = await open('proxy', true, 'ready', { model: { ...getBundledModel('anthropic', 'claude-opus-5-5'), baseUrl: 'https://proxy.example.test/v1' } });
  assert.equal(proxy.journal, undefined, 'a message-only route exposes no Responses wire journal');
  assert.deepEqual(proxy.calls.map(call => 'step' in call), [false, false]);
  assert.equal(proxy.payloads[0]?.output_config?.effort, 'low');
  assert.ok(proxy.payloads.at(-1)?.messages?.some(message => message.output_config?.effort === 'high'));
  const noUpdate = await open('no-update', true, 'ready', { model: { ...model, compat: { ...model.compat, supportsConfigurationUpdate: false } } });
  assert.deepEqual(noUpdate.calls.map(call => 'step' in call), [false]);
  assert.equal(noUpdate.journal, undefined);
  assert.deepEqual(wireEfforts(noUpdate.payloads), [['low'], ['low']]);
  assert.ok(noUpdate.decisions.some(entry => entry.phase === 'local-turn' && entry.applied === 'low'));
  assert.ok(!questions.slice(judged0).some(spec => 'level' in spec.questions), 'Jev was asked a level question');
  console.log('proxy Anthropic and Responses without configuration_update: per-message local verdict, no tool-step judge, no Jev level');

  const missing = await open('missing', true, 'missing');
  assert.deepEqual(wireEfforts(missing.payloads), [['medium'], ['medium']]);
  assert.ok(missing.decisions.some(entry => entry.phase === 'local-turn' && entry.skipped === 'unavailable' && entry.applied === 'medium'));
  console.log('missing/cold: request effort remains medium');
  assert.ok(missing.decisions.some(entry => entry.phase === 'local-step' && entry.skipped === 'unavailable' && entry.waitMs === 0));

  for (const name of ['lost-state', 'stale-anchor', 'settled-anchor', 'settled-state']) {
    const result = await open(name, true, 'ready');
    assert.equal(result.invalidated, true, `${name}: fixture invalidation did execute`);
    assert.equal(result.graceEntered, name !== 'lost-state', `${name}: expected grace boundary`);
    assert.deepEqual(wireEfforts(result.payloads), [['low'], ['low']], `${name}: stale effort reached the provider`);
    assert.equal(result.calls.filter(call => 'step' in call).length, 1, `${name}: step had started`);
    assert.ok(!result.decisions.some(entry => entry.phase === 'local-step'), `${name}: superseded result did not enter transcript`);
  }
  console.log('dispatch revalidation: lost state and superseded branch anchor retained low; neither recorded a stale result');

  const late = await open('late', true, 'late');
  assert.equal(late.dispatchWithJudgePending, true, 'request was sent before an unfinished judge resolved');
  assert.deepEqual(wireEfforts(late.payloads), [['high'], ['high'], ['high']]);
  assert.equal(late.calls.filter(call => 'step' in call).length, 2);
  const timeout = late.decisions.find(entry => entry.phase === 'local-step' && entry.late);
  assert.equal(timeout?.applied, 'high');
  assert.equal(late.timers.length, 1, 'grace deadline must not re-arm');
  const timer = late.timers[0]!;
  assert.ok(Number.isSafeInteger(timer.delay) && timer.delay >= 0 && timer.delay <= 300,
    `grace may only arm its remaining 300 ms budget: ${timer.delay} ms`);
  if (timer.beforeArm < 1) assert.equal(timer.delay, 300, 'uninterrupted arm uses the full budget');
  assert.ok(timer.delivered !== undefined && timer.sentinel !== undefined, 'deadline and sibling sentinel both fired');
  assert.ok(timeout!.waitMs! >= 275, `grace fired too early: ${timeout?.waitMs} ms`);
  if (timer.sentinel! <= 325 && timer.delivered! <= 325) {
    assert.ok(timeout!.waitMs! <= 350, `grace exceeded a timely scheduler deadline: ${timeout?.waitMs} ms`);
  }
  const stall = await open('late-stall', true, 'late');
  assert.deepEqual(wireEfforts(stall.payloads), [['high'], ['high']]);
  assert.equal(stall.timers.length, 1);
  assert.equal(stall.timers[0]?.delivered, undefined, 'overdue verdict won the event-loop race but missed the absolute deadline');
  const overrun = stall.decisions.find(entry => entry.phase === 'local-step' && entry.late);
  assert.ok(overrun && overrun.waitMs! >= 425 && !overrun.raw, 'stall did not permit a verdict beyond the deadline');
  assert.ok(ready.decisions.some(entry => entry.phase === 'local-step' && entry.applied === 'xhigh' && entry.waitMs! > 0 && entry.waitMs! < 300));
  console.log(`grace: single ${timer.delay} ms timer; callback ${timer.delivered!.toFixed(2)} ms (sentinel ${timer.sentinel!.toFixed(2)} ms); ${overrun!.waitMs!.toFixed(2)} ms forced-stall verdict dropped; unstarted step waited 0 ms`);
  if (startup) {
    ask.mockRestore();
    askStep.mockRestore();
    warmup.mockRestore();
    atGrace = undefined;
    const onnx = await open('onnx', true, 'ready');
    if (!onnx.decisions.some(entry => entry.phase === 'local-turn' && entry.raw)) assert.fail(await startup.failure());
    assert.ok(onnx.decisions.some(entry => entry.phase === 'local-step' && entry.raw));
    const background = '작업 목록은 창 왼편에 있고 오른편에는 선택한 항목의 세부 정보가 보입니다. '.repeat(50);
    for (const [name, instruction] of [
      ['typo', '제목의 오타 한 글자만 고쳐 주세요.'],
      ['concurrency', '동시 쓰기 경쟁 조건을 재현하고 데이터 손실 없이 트랜잭션 구조를 재설계하고 검증해 주세요.'],
    ] as const) {
      const text = background + instruction;
      const run = await open(name, true, 'ready', { text });
      const turn = run.decisions.find(entry => entry.phase === 'local-turn');
      assert.ok(turn?.raw && turn.applied, `missing local v7 verdict for ${name}`);
      assert.equal(turn.applied === 'low', name === 'typo');
      assert.equal(wireEfforts(run.payloads)[0]![0], turn.applied);
      assert.ok(JSON.stringify(run.payloads[0]!.input).includes(text), 'classification must not trim provider input');
    }
    const hot = await open('hot-onnx', true, 'ready');
    const steps = hot.decisions.filter(entry => entry.phase === 'local-step');
    assert.equal(steps.length, 8, 'every hot tool batch must have a receipt');
    assert.ok(steps.some(entry => entry.raw && !entry.late), 'real v7 must return an in-window hot verdict');
    assert.ok(steps.every(entry => entry.waitMs !== undefined && (!entry.raw || entry.waitMs < 300)),
      'real v7 must never apply a verdict outside the dispatch grace');
    const waits = steps.map(entry => entry.waitMs!).sort((a, b) => a - b);
    const quantile = (p: number) => waits[Math.ceil(waits.length * p) - 1];
    console.log(JSON.stringify({
      realV7: wireEfforts(onnx.payloads),
      hot: steps.map(entry => ({ late: entry.late, skipped: entry.skipped, raw: entry.raw, applied: entry.applied, changed: entry.changed, waitMs: entry.waitMs })),
      totals: { changed: steps.filter(entry => entry.changed).length, late: steps.filter(entry => entry.late).length,
        unavailable: steps.filter(entry => entry.skipped === 'unavailable').length, p50: quantile(0.5), p95: quantile(0.95), max: waits.at(-1) },
      toolToDispatchMs: hot.toolToDispatchMs,
    }));
  }
} finally {
  hasWeights.mockRestore();
  ask.mockRestore();
  warmup.mockRestore();
  askStep.mockRestore();
  observeGrace.mockRestore();
  startup?.restore();
  Reflect.deleteProperty(globalThis, policyKey);
  Reflect.deleteProperty(globalThis, answerKey);
  rmSync(root, { recursive: true, force: true });
}
