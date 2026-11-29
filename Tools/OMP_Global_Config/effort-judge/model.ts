// SPDX-License-Identifier: Apache-2.0
// Adapted from Mixdog v1.5.0 effort_judge/model.rs; no repair or network path.
import * as ort from 'onnxruntime-node';
import { verified } from './release';
import { createTokenizer } from './tokenizer';
import { judgeText } from './input';

export async function load(dir: string) {
  const cal = JSON.parse((await verified(dir, 'calibration.json')).toString('utf8'));
  if (cal.inputFormat !== 'rp' || cal.steps !== 1 || !Number.isSafeInteger(cal.maxTokens) || cal.maxTokens <= 2 || !(cal.temperature > 0)) throw new Error('Unsupported effort calibration');
  const tok = createTokenizer(await verified(dir, 'tokenizer.json'));
  const session = await ort.InferenceSession.create(await verified(dir, 'model.onnx'), { executionProviders: ['cpu'], intraOpNumThreads: 4, interOpNumThreads: 1, graphOptimizationLevel: 'all' });
  const room = cal.maxTokens - tok.prefix.length - tok.suffix.length;
  async function infer(text: string) {
    const body = tok.encode(text);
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
  await infer(judgeText({ request: 'warm up' }));
  return infer;
}
