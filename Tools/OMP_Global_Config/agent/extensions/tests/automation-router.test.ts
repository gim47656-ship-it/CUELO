import { expect, test } from "bun:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { z } from "zod";
import { createScreenFastPath } from "../../cuelo-plugins/screen-fast-path";

type Args = Record<string, unknown>;
type Response = { block?: boolean; input?: Args; message?: {content: string} };
const viewer = {window:"AnyDesk", xid:123, pid:456};
const steps = [{click:"PrivateLabel"}, {verify:"PrivateVerification"}];
function harness(prompt: string, runs: {code:number; failedStep?:number; stderr?:string}[] = []) {
  const hooks = new Map<string, (event: Args, ctx: unknown) => Response | undefined>();
  const ctx = {sessionManager:{getSessionId:()=>"session",getLeafEntry:()=>undefined}};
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
    result:(text:string,isError=false,details?:Args)=>fire("tool_result",{toolName:"eval",input:{},toolCallId:"id",content:[{type:"text",text}],isError,details}),
    summary:async()=>JSON.parse(await find({summary:true}))};
}

test("Korean requests route before windows; remote Edge never runs on local web",async()=>{
  for(const word of ["컴퓨터유즈","윈보트","브라우저 자동화","원격","엣지","애니데스크","Computer Use"]) expect(harness(word).guide).toContain("ego_browser");
  const h=harness("컴퓨터유즈를써서 애니데스크에지금 서버연결되있는데 엣지창을 다시닫고 검색해줘");
  expect(h.eval("await computer.windows()")?.block).not.toBe(true);
  for(const code of ["await ad.screenshot()","await computer['click'](2,3)","computer.run(async({desktop})=>{const w=await desktop.window('123');await w.click(x,y);await w.zoom(rect)})","await computer.clipboard.write('PrivateClipboard')","await browser.open({})"]) expect(h.eval(code)?.block).toBe(true);
  expect(h.call("ego_browser",{script:"await page.goto(url)"})?.block).toBe(true);
  await h.find({window:"AnyDesk",steps});
  await h.find({...viewer,steps:[{click:"OK"}]});
  expect(h.requests).toHaveLength(0);
  await h.find({...viewer,steps});
  await h.find({...viewer,xid:124,steps});
  expect(h.requests).toHaveLength(1);
  expect(await h.summary()).toMatchObject({environment:"remote",verification:"PASS",counts:{ocr:2}});
  expect(JSON.stringify(h.logs)).not.toContain("Private");
});

test("same-target re-search after miss, no replay after failed verification or intervention",async()=>{
  const h=harness("RDP",[{code:3,failedStep:0},{code:3,failedStep:1}]);
  await h.find({...viewer,steps});
  await h.find({...viewer,steps:[{clickTemplate:"PrivateIcon"},steps[1]]});
  await h.find({...viewer,steps});
  expect(h.requests).toHaveLength(2);
  expect(await h.summary()).toMatchObject({status:"uncertain",verification:"FAIL",retries:1,transitions:["ocr->template:miss"]});
  await h.find({...viewer,find:"label"});
  expect(h.requests).toHaveLength(3);
  await h.find({...viewer,steps});
  expect(h.requests).toHaveLength(3);
  for(const stderr of ["UserIntervened","PermissionDenied"]) {
    const stop=harness("AnyDesk",[{code:5,stderr}]);
    await stop.find({...viewer,steps});
    await stop.find({...viewer,find:"label"});
    expect(stop.requests).toHaveLength(1);
    expect(await stop.summary()).toMatchObject({status:"stopped"});
  }
});

