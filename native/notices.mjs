// Cargo's resolved platform graph, not a copy of the developer's registry.
// The same generator runs for locally packaged and CI-verified builds.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function packages(cwd, target = 'wasm32-unknown-unknown') {
  const metadata = execFileSync('cargo', ['metadata', '--locked', '--offline', '--format-version', '1',
    '--filter-platform', target], { cwd, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  return JSON.parse(metadata).packages;
}

export function notices(dependencies) {
  const licenses = new Map();
  for (const pkg of dependencies) {
    if (!pkg.source?.startsWith('registry+')) continue;
    const dir = dirname(pkg.manifest_path);
    const files = readdirSync(dir).filter(name => /^LICENSE(?:-MIT(?:\.md)?|-UNICODE|\.httprouter)?$/.test(name)).sort();
    if (!files.length || !pkg.license.includes('MIT')) throw new Error(`Review license terms for ${pkg.name}`);
    for (const file of files) {
      const body = readFileSync(join(dir, file), 'utf8').trim();
      if (!licenses.has(body)) licenses.set(body, []);
      licenses.get(body).push(`${pkg.name} ${pkg.version}`);
    }
  }
  return [...licenses].map(([text, names]) => `${names.sort().join(', ')}\n\n${text}`).sort().join('\n\n') + '\n';
}
