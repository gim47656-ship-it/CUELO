// SPDX-License-Identifier: Apache-2.0
// Adapted from Mixdog v1.5.0 effort_judge/model.rs; no repair or network path.
import * as ort from 'onnxruntime-node';
import { verified } from './release';
import { createTokenizer } from './tokenizer';
import type { CompactStep } from './input';

function bookends(ids: number[], limit: number) {
  if (ids.length <= limit) return ids;
  const front = Math.ceil(limit / 2);
  return ids.slice(0, front).concat(ids.slice(ids.length - (limit - front)));
}

export async function load(dir: string) {
  const cal = JSON.parse((await verified(dir, 'calibration.json')).toString('utf8'));
  if (cal.inputFormat !== 'rp' || cal.steps !== 1 || !Number.isSafeInteger(cal.maxTokens) || cal.maxTokens <= 2 || !(cal.temperature > 0)) throw new Error('Unsupported effort calibration');
  const tok = createTokenizer(await verified(dir, 'tokenizer.json'));
  const session = await ort.InferenceSession.create(await verified(dir, 'model.onnx'), { executionProviders: ['cpu'], intraOpNumThreads: 4, interOpNumThreads: 1, graphOptimizationLevel: 'all' });
  const room = cal.maxTokens - tok.prefix.length - tok.suffix.length;
  // Time the existing warmup at a known length. The SDK gives a step 300 ms
  // including IPC and queueing; target 170 ms of native work on slower hosts.
  let stepRoom = room;
  async function infer(text: string | CompactStep) {
    let body: number[];
    if (typeof text === 'string') body = tok.encode(text);
    else {
      const request = tok.encode(text.request), result = tok.encode(text.result);
      const keep = Math.min(request.length, Math.max(Math.ceil(stepRoom / 2), stepRoom - result.length));
      body = bookends(request, keep).concat(bookends(result, stepRoom - keep));
    }
    const n = Math.min(room, body.length), len = n + tok.prefix.length + tok.suffix.length;
    const ids = new BigInt64Array(len);
    let pos = 0;
    for (const id of tok.prefix) ids[pos++] = BigInt(id);
    for (let i = 0; i < n; i++) ids[pos++] = BigInt(body[i]);
    for (const id of tok.suffix) ids[pos++] = BigInt(id);
    const tensor = (v: BigInt64Array) => new ort.Tensor('int64', v, [1, len]);
    const { logits } = await session.run({ input_ids: tensor(ids), attention_mask: tensor(new BigInt64Array(len).fill(1n)) });
    const scaled = Array.from(logits.data as Float32Array, x => x / cal.temperature);
    if (scaled.length !== 4 || scaled.some(x => !Number.isFinite(x))) throw new Error('Invalid effort logits');
    const max = Math.max(...scaled), exps = scaled.map(x => Math.exp(x - max)), sum = exps.reduce((a, b) => a + b);
    return exps.map(p => p / sum);
  }
  const started = performance.now();
  await infer(' warm'.repeat(30)); // 32 tokens with v7 BOS/EOS
  const elapsed = performance.now() - started;
  if (elapsed >= 50) stepRoom = Math.max(24, Math.floor(32 * 170 / elapsed));
  return { infer, compact: stepRoom < room };
}
