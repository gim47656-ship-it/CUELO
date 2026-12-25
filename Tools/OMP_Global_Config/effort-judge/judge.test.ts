import { expect, spyOn, test } from 'bun:test';
import * as childProcesses from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, readdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareSuperModeSubmission } from '../../../components/chat-input/super-mode';
import { stepInput, visibleText } from './session';
import { createJudge } from './index';
import { judgeText } from './input';
import { decide } from './ladder';
import { install } from './install';
import { names, release, verified } from './release';

const full = { floor: 'low', cap: 'xhigh' } as const;
const request = 'Fix the failing parser test';
const step = { request, step: 1, plan: '', calls: [{ name: 'read', args: '{"path": "parser.py"}', result: 'def parse(text):' }] };

test('only the strongest class reaches max on an eligible session', () => {
  const bounds = { floor: 'low', cap: 'max' } as const;
  expect(decide([0,0,0,1], bounds)?.effort).toBe('max');
  expect(decide([0,0,1,0], bounds)?.effort).toBe('high');
  expect(decide([0,0,0,1], full)?.effort).toBe('xhigh');
  expect(decide([0,0,0,1], { ...bounds, supported: ['medium','high'] })?.effort).toBe('high');
});

test('Mixdog expected cost, ties, sparse levels, floor and cap', () => {
  expect(decide([0.55,0,0.45,0], full)?.raw).toBe('medium'); // not argmax
  expect(decide([0.5,0.5,0,0], full)?.level).toBe(1);
  expect(decide([0.02,0.1,0.8,0.08], { ...full, supported: ['low', 'medium'] })?.effort).toBe('medium');
  expect(decide([0,1,0,0], { ...full, supported: ['low','high'] })?.effort).toBe('low');
  expect(decide([1,0,0,0], { floor: 'high', cap: 'high' })?.effort).toBe('high');
  expect(decide([0,0,0,1], { floor: 'medium', cap: 'high' })?.effort).toBe('high');
  expect(decide([1,0,0,0], { floor: 'high', cap: 'medium' })).toBeNull();
  expect(decide([1,0,NaN,0], full)).toBeNull();
});

test('turns preserve markup and clip UTF-16; steps use code points and at most three calls', () => {
  expect(judgeText({request: 'a'.repeat(1499)+'🧪', prev: '🧪'+'b'.repeat(999)})).toBe(`request: ${'a'.repeat(1499)}�\nprevious reply: �${'b'.repeat(999)}`);
  const call = { name:'t', args:' \u001b[31m123456789ABCD\u001b[0m', result:'<a hi>gone</a> ```source``` \n\n  end' };
  expect(judgeText({step:3, request:'🧪'.repeat(301), plan:'  go  ', calls:Array(4).fill(call)})).toBe(`step 3\nrequest: ${'🧪'.repeat(300)}\nplan: go` + '\ncall: t 1234567\nresult: [code] \nend'.repeat(3));
});

test('the local judge sees the same task before and after tools regardless of super mode', () => {
  const task = '확인할 대상은 ' + '가'.repeat(120) + ' 두 번째 파일입니다. ' + '나'.repeat(1600);
  const prev = prepareSuperModeSubmission('previous', true).message;
  for (const mode of [undefined, 'openai-codex', 'openai'] as const) {
    const { message } = prepareSuperModeSubmission(task, true, mode);
    expect(judgeText({ request: message, prev })).toBe(judgeText({ request: task, prev }));
    const content = [{ type: 'image' }, { type: 'text', text: message }];
    expect(visibleText(content, 600)).toBe(task.slice(0, 600));
    expect(visibleText(message, 600, true)).toBe(message.slice(-600));
    const calls = [{ type: 'toolCall' as const, name: 'read', id: '1', arguments: {} }];
    const results = [{ toolCallId: '1', toolName: 'read', content: prev }];
    const input = stepInput(visibleText(message, 600), 1, calls, results);
    expect(judgeText(input)).toBe(judgeText({ request: task, step: 1, plan: '', calls: [{ name: 'read', args: '{}', result: prev }] }));
  }
});

test('a quoted header, standalone directive and edited example are still user text', () => {
  const { message } = prepareSuperModeSubmission('work', true, 'openai-codex');
  for (const literal of [
    prepareSuperModeSubmission(message, false).message, '+persistent\nwork',
    message.replace('ask', 'ASK'), message.replace('격리 빌드', '격리 TEST'),
  ]) {
    expect(visibleText(literal, 600)).toBe(literal);
    expect(judgeText({ request: literal })).toContain(literal);
  }
  expect(visibleText(prepareSuperModeSubmission(message, true).message, 600)).toBe(message);
  const empty = prepareSuperModeSubmission('', true).message;
  expect(judgeText({ request: empty })).toBe(judgeText({ request: '' }));
  expect(visibleText(empty, 600)).toBe('');
});

