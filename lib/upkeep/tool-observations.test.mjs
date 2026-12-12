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
    for (const source of ['home', 'office', 'old', 'bad', 'extra']) {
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
      if (source === 'office') run('bash', true, 'private-output', { exitCode: 0 });
      else {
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
    for (const source of ['old', 'extra', 'bad']) assert.match(block(source), /집계가 없거나 불완전해 미측정/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
