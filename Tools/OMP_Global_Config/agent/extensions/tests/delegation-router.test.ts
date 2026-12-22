import { expect, test } from 'bun:test';
import { fork } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const lib = join(import.meta.dir, '../lib');
const cleanEnv = () => {
  const env = { ...process.env };
  delete env.PI_CODING_AGENT_DIR;
  delete env.OMP_AGENT_DIR;
  delete env.OMP_DELEGATION_MODEL_DIR;
  delete env.CUELO_DIR;
  delete env.CUELO_APP_DIR;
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

test('a cold turn abstains after 1.2s without killing warmup, and a later turn reuses the worker', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cuelo-router-cold-'));
  try {
    const cache = join(dir, 'cache');
    mkdirSync(cache);
    for (const file of ['model_quantized.onnx', 'tokenizer.json']) writeFileSync(join(cache, file), 'x');
    copyFileSync(join(lib, 'delegation-router.ts'), join(dir, 'delegation-router.ts'));
    writeFileSync(join(dir, 'delegation-model.ts'), `
      const fs = require('node:fs');
      fs.appendFileSync(process.argv[2] + '/starts', 'x');
      process.on('disconnect', () => process.exit(0));
      process.on('message', (text: string) => setTimeout(() => process.send!(text.startsWith('abstain') ? 'abstain' : 'owner'), 30));
      setTimeout(() => process.send!('ready'), 1800);`);
    const script = `import {delegationHint} from './delegation-router';
      const route = async (text: string) => (await delegationHint(text))?.details.route ?? null;
      const out: Record<string, unknown> = {};
      const started = performance.now();
      out.cold = await route('owner cold');
      out.coldMs = performance.now() - started;
      await Bun.sleep(900);
      out.reused = await route('owner warm');
      out.starts = require('node:fs').readFileSync(${JSON.stringify(join(cache, 'starts'))}, 'utf8').length;
      console.log(JSON.stringify(out));`;
    const out = JSON.parse(run(dir, script, { ...cleanEnv(), OMP_DELEGATION_MODEL_DIR: cache }, 8000));
    expect(out.cold).toBeNull();
    expect(out.coldMs).toBeGreaterThanOrEqual(1100);
    expect(out.coldMs).toBeLessThan(2500);
    expect(out.reused).toBe('owner');
    expect(out.starts).toBe(1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const fakeOnnxRuntime = (marks: string, root: string, mark: string) => {
  const pkg = join(root, 'node_modules', 'onnxruntime-node');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'onnxruntime-node', main: 'index.js' }));
  writeFileSync(join(pkg, 'index.js'), `require('node:fs').appendFileSync(${JSON.stringify(marks)}, ${JSON.stringify(mark)} + '\\n');`);
};

const runModelChild = (modelFile: string, modelDir: string, cwd: string, env: Record<string, string | undefined>) => new Promise<void>((resolve, reject) => {
  const proc = fork(modelFile, [modelDir], {
    execPath: process.execPath, execArgv: ['--no-install'], cwd, env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  proc.once('error', reject);
  proc.once('exit', () => resolve());
});

test('runtime resolution orders CUELO_DIR, app root, /data/cuelo/app and ~/cuelo-run, and ignores an untrusted cwd', async () => {
  const base = mkdtempSync(join(tmpdir(), 'cuelo-router-runtime-'));
  try {
    const dir = join(base, 'lib');
    mkdirSync(dir);
    const modelFile = join(dir, 'delegation-model.ts');
    copyFileSync(join(lib, 'delegation-model.ts'), modelFile);
    const modelDir = join(base, 'model');
    mkdirSync(modelDir);
    for (const file of ['model_quantized.onnx', 'tokenizer.json']) writeFileSync(join(modelDir, file), 'invalid');
    const marks = join(base, 'marks');
    const cueloDir = join(base, 'cuelo-dir');
    fakeOnnxRuntime(marks, cueloDir, 'cuelo');
    const appDir = join(base, 'app-dir');
    fakeOnnxRuntime(marks, appDir, 'app');
    fakeOnnxRuntime(marks, dir, 'beside');
    const home = join(base, 'home');
    fakeOnnxRuntime(marks, join(home, 'cuelo-run'), 'home');
    const untrusted = join(base, 'untrusted');
    mkdirSync(untrusted);
    writeFileSync(join(untrusted, 'package.json'), JSON.stringify({ name: 'cuelo' }));
    fakeOnnxRuntime(marks, untrusted, 'untrusted');
    await runModelChild(modelFile, modelDir, untrusted, { ...cleanEnv(), CUELO_DIR: cueloDir, HOME: home });
    expect(readFileSync(marks, 'utf8')).toBe('cuelo\n');
    rmSync(marks);
    await runModelChild(modelFile, modelDir, untrusted, { ...cleanEnv(), CUELO_APP_DIR: appDir, HOME: home });
    expect(readFileSync(marks, 'utf8')).toBe('app\n');
    rmSync(marks);
    await runModelChild(modelFile, modelDir, untrusted, { ...cleanEnv(), HOME: home });
    // On the Oracle host the real /data/cuelo/app comes before ~/cuelo-run, so the home copy must stay unused.
    const installed = existsSync('/data/cuelo/app/node_modules/onnxruntime-node');
    expect(existsSync(marks) ? readFileSync(marks, 'utf8') : '').toBe(installed ? '' : 'home\n');
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('the CUELO app root is found from the module tree before installed fallbacks', async () => {
  const base = mkdtempSync(join(tmpdir(), 'cuelo-router-approot-'));
  try {
    const appRoot = join(base, 'app');
    const dir = join(appRoot, 'Tools/OMP_Global_Config/agent/extensions/lib');
    mkdirSync(dir, { recursive: true });
    const modelFile = join(dir, 'delegation-model.ts');
    copyFileSync(join(lib, 'delegation-model.ts'), modelFile);
    writeFileSync(join(appRoot, 'package.json'), JSON.stringify({ name: 'cuelo' }));
    const modelDir = join(base, 'model');
    mkdirSync(modelDir);
    for (const file of ['model_quantized.onnx', 'tokenizer.json']) writeFileSync(join(modelDir, file), 'invalid');
    const marks = join(base, 'marks');
    fakeOnnxRuntime(marks, appRoot, 'tree');
    const home = join(base, 'home');
    fakeOnnxRuntime(marks, join(home, 'cuelo-run'), 'home');
    const other = join(base, 'other');
    mkdirSync(other);
    writeFileSync(join(other, 'package.json'), JSON.stringify({ name: 'cuelo' }));
    fakeOnnxRuntime(marks, other, 'cwd');
    await runModelChild(modelFile, modelDir, other, { ...cleanEnv(), HOME: home });
    expect(readFileSync(marks, 'utf8')).toBe('tree\n');
  } finally { rmSync(base, { recursive: true, force: true }); }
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
