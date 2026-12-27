// Next builds the browser bundles and prerenders the two entry pages. Use
// Bun's module graph for server I/O and load route modules on first request.
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { brotliCompressSync, constants } from 'node:zlib';

const root = resolve(import.meta.dir, '../..');
const dist = resolve(root, process.env.CUELO_DIST_DIR || '.next');
const outdir = join(dist, 'cuelo');
const entry = join(outdir, 'serve.ts');
const name = path => relative(root, path).split(sep).join('/');
const paths = async (dir, glob) => (await Array.fromAsync(new Bun.Glob(glob).scan({ cwd: dir, onlyFiles: true, followSymlinks: false }))).sort();
const target = file => JSON.stringify(relative(outdir, resolve(root, file)).split(sep).join('/'));
const source = new Bun.Transpiler({ loader: 'ts' });
const routes = [];
for (const file of await paths(root, 'app/api/**/route.ts')) {
  const path = file.slice(3, -'/route.ts'.length);
  const methods = source.scan(await readFile(join(root, file), 'utf8')).exports.filter(key => /^[A-Z]+$/.test(key));
  if (!methods.length) throw Error(`Missing HTTP methods for ${path}`);
  routes.push(`{path:${JSON.stringify(path)},methods:${JSON.stringify(methods)},load:()=>import(${target(file)})}`);
}
if (!routes.length) throw Error('Missing API routes');

const assets = Object.create(null);
async function add(key, file, mime = Bun.file(file).type || 'application/octet-stream') {
  const raw = await readFile(file);
  const digest = createHash('sha256').update(raw).digest('hex');
  if (assets[key]) throw Error(`Duplicate asset: ${key}`);
  const asset = assets[key] = { file: name(file), mime, tag: `W/"${digest}"` };
  const renderer = key.startsWith('/studio/');
  if (raw.length < 1024 || !renderer && !/\.(?:js|mjs|html|rsc|css|svg|txt|wasm)$/.test(file)) return;
  const zipped = Bun.gzipSync(raw, { level: 6 });
  if (zipped.length >= raw.length) return;
  const gzip = join(outdir, 'gzip', digest);
  await writeFile(gzip, zipped);
  asset.gzip = name(gzip);
  if (renderer) {
    const br = brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } });
    await writeFile(`${gzip}.br`, br);
    asset.brotli = name(`${gzip}.br`);
  }
}
await mkdir(join(outdir, 'gzip'), { recursive: true });
for (const [prefix, dir] of [['/', join(root, 'public')], ['/_next/static/', join(dist, 'static')]]) {
  for (const file of await paths(dir, '**/*')) {
    if (/\.test\.|\.map$/.test(file)) continue;
    await add(prefix + file.split('/').map(encodeURIComponent).join('/'), join(dir, file));
  }
}
const pages = join(dist, 'server/app');
for (const [key, stem] of [['/', 'index'], ['/recover', 'recover']]) {
  await add(key, join(pages, `${stem}.html`), 'text/html; charset=utf-8');
  await add(`rsc:${key}`, join(pages, `${stem}.rsc`), 'text/x-component');
}
await add('error:404', join(pages, '_not-found.html'), 'text/html; charset=utf-8');
await add('/favicon.ico', join(pages, 'favicon.ico.body'), 'image/x-icon');

const pkg = await Bun.file(join(root, 'package.json')).json();
const omp = await Bun.file(join(root, 'node_modules/@oh-my-pi/pi-coding-agent/package.json')).json();
try {
  await writeFile(entry, `import { run } from ${target('lib/server/http.ts')};\nawait run([${routes.join(',\n')}],${JSON.stringify(assets)});\n`);
  const build = await Bun.build({
    entrypoints: [entry], outdir, target: 'bun', format: 'esm', splitting: true,
    packages: 'external', tsconfig: join(root, 'tsconfig.json'), throw: true,
    define: {
      'process.env.NEXT_PUBLIC_APP_VERSION': JSON.stringify(pkg.version),
      'process.env.NEXT_PUBLIC_OMP_VERSION': JSON.stringify(omp.version),
    },
  });
  for (const log of build.logs) console.warn(log);
  console.log(`Server: ${routes.length} API routes, ${Object.keys(assets).length} assets, ${build.outputs.length} modules`);
} finally {
  await rm(entry, { force: true });
}
