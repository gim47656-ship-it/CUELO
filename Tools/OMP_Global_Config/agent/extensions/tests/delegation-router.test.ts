import { expect, test } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const lib = join(import.meta.dir, '../lib');
const cleanEnv = () => {
  const env = { ...process.env };
  delete env.PI_CODING_AGENT_DIR;
  delete env.OMP_AGENT_DIR;
  delete env.OMP_DELEGATION_MODEL_DIR;
  return env;
};
const run = (cwd: string, script: string, env: Record<string, string | undefined>, timeout = 8000) => {
  const check = Bun.spawnSync([process.execPath, '--no-install', '-e', script], { cwd, env, timeout });
  expect(check.exitCode).toBe(0);
  return check.stdout.toString().trim();
};

test('an incomplete or corrupt local classifier leaves the original Auto decision intact', () => {
  const home = mkdtempSync(join(tmpdir(), 'cuelo-router-'));
  try {
    const cache = join(home, '.omp/cache/delegation-router/minilm-2c4055b');
    mkdirSync(cache, { recursive: true });
    const script = `import {delegationHint} from './delegation-router';
      console.log(JSON.stringify((await delegationHint('원인 분석 후 고쳐줘')) ?? null));`;
    for (const file of ['model_quantized.onnx', 'tokenizer.json']) {
      writeFileSync(join(cache, file), 'invalid');
      expect(run(lib, script, { ...cleanEnv(), HOME: home }, 4000)).toBe('null');
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('the cache follows the agent directory instead of a fixed home path', () => {
  const root = mkdtempSync(join(tmpdir(), 'cuelo-router-agent-'));
  try {
    const cache = join(root, 'cache/delegation-router/minilm-2c4055b');
    mkdirSync(cache, { recursive: true });
    for (const file of ['model_quantized.onnx', 'tokenizer.json']) writeFileSync(join(cache, file), 'invalid');
    const dir = mkdtempSync(join(tmpdir(), 'cuelo-router-lib-'));
    try {
      copyFileSync(join(lib, 'delegation-router.ts'), join(dir, 'delegation-router.ts'));
      writeFileSync(join(dir, 'delegation-model.ts'), `require('node:fs').writeFileSync(process.argv[2] + '/seen', 'yes'); process.exit(1);`);
      run(dir, `import {delegationHint} from './delegation-router'; await delegationHint('원인 분석 후 고쳐줘');`, { ...cleanEnv(), PI_CODING_AGENT_DIR: join(root, 'agent'), HOME: join(root, 'nohome') });
      expect(existsSync(join(cache, 'seen'))).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// A stand-in classifier process exercises the router's busy, abstain, over-length and timeout paths.
test('busy, abstaining, over-long and timed-out classification inject nothing instead of solo', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cuelo-router-fake-'));
  try {
    const cache = join(dir, 'cache');
    mkdirSync(cache);
    for (const file of ['model_quantized.onnx', 'tokenizer.json']) writeFileSync(join(cache, file), 'x');
    copyFileSync(join(lib, 'delegation-router.ts'), join(dir, 'delegation-router.ts'));
    writeFileSync(join(dir, 'delegation-model.ts'), `
      process.on('disconnect', () => process.exit(0));
      process.on('message', (text: string) => {
        if (text.startsWith('hang')) return;
        setTimeout(() => process.send!(text.startsWith('abstain') ? 'abstain' : 'owner'), 30);
      });
      process.send!('ready');`);
    const script = `import {delegationHint} from './delegation-router';
      const route = async (text: string) => (await delegationHint(text))?.details.route ?? null;
      const out: Record<string, unknown> = {};
      out.first = await route('owner one');
      const [a, b] = await Promise.all([route('owner two'), route('owner three')]);
      out.busy = [a, b];
      out.long = await route('owner ' + 'x'.repeat(2100));
      out.abstain = await route('abstain please');
      out.timeout = await route('hang forever');
      console.log(JSON.stringify(out));`;
    expect(JSON.parse(run(dir, script, { ...cleanEnv(), OMP_DELEGATION_MODEL_DIR: cache }))).toEqual({
      first: 'owner', busy: ['owner', null], long: null, abstain: null, timeout: null,
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const realModel = join(homedir(), '.omp/cache/delegation-router/minilm-2c4055b');
test.skipIf(!existsSync(join(realModel, 'model_quantized.onnx')))('the real classifier abstains on prompts over 126 tokens', () => {
  const script = `import {delegationHint} from './delegation-router';
    let warm = null;
    for (let i = 0; i < 40 && !warm; i++) { warm = await delegationHint('작은 버그 하나 고치고 테스트해줘'); if (!warm) await Bun.sleep(250); }
    const words = Array.from({ length: 140 }, (_, i) => 'module' + i).join(' ');
    console.log(JSON.stringify({ warm: warm?.details.route ?? null, long: (await delegationHint(words))?.details.route ?? null, chars: words.length }));`;
  const out = JSON.parse(run(lib, script, { ...cleanEnv(), OMP_DELEGATION_MODEL_DIR: realModel }, 20000));
  expect(out.warm).not.toBeNull();
  expect(out.chars).toBeLessThan(2048);
  expect(out.long).toBeNull();
}, 25000);
