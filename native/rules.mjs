// Each .rn file becomes one lazy Wasm instance. Compare the compiled functions
// against actual Rune VM evaluations before updating the checked-in adapter.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, modules, root } from './modules.mjs';

const { target, names } = modules('rules');

function binding({ name, arity, symbol }) {
  const args = Array.from({ length: arity }, (_, index) => `a${index}`);
  const params = args.map(arg => `${arg}: number`).join(', ');
  return `export function ${name}(${params}): number | null {
  if (${args.map(a => `${a} !== (${a} | 0)`).join(' || ')}) return null;
  const vm = load<{ ${symbol}: (${params}) => number }>();
  if (!vm) return null;
  try {
    const value = vm.${symbol}(${args.join(', ')});
    return Number.isInteger(value) ? value : null;
  } catch {
    disable();
    return null;
  }
}`;
}

const temp = mkdtempSync(join(tmpdir(), 'rune-wasm-'));
try {
  for (const group of names) {
    const report = execFileSync('cargo', ['run', '--quiet', '--locked', '--manifest-path', 'native/rulec/Cargo.toml', '--', `native/rules/${group}.rn`],
      { cwd: root, encoding: 'utf8', maxBuffer: 8 << 20, stdio: ['ignore', 'pipe', 'inherit'] });
    const { rust, functions } = JSON.parse(report);
    writeFileSync(join(temp, 'policy.rs'), rust);
    execFileSync('rustc', ['policy.rs', '--edition=2024', '--target=wasm32-unknown-unknown', '--crate-type=cdylib', '-Copt-level=3',
      '-Cpanic=abort', '-Cstrip=symbols', '-Clink-arg=-zstack-size=65536', '-Clink-arg=--max-memory=1048576', '-o', 'policy.wasm'], { cwd: temp, stdio: 'inherit' });
    const bytes = readFileSync(join(temp, 'policy.wasm'));
    const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes));
    let tested = 0;
    for (const { name, symbol, cases } of functions) {
      for (const [args, expected] of cases) {
        const value = exports[symbol](...args);
        if (expected === null ? !Number.isNaN(value) : value !== expected) throw Error(`${name}(${args}): Rune returned ${expected}, Wasm returned ${value}`);
        tested++;
      }
    }
    const text = `// Generated from native/rules/${group}.rn by bun native/rules.mjs ${group}\nimport { kernel } from "./kernel";\nconst { load, disable } = kernel("${bytes.toString('hex')}");\n\n${functions.map(binding).join('\n\n')}\n`;
    const path = join(target, `${group}.rules.ts`);
    if (check) {
      if (readFileSync(path, 'utf8') !== text) throw Error(`${group}: stale generated rules`);
      const adapter = await import(path);
      for (const { name, cases } of functions) {
        for (const [args, expected] of cases) {
          if (adapter[name](...args) !== expected) throw Error(`${name}(${args}): shipped adapter disagrees with Rune`);
        }
      }
    } else writeFileSync(path, text);
    console.log(`${group}: ${functions.length} rules, ${tested} VM comparisons, ${bytes.length} bytes`);
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
