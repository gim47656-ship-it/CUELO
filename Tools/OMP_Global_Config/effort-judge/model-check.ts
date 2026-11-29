// Opt-in check against the installed v7 model (not collected by `bun test`; run it explicitly):
//   bun Tools/OMP_Global_Config/effort-judge/install.ts
//   bun test ./Tools/OMP_Global_Config/effort-judge/model-check.ts
// A missing or unreadable release fails here instead of being skipped.
import { expect, spyOn, test } from 'bun:test';
import * as childProcesses from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { createJudge, type Input } from './index';
import { judgeText } from './input';
import { decide } from './ladder';
import { cache, release, verified } from './release';
import { createTokenizer } from './tokenizer';

const full = { floor: 'low', cap: 'xhigh' } as const;
const request = 'Fix the failing parser test';
const step = { request, step: 1, plan: '', calls: [{ name: 'read', args: '{"path": "parser.py"}', result: 'def parse(text):' }] };
const dir = join(cache, release);
if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
  throw new Error(`effort-judge: ${dir} is not an installed release; run \`bun Tools/OMP_Global_Config/effort-judge/install.ts\` first`);
}

test('v7 token IDs against independent @huggingface/tokenizers 0.2.0', async () => {
  const t = createTokenizer(await verified(dir, 'tokenizer.json'));
  const withSpecials = (s: string) => [...t.prefix, ...t.encode(s), ...t.suffix];
  expect(withSpecials(judgeText({request}))).toEqual([2,4764,236787,32987,506,26929,16027,1594,107,32136,15148,236787,236743,1]);
  expect(withSpecials(judgeText(step))).toEqual([2,9340,236743,236770,107,4764,236787,32987,506,26929,16027,1594,107,6639,236787,1676,3714,2337,1083,623,15635,236761,2551,25938,107,3709,236787,1096,11299,236769,1005,1473,1]);
  expect(withSpecials('한글 🧪 \u{10ffff} <bos><eos>  ▁▁\n\n\n')).toEqual([2,237384,239723,236743,251646,236743,482,381,429,429,236743,2,1,140,109,1]);
});

test('real mixdogd turn, step and 256-token goldens; busy, timeout, dispose', async () => {
  // First two inputs: v1.5.0 benchmarks/terminal-bench-2.1/harness/effort-judge-requests.json.
  // Probabilities from mixdogd effort-judge-host --explicit, not this port.
  const cases: [Input, number[]][] = [
    [{request}, [0.012555532142,0.042857208360,0.902769293893,0.041817965605]],
    [step, [0.319018677703,0.496342760748,0.162525423256,0.022113138293]],
    [{request:'ab 안녕! '.repeat(300), prev:'🧪 status '.repeat(200)}, [0.970598809137,0.016185282041,0.008204753888,0.005011154935]],
    [{step:7, request:'review',plan:'check',calls:Array(4).fill({name:'read',args:'{}',result:'a b c d '.repeat(600)+'끝!'})}, [0.463860270740,0.347264988523,0.151736552131,0.037138188606]],
  ];
  const fork = childProcesses.fork;
  const hosts: childProcesses.ChildProcess[] = [];
  const stopResults = new Map<childProcesses.ChildProcess, Promise<NodeJS.Signals | null>>();
  const observeFork = spyOn(childProcesses, 'fork').mockImplementation((...args:
    [modulePath: string | URL, options?: childProcesses.ForkOptions] | Parameters<typeof fork>) => {
    const host: childProcesses.ChildProcess = Reflect.apply(fork, undefined, args);
    hosts.push(host);
    stopResults.set(host, new Promise(resolve => host.once('exit', (_code, signal) => resolve(signal))));
    return host;
  });
  const j = createJudge();
  try {
    expect(await j.judge({request}, full)).toBeNull();
    const warmingStep = j.startStep(() => step, full, new AbortController().signal);
    expect(warmingStep).toBeDefined();
    expect(await warmingStep).not.toBeNull();
    expect(await j.warmup()).toBe(true);
    const controller = new AbortController();
    const runningStep = j.startStep(() => step, full, controller.signal);
    expect(runningStep).toBeDefined();
    let staleBuilt = false;
    const stale = j.startStep(() => { staleBuilt = true; return step; }, full, new AbortController().signal);
    controller.abort();
    const newest = j.startStep(() => step, full, new AbortController().signal);
    expect(await stale).toBeNull();
    expect(await runningStep).toBeNull();
    expect(newest).toBeDefined();
    expect((await newest)?.effort).toBe(decide(cases[1][1], full)!.effort);
    expect(staleBuilt).toBe(false);
    expect(hosts).toHaveLength(1);
    for (const [input, probs] of cases) {
      const running = j.judge(input, full);
      expect(await j.judge(input, full)).toBeNull();
      const verdict = await running;
      expect(verdict?.effort).toBe(decide(probs, full)!.effort);
      probs.forEach((p, i) => expect(verdict!.probabilities[i]).toBeCloseTo(p, 4));
    }
    const original = hosts[0]!;
    const send = spyOn(original, 'send');
    try {
      expect(await j.judge({ ...step, calls:[{ ...step.calls[0], name:'x'.repeat(32 * 1024 * 1024) }] }, full)).toBeNull();
      expect(send).not.toHaveBeenCalled();
      expect(original.killed).toBe(false);
      expect(process.kill(original.pid!, 0)).toBe(true);
      // Packing can exhaust the deadline before dispatch; the attempt that retires the
      // child must itself have sent its request to that child.
      let killingAttemptSent = false;
      for (let attempt = 0; attempt < 20 && !original.killed; attempt++) {
        const before = send.mock.results.length;
        expect(await j.judge(cases[2][0], full, 2)).toBeNull();
        if (original.killed) killingAttemptSent = send.mock.results.slice(before).some(result => result.type === 'return' && result.value === true);
      }
      expect(killingAttemptSent).toBe(true);
    } finally { send.mockRestore(); }
    expect(original.killed).toBe(true);
    expect(await stopResults.get(original)).toBe('SIGKILL');
    expect(await j.warmup()).toBe(true);
    expect(hosts).toHaveLength(2);
    expect(hosts[1]!.pid).not.toBe(original.pid);
    expect((await j.judge({request}, full))?.effort).toBe('high');
  } finally { j.dispose(); observeFork.mockRestore(); }
  expect(await j.warmup()).toBe(false);
  // dispose must release the replacement child, not just refuse new work.
  expect(await stopResults.get(hosts[1]!)).toBe('SIGKILL');
}, 15000);
