import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseHandoff } from './handoff.ts';
import { scanSessions } from './sessions.ts';
import { buildNightlyExport, cloudCheckItems, planInboxRun, readNightlyInbox } from './nightly-inbox.ts';

const now = new Date('2026-11-01T19:30:00Z');
test('cloud marker before the date reaches the nightly selection only after KST cutoff', () => {
  const items = parseHandoff(`## 다음 행동
- **A(10-01, 클라우드 점검 11-01):** 확인
- **B(클라우드 점검 11-01, PC별 확인):** 확인
- **C(클라우드 점검 11-02):** 오늘
- **D(클라우드 점검 11-01 완료):** 과거`, 'HANDOFF.md', now);
  assert.deepEqual(cloudCheckItems(items).map(i => i.ref.title[0]), ['A', 'B']);
  assert.equal(items[2].dueDate, '2026-11-02');
  assert.equal(items[3].dueDate, null);
});

test('per-PC tool counts survive the inbox without arguments, duplicate calls or inferred success', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tool-counts-'));
  const report = JSON.parse(readFileSync(new URL('./fixture-report.json', import.meta.url), 'utf8'));
  try {
    for (const source of ['home', 'office', 'old', 'legacy', 'bad', 'extra']) {
      const dir = join(root, source);
      mkdirSync(dir);
      const timestamp = now.toISOString();
      const rows = [{ type: 'session', timestamp, id: 'private-session' }];
      const add = message => rows.push({ type: 'message', timestamp, id: `m${rows.length}`, message });
      const run = (name, isError, text, details) => {
        const id = `private-call${rows.length}`;
        add({ role: 'assistant', content: [{ type: 'toolCall', id, name, arguments: { path: 'xd://private-path' } }] });
        add({ role: 'toolResult', toolName: name, toolCallId: id, isError, details, content: [{ type: 'text', text }] });
      };
      if (source === 'home') {
        rows.push({ type: 'custom', customType: 'prompt-prefix-ledger', timestamp, id: 'record', data: { key: 'private-key' } });
        for (const isError of [false, true]) {
          const id = `ref-${rows.length}`;
          add({ role: 'assistant', provider: 'anthropic', content: [{ type: 'toolCall', id, name: 'read', arguments: { path: 'skill://unslop-code/references/module-slop.md' } }] });
          add({ role: 'toolResult', toolName: 'read', toolCallId: id, isError, content: 'private-output' });
        }
      }
      if (source === 'office') {
        rows.push({ type: 'custom', customType: 'prompt-prefix-ledger', timestamp, id: 'record' });
        run('bash', true, 'private-output', { exitCode: 0 });
      } else {
        for (let i = 0; i < 2; i++) {
          run('bash', false, 'private-output', { exitCode: 1 });
          add({ role: 'developer', content: '[임시 스크립트 사전 확인] 오류 문구로 추정한 안내입니다. 해당한다면 전체 검사를 다시 돌리기 전에 확인하세요.' });
        }
        run('bash', false, 'unknown');
        run('read', true, 'missing');
        run('ego_browser', true, 'task space not found');
        run('ego_browser', true, 'page.waitForTimeout is not a function');
        run('edit', true, 'Skipped due to interruption');
      }
      if (source !== 'old') for (const file of ['a', 'copy']) writeFileSync(join(dir, `${file}.jsonl`), rows.map(x => JSON.stringify(x)).join('\n') + '\n');
      const { toolObservations } = await scanSessions(dir, now.getTime(), [], [], true);
      const b = buildNightlyExport({ source, now, report, skillCandidates: [], errorsBySignature: {}, toolObservations });
      if (source === 'legacy') delete b.toolObservations.followup;
      if (source === 'bad') b.toolObservations.bash.errors = 3;
      if (source === 'extra') b.toolObservations.read.path = 'private-path';
      else assert.doesNotMatch(JSON.stringify(b), /private-/);
      writeFileSync(join(root, `${source}.json`), JSON.stringify(b));
    }
    const { bundles } = readNightlyInbox(root, now);
    const bySource = Object.fromEntries(bundles.map(b => [b.source, b.toolObservations]));
    assert.deepEqual(bySource.home.bash, { calls: 3, results: 2, errors: 2 });
    assert.deepEqual(bySource.office.bash, { calls: 1, results: 1, errors: 0 });
    assert.equal(bySource.home.edit.errors, 0);
    for (const key of ['xdReadErrors', 'spaceMissing', 'timeoutMethod', 'scratchRepeats']) assert.equal(bySource.home[key], 1, key);
    const { prompt } = planInboxRun(bundles, null, now, [], '/repo', '/outbox', { status: 'ok', repo: 'x/y', issues: [], partial: false });
    const block = s => prompt.split(`# ${s}\n`)[1].split('\n# ')[0];
    assert.match(block('home'), /bash: 호출 3, 판정 2, 오류 2/);
    assert.match(block('office'), /bash: 호출 1, 판정 1, 오류 0/);
    assert.match(block('home'), /단독 읽기 성공 1건/);
    assert.match(block('home'), /Anthropic 응답 2건, prompt-prefix-ledger 기록 1건/);
    assert.match(block('office'), /Anthropic 응답 0건, prompt-prefix-ledger 기록 1건/);
    assert.match(block('office'), /캐시 장부 빈도 미측정/);
    assert.match(block('legacy'), /설계 참고 자료 열람 미측정/);
    assert.doesNotMatch(block('legacy'), /prompt-prefix-ledger 기록/);
    assert.match(block('legacy'), /bash: 호출 3, 판정 2/);
    for (const source of ['old', 'extra', 'bad']) assert.match(block(source), /집계가 없거나 불완전해 미측정/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('nightly dispatch and resumed Maker observations stay numeric and separate by PC', async () => {
  const root = mkdtempSync(join(tmpdir(), 'maker-counts-'));
  const report = JSON.parse(readFileSync(new URL('./fixture-report.json', import.meta.url), 'utf8'));
  try {
    for (const source of ['home', 'office', 'old', 'bad', 'empty']) {
      const dir = join(root, source);
      mkdirSync(join(dir, 'cwd', 'children'), { recursive: true });
      const save = (path, entries) => writeFileSync(join(dir, 'cwd', path), entries.map((e, i) =>
        JSON.stringify({ id: `private-${path}-${i}`, timestamp: now.toISOString(), ...e })).join('\n') + '\n');
      const msg = message => ({ type: 'message', message });
      const result = (toolName, isError, details) => msg({ role: 'toolResult', toolName, toolCallId: toolName, isError, details, content: 'private-output' });
      if (source !== 'empty') {
        save('main.jsonl', [
          msg({ role: 'assistant', content: ['bash', 'task', 'lab_goal'].map(name => ({ type: 'toolCall', id: name, name })) }),
          result('task', false, source === 'home' ? { refused: { by: 'command-guard' } } : { stage: 'pending', jobId: 'private-job' }),
          result('bash', false, { toolCommands: [{ tool: 'lab_goal', mode: 'execute', exitCode: 0 }, { tool: 'lab_goal', mode: 'help', exitCode: 0 }] }),
        ]);
        const init = { type: 'session_init', agent: 'maker', resolvedModel: 'private-gpt-astra', systemPrompt: ['private-memory'] };
        const answer = msg({ role: 'assistant', usage: { input: 42000 }, content: [] });
        save('children/maker.jsonl', [
          init, { type: 'custom', customType: 'memory_recall', data: { text: 'private-memory' } },
          { type: 'custom', customType: 'system-prompt-digest', data: 'a' }, answer,
          result('yield', false, { refused: { by: 'thin-main' } }), { type: 'custom_message', customType: 'irc:incoming' }, answer,
          result('yield', false), { type: 'custom_message', customType: 'irc:incoming', content: 'private-message' },
          ...(source === 'office' ? [{ ...init, systemPrompt: ['lost'] }, { type: 'custom', customType: 'system-prompt-digest', data: 'b' }] : []),
          msg({ role: 'assistant', usage: { cacheWrite: 42000 }, content: [] }),
        ]);
      }
      const scan = await scanSessions(dir, now.getTime(), [], [], true, [], join(dir, 'index.db'));
      const bundle = buildNightlyExport({ source, now, report, skillCandidates: [], errorsBySignature: {},
        makerObservations: source === 'old' ? undefined : scan.makerObservations,
        deployBudget: { covered: source !== 'home', count: 0, cents: 0 } });
      assert.doesNotMatch(JSON.stringify(bundle), /private-/);
      if (source === 'bad') bundle.makerObservations.extra = 'private-model';
      writeFileSync(join(root, `${source}.json`), JSON.stringify(bundle));
    }
    const { bundles } = readNightlyInbox(root, now);
    const { prompt } = planInboxRun(bundles, null, now, [], '/repo', '/outbox', { status: 'ok', repo: 'x/y', issues: [], partial: false });
    const block = s => prompt.split(`# ${s}\n`)[1].split('\n# ')[0];
    assert.match(block('home'), /Main 도구 3회.*직접 1회와 bash 실행 1회.*판정 1회 중 오류 1회/);
    assert.match(block('home'), /회상 비교 1건 중 불일치 0건/);
    assert.match(block('home'), /배포 외 다시 쓰기 미측정/);
    assert.match(block('office'), /판정 1회 중 오류 0회/);
    assert.match(block('office'), /Astra 1,/);
    assert.match(block('office'), /회상 비교 1건 중 불일치 1건/);
    assert.match(block('office'), /하위 요청 3건 중 배포 외 시스템 프롬프트 변경으로 다시 쓰기 1건/);
    for (const s of ['old', 'bad', 'empty']) assert.match(block(s), /담당자 발주와 재개 미측정/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