test('incomplete downloads never publish; a corrupt local set stays unavailable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'effort-install-test-'));
  const network = spyOn(globalThis, 'fetch').mockResolvedValue(new Response('truncated')), judge = createJudge(root);
  try {
    await expect(install(root)).rejects.toThrow('Invalid download');
    expect(await readdir(root)).toEqual([]);
    const dir = join(root, release); await mkdir(dir);
    await writeFile(join(dir, 'calibration.json'), Buffer.alloc(223));
    await expect(verified(dir, 'calibration.json')).rejects.toThrow('Wrong SHA-256');
    await expect(install(root)).rejects.toThrow('ENOENT');
    expect(await judge.warmup()).toBe(false);
    expect(await judge.judge({ request }, full)).toBeNull();
  } finally { judge.dispose(); network.mockRestore(); await rm(root, { recursive: true }); }
});

test('download aborts a stalled body and removes staging', async () => {
  const root = await mkdtemp(join(tmpdir(), 'effort-install-deadline-'));
  const controller = new AbortController();
  const deadline = spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
  const body = Promise.withResolvers<void>();
  const fetchStall = async (_url: Parameters<typeof fetch>[0], options?: Parameters<typeof fetch>[1]) => new Response(new ReadableStream({
    start(stream) {
      const signal = options?.signal;
      expect(signal).toBe(controller.signal);
      expect(signal?.aborted).toBe(false);
      signal?.addEventListener('abort', () => stream.error(signal.reason), { once: true });
    },
    pull() { body.resolve(); return new Promise(() => {}); },
  }, { highWaterMark: 0 }));
  const net = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(fetchStall, { preconnect: fetch.preconnect }));
  const request = install(root);
  const outcome = request.then(() => null, error => error);
  try {
    expect(deadline).toHaveBeenCalledTimes(1);
    expect(deadline).toHaveBeenCalledWith(120_000);
    await Promise.race([body.promise, request]);
    expect(controller.signal.aborted).toBe(false);
    expect((await readdir(root)).some(name => name.startsWith('.install-'))).toBe(true);
    controller.abort(new DOMException('test download deadline', 'TimeoutError'));
    const error = await outcome;
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toMatch(/^(?:AbortError|TimeoutError)$/);
    expect(net).toHaveBeenCalledTimes(1);
    expect(await readdir(root)).toEqual([]);
  } finally { controller.abort(); await outcome; deadline.mockRestore(); net.mockRestore(); await rm(root, { recursive: true }); }
});

