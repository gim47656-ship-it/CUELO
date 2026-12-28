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
test('a busy worker is waited for; abstaining, over-long and timed-out classification inject nothing instead of solo', () => {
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
      first: 'owner', busy: ['owner', 'owner'], long: null, abstain: null, timeout: null,
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// No model is installed here, so only the request's own structure can produce a hint.
test('a long request is judged by the independent tracks it lists, and a user-set division is left alone', () => {
  const pad = '각 항목은 기존 동작과 저장 형식을 유지하고 관련 시험을 추가한 뒤 실제 화면에서 확인한다.\n'.repeat(6);
  const goals = '세 가지를 구현해줘\n## 구현 목표\n1. 로그인 화면 개편\n2. 백업 서버에 예약 기능 추가\n3. 문서 검색 색인 속도 개선\n';
  const principle = '독립적인 병렬 작업이나 별도 검증이 유리하면 추가 에이전트를 적극 활용한다. 작업 분할은 자율적으로 판단한다.\n';
  const cases: Record<string, [string, string | null]> = {
    goals: [goals + pad, 'parallel'],
    veryLong: [principle + goals + pad.repeat(8), 'parallel'],
    labelled: ['트랙 A: 로그인 화면 개편\n트랙 B: 서버 백업\n' + pad, 'parallel'],
    declared: ['설정 화면 개편과 서버 백업은 서로 독립된 작업이다. 둘 다 구현해줘.\n' + pad, 'parallel'],
    english: ['Please do these:\n1. Add CSV export\n2. Rebuild the settings page\n3. Speed up the search index\n' + 'Keep existing behavior and add tests. '.repeat(8), 'parallel'],
    quoted: ['`서브에이전트 쓰지 마` 문구도 바꾼다.\n' + goals + pad, 'parallel'],
    described: ['지난번에는 Main이 서브에이전트 0명으로 혼자 처리하다 압축을 겪었고 에이전트 3명이 표시됐다.\n' + goals + pad, 'parallel'],
    short: ['1. 오타 수정\n2. 버튼 색\n3. 버전', null],
    principleOnly: [principle + '로그인 버그 하나를 고쳐줘.\n' + pad, null],
    reproduction: ['버그를 고쳐줘\n## 재현 절차\n1. 앱을 연다\n2. 버튼을 누른다\n3. 화면이 하얘진다\n' + pad, null],
    ordered: ['다음을 순서대로 해줘\n1. 스키마 변경\n2. 서버 수정\n3. 화면 연결\n' + pad, null],
    // Steps of one fix and pasted error lines are one piece of work, not tracks.
    procedure: ['Fix the flaky restore test.\n1. Reproduce it in a loop\n2. Bisect the commit\n3. Patch the race\n4. Add a regression test\n5. Run the suite twice\n' + pad, null],
    errorLines: ['아래 오류를 고쳐줘.\n1. TypeError: Cannot read properties of undefined\n2. UnhandledPromiseRejection in rpc-manager.ts:120\n3. ENOENT: no such file\n4. Error: socket hang up\n' + pad, null],
    errorHandling: ['세 가지를 해줘\n1. Error handling 개선\n2. 백업 예약 추가\n3. 검색 색인 속도 개선\n' + pad, 'parallel'],
    investigationFirst: ['세 가지를 해줘\n1. 로그인 지연 원인 분석\n2. 백업 예약 추가\n3. 검색 색인 속도 개선\n4. 설정 화면 개편\n' + pad, 'parallel'],
    // Closing steps, boundaries, section titles and "no dependency on a package" are not tracks.
    closingSteps: ['세션 목록을 고쳐줘\n1. **목록 정렬 수정**: 최근 순으로\n2. **검증 및 게시**: 시험 뒤 올린다\n3. **배포 기록 갱신**: 표를 고친다\n4. **기존 동작 보존**: 저장 형식 그대로\n' + pad, null],
    sections: ['## 1. 목표\n목록 정렬 수정\n## 2. 작업 요청\n최근 순으로\n## 3. 변경 금지 (범위 밖)\n저장 형식\n## 4. 목록 화면 개편\n' + pad, null],
    noPackage: ['외부 pip 패키지 의존성 없는 점검 스크립트 하나를 만들어줘.\n' + pad, null],
    narrated: ['지난 요청은 서로 독립된 3개 영역의 작업이었는데 혼자 처리했다. 안내 문구를 고쳐줘.\n' + pad, null],
    noDependency: ['설정 화면과 백업은 서로 의존 관계가 없다. 둘 다 구현해줘.\n' + pad, 'parallel'],
    goalsAndClosing: [goals + '4. 검증 및 게시\n' + pad, 'parallel'],
    testTool: ['세 가지를 해줘\n1. 테스트 도구 속도 개선\n2. 백업 예약 추가\n3. 배포 화면 개편\n' + pad, 'parallel'],
    englishClosing: ['Do this:\n1. Fix the login bug\n2. Publish the release\n3. Update the deployment record\n4. Preserve existing behavior\n' + pad, null],
    englishSections: ['1. Goals\n2. Scope\n3. Acceptance criteria\n4. Fix the login bug\n' + pad, null],
    noExternalModule: ['외부 모듈 의존성 없는 점검 스크립트 하나를 만들어줘.\n' + pad, null],
    pastWork: ['지난번에는 서로 독립된 작업을 처리했다. 이번에는 로그인 오류 하나만 고쳐줘.\n' + pad, null],
    pastThenNow: ['지난번에는 한 작업만 처리했다. 이번 두 기능은 서로 독립이니 함께 구현해줘.\n' + pad, 'parallel'],
    noDependencyBetween: ['작업 간 의존성이 없다. 설정 화면과 백업을 구현해줘.\n' + pad, 'parallel'],
    closingWordGoal: ['1. 배포 및 롤백 자동화 구현\n2. 백업 예약 추가\n3. 검색 색인 속도 개선\n' + pad, 'parallel'],
    keepingGoal: ['1. 로그인 상태 유지\n2. 백업 예약 추가\n3. 요청 및 응답 캐시 구현\n' + pad, 'parallel'],
    boundaries: ['1. 목록 정렬 수정\n2. 데이터 보존\n3. 하위 호환성 유지\n' + pad, null],
    packageCount: ['외부 패키지 의존성 없는 세 줄짜리 스크립트 하나를 만들어줘.\n' + pad, null],
    discussedBefore: ['Implement the two independent features we discussed yesterday.\n' + pad, 'parallel'],
    discussedBeforeKorean: ['어제 얘기했는데 서로 독립된 두 기능을 구현해줘.\n' + pad, 'parallel'],
    countedWork: ['의존성 없는 두 작업을 각각 구현해줘.\n' + pad, 'parallel'],
    packageModules: ['외부 패키지 의존성 없는 두 모듈로 된 도구 하나를 만들어줘.\n' + pad, null],
    englishPast: ['Yesterday we completed three independent features. Fix the login bug today.\n' + pad, null],
    reading: ['이 문서를 요약해줘\n1. 로그인\n2. 결제\n3. 백업\n' + pad, null],
    solo: [goals + pad + '서브에이전트 쓰지 말고 혼자 처리해줘.', null],
    conditionalBan: [goals + pad + '필요하면 물어보고 서브에이전트는 쓰지 마.', null],
    count: [goals + pad + '메이커 2명한테 나눠서 맡겨줘.', null],
    countFirst: [goals + pad + '3명의 에이전트로 진행해줘.', null],
    englishBan: [goals + pad + "Don't use subagents.", null],
    englishAgentBan: [goals + pad.repeat(8) + 'Do not use agents.', null],
    englishAvoid: [goals + pad + 'Avoid agents.', null],
    englishCount: [goals + pad + 'Use three agents.', null],
    englishFeature: [goals + pad + 'Never show agents without a title in the list.', 'parallel'],
    englishFeatureName: [goals + pad + 'Rename the No Agents Available banner.', 'parallel'],
    englishWithout: [goals + pad + 'Finish this without agents.', null],
  };
  const script = `import {delegationHint} from './delegation-router';
    const out = {};
    for (const [name, [text]] of Object.entries(${JSON.stringify(cases)})) out[name] = (await delegationHint(text))?.details.route ?? null;
    console.log(JSON.stringify(out));`;
  const out = JSON.parse(run(lib, script, { ...cleanEnv(), OMP_DELEGATION_MODEL_DIR: join(tmpdir(), 'cuelo-no-model') }));
  expect(out).toEqual(Object.fromEntries(Object.entries(cases).map(([name, [, route]]) => [name, route])));
});

test('features named after agents still reach the classifier, while instructions and "go on" do not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cuelo-router-words-'));
  try {
    const cache = join(dir, 'cache');
    mkdirSync(cache);
    for (const file of ['model_quantized.onnx', 'tokenizer.json']) writeFileSync(join(cache, file), 'x');
    copyFileSync(join(lib, 'delegation-router.ts'), join(dir, 'delegation-router.ts'));
    writeFileSync(join(dir, 'delegation-model.ts'), `
      process.on('disconnect', () => process.exit(0));
      process.on('message', () => process.send!('solo'));
      process.send!('ready');`);
    const seen = ['서브에이전트 카드 제목이 안 보이는 버그 고쳐줘', '병렬 처리 버그를 고쳐줘', '위임 라우터 문구를 바꿔줘', 'Fix the solo mode button'];
    const skipped = ['혼자 처리해줘', '서브에이전트 없이 해줘', '병렬로 진행해줘', '메이커한테 맡겨줘', 'Do this alone', 'Use two makers for this', '계속해줘', '응 그렇게 해'];
    const script = `import {delegationHint} from './delegation-router';
      const out = [];
      for (const text of ${JSON.stringify([...seen, ...skipped])}) out.push((await delegationHint(text))?.details.route ?? null);
      console.log(JSON.stringify(out));`;
    expect(JSON.parse(run(dir, script, { ...cleanEnv(), OMP_DELEGATION_MODEL_DIR: cache }))).toEqual([...seen.map(() => 'solo'), ...skipped.map(() => null)]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a one-line request for one task gets no parallel hint even when the classifier says so', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cuelo-router-one-'));
  try {
    const cache = join(dir, 'cache');
    mkdirSync(cache);
    for (const file of ['model_quantized.onnx', 'tokenizer.json']) writeFileSync(join(cache, file), 'x');
    copyFileSync(join(lib, 'delegation-router.ts'), join(dir, 'delegation-router.ts'));
    writeFileSync(join(dir, 'delegation-model.ts'), `
      process.on('disconnect', () => process.exit(0));
      process.on('message', () => process.send!('parallel'));
      process.send!('ready');`);
    const one = ['일단 최적화해서 올려.', '그리고 저거 데모 개선 좀 해줘라.', 'Optimize it now', 'Fix the typo in src/main.ts', 'Please, fix the login bug.'];
    const several = ['로그인 화면과 백업 서버를 개편해줘', '서로 독립된 기능을 개발해줘', 'Build the page and the service'];
    const script = `import {delegationHint} from './delegation-router';
      const out = [];
      for (const text of ${JSON.stringify([...one, ...several])}) out.push((await delegationHint(text))?.details.route ?? null);
      console.log(JSON.stringify(out));`;
    expect(JSON.parse(run(dir, script, { ...cleanEnv(), OMP_DELEGATION_MODEL_DIR: cache }))).toEqual([...one.map(() => null), ...several.map(() => 'parallel')]);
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

test.skipIf(!existsSync(join(realModel, 'model_quantized.onnx')))('the real classifier keeps clear requests and abstains on unclear ones', () => {
  const expected = {
    'README 오타 고쳐줘': 'solo',
    '작은 버그 하나 고치고 테스트해줘': 'solo',
    '설정 화면, 백업 서버, 문서 검색을 서로 독립적으로 개발해줘': 'parallel',
    '세션 저장 구조를 전면 재설계해줘': null,
    '결제 모듈과 알림 모듈을 각각 새로 만들어줘': null,
    'Rename this function': null,
  };
  const script = `import {delegationHint} from './delegation-router';
    for (let i = 0; i < 40 && !(await delegationHint('작은 버그 하나 고치고 테스트해줘')); i++) await Bun.sleep(250);
    const out = {};
    for (const text of ${JSON.stringify(Object.keys(expected))}) out[text] = (await delegationHint(text))?.details.route ?? null;
    console.log(JSON.stringify(out));`;
  expect(JSON.parse(run(lib, script, { ...cleanEnv(), OMP_DELEGATION_MODEL_DIR: realModel }, 20000))).toEqual(expected);
}, 25000);

test('sessions with their own copy of the router share one worker, and a turn waits for one other at most', () => {
  const root = mkdtempSync(join(tmpdir(), 'cuelo-router-shared-'));
  try {
    const cache = join(root, 'cache');
    mkdirSync(cache);
    for (const file of ['model_quantized.onnx', 'tokenizer.json']) writeFileSync(join(cache, file), 'x');
    for (const copy of ['a', 'b']) {
      mkdirSync(join(root, copy));
      copyFileSync(join(lib, 'delegation-router.ts'), join(root, copy, 'delegation-router.ts'));
      writeFileSync(join(root, copy, 'delegation-model.ts'), `
        require('node:fs').appendFileSync(process.argv[2] + '/starts', 'x');
        process.on('disconnect', () => process.exit(0));
        process.on('message', (text: string) => setTimeout(() => process.send!(text.split(' ')[0]), 30));
        process.send!('ready');`);
    }
    const script = `import * as a from './a/delegation-router'; import * as b from './b/delegation-router';
      a.warmDelegationRouter(); b.warmDelegationRouter();
      await Bun.sleep(700);
      const route = async (module: typeof a, text: string) => (await module.delegationHint(text))?.details.route ?? null;
      const routes = await Promise.all([route(a, 'owner x'), route(b, 'solo x')]);
      routes.push(...await Promise.all([route(b, 'parallel x'), route(a, 'owner y'), route(b, 'solo y')]));
      console.log(JSON.stringify({ routes, starts: require('node:fs').readFileSync(${JSON.stringify(join(cache, 'starts'))}, 'utf8').length }));`;
    const out = JSON.parse(run(root, script, { ...cleanEnv(), OMP_DELEGATION_MODEL_DIR: cache }));
    expect(out).toEqual({ routes: ['owner', 'solo', 'parallel', 'owner', null], starts: 1 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
