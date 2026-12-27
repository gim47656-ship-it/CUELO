// Maintainer build. Runtime releases carry the compiled kernels, not a toolchain.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, modules } from './modules.mjs';

const { source, target, names } = modules('kernels');
const temp = mkdtempSync(join(tmpdir(), 'rust-kernels-'));
try {
  for (const name of names) {
    const binary = join(temp, `${name}.wasm`);
    execFileSync('rustc', [`${name}.rs`, '--edition=2024', '--crate-type=cdylib', '--target=wasm32-unknown-unknown',
      '-Copt-level=3', '-Clto=fat', '-Ccodegen-units=1', '-Cpanic=abort', '-Cstrip=symbols', '-Clink-arg=-zstack-size=65536',
      '-Clink-arg=--max-memory=67108864', '-o', binary], { cwd: source, stdio: 'inherit' });
    const bytes = readFileSync(binary);
    const compiled = new WebAssembly.Module(bytes);
    if (WebAssembly.Module.imports(compiled).length) throw Error(`${name}: kernels must not depend on host imports`);
    const filename = join(target, `${name}.wasm.ts`);
    const text = `// Generated from native/kernels/${name}.rs by bun native/build.mjs ${name}\nimport { kernel } from "./kernel";\nexport const { load, disable } = kernel("${bytes.toString('hex')}");\n`;
    if (check) {
      if (readFileSync(filename, 'utf8') !== text) throw Error(`${name}: stale generated module`);
      const adapter = await import(filename);
      if (!adapter.load()?.memory) throw Error(`${name}: the shipped client cannot load the kernel`);
    } else writeFileSync(filename, text);
    console.log(`${name}: ${bytes.length} bytes`);
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
