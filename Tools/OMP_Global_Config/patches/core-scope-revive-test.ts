// Run against an isolated patched core, as with core-scope-worker-sdk-test.ts.
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const target = process.env.OMP_CORE_PATCH_TARGET;
assert.ok(target, 'Set OMP_CORE_PATCH_TARGET to a disposable core');
const source = join(resolve(target), 'src'), packages = dirname(resolve(target));
const workerFiles = resolve(import.meta.dir, '../../CUELO_Setup/linux');
if (process.platform !== 'linux' || !existsSync(join(workerFiles, 'scope-worker.py'))) process.exit(0);
const [phase, fixture] = process.argv.slice(2);
if (!phase) {
  const root = mkdtempSync('/var/tmp/cuelo-scope-revive-');
  try {
    for (const dir of ['home', 'profile/sandbox', 'workspace/own', 'workspace/peer', 'daemon', 'sessions/main']) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    for (const file of ['scope-worker.py', 'scope-worker.mjs', 'scope-runtime.mjs', 'scope-shell.mjs']) {
      copyFileSync(join(workerFiles, file), join(root, 'profile/sandbox', file));
    }
    for (const phase of ['spawn', 'restart']) {
      const run: ReturnType<typeof spawnSync> = spawnSync(process.execPath, [import.meta.path, phase, root], {
        env: { NODE_ENV: 'test', PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: join(root, 'home'),
          OMP_DAEMON_DIR: join(root, 'daemon'), PI_CODING_AGENT_DIR: join(root, 'profile'), OMP_CORE_PATCH_TARGET: target },
        timeout: 12000 * (Number(process.env.CUELO_TEST_DEADLINE_SCALE)||1), stdio: 'inherit',
      });
      if (run.error) throw run.error;
      assert.equal(run.status, 0, `${phase} process: ${run.signal ?? run.status}`);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
  process.exit(0);
}
const profile = join(fixture, 'profile'), cwd = join(fixture, 'workspace');
const parentFile = join(fixture, 'sessions/main.jsonl'), sessionFile = join(fixture, 'sessions/main/MakerA.jsonl');
const { setAgentDir } = await import(join(packages, 'pi-utils/src/dirs.ts'));
setAgentDir(profile);
const { Settings } = await import(join(source, 'config/settings.ts'));
const { createAgentSession } = await import(join(source, 'sdk.ts'));
const { SessionManager } = await import(join(source, 'session/session-manager.ts'));
const { AgentRegistry } = await import(join(source, 'registry/agent-registry.ts'));
const { AgentLifecycleManager } = await import(join(source, 'registry/agent-lifecycle.ts'));
const { createPersistedSubagentReviverFactory } = await import(join(source, 'task/persisted-revive.ts'));
const { runSubagentRunRequest } = await import(join(source, 'task/executor.ts'));
const { getBundledModel } = await import(join(packages, 'pi-catalog/src/models.ts'));
const { bindTaskGuardSession, createTaskGuardState, getTaskGuardUsage, reserveTaskCall, unbindTaskGuardSession } =
  await import('../agent/extensions/command-guard/task-guard');
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
  const chunks = [[{ role: 'assistant', content: 'Fixture complete.' }, null], [{}, 'stop']];
  const body = chunks.map(([delta, finish_reason]) => `data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model: 'offline', choices: [{ index: 0, delta, finish_reason }] })}\n\n`).join('');
  return new Response(body + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
} });
writeFileSync(join(profile, 'models.yml'), `providers:\n  scope-test:\n    baseUrl: http://127.0.0.1:${server.port}/v1\n    api: openai-completions\n    apiKey: fixture\n    models:\n      - id: offline\n        contextWindow: 64000\n        maxTokens: 4096\n`);
const settings = Settings.isolated({ 'scopeWorker.enabled': true, 'tools.approvalMode': 'yolo', 'launch.enabled': false,
  'eval.autoBackground.enabled': false, 'bash.autoBackground.enabled': false, 'task.workerThreads': 0 });
const rootManager = await SessionManager.open(parentFile, undefined, undefined, { initialCwd: cwd, suppressBreadcrumb: true });
const parentSessionId = rootManager.getSessionId();
const state = createTaskGuardState();
const { session: root, eventBus, subagentEventBus } = await createAgentSession({
  cwd, agentDir: profile, settings, model: getBundledModel('openai', 'gpt-4o-mini'), sessionManager: rootManager,
  agentId: 'Main', getApiKey: () => 'fixture', enableLsp: false, enableIrc: false, enableMCP: false,
  skipPythonPreflight: true, disableExtensionDiscovery: true, skills: [], rules: [], contextFiles: [],
});
const registry = AgentRegistry.global(), lifecycle = AgentLifecycleManager.global();
bindTaskGuardSession(parentSessionId, state);
const factory = createPersistedSubagentReviverFactory({ session: root, authStorage: root.modelRegistry.authStorage,
  modelRegistry: root.modelRegistry, settings, enableLsp: false, eventBus, subagentEventBus });
