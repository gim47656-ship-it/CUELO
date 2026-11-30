// harness-core supplies a disposable patched SDK. Re-exec before importing it so its
// caches, daemon and sessions cannot use the operator's home, sockets or credentials.
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

if (process.platform !== 'linux') process.exit(0);
const target=process.env.OMP_CORE_PATCH_TARGET;
assert.ok(target,'Set OMP_CORE_PATCH_TARGET to a disposable, patched core');
const source=join(resolve(target),'src'), packages=dirname(resolve(target));
const repo=resolve(import.meta.dir,'../../..');
// Tools/CUELO_Setup is private and absent from the public mirror; the worker sources live there.
if(!existsSync(join(repo,'Tools/CUELO_Setup/linux/scope-worker.py'))){console.log('Scope worker SDK: skipped (no private Tools/CUELO_Setup in the public mirror)');process.exit(0);}
if(process.argv[2]!=='--child'){
  const dir=mkdtempSync('/var/tmp/cuelo-scope-sdk-test-');
  try {
    const home=join(dir,'home'), profile=join(dir,'profile'), daemon=join(dir,'daemon');
    for(const d of [home,profile,daemon])mkdirSync(d);
    const r=spawnSync(process.execPath,[import.meta.path,'--child',dir],{env:{NODE_ENV:'test',PATH:`${dirname(process.execPath)}:/usr/bin:/bin`,HOME:home,PI_CODING_AGENT_DIR:profile,OMP_DAEMON_DIR:daemon,OMP_CORE_PATCH_TARGET:target},timeout:19_000,stdio:'inherit'});
    if(r.error)throw r.error; assert.equal(r.status,0,`fixture child signal=${r.signal}`);
  } finally {rmSync(dir,{recursive:true,force:true})}
  process.exit(0);
}
const dir=process.argv[3],profile=join(dir,'profile'),cwd=join(dir,'workspace'),daemonDir=join(dir,'daemon');
assert.equal(process.env.OMP_DAEMON_DIR,daemonDir);
for(const d of [join(profile,'sandbox'),join(cwd,'own'),join(cwd,'peer')])mkdirSync(d,{recursive:true});
mkdirSync(join(dir,'home/.cache')); // Only pip's normal cache parent exists.
for(const f of ['scope-worker.py','scope-worker.mjs','scope-runtime.mjs','scope-shell.mjs'])copyFileSync(join(repo,'Tools/CUELO_Setup/linux',f),join(profile,'sandbox',f));
// Executor model selection happens before binding the worker; session creation
// faults before any inference. No external provider or credential is consulted.
writeFileSync(join(profile,'models.yml'),'providers:\n  scope-test:\n    baseUrl: http://127.0.0.1:0/v1\n    api: openai-completions\n    apiKey: fixture\n    models:\n      - id: offline\n        contextWindow: 64000\n        maxTokens: 4096\n');
const ledger=join(profile,'routing-ledger.jsonl'),peer=join(cwd,'peer','data');writeFileSync(ledger,'original');writeFileSync(peer,'peer');
const {setAgentDir}=await import(join(packages,'pi-utils/src/dirs.ts'));setAgentDir(profile);
const {Settings}=await import(join(source,'config/settings.ts'));
const {SessionManager}=await import(join(source,'session/session-manager.ts'));
const {createAgentSession}=await import(join(source,'sdk.ts'));
const {getBundledModel}=await import(join(packages,'pi-catalog/src/models.ts'));
const {probeDaemon,closeDaemonClient}=await import(join(source,'daemon/client.ts'));
// 19.4.0 moved the command router into its own o2ctl module.
const o2ctlSource = existsSync(join(source, 'o2ctl/index.ts')) ? 'o2ctl/index.ts' : 'launch/o2ctl-command.ts';
const {runO2ctlCommand}=await import(join(source,o2ctlSource));
const {startService,listServices}=await import(join(source,'launch/services.ts'));
const {executeBash}=await import(join(source,'exec/bash-executor.ts'));
const {ScopeAdmission}=await import('../agent/extensions/command-guard/scope-admission');
const rt=await import(join(profile,'sandbox/scope-runtime.mjs'));
const sm=SessionManager.inMemory(cwd),id=sm.getSessionId(),parent=new ScopeAdmission(),ac=new AbortController();
// Importing Bun's package graph may create its cache in this disposable home.
const autoCache=join(dir,'home/.bun/install/cache');
if(existsSync(autoCache))renameSync(autoCache,join(dir,'initial-bun-cache'));
const spec={cwd,profile,daemonDir,owned:['own/']};
const record=await rt.bindScope(id,{...spec,parent:parent.register('MakerA',cwd,spec.owned)},ac.signal);
const settings=Settings.isolated({'scopeWorker.enabled':true,'tools.approvalMode':'yolo','eval.autoBackground.enabled':false,'bash.autoBackground.enabled':false,'launch.enabled':true,'launch.persist':false,'python.interpreter':'/usr/bin/python3'});
const main={cwd,settings,taskDepth:0,getSessionId:()=>'main-fixture',getSessionFile:()=>null};const maker={...main,scopeMaker:true,taskDepth:1,getSessionId:()=>id};
const daemon=Bun.spawn([process.execPath,join(source,'cli.ts'),'__omp_worker_daemon'],{cwd:daemonDir,env:process.env,stdin:'ignore',stdout:'ignore',stderr:'inherit'});
let session:Awaited<ReturnType<typeof createAgentSession>>['session'],client,sleeper,sibling;
try {
  const deadline=Date.now()+20000; // Daemon startup under a full ci-local run exceeded 4.5 s (2026-11-29); this bounds a hang, not speed.
  do{client=await probeDaemon();if(client)break;await Bun.sleep(25)}while(Date.now()<deadline);
  assert.equal(client?.welcome.daemon.pid,daemon.pid,'must use our private daemon');
  sleeper=Bun.spawn(['/bin/sleep','30'],{stdin:'ignore',stdout:'ignore',stderr:'ignore'});
  const ctl=(argv:string[])=>runO2ctlCommand(main,{name:'o2ctl',argv,cwd,stdin:''},...(o2ctlSource.startsWith('o2ctl/')?[{services:true,mcp:false}]:[]));
  for(const args of [['services','add','fixtureAdopt',String(sleeper.pid)],['services','ls']])assert.match((await ctl(args)).stdout,new RegExp(`pid ${sleeper.pid}\\b`));
  await ctl(['services','stop','fixtureAdopt']); await sleeper.exited;
  console.log('Main adopted, listed and stopped the original fixture PID');
  // Launch the real worker with a missing, then cleanly exiting, shell runner.
  // A later user command may replace it; never replay the interrupted command.
  const sh=(cmd:string,opts={})=>executeBash(cmd,{scopeSession:maker,cwd,sessionKey:id,...opts});
  const worker=await record.get(),launch=worker.launch.bind(worker);
  let launches=0;
  worker.launch=(argv:string[],...args:unknown[])=>{
    if(argv[1]?.endsWith('/scope-shell.mjs')){
      if(++launches===1)throw Error('fixture runner launch failed');
      if(launches===2)return launch([process.execPath,'-e',`process.on('message',()=>process.exit(17))`],...args);
    }
    return launch(argv,...args);
  };
  try {
    for(const reason of [/fixture runner launch failed/,/scope shell exited/]){
      const message=await sh('echo unexpected >own/replayed').then((r:{output:string})=>r.output,String);
      assert.match(message,reason);
    }
    const caches=await sh(`printf '%s|%s|%s\\n' "$npm_config_cache" "$BUN_INSTALL_CACHE_DIR" "$PIP_CACHE_DIR"; mkdir -p "$npm_config_cache" "$BUN_INSTALL_CACHE_DIR" "$HOME/.cache/pip"`);
    assert.equal(caches.output.trim(),'/tmp/npm|/tmp/bun|',JSON.stringify({actual:caches.output,caches:record.policy.caches,fallbacks:record.policy.cacheFallbacks}));assert.equal(caches.exitCode,0);
    assert.equal(launches,3);assert.equal(existsSync(join(cwd,'own/replayed')),false);
    assert.ok(existsSync(join(dir,'home/.cache/pip')));
    assert.equal(existsSync(join(dir,'home/.npm')),false);
    console.log('independent cache fallbacks writable; failed and exited runners replaced without replay');
  } finally {worker.launch=launch}
  ({session}=await createAgentSession({cwd,agentDir:profile,settings,model:getBundledModel('openai','gpt-4o-mini'),getApiKey:()=>'fixture',sessionManager:sm,taskDepth:1,agentName:'maker',agentId:'MakerA',parentAgentId:'FixtureRoot',enableLsp:false,enableMCP:false,enableIrc:false,skipPythonPreflight:true,hasUI:false,disableExtensionDiscovery:true,additionalExtensionPaths:[join(repo,'Tools/OMP_Global_Config/agent/extensions/command-guard/index.ts')],skills:[],rules:[],contextFiles:[]}));
  let sequence=0;
  const cell=async(language:string,code:string,options={})=>{
    const result=await session.getToolByName('eval').execute(`scope-cell-${++sequence}`,{language,code,...options});
    return result.content.map((v:{text?:string})=>v.text??'').join('\n');
  };
  assert.match(await cell('js',`console.log(await tool.bash({command:'echo bad >>peer/data'}))`),/read-only file system/i);
  assert.match(await cell('py',`print(await tool.bash(command='echo bad >>peer/data'))`),/read-only file system/i);
  assert.match(await cell('py',`import errno\ntry: open(${JSON.stringify(ledger)},'a')\nexcept OSError as e: print(errno.errorcode[e.errno])`),/EROFS/);
  assert.match(await cell('js',`console.log(await tool.write({path:'peer/data',content:'bad'}))`),/OwnerWriteGuard/);
  const lookup=Symbol.for('@cuelo/scope-worker/policy'),saved=Reflect.get(globalThis,lookup);
  try {Reflect.set(globalThis,lookup,()=>undefined);assert.match(await cell('js',`console.log(await tool.write({path:'peer/data',content:'bad'}))`),/grant unavailable/);} finally {Reflect.set(globalThis,lookup,saved)}
  assert.equal(readFileSync(peer,'utf8'),'peer');
  console.log('nested bash and Python used worker; nested host write refused with or without active policy');
  let called=false;
  const denied=await sh('o2ctl services add forbidden 0',{commands:{names:['o2ctl'],handler(){called=true;throw Error('invalid adoption')}}});
  assert.equal(called,false);assert.match(denied.output,/cannot adopt a namespace PID/);
  const help=await ctl(['--help','services','add','noAdopt','0']);assert.equal(help.exitCode,0);assert.match(help.stdout,/usage:/i);
  for(const alias of [['service','add','noAdopt','0'],['services','adopt','noAdopt','0']])assert.notEqual((await ctl(alias)).exitCode,0);
  assert.doesNotMatch((await ctl(['services','ls'])).stdout,/noAdopt/);
  const service=await startService(maker,{name:'fixtureSibling',command:`if echo bad >> '${ledger}'; then exit 42; fi; exec /usr/bin/flock -x own/service-lock /bin/sh -c 'echo ready; exec /bin/sleep 30'`,pty:false,ready:{log:'ready',timeout:3}});
  assert.equal(service.daemon.state,'ready');assert.equal(readFileSync(ledger,'utf8'),'original');
  assert.equal((await sh('echo persist >/tmp/keep')).exitCode,0);
  const locking=`/usr/bin/flock -F -x own/command-lock /bin/sh -c 'echo locked; exec /bin/sleep 30'`;
  const timeout=await sh(locking,{timeout:500});assert.equal(timeout.timedOut,true);assert.match(timeout.output,/locked/);
  assert.match(await cell('js',`await Bun.spawn(['/usr/bin/flock','-F','-x','own/eval-lock','/bin/sh','-c','echo started >own/eval-started; exec /bin/sleep 30']).exited`,{timeout:1}),/timed out|timeout|deadline/i);
  assert.equal(readFileSync(join(cwd,'own/eval-started'),'utf8'),'started\n');
  assert.equal(Bun.spawnSync(['/usr/bin/flock','-w','1',join(cwd,'own/eval-lock'),'/bin/true']).exitCode,0);
  const external=new AbortController();
  const aborted=await sh(locking,{signal:external.signal,chunkThrottleMs:0,onChunk:(s:string)=>{if(s.includes('locked'))external.abort()}});assert.equal(aborted.cancelled,true);
  assert.equal((await sh('cat /tmp/keep')).output.trim(),'persist');
  assert.equal(Bun.spawnSync(['/usr/bin/flock','-n',join(cwd,'own/service-lock'),'/bin/true']).exitCode,1);
  assert.ok((await listServices(maker)).some((service:{key:string,state:string})=>service.key==='fixtureSibling'&&service.state==='ready'));
  assert.equal(Bun.spawnSync(['/usr/bin/flock','-w','1',join(cwd,'own/command-lock'),'/bin/true']).exitCode,0);
  console.log('single-command timeout and cancellation preserved sibling service and /tmp; own command exited');
  ac.abort();await record.finish();
  assert.equal(Bun.spawnSync(['/usr/bin/flock','-n',join(cwd,'own/service-lock'),'/bin/true']).exitCode,0);
  sibling=await rt.bindScope('peer-owner',{...spec,parent:parent.register('MakerB',cwd,spec.owned)});
  await assert.rejects(sh('echo denied'),/MakerA.*overlaps active MakerB/);await sibling.close();
  assert.equal((await sh('echo resumed')).output.trim(),'resumed');console.log('task cancellation drained descendants; overlapping wake denied; uncontested wake admitted');
  // Negative acknowledgement after a real drain must leave parent admission
  // fenced. A separate task fault must remain primary while executor cleanup runs.
  const {ScopeEpoch}=await import(join(profile,'sandbox/scope-worker.mjs'));
  const {runSubagentRunRequest}=await import(join(source,'task/executor.ts'));
  const rotate=ScopeEpoch.prototype.rotate;let reaps=0,drainFailures=0;
  ScopeEpoch.prototype.rotate=async function(policy:unknown,...rest:unknown[]){
    await rotate.call(this,policy,...rest);
    if(policy===null){drainFailures++;throw Error('fixture acknowledgement lost')}
  };
  try {
    const owned=['peer/'],grant=parent.register('DrainFault',cwd,owned);
    const result=await runSubagentRunRequest({options:{cwd,index:0,id:'DrainFault',agent:{name:'maker',source:'project',systemPrompt:'fixture',tools:['bash']},settings,modelOverride:'scope-test/offline',description:'fixture',task:'offline fixture',enableMCP:false,enableIrc:false,enableLsp:false,keepAlive:false,scopeGrant:{owned,parent:grant,extensionProfile:profile},
      get workPoolYieldItems(){throw Error('fixture primary task fault')},
      asyncJobManager:{cancelAndReapOwnerJobs:async()=>{reaps++;return {settled:true,completion:Promise.resolve()}}}}});
    assert.equal(result.exitCode,1);assert.match(result.stderr,/fixture primary task fault.*Scope worker drain failed: fixture acknowledgement lost/s);
    assert.equal(drainFailures,1);assert.ok(reaps>0);
    await assert.rejects(rt.bindScope('blocked-drain',{...spec,owned,parent:parent.register('AfterFault',cwd,owned)}),/overlaps active DrainFault/);
    console.log('drain failure preserved the primary task error, ran executor cleanup and kept the lease fenced');
  }finally{ScopeEpoch.prototype.rotate=rotate}
}finally{
  try {await sibling?.close();await rt.findScope(id)?.close();await session?.dispose();parent.close();sleeper?.kill();client?.close();await closeDaemonClient()}
  finally {daemon.kill();await daemon.exited}
}
process.exit(0);
