import { expect, spyOn, test } from 'bun:test';
import * as childProcesses from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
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

test('long turns keep instructions across the request, not quoted code or the previous reply', () => {
  const background = '왼쪽에는 목록, 오른쪽에는 상세 정보가 보입니다. '.repeat(100);
  const action = '누락된 자료의 원인을 추적하고 복구 방안을 검증해 주세요.';
  const code = '```이 설명을 번역해 주세요.```';
  for (const n of [0, 900, background.length]) {
    const task = code + '\n' + background.slice(0, n) + '\n' + action + '\n' + background.slice(n);
    const { message } = prepareSuperModeSubmission(task, true, 'openai-codex');
    const text = judgeText({ request: message, prev: '기존 답변' });
    expect(text).toContain(action);
    expect(text).not.toContain('번역');
    expect(text).toEndWith('previous reply: 기존 답변');
  }
});

test('a Korean action adjoining the next sentence keeps its own window', () => {
  const background = '화면에 날짜와 장소가 표시됩니다. '.repeat(40);
  for (const action of ['결제 요청의 중복과 유실 원인을 분석하고 트랜잭션을 재설계해라.', '맞춤법만 고쳐줘.']) {
    for (const request of [action + background + background, background + action + background]) {
      expect(judgeText({ request })).toBe(judgeText({ request: request.replace(action, action + ' ') }));
    }
  }
});

test('dense Hangul and unpunctuated requests retain the action before token clipping', () => {
  const action = '접속이 간헐적으로 끊기는 근본 원인을 찾아서 재현하고 수정해줘';
  for (const background of ['한국어 현황판은 주로 주간에 사용합니다. '.repeat(20), '작업 기록 '.repeat(150)]) {
    const text = judgeText({ request: `${background}${action} ${background}` });
    expect(text.slice(0, 260)).toContain(action);
    expect(judgeText({ request: background + action }).slice(0, 260)).toContain(action);
  }
});

test('normal and compact steps prioritize a late failure over successful calls and a long plan', () => {
  const results = ['first', 'ok', 'ok', '처리 완료\n'.repeat(600) + '오류: 원본 읽기 실패\n' + '재시도\n'.repeat(300), 'ok']
    .map((content, i) => ({ toolCallId: String(i), toolName: 'read', content: [{ type: 'text', text: content }], isError: i === 0 || i === 3 }));
  const calls = results.map(item => ({ type: 'toolCall' as const, id: item.toolCallId, name: item.toolName, arguments: {} }));
  for (const compact of [false, true]) {
    const input = stepInput(request, 2, [{ type: 'text', text: 'plan '.repeat(500) }, ...calls], results, compact);
    expect(judgeText(input)).toContain('원본 읽기 실패');
    expect(judgeText(input)).not.toContain('first');
    expect(judgeText(stepInput(request, 3, calls, results.slice(-1), compact))).not.toContain('Error:');
  }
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

test('the short autonomy preamble does not crowd out the actual instruction or change literal text', () => {
  const prefix = '[자율 진행] 전체 문제를 이해하고 가장 효과적인 방법으로 끝까지 해결해라. 구현과 작업 분할은 스스로 판단하고, 기존 동작을 지키며 실제 실행 결과로 검증해라. 통과한 검사는 반복하지 말고 미확인 사항은 밝혀라.\n\n';
  const task = 'README 오타를 고쳐줘';
  expect(judgeText({ request: prefix + task })).toBe(judgeText({ request: task }));
  expect(visibleText(prefix + task, 12)).toBe(task.slice(0, 12));
  for (const text of [prefix, prefix.replace('전체', '일부') + task, '예시: ' + prefix + task]) {
    expect(visibleText(text, 600)).toBe(text);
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

test('a long edited header stays literal and leaves room for the actual request', () => {
  const { message } = prepareSuperModeSubmission('배경 설명입니다. '.repeat(140) + '중복 저장을 재현하고 수정해라.', true);
  const literal = message.replace('ask', 'ASK');
  const text = judgeText({ request: literal });
  expect(text).toContain(literal.slice(0, 40));
  expect(text).toContain('중복 저장을 재현하고 수정해라.');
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

// The public mirror has neither updater; `.publicignore` exists only in the private repository.
const updater = (host: 'linux' | 'cloud') => join(import.meta.dirname, `../../CUELO_Setup/${host}/update.sh`);
const publicMirror = ![join(import.meta.dirname, '../../../.publicignore'), updater('linux'), updater('cloud')].some((path) => existsSync(path));
test.skipIf(publicMirror)('both real updater success paths install after sync and complete despite failure or stall', async () => {
  const bin = await mkdtemp(join(tmpdir(), 'effort-updater-'));
  try {
    for (const program of ['sleep', 'timeout', 'tr']) await symlink(Bun.which(program)!, join(bin, program));
    await writeFile(join(bin, 'bun'), '#!/bin/sh\nprintf "INSTALL %s\\n" "$1"\n[ "$FAKE_BUN" = stall ] && exec sleep 30\nexit 81\n', { mode: 0o755 });
    for (const host of ['linux', 'cloud'] as const) {
      const script = readFileSync(updater(host), 'utf8');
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
  const clock = spyOn(performance, 'now');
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
    // Both turns see the same ready message before timers run, but only
    // the second is still within its own cold-start deadline.
    clock.mockReturnValue(1000);
    const expired = j.judge({ request: 'expired turn', prev: '' }, full);
    clock.mockReturnValue(5000);
    const turn = j.judge({ request, prev: '' }, full);
    expect(await j.judge({ request }, full)).toBeNull();
    expect(hosts).toHaveLength(2);
    const slow = hosts[1]!;
    slow.emit('message', 'compact');
    expect(await rewarm).toBe(true);
    await Promise.resolve();
    expect(slow.sent).toEqual([judgeText({ request, prev: '' })]);
    slow.emit('message', [0, 0, 1, 0]);
    expect(await expired).toBeNull();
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
    clock.mockRestore();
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
