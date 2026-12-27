import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const registry = resolve(process.env.CARGO_HOME || join(homedir(), '.cargo'));
const version = '0.2.131';

/** Download only for maintainers rebuilding the checked-in Rust applications. */
export function bindgen(work) {
  let tool = process.env.WASM_BINDGEN || Bun.which('wasm-bindgen');
  if (!tool) {
    if (process.platform !== 'linux' || process.arch !== 'x64') throw Error(`Install wasm-bindgen-cli ${version}`);
    const name = `wasm-bindgen-${version}-x86_64-unknown-linux-musl`;
    const file = join(work, 'cli.tar.gz');
    execFileSync('curl', ['-fsSL', '--max-time', '120', `https://github.com/wasm-bindgen/wasm-bindgen/releases/download/${version}/${name}.tar.gz`, '-o', file]);
    const digest = createHash('sha256').update(readFileSync(file)).digest('hex');
    if (digest !== '98086fb6ceb07d67906c476c7d1ea86fa1a0c6b8ccf5d1023acdaf7088fec862') throw Error('wasm-bindgen release digest mismatch');
    execFileSync('tar', ['-xzf', file, '-C', work, '--strip-components=1', `${name}/wasm-bindgen`]);
    tool = join(work, 'wasm-bindgen');
  }
  if (execFileSync(tool, ['--version'], { encoding: 'utf8' }).trim() !== `wasm-bindgen ${version}`) throw Error(`Expected wasm-bindgen-cli ${version}`);
  return tool;
}
