import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { z } from "zod";
import { createScreenFastPath } from "../../cuelo-plugins/screen-fast-path";
import { Automation } from "../../cuelo-plugins/screen-fast-path/automation";

type Args = Record<string, unknown>;
type Response = { block?: boolean; input?: Args; message?: {content: string} };
const viewer = {window:"AnyDesk", xid:123, pid:456};
const steps = [{click:"PrivateLabel"}, {verify:"PrivateVerification"}];
// No such file, so its age is unknown and it counts as a fresh capture.
const capture = "/nonexistent/full.png";
function harness(prompt: string, runs: {code:number; failedStep?:number; stderr?:string}[] = [], artifacts = "/nonexistent", cwd = "/repo") {
  const hooks = new Map<string, (event: Args, ctx: unknown) => Response | undefined>();
  const ctx = {cwd,sessionManager:{getSessionId:()=>"session",getArtifactsDir:()=>artifacts,getLeafEntry:()=>undefined}};
  const logs: Args[] = [];
  const requests: object[] = [];
  let tool!: {execute(id:string,args:Args,signal:undefined,update:undefined,ctx:unknown):Promise<{content:{text:string}[]}>};
  createScreenFastPath({platform:"linux",env:{DISPLAY:":1"},log:r=>logs.push(r),
    prepare:async()=>({python:"python",modelsDir:"",steps:[]}),find:async(_,args)=>{
      requests.push(args);
      return {code:0,stdout:"PrivatePixels",stderr:"",...runs.shift()};
    }})({zod:z,on:(name:string,handler:Parameters<typeof hooks.set>[1])=>hooks.set(name,handler),
      registerTool:(t:typeof tool)=>{tool=t}} as unknown as ExtensionAPI);
  const fire = (name:string, e:Args) => hooks.get(name)!(e,ctx);
  const guide = fire("before_agent_start",{reason:"prompt",prompt})?.message?.content;
  const call = (toolName:string,input:Args) => fire("tool_call",{toolName,input,toolCallId:"id"});
  const find = async (args:Args) => (await tool.execute("find",args,undefined,undefined,ctx)).content[0].text;
  return {guide,call,find,logs,requests,eval:(code:string)=>call("eval",{code,language:"js"}),
    prompt:(next:string)=>fire("before_agent_start",{reason:"prompt",prompt:next}),start:()=>fire("session_start",{}),
    result:(text:string,isError=false,details?:Args)=>fire("tool_result",{toolName:"eval",input:{},toolCallId:"id",content:[{type:"text",text}],isError,details}),
    summary:async()=>JSON.parse(await find({summary:true}))};
}

test("Korean requests get the guide; an unread, unscoped or whole-screen call stays out",async()=>{
  for(const word of ["컴퓨터유즈","윈보트","브라우저 자동화","원격","애니데스크","Computer Use"]) expect(harness(word).guide).toContain("ego_browser");
  // A browser's name alone is about the web; the guide comes with the first window call instead.
  expect(harness("엣지").guide).toBeUndefined();
  const h=harness("컴퓨터유즈를써서 애니데스크에지금 서버연결되있는데 엣지창을 다시닫고 검색해줘");
  expect(h.eval("await computer.windows()")?.block).not.toBe(true);
  for(const code of ["await ad.screenshot()","await computer['click'](2,3)","computer.run(async({desktop})=>{const w=await desktop.window('123');await w.click(x,y);await w.zoom(rect)})","await computer.clipboard.write('PrivateClipboard')"]) expect(h.eval(code)?.block).toBe(true);
  await h.find({window:"AnyDesk",steps});
  await h.find({...viewer,steps:[{click:"OK"}]});
  expect(h.requests).toHaveLength(0);
  await h.find({...viewer,steps});
  expect(h.eval("await browser.open({})")?.block).toBe(true);
  await h.find({...viewer,xid:124,steps});
  expect(h.requests).toHaveLength(1);
  expect(await h.summary()).toMatchObject({environment:"remote",verification:"PASS",counts:{ocr:2}});
  expect(JSON.stringify(h.logs)).not.toContain("Private");
});

test("words in a request lock nothing until a viewer's window is looked up",async()=>{
  // 12-24: a git remote in one request and a complaint about this guard in the next shut the page tool for the whole request.
  for (const prompt of ["이 폴더가 원격보다 뒤처져 있으니 원격의 새 커밋을 받고 세션 클릭을 고쳐줘","원격PC 오인장치 존나많네진짜.. 가드레일좀풀어봐라.",
    "애니데스크에 배포해줘","윈보트 열어줘","Open Edge on the remote PC","Use vncviewer to open Chrome on the guest"]) {
    for (const tool of ["ego_browser","browser"]) expect([prompt,tool,harness(prompt).call(tool,{script:"await page.goto(u)"})?.block===true]).toEqual([prompt,tool,false]);
    expect(harness(prompt).eval('// cuelo-ax {"action":"inspect","xid":9,"pid":9}')?.input?.code).toContain("remote viewer window");
    const h=harness(prompt);
    expect(h.call("read",{path:capture})?.block).not.toBe(true);
    expect(await cell(h,"const w=await computer.window({app:'gedit'});await w.screenshot()",{id:"9",pid:9,app:"gedit"})).toBe("screenshot");
    expect(await cell(h,click)).toBe("blocked");
    expect(await cell(h,shot)).toBe("screenshot");
    expect(await cell(h,click)).toBe("click");
    expect(h.call("read",{path:capture})?.block).toBe(true);
  }
  expect(harness('<chrome-tab target="A"> AnyDesk 원격 Edge').call("browser",{action:"open"})?.block).not.toBe(true);
});

