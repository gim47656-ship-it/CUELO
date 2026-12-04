import { expect, test } from 'bun:test';
import { once } from 'node:events';
import { access } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { isNativeUidMap, matchesClips, withSmokeRun } from './verify-gemini-fast.mjs';

const japanese = 'これは１ついくらですか？';
const korean = '물 두 잔 주세요.';

test('checks the meaning of the complete two fixture translations', () => {
  expect(matchesClips(japanese, korean)).toBe(true);
  expect(matchesClips('これ一個で何円ですか。', '생수 2컵을 부탁합니다.')).toBe(true);
  expect(matchesClips('これはおいくら ですか？', '물 두 잔 주세요.')).toBe(true);
  for (const wrong of ['その値段では買いません。', 'これ二ついくらですか？', `${japanese} いいえ`]) {
    expect(matchesClips(wrong, korean)).toBe(false);
  }
  for (const wrong of ['선물 두 잔 주세요.', '물 한 잔 주세요.', '물 두 병 주세요.', `물 두 잔 주세요. 아니요.`]) {
    expect(matchesClips(japanese, wrong)).toBe(false);
  }
});

test('only trusts the initial Linux UID map, not namespace root', () => {
  expect(isNativeUidMap('         0          0 4294967295\n')).toBe(true);
  expect(isNativeUidMap('         0       1000          1\n')).toBe(false);
  expect(isNativeUidMap('      1000          0          1\n')).toBe(false);
  expect(isNativeUidMap('         0          0      65536\n')).toBe(false);
});

test('fails the command for a confirmed live group without hiding the browser result', async () => {
  const run = async (knownLive) => withSmokeRun(async ({ track }) => {
    const group = track(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const stop = group.stop;
    group.stop = async () => {
      await stop(); // Always reap the fixture; inject only the observation returned to the supervisor.
      if (knownLive) return false;
      throw Object.assign(new Error('unverified'), { code: 'EPERM' });
    };
    return { ok: true };
  });
  const live = await run(true);
  expect(live).toMatchObject({ exitCode: 1, report: { ok: true, cleanupWarnings: [expect.stringContaining('still live')] } });
  const unknown = await run(false);
  expect(unknown).toMatchObject({ exitCode: 0, report: { ok: true, cleanupWarnings: [expect.stringContaining('EPERM')] } });
});

const worker = `
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('owned smoke worker') });
  setTimeout(() => server.stop(true), 12_000);
  console.log(server.port);
`;
const leader = `
  const worker = Bun.spawn([process.execPath, '-e', ${JSON.stringify(worker)}], { stdout: 'pipe' });
  const { value } = await worker.stdout.getReader().read();
  console.log(new TextDecoder().decode(value).trim());
  process.exit(0);
`;
const supervisor = `
  import { withSmokeRun } from './scripts/verify-gemini-fast.mjs';
  import { once } from 'node:events';
  import { setTimeout as delay } from 'node:timers/promises';
  const { report, exitCode } = await withSmokeRun(async ({ dir, signal, track }) => {
    const leader = track(process.execPath, ['-e', ${JSON.stringify(leader)}], { stdio: ['ignore', 'pipe', 'inherit'] });
    let port = '';
    leader.child.stdout.on('data', (chunk) => { port += chunk; });
    await once(leader.child.stdout, 'close', { signal });
    if (await leader.exited !== 0 || !/^\\d+$/.test(port.trim())) throw new Error('fixture worker did not start');
    process.stdin.once('data', (chunk) => {
      if (chunk.toString().trim() === 'throw') throw new Error('injected uncaught error');
      void Promise.reject(new Error('injected unhandled rejection'));
    });
    console.log(JSON.stringify({ dir, port: Number(port) }));
    await delay(10_000, undefined, { signal });
  });
  console.log(JSON.stringify(report));
  process.exit(exitCode);
`;

for (const [interruption, code, message] of [
  ['SIGINT', 130, 'interrupted by SIGINT'],
  ['SIGTERM', 143, 'interrupted by SIGTERM'],
  ['SIGHUP', 129, 'interrupted by SIGHUP'],
  ['throw', 1, 'uncaught smoke error'],
  ['reject', 1, 'unhandled smoke rejection'],
]) {
  test(`cleans private state and the orphaned listening worker after ${interruption}`, async () => {
    const child = spawn(process.execPath, ['-e', supervisor], { stdio: ['pipe', 'pipe', 'inherit'] });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const closed = once(child, 'close');
    const stop = new AbortController();
    const deadline = delay(7000, undefined, { signal: stop.signal }).then(() => { throw new Error('supervisor probe timed out'); });
    try {
      const ready = JSON.parse((await Promise.race([lines.next(), deadline])).value);
      const url = `http://127.0.0.1:${ready.port}`;
      expect(await (await fetch(url, { signal: AbortSignal.timeout(500) })).text()).toBe('owned smoke worker');
      if (interruption.startsWith('SIG')) child.kill(interruption);
      else child.stdin.write(`${interruption}\n`);
      const result = JSON.parse((await Promise.race([lines.next(), deadline])).value);
      expect(await Promise.race([closed, deadline])).toEqual([code, null]);
      expect(result).toEqual({ ok: false, error: message });
      await expect(access(ready.dir)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fetch(url, { signal: AbortSignal.timeout(500) })).rejects.toThrow(/ECONNREFUSED/);
    } finally {
      stop.abort();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await closed;
    }
  }, 10_000);
}
