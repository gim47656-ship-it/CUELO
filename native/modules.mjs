import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const check = process.argv.includes('--check');

/** Each product owns its adapters. A full CI check also catches a deleted
 * source file whose old generated adapter would otherwise continue to ship. */
export function modules(kind) {
  const rules = kind === 'rules';
  const source = join(root, 'native', kind);
  const out = ['packages/client/src', 'src/shared', 'lib'].find(dir => existsSync(join(root, dir, 'session-policy.ts')));
  if (!out) throw Error('No client or server module directory found');
  const target = join(root, out, 'native');
  const suffix = rules ? '.rules.ts' : '.wasm.ts';
  const ext = rules ? '.rn' : '.rs';
  let names = process.argv.slice(2).filter(arg => arg !== '--check');
  if (!names.length) {
    names = readdirSync(source).filter(f => f.endsWith(ext)).sort().map(f => f.slice(0, -ext.length));
    if (check) {
      for (const file of readdirSync(target)) {
        if (file.endsWith(suffix) && !names.includes(file.slice(0, -suffix.length))) throw Error(`Orphaned adapter: ${file}`);
      }
    }
  }
  if (!names.length || names.some(name => !/^[a-z][a-z0-9_]*$/.test(name))) throw Error(`Expected one or more valid ${kind} names`);
  if (!check) mkdirSync(target, { recursive: true });
  return { source, target, names };
}
