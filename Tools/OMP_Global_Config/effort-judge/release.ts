import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Mixdog v1.5.0 src/runtime/effort-judge/model-manifest.json; see NOTICE.
export const release = 'effort-judge-v7';
export const cache = join(homedir(), '.omp', 'cache', 'effort-judge');
export const assets = {
  'model.onnx': [153062716, 'd01ceb1685e123335d2b70809e7b53fcc07ffb110b9412b408bc6b09a5394288'],
  'tokenizer.json': [32170665, '22c064aaa468855d6211fe5c2ec8fdec595c97c55eb2ffd3b9fdf71a93b16292'],
  'calibration.json': [223, '01fe4cc99972bcca15e6ce8384cabf83c5705117e33da9a87541dc0f3d60a035'],
} as const;
export const names = Object.keys(assets) as (keyof typeof assets)[];

// Consumers use these exact bytes: do not reopen the path after verification.
export async function verified(dir: string, name: keyof typeof assets) {
  const path = join(dir, name);
  const [size, digest] = assets[name];
  if ((await stat(path)).size !== size) throw new Error(`Wrong size: ${name}`);
  const data = await readFile(path);
  if (data.length !== size || createHash('sha256').update(data).digest('hex') !== digest) throw new Error(`Wrong SHA-256: ${name}`);
  return data;
}
