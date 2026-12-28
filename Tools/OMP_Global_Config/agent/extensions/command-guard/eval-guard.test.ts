import { describe, expect, test } from "bun:test";

import { createEgoLiteProbe, createLinuxEgoProbe, evalNeedsGateTime, matchBlockedEvalModelBridge, matchHeadlessBash, matchRelayBrowserOpen } from "./eval-guard";

describe("eval spawn bypass", () => {
  test("eval의 child 생성 호출과 흔한 alias 우회를 차단한다", () => {
    const blocked = [
      'await agent("inspect")',
      'await workpool(items)',
      'await tool.task({ agent: "maker", task: "x" })',
      'const run = agent; await run("x")',
      'spawn = workpool\nspawn(items)',
    ];
    for (const code of blocked) {
      expect(matchBlockedEvalModelBridge({ language: "js", code })).toMatch(/SpawnGuard/);
    }
  });

  test("판정 상담용 stateless completion과 일반 eval·browser 관측은 허용한다", () => {
    const allowed = [
      'completion("judge", { model: "slow" })',
      'const verdict = completion(packet, { model: "slow" }); display(await verdict.wait())',
      'const data = await read("package.json"); display(data)',
      'await tool.browser({ action: "screenshot" })',
      'const agentCount = rows.length; display(agentCount)',
    ];
    for (const code of allowed) {
      expect(matchBlockedEvalModelBridge({ language: "js", code })).toBeUndefined();
    }
  });

  test("코드에 Main 게이트 도구 호출이 보이는 셀은 시간 제한을 없앨 대상으로 고른다", () => {
    const calls = [
      "finalize_result=await tool.git_finalize({'i':'x','files':files})",
      'const r = await tool.cross_review({ action: "review", files })',
      "await tool . slop_check({files: [f]})",
      'await tool["deploy_verify"]({ revision })',
      'await tool["deploy_verify" ]({ revision })',
      "t = tool\nawait t.git_finalize({})",
      "const { cross_review: review } = tool; await review({})",
      'f = getattr(tool, "slop_check")',
      "const f = (tool.git_finalize); f()",
      "const t = (tool); t.cross_review()",
      "const $tools = tool; await $tools.cross_review()",
      "const finalize = (tool).git_finalize; await finalize()",
      "await (tool).git_finalize({})",
      "r = await tool.deploy_verify({})",
      "fin = tool.git_finalize\nawait fin({})",
      'await tool.git_integrate({ checks: ["bun test"] })',
    ];
    for (const code of calls) {
      for (const language of ["py", "js"] as const) {
        expect(matchBlockedEvalModelBridge({ language, code })).toBeUndefined();
        for (const timeout of [undefined, 30, 600]) expect(evalNeedsGateTime({ language, code, timeout })).toBe(true);
        for (const timeout of [0, 900]) expect(evalNeedsGateTime({ language, code, timeout })).toBe(false);
      }
    }
  });

  test("게이트 도구 이름이 문자열·변수명에만 나오는 일반 eval은 허용한다", () => {
    const allowed = [
      'print("git_finalize 결과는 직접 호출로 받는다")',
      "git_finalize_result = None",
      "const cross_review_ids = []; display(cross_review_ids)",
      "await tool.read({ path: 'a.ts' })",
      "await tool.browser({ action: 'screenshot' })",
      "const local = ignored => ({ deploy_verify() { return 42; } }); local(tool).deploy_verify();",
      "completion(packet, { model: 'slow' })",
      "const ids = tool.cross_review_ids; display(ids)",
      'const t = tool; completion("Explain cross_review"); const cross_review = 1',
    ];
    for (const code of allowed) {
      expect(evalNeedsGateTime({ language: "py", code })).toBe(false);
    }
  });
});

