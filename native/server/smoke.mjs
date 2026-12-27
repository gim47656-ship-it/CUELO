// Exercise the launcher, compiled Rust router, auth and shutdown. No model or
// user configuration is required. Only this process's private fixture is used.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';

const root = process.cwd();
const pkg = await Bun.file(join(root, 'package.json')).json();
const socket = createServer();
socket.listen(0, '127.0.0.1');
await once(socket, 'listening');
const { port } = socket.address();
await new Promise((ok, fail) => socket.close(err => err ? fail(err) : ok()));
const base = `http://127.0.0.1:${port}`;
const home = await mkdtemp(join(tmpdir(), 'cuelo-serve-'));
const password = crypto.randomUUID();
const basic = { Authorization: `Basic ${btoa(`omp:${password}`)}` };
const child = spawn(process.execPath, ['--no-env-file', join(root,'bin/cuelo.js'), '--no-open', '-p', String(port)], {
  cwd: home, stdio: ['ignore','pipe','inherit'], detached: true,
  env: {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: join(home, 'agent'),
    NODE_ENV: 'production', CUELO_PASSWORD: password, CUELO_AUTH_FILE: join(home,'auth.json'),
    CUELO_DIST_DIR: process.env.CUELO_DIST_DIR || '.next', NEXT_TELEMETRY_DISABLED: '1',
  },
});
const timeout = AbortSignal.timeout(45000);
const exit = once(child, 'exit');
let checks = 0;
async function request(path, status, options = {}) {
  const response = await fetch(base + path, {signal:timeout, redirect:'manual', ...options});
  assert.equal(response.status, status, `${options.method || 'GET'} ${path}: expected ${status}, got ${response.status}`);
  ++checks;
  return response;
}
const parser = new Bun.Transpiler({loader:'js', target:'browser'});
async function checkScript(path, headers) {
  const resource = await request(path, 200, {headers});
  assert.match(resource.headers.get('content-type'), /javascript/);
  const source = await resource.text();
  assert.ok(source.trim().length > 0, `Empty script ${path}`);
  try { parser.transformSync(source); }
  catch (error) { throw new Error(`Invalid browser script: ${path}`, {cause:error}); }
  return resource;
}
async function checkModule(response, name) {
  const data = new Uint8Array(await response.arrayBuffer());
  assert.deepEqual(data, await Bun.file(join(root, 'public/studio', name)).bytes());
  assert.ok(WebAssembly.validate(data), `Invalid browser module: ${name}`);
}
try {
  let log = '';
  for await (const chunk of child.stdout) {
    log += chunk.toString();
    if (log.includes(`Ready at ${base}`)) break;
  }
  assert.ok(log.includes(`Ready at ${base}`), log);
  assert.match((await request('/', 401)).headers.get('www-authenticate'), /^Basic/);
  await request('/recover', 200);
  await request('/api/sessions', 401);
  await request('/api/attachments', 401, { method:'POST', body:'test' });
  const { headers, body } = await request('/', 200, { headers: { ...basic, 'Accept-Encoding': 'gzip' } });
  const html = await new Response(body).text();
  assert.match(html, /<html/);
  assert.match(headers.get('set-cookie'), /cuelo-known-client=/);
  assert.match(headers.get('content-type'), /^text\/html/);
  const scripts = new Set(Array.from(html.matchAll(/src="(\/_next\/static\/[^"?]+\.js)/g), match => match[1]));
  assert.ok(scripts.size, 'missing browser entry');
  for (const script of scripts) {
    const resource = await checkScript(script, {'Accept-Encoding':'identity'});
    assert.match(resource.headers.get('cache-control'),/immutable/);
    await request(script,304,{headers:{'If-None-Match':resource.headers.get('etag')}});
  }
  await checkScript('/studio/studio.js', basic);
  const renderer = await request('/studio/studio_bg.wasm',200,{headers:{...basic,'Accept-Encoding':'gzip'}});
  assert.equal(renderer.headers.get('content-type'), 'application/wasm');
  assert.equal(renderer.headers.get('content-encoding'), 'gzip');
  await checkModule(renderer, 'studio_bg.wasm');
  await request('/studio/studio_bg.wasm',304,{headers:{...basic,'If-None-Match':renderer.headers.get('etag'),'Accept-Encoding':'gzip'}});
  for (const [accept, encoding] of [['br, gzip','br'], ['br;q=0, gzip','gzip'], ['br;q=0, gzip;q=0, *;q=1',null]]) {
    const asset = await request('/studio/highlights.wasm',200,{headers:{...basic,'Accept-Encoding':accept}});
    assert.equal(asset.headers.get('content-encoding'), encoding);
    assert.equal(asset.headers.get('vary'),'Accept-Encoding');
    await checkModule(asset, 'highlights.wasm');
  }
  await request('/studio/Inter-Regular.ttf',404,{headers:basic});
  for (const [name,type] of [['studio.js',/javascript/],['NOTICE.txt',/text\/plain/],['highlights.wasm',/application\/wasm/]]) {
    const response = await request(`/studio/${name}`,200,{method:'HEAD',headers:basic});
    assert.match(response.headers.get('content-type'),type);
    assert.equal(response.body,null);
  }
  assert.match((await request('/',200,{headers:{...basic,RSC:'1'}})).headers.get('content-type'),/x-component/);
  await request('/.next/cuelo/serve.js',404);
  await request('/_next/server/app/index.html',404);
  assert.equal((await request('/api/client-contract',200,{method:'HEAD', headers:basic})).body,null);
  await request('/api/client-contract',405,{method:'POST',headers:basic});
  const origin = 'https://client.invalid';
  await request('/api/client-contract',403,{headers:{ ...basic, Origin: origin }});
  const preflight = await request('/api/attachments',204,{method:'OPTIONS',headers:{
    Origin:origin,'Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'Authorization',
  }});
  assert.equal(preflight.headers.get('access-control-allow-origin'),origin);
  const pair = await (await request('/api/auth/pair',200,{method:'POST',headers:basic})).json();
  const redeem = '/api/auth/pair/redeem';
  const json = {'Content-Type':'application/json'};
  await request(redeem,415,{method:'POST',body:'invalid'});
  await request(redeem,400,{method:'POST',headers:json,body:'{'});
  await request(redeem,413,{method:'POST',headers:json,body:'x'.repeat(4097)});
  const code = {method:'POST',headers:json,body:JSON.stringify({code:pair.code,deviceName:'local smoke',platform:'android'})};
  const device = await (await request(redeem,200,code)).json();
  await request(redeem,403,code);
  const paired = { Authorization:`Bearer ${device.token}`, Origin: origin };
  const about = await request('/api/client-contract',200,{headers:paired});
  assert.equal(about.headers.get('access-control-allow-origin'),origin);
  const contract = await about.json();
  assert.equal(contract.protocolVersion,1);
  assert.equal(contract.serverVersion,pkg.version);
  assert.equal(contract.coreVersion,pkg.cueloBuild.coreVersion);
  const form = new FormData();
  form.set('file',new File(['테스트'],'notes.txt',{type:'text/plain'}));
  const file = await (await request('/api/attachments',200,{method:'POST',headers:paired,body:form})).json();
  assert.ok(file.path.startsWith(home + '/'));
  assert.equal(await readFile(file.path,'utf8'),'테스트');
  const search = await (await request('/api/sessions/search?q=absent',200,{headers:basic})).json();
  assert.deepEqual(search.hits,[]);
  await request('/api/sessions/bad%XX',400,{headers:basic});
  const events = await request('/api/events/global',200,{headers:paired});
  const reader = events.body.getReader();
  const decode = new TextDecoder();
  let text = '';
  while (!text.includes('\n\n')) {
    const {value,done} = await reader.read();
    assert.ok(!done, 'SSE ended before initial snapshot');
    text += decode.decode(value,{stream:true});
  }
  assert.match(text,/event: snapshot/);
  child.kill('SIGTERM');
  for (;;) {
    const {value,done} = await reader.read();
    if (done) break;
    text += decode.decode(value,{stream:true});
  }
  assert.match(text,/"phase":"RESTARTING"/);
  assert.deepEqual(await exit,[0,null]);
  console.log(`Production ${pkg.version}, OMP ${contract.coreVersion}: ${checks} HTTP checks, signed-in and paired client, streaming upload, SSE restart and clean exit.`);
} finally {
  if (child.exitCode === null && child.signalCode === null) {
    process.kill(-child.pid,'SIGTERM');
    await exit;
  }
  await rm(home,{recursive:true,force:true});
}
