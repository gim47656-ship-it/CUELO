import { lstat, readFile, realpath } from "node:fs/promises";
import { posix, resolve } from "node:path";
import { configPath, parseConfig } from "../vm-build/index";
import { runProcess, runRemote, vmHintRunner, type Runner } from "../vm-build/remote";
import { findMapping, type VmBuildConfig } from "../vm-build/sync";

type Git = (args: string[], signal: AbortSignal) => Promise<{ code: number; stdout: string }>;
const CHECK = String.raw`
$found = @()
foreach ($path in $P.paths) {
  if (Test-Path -LiteralPath (Join-Path $P.repo $path)) { $found += $path }
}
Emit @{ paths = $found }
`;

function candidates(diff: string, file: string): string[] {
  const result = new Set<string>();
  let hunk = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('@@ ')) { hunk = true; continue; }
    if (!hunk || !line.startsWith('+')) continue;
    const body = line.slice(1);
    const tokens = [...body.matchAll(/`([^`\r\n]+)`|([^\s`<>|"']+\/[^\s`<>|"']*)/g)];
    for (const match of tokens) {
      const path = (match[1] ?? match[2].replace(/^[([{]+|[)\]},;:.]+$/g, '')).replace(/\\/g, '/');
      if (!path.includes('/') || /[:\x00-\x1f\x7f*?<>|]/.test(path) || path.startsWith('/')) continue;
      for (const base of [posix.dirname(file), '.']) {
        const name = posix.normalize(posix.join(base, path));
        if (name === '.' || name.startsWith('../') || name.split('/').some((part) => part.toLowerCase() === '.git')) continue;
        result.add(name.replace(/\/$/, ''));
        if (result.size >= 24) return [...result];
      }
    }
  }
  return [...result];
}

export async function vmHandoffNote(root: string, commit: string, files: string[], git: Git, deps: {
  run?: Runner;
  readConfig?: () => Promise<VmBuildConfig>;
  signal?: AbortSignal;
} = {}): Promise<string | undefined> {
  const handoffs = files.filter((file) => posix.basename(file) === 'HANDOFF.md');
  if (!handoffs.length || process.platform !== 'linux') return;
  const deadline = AbortSignal.timeout(3_000);
  const signal = deps.signal ? AbortSignal.any([deadline, deps.signal]) : deadline;
  if (signal.aborted) return;
  const run: Runner = (command, args, options) => (deps.run ?? runProcess)(command, args, { ...options, signal });
  const stopped = Promise.withResolvers<undefined>();
  const abort = () => stopped.resolve(undefined);
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([stopped.promise, (async () => {
      const config = await (deps.readConfig ?? (async () => {
        const path = configPath();
        return parseConfig(await readFile(path, { encoding: 'utf8', signal }), path);
      }))();
      const mapping = await findMapping(config, await realpath(root), run);
      const paths = new Set<string>();
      for (const file of handoffs) {
        if (signal.aborted || paths.size >= 24) break;
        const diff = await git(['--literal-pathspecs', 'show', '--format=', '--no-ext-diff', '--no-textconv', '--unified=0', '--first-parent', commit, '--', file], signal);
        if (diff.code !== 0) continue;
        for (const name of candidates(diff.stdout, file)) {
          if (paths.size >= 24 || signal.aborted) break;
          if (await lstat(resolve(root, name)).then(() => false, (err) => err.code === 'ENOENT')) paths.add(name);
        }
      }
      if (paths.size === 0 || signal.aborted) return;
      const reply = await runRemote<{ paths?: unknown }>(vmHintRunner(run, config.host), config.host, CHECK, { repo: mapping.vm, paths: [...paths] }, 3_000);
      if (!Array.isArray(reply?.paths)) return;
      const found = [...paths].filter((name) => reply.paths instanceof Array && reply.paths.includes(name));
      if (found.length) return ['경로 표기를 바탕으로 찾은 후보이므로 남긴 과제인지는 확인이 필요하다.',
        ...found.map((name) => `VM 사본에 있음: ${name} — 남긴 과제면 지금 VM에서 할 수 있다`)].join('\n');
    })().catch(() => undefined)]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
