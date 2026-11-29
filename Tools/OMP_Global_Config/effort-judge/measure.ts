// Linux-only offline evaluation for the two single-turn HARD-51 transcripts.
// Usage: bun measure.ts <first.jsonl> <second.jsonl> [--out <record.jsonl>]. Emits aggregates only;
// --out rewrites the durable record (doc/history/.../effort-judge/measure.jsonl) with the same lines.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createJudge, type Input, type Step } from './index';
import { decide, efforts } from './ladder';

interface Block { type: string; text?: string; id?: string; name?: string; arguments?: unknown }
const text = (blocks: Block[]) => blocks.map(b => b.type === 'text' ? b.text : b.type === 'image' ? '[Image]' : '').filter(Boolean).join('\n');
function replay(file: string) {
  const inputs: Input[] = [], thinkingLevels: string[] = [], autoDecisions: string[] = [];
  let request: string | undefined, step = 0, calls = 0;
  let batch: { plan: string; calls: Block[]; results: Map<string,string> } | undefined;
  for (const row of readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))) {
    if (row.type === 'thinking_level_change') thinkingLevels.push(row.thinkingLevel);
    if (row.customType === 'auto-thinking-decision') autoDecisions.push(row.data.applied);
    if (row.type !== 'message') continue;
    const m = row.message;
    if (m.role === 'user') {
      assert.equal(request, undefined, 'Expected a single user turn');
      request = text(m.content); inputs.push({ request });
    } else if (m.role === 'toolResult') {
      assert(batch && !batch.results.has(m.toolCallId)); batch.results.set(m.toolCallId, text(m.content));
    } else if (m.role === 'assistant') {
      assert(request !== undefined);
      // Only a batch followed by another assistant request is a next-step input.
      if (batch) {
        assert.equal(batch.results.size, batch.calls.length);
        inputs.push({ request, step: ++step, plan: batch.plan, calls: batch.calls.map(c => {
          assert(c.id && c.name && batch!.results.has(c.id));
          const args = typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments);
          return { name: c.name, args: Array.from(args.slice(0, 1200)).slice(0, 600).join(''), result: batch!.results.get(c.id)! };
        }) });
      }
      const toolCalls = (m.content as Block[]).filter(b => b.type === 'toolCall');
      calls += toolCalls.length;
      batch = toolCalls.length ? { plan: text(m.content), calls: toolCalls, results: new Map() } : undefined;
    }
  }
  assert(!batch && inputs.length === 36, 'Expected one first request and 35 continued batches');
  return { inputs, calls, thinkingLevels, autoDecisions };
}
function memory(pid: number) {
  const status = readFileSync(`/proc/${pid}/status`, 'utf8');
  const kib = (field: string) => Number(status.match(new RegExp(`^${field}:\\s+(\\d+) kB$`, 'm'))![1]);
  return { currentKiB: kib('VmRSS'), peakKiB: kib('VmHWM') };
}
function childPid() {
  const root = `/proc/${process.pid}/task`;
  const pids = readdirSync(root).flatMap(tid => readFileSync(`${root}/${tid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean));
  assert.equal(pids.length, 1, 'Expected exactly one local judge process'); return Number(pids[0]);
}

if (import.meta.main) {
  const args = process.argv.slice(2), outAt = args.indexOf('--out');
  const out = outAt === -1 ? undefined : args.splice(outAt, 2)[1];
  assert.equal(args.length, 2, 'Pass both HARD-51 transcript files');
  assert(outAt === -1 || out, '--out needs a path');
  const lines: string[] = [];
  const emit = (value: object) => { const line = JSON.stringify(value); lines.push(line); console.log(line); };
  const traces = args.map(replay), judge = createJudge(), ms: number[] = [];
  const ask = async (input: Input) => {
    const at = performance.now();
    // Measure the actual tail (not the production timeout truncated to 500 ms).
    const result = await judge.judge(input, { floor: 'low', cap: 'xhigh' }, 10000);
    ms.push(performance.now() - at); assert(result, 'No judgment'); return result;
  };
  try {
    const at = performance.now(); assert(await judge.warmup(), 'Judge unavailable');
    const coldMs = performance.now() - at, pid = childPid(), residentAfterWarmup = memory(pid);
    for (const [i, trace] of traces.entries()) {
      let first: string | undefined;
      const raw = [0,0,0,0], sol = [0,0,0,0];
      for (const input of trace.inputs) {
        const verdict = await ask(input);
        if (!('step' in input)) first = verdict.raw;
        raw[efforts.indexOf(verdict.raw)]++;
        sol[efforts.indexOf(decide(verdict.probabilities, { floor: 'high', cap: 'xhigh' })!.effort)]++;
      }
      emit({ trace: i+1, first, batches: trace.inputs.length-1, calls: trace.calls, order: efforts, raw, floorHighCapXhigh: sol, thinkingLevels: trace.thinkingLevels, autoDecisions: trace.autoDecisions });
    }
    // 72 unmodified replay inputs plus 128 distinct, deterministic short-to-long
    // inputs. Equal turn/step supplement; first-use buffer growth is included.
    for (let i = 0; i < 64; i++) {
      const request = `Investigate parser case ${i}: ` + 'compare token boundaries. '.repeat(i);
      await ask({ request, prev: 'Check the previous result. '.repeat(i) });
      const step: Step = { request, step:i+1, plan:'Inspect the parser output.', calls:[{ name:'read', args:'{"path":"parser.py"}', result:'unexpected token at boundary\n'.repeat(i+1) }] };
      await ask(step);
    }
    assert.equal(ms.length, 200); ms.sort((a,b)=>a-b);
    emit({ n:ms.length, coldMs, p50Ms:ms[99], p95Ms:ms[189], maxMs:ms[199], over500:ms.filter(x=>x>500).length, residentAfterWarmup, residentAfter200:memory(pid), parent:memory(process.pid) });
    if (out) writeFileSync(out, lines.join('\n') + '\n');
    if (ms[189] > 500) throw new Error('Replan: measured p95 exceeds 500 ms');
  } finally { judge.dispose(); }
}
