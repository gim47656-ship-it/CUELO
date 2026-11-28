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
      if (mode==='directories') paths.push(join(f.cwd,'peer','data'));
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
        const extensionTest = join(import.meta.dir,'../agent/extensions/command-guard/powershell-syntax.test.ts');
        expect((await invoke([process.execPath,'test',extensionTest])).code).toBe(0);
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
    }
    const {ScopeAdmission}=await import('../agent/extensions/command-guard/scope-admission');
    const {bindScope,resumeScope}=await import('../../CUELO_Setup/linux/scope-runtime.mjs');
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
    }finally{owner.close()}
  } finally { await epoch.rotate(null); f.clean(); }
}
if (process.argv[1] === import.meta.path) await verifyScopeWorker();
else test('real bwrap scope and ordinary Maker workflows',verifyScopeWorker,15000);
