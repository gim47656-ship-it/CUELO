import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('candidate lint catches committed increases; local history may predate suppressions', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'lint-base-'));
  try {
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
    const check = (env = {}) => spawnSync(process.execPath, [join(import.meta.dir, 'check-eslint-suppressions.mjs')], {
      cwd, encoding: 'utf8', env: { PATH: process.env.PATH, ...env },
    });
    git('init', '-q');
    git('commit', '-qm', 'before lint', '--allow-empty');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const file = 'eslint-suppressions.json';
    for (const count of [1, 2]) {
      writeFileSync(join(cwd, file), JSON.stringify({ 'a.ts': { refs: { count } } }));
      git('add', file);
      git('commit', '-qm', `count ${count}`);
    }
    const local = check();
    assert.equal(local.status, 0, local.stderr);
    assert.match(local.stderr, /Unavailable baseline/);
    const event = join(cwd, 'event.json');
    writeFileSync(event, '{}');
    const candidate = check({ GITHUB_EVENT_PATH: event, ESLINT_BASE_SHA: git('rev-parse', 'HEAD^') });
    assert.notEqual(candidate.status, 0);
    assert.match(candidate.stderr, /refs: 2 \(limit 1\)/);
    assert.notEqual(check({ ESLINT_BASE_SHA: git('rev-parse', 'HEAD^^') }).status, 0);
    git('update-ref', 'refs/remotes/origin/main', 'HEAD^');
    const blob = git('rev-parse', `HEAD^:${file}`);
    rmSync(join(cwd, '.git/objects', blob.slice(0, 2), blob.slice(2)));
    const broken = check();
    assert.notEqual(broken.status, 0);
    assert.match(broken.stderr, /Cannot read existing baseline/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