const runTools = async (session: typeof root, label: string, owned = 'own') => {
  const peer = owned === 'own' ? 'peer' : 'own';
  const run = (name: string, input: unknown) => session.getToolByName(name)!.execute(`${label}-${name}`, input);
  const bash = await run('bash', { command: `echo ${label} > ${owned}/${label} && cat ${owned}/${label} && ! touch ${peer}/${label}` });
  assert.match(JSON.stringify(bash.content), new RegExp(label));
  assert.equal(existsSync(join(cwd, owned, label)), true, JSON.stringify(bash.content));
  assert.equal(existsSync(join(cwd, peer, label)), false);
  const cell = await run('eval', { language: 'js', code: `await Bun.write('${owned}/${label}-eval', 'ok'); console.log('eval-ok')` });
  assert.match(JSON.stringify(cell.content), /eval-ok/);
  assert.equal(existsSync(join(cwd, owned, `${label}-eval`)), true);
  console.log(`${label}: bash and eval wrote ${owned}/; bash was denied ${peer}/`);
};
try {
  if (phase === 'spawn') {
    // Persist the exact parent header, so restart does not synthesize a new UUID.
    if (!existsSync(parentFile)) writeFileSync(parentFile, JSON.stringify(rootManager.getHeader()) + '\n');
    const call = 'maker-revive-fixture';
    assert.ok(reserveTaskCall(state, call, { name: 'MakerA', agent: 'maker', task: 'TASK_GUARD:\nWORK_CLASS: maintenance\nPURPOSE: primary\nBLOCKS_PRIMARY: yes\nPRIMARY_DELIVERABLE: scope fixture\nOWNED_PATHS: own/\n\nImplement fixture.' }).ok);
    const grant = Reflect.get(globalThis, Symbol.for('@cuelo/scope-worker/grant'))(parentSessionId, call, 0, 'MakerA', cwd, profile);
    const result = await runSubagentRunRequest({ options: { id: 'MakerA', index: 0, cwd, settings, scopeGrant: grant,
      agent: { name: 'maker', source: 'project', systemPrompt: 'Fixture.', tools: ['bash','eval'] },
      task: 'Finish this offline fixture.', modelOverride: 'scope-test/offline', modelRegistry: root.modelRegistry,
      enableLsp: false, enableMCP: false, enableIrc: false, keepAlive: true,
      sessionFile: parentFile, artifactsDir: dirname(sessionFile), parentAgentId: 'Main', parentSessionKey: root.instanceKey,
    } });
    assert.equal(result.exitCode, 0, result.stderr);
    await runTools(registry.get('MakerA').session, 'original');
    await lifecycle.park('MakerA');
    assert.equal(registry.get('MakerA').status, 'parked');
    const warm = await lifecycle.ensureLive('MakerA');
    await runTools(warm, 'warm');
    const before = getTaskGuardUsage(state);
    await Reflect.get(globalThis, Symbol.for('@cuelo/scope-worker/revise'))(parentSessionId, 'MakerA', 'peer/', warm.sessionManager.getSessionId());
    assert.deepEqual(getTaskGuardUsage(state), before);
    await lifecycle.park('MakerA');
    const ref = registry.get('MakerA');
    const revive = await factory(ref);
    assert.equal(typeof revive, 'function');
    const cold = await revive(ref);
    try { await runTools(cold, 'cold', 'peer'); } finally { await cold.dispose(); }
  } else {
    const ref = registry.register({ id: 'MakerA', displayName: 'MakerA', parentId: 'Main', kind: 'sub', status: 'parked', sessionFile });
    const revive = await factory(ref);
    assert.equal(typeof revive, 'function');
    const revived = await revive(ref);
    try {
      await runTools(revived, 'restart', 'peer');
      assert.equal(getTaskGuardUsage(state).total, 0, 'revival must not reserve a new spawn');
      const restore = Reflect.get(globalThis, Symbol.for('@cuelo/scope-worker/restore'));
      const identity = { parentSessionId, sessionId: revived.sessionManager.getSessionId(), file: sessionFile, id: 'MakerA', cwd };
      for (const foreign of [{ id: 'MakerB' }, { sessionId: 'unknown' }, { file: `${sessionFile}.copy` }, { cwd: dirname(cwd) }]) {
        assert.equal(restore(profile, { ...identity, ...foreign }), undefined);
      }
      // A sibling using the same workspace path must still meet the original admission fence.
      const runtime = await import(join(profile, 'sandbox/scope-runtime.mjs'));
      await runtime.resumeScope(identity.sessionId);
      const sibling = Reflect.get(globalThis, Symbol.for('@cuelo/scope-worker/grant'));
      assert.ok(reserveTaskCall(state, 'sibling', { name: 'MakerB', agent: 'maker', task: 'TASK_GUARD:\nOWNED_PATHS: peer/\n\nFixture sibling.' }).ok);
      const grant = sibling(parentSessionId, 'sibling', 0, 'MakerB', cwd, profile);
      await assert.rejects(runtime.bindScope('fixture-sibling', { ...grant, cwd, profile }), /overlaps active MakerA/);
    } finally { await revived.dispose(); }
    const foreignFile = join(dirname(sessionFile), 'Foreign.jsonl');
    copyFileSync(sessionFile, foreignFile); // Same durable UUID, but no authority to move the receipt.
    const foreign = await factory({ ...ref, id: 'Foreign', sessionFile: foreignFile });
    assert.equal(typeof foreign, 'function');
    await assert.rejects(() => foreign(ref), /no trusted grant/);
    const legacyFile = join(dirname(sessionFile), 'Legacy.jsonl');
    const [header, ...entries] = readFileSync(sessionFile, 'utf8').split('\n');
    writeFileSync(legacyFile, [JSON.stringify({ ...JSON.parse(header), id: crypto.randomUUID() }), ...entries].join('\n'));
    const legacy = await factory({ ...ref, id: 'Legacy', sessionFile: legacyFile });
    assert.equal(typeof legacy, 'function');
    await assert.rejects(() => legacy(ref), /no trusted grant/);
    console.log('Core revival rejected copied and unsealed legacy session identities');
  }
} finally {
  await lifecycle.dispose();
  unbindTaskGuardSession(parentSessionId, state);
  await root.dispose();
  server.stop(true);
}
process.exit(0);