function updaterSuccessScript(host: 'linux' | 'cloud', source: string) {
  const fragment = host === 'linux'
    ? source.match(/^swapped=\n[\s\S]+?(?=^say "FAIL \$failure)/m)?.[0]
    : source.match(/^step=sync\n[\s\S]+?^echo "READY \$target"\n/m)?.[0];
  if (!fragment) throw Error(`Missing ${host} updater success path`);
  const common = 'target=fixture request_id=request stage_hash=hash port=9000 marker=marker\n';
  return common + (host === 'linux' ? `
    unset app
    root=$FIXTURE
    swap_in() { :; }
    copy_profile() { echo SYNC; }
    start() { [[ "$*" == identity ]]; }
    state() { [[ "$*" == 'complete --request request --port 9000' ]] && echo COMPLETE; }
    cleanup_artifacts() { :; }
    sync_memories() { :; }
    ensure_skillspector() { :; }
    say() { printf '%s\\n' "$*"; }
    timeout() {
      if [[ "$*" == "5s bash $root/Tools/CUELO_Setup/linux/repo-sync.sh --background" ]]; then return; fi
      command timeout "$@"
    }
    node() { [[ "$*" == 'install.mjs health' ]] && printf healthy; }
    exec 9>/dev/null
  ` : `
    unset root
    app=$FIXTURE current=old helper=helper prev=prev stage=stage identity=$FIXTURE/identity
    trap 'echo ROLLBACK' EXIT
    as_cuelo() {
      if [[ "$1" == timeout && -n "$(trap -p EXIT)" ]]; then
        echo 'INSTALL ran before the rollback trap was cleared'
        return 99
      fi
      "$@"
    }
    node() {
      case "$*" in 'helper sync old --stage') echo SYNC;; 'helper finish') :;; *) return 99;; esac
    }
    mv() { [[ "$*" == "-T -- $app prev" || "$*" == "-T -- stage $app" ]]; }
    job() { if [[ "$*" == done ]]; then echo 'JOB done'; else [[ "$*" == restarting ]]; fi; }
    systemctl() { [[ "$*" == 'start cuelo' ]]; }
    healthy() { :; }
    maintenance() { [[ "$*" == 'complete request' ]] && echo COMPLETE; }
  `) + fragment + (host === 'linux' ? '\nexit 99\n' : '');
}

test('both real updater success paths install after sync and complete despite failure or stall', async () => {
  const bin = await mkdtemp(join(tmpdir(), 'effort-updater-'));
  try {
    for (const program of ['sleep', 'timeout', 'tr']) await symlink(Bun.which(program)!, join(bin, program));
    await writeFile(join(bin, 'bun'), '#!/bin/sh\nprintf "INSTALL %s\\n" "$1"\n[ "$FAKE_BUN" = stall ] && exec sleep 30\nexit 81\n', { mode: 0o755 });
    for (const host of ['linux', 'cloud'] as const) {
      const script = readFileSync(join(import.meta.dirname, `../../CUELO_Setup/${host}/update.sh`), 'utf8');
      const success = updaterSuccessScript(host, script);
      const timeout = 'timeout --kill-after=10s 180s bun ';
      expect(success).toContain(timeout);
      for (const mode of ['fail', 'stall']) {
        const started = performance.now();
        const output = childProcesses.execFileSync(Bun.which('timeout')!, [
          '--kill-after=1s', '8s', Bun.which('bash')!, '-euc',
          success.replace(timeout, 'timeout --kill-after=1s 1s bun '),
        ], { encoding: 'utf8', env: { PATH: bin, FIXTURE: bin, FAKE_BUN: mode } });
        if (mode === 'stall') expect(performance.now() - started).toBeGreaterThanOrEqual(750);
        expect(output.trim().split('\n')).toEqual([
          'SYNC', 'COMPLETE', `INSTALL ${bin}/Tools/OMP_Global_Config/effort-judge/install.ts`,
          'WARN local effort judge install failed; retaining current reasoning effort when unavailable',
          ...(host === 'linux' ? ['READY fixture healthy'] : ['JOB done', 'READY fixture']),
        ]);
      }
    }
  } finally { await rm(bin, { recursive: true, force: true }); }
});

test('partial install skips synchronously; latest waiter reuses child and re-arms idle expiry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'effort-step-queue-'));
  const shell = join(root, release);
  const j = createJudge(root);
  const hosts: Array<EventEmitter & { killed: boolean; sent: unknown[] }> = [];
  const fork = spyOn(childProcesses, 'fork').mockImplementation(() => {
    const host = Object.assign(new EventEmitter(), {
      killed: false, sent: [] as unknown[], unref() {},
      send(text: unknown) { this.sent.push(text); return true; },
      kill() { host.killed = true; host.emit('exit'); return true; },
    });
    hosts.push(host);
    return host as unknown as childProcesses.ChildProcess;
  });
  const originalTimer = globalThis.setTimeout;
  const originalClear = globalThis.clearTimeout;
  const idle = new Map<ReturnType<typeof setTimeout>, () => void>();
  let latestIdle: ReturnType<typeof setTimeout> | undefined;
  const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, delay: number) => {
    const handle = originalTimer(callback, delay);
    if (delay === 300000) idle.set(latestIdle = handle, callback);
    return handle;
  }) as typeof globalThis.setTimeout);
  const clear = spyOn(globalThis, 'clearTimeout').mockImplementation(handle => {
    idle.delete(handle as ReturnType<typeof setTimeout>);
    Reflect.apply(originalClear, undefined, [handle]);
  });
  try {
    await mkdir(shell);
    const caller = new AbortController();
    // Every proper subset of the release files (empty, each single, each pair) must skip without forking.
    for (let mask = 0; mask < (1 << names.length) - 1; mask++) {
      for (const [i, asset] of names.entries()) {
        if (mask & (1 << i)) await writeFile(join(shell, asset), '');
        else await rm(join(shell, asset), { force: true });
      }
      expect(j.startStep(() => { throw Error('partial release packed input'); }, full, caller.signal)).toBeUndefined();
      expect(fork).not.toHaveBeenCalled();
    }
    for (const asset of names) await writeFile(join(shell, asset), '');
    const running = j.startStep(() => step, full, caller.signal);
    const host = hosts[0]!;
    host.emit('message', 'ready');
    const warmIdle = latestIdle;
    await Promise.resolve();
    expect(host.sent).toHaveLength(1);
    expect(host.sent[0]).toBe(judgeText(step));
    expect(warmIdle).toBeDefined();
    expect(idle.size).toBe(0);
    let staleBuilt = false;
    const stale = j.startStep(() => { staleBuilt = true; return step; }, full, new AbortController().signal);
    caller.abort();
    const newest = j.startStep(() => step, full, new AbortController().signal);
    // Stateless reviewer judgments use judge(), not the newest-wins step queue.
    expect(await j.judge({ request: 'Reviewer while session step is queued' }, full)).toBeNull();
    expect(host.sent).toHaveLength(1);
    expect(await stale).toBeNull();
    expect(host.killed).toBe(false);
    host.emit('message', [0, 0, 1, 0]);
    expect(await running).toBeNull();
    const drainedIdle = latestIdle;
    expect(host.sent).toHaveLength(2);
    expect(idle.size).toBe(0);
    host.emit('message', [0, 0, 1, 0]);
    expect((await newest)?.effort).toBe('high');
    expect(staleBuilt).toBe(false);
    expect(hosts).toHaveLength(1);
    expect(drainedIdle).not.toBe(warmIdle);
    expect(latestIdle).not.toBe(drainedIdle);
    expect([...idle.keys()]).toEqual([latestIdle!]);
    expect(host.killed).toBe(false);
    const expire = idle.get(latestIdle!)!;
    clearTimeout(latestIdle);
    expire();
    expect(host.killed).toBe(true);
    const rewarm = j.warmup();
    const turn = j.judge({ request, prev: '' }, full);
    expect(await j.judge({ request }, full)).toBeNull();
    expect(hosts).toHaveLength(2);
    const slow = hosts[1]!;
    slow.emit('message', 'compact');
    expect(await rewarm).toBe(true);
    await Promise.resolve();
    expect(slow.sent).toEqual([judgeText({ request, prev: '' })]);
    slow.emit('message', [0, 0, 1, 0]);
    expect((await turn)?.effort).toBe('high');

    const results = ['early failure', 'ok', 'ok', 'syntax: ' + 'x'.repeat(2000) + ' line 42', 'success'].map((content, i) =>
      ({ toolCallId: String(i), toolName: 'read', content, isError: i === 0 || i === 3 }));
    const compact = j.startStep(() => stepInput(request, 4, [], results, j.compact), full, new AbortController().signal);
    expect(slow.sent[1]).toEqual({ request: `step 4\nrequest: ${request}`, result: expect.stringMatching(/^\nresult: Error: syntax: x+ … x+ line 42$/) });
    slow.emit('message', [0, 0, 0, 1]);
    expect((await compact)?.effort).toBe('xhigh');
    const next = j.startStep(() => stepInput(request, 5, [], results.slice(-1), j.compact), full, new AbortController().signal);
    expect(slow.sent[2]).toEqual({ request: `step 5\nrequest: ${request}`, result: '\nresult: success' });
    slow.emit('message', [0, 1, 0, 0]);
    expect((await next)?.effort).toBe('medium');
  } finally {
    j.dispose();
    for (const handle of idle.keys()) originalClear(handle);
    clear.mockRestore(); timers.mockRestore(); fork.mockRestore();
    await rm(root, { recursive: true });
  }
});

test('NOTICE keeps the source and model attributions, and no model asset is committed here', () => {
  const notice = readFileSync(join(import.meta.dirname, 'NOTICE'), 'utf8');
  for (const credit of [
    'tribgames/mixdog', 'Copyright (c) 2026 tribgames', 'Copyright (c) Google',
    'Apache License 2.0', 'EmbeddingGemma 2', 'effort-judge-v7', 'LICENSE-Apache-2.0.txt',
    'Model derivation and training data notices', 'Its training data includes',
    'WildChat-4.8M', 'Stack Exchange sites',
  ]) {
    expect(notice).toContain(credit);
  }
  const files = readdirSync(import.meta.dirname, { recursive: true, encoding: 'utf8' });
  const tracked = childProcesses.execFileSync('git', ['ls-files', '-z', '--', '.'], { cwd: import.meta.dirname, encoding: 'utf8' }).split('\0');
  expect(files).toContain('LICENSE-Apache-2.0.txt');
  expect([...new Set([...files, ...tracked])].filter(file => /(?:\.onnx|(?:^|[/\\])(?:tokenizer|calibration)\.json)$/iu.test(file))).toEqual([]);
});