test("shared tab and profile remain pinned after miss",async()=>{
  const h=harness("공유 탭");
  const request={profile:"user",intent:{targetId:"PrivateTab"}};
  expect(h.call("ego_browser",request)?.block).not.toBe(true);
  h.result("",false,{automation:{status:"miss"}});
  for(const arg of [{script:"await task.newPage()"},{intent:{targetId:"other"}},{...request,profile:"verify"}]) expect(h.call("ego_browser",arg)?.block).toBe(true);
  expect(h.eval("await computer.screenshot()")?.block).toBe(true);
  expect(h.call("bash",{command:"chromium https://example.org"})?.block).toBe(true);
  expect(JSON.stringify(h.logs)).not.toContain("Private");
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
    expect(h.eval('// cuelo-ax {"action":"press","target":"OK","verify":"Done","xid":123,"pid":456}')?.block).toBe(true);
    expect(h.call("ego_browser",{script:"await task.newPage()"})?.block).toBe(true);
    await h.find({...viewer,window:"ego-lite",steps});
    expect(h.requests).toHaveLength(0);
  }
  for (const prefix of ["AnyDesk", "WinBoat", "공유 탭", '<chrome-tab target="A">', "웹페이지", "https://example.org"]) {
    expect(harness(`${prefix} ego lite 제목 표시줄 화면 캡처해줘`).eval(inspect)?.block).toBe(true);
  }
  const page = harness("ego lite에서 스샷 찍어줘");
  expect(page.eval(inspect)?.block).toBe(true);
  expect(page.call("ego_browser",{script:"await page.screenshot()"})?.block).not.toBe(true);
});

test("AX -> OCR -> scoped inspection only on same local target",async()=>{
  const h=harness("리눅스 앱",[{code:3}]);
  const ax=(action:string,pid=456)=>h.eval("// cuelo-ax "+JSON.stringify({action,xid:123,pid,verify:"Done"}));
  const find={...viewer,window:"Demo",find:"Done"};
  await h.find(find);
  expect(h.requests).toHaveLength(0);
  const code=String(ax("verify")?.input?.code);
  expect(code).toContain("desktop.window");
  h.result("AX unavailable",true);
  expect(ax("inspect")?.block).toBe(true);
  await h.find(find);
  expect(ax("inspect",457)?.block).toBe(true);
  expect(ax("inspect")?.input?.code).toContain("w.screenshot");
  h.result("inspected");
  expect(await h.summary()).toMatchObject({counts:{AX:1,ocr:1,general:1}});
});

test("WinBoat probes UIA first and holds after post-input timeout",async()=>{
  const h=harness("윈보트");
  const vm=(cmd:string)=>h.call("bash",{command:"vm-desktop.sh "+cmd});
  await h.find({...viewer,steps});
  expect(h.requests).toHaveLength(0);
  expect(vm("snapshot --window-id w-21")?.block).not.toBe(true);
  h.result("button @snap:e1");
  expect(vm("snapshot --window-id w-22")?.block).toBe(true);
  expect(vm("steps '[{\"command\":\"click\"}]'")?.block).toBe(true);
  expect(vm(`steps '[{"command":"click","args":{"ref_id":"@other:e1"}}]'`)?.block).toBe(true);
  expect(vm(`steps '[{"command":"click","args":{"ref_id":"@snap:e1"}}]'`)?.block).not.toBe(true);
  h.result("timed out",true);
  expect(vm("steps '[]'")?.block).toBe(true);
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
  expect(harness("Use vncviewer to open Chrome on the guest").call("ego_browser",{script:"await page.goto(u)"})?.block).toBe(true);
  expect(harness("원격 저장소에 푸시하고 PR 페이지를 브라우저로 확인해줘").call("ego_browser",{script:"await page.goto(u)"})?.block).not.toBe(true);
  for(const prompt of ['<chrome-tab target="A"> AnyDesk 원격 Edge',"Open Edge on the remote PC","RDP remote desktop","FreeRDP","TigerVNC"]){
    const h=harness(prompt);
    for (const code of ["await computer.screenshot?.()","await computer.click?.(20,30)","await browser.open({})"]) expect(h.eval(code)?.block).toBe(true);
    for (const tool of ["browser","ego_browser"]) expect(h.call(tool,{action:"open"})?.block).toBe(true);
    expect(h.call("read",{path:"/tmp/AnyDesk.png?q=Describe the dialog"})?.block).toBe(true);
    await h.find({...viewer,window:"^Google Chrome$",steps});
    expect(h.requests).toHaveLength(0);
  }
  const h=harness("컴퓨터유즈",[{code:3}]);
  await h.find({window:"AnyDesk",find:"Missing"});
  expect(h.eval('// cuelo-ax {"action":"inspect","xid":999,"pid":888}')?.block).toBe(true);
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
