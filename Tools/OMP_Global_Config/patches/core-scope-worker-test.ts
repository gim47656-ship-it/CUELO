import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Tools/CUELO_Setup is private and absent from the public mirror; the worker lives there.
const workerModule = join(import.meta.dir, '../../CUELO_Setup/linux/scope-worker.mjs');
if (!existsSync(workerModule)) {
  console.log('Scope worker: skipped (no private Tools/CUELO_Setup in the public mirror)');
  process.exit(0);
}
const { policyFor, ScopeEpoch, startWorker } = await import(workerModule);

const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), 'cuelo-scope-fixture-'));
  const cwd = join(root,'repo'), profile = join(root,'profile'), home = join(root,'home');
  for (const d of [cwd,profile,home,join(cwd,'own'),join(cwd,'peer'),join(home,'.cache')]) mkdirSync(d);
  const protectedFiles = ['routing-ledger.jsonl','slop-gate-ledger.jsonl','cross-review/review/f0','finalize-checks-ledger/slot','session/changes.jsonl'];
  for (const file of protectedFiles) { const path = join(profile,file); mkdirSync(join(path,'..'), {recursive:true}); writeFileSync(path,'original'); }
  writeFileSync(join(cwd,'peer','data'),'peer'); writeFileSync(join(cwd,'own','first'),'one'); linkSync(join(cwd,'own','first'),join(cwd,'own','alias'));
  const env = {PATH:'/usr/bin:/bin',HOME:home,LANG:'C.UTF-8'};
  return { root, cwd, profile, home, env, protectedFiles, policy:(owned?:string[]) => policyFor({ cwd,profile,home,owned,daemonDir:undefined,artifacts:join(profile,'session') }), clean:() => rmSync(root,{recursive:true,force:true}) };
};
async function run(w: Awaited<ReturnType<typeof startWorker>>, argv:string[], cwd:string, env:Record<string,string>) {
  const spec = await w.launch(argv,cwd,env);
  const p = Bun.spawn({...spec,stdin:'ignore',stdout:'pipe',stderr:'pipe'});
  const [out,err,code] = await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);
  return {out,err,code};
}
const readonly = `import errno,sys\nfor f in sys.argv[1:]:\n try: open(f,'ab')\n except OSError as e: assert e.errno==errno.EROFS,(f,e)\n else: sys.exit('unexpected writable path: '+f)`;
// Only this process starts bwrap, so its bwrap children are the workspaces under test.
const bwraps = () => new Set(Bun.spawnSync(['/usr/bin/pgrep','-P',String(process.pid),'-x','bwrap']).stdout.toString().split('\n').filter(Boolean));

