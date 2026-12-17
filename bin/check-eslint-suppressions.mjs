import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const file = 'eslint-suppressions.json';
const current = JSON.parse(readFileSync(file, 'utf8'));
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
// Check uncommitted edits against HEAD and committed edits against their base.
const bases = new Set(['HEAD']);
if (process.env.GITHUB_EVENT_PATH) {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const base = event.pull_request?.base?.sha ?? event.before;
  if (base && !/^0+$/.test(base)) bases.add(base);
} else if (git('branch', '-r', '--list', 'origin/main')) {
  bases.add(git('merge-base', 'origin/main', 'HEAD'));
}
for (const base of bases) {
  const previous = JSON.parse(git('show', `${base}:${file}`));
  let total = 0;
  for (const [path, rules] of Object.entries(current)) {
    if (!Object.hasOwn(previous, path)) throw new Error(`New suppression file: ${path}`);
    for (const [rule, { count }] of Object.entries(rules)) {
      const limit = previous[path][rule]?.count ?? 0;
      if (!Number.isSafeInteger(count) || count < 1 || count > limit) {
        throw new Error(`${path} ${rule}: ${count} (limit ${limit})`);
      }
      total += count;
    }
  }
  if (total > 56) throw new Error(`ESLint suppressions: ${total} (limit 56)`);
}