describe("BrowserSpaceGuard", () => {
  const ego = async () => true;
  const noEgo = async () => false;
  const result = (code: number, killed = false) => async () => ({ code, stdout: "", stderr: "", killed });
  const counted = (run: () => Promise<unknown>) => {
    const calls: string[][] = [];
    const exec = async (args: string[]) => { calls.push(args); return run(); };
    return { calls, exec: exec as never };
  };
  const relayCells = {
    js: [
      'const tab = await browser.open({ name: "check", url: "http://localhost:3000" })',
      'await browser.open({ name: "h", url, app: "chromium" })',
      'await browser.open({ app: "webkit" })',
      'await browser.open({ app: "http://127.0.0.1:32899" })',
      'await browser.open({ app: "/opt/chromium", argv: ["--no-sandbox"] })',
      'await browser["open"]({ name: "x" })',
      'const b = browser; await b.open({ name: "x" })',
      'await browser.open({ name: "a", target: "Gmail" }); await browser.open({ name: "b" })',
      'await browser.open({ name: "m", metadata: { target: "Gmail" } })',
      'const opts = { metadata: { target: "Gmail" } }; await browser.open(opts)',
      'const event = { target: "#button" }; const opts = { name: "x" }; await browser.open(opts)',
      'const fn = ({ target }) => target; const opts = { name: "x" }; await browser.open(opts)',
      'await browser.open({ app: { target: "Gmail" } })',
      'const app = { target: "Gmail" }; await browser.open({ app, url: "https://example.test" })',
    ],
    py: [
      'tab = await browser.open(name="check", url="http://localhost:3000")',
      'tab = await browser.open(name="h", app="chromium")',
      'tab = await browser.open(app="webkit")',
      'tab = await browser.open(app="http://127.0.0.1:32899")',
      'tab = await browser.open(app="/opt/chromium", argv=["--no-sandbox"])',
      'tab = await browser.open(name="fixture", metadata={"target": "Gmail"})',
      'opts = {"metadata": {"target": "Gmail"}}\nawait browser.open(opts)',
      'await browser.open(**opts, metadata={"target": "Gmail"})',
    ],
  } as const;

  test("ego lite PC에서 최상위 target 없는 browser.open은 모든 app에서 TaskSpace 안내로 막는다", async () => {
    for (const language of ["js", "py"] as const) {
      for (const code of relayCells[language]) {
        const reason = await matchRelayBrowserOpen({ language, code }, ego);
        expect(reason).toMatch(/BrowserSpaceGuard/);
        expect(reason).toMatch(/`ego_browser`.*TaskSpace.*`target`/);
        expect(reason).not.toContain("\n");
      }
    }
  });

  test("사용자가 지목한 최상위 target과 browser.open이 없는 셀은 통과한다", async () => {
    const allowed = [
      { language: "js", code: 'await browser.open({ name: "mail", app: "relay", target: "Gmail" })' },
      { language: "py", code: 'await browser.open(name="mail", app="relay", target="Gmail")' },
      { language: "js", code: 'await browser.open({ app: "http://127.0.0.1:32899", target: "Gmail" })' },
      { language: "js", code: 'const opts = { name: "m", target: "Gmail" }; await browser.open(opts)' },
      { language: "js", code: 'const opts = { target: "Gmail" }; await browser.open(opts,)' },
      { language: "js", code: 'await browser.open(({ name: "m", target: "Gmail" }))' },
      { language: "js", code: 'await browser.open({ name: "m", /* reuse, existing tab */ target: "Gmail" })' },
      { language: "js", code: 'const target = "Gmail"; await browser.open({ name: "m", target })' },
      { language: "py", code: 'await browser.open(name=str(4 // 2), target="Gmail")' },
      { language: "py", code: 'opts = dict(target="Gmail")\nawait browser.open((opts))' },
      { language: "py", code: 'opts = {"target": "Gmail"}\nawait browser.open((opts))' },
      { language: "js", code: 'const base = { target: "Gmail" }; await browser.open({ ...base, name: "m" })' },
      { language: "js", code: 'await browser.close({ name: "check" })' },
      { language: "js", code: 'const tab = browser.tab("check"); await tab.goto("http://localhost:3000")' },
      { language: "js", code: 'const pages = await browser.targets({ app: "relay" })' },
      { language: "py", code: 'import webbrowser\nwebbrowser.open("http://localhost:3000")' },
    ] as const;
    for (const input of allowed) {
      expect(await matchRelayBrowserOpen(input, ego)).toBeUndefined();
    }
  });

  test("ego lite가 없는 PC(래퍼 127·실행 파일 없음)에서는 막지 않고, browser.open이 없으면 확인하지도 않는다", async () => {
    const code = relayCells.js[0];
    for (const run of [result(127), async () => { throw Object.assign(new Error("spawn ego-browser ENOENT"), { code: "ENOENT" }); }]) {
      const probe = counted(run);
      expect(await matchRelayBrowserOpen({ language: "js", code }, createEgoLiteProbe(probe.exec))).toBeUndefined();
      expect(probe.calls).toEqual([["--version"]]);
    }
    const unused = counted(result(0));
    expect(await matchRelayBrowserOpen({ language: "js", code: 'await browser.close({ name: "x" })' }, createEgoLiteProbe(unused.exec))).toBeUndefined();
    expect(unused.calls).toEqual([]);
    expect(await matchRelayBrowserOpen({ language: "js", code }, noEgo)).toBeUndefined();
  });

  test("확인 결과는 프로세스마다 한 번만 묻고, 시간 초과·다른 실패는 막지 않고 다음에 다시 묻는다", async () => {
    const code = relayCells.py[0];
    const present = counted(result(0));
    const available = createEgoLiteProbe(present.exec);
    expect(await matchRelayBrowserOpen({ language: "py", code }, available)).toMatch(/BrowserSpaceGuard/);
    expect(await matchRelayBrowserOpen({ language: "py", code }, available)).toMatch(/BrowserSpaceGuard/);
    expect(present.calls).toHaveLength(1);
    for (const run of [result(0, true), result(3)]) {
      const failing = counted(run);
      const probe = createEgoLiteProbe(failing.exec);
      expect(await matchRelayBrowserOpen({ language: "py", code }, probe)).toBeUndefined();
      expect(await matchRelayBrowserOpen({ language: "py", code }, probe)).toBeUndefined();
      expect(failing.calls).toHaveLength(2);
    }
  });

  test("네이티브 Linux는 ego가 떠 있을 때만 headless까지 막고, 꺼지면 다시 허용한다", async () => {
    const code = 'await browser.open({ name: "h", url, app: { relay: false } })';
    let host = true;
    let appPort = false;
    let cdp = true;
    const probe = createLinuxEgoProbe({
      hostInstalled: () => host,
      appPortFileExists: () => appPort,
      cdpListening: async () => cdp,
    });
    expect(await matchRelayBrowserOpen({ language: "js", code }, probe)).toMatch(/BrowserSpaceGuard/);
    cdp = false;
    expect(await matchRelayBrowserOpen({ language: "js", code }, probe)).toBeUndefined();
    appPort = true;
    expect(await matchRelayBrowserOpen({ language: "js", code }, probe)).toMatch(/BrowserSpaceGuard/);
    host = false;
    expect(await matchRelayBrowserOpen({ language: "js", code }, probe)).toBeUndefined();
    const throwing = createLinuxEgoProbe({
      hostInstalled: () => true,
      appPortFileExists: () => false,
      cdpListening: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(await matchRelayBrowserOpen({ language: "js", code }, throwing)).toBeUndefined();
    const throwingHost = createLinuxEgoProbe({
      hostInstalled: () => {
        throw new Error("EACCES");
      },
      appPortFileExists: () => true,
      cdpListening: async () => true,
    });
    expect(await matchRelayBrowserOpen({ language: "js", code }, throwingHost)).toBeUndefined();
  });

  test("ego lite PC의 셸에서 직접 띄우는 headless 브라우저를 막고 검색·예외·PDF는 통과시킨다", async () => {
    const yes = async () => true;
    for (const command of [
      "chromium --headless=new --screenshot=/tmp/a.png file:///tmp/a.html",
      "cd /tmp && timeout 50 /usr/bin/chromium --no-first-run \\\n  --user-data-dir=\"$PWD/p\" --headless=new about:blank | head",
      "d=$(mktemp -d); X=1 google-chrome --headless http://localhost:3000 &",
      "cat > /tmp/v.cjs <<'E'\nconst b = await chromium.launch({ headless: true });\nE\nnode /tmp/v.cjs",
      "cat > r.ts <<'E'\nBun.spawn([\"/usr/bin/chromium\", \"--headless=new\"]);\nE\nbun r.ts",
    ]) {
      expect(await matchHeadlessBash(command, yes)).toMatch(/BrowserSpaceGuard/);
      expect(await matchHeadlessBash(command, async () => false)).toBeUndefined();
    }
    for (const command of [
      "rg -n 'x|chromium --headless' doc",
      "rg 'chromium\\.launch\\(' lib; which chromium",
      "git commit -m \"block; chromium --headless runs\"",
      "CUELO_HEADLESS_REASON=fake-mic chromium --headless --use-fake-device-for-media-stream about:blank",
      "chromium --headless --print-to-pdf=/tmp/a.pdf file:///tmp/a.html",
      "bun test lib/a.test.ts",
    ]) expect(await matchHeadlessBash(command, yes)).toBeUndefined();
  });
});
