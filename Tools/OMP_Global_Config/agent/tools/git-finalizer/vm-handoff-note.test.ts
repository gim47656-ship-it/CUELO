import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RESULT_MARKER, type Runner } from '../vm-build/remote';
import { vmHandoffNote } from './vm-handoff-note';

test('checked HANDOFF additions yield only confirmed VM paths, and absent mapping or VM is quiet', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vm-handoff-'));
  try {
    await mkdir(join(root, 'project'), { recursive: true });
    await writeFile(join(root, 'project', 'local.txt'), 'local');
    const commit = 'abc123';
    let diffs = 0;
    const git = async (args: string[]) => {
      diffs++;
      expect(args.slice(-3)).toEqual([commit, '--', 'project/HANDOFF.md']);
      return { code: 0, stdout: '+++ b/project/HANDOFF.md\n@@ -1 +1,2 @@\n- `bin/removed.txt`\n+ Review `bin/Debug/CFG/Soft_Set.cfg` and output/operation-manuals/.\n+ `./local.txt` `../../escape.txt`\n' };
    };
    const cfg = 'project/bin/Debug/CFG/Soft_Set.cfg';
    const manuals = 'output/operation-manuals';
    let probes = 0;
    let fail = false;
    const run: Runner = async (command, args) => {
      if (command !== 'ssh') return { code: 1, stdout: '', stderr: '', killed: false };
      probes++;
      const script = Buffer.from(args.at(-1)!.split(' ').at(-1)!, 'base64').toString('utf16le');
      const params = JSON.parse(Buffer.from(script.match(/FromBase64String\('([^']+)'\)/)![1], 'base64').toString());
      expect(params.paths).toContain(cfg);
      expect(params.paths).toContain(manuals);
      for (const bad of ['project/local.txt', 'escape.txt', 'project/bin/removed.txt']) expect(params.paths).not.toContain(bad);
      return { code: fail ? 255 : 0, stdout: fail ? '' : RESULT_MARKER + Buffer.from(JSON.stringify({ paths: [cfg, manuals, 'foreign/path'] })).toString('base64'), stderr: '', killed: false };
    };
    const mapping = (linux: string) => async () => ({ host: 'winboat', repos: [{ linux, vm: 'D:\\사본' }] });
    const deps = { run, readConfig: mapping(root) };
    expect(await vmHandoffNote(root, commit, ['project/a.ts'], git, deps)).toBeUndefined();
    expect(await vmHandoffNote(root, commit, ['project/HANDOFF.md'], git, { run, readConfig: mapping(join(root, 'other')) })).toBeUndefined();
    expect(diffs).toBe(0);
    expect(probes).toBe(0);
    const note = await vmHandoffNote(root, commit, ['project/HANDOFF.md'], git, deps);
    expect(note).toContain('후보');
    expect(note).toContain(`VM 사본에 있음: ${cfg} — 남긴 과제면 지금 VM에서 할 수 있다`);
    expect(note).toContain(`VM 사본에 있음: ${manuals} — 남긴 과제면 지금 VM에서 할 수 있다`);
    expect(note).not.toContain('foreign/path');
    expect(await vmHandoffNote(root, commit, ['project/HANDOFF.md'], async () => ({ code: 0, stdout: '' }), deps)).toBeUndefined();
    expect(probes).toBe(1);
    fail = true;
    expect(await vmHandoffNote(root, commit, ['project/HANDOFF.md'], git, deps)).toBeUndefined();
    expect(probes).toBe(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
