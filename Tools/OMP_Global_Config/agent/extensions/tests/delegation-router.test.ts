import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('an incomplete or corrupt local classifier leaves the original Auto decision intact', () => {
  const home = mkdtempSync(join(tmpdir(), 'cuelo-router-'));
  try {
    const cache = join(home, '.omp/cache/delegation-router/minilm-2c4055b');
    mkdirSync(cache, { recursive: true });
    const script = `import {delegationHint} from './delegation-router';
      console.log(JSON.stringify((await delegationHint('원인 분석 후 고쳐줘')) ?? null));`;
    for (const file of ['model_quantized.onnx', 'tokenizer.json']) {
      writeFileSync(join(cache, file), 'invalid');
      const check = Bun.spawnSync([process.execPath, '--no-install', '-e', script], {
        cwd: join(import.meta.dir, '../lib'), env: { ...process.env, HOME: home }, timeout: 4000,
      });
      expect(check.exitCode).toBe(0);
      expect(check.stdout.toString().trim()).toBe('null');
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});
