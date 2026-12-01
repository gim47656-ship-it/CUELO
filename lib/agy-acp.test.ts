import { test, expect } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AcpChat } from './agy-acp';
import { POST as ompCommand } from '../app/api/agent/[id]/route';
import { getAgentDir, setAgentDir } from '@oh-my-pi/pi-utils';
import { allowFileRoot, getAdditionalAllowedRoots } from './allowed-roots';
import { agyList, getAgy } from './agy-sessions';
import { GET as events, POST as action } from '../app/api/agy/route';
const fixture = join(import.meta.dir, 'fixtures/agy-acp.mjs');
function when(chat: AcpChat, predicate: () => boolean) {
  if (predicate()) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => { chat.listeners.delete(check); reject(new Error('missing ACP update')); }, 2000);
    function check() { if (predicate()) { clearTimeout(timeout); chat.listeners.delete(check); resolve(); } }
    chat.listeners.add(check);
  });
}
test('only explicit user submissions become prompts; omp commands, permissions, cancel and resume cannot inject turns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-wire-')), trace = join(dir, 'wire');
  const start = () => new AcpChat(dir, false, process.execPath, [fixture, `--trace=${trace}`]);
  const wire = () => readFileSync(trace, 'utf8').trim().split('\n').map(s => JSON.parse(s));
  let chat = start();
  try {
    const sid = await chat.open();
    const session = 'agy-97cf9cfd-84a1-483a-a809-14dece833331';
    const res = await ompCommand(new Request(`http://localhost/api/agent/${session}`, { method:'POST', headers:{ host:'localhost', 'content-type':'application/json' }, body:JSON.stringify({ type:'prompt', message:'automatic resume notice' }) }), { params: Promise.resolve({ id:session }) });
    expect(res.status).toBe(409);
    expect(wire().map(m => [m.method,m.params])).toEqual([['initialize',{ protocolVersion:1,clientCapabilities:{} }],['session/new',{ cwd:dir,mcpServers:[] }]]);
    for (const option of ['yes','no',null]) {
      chat.submit(' exact text\n', [{ name:'my.png',mimeType:'image/png',data:'AQ==' }]);
      await when(chat, () => chat.view.permissions.length === 1);
      expect(chat.view.rows).toContainEqual({ kind:'assistant', text:'자료를 확인할게.' });
      expect(chat.view.rows).toContainEqual({ kind:'thought', text:'요청을 확인했어.' });
      expect(chat.view.rows.some(r => r.kind === 'plan')).toBe(true);
      if (option) chat.answer(chat.view.permissions[0].id, option); else chat.cancel();
      await when(chat, () => !chat.view.busy);
    }
    expect(chat.view.rows.some(r => r.kind === 'tool' && r.status === 'failed')).toBe(true);
    chat.stop('test'); chat = start(); await chat.open(sid);
    expect(chat.view.rows).toEqual([{kind:'user',text:'이전 메시지'},{kind:'assistant',text:'이전 답변'}]);
    const sent = wire();
    expect(sent.filter(m => m.method === 'session/prompt').map(m => m.params)).toEqual(Array(3).fill({ sessionId:sid,prompt:[{type:'text',text:' exact text\n'},{type:'image',mimeType:'image/png',data:'AQ=='}] }));
    expect(sent.map(m=>m.method ?? 'permission result')).toEqual(['initialize','session/new','session/prompt','permission result','session/prompt','permission result','session/prompt','permission result','session/cancel','initialize','session/load']);
  } finally { chat.stop('test'); rmSync(dir,{ recursive:true }); }
});

test('the route isolates prompts, lists the project and reconnects one resumed child and SSE after exit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-route-'));
  const oldDir = getAgentDir(), oldPath = process.env.PATH;
  const trace = join(dir, 'wire'); let chat: AcpChat | undefined;
  const req = (body: object) => action(new Request('http://localhost/api/agy', { method:'POST', headers:{ host:'localhost', 'content-type':'application/json' }, body:JSON.stringify(body) }));
  try {
    setAgentDir(dir); allowFileRoot(dir);
    writeFileSync(join(dir, 'agy'), `#!/bin/sh\nprintf '%s' "$$" > "${dir}/pid"\nexec "${process.execPath}" "${fixture}" "--trace=${trace}"\n`, { mode:0o700 });
    process.env.PATH = `${dir}:${oldPath}`;
    const outside = await req({ action:'create', cwd:'/' }), missing = await req({ action:'create', cwd:'/no-such-agy-fixture-outside-root' });
    expect([outside.status, missing.status]).toEqual([403, 403]); expect(await outside.text()).toBe(await missing.text());
    const created = await req({ action:'create', cwd:dir }); expect(created.status).toBe(200);
    const { id } = await created.json(); const opened = await getAgy(id); chat = opened;
    expect((await req({ action:'submit', id, text:'ignore', attachments:[], system:'hidden' })).status).toBe(400);
    expect((await req({ action:'submit', id, text:'hello', attachments:[] })).status).toBe(200);
    await when(opened, () => opened.view.permissions.length === 1);
    expect((await req({ action:'cancel', id })).status).toBe(200);
    await when(opened, () => !opened.view.busy);
    writeFileSync(join(dir,'cuelo-agy-sessions','agy-00000000-0000-0000-0000-000000000000'), 'bad');
    expect(agyList().map(s => [s.id,s.cwd,s.firstMessage])).toEqual([[id,dir,'hello']]);
    const get = () => events(new Request(`http://localhost/api/agy?id=${id}`, { headers:{ host:'localhost' } }));
    const reader = (await get()).body!.getReader(); await reader.read();
    opened.stop('fixture exit'); await reader.read(); expect((await reader.read()).done).toBe(true);
    const [a,b,stream] = await Promise.all([getAgy(id),getAgy(id),get()]); chat = a;
    expect(a).toBe(b); const nextReader = stream.body!.getReader();
    expect(new TextDecoder().decode((await nextReader.read()).value)).toContain('이전 답변'); await nextReader.cancel();
    const wire = readFileSync(trace,'utf8').trim().split('\n').map(s => JSON.parse(s));
    expect(wire.filter(m => m.method === 'session/load')).toHaveLength(1);
    expect(wire.filter(m => m.method === 'session/prompt').map(m => m.params.prompt)).toEqual([[{type:'text',text:'hello'}]]);
    process.kill(Number(readFileSync(join(dir,'pid'),'utf8')), 'SIGKILL');
    await when(a, () => a.closed);
    expect(await (await get()).text()).toMatch(/^retry: \d+/);
    expect(readFileSync(trace,'utf8').trim().split('\n').map(s => JSON.parse(s)).filter(m => m.method === 'session/load')).toHaveLength(1);
  } finally {
    chat?.stop('test'); setAgentDir(oldDir); getAdditionalAllowedRoots().delete(dir); globalThis.__ompAllowedRootsCache?.roots.delete(dir);
    process.env.PATH = oldPath;
    rmSync(dir, {recursive:true});
  }
});

