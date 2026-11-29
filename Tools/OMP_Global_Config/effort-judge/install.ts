import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { assets, cache, names, release, verified } from './release';

// Only this explicitly invoked installer uses the network. A damaged existing
// release is reported, never removed; simultaneous installs can share a winner.
export async function install(root = cache, signal = AbortSignal.timeout(120_000)) {
  const dir = join(root, release);
  await mkdir(root, { recursive: true });
  const check = async () => { for (const name of names) await verified(dir, name); };
  if (await stat(dir).then(() => true, err => { if (err.code === 'ENOENT') return false; throw err; })) {
    await check();
    return dir;
  }
  const stage = await mkdtemp(join(root, '.install-'));
  try {
    for (const name of names) {
      // Bound the whole optional download, including a stalled body, so an
      // update can finish with its normal warning and no released partial set.
      const response = await fetch(`https://github.com/tribgames/mixdog/releases/download/${release}/${name}`, { signal });
      if (!response.ok || !response.body) throw new Error(`Download ${name}: HTTP ${response.status}`);
      const [size, digest] = assets[name];
      const hash = createHash('sha256');
      let count = 0;
      async function* checked() {
        for await (const chunk of response.body!) {
          count += chunk.length;
          if (count > size) throw new Error(`Oversized download: ${name}`);
          hash.update(chunk);
          yield chunk;
        }
        if (count !== size || hash.digest('hex') !== digest) throw new Error(`Invalid download: ${name}`);
      }
      await pipeline(checked(), createWriteStream(join(stage, name), { flags: 'wx' }), { signal });
    }
    signal.throwIfAborted();
    try { await rename(stage, dir); }
    catch (err) { if (!['EEXIST', 'ENOTEMPTY'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err; await check(); }
    return dir;
  } finally { await rm(stage, { recursive: true, force: true }); }
}

if (import.meta.main) console.log(await install());