test("only pictures that remote work may have captured stay unread",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"screen-capture-")), file=(name:string)=>join(dir,name);
  // File times come from the kernel's tick clock, a few ms behind Date.now().
  const save=async(...names:string[])=>{await Bun.sleep(20);for(const name of names) writeFileSync(file(name),"");await Bun.sleep(20);};
  const unreadIn=(h: ReturnType<typeof harness>,paths:string[])=>paths.filter(path=>h.call("read",{path})?.block===true);
  try {
    for(const name of ["local","repo"]) mkdirSync(file(name));
    // A link inside the project to an output folder outside it.
    symlinkSync(dir,file("repo/shots"));
    await save("older.png");
    const h=harness("애니데스크 보고 검사 화면 고쳐줘",[],dir,file("repo"));
    expect(await cell(h,shot)).toBe("screenshot");
    await save("fresh.png","local/fresh.png","repo/part.png");
    // 12-24: the project's own part drawings were refused as captures of the remote screen.
    const own=["part.png","Image/Work.png","..assets/part.png","doc/fig/setup.jpg?q=what is shown","https://example.org/a.png",join(tmpdir(),"omp-computer-15fe706e3bb3b74e.png"),file("older.png"),"shots/older.png"];
    const captured=[file("fresh.png"),`${file("fresh.png")}?ocr=title`,"shots/fresh.png","local://fresh.png","local://lost.png"];
    expect(unreadIn(h,[...own,...captured])).toEqual(captured);
    // 12-23: a layout drawn in the next request was refused although that request never looked at the viewer.
    h.prompt("저렇게 스펙이타이트하면 글씨가 겹쳐서 잘안보이긴하네..");
    await save("drawn.png","local/drawn.png");
    expect(unreadIn(h,[...own,file("drawn.png"),"local://drawn.png",...captured])).toEqual(captured);
    h.prompt("더 크게");
    expect(unreadIn(h,[file("drawn.png"),...captured])).toEqual(captured);
    // Looking at the viewer again makes it remote work again.
    expect(await cell(h,shot)).toBe("screenshot");
    expect(unreadIn(h,[...own,file("drawn.png")])).toEqual([file("drawn.png")]);
    // 12-24: pictures of the user's own program, run in the VM on this PC, were refused for hours of short requests.
    const vm=harness("VM 에 일단 띄워봐한번보게",[],dir);
    vm.call("bash",{command:"vm-desktop.sh list-windows"});
    vm.result("windows");
    await save("vm.png");
    expect(unreadIn(vm,[file("vm.png"),capture])).toEqual([]);
    vm.prompt("야 마스터신호없네.");
    expect(unreadIn(vm,[file("vm.png"),capture])).toEqual([]);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test("an ordinary script is no screen input, a call that may reach a kept window is",async()=>{
  // 12-14 to 12-24: contact sheets, a document script and page code were refused during VM, page and remote work.
  const scripts={py:["sheet.paste(im,(x,0)); x+=im.width","out.paste(crop(p),(0,y+36)); w.close()","sheet.paste(Image.frombytes('RGB',(px.w,px.h),px.samples),box=(0,0))","shutil.move(a,b)","db.select('a','b')",
    "await go('await p.scroll(1320,632,0,2200);',(350,122,866,459))","await go(f\"await p.scroll({x},9,0,{d['dy']});(()=>{{p.click(9,9)}})()\")","js=keys+'''await p.click(9,9);\nawait p.press(\"Tab\")'''","s=s.replace(\"btn.click()\",'')  # not rdp.click(1,2)"],
    js:["const m=/x/.exec(s);await go('await p.click(9,9)')","await go(`(()=>{p.click(${x},${y[0]})})()`) // or rdp.click(1,2)"]};
  const vm=harness("윈보트"), viewed=harness("OBJ 연결했으니까배포해줘."), web=harness("브라우저로 확인해줘"), local=harness("리눅스 앱");
  vm.call("bash",{command:"vm-desktop.sh list-windows"});
  vm.result("windows");
  await cell(viewed,shot);
  for(const h of [vm,viewed,web,local,harness("애니데스크")]) for(const [language,cells] of Object.entries(scripts)) for(const code of cells)
    expect([code,h.call("eval",{code,language})?.block===true]).toEqual([code,false]);
  // A window variable outlives its request, so input through it needs the window looked up again in the same cell. It may come out of
  // a list or be an element of the window: on 12-17 an AnyDesk field was filled in that way.
  const h=harness("OBJ 도지금");
  expect(await cell(h,"const rdp=await computer.window({app:'anydesk'});await rdp.screenshot()")).toBe("screenshot");
  const js=["await rdp.press('enter')","await rdp?.type('PrivateText')","await rdp['click'](1,2)","await rdp.click?.(1,2)","await views[0].click(1,2)","await S['main'].click(1,2)","await btn.press()","await last.ref('e66').setValue(loc)",
    "await viewer.move(36,246)","await rdp.paste(id,{purpose:'x',content:text})","const o={purpose:'x',content:text}; await rdp.paste(id,o)","await last.paste(text)","await rdp.menu.select(['File','Close'])","const page=rdp; await page.click(1,2)",
    // Neither a quote in a pattern nor text around it hides a call.
    "log(lines.filter(l=>/['\"]/.test(l))); await rdp.click(1,2); log('done')","console.log(`${await rdp.click(1,2)}`)","console.log(`${(await rdp.click(1,2), {})}`)","console.log(`${f('}')} ${await rdp.click(1,2)}`)",
    // 12-16: a window was driven by code in a string.
    "await computer.run(eval(`(async()=>{const w=await computer.window('77');await w.click(1,2)})`))","await eval(`rdp.click(1,2)`)"];
  const py=["x=w//2; await rdp.click(x,5)  # it's the middle","await rdp.paste(id,purpose='x',content=text)","print(f'{await rdp.click(1,2)}')","print(f'{(await rdp.click(1,2), {})}')","for v in views: await v.click(1,2)"];
  for(const [prompt,near] of [["계속해",true],["그리고",true],["애니데스크에서 검색해줘",true],["이제 이 함수의 시험을 새로 쓰고 결과를 표로 정리한 다음 고친 줄 번호까지 하나씩 알려줘",false]] as const) {
    h.prompt(prompt);
    for(const [language,cells] of [["js",js],["py",py]] as const) for(const code of cells)
      expect([prompt,code,h.call("eval",{code,language})?.block===true]).toEqual([prompt,code,true]);
    // Capturing it, or the whole desktop under another name, needs the lookup too while the remote work goes on.
    for(const code of ["im=await views[0].screenshot()","await root.screenshot()"]) expect([prompt,code,h.call("eval",{code,language:"py"})?.block===true]).toEqual([prompt,code,near]);
    expect([prompt,h.call("eval",{code:"sheet.paste(im.crop(box),(0,0))",language:"py"})?.block===true]).toEqual([prompt,false]);
    expect([prompt,h.call("bash",{command:"xdotool key Return"})?.block===true]).toEqual([prompt,near]);
  }
  // 12-11, 12-14: a file dialog of this PC was filled in this way. That ends once the session lists a remote window.
  const own=harness("견적서 두 건만 첨부해줘"), fill="await d.click(69,108); await d.type('Q-1')";
  expect(own.eval("d=await computer.window(ws[0].id)")?.block).not.toBe(true);
  expect(own.eval(fill)?.block).not.toBe(true);
  expect(own.eval("console.log(await computer.windows({app:'anydesk'}))")?.block).not.toBe(true);
  expect(own.eval(fill)?.block).toBe(true);
  expect(own.call("bash",{command:"xdotool key Return"})?.block).toBe(true);
  expect(own.call("computer",{action:"click"})?.block).toBe(true);
});

test("same-target re-search after miss, input resumes only after a fresh read",async()=>{
  const h=harness("RDP",[{code:3,failedStep:0},{code:3,failedStep:1}]);
  await h.find({...viewer,steps});
  await h.find({...viewer,steps:[{clickTemplate:"PrivateIcon"},steps[1]]});
  await h.find({...viewer,steps});
  expect(h.requests).toHaveLength(2);
  expect(await h.summary()).toMatchObject({status:"uncertain",verification:"FAIL",retries:1,transitions:["ocr->template:miss"]});
  await h.find({...viewer,find:"label"});
  expect(h.requests).toHaveLength(3);
  await h.find({...viewer,steps});
  expect(h.requests).toHaveLength(4);
  const stop=harness("AnyDesk",[{code:5,stderr:"UserIntervened"},{code:3}]);
  await stop.find({...viewer,steps});
  expect(await stop.find({...viewer,steps})).toContain("Read the target window once");
  await stop.find({...viewer,find:"missing"});
  await stop.find({...viewer,steps:[{waitMs:10}]});
  await stop.find({...viewer,steps});
  expect(stop.requests).toHaveLength(3);
  await stop.find(viewer);
  await stop.find({...viewer,steps});
  expect(stop.requests).toHaveLength(5);
  expect(await stop.summary()).toMatchObject({status:"verified"});
  const denied=harness("AnyDesk",[{code:5,stderr:"PermissionDenied"}]);
  await denied.find({...viewer,steps});
  await denied.find(viewer);
  expect(denied.requests).toHaveLength(1);
  const busy={code:5,stderr:"user pointer movement intervention detected"};
  const contested=harness("AnyDesk",[busy,{code:0},busy,{code:0},busy]);
  for(let i=0;i<4;i++){await contested.find({...viewer,steps});await contested.find(viewer);}
  expect(contested.requests).toHaveLength(5);
});

type Win = {id:string; pid:number; app:string; title?:string};
const remote: Win = {id:"77",pid:5,app:"Anydesk"};
// Runs the cell the router returns, window guard included, against a fake desktop and feeds the output back.
// Several windows: a selector resolves to the next one each time, an id to that window.
async function cell(h: ReturnType<typeof harness>, code: string, wins: Win | Win[] = remote, fail?: string) {
  const r=h.eval(code);
  if(r?.block) return "blocked";
  const out:string[]=[], sent:string[]=[], list=[wins].flat();
  let turn=0, error=false;
  const window=async(target:unknown)=>{
    const win=/^\d+$/.test(String(target)) ? list.find(w=>w.id===String(target)) : list[Math.min(turn++,list.length-1)];
    if(!win) throw Error(`window ${target} is not listed`);
    const act=(name:string)=>async()=>{ if(fail) throw Error(fail); sent.push(list.length>1?`${name} ${win.id}`:name); if(name==="screenshot") out.push(`screenshot ${win.id} 900×520`); };
    return {...win,screenshot:act("screenshot"),click:act("click"),doubleClick:act("doubleClick"),press:act("press"),ax:async()=>'- button "OK" [ref=e1]'};
  };
  const log=(s:string)=>out.push(s);
  try { await new Function("computer","console",`return (async()=>{${String(r?.input?.code)}\n})()`)({window},{log}); }
  catch(e) { error=true; out.push(String(e)); }
  h.result(out.join("\n"),error);
  return error ? "failed" : sent.join(",");
}
const open="const w=await computer.window({app:'anydesk'});";
const shot=open+"await w.screenshot()", click=open+"await w.click(1,2)";

test("remote window control follows the real window that was read last",async()=>{
  const h=harness("애니데스크에 배포해줘");
  expect(await cell(h,click)).toBe("blocked");
  expect(await cell(h,shot)).toBe("screenshot");
  expect(await cell(h,open+"await w.doubleClick(10,20);await w.press('enter');await w.screenshot()")).toBe("doubleClick,press,screenshot");
  expect(await cell(h,click,remote,"UserIntervened: the user kept typing")).toBe("failed");
  expect(await cell(h,click)).toBe("blocked");
  expect(h.eval("(await computer.windows()).find(w=>w.focused)")?.block).not.toBe(true);
  expect(await cell(h,shot,{...remote,app:"code"})).toBe("failed");
  expect(await cell(h,click)).toBe("blocked");
  expect(await cell(h,shot)).toBe("screenshot");
  // The same lookup now resolves to a new session window: input waits until that window is read.
  const next={...remote,id:"78"};
  expect(await cell(h,click,next)).toBe("failed");
  expect(await cell(h,shot,next)).toBe("screenshot");
  expect(await cell(h,click,next)).toBe("click");
  expect(await cell(h,"const w=await computer.window('78');await w.click(1,2)",next)).toBe("click");
  for(const code of ["await computer.screenshot()","await desktop.display('all').screenshot()","const w=await computer.focusedWindow();await w.screenshot()",
    "const w=await computer.window({app:'code',title:'AnyDesk'});await w.screenshot()","const w=await computer.window(id);await w.screenshot()",
    "const w=await computer.window('999');await w.click(1,2)",open+"const v=await computer.window({app:'code'});await v.screenshot()",
    "const c=computer;const w=await c.window({app:'anydesk'});await w.screenshot()"])
    expect(await cell(h,code)).toBe("blocked");
  expect(h.call("read",{path:capture})?.block).toBe(true);
  // Another window may be read, and that ends input to the viewer until it is read again.
  expect(await cell(h,"const w=await computer.window({app:'code'});await w.screenshot()",{id:"9",pid:9,app:"code"})).toBe("screenshot");
  expect(await cell(h,click)).toBe("blocked");
  expect(await cell(h,shot)).toBe("screenshot");
  const py=h.call("eval",{language:"py",code:"w = await computer.window(app='anydesk')\nawait w.screenshot()"})?.input?.code;
  expect(py).toContain("if not re.search(");
});

test("the window shown is the window bound, and only a shown window is bound",async()=>{
  const h=harness("애니데스크"), other={...remote,id:"78"};
  expect(await cell(h,shot,[remote,other])).toBe("screenshot 77");
  expect(await cell(h,"const w=await computer.window('77');await w.click(1,2)",[other,remote])).toBe("click 77");
  // The lookup now names another window (a title that moved to a new session): refuse instead of clicking the old one.
  expect(await cell(h,click,[other,remote])).toBe("failed");
  expect(await cell(h,shot,[remote,other])).toBe("screenshot 77");
  expect(await cell(h,click,[remote,other])).toBe("click 77");
  const skip="const w=await computer.window('78');if(w.pid===456)await w.screenshot()";
  expect(await cell(h,skip,other)).toBe("");
  expect(await cell(h,"const w=await computer.window('78');await w.click(1,2)",other)).toBe("blocked");
  expect(await cell(h,"computer.run(async({desktop})=>{const w=await desktop.window({app:'anydesk'});await w.screenshot()})")).toBe("blocked");
  expect(await cell(h,"const w=await computer.window('78');console.log(await w.ax())",other)).toBe("");
  expect(await cell(h,"const w=await computer.window('78');await w.click(1,2)",other)).toBe("click");
  const router=new Automation("AnyDesk",()=>{});
  router.call({toolName:"eval",toolCallId:"1",input:{language:"js",code:"const w=await computer.window({app:'anydesk',title:'PrivateCustomer'});await w.screenshot()"}});
  expect(router.active).toBe(true);
  expect(JSON.stringify(router)).not.toContain("PrivateCustomer");
});

test("another viewer, an unread window or a whole-screen shot never rides on a read window",async()=>{
  const h=harness("remote desktop",[{code:0},{code:0},{code:3}]);
  await h.find(viewer);
  expect(await cell(h,"const w=await computer.window({app:'rustdesk'});await w.click(1,2)")).toBe("blocked");
  await h.find({...viewer,xid:124,steps:[{waitMs:10}]});
  await h.find({...viewer,xid:125,find:"missing"});
  for(const xid of [124,125]) expect(await cell(h,`const w=await computer.window('${xid}');await w.click(1,2)`)).toBe("blocked");
  expect(await cell(h,"const w=await computer.window('123');await w.click(1,2)",{id:"123",pid:456,app:"Anydesk"})).toBe("click");
  expect(h.call("eval",{language:"py",code:"await computer.screenshot()\nawait reader.run_bound(computer, win, steps, identity=label)"})?.block).toBe(true);
  const denied=harness("AnyDesk");
  await cell(denied,shot);
  denied.eval(click);
  denied.result("PermissionDenied",false,{scriptError:true});
  expect(await cell(denied,shot)).toBe("blocked");
  const local=harness("리눅스 앱",[{code:5,stderr:"UserIntervened"}]), demo={...viewer,window:"Demo"};
  await local.find({...demo,steps});
  expect(await cell(local,"const w=await computer.window({app:'gedit'});await w.screenshot()",{id:"9",pid:9,app:"gedit"})).toBe("screenshot");
  await local.find({...demo,steps});
  expect(local.requests).toHaveLength(1);
  await local.find(demo);
  await local.find({...demo,steps});
  expect(local.requests).toHaveLength(3);
});

test("a remote request the user did not spell out is still carried out",async()=>{
  const xid=(id:string,act="screenshot()")=>`const w=await computer.window('${id}');await w.${act}`;
  // Refused in real sessions between 12-22 and 12-24, each time asking the user to name the viewer.
  for (const prompt of ["VM 열어서 한번띄워놔바.","OBJ 연결했으니까배포해줘.","IBJ 연결됬으니까배포해","파일 정리해줘"]) {
    for (const look of [shot,xid("77")]) {
      const h=harness(prompt);
      expect(await cell(h,xid("77","click(1,2)"))).toBe("blocked");
      expect(await cell(h,look)).toBe("screenshot");
      expect(h.call("read",{path:capture})?.block).toBe(true);
      expect(await cell(h,xid("77","click(1,2)"))).toBe("click");
      expect(await cell(h,"await computer.screenshot()")).toBe("blocked");
    }
  }
  // The agent's own earlier choice (a page, a local window) does not lock the viewer out, nor the other way round.
  const h=harness("메일내용읽고 메인화면바꿔줘바.");
  expect(h.call("ego_browser",{script:"console.log(await page.title())"})?.block).not.toBe(true);
  h.result("title");
  expect(h.eval("console.log(await computer.windows())")?.block).not.toBe(true);
  const gedit={id:"9",pid:9,app:"gedit"};
  expect(await cell(h,xid("9"),gedit)).toBe("screenshot");
  expect(await cell(h,shot)).toBe("screenshot");
  expect(await cell(h,xid("9","click(1,2)"),gedit)).toBe("blocked");
  await h.find({...viewer,window:"Demo",find:"Total"});
  await h.find({...viewer,xid:124,find:"Total"});
  expect(h.requests).toHaveLength(2);
  expect(h.call("ego_browser",{script:"console.log(await page.title())"})?.block).not.toBe(true);
  h.result("title");
  for (const [code,win] of [["const w=await computer.window({app:'firefox'});await w.screenshot()",remote],[xid("5"),{id:"5",pid:5,app:"firefox"}]] as const)
    expect(["blocked","failed"]).toContain(await cell(h,code,win));
  // Undelivered input keeps the target until that window is read again.
  const cut=harness("OBJ 도지금");
  await cell(cut,shot);
  await cell(cut,click,remote,"UserIntervened");
  expect(cut.call("ego_browser",{script:"await page.click('#a')"})?.block).toBe(true);
  expect(await cell(cut,click)).toBe("blocked");
  // No refusal sends the model back to the user for a word.
  expect(JSON.stringify([h.call("bash",{command:"vm-desktop.sh click"}),harness("리눅스 앱").eval(shot)])).not.toMatch(/ask|name the/i);
});

test("the window a cell looks up is the target, not a word in the cell or the window it left",async()=>{
  const xid=(id:string,act:string)=>`const w=await computer.window('${id}');await w.${act}`, gedit={id:"9",pid:9,app:"gedit"};
  // 12-21: a list of windows that named the VM locked a chat window for the rest of the request.
  const listed=harness("파일 정리해줘");
  for(const words of ["winboat|anydesk","chrome|firefox"]) expect(listed.eval(`console.log((await computer.windows()).filter(w=>/${words}/i.test(w.app)))`)?.block).not.toBe(true);
  expect(await cell(listed,"console.log('anydesk 말고');const w=await computer.window({app:'gedit'});await w.screenshot()",gedit)).toBe("screenshot");
  expect(listed.eval('// cuelo-ax {"action":"inspect","xid":9,"pid":9}')?.input?.code).toContain("remote viewer window");
  listed.result("",true);
  expect(listed.call("read",{path:capture})?.block).not.toBe(true);
  // 12-23: after input of uncertain delivery the viewer could not be read again, by name or by id.
  for(const look of [shot,xid("77","screenshot()")]) {
    const h=harness("OBJ 도지금");
    expect(await cell(h,shot)).toBe("screenshot");
    expect(await cell(h,xid("77","click(1,2)"),remote,"timed out")).toBe("failed");
    expect(await cell(h,xid("77","click(1,2)"))).toBe("blocked");
    expect(await cell(h,look)).toBe("screenshot");
    expect(await cell(h,xid("77","click(1,2)"))).toBe("click");
  }
  // The dialog that reports the lost input stays readable: its words are content, not a failed read.
  const dialog=harness("OBJ 도지금"), worded="await w.screenshot();console.log('Connection timed out - partial delivery')";
  expect(await cell(dialog,shot)).toBe("screenshot");
  await cell(dialog,click,remote,"timed out");
  expect(await cell(dialog,open+worded)).toBe("screenshot");
  expect(await cell(dialog,click)).toBe("click");
  const vmDialog=harness("윈보트"), vm=(cmd:string)=>vmDialog.call("bash",{command:"vm-desktop.sh "+cmd})?.block===true;
  vm("snapshot --window-id w-7");
  vmDialog.result('button "Request timed out" @snap:e1');
  expect(vm("click @snap:e1")).toBe(false);
  // Resolving another window without reading it lifts nothing.
  const h=harness("OBJ 도지금");
  await cell(h,"const rdp=await computer.window({app:'anydesk'});await rdp.screenshot()");
  expect(h.eval("const v=await computer.window('9');console.log(v.title)")?.block).not.toBe(true);
  expect(h.call("read",{path:capture})?.block).toBe(true);
  expect(await cell(h,xid("9","screenshot()"),gedit)).toBe("screenshot");
  expect(h.eval("const v=await computer.window('5');console.log(v.title)")?.block).not.toBe(true);
  expect(h.eval("await rdp.press('enter')")?.block).toBe(true);
});

test("a short follow-up starts without a target, and remote work it continues stays guarded",async()=>{
  const h=harness("애니데스크 열어줘");
  expect(await cell(h,shot)).toBe("screenshot");
  h.prompt("덮어써도되니까 좀해줘");
  expect(h.call("read",{path:capture})?.block).toBe(true);
  expect(await cell(h,click)).toBe("blocked");
  expect(await cell(h,shot)).toBe("screenshot");
  // 12-21, 12-22: these opened a workbook and checked a chat window, and were refused as a change of the remote target.
  h.prompt("열어바.");
  expect(h.call("bash",{command:'nohup xdg-open "$D/PLC Map.xlsx" >/dev/null 2>&1 &'})?.block).not.toBe(true);
  h.prompt("저채팅방좀열어바 카카오톡에서");
  expect(h.eval('// cuelo-ax {"action":"verify","xid":9,"pid":9,"target":"20BW","verify":"20BW"}')?.input?.code).toContain("remote viewer window");
  h.result("",true);
  h.prompt("이제 full.png 이미지 확인해줘");
  expect(h.call("read",{path:capture})?.block).not.toBe(true);
  h.start();
  h.prompt("계속해");
  expect(await cell(h,"const w=await computer.window({app:'code'});await w.screenshot()",{...remote,app:"code"})).toBe("screenshot");
});

test("shared tab and profile remain pinned after miss",async()=>{
  const h=harness("공유 탭");
  const request={profile:"user",intent:{targetId:"PrivateTab"}};
  expect(h.call("ego_browser",request)?.block).not.toBe(true);
  h.result("",false,{automation:{status:"miss"}});
  for(const arg of [{script:"await task.newPage()"},{intent:{targetId:"other"}},{...request,profile:"verify"}]) expect(h.call("ego_browser",arg)?.block).toBe(true);
  expect(h.eval("await computer.screenshot()")?.block).toBe(true);
  expect(h.call("bash",{command:"chromium https://example.org"})?.block).toBe(true);
  expect(h.call("ego_browser",request)?.block).not.toBe(true);
  h.result("",false,{automation:{status:"uncertain"}});
  expect(h.call("ego_browser",request)?.block).toBe(true);
  expect(JSON.stringify(h.logs)).not.toContain("Private");
  const web=harness("브라우저로 열어줘");
  web.call("ego_browser",{script:"await page.click('#a')"});
  web.result("",false,{automation:{status:"uncertain"}});
  for(const script of ["await page.click('#a')","await page.focus('#a'); console.log(await page.title())","await click('#a'); await page.title()"])
    expect(web.call("ego_browser",{script})?.block).toBe(true);
  expect(web.call("ego_browser",{script:"console.log(await page.title())"})?.block).not.toBe(true);
  web.result("title");
  expect(web.call("ego_browser",{script:"await page.click('#b')"})?.block).not.toBe(true);
  // 12-27: a confirm dialog locked the page, and every command that could answer it was refused.
  web.result("PageDialogOpenedError: Runtime.evaluate cannot run while a JavaScript confirm dialog (\"승인할까요?\") is open",true);
  expect(web.call("ego_browser",{script:"await page.acceptDialog()"})?.block).not.toBe(true);
  web.result("PageUnresponsiveError: Page p1 did not answer",true);
  expect(web.call("ego_browser",{script:"await page.acceptDialog()"})?.block).toBe(true);
  expect(web.call("ego_browser",{script:"await page.dismissDialog(); console.log(await page.snapshot())"})?.block).not.toBe(true);
});

const failed="ego_browser: exit 1. TaskSpace cuelo-s-user (사용자 기본 프로필)\n[stderr]\nError: page.waitForSelector timed out";
const refuses=(h:ReturnType<typeof harness>,input:Args|string)=>h.call("ego_browser",typeof input==="string"?{script:input}:input)?.block===true;
const press="await page.click('#a')", title="console.log(await page.title())";

test("a failed script holds the next input on another site or a live server, not on the agent's own test page",()=>{
  for(const [address,held] of [["http://127.0.0.1:41782/",false],["file:///tmp/a.html",false],["http://localhost/a",false],["http://[::1]:8080",false],
    ["https://example.org/",true],["http://127.0.0.1:30141/?session=1",true],["http://localhost:30151",true],["http://127.0.0.1.example.org/",true]] as const) {
    const h=harness("이 함수 고쳐줘");
    expect(refuses(h,`await page.goto("${address}"); ${press}`)).toBe(false);
    h.result(failed,true);
    // The next request still finds the TaskSpace on that page.
    h.prompt("계속해");
    expect(refuses(h,press)).toBe(false);
    h.result(failed,true);
    expect([address,refuses(h,press)]).toEqual([address,held]);
  }
  const elsewhere=()=>{
    const h=harness("이 함수 고쳐줘");
    expect(refuses(h,`await page.goto("https://example.org/"); ${title}`)).toBe(false);
    h.result("Example");
    return h;
  };
  // An address typed into a form of another site does not make that site a test page.
  const form=elsewhere();
  expect(refuses(form,"await page.fill('#redirect','http://localhost:3000/callback')")).toBe(false);
  form.result(failed,true);
  expect(refuses(form,press)).toBe(true);
  // Nor does a script that acts on the open page before it moves on, until it has arrived.
  const local="await page.goto('http://localhost:4000/')";
  for(const [first,script,arrives,held] of [["https://example.org/",`${press}; ${local}`,false,true],["https://example.org/",`${press}; ${local}`,true,false],
    ["",`${press}; ${local}`,false,true],["",`${local}; await page.goto(next); ${press}`,false,false],["http://localhost:4000/","await page.goto(next)",true,true]] as const) {
    const h=first.startsWith("https")?elsewhere():harness("이 함수 고쳐줘");
    if(first.startsWith("http:")) { h.call("ego_browser",{script:`await page.goto('${first}')`}); h.result("opened"); }
    expect(refuses(h,script)).toBe(false);
    h.result(arrives?"done":failed,!arrives);
    h.call("ego_browser",{script:press}); h.result(failed,true);
    expect([first,script,arrives,refuses(h,press)]).toEqual([first,script,arrives,held]);
  }
});

test("after input that may not have arrived, a look reopens the page and handing it over does not",()=>{
  const h=harness("이 함수 고쳐줘");
  h.call("ego_browser",{script:press});
  h.result(failed,true);
  for(const script of [press,"await page.click?.('#a')","await (page.click)('#a')","await page.evaluate(\"document.querySelector('a').click()\")","await page.evaluate(()=>{document.querySelector('input').value='x'})",
    "await page.evaluate(()=>document.forms[0]['submit']())","await page.evaluate(()=>fetch('/save'))","await run(page)"]) expect([script,refuses(h,script)]).toEqual([script,true]);
  for(const script of ["await task.handOff()","await takeOverTaskSpace('s')","const t=await listSharedUserTabs().catch(e=>String(e)); console.log(JSON.stringify(t).slice(0,300))","await task.finish({keep:[]})"]) {
    expect([script,refuses(h,script)]).toEqual([script,false]);
    h.result("done");
    expect([script,refuses(h,press)]).toEqual([script,true]);
  }
  // Nothing ran: refused arguments, or a script that does not parse.
  expect(refuses(h,title)).toBe(false);
  h.result("ego_browser: script가 비어 있다.",true);
  expect(refuses(h,press)).toBe(true);
  const blank={actions:[],postcondition:{kind:"selector",selector:"body",includes:""},targetId:"",waitMs:0};
  const read="const p=task.page('p2'); const rows=()=>p.evaluate(()=>[...document.querySelectorAll('button:has-text(\"OK\")')].map(e=>e.textContent.trim())); console.log(await rows())";
  expect(refuses(h,{script:read,intent:blank})).toBe(false);
  h.result("[]");
  for(const [text,details] of [["ego_browser: give either script or intent, not both.",undefined],["ego_browser: exit 1. TaskSpace cuelo-s-user\nSyntaxError: x",{scriptError:true,ran:false}]] as const) {
    expect(refuses(h,press)).toBe(false);
    h.result(text,!details,details);
  }
  expect(refuses(h,press)).toBe(false);
});

test("the agent's own web work may change profile, list tabs and look at a window; a named or unsettled target stays",async()=>{
  const h=harness("이 함수 고쳐줘");
  for(const profile of ["verify","user","verify"]) { expect(refuses(h,{script:title,profile})).toBe(false); h.result("title"); }
  expect(refuses(h,"console.log(JSON.stringify(await listSharedUserTabs()))")).toBe(false);
  h.result("[]");
  expect(refuses(h,title)).toBe(false);
  h.result("title");
  const ax=(action:string)=>h.eval("// cuelo-ax "+JSON.stringify({action,xid:123,pid:456,target:"OK",verify:"Done"}));
  expect(ax("press")?.block).toBe(true);
  expect(ax("inspect")?.input?.code).toContain("w.screenshot");
  h.result("inspected");
  expect(refuses(h,{script:press,profile:"user"})).toBe(false);
  h.result(failed,true);
  expect(refuses(h,{script:title,profile:"verify"})).toBe(true);
  const shared=harness("공유 탭");
  expect(refuses(shared,"console.log(await listSharedUserTabs())")).toBe(false);
  shared.result("[]");
  expect(refuses(shared,title)).toBe(true);
  // A look at the web during window work sends that window nothing and says nothing about it.
  const remoteWork=harness("애니데스크에 배포해줘");
  expect(await cell(remoteWork,shot)).toBe("screenshot");
  expect(await cell(remoteWork,click,remote,"UserIntervened")).toBe("failed");
  expect(refuses(remoteWork,`await page.goto("https://example.org/"); ${title}`)).toBe(false);
  remoteWork.result("Example");
  expect(refuses(remoteWork,press)).toBe(true);
  expect(await cell(remoteWork,click)).toBe("blocked");
});

test("local browser frame screenshots bind one window without granting input", async () => {
  const inspect = '// cuelo-ax {"action":"inspect","xid":123,"pid":456}';
  for (const prompt of ["ego lite beta 창 왼쪽 위 버튼 스샷 찍어봐", "한번스샷찍어서보셈", "화면캡쳐해바", "크롬 제목 표시줄 스크린샷 찍어줘", "크롬 제목 표시줄을 캡처해줘"]) {
    const h = harness(prompt);
    expect(h.guide).toBeDefined();
    expect(h.eval('await computer.windows({app:"ego-lite"})')?.block).not.toBe(true);
    expect(h.eval(inspect)?.input?.code).toContain("w.screenshot");
    h.result("inspected");
    expect(h.eval(inspect.replace("456", "457"))?.block).toBe(true);
    expect(h.eval("const w=await computer.window({app:'ego-lite'});await w.click(1,2)")?.block).toBe(true);
    expect(h.eval('// cuelo-ax {"action":"press","target":"OK","verify":"Done","xid":123,"pid":456}')?.block).toBe(true);
    expect(h.call("ego_browser",{script:"await task.newPage()"})?.block).toBe(true);
    await h.find({...viewer,window:"ego-lite",steps});
    expect(h.requests).toHaveLength(0);
  }
  for (const prefix of ["공유 탭", '<chrome-tab target="A">', "웹페이지", "https://example.org"]) {
    expect(harness(`${prefix} ego lite 제목 표시줄 화면 캡처해줘`).eval(inspect)?.block).toBe(true);
  }
  const page = harness("ego lite에서 스샷 찍어줘");
  expect(page.eval(inspect)?.block).toBe(true);
  expect(page.call("ego_browser",{script:"await page.screenshot()"})?.block).not.toBe(true);
});

test("local apps take AX, OCR or window pixels in any order on the bound target",async()=>{
  const h=harness("리눅스 앱");
  const ax=(action:string,pid=456)=>h.eval("// cuelo-ax "+JSON.stringify({action,xid:123,pid,verify:"Done"}));
  await h.find({...viewer,window:"Demo",find:"Done"});
  expect(h.requests).toHaveLength(1);
  expect(String(ax("verify")?.input?.code)).toContain("desktop.window");
  h.result("AX unavailable",true);
  expect(ax("inspect",457)?.block).toBe(true);
  expect(ax("inspect")?.input?.code).toContain("w.screenshot");
  h.result("inspected");
  const gedit={id:"9",pid:9,app:"gedit"};
  expect(await cell(h,"const w=await computer.window({app:'gedit'});await w.screenshot()",gedit)).toBe("screenshot");
  expect(await cell(h,"const w=await computer.window({app:'gedit'});await w.click(1,2);await w.screenshot()",gedit)).toBe("click,screenshot");
  for(const app of ["firefox","anydesk"]) expect(await cell(h,`const w=await computer.window({app:'${app}'});await w.screenshot()`)).toBe("blocked");
  expect(await cell(h,"const w=await computer.window('77');await w.screenshot()")).toBe("failed");
  expect(await h.summary()).toMatchObject({counts:{AX:1,ocr:1,general:4}});
});

test("starting a program or asking for help in the VM needs no snapshot ref, acting on a window does",()=>{
  const run=(command:string,prompt="VM 열어서 한번띄워놔바.")=>{const h=harness(prompt); return {h,blocked:h.call("bash",{command})?.block===true};};
  const S="~/.omp/agent/skills/winboat-desktop/scripts/vm-desktop.sh";
  for (const command of [`${S} launch 'D:\\a (KYS)\\b.exe' --arg 'D:\\a\\1.csv'`,`${S} --help`,`${S} click --help`,`${S} list-windows`,`timeout 60 ${S} status`,
    `S=${S}\nW='D:\\a'\n$S status`,`sed -n 1p ${S} other.txt`,`rg -n launch ${S} README.md`])
    expect([command,run(command).blocked]).toEqual([command,false]);
  for (const command of [`env LANG=C ${S} press Return`,`exec ${S} press Return`,`${S} type 'Run --help for details'`,`${S} type "a; --help"`,`${S} click @s1:e1`,`${S} press ctrl+s`,`${S} close-app notepad`,`${S} type hello --window-id w-1`,`${S} status; ${S} press Return`,`${S} launch notepad && ${S} click @s1:e1`])
    expect([command,run(command).blocked]).toEqual([command,true]);
  const {h}=run(`${S} launch notepad`), vm=(cmd:string)=>h.call("bash",{command:`${S} ${cmd}`})?.block===true;
  h.result("window not found",true);
  expect(vm("launch notepad")).toBe(false);
  h.result('{"ok":true}');
  expect(vm("press Return --window-id w-7")).toBe(true);
  expect(vm("snapshot --window-id w-7")).toBe(false);
  h.result("button @snap:e1");
  expect(vm("press Return --window-id w-8")).toBe(true);
  expect(vm("press Return --window-id w-7")).toBe(false);
  h.result("timed out",true);
  expect(vm("launch notepad")).toBe(false);
  h.result('{"ok":true}');
  expect(vm("click @snap:e1")).toBe(true);
});

test("input needs a successful read of its own target, not an earlier, failed or neighbouring one",async()=>{
  const xid=(id:string,act="screenshot()")=>`const w=await computer.window('${id}');await w.${act}`;
  const gedit={id:"9",pid:9,app:"gedit"};
  const open=(prompt:string)=>{const h=harness(prompt); return {h,vm:(cmd:string)=>h.call("bash",{command:"vm-desktop.sh "+cmd})?.block===true};};
  const lost=open("윈보트");
  for (const [text,error] of [["window not found",true],['{"ok": false,"error":{}}',false]] as const) {
    expect(lost.vm("snapshot --window-id w-7")).toBe(false);
    lost.h.result(text,error);
    expect(lost.vm("press Return --window-id w-7")).toBe(true);
  }
  const {h,vm}=open("윈보트");
  vm("snapshot --window-id w-7");
  h.result("button @snap:e1");
  for (const cmd of ["press Return && vm-desktop.sh snapshot --window-id w-7","press Return; echo --window-id w-7","press Return --window-id w-7; vm-desktop.sh press Tab","snapshot --window-id w-7; vm-desktop.sh click @snap:e1",
    "snapshot --window-id w-7 || vm-desktop.sh snapshot --window-id w-8","snapshot --window-id w-7 && vm-desktop.sh snapshot --window-id w-8"]) expect([cmd,vm(cmd)]).toEqual([cmd,true]);
  for (const command of ["bash -c 'vm-desktop.sh press Return' && bash -c 'vm-desktop.sh snapshot --window-id w-7'","echo=off ./vm-desktop.sh press Return"])
    expect([command,h.call("bash",{command})?.block===true]).toEqual([command,true]);
  const printed=open("윈보트");
  expect(printed.h.call("bash",{command:'echo "vm-desktop.sh snapshot --window-id w-7"'})?.block).not.toBe(true);
  printed.h.result("vm-desktop.sh snapshot --window-id w-7");
  expect(printed.vm("press Return --window-id w-7")).toBe(true);
  printed.vm("snapshot --window-id w-7 >/tmp/s.json");
  printed.h.result("");
  expect(printed.vm("press Return --window-id w-7")).toBe(true);
  // The fallback snapshot never ran: the click's own output is no read of w-8.
  const skipped=open("윈보트");
  skipped.vm("snapshot --window-id w-7");
  skipped.h.result("button @snap:e1");
  skipped.vm("click @snap:e1 || vm-desktop.sh snapshot --window-id w-8");
  skipped.h.result('{"ok":true,"ref":"@snap:e1"}');
  expect(skipped.vm("press Return --window-id w-8")).toBe(true);
  expect(vm("click @snap:e1 && vm-desktop.sh snapshot --window-id w-8")).toBe(false);
  h.result("button @next:e2");
  expect(vm("click @snap:e1")).toBe(true);
  expect(vm(`steps '[{"command":"click","args":{"ref_id":"@next:e2"}}]' | jq .`)).toBe(false);
  // Without a named target, reading one side ends input to the other.
  const both=open("파일 정리해줘");
  both.vm("snapshot --window-id w-7");
  both.h.result("button @snap:e1");
  expect(await cell(both.h,shot)).toBe("screenshot");
  expect(both.vm("click @snap:e1")).toBe(true);
  both.vm("snapshot --window-id w-7");
  both.h.result("button @snap:e1");
  expect(await cell(both.h,click)).toBe("blocked");
  expect(both.vm("click @snap:e1")).toBe(false);
  // Interrupted remote input: another window read by id does not reopen input.
  for (const [app,look] of [["Anydesk",shot],["winboat",xid("77")]] as const) {
    const target={...remote,app}, cut=harness("파일 정리해줘");
    expect(await cell(cut,look,target)).toBe("screenshot");
    await cell(cut,xid("77","click(1,2)"),target,"UserIntervened");
    expect(await cell(cut,xid("9"),gedit)).toBe("failed");
    expect(await cell(cut,xid("9","click(1,2)"),gedit)).toBe("blocked");
    expect(await cell(cut,xid("77"),target)).toBe("screenshot");
    expect(await cell(cut,xid("77","click(1,2)"),target)).toBe("click");
  }
  // A refused, failed or still running lookup elsewhere keeps saved images unread.
  const images=harness("파일 정리해줘"), png=()=>images.call("read",{path:"/tmp/full.png"})?.block===true;
  await cell(images,shot);
  await images.find({window:"Demo",xid:9,find:"Total"});
  expect(png()).toBe(true);
  await cell(images,xid("9"),gedit,"window closed");
  expect(png()).toBe(true);
  images.eval(xid("9"));
  expect(png()).toBe(true);
  images.result("",true);
  // Listing the VM's windows shows nothing of a local target either.
  images.call("bash",{command:"vm-desktop.sh list-windows"});
  images.result("windows");
  expect(png()).toBe(true);
  expect(await cell(images,xid("9"),gedit)).toBe("screenshot");
  expect(png()).toBe(false);
});

test("WinBoat input uses refs of the latest snapshot and holds after post-input timeout",async()=>{
  const h=harness("윈보트");
  const vm=(cmd:string)=>h.call("bash",{command:"vm-desktop.sh "+cmd});
  expect(vm("snapshot --window-id w-22")?.block).not.toBe(true);
  h.result("button @old:e1");
  expect(vm("snapshot --window-id w-21")?.block).not.toBe(true);
  h.result("button @snap:e1");
  expect(vm(`steps '[{"command":"click","args":{"ref_id":"@old:e1"}}]'`)?.block).toBe(true);
  expect(vm("steps '[{\"command\":\"click\"}]'")?.block).toBe(true);
  expect(vm(`steps '[{"command":"click","args":{"ref_id":"@other:e1"}}]'`)?.block).toBe(true);
  const click=`steps '[{"command":"click","args":{"ref_id":"@snap:e1"}}]'`;
  expect(vm(click)?.block).not.toBe(true);
  h.result("timed out",true);
  expect(vm(click)?.block).toBe(true);
  expect(vm("list-windows")?.block).not.toBe(true);
  h.result("windows");
  expect(vm(click)?.block).toBe(true);
  expect(vm("snapshot --window-id w-21")?.block).not.toBe(true);
  h.result("button @snap:e1");
  expect(vm(click)?.block).not.toBe(true);
});

test("the WinBoat window and the snapshots of its VM are one target",async()=>{
  const winboat={id:"55",pid:6,app:"winboat"}, look="const w=await computer.window({app:'winboat'});await w.screenshot()", tap=look.replace("screenshot()","click(1,2)");
  const h=harness("윈보트에서 설정 창 열어서 저장 눌러줘"), vm=(cmd:string)=>h.call("bash",{command:"vm-desktop.sh "+cmd})?.block===true;
  expect(vm("snapshot --window-id w-21")).toBe(false);
  h.result("button @snap:e1");
  expect(await cell(h,look,winboat)).toBe("screenshot");
  expect(vm("click @snap:e1")).toBe(false);
  h.result('{"ok":true}');
  expect(await cell(h,tap,winboat)).toBe("click");
  expect(vm("snapshot --window-id w-21")).toBe(false);
  h.result("button @snap:e2");
  expect(await cell(h,tap,winboat)).toBe("click");
  // A window of another PC in between ends input to both.
  expect(await cell(h,shot)).toBe("screenshot");
  expect(vm("click @snap:e2")).toBe(true);
  expect(await cell(h,tap,winboat)).toBe("blocked");
});

test("an RDP window onto this PC's VM is the VM, one onto another PC stays remote",async()=>{
  const rdp=(title:string):Win=>({id:"61",pid:6,app:"xfreerdp",title});
  // 12-10 to 12-21: the VM opened in FreeRDP counted as another PC, and its title alone found no permitted window.
  for(const [lookup,win,unread] of [["{app:'xfreerdp'}",rdp("FreeRDP: 127.0.0.1:47300"),false],["'61'",rdp("FreeRDP: 127.0.0.1:47300"),false],["{title:'Windows VM'}",rdp("Windows VM"),false],
    ["{app:'xfreerdp'}",rdp("FreeRDP: 10.0.0.5"),true],["'61'",rdp("FreeRDP: 10.0.0.5"),true],["{title:'Office'}",rdp("Office PC"),true],["{app:'xfreerdp'}",rdp("FreeRDP: 10.0.0.5 - Production Windows VM"),true],
    ["{app:'gedit'}",{id:"9",pid:9,app:"gedit",title:"AnyDesk, WinBoat notes"},false]] as const) {
    const h=harness("화면 바꾼거 데모로 띄워봐"), act=(name:string)=>`const w=await computer.window(${lookup});await w.${name}`;
    expect([lookup,win.title,await cell(h,act("screenshot()"),win)]).toEqual([lookup,win.title,"screenshot"]);
    expect([lookup,win.title,h.call("read",{path:capture})?.block===true]).toEqual([lookup,win.title,unread]);
    expect([lookup,win.title,await cell(h,act("click(1,2)"),win)]).toEqual([lookup,win.title,"click"]);
    // The same lookup reads the window again after input that may not have arrived.
    expect([lookup,win.title,await cell(h,act("click(1,2)"),win,"timed out")]).toEqual([lookup,win.title,"failed"]);
    expect([lookup,win.title,await cell(h,act("screenshot()"),win)]).toEqual([lookup,win.title,"screenshot"]);
  }
});

test("blocked native substitutes and bound paste cannot replay on missing receipt",async()=>{
  const h=harness("애니데스크");
  await h.find({...viewer,find:"label"});
  const input={language:"py",code:"steps=[BoundStep(target,'paste',guard,'PrivateClipboard')]\nawait reader.run_bound(computer, win, steps, identity=label)"};
  expect(h.call("eval",input)?.input?.code).toContain("win.pid != 456");
  h.result("delivery uncertain",true);
  expect(h.call("eval",input)?.block).toBe(true);
  for (const command of ["microsoft-edge https://example.org","chromium-browser https://example.org","xdotool key --window 123 Return","gio open https://example.org"])
    expect(h.call("bash",{command})?.block).toBe(true);
  expect(h.eval("w.menu.select('File','Close')")?.block).toBe(true);
  expect(await h.summary()).toMatchObject({counts:{clipboard:1},verification:"FAIL"});
  expect(JSON.stringify(h.logs)).not.toContain("Private");
});

test("a saved picture opens in the desktop viewer during screen work, pages and unsettled paths do not",()=>{
  const h=harness("윈보트 데모 캡처해줘");
  h.call("bash",{command:"vm-desktop.sh snapshot --window-id w-21"});
  h.result("button @snap:e1");
  const open=(command:string)=>h.call("bash",{command}) as {block?:boolean; reason?:string}|undefined;
  for (const command of [
    `xdg-mime query default image/png; (setsid xdg-open "$HOME/2025년(KYS)/공차 분리/데모_261222.png" >/dev/null 2>&1 &); sleep 4`,
    'xdg-open "${HOME}/a b.PNG"', 'xdg-open ~/"a b"/c.jpeg', "gio open '/tmp/a b.jpg'", "xdg-open /tmp/a\\ b.webp",
    "xdg-open /tmp/a.png </dev/null >/dev/null 2>&1 &", "xdg-open /tmp/a.png &>/dev/null &",
  ]) expect([command,open(command)?.block===true]).toEqual([command,false]);
  for (const command of [
    "xdg-open", "xdg-open https://example.org/a.png", 'xdg-open "https://example.org"/a.png', "xdg-open /tmp/a.html", 'xdg-open "/tmp/a.png".html',
    "gio open /tmp/a.png https://example.org", "gio open /tmp/a.png 2>/dev/null https://example.org", "gio open /tmp/a.png &>/dev/null https://example.org",
    "gio open {/tmp/a,https://example.org/b}.png", 'xdg-open "$(cat /tmp/url).png"', "xdg-open `cat /tmp/url`.png",
    'export HOME=https://example.org; xdg-open "$HOME/a.png"', "google-chrome /tmp/a.png", "xdg-open /tmp/a.png; xdg-open https://example.org",
    'xdg-open /tmp/a.png >"$(firefox https://example.org; echo /tmp/viewer.log)"', "xdg-open /tmp/a.png; xdotool key Return",
  ]) expect([command,open(command)?.block===true]).toEqual([command,true]);
  expect(open('f=/tmp/a.png; xdg-open "$f"')?.reason).toContain("path written out");
  expect(h.call("read",{path:capture})?.block).not.toBe(true);
});

test("ordinary development prompts and remote viewer variants",async()=>{
  expect(harness("fix the edge case").guide).toBeUndefined();
  for (const code of ["edge function", "edge-to-edge", "WordPress plugin"]) expect(harness(code).guide).toBeUndefined();
  expect(harness("Open WordPress in Chrome").call("ego_browser",{script:"await page.goto(u)"})?.block).not.toBe(true);
  const standalone = harness("");
  await standalone.find({window:"Calculator",find:"Total"});
  expect(standalone.requests).toHaveLength(1);
  await standalone.find({window:"WinBoat",find:"Total"});
  expect(standalone.requests).toHaveLength(1);
  const dev = harness("Check how the query behaves in edge cases");
  expect(dev.guide).toBeUndefined();
  expect(dev.eval("db.select()")?.block).not.toBe(true);
  expect(harness("원격 저장소에 푸시하고 PR 페이지를 브라우저로 확인해줘").call("ego_browser",{script:"await page.goto(u)"})?.block).not.toBe(true);
  for(const prompt of ["RDP remote desktop","FreeRDP","TigerVNC"]){
    const h=harness(prompt);
    for (const code of ["await computer.screenshot?.()","await computer.click?.(20,30)"]) expect(h.eval(code)?.block).toBe(true);
    await h.find({...viewer,window:"^Google Chrome$",steps});
    expect(h.requests).toHaveLength(0);
  }
  const h=harness("컴퓨터유즈",[{code:3}]);
  await h.find({window:"AnyDesk",find:"Missing"});
  expect(h.eval('// cuelo-ax {"action":"inspect","xid":999,"pid":888}')?.block).toBe(true);
});

test("a browser name in a path, a search or test data is not a browser being opened",()=>{
  const h=harness("VM 화면 봐줘"), blocked=(command:string)=>h.call("bash",{command})?.block===true;
  h.call("bash",{command:"vm-desktop.sh snapshot --window-id w-21"});
  h.result("button @snap:e1");
  for (const command of ["bun test linux/bin/ego-browser.test.mjs tests/firefox.test.ts","rg -n 'xdg-open|firefox' src","rg \"msedge|chromium\" -l","which chromium convert",
    "python3 - <<'E'\nfor app in ('Anydesk','firefox'): print(app)\nE","fc-list | head -3; python3 -c \"import PIL; print('chromium')\"",
    "rg -n 'from playwright.sync_api import sync_playwright' src","rg -e 'import selenium' src","rg --type python -n -e 'from playwright.sync_api import sync_playwright' src","command -v /usr/bin/firefox"])
    expect([command,blocked(command)]).toEqual([command,false]);
  for (const command of ["firefox","cd /tmp && /usr/bin/google-chrome --headless a.html","(setsid firefox https://example.org &)","DISPLAY=:0 chromium","bash -lc 'firefox https://example.org'",
    "timeout 5 xdg-open https://example.org","python3 - <<'E'\nfrom playwright.sync_api import sync_playwright\nE","npx playwright open","python3 -m webbrowser https://example.org",
    "echo \"$(msedge https://example.org)\"","if true; then firefox; fi","\"/usr/bin/firefox\" https://example.org","cd /tmp; '/opt/chromium' a.html","python3 -c 'import playwright'",
    "bun - <<'E'\nimport { chromium } from 'playwright'\nE","node -e \"require('puppeteer')\"","command firefox","python3 -u -c 'import webbrowser; webbrowser.open(\"https://example.org\")'"])
    expect([command,blocked(command)]).toEqual([command,true]);
});

test("a cell counts by the code it runs, not by a browser or desktop named in its text",()=>{
  // 12-27: file paths and evidence notes locked half a day of work on a desktop app's code.
  const h=harness("이 함수 고쳐줘");
  h.call("ego_browser",{script:"console.log(await page.title())"});
  h.result("title");
  const blocked=(code:string,language="js")=>h.call("eval",{code,language})?.block===true;
  for(const code of ["const files=['native/desktop.ts','apps/desktop.rs']; console.log(files.filter(p=>/desktop\\.(?:ts|rs)/.test(p)))","const env={runtime:'ego lite Chromium 160 verify'}; await Bun.write('/tmp/a.json',JSON.stringify(env))",
    "const ui=async(...ops)=>{const result=await desktop.act(...ops);return result.ok}; await ui(['click','#a'])","b.focus();press(b,'F7'); // browser.open"]) expect([code,blocked(code)]).toEqual([code,false]);
  for(const code of ["pic=Image.open('/tmp/x/desktop.png');pic.thumbnail((820,600));print(pic)","import importlib.util\nprint([importlib.util.find_spec(x) for x in ['jiwer','playwright','selenium']])","t='import x from \"./native/desktop\"; browser.rs'"])
    expect([code,blocked(code,"py")]).toEqual([code,false]);
  for(const code of ["const {chromium}=await import('playwright')","const p=require(\"puppeteer\")","await browser.open({url:'https://example.org'})","Bun.spawn(['chromium','https://example.org'])","await Bun.$`firefox https://example.org`","computer.run(async({desktop})=>desktop.screenshot())"])
    expect([code,blocked(code)]).toEqual([code,true]);
  for(const code of ["from playwright.sync_api import sync_playwright","import subprocess; subprocess.run(['firefox','https://example.org'])","import importlib; importlib.import_module('selenium')","import webbrowser; webbrowser.open('https://example.org')"])
    expect([code,blocked(code,"py")]).toEqual([code,true]);
  // command-guard's stated exception for what ego cannot do. It opens no window, and never stands in for a tab the user named.
  const run="CUELO_HEADLESS_REASON='fake microphone' chromium --headless=new --use-fake-device-for-media-stream http://127.0.0.1:4000";
  for(const [command,refused] of [[run,false],[run.replace("--headless=new ",""),true],[run.replace(/^\S+ \S+ /,""),true]] as const) expect([command,h.call("bash",{command})?.block===true]).toEqual([command,refused]);
  expect(harness("공유 탭").call("bash",{command:run})?.block).toBe(true);
});

test("classifies worker and bound stops relative to delivery",async()=>{
  const timed = harness("AnyDesk",[{code:5,failedStep:0,stderr:"verification timeout"}]);
  await timed.find({...viewer,steps:[{type:"hello",verify:"field",roi:{x:0,y:0,width:40,height:40}},steps[1]]});
  expect((await timed.summary()).status).toBe("uncertain");
  for (const [stderr,status] of [["ambiguous: multiple matches","miss"],["change timeout","uncertain"]]){
    const h=harness("AnyDesk",[{code:5,failedStep:status==="miss"?0:1,stderr}]);
    await h.find({...viewer,steps:[steps[0],{waitChange:true},steps[1]]});
    expect((await h.summary()).status).toBe(status);
  }
  for (const [why,status] of [["verification timeout","miss"],["input permission refused; stop","stopped"]]){
    const h=harness("AnyDesk");
    await h.find({...viewer,find:"label"});
    h.call("eval",{language:"py",code:"await reader.run_bound(computer, win, steps, identity=label)"});
    h.result(`step 1: ${why}`,true);
    expect((await h.summary()).status).toBe(status);
  }
});