async function verifyScopeWorker() {
  if(process.platform!=='linux') return;
  const f = fixture(); const epoch = new ScopeEpoch();
  try {
    for (const [owned, mode] of [[undefined,'main'],[['own/file'],'exact-files'],[['own/'],'directories']] as const) {
      const warnings:string[]=[];
      await epoch.rotate(f.policy(owned ? [...owned] : undefined),(s:string)=>warnings.push(s));
      const worker = await epoch.current(); expect(worker.mode).toBe(mode);
      const invoke = (args:string[]) => run(worker,args,f.cwd,f.env);
      const paths = f.protectedFiles.map(file=>join(f.profile,file));
      if (mode==='directories') {
        paths.push(join(f.cwd,'peer','data'));
        // The worker's own helper directory stays read-only, also when it is rebound under the private /tmp.
        const helperDir=join(import.meta.dir,'../../CUELO_Setup/linux');
        expect((await invoke(['/bin/bash','-c','set -o noclobber; : >"$1/.scope-helper-probe" && rm -f "$1/.scope-helper-probe"','scope',helperDir])).err).toContain('Read-only file system');
      }
      expect(await invoke(['/usr/bin/python3','-I','-c',readonly,...paths])).toEqual({code:0,err:'',out:''});
      for(const path of paths) {
        const script=`import errno,os,sys,tempfile\np=sys.argv[1]\nwith tempfile.TemporaryDirectory(dir='own') as d:\n a=d+'/link';os.symlink(p,a)\n for op in (lambda:open(a,'a'),lambda:os.link(p,d+'/other'),lambda:os.replace(d+'/source',p),lambda:os.unlink(p)):\n  open(d+'/source','a').close()\n  try: op()\n  except OSError as e: assert e.errno in (errno.EROFS,errno.EXDEV,errno.EBUSY,errno.EPERM,errno.EACCES), e\n  else: sys.exit('protected operation allowed')`;
        expect(await invoke(['/usr/bin/python3','-I','-c',script,path])).toEqual({code:0,err:'',out:''});
      }
      expect((await invoke(['/bin/bash','-c','echo x >> "$1"','scope',paths[0]])).err).toContain('Read-only file system');
      expect(await invoke(['/bin/bash','-c','printf replacement >own/.tmp && mv own/.tmp own/result && cat peer/data'])).toEqual({code:0,err:'',out:'peer'});
      expect(readFileSync(join(f.cwd,'own/result'),'utf8')).toBe('replacement');
      writeFileSync(paths[0],'from trusted writer');
      expect((await invoke(['/bin/cat',paths[0]])).out).toBe('from trusted writer');
      if (mode==='directories') {
        expect(warnings.join(' ')).toContain('hardlinked files');
        expect((await invoke(['/usr/bin/python3','-I','-c',`open('/tmp/private','w').write('persisted')`])).code).toBe(0);
        expect((await invoke(['/bin/cat','/tmp/private'])).out).toBe('persisted');
        // Run an ordinary bun test from inside the fixture; the repository may itself live under the host /tmp.
        const guard = join(import.meta.dir,'../agent/extensions/command-guard');
        mkdirSync(join(f.cwd,'ext'));
        for (const file of ['python-env-hint.ts','python-env-hint.test.ts']) writeFileSync(join(f.cwd,'ext',file),readFileSync(join(guard,file)));
        expect((await invoke([process.execPath,'test','./ext/python-env-hint.test.ts'])).code).toBe(0);
        expect((await invoke(['/usr/bin/git','-C','own','init','--quiet'])).code).toBe(0);
        expect((await invoke(['/usr/bin/git','-C','own','status','--porcelain'])).code).toBe(0);
        writeFileSync(join(f.cwd,'own','package.json'),JSON.stringify({name:'scope-regression',private:true,dependencies:{'local-dep':'file:dep'}}));
        mkdirSync(join(f.cwd,'own','dep'));
        writeFileSync(join(f.cwd,'own/dep/package.json'),'{"name":"local-dep","version":"1.0.0"}');
        const install = (...args:string[])=>run(worker,[process.execPath,'install','--offline','--backend=copyfile',...args],join(f.cwd,'own'),{...f.env,BUN_INSTALL_CACHE_DIR:join(f.home,'.cache','bun')});
        expect((await install('--lockfile-only')).code).toBe(0);
        expect((await install('--frozen-lockfile')).code).toBe(0);
      }
      const script = `process.on('message', path=>{try {require('node:fs').appendFileSync(path,'x');process.send('unexpected write')} catch(e){process.send(e.code)}})`;
      const spec = await worker.launch([process.execPath,'-e',script],f.cwd,f.env);
      const received=Promise.withResolvers<string>();
      const js=Bun.spawn({...spec,ipc:(msg:string)=>received.resolve(msg),serialization:'advanced',stdout:'ignore',stderr:'inherit',stdin:'ignore'});
      try { js.send(paths[0]); expect(await Promise.race([received.promise,js.exited.then(c=>{throw Error('JS exit '+c)})])).toBe('EROFS'); }
      finally { js.kill(); await js.exited; }
      if (mode!=='directories') {
        // No namespace init here: the command has to end although its client is still connected.
        const held=await worker.launch(['/usr/bin/flock','-x','own/lock','/bin/sh','-c','echo ready; exec /bin/sleep 30'],f.cwd,f.env);
        const client=Bun.spawn({...held,stdout:'pipe',stderr:'ignore',stdin:'ignore'});
        expect(new TextDecoder().decode((await client.stdout.getReader().read()).value)).toContain('ready');
        const outer=[...bwraps()];expect(outer).toHaveLength(1);
        process.kill(Number(outer[0]),'SIGKILL');
        expect(await client.exited).toBe(137);
        expect(Bun.spawnSync(['/usr/bin/flock','-w','1',join(f.cwd,'own/lock'),'/bin/true']).exitCode).toBe(0);
      }
    }
    const {ScopeAdmission}=await import('../agent/extensions/command-guard/scope-admission');
    const {bindScope,resumeScope}=await import(join(import.meta.dirname,'../../CUELO_Setup/linux/scope-runtime.mjs')); // private file: a literal path fails the mirror's type check
    const owner=new ScopeAdmission(), a=owner.register('Alpha',f.cwd,['own/']), b=owner.register('Beta',f.cwd,['own/']);
    const spec={cwd:f.cwd,profile:f.profile,artifacts:f.profile,owned:['own/']};
    try{
      const ac=new AbortController();
      const first=await bindScope('alpha',{...spec,parent:a},ac.signal);
      const initialWorker=await first.get();
      await Reflect.get(globalThis,Symbol.for('@cuelo/scope-worker/end-turn'))('alpha');
      expect(await first.get()).toBe(initialWorker);
      await first.close();
      const beta=await bindScope('beta',{...spec,parent:b});
      await expect(resumeScope('alpha')).rejects.toThrow(/Alpha.*own.*Beta.*own/);await beta.close();
      const resumed=await resumeScope('alpha'); expect(resumed.policy.grants).toEqual([join(f.cwd,'own')]);
      await owner.revise('Alpha',['peer/']);
      const changed=await resumeScope('alpha');expect(changed.policy.grants).toEqual([join(f.cwd,'peer')]);
      const childSpec=await (await changed.get()).launch(['/bin/bash','-c',
        'exec /usr/bin/flock -x peer/lock -c "echo ready; exec /bin/sleep 30"'],f.cwd,f.env);
      const child=Bun.spawn({...childSpec,stdout:'pipe',stderr:'ignore',stdin:'ignore'});
      const reader=child.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('ready');
      ac.abort();
      expect(()=>changed.reset()).toThrow(/epoch closed/);
      await first.finish();
      expect(await child.exited).not.toBe(0);
      expect(Bun.spawnSync(['/usr/bin/flock','-n',join(f.cwd,'peer/lock'),'/bin/true']).exitCode).toBe(0);
      const after=await bindScope('beta',{...spec,parent:b});await after.close();
      // A crashed worker frees its lease once namespace init is gone; the next call re-admits.
      const c=owner.register('Gamma',f.cwd,['own/']), d=owner.register('Delta',f.cwd,['own/']);
      // The single new child since `prior` is the worker under test.
      const killNew=(prior:Set<string>)=>{const fresh=[...bwraps()].filter(p=>!prior.has(p));expect(fresh).toHaveLength(1);process.kill(Number(fresh[0]),'SIGKILL');};
      const until=async(ok:()=>unknown,what:string)=>{for(const end=Date.now()+5000;!ok();await Bun.sleep(10))if(Date.now()>end)throw Error(`timed out waiting for ${what}`);};
      const before=bwraps();
      const gamma=await bindScope('gamma',{...spec,parent:c});
      killNew(before);
      await until(()=>gamma.closing,'crash detection');
      await gamma.closing;
      const delta=await bindScope('delta',{...spec,parent:d});await delta.close();
      const again=await resumeScope('gamma');expect(again).not.toBe(gamma);
      // Between IRC turns the worker stays; an overlapping sibling fences it, a busy one refuses.
      const kept=await again.get();
      await Reflect.get(globalThis,Symbol.for('@cuelo/scope-worker/end-turn'))('gamma');
      expect(await resumeScope('gamma')).toBe(again);expect(await again.get()).toBe(kept);
      await expect(bindScope('delta',{...spec,parent:d})).rejects.toThrow(/Delta.*overlaps active Gamma/);
      await Reflect.get(globalThis,Symbol.for('@cuelo/scope-worker/end-turn'))('gamma');
      const taker=await bindScope('delta',{...spec,parent:d});
      await expect(resumeScope('gamma')).rejects.toThrow(/Gamma.*overlaps active Delta/);
      await taker.close();await (await resumeScope('gamma')).close();
      // Linux paths are case-sensitive: Own/ and own/ are disjoint grants.
      mkdirSync(join(f.cwd,'Own'));
      const upper=await bindScope('upper',{...spec,owned:['Own/'],parent:owner.register('Upper',f.cwd,['Own/'])});
      const lower=await bindScope('lower',{...spec,parent:owner.register('Lower',f.cwd,['own/'])});
      await upper.close();await lower.close();
      // Crash recovery also covers the worker that reset() starts.
      const eps=await bindScope('eps',{...spec,parent:owner.register('Eps',f.cwd,['own/'])});
      const prior=bwraps();await eps.reset();
      killNew(prior);
      await until(()=>eps.closing,'crash detection after reset');
      await eps.closing;
      await (await bindScope('zeta',{...spec,parent:owner.register('Zeta',f.cwd,['own/'])})).close();
      // An unacknowledged fence on one path never delays a disjoint request.
      const ask=(parent:{address:string;key:string},op:string,lease?:string)=>new Promise<any>((ok,fail)=>{
        const c=new BroadcastChannel(parent.address),request=crypto.randomUUID();
        const timer=setTimeout(()=>{c.close();fail(Error(`no ${op} reply within 10 s`))},10_000);
        c.onmessage=({data})=>{if(data.reply===request){clearTimeout(timer);c.close();ok(data)}};c.postMessage({op,key:parent.key,request,lease});
      });
      const holder=owner.register('Holder',f.cwd,['own/']);
      const lease=(await ask(holder,'acquire')).lease;
      await ask(holder,'idle',lease);
      let waiterSettled=false;
      const waiting=ask(owner.register('Waiter',f.cwd,['own/']),'acquire').finally(()=>{waiterSettled=true});
      // Order, not wall-clock: Disjoint is granted while Waiter is still held by the unacknowledged fence.
      expect((await ask(owner.register('Disjoint',f.cwd,['peer/']),'acquire')).lease).toBeTruthy();
      expect(waiterSettled).toBe(false);
      expect((await waiting).error).toMatch(/Holder has not acknowledged teardown/);
      // Separate parents: a root grant overlaps its descendants; a holder that turns idle while
      // the request waits on another fence is fenced too, not refused.
      const solo=new ScopeAdmission();
      try {
        expect((await ask(solo.register('Root','/',['.']),'acquire')).lease).toBeTruthy();
        expect((await ask(solo.register('Tmp','/',['tmp/']),'acquire')).error).toMatch(/Tmp \(tmp\/\) overlaps active Root/);
      } finally { solo.close(); }
      const pair=new ScopeAdmission();
      try {
        const A=pair.register('A',f.cwd,['own/']), B=pair.register('B',f.cwd,['peer/']);
        const leaseA=(await ask(A,'acquire')).lease;await ask(A,'idle',leaseA);
        const both=ask(pair.register('W',f.cwd,['own/','peer/']),'acquire');
        await Bun.sleep(50);
        const leaseB=(await ask(B,'acquire')).lease;await ask(B,'idle',leaseB);
        await ask(A,'release',leaseA);await Bun.sleep(50);await ask(B,'release',leaseB);
        expect((await both).lease).toBeTruthy();
      } finally { pair.close(); }
    }finally{owner.close()}
  } finally { await epoch.rotate(null); f.clean(); }
  // The confined shell re-sends stream rows only when they change.
  const shell=Bun.spawn([process.execPath,join(import.meta.dir,'../../CUELO_Setup/linux/scope-shell.mjs'),import.meta.resolve('@oh-my-pi/pi-natives')],{
    stdin:'ignore',stdout:'ignore',stderr:'inherit',serialization:'advanced',ipc:m=>messages.push(m)});
  const messages:{rows?:unknown[];chunks?:unknown[];result?:unknown;error?:string}[]=[];
  try {
    shell.send({run:1,key:'rows',command:'(echo a; sleep 0.6; echo b) | cat',env:{PATH:'/usr/bin:/bin'},cwd:'/',timeoutMs:5000,options:{},flags:{streams:true}});
    for(const end=Date.now()+5000;!messages.some(m=>m.result||m.error);await Bun.sleep(20))if(Date.now()>end)throw Error('scope shell gave no result');
    expect(messages.find(m=>m.error)).toBeUndefined();
    const rows=messages.filter(m=>m.rows) as {rows:{open:boolean;total:number}[];chunks:[number,{data:Uint8Array}][]}[];
    // The closing change arrives with every byte, and no unchanged snapshot repeats.
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows.at(-1)!.rows.map(r=>[r.open,r.total])).toEqual([[false,4]]);
    rows.forEach((m,i)=>{ if(i) expect(JSON.stringify(m.rows)).not.toBe(JSON.stringify(rows[i-1].rows)); });
    expect(rows.flatMap(m=>m.chunks).map(([,c])=>Buffer.from(c.data).toString()).join('')).toBe('a\nb\n');
  } finally { shell.kill(); await shell.exited; }
}
if (process.argv[1] === import.meta.path) await verifyScopeWorker();
else test('real bwrap scope and ordinary Maker workflows',verifyScopeWorker,30000);