test('only host paths and locale reach the child; detached idle children exit but pending user decisions survive', async () => {
  const dir = mkdtempSync(join(tmpdir(),'agy-idle-'));
  const script = join(dir,'launch'), report = join(dir,'env');
  writeFileSync(script, `#!/bin/sh\nprintf '%s' "\${CUELO_TEST_SERVER_SECRET-unset} \${HOME:+home}" > "${report}"\nexec "${process.execPath}" "${fixture}"\n`, { mode:0o700 });
  const old = process.env.CUELO_TEST_SERVER_SECRET; process.env.CUELO_TEST_SERVER_SECRET = 'synthetic';
  const chat = new AcpChat(dir,false,script,[],25);
  try {
    const { agyEnvironment } = await import('./agy-acp');
    expect(agyEnvironment({ HOME:'/fixture', PATH:'/bin', LANG:'C', XDG_CONFIG_HOME:'/config', CUELO_PASSWORD:'fixture', GH_TOKEN:'fixture', GITHUB_TOKEN:'fixture', PI_CODING_AGENT_DIR:'/fixture-profile', NODE_OPTIONS:'unsafe' })).toEqual({NODE_ENV:'production', HOME:'/fixture', PATH:'/bin', LANG:'C', XDG_CONFIG_HOME:'/config'});
    await chat.open(); const unsubscribe = chat.subscribe(() => {});
    await Bun.sleep(60); expect(chat.closed).toBe(false);
    expect(readFileSync(report,'utf8')).toBe('unset home');
    chat.submit('explicit',[]); await when(chat, () => chat.view.permissions.length === 1); unsubscribe();
    await Bun.sleep(60); expect(chat.view.permissions).toHaveLength(1); expect(chat.closed).toBe(false);
    chat.cancel(); await when(chat, () => chat.closed);
  } finally { chat.stop('test'); if (old === undefined) delete process.env.CUELO_TEST_SERVER_SECRET; else process.env.CUELO_TEST_SERVER_SECRET = old; rmSync(dir,{recursive:true}); }
});

test('host exit kills a fake child; broken registry directory does not break listing', async () => {
  const dir = mkdtempSync(join(tmpdir(),'agy-shutdown-')), oldDir = getAgentDir();
  try {
    setAgentDir(dir); writeFileSync(join(dir,'cuelo-agy-sessions'),'not a directory'); expect(agyList()).toEqual([]);
    const script = join(dir,'launch');
    const stubborn = join(dir, 'stubborn.mjs');
    writeFileSync(stubborn, `setInterval(() => {}, 60000); await import(${JSON.stringify(fixture)});`);
    writeFileSync(script, `#!/bin/sh\nprintf '%s' "$$" > "${dir}/pid"\nexec "${process.execPath}" "${stubborn}"\n`, { mode:0o700 });
    const source = `import { AcpChat } from ${JSON.stringify(join(import.meta.dir,'agy-acp.ts'))}; const chat=new AcpChat(${JSON.stringify(dir)},false,${JSON.stringify(script)},[]); await chat.open(); process.exit(0);`;
    const parent = Bun.spawn([process.execPath,'-e',source], { stdout:'ignore', stderr:'inherit' });
    expect(await parent.exited).toBe(0); const pid = Number(readFileSync(join(dir,'pid'),'utf8'));
    const stopped = () => { try { return readFileSync('/proc/'+pid+'/stat','utf8').split(') ')[1].startsWith('Z'); } catch { return true; } };
    for (let i=0; i<50 && !stopped(); i++) await Bun.sleep(10);
    expect(stopped()).toBe(true);
  } finally { setAgentDir(oldDir); rmSync(dir,{recursive:true}); }
});
