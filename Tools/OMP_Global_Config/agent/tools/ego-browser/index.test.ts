import type { CustomToolFactory } from "@oh-my-pi/pi-coding-agent";
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCleanup, buildPrelude, buildScript, createFactory, createLinuxExec, isNativeLinux, linuxGuidePath, linuxHostPath, defaultExec, LINUX_VERIFY_UNSUPPORTED, linuxExec, runEgoBrowser, spaceName, usesLinuxApp, VERIFY_PROFILE_MISSING, VERIFY_PROFILE_NAME, type Exec, type ExecResult } from "./index";

// 검증 범위: 스크립트 조립(공간 이름·프로필 id·finish), 종료 코드별 결과 문구, stdin 전달과 ENOENT·시간 초과(가짜 ego-browser 실행 파일).
// 가짜 경계: fakeExec는 ego-browser를 대신한다. 실제 TaskSpace·프로필 격리·페이지 동작은 여기서 증명하지 않는다(실제 스모크는 작업 기록 참고).
function fakeExec(result: ExecResult | Error): { exec: Exec; calls: { args: string[]; input: string; timeoutMs: number }[] } {
  const calls: { args: string[]; input: string; timeoutMs: number }[] = [];
  const exec: Exec = async (args, input, options) => {
    calls.push({ args, input, timeoutMs: options.timeoutMs });
    if (result instanceof Error) throw result;
    return result;
  };
  return { exec, calls };
}
const UUID_A = "0199f6a1-2b3c-7d4e-8f50-123456789abc";
const UUID_B = "0199f6a1-2b3c-7d4e-8f50-123456789abd"; // 앞 32자가 같고 마지막만 다르다
const ok = (stdout: string, stderr = ""): ExecResult => ({ code: 0, stdout, stderr, killed: false });

describe("runEgoBrowser script assembly", () => {
  test("binds one stable space per session and profile; user leaves the profile to ego", async () => {
    const { exec, calls } = fakeExec(ok("x"));
    await runEgoBrowser({ script: "console.log(1)" }, { exec, sessionId: UUID_A });
    await runEgoBrowser({ script: "console.log(2)", profile: "verify" }, { exec, sessionId: UUID_A });
    await runEgoBrowser({ script: "console.log(3)", profile: "verify" }, { exec, sessionId: UUID_A });
    await runEgoBrowser({ script: "console.log(4)", profile: "verify" }, { exec, sessionId: UUID_B });
    expect(calls.every((call) => call.args.join(" ") === "nodejs")).toBe(true);
    expect(calls[0].input).toContain(`taskSpace("cuelo-${UUID_A}-user")`);
    expect(calls[0].input).not.toContain("profileId");
    expect(calls[2].input.split("\n")[0]).toBe(calls[1].input.split("\n")[0]);
    expect(calls[3].input).toContain(`taskSpace("cuelo-${UUID_B}-verify"`);
    expect(calls[0].input).toContain('const page = task.page("p1");');
    expect(calls[0].input.indexOf("taskSpace(")).toBeLessThan(calls[0].input.indexOf("console.log(1)"));
  });

  test("finish closes the space even when the script throws; without finish nothing is closed", async () => {
    const execute = async (finish: boolean, body: string, report = false) => {
      const finished: unknown[] = [];
      const task = { page: () => ({}), handOff: async () => { finished.push("user"); }, finish: async (options: unknown) => { finished.push(options); } };
      const source = buildScript("n", "user", body, finish, "official", report);
      const outcome = await new Function("taskSpace", "console", `return (async () => { ${source} })()`)(async () => task, { log() {} }).then(() => "ok", (error: Error) => error.message);
      return { finished, outcome };
    };
    expect(await execute(true, "throw new Error('script failed')")).toEqual({ finished: [{ keep: [] }], outcome: "script failed" });
    expect(await execute(true, "const note = 1;")).toEqual({ finished: [{ keep: [] }], outcome: "ok" });
    // The official SDK throws on a second finish, so a script that ended its space itself is left alone.
    expect(await execute(true, "await task.finish({ keep: ['p1'] });")).toEqual({ finished: [{ keep: ["p1"] }], outcome: "ok" });
    expect(await execute(true, "const task = await taskSpace('n'); await task.finish({ keep: [] }); throw new Error('later');")).toEqual({ finished: [{ keep: [] }], outcome: "later" });
    // A space the user took over is not the script's to close, and an error after either end is still the script's own.
    expect(await execute(true, "await task.handOff();")).toEqual({ finished: ["user"], outcome: "ok" });
    for (const [end, closed] of [["finish", true], ["handOff", false]] as const) {
      const { outcome } = await execute(true, `await task.${end}(); throw new Error('later');`, true);
      expect(JSON.parse(outcome.slice("cuelo-ego-body-failure: ".length))).toMatchObject({ finished: closed, diagnostic: expect.stringContaining("later") });
    }
    expect(await execute(false, "throw new Error('script failed')")).toEqual({ finished: [], outcome: "script failed" });
    expect(await execute(false, "const task2 = task; void task2;")).toEqual({ finished: [], outcome: "ok" });
  });

  test("static imports at the top of a script stay at module level; other text that looks like one is untouched", () => {
    const lead = "// tools\nimport fs from 'node:fs';import { a as b } from \"x\"\nimport * as path from 'node:path';";
    const source = buildScript("n", "user", `${lead}\nconsole.log(fs, b, path);`, true);
    expect(source.startsWith(lead)).toBe(true);
    expect(source.split("import ")).toHaveLength(4);
    expect(() => new Bun.Transpiler({ loader: "js" }).transformSync(source)).not.toThrow();
    for (const body of ["const m = await import('x');", "import('x').then(console.log);", "write(`\nimport fs from 'node:fs';\n`);"]) {
      expect(buildScript("n", "user", body, false)).toContain(`{\n${body}\n}`);
    }
    expect(buildScript("n", "user", `${lead}\n1;`, false, "linux")).toContain(`{\n${lead}\n1;\n}`);
  });

  test("a named taskSpace call in the script returns the session's task; a numeric id or options still reach ego; the body result is printed", async () => {
    const opened: unknown[] = [];
    const session = { page: () => "p1 page", finish: async () => {}, profileId: "user" };
    const other = { page: () => "other page", profileId: "user" };
    const fake = async (id: unknown, options?: { profileId?: string }) => {
      opened.push(id);
      if (options?.profileId) return { page: () => "profile page", profileId: options.profileId };
      return typeof id === "number" ? other : session;
    };
    const run = async (body: string, finish = false) => {
      const logged: unknown[] = [];
      const console = { log: (value: unknown) => { logged.push(value); }, error() {} };
      await new Function("taskSpace", "console", `return (async () => { ${buildScript("n", "user", body, finish)} })()`)(fake, console);
      return logged.at(-1);
    };
    expect(await run("const task = await taskSpace('my check'); const page = task.page('p1'); const resumed = await taskSpace(7); return [page, resumed.page()];")).toEqual(["p1 page", "other page"]);
    expect(opened).toEqual(["n", 7]);
    expect(await run("return (await taskSpace('check', { profileId: 'verify' })).profileId;")).toBe("verify");
    expect(await run("const taskSpace = async () => 'own'; return await taskSpace();", true)).toBe("own");
    expect(await run("const __egoTask = await taskSpace(7); return (await taskSpace('my check')).page();")).toBe("p1 page");
    opened.length = 0;
    expect(await run("var taskSpace = async () => 'own var'; var task = 1; var page = 2; return [await taskSpace(), task, page];", true)).toEqual(["own var", 1, 2]);
    expect(await run("return (await taskSpace('fresh', undefined)).page();", true)).toBe("p1 page");
    await run("await taskSpace('empty', {}); await taskSpace('unset', { profileId: undefined });", true);
    expect(opened).toEqual(["n", "n", "n"]);
  });

  test("verify picks the profile by name, resumes an existing space, and never falls back to another profile", async () => {
    // ego의 실제 계약: profileId를 준 taskSpace()는 이미 있는 이름이면 거절한다(0.6.0.16 실측).
    // 프로필 목록은 10-22 집 PC 모양이다: `Profile 2`가 사용자 프로필이고 검증 프로필은 다른 id다.
    const home = [{ id: "Profile 2", isDefault: false, name: "영수 김" }, { id: "Profile 1", isDefault: true, name: "내 Chrome" }, { id: "Profile 3", isDefault: false, name: VERIFY_PROFILE_NAME }];
    const run = (name: string, list: { id: string; isDefault: boolean; name: string }[], spaces = new Map<string, { profileId?: string }>()) => {
      const fakeTaskSpace = async (spaceName: string, options?: { profileId?: string }) => {
        if (spaceName === "broken") throw new Error("EGO_BACKEND_DOWN");
        if (spaces.has(spaceName) && options?.profileId) throw new Error(`taskSpace profileId only applies when creating a new task space; "${spaceName}" already exists`);
        if (!spaces.has(spaceName)) spaces.set(spaceName, { profileId: options?.profileId });
        return { name: spaceName, profileId: spaces.get(spaceName)!.profileId, page: () => ({}) };
      };
      return { spaces, task: new Function("taskSpace", "profiles", `return (async () => { ${buildPrelude(name, "verify")} return task; })()`)(fakeTaskSpace, async () => list) };
    };
    const first = run("s-verify", home);
    expect((await first.task).profileId).toBe("Profile 3");
    expect((await run("s-verify", home, first.spaces).task).profileId).toBe("Profile 3"); // 두 번째 호출: 만들 때의 프로필을 그대로 이어 쓴다
    await expect(run("broken", home).task).rejects.toThrow("EGO_BACKEND_DOWN");
    const missing = run("s-missing", home.filter((item) => item.name !== VERIFY_PROFILE_NAME));
    await expect(missing.task).rejects.toThrow(VERIFY_PROFILE_MISSING);
    expect(missing.spaces.size).toBe(0);
  });

  test("session ids that differ only at the end never share a space", () => {
    expect(spaceName(UUID_A, "user")).not.toBe(spaceName(UUID_B, "user"));
    expect(spaceName(UUID_A, "user")).not.toBe(spaceName(UUID_A, "verify"));
  });

  test("rejects an empty script and an unknown profile before launching ego", async () => {
    const { exec, calls } = fakeExec(ok(""));
    await expect(runEgoBrowser({ script: "  \n" }, { exec, sessionId: "s" })).rejects.toThrow("비어");
    await expect(runEgoBrowser({ script: "1", profile: "other" as never }, { exec, sessionId: "s" })).rejects.toThrow("profile");
    expect(calls).toHaveLength(0);
  });

  test("bounds the timeout", async () => {
    const { exec, calls } = fakeExec(ok(""));
    await runEgoBrowser({ script: "1", timeoutMs: 99_999_999 }, { exec, sessionId: "s" });
    await runEgoBrowser({ script: "1", timeoutMs: -5 }, { exec, sessionId: "s" });
    expect(calls.map((call) => call.timeoutMs)).toEqual([600_000, 120_000]);
  });
});

describe("runEgoBrowser results", () => {
  test("exit 127 and a missing executable both say ego lite is unavailable and point at the normal browser tool", async () => {
    const wrapper = fakeExec({ code: 127, stdout: "", stderr: "ego-browser: ego lite가 설치돼 있지 않다", killed: false });
    await expect(runEgoBrowser({ script: "1" }, { exec: wrapper.exec, sessionId: "s" })).rejects.toThrow(/ego lite가 없다[\s\S]*`browser` 도구[\s\S]*설치돼 있지 않다/);
    const noisy = fakeExec({ code: 127, stdout: "wrapper said this on stdout", stderr: "", killed: false });
    await expect(runEgoBrowser({ script: "1" }, { exec: noisy.exec, sessionId: "s" })).rejects.toThrow("wrapper said this on stdout");
    const missing = fakeExec(Object.assign(new Error("spawn ego-browser ENOENT"), { code: "ENOENT" }));
    await expect(runEgoBrowser({ script: "1" }, { exec: missing.exec, sessionId: "s" })).rejects.toThrow("`browser` 도구");
  });

  test("a nonzero exit surfaces stderr and stdout; other errors pass through", async () => {
    const { exec } = fakeExec({ code: 1, stdout: "partial", stderr: "SyntaxError: boom", killed: false });
    await expect(runEgoBrowser({ script: "1" }, { exec, sessionId: "s" })).rejects.toThrow(/exit 1[\s\S]*partial[\s\S]*SyntaxError: boom/);
    const failing = fakeExec(new Error("EPERM"));
    await expect(runEgoBrowser({ script: "1" }, { exec: failing.exec, sessionId: "s" })).rejects.toThrow("EPERM");
  });

  test("a browser permission prompt failure tells the agent to hand off instead of retrying; other failures carry no such hint", async () => {
    const prompt = fakeExec({ code: 1, stdout: "", stderr: "Error: A browser permission prompt for notifications has appeared.", killed: false });
    const error = await runEgoBrowser({ script: "1" }, { exec: prompt.exec, sessionId: "s" }).catch((e: Error) => e);
    expect(String(error)).toContain("permission prompt for notifications");
    expect(String(error)).toContain("task.handOff()");
    expect(String(error)).toContain("다시 보내거나 우회하지 않는다");
    const plain = fakeExec({ code: 1, stdout: "", stderr: "SyntaxError: boom", killed: false });
    const other = await runEgoBrowser({ script: "1" }, { exec: plain.exec, sessionId: "s" }).catch((e: Error) => e);
    expect(String(other)).not.toContain("handOff");
    // 표시용으로 앞뒤만 남기는 긴 출력에서도 가운데 묻힌 권한 팝업 문구로 안내를 붙인다(cross_review R1-OAI-1).
    const buried = fakeExec({ code: 1, stdout: "", stderr: `${"a".repeat(60_000)}\nError: A browser permission prompt for camera has appeared.\n${"b".repeat(60_000)}`, killed: false });
    const long = await runEgoBrowser({ script: "1" }, { exec: buried.exec, sessionId: "s" }).catch((e: Error) => e);
    expect(String(long)).not.toContain("permission prompt for camera");
    expect(String(long)).toContain("task.handOff()");
  });

  test("Node-side page globals and missing page methods get the correct call next to the error; other failures get none", async () => {
    const run = async (stderr: string, host: "official" | "linux" = "official") => String(await runEgoBrowser({ script: "1" }, { exec: fakeExec({ code: 1, stdout: "", stderr, killed: false }).exec, sessionId: "s", host }).catch((e: Error) => e));
    const global = await run("ReferenceError: location is not defined\n    at script.mjs:3:1");
    expect(global).toContain("`location`는 `page.evaluate(...)` 안에서만");
    const method = await run("TypeError: page.locator is not a function");
    expect(method).toContain("`page`에는 `locator`가 없다");
    expect(method).toContain("`page.click(선택자)`");
    expect(method).not.toContain("page.locator(");
    expect(await run("TypeError: page.fill is not a function", "linux")).toContain("page.locator(");
    expect(await run("TypeError: page.$eval is not a function")).toContain("`page`에는 `$eval`가 없다");
    const other = await run("ReferenceError: foo is not defined\nTypeError: locator.fill is not a function");
    expect(other).not.toContain("page.evaluate(...)");
    expect(other).not.toContain("`page`에는");
  });

  test("explains Linux async-body imports and by-value evaluation errors without swallowing either", async () => {
    for (const [stderr, hint] of [
      ["SyntaxError: Cannot use import statement outside a module", 'await import("node:fs")'],
      ["Error: Object reference chain is too long", "plain"],
    ]) {
      const { exec, calls } = fakeExec({ code: 1, stdout: "", stderr, killed: false });
      const result = await runEgoBrowser({ script: "1" }, { exec, sessionId: "s", host: "linux" }).then((run) => run.text, (error: Error) => error.message);
      expect(result).toContain(stderr);
      expect(result).toContain(hint);
      expect(calls).toHaveLength(1);
    }
  });

  test("a killed run reports the timeout and that the space may remain", async () => {
    const { exec } = fakeExec({ code: -1, stdout: "", stderr: "", killed: true });
    await expect(runEgoBrowser({ script: "1", timeoutMs: 5000 }, { exec, sessionId: "s" })).rejects.toThrow(/5초[\s\S]*남아 있을 수 있다/);
  });

  test("success returns the space label, stdout, and marks a finished space; long output keeps head and tail", async () => {
    const long = `HEAD${"x".repeat(60_000)}TAIL`;
    const { exec } = fakeExec(ok(long, "warn"));
    const run = await runEgoBrowser({ script: "1", profile: "verify", finish: true }, { exec, sessionId: "s" });
    expect(run.finished).toBe(true);
    expect(run.text).toContain(VERIFY_PROFILE_NAME);
    expect(run.text).toContain("정리됨");
    expect(run.text).toContain("HEAD");
    expect(run.text).toContain("TAIL");
    expect(run.text).toContain("생략");
    expect(run.text).toContain("\nwarn");
    expect(run.text).not.toContain("[stderr]");
    expect(run.text.length).toBeLessThan(30_000);
  });
});

// 세션 도구 수준: 실제 팩토리에 가짜 ego 실행기를 주입해 execute와 shutdown 정리를 끝까지 돌린다.
describe("session tool lifecycle", () => {
  const chain: any = new Proxy(() => chain, { get: () => chain, apply: () => chain });
  const pi = { zod: { object: () => chain, string: () => chain, enum: () => chain, boolean: () => chain, number: () => chain, array: () => chain } } as any;
  const ctx = (id: string) => ({ sessionManager: { getSessionId: () => id } }) as any;
  const shutdown = { reason: "shutdown", previousSessionFile: undefined } as const;

  function setup(results: (ExecResult | Error)[] = []) {
    const calls: string[] = [];
    const exec: Exec = async (_args, input) => {
      calls.push(input);
      const next = results.shift() ?? ok("");
      if (next instanceof Error) throw next;
      return next;
    };
    return { tool: createFactory(exec)(pi) as any, calls };
  }
  const cleanups = (calls: string[]) => calls.filter((input) => input.includes("listTaskSpaces"));

  function scriptTool(page = {}, finish = async () => {}) {
    const exec: Exec = async (_args, source) => {
      const taskSpace = async () => ({ page: () => page, finish });
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      try {
        await new AsyncFunction("taskSpace", source)(taskSpace);
        return ok("");
      } catch (error) {
        return { code: 1, stdout: "", stderr: (error as Error).stack!, killed: false };
      }
    };
    return createFactory(exec)(pi);
  }

  test.each([
    ["throw new Error('probe $&');", "Error: probe $&\n", true],
    ["throw new Error();", "Error\n", false],
    ["throw 'probe';", "probe", false],
    ["throw undefined;", "undefined", false],
  ] as const)("classifies %s and reports only observed cleanup", async (script, diagnostic, finish) => {
    let cleaned = 0;
    const tool = scriptTool({}, async () => { cleaned++; });
    const result = await tool.execute("1", { script, finish }, undefined, ctx(UUID_A));
    expect(result.isError).toBe(false);
    expect(result.details).toMatchObject({ scriptError: true, finished: finish, profile: "user" });
    expect(cleaned).toBe(finish ? 1 : 0);
    const output = result.content[0];
    if (output.type !== "text") throw new Error("expected text result");
    expect(output.text.split("\n")[0]).toBe("[script error] The script threw; the tool itself worked.");
    expect(output.text).toContain(diagnostic);
    expect(output.text).not.toContain("cuelo-ego-body-failure");
  });

  test("a transport failure in cleanup is not masked by the script error", async () => {
    const tool = scriptTool({}, async () => { throw new Error("Chromium CDP connection closed"); });
    await expect(tool.execute("1", { script: "throw new Error('probe')", finish: true }, undefined, ctx(UUID_A)))
      .rejects.toThrow("Chromium CDP connection closed");
  });

  test.each([
    "Error: JavaScript evaluation failed at line 0, column 4: TypeError: Cannot read properties of null",
    "ElementResolutionError: Element not found: #missing",
    "ElementResolutionError: click(#hidden): element is not visible",
    "ElementResolutionError: click(#disabled): element is disabled",
    "ElementResolutionError: click(#save): covered by <div#overlay>",
    "ElementResolutionError: Locator #ambiguous matched 2 elements",
    "ElementResolutionError: Invalid selector: tr >> nth=0",
    "Error: Object reference chain is too long",
  ])("classifies the SDK's script diagnostic: %s", async (stderr) => {
    const tool = scriptTool({ evaluate: async () => { throw Object.assign(new Error(), { stack: stderr }); } });
    const result = await tool.execute("1", { script: "await page.evaluate('0')" }, undefined, ctx(UUID_A));
    expect(result).toMatchObject({ isError: false, details: { scriptError: true } });
    const output = result.content[0];
    if (output.type !== "text") throw new Error("expected text result");
    expect(output.text).toContain(stderr);
  });

  test("classifies submitted syntax errors, not an unknown SDK SyntaxError", async () => {
    const syntax = "SyntaxError: Cannot use import statement outside a module";
    const script = `${syntax}\n    at new AsyncFunction (<anonymous>)\n    at execute (file:///ego-browser/dist/out/index.js:8860:16)`;
    const { tool } = setup([
      { code: 1, stdout: "", stderr: script, killed: false },
      { code: 1, stdout: "", stderr: "SyntaxError: Unexpected token in host module\n    at compileSourceTextModule (node:internal/modules/esm/utils:346:16)", killed: false },
    ]);
    const result = await tool.execute("1", { script: "import fs from 'node:fs'" }, undefined, ctx(UUID_A));
    expect(result).toMatchObject({ isError: false, details: { scriptError: true } });
    expect(result.content[0].text).toContain(script);
    await expect(tool.execute("2", { script: "1" }, undefined, ctx(UUID_A))).rejects.toThrow("in host module");
  });

  test("reads the official CLI's failure record in front of its own exit notice", async () => {
    const diagnostic = "TypeError: page.locator is not a function\n    at __egoUserScript (file:///work/[eval2]:14:12)";
    const record = `cuelo-ego-body-failure: ${JSON.stringify({ diagnostic, value: false, finished: true })}`;
    const { tool } = setup([{ code: 1, stdout: "before", stderr: `${record}\nego's nodejs process exited with code 1.\n`, killed: false }]);
    const result = await tool.execute("1", { script: "page.locator('a')", finish: true }, undefined, ctx(UUID_A));
    expect(result).toMatchObject({ isError: false, details: { scriptError: true, finished: true } });
    expect(result.content[0].text).toContain(diagnostic);
    expect(result.content[0].text).not.toContain("cuelo-ego-body-failure");
  });

  test("a script the official CLI cannot parse is reported with its real error and as not run", async () => {
    const stderr = "SyntaxError: await is only valid in async functions and the top level bodies of modules at node:internal/vm:203\n";
    const run = async (script: string, host: "official" | "linux" = "official") =>
      runEgoBrowser({ script }, { exec: fakeExec({ code: 1, stdout: "", stderr, killed: false }).exec, sessionId: "s", host });
    const typo = await run("await page.goto('http://127.0.0.1/');\nconst profiles list = 1;");
    expect(typo.outcome).toEqual({ scriptError: true, ran: false });
    expect(typo.text).toContain("nothing ran");
    expect(typo.text).toContain('Expected ";" but found "list" (line 2: const profiles list = 1;)');
    expect(typo.text).not.toContain("await is only valid");
    expect((await run("1;\nimport fs from 'node:fs';")).text).toContain("only at the top of the script");
    expect((await run("import fs from 'node:fs';\nimport os from 'node:os'; const my os = 1;")).text).toContain("(line 2: const my os = 1;)");
    // Nothing wrong with the text itself: the CLI's own words stay.
    expect((await run("1;")).text).toContain("await is only valid");
    await expect(run("const profiles list = 1;", "linux")).rejects.toThrow("await is only valid");
  });

  test.each([
    [0, "The user has taken control of this task space, so browser commands are paused."],
    [1, "The user has taken control of this task space, so browser commands are paused."],
    [0, "Control of this task space is with the user, either through task.handOff() or a takeover in the browser, so browser commands are paused."],
    [1, "Control of this task space is with the user, either through task.handOff() or a takeover in the browser, so browser commands are paused."],
  ])("preserves the SDK user-control hard stop at exit %d: %s", async (code, words) => {
    const reason = `${words}\nThis is a hard stop, not an obstacle to route around — do not retry and do not take control back on your own.`;
    const { tool } = setup([{ code, stdout: code === 0 ? reason : "", stderr: code === 1 ? `Error: ${reason}` : "", killed: false }]);
    const result = await tool.execute("1", { script: "1" }, undefined, ctx(UUID_A));
    expect(result).toMatchObject({ isError: false, details: { refused: { by: "ego-user-control" } } });
    expect(result.content[0].text.split("\n")[0]).toBe("[refused by ego-user-control] Not executed.");
    expect(result.content[0].text).toContain(reason);
  });

  test.each([
    ["CDP timeout", { code: 1, stdout: "ElementResolutionError: earlier log", stderr: "Error: CDP request timed out: Page.captureScreenshot", killed: false }, "CDP request timed out"],
    ["abort after a misleading stderr log", { code: 1, stdout: "", stderr: "ElementResolutionError: earlier log\nDOMException [TimeoutError]: The operation was aborted due to timeout\n    at Timeout._onTimeout (file:///ego-browser/dist/out/index.js:1:1)", killed: false }, "TimeoutError"],
    ["empty host error after a misleading stderr log", { code: 1, stdout: "", stderr: "ElementResolutionError: earlier log\nError\n    at connect (file:///ego-browser/dist/out/index.js:1:1)", killed: false }, "at connect"],
    ["disconnect", { code: 1, stdout: "", stderr: "Error: Chromium CDP connection closed", killed: false }, "CDP connection closed"],
    ["missing TaskSpace", { code: 1, stdout: "", stderr: "Error: task space not found: 8", killed: false }, "task space not found"],
    ["deadline", { code: -1, stdout: "", stderr: "ElementResolutionError: earlier log", killed: true }, "중단"],
    ["SDK bug", { code: 1, stdout: "", stderr: "TypeError: internal state is undefined\n    at checkInternal (file:///ego-browser/dist/out/index.js:10:5)\n    at async __egoUserScript (eval at execute (file:///ego-browser/dist/out/index.js:8860:16), <anonymous>:28:8)", killed: false }, "internal state is undefined"],
  ] as const)("keeps a %s as a thrown tool error", async (_label, failure, message) => {
    const { tool } = setup([failure]);
    await expect(tool.execute("1", { script: "1" }, undefined, ctx(UUID_A))).rejects.toThrow(message);
  });

  test("an SDK error raised inside the body still rejects", async () => {
    const error = Object.assign(new Error("CDP request timed out: Page.captureScreenshot"), {
      stack: "Error: CDP request timed out: Page.captureScreenshot\n    at Timeout._onTimeout (file:///ego-browser/dist/out/index.js:1:1)",
    });
    const tool = scriptTool({ screenshot: async () => { throw error; } });
    await expect(tool.execute("1", { script: "await page.screenshot()" }, undefined, ctx(UUID_A))).rejects.toThrow(error.message);
  });

  test("a space left open is cleaned at shutdown, once per profile, by name", async () => {
    const { tool, calls } = setup();
    await tool.execute("1", { script: "1" }, undefined, ctx(UUID_A));
    await tool.execute("2", { script: "2", profile: "verify" }, undefined, ctx(UUID_A));
    await tool.onSession(shutdown, ctx(UUID_A));
    const cleaned = cleanups(calls);
    expect(cleaned).toHaveLength(2);
    expect(cleaned.some((input) => input.includes(`"cuelo-${UUID_A}-user"`))).toBe(true);
    expect(cleaned.some((input) => input.includes(`"cuelo-${UUID_A}-verify"`))).toBe(true);
    await tool.onSession(shutdown, ctx(UUID_A));
    expect(cleanups(calls)).toHaveLength(2);
  });

  test("finish:true leaves nothing to clean, and other lifecycle events never clean", async () => {
    const { tool, calls } = setup();
    await tool.execute("1", { script: "1", finish: true }, undefined, ctx(UUID_A));
    await tool.onSession({ reason: "switch", previousSessionFile: "x" }, ctx(UUID_A));
    await tool.onSession(shutdown, ctx(UUID_A));
    expect(cleanups(calls)).toHaveLength(0);
  });

  test("a first call that fails or times out after creating the space is still cleaned", async () => {
    const { tool, calls } = setup([{ code: 1, stdout: "", stderr: "boom", killed: false }, { code: -1, stdout: "", stderr: "", killed: true }]);
    await expect(tool.execute("1", { script: "1" }, undefined, ctx(UUID_A))).rejects.toThrow("exit 1");
    await expect(tool.execute("2", { script: "2", profile: "verify", finish: true }, undefined, ctx(UUID_A))).rejects.toThrow("중단");
    await tool.onSession(shutdown, ctx(UUID_A));
    expect(cleanups(calls)).toHaveLength(2);
  });

  test("with space claims, a script records what it makes and shutdown is left to ego-space-cleanup", async () => {
    const calls: string[] = [];
    const tool: ReturnType<typeof setup>["tool"] = createFactory(async (_args, input) => { calls.push(input); return ok(""); }, "official", true)(pi);
    await tool.execute("1", { script: "1" }, undefined, ctx(UUID_A));
    // 첫 줄에 붙어 있어야 스크립트의 오류 줄 번호가 그대로다.
    const [first] = calls[0].split("\n");
    expect(first).toContain(`/${UUID_A}.jsonl"`);
    expect(first).toContain("const task = await taskSpace(");
    await tool.onSession(shutdown, ctx(UUID_A));
    expect(calls).toHaveLength(1);
  });

  test.skipIf(process.platform !== "linux")("an attach-only call never runs the official CLI while its browser is off", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ego-off-"));
    const saved = process.env.EGO_LITE_OFFICIAL_CLI;
    try {
      process.env.EGO_LITE_OFFICIAL_CLI = join(dir, "ego-browser");
      writeFileSync(process.env.EGO_LITE_OFFICIAL_CLI, `#!/bin/sh\ntouch ${dir}/launched\n`, { mode: 0o755 });
      const result = await defaultExec(["nodejs"], "1", { timeoutMs: 5_000, allowLaunch: false });
      expect([result.code, existsSync(join(dir, "launched"))]).toEqual([127, false]);
    } finally {
      if (saved === undefined) delete process.env.EGO_LITE_OFFICIAL_CLI;
      else process.env.EGO_LITE_OFFICIAL_CLI = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a failing cleanup does not break shutdown", async () => {
    const { tool } = setup([ok(""), Object.assign(new Error("gone"), { code: "ENOENT" })]);
    await tool.execute("1", { script: "1" }, undefined, ctx(UUID_A));
    await expect(tool.onSession(shutdown, ctx(UUID_A))).resolves.toBeUndefined();
  });

  test("the cleanup script closes only agent-created, still agent-held spaces and never creates one", async () => {
    // ownership 값은 ego 0.6.0.16 실측: 기본 "agent", task.handOff() 뒤 "agentDelegatedToUser".
    const run = async (spaces: object[]) => {
      const log: string[] = [];
      const created: string[] = [];
      const taskSpace = async (id: unknown) => { created.push(String(id)); return { finish: async () => { log.push(`finish:${id}`); } }; };
      const listTaskSpaces = async () => spaces;
      const output: string[] = [];
      const fakeConsole = { log: (...parts: unknown[]) => { output.push(parts.join(" ")); } };
      await new Function("taskSpace", "listTaskSpaces", "console", `return (async () => { ${buildCleanup("target")} })()`)(taskSpace, listTaskSpaces, fakeConsole);
      return { log, created, output: output.join("|") };
    };
    const base = { name: "target", id: 7, createdBy: "agent", ownership: "agent" };
    expect((await run([base, { ...base, name: "other", id: 8 }])).log).toEqual(["finish:7"]);
    for (const skipped of [{ ownership: "agentDelegatedToUser" }, { createdBy: "user", ownership: "user" }, { ownership: "user" }]) {
      const result = await run([{ ...base, ...skipped }]);
      expect(result.log).toEqual([]);
      expect(result.created).toEqual([]);
      expect(result.output).toContain("skipped");
    }
    const missing = await run([{ ...base, name: "unrelated" }]);
    expect(missing.created).toEqual([]);
    expect(missing.output).toContain("not found");
  });
});

describe("host selection", () => {
  test("only an executable official ego lite CLI wins over the self-built Linux app, as in the PATH wrapper", () => {
    const saved = process.env.EGO_LITE_OFFICIAL_CLI;
    const dir = mkdtempSync(join(tmpdir(), "ego-official-"));
    try {
      const cli = join(dir, "ego-browser");
      process.env.EGO_LITE_OFFICIAL_CLI = cli;
      expect(usesLinuxApp()).toBe(isNativeLinux());
      writeFileSync(cli, "");
      expect(usesLinuxApp()).toBe(isNativeLinux());
      chmodSync(cli, 0o755);
      expect(usesLinuxApp()).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.EGO_LITE_OFFICIAL_CLI;
      else process.env.EGO_LITE_OFFICIAL_CLI = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("native Linux host", () => {
  function linuxSdk(spaces: { id: number; name: string; createdBy: string; ownership: string }[] = []) {
    const log: string[] = [];
    let listCalls = 0;
    const initial = { id: 3, name: "", createdBy: "agent", ownership: "agent" };
    const page = { kind: "global page" };
    const taskSpaces = {
      useOrCreate: async (name: string) => { log.push(`use:${name}`); initial.name = name; return initial; },
      handOff: async (id: unknown) => { log.push(`handOff:${id}`); initial.ownership = "user"; return { done: true }; },
      takeOver: async (id: unknown) => { log.push(`takeOver:${id}`); initial.ownership = "agent"; return { done: true }; },
      list: async () => { listCalls++; return initial.name ? [initial, ...spaces] : spaces; },
    };
    const taskSpace = async (id: number) => ({
      pages: async () => [{ label: "p1" }, { label: "p2" }],
      finish: async ({ keep }: { keep: string[] }) => { log.push(`finish:${id}:${JSON.stringify(keep)}`); return { finished: true, kept: keep }; },
    });
    const run = (source: string) =>
      new Function("taskSpaces", "taskSpace", "ego", "page", "console", `return (async () => { ${source} })()`)(
        taskSpaces, taskSpace, { taskPages() {} }, page, { log: (...parts: unknown[]) => log.push(parts.join(" ")) },
      )
        .then(() => "ok", (error: Error) => error.message);
    return { log, page, run, get listCalls() { return listCalls; } };
  }

  test("the prelude resumes the session's space by name and gives the Windows-shaped task; finish closes it even on error", async () => {
    const sdk = linuxSdk();
    const body = "if (task.page() !== page) throw new Error('page mismatch'); await task.handOff(); await task.takeOver(); throw new Error('script failed');";
    expect(await sdk.run(buildScript("cuelo-s-user", "user", body, true, "linux"))).toBe("script failed");
    expect(sdk.log).toEqual(["use:cuelo-s-user", "handOff:3", "takeOver:3", "finish:3:[]"]);
    const kept = linuxSdk();
    expect(await kept.run(buildScript("n", "user", "await task.finish({ keep: ['p1'] });", false, "linux"))).toBe("ok");
    expect(kept.log).toEqual(["use:n", 'finish:3:["p1"]']);
    const legacy = linuxSdk();
    expect(await legacy.run(buildScript("n", "user", "await task.finish({ keep: true });", false, "linux"))).toBe("ok");
    expect(legacy.log).toEqual(["use:n", 'finish:3:["p1","p2"]']);
    const empty = linuxSdk();
    expect(await empty.run(buildScript("n", "user", "await task.finish({});", false, "linux"))).toBe("ok");
    expect(empty.log).toEqual(["use:n", "finish:3:[]"]);
    const handedOff = linuxSdk();
    expect(await handedOff.run(buildScript("n", "user", "await task.handOff();", true, "linux"))).toContain("It was left open; do not replay the script.");
    expect(handedOff.log).toEqual(["use:n", "handOff:3"]);
  });

  test("a script that opens its own space by name, as the ego guide shows, runs in the session's space instead of failing or leaving a second space", async () => {
    // 11-14~11-19 Linux 9세션의 첫 호출 모양 그대로다. 예전에는 머리말의 task와 겹쳐 SyntaxError로 끝났다.
    const sdk = linuxSdk();
    const body = "const task = await taskSpace('voice engine verification');\nconst page = task.page('p1');\nconsole.log(task.id, page.kind);";
    expect(await sdk.run(buildScript("cuelo-s-user", "user", body, true, "linux"))).toBe("ok");
    expect(sdk.log).toEqual(["use:cuelo-s-user", "3 global page", "finish:3:[]"]);
    const open = linuxSdk();
    expect(await open.run(buildScript("n", "user", "let task = await taskSpace('x'); void task;", false, "linux"))).toBe("ok");
    expect(open.log).toEqual(["use:n"]);
  });

  test("a script that finishes its own space under finish:true closes it once instead of failing on the second close", async () => {
    // 11-19~11-23 집과 사무실의 `task space not found`: 본문 task.finish 뒤 finish:true의 finally가 같은 공간을 다시 닫았다.
    const sdk = linuxSdk();
    expect(await sdk.run(buildScript("n", "user", "const result = await task.finish({ keep: [] }); if (!result.done || !result.finished) throw new Error('not finished');", true, "linux"))).toBe("ok");
    expect(sdk.log).toEqual(["use:n", "finish:3:[]"]);
    // 닫는 중에 두 번째로 부른 쪽도 같은 약속을 받아야 한다(async 감싸기면 서로 다른 약속이 된다).
    const concurrent = linuxSdk();
    expect(await concurrent.run(buildScript("n", "user", "const first = task.finish(); if (task.finish() !== first) throw new Error('different promises'); await first;", true, "linux"))).toBe("ok");
    expect(concurrent.log).toEqual(["use:n", "finish:3:[]"]);
  });

  test("the Linux global page gets the Windows page.click, page.fill and page.waitForTimeout shapes, without touching a script's own page", async () => {
    // ego index.js와 같은 실행 모양: helper는 globalThis에만 있고 본문은 "use strict" async 함수다.
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
    const calls: unknown[][] = [];
    const locator = (selector: string) => ({
      click: async (options?: unknown) => { calls.push(["click", selector, options]); },
      fill: async (value: string, options?: unknown) => { calls.push(["fill", selector, value, options]); },
      press: async (key: string, options?: unknown) => { calls.push(["press", selector, key, options]); },
      setInputFiles: async (paths: string[], options?: unknown) => { calls.push(["upload", selector, paths, options]); },
    });
    const taskSpaces = { useOrCreate: async (name: string) => ({ id: 1, name }), complete: async () => ({}) };
    const run = async (page: object, body: string) => {
      const saved = { page: (globalThis as Record<string, unknown>).page, taskSpaces: (globalThis as Record<string, unknown>).taskSpaces };
      Object.assign(globalThis, { page, taskSpaces });
      try {
        await new AsyncFunction(`"use strict";\n${buildScript("n", "user", body, false, "linux")}`)();
        return "ok";
      } catch (error) {
        return (error as Error).message;
      } finally {
        Object.assign(globalThis, saved);
      }
    };
    expect(await run({ locator }, "await page.click('#go'); await page.click('@3', { force: true }); await page.fill('#q', 'hi');")).toBe("ok");
    expect(calls.splice(0)).toEqual([["click", "#go", undefined], ["click", "@3", { force: true }], ["fill", "#q", "hi", undefined]]);
    expect(await run({ locator }, "await page.press('#q', 'Enter'); await page.setInputFiles('input[type=file]', ['/tmp/input']);")).toBe("ok");
    expect(calls.splice(0)).toEqual([["press", "#q", "Enter", undefined], ["upload", "input[type=file]", ["/tmp/input"], undefined]]);
    const own = async () => { calls.push(["own click"]); };
    calls.length = 0;
    expect(await run({ locator, click: own }, "await page.click('#go');")).toBe("ok");
    expect(calls).toEqual([["own click"]]);
    calls.length = 0;
    expect(await run({ locator }, "const page = { click: async () => 'mine' }; if (await page.click() !== 'mine') throw new Error('shadowed');")).toBe("ok");
    expect(await run(Object.freeze({ locator }), "if (page.click !== undefined) throw new Error('changed a frozen page');")).toBe("ok");
    // 11-23까지 사무실 3세션: Windows처럼 page.waitForTimeout(ms)를 불렀다가 「is not a function」으로 그 호출을 잃었다.
    const started = Date.now();
    expect(await run({ locator }, "const waited = await page.waitForTimeout(20); if (waited !== undefined) throw new Error('returned a value');")).toBe("ok");
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
    expect(await run({}, "await page.waitForTimeout(0);")).toBe("ok");
    expect(await run({ locator, waitForTimeout: async () => 71 }, "if (await page.waitForTimeout(0) !== 71) throw new Error('replaced');")).toBe("ok");
  });

  test("uses the real managed page bindings for new and named pages without changing the current-tab page", async () => {
    const p2 = { label: "p2", title: async () => "second" };
    const native = {
      page: (label: string) => {
        if (label === "p2") return p2;
        throw new Error(`unknown label: ${label}`);
      },
      newPage: async () => p2,
      pages: async () => [{ label: "p2", targetId: "mine" }],
      tabs: async () => [{ label: "p2", targetId: "mine", ownership: "agent" }],
    };
    const page = { title: async () => "current" };
    const taskSpaces = { useOrCreate: async (name: string) => ({ id: 3, name, createdBy: "agent", ownership: "agent" }) };
    const seen: number[] = [];
    const taskSpace = async (id: number) => { seen.push(id); return native; };
    const script = buildScript("n", "user", `
      const example = await taskSpace("guide's example");
      const fresh = await example.newPage();
      await fresh.waitForTimeout(0);
      return [example.spaceId, example.page("p1") === page, await fresh.title(),
        await example.page("p2").title(), (await example.pages())[0].label, (await example.tabs())[0].ownership];
    `, false, "linux");
    const run = new Function("page", "taskSpaces", "taskSpace", "ego", `return (async () => { ${script} })()`);
    expect(await run(page, taskSpaces, taskSpace, { taskPages() {} })).toEqual([3, true, "second", "second", "p2", "agent"]);
    expect(seen).toEqual([3]);
  });

  test("a current-tab script can run without looking up a managed TaskSpace", async () => {
    const source = buildScript("n", "user", "return page.kind;", false, "linux");
    const run = new Function("taskSpaces", "taskSpace", "ego", "page", `return (async () => { ${source} })()`);
    const taskSpaces = { useOrCreate: async () => ({ id: 3, ownership: "agent" }) };
    const taskSpace = async () => { throw new Error("native down"); };
    await expect(run(taskSpaces, taskSpace, { taskPages() {} }, { kind: "global page" })).resolves.toBe("global page");
  });

  test("native finish succeeds after Electron deletes the last-tab Space only if scoped inventory confirms its absence", async () => {
    const state = { id: 3, name: "n", createdBy: "agent", ownership: "agent" };
    const finishError = new Error("taskPages.finish: task space not found: 3");
    const source = buildScript("n", "user", "return 42;", true, "linux");
    const run = new Function("taskSpaces", "taskSpace", "ego", `return (async () => { ${source} })()`);
    const taskSpaces = { useOrCreate: async () => state, list: async () => [state] };
    let finishes = 0;
    const native = {
      finish: async () => { finishes++; throw finishError; },
      tabs: async () => { throw Object.assign(new Error("taskPages.list: task space not found: 3"), { error_code: "EGO_TASK_SPACE_NOT_FOUND" }); },
    };
    await expect(run(taskSpaces, async () => native, { taskPages() {} })).resolves.toBe(42);
    await expect(run(taskSpaces, async () => ({ ...native, tabs: async () => [] }), { taskPages() {} })).rejects.toBe(finishError);
    expect(finishes).toBe(2);
  });

  test("after an explicit SDK close finish:true accepts only verified absence of the bound space", async () => {
    const initial = { id: 3, name: "n", createdBy: "agent", ownership: "agent" };
    const original = async () => initial;
    const observed: number[] = [];
    async function run(body: string, state: { id: number; name: string; createdBy: string; ownership: string }[]) {
      const taskSpaces = {
        useOrCreate: original,
        list: async () => state,
        complete: async (id: number) => {
          const index = state.findIndex((space) => space.id === id);
          if (index < 0) throw new Error(`task space not found: ${id}`);
          observed.push(id);
          state.splice(index, 1);
        },
      };
      const taskSpace = async (id: number) => ({
        finish: async () => { await taskSpaces.complete(id); return { finished: true, kept: [] }; },
      });
      const script = buildScript("n", "user", body, true, "linux");
      return new Function("taskSpaces", "taskSpace", "ego", `return (async () => { ${script} })()`)(taskSpaces, taskSpace, { taskPages() {} });
    }
    const replacement = { ...initial, id: 4 };
    const closed = [initial, replacement];
    await expect(run("await taskSpaces.complete(task.id, { keep: false }); return 42;", closed)).resolves.toBe(42);
    expect(closed).toEqual([replacement]);
    await expect(run("throw new Error('body failed: task space not found: 99');", [])).rejects.toThrow("body failed: task space not found: 99");
    const handedOff = [{ ...initial, ownership: "user" }];
    await expect(run("return 43;", handedOff)).rejects.toThrow(/user control/i);
    expect(handedOff).toHaveLength(1);
    expect(observed).toEqual([3]);
  });

  test("advertises only user on Linux and keeps verify available on Windows", () => {
    const chain = { optional() { return this; }, describe() { return this; } };
    const profiles: string[][] = [];
    // Exercise the schema the factory publishes without needing a full agent session.
    const pi = {
      zod: {
        object: () => chain, string: () => chain, boolean: () => chain, number: () => chain, array: () => chain,
        enum: (values: string[]) => { if (values.includes("user")) profiles.push(values); return chain; },
      },
    } as unknown as Parameters<CustomToolFactory>[0];
    const exec = fakeExec(ok("")).exec;
    const linux = createFactory(exec, "linux")(pi) as { description: string };
    const windows = createFactory(exec, "official")(pi) as { description: string };
    expect(profiles).toEqual([["user"], ["user", "verify"]]);
    expect(linux.description).toContain("await import");
    expect(windows.description).toContain("profile:verify");
  });

  test("verify is refused before launching anything; an unreachable ego browser points at browser.open", async () => {
    const { exec, calls } = fakeExec(ok(""));
    const refused = await runEgoBrowser({ script: "1", profile: "verify" }, { exec, sessionId: "s", host: "linux" });
    expect(refused.outcome).toEqual({ refused: { by: "ego-profile" } });
    expect(calls).toHaveLength(0);
    const down = fakeExec({ code: 127, stdout: "", stderr: "CDP 127.0.0.1:32899에 연결할 수 없다", killed: false });
    await expect(runEgoBrowser({ script: "1" }, { exec: down.exec, sessionId: "s", host: "linux" })).rejects.toThrow(/`browser.open`[\s\S]*32899에 연결할 수 없다/);
  });

  test("the Linux cleanup closes only agent-created, still agent-held spaces", async () => {
    const base = { name: "target", id: 7, createdBy: "agent", ownership: "agent" };
    const held = linuxSdk([base, { ...base, name: "other", id: 8 }]);
    await held.run(buildCleanup("target", "linux"));
    expect(held.log).toEqual(["finish:7:[]", "closed 7"]);
    expect(held.listCalls).toBe(1);
    const delegated = linuxSdk([{ ...base, ownership: "agentDelegatedToUser" }]);
    await delegated.run(buildCleanup("target", "linux"));
    expect(delegated.log).toEqual(["skipped agentDelegatedToUser"]);
    expect(delegated.listCalls).toBe(1);
    const output: unknown[] = [];
    await new Function("taskSpaces", "console", `return (async () => { ${buildCleanup("target", "linux")} })()`)(
      { list: async () => [base], complete: () => { throw new Error("unsafe close"); } },
      { log: (text: string) => output.push(text) },
    );
    expect(output).toEqual(["skipped: managed TaskSpace API unavailable"]);
  });

  test("the Linux shutdown cleanup uses the Linux SDK and never touches the refused verify profile", async () => {
    const calls: string[] = [];
    const exec: Exec = async (_args, input) => { calls.push(input); return ok(""); };
    const chain: any = new Proxy(() => chain, { get: () => chain, apply: () => chain });
    const tool = createFactory(exec, "linux")({ zod: { object: () => chain, string: () => chain, enum: () => chain, boolean: () => chain, number: () => chain, array: () => chain } } as any) as any;
    const ctx = { sessionManager: { getSessionId: () => UUID_A } } as any;
    await tool.execute("1", { script: "1" }, undefined, ctx);
    const refused = await tool.execute("2", { script: "2", profile: "verify" }, undefined, ctx);
    expect(refused).toMatchObject({ isError: false, details: { refused: { by: "ego-profile" } } });
    expect(refused.content[0].text).toBe(`[refused by ego-profile] Not executed.\n${LINUX_VERIFY_UNSUPPORTED}`);
    await tool.onSession({ reason: "shutdown", previousSessionFile: undefined }, ctx);
    const cleaned = calls.filter((input) => input.startsWith("const found = (await taskSpaces.list())"));
    expect(cleaned).toHaveLength(1);
    expect(cleaned[0]).toContain(`"cuelo-${UUID_A}-user"`);
  });

  test("linuxExec on a PC without the app launcher points the SDK host at the running ego browser and forbids launching another Chromium", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ego-linux-"));
    const saved = { host: process.env.EGO_LITE_HOST, port: process.env.EGO_LITE_CDP_PORT, state: process.env.XDG_STATE_HOME, app: process.env.EGO_LITE_APP_PROFILE_ROOT, root: process.env.EGO_LITE_PROFILE_ROOT, launcher: process.env.EGO_LITE_APP_LAUNCHER, source: process.env.EGO_LITE_SOURCE_DIR, profileDir: process.env.EGO_LITE_PROFILE_DIR, statePath: process.env.EGO_LITE_STATE_PATH };
    let server: ReturnType<typeof Bun.serve> | undefined;
    try {
      delete process.env.EGO_LITE_PROFILE_ROOT;
      process.env.EGO_LITE_APP_LAUNCHER = join(dir, "no-launcher");
      server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/browser/abc-123" }) });
      delete process.env.EGO_LITE_SOURCE_DIR;
      delete process.env.EGO_LITE_PROFILE_DIR;
      delete process.env.EGO_LITE_STATE_PATH;
      const host = join(dir, "host.mjs");
      writeFileSync(host, `import { readFileSync } from "node:fs";
let input = ""; for await (const chunk of process.stdin) input += chunk;
const dir = process.env.EGO_LITE_PROFILE_DIR;
console.log(JSON.stringify({ input, port: dir ? readFileSync(dir + "/DevToolsActivePort", "utf8") : null, exe: process.env.EGO_BROWSER_EXECUTABLE, state: process.env.EGO_LITE_STATE_PATH, root: process.env.EGO_LITE_PROFILE_ROOT }));`);
      process.env.EGO_LITE_HOST = host;
      process.env.EGO_LITE_CDP_PORT = String(server!.port);
      process.env.XDG_STATE_HOME = dir;
      const appRoot = join(dir, "app");
      process.env.EGO_LITE_APP_PROFILE_ROOT = appRoot;
      const result = await linuxExec(["nodejs"], "console.log(1)", { timeoutMs: 20_000 });
      expect(result.code).toBe(0);
      const seen = JSON.parse(result.stdout);
      expect(seen).toEqual({ input: "console.log(1)", port: `${server!.port}\n/devtools/browser/abc-123\n`, exe: "/bin/false", state: join(dir, "cuelo-ego-browser", "state.json") });

      // A running Electron app (bridge file + live DevTools endpoint) takes precedence: the host uses the app's own profile and Spaces.
      const appProfile = join(appRoot, "chromium-profile");
      mkdirSync(appProfile, { recursive: true });
      writeFileSync(join(appProfile, "ego-lite-bridge.json"), JSON.stringify({ pid: process.pid }));
      writeFileSync(join(appProfile, "DevToolsActivePort"), `${server!.port}\n/devtools/browser/abc-123\n`);
      // Inherited per-path overrides must not steer the host away from the app's own profile and Space state.
      process.env.EGO_LITE_PROFILE_DIR = appProfile;
      process.env.EGO_LITE_STATE_PATH = "sentinel";
      const app = JSON.parse((await linuxExec(["nodejs"], "2", { timeoutMs: 20_000 })).stdout);
      delete process.env.EGO_LITE_PROFILE_DIR;
      delete process.env.EGO_LITE_STATE_PATH;
      expect(app).toEqual({ input: "2", port: null, exe: "/bin/false", root: appRoot });
      // A reused live port with a different browser identity must not suppress Chromium fallback.
      writeFileSync(join(appProfile, "DevToolsActivePort"), `${server!.port}\n/devtools/browser/closed-app\n`);
      const reused = JSON.parse((await linuxExec(["nodejs"], "reused", { timeoutMs: 20_000 })).stdout);
      expect(reused.root).toBeUndefined();
      expect(reused.port).toBe(`${server!.port}\n/devtools/browser/abc-123\n`);
      // A CRLF file naming the same browser still selects the live app.
      writeFileSync(join(appProfile, "DevToolsActivePort"), `${server!.port}\r\n/devtools/browser/abc-123\r\n`);
      expect(JSON.parse((await linuxExec(["nodejs"], "crlf", { timeoutMs: 20_000 })).stdout).root).toBe(appRoot);
      // Without a browser path the app cannot be identified, so the Chromium path is used.
      for (const content of [`${server!.port}\n`, `${server!.port}\n  \n`]) {
        writeFileSync(join(appProfile, "DevToolsActivePort"), content);
        expect(JSON.parse((await linuxExec(["nodejs"], "no-path", { timeoutMs: 20_000 })).stdout).root).toBeUndefined();
      }
      // Chromium writes "%d\n%s" with no trailing newline; that live app is still selected.
      writeFileSync(join(appProfile, "DevToolsActivePort"), `${server!.port}\n/devtools/browser/abc-123`);
      expect(JSON.parse((await linuxExec(["nodejs"], "unterminated", { timeoutMs: 20_000 })).stdout).root).toBe(appRoot);
      // A non-numeric port line is never trusted.
      writeFileSync(join(appProfile, "DevToolsActivePort"), `${server!.port}x\n/devtools/browser/abc-123\n`);
      expect(JSON.parse((await linuxExec(["nodejs"], "bad-port", { timeoutMs: 20_000 })).stdout).root).toBeUndefined();
      // A stale bridge file from an app that is gone falls back to the Chromium path.
      writeFileSync(join(appProfile, "DevToolsActivePort"), "1\n/devtools/browser/gone\n");
      expect(JSON.parse((await linuxExec(["nodejs"], "3", { timeoutMs: 20_000 })).stdout).root).toBeUndefined();

      process.env.EGO_LITE_CDP_PORT = "1";
      const down = await linuxExec(["nodejs"], "1", { timeoutMs: 20_000 });
      expect(down.code).toBe(127);
      expect(down.stderr).toContain("127.0.0.1:1");
      process.env.EGO_LITE_HOST = join(dir, "missing.mjs");
      expect((await linuxExec(["nodejs"], "1", { timeoutMs: 20_000 })).code).toBe(127);
    } finally {
      server?.stop(true);
      for (const [key, value] of [["EGO_LITE_HOST", saved.host], ["EGO_LITE_CDP_PORT", saved.port], ["XDG_STATE_HOME", saved.state], ["EGO_LITE_APP_PROFILE_ROOT", saved.app], ["EGO_LITE_PROFILE_ROOT", saved.root], ["EGO_LITE_APP_LAUNCHER", saved.launcher], ["EGO_LITE_SOURCE_DIR", saved.source], ["EGO_LITE_PROFILE_DIR", saved.profileDir], ["EGO_LITE_STATE_PATH", saved.statePath]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("linuxExec without an app and with a missing host fails after one CDP probe and before touching the CDP state file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ego-order-"));
    const keys = ["EGO_LITE_HOST", "EGO_LITE_SOURCE_DIR", "EGO_LITE_CDP_PORT", "XDG_STATE_HOME", "EGO_LITE_APP_PROFILE_ROOT", "EGO_LITE_APP_LAUNCHER"] as const;
    const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    let requests = 0;
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { requests++; return Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/browser/new-one" }); } });
    try {
      delete process.env.EGO_LITE_SOURCE_DIR;
      const state = join(dir, "cuelo-ego-browser");
      mkdirSync(state, { recursive: true });
      writeFileSync(join(state, "DevToolsActivePort"), "sentinel");
      Object.assign(process.env, { EGO_LITE_SOURCE_DIR: join(dir, "no-source"), EGO_LITE_CDP_PORT: String(server.port), XDG_STATE_HOME: dir, EGO_LITE_APP_PROFILE_ROOT: join(dir, "app"), EGO_LITE_APP_LAUNCHER: join(dir, "no-launcher") });
      delete process.env.EGO_LITE_HOST;
      const result = await linuxExec(["nodejs"], "x", { timeoutMs: 20_000 });
      expect(result.code).toBe(127);
      expect(result.stderr).toContain(join(dir, "no-source"));
      expect(requests).toBe(1);
      expect(readFileSync(join(state, "DevToolsActivePort"), "utf8")).toBe("sentinel");
    } finally {
      server.stop(true);
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("linuxExec rejects an app whose bridge disappears or changes pid while the endpoint is being verified", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ego-race-"));
    const keys = ["EGO_LITE_HOST", "EGO_LITE_SOURCE_DIR", "EGO_LITE_CDP_PORT", "XDG_STATE_HOME", "EGO_LITE_APP_PROFILE_ROOT", "EGO_LITE_APP_LAUNCHER"] as const;
    const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    const appRoot = join(dir, "app");
    const appProfile = join(appRoot, "chromium-profile");
    const bridge = join(appProfile, "ego-lite-bridge.json");
    let mutate: () => void = () => {};
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { mutate(); return Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/browser/app-1" }); } });
    try {
      delete process.env.EGO_LITE_SOURCE_DIR;
      const host = join(dir, "host.mjs");
      writeFileSync(host, `console.log(JSON.stringify({ root: process.env.EGO_LITE_PROFILE_ROOT ?? null }));`);
      mkdirSync(appProfile, { recursive: true });
      writeFileSync(join(appProfile, "DevToolsActivePort"), `${server.port}\n/devtools/browser/app-1\n`);
      Object.assign(process.env, { EGO_LITE_HOST: host, EGO_LITE_CDP_PORT: String(server.port), XDG_STATE_HOME: dir, EGO_LITE_APP_PROFILE_ROOT: appRoot, EGO_LITE_APP_LAUNCHER: join(dir, "no-launcher") });
      const attempt = async (before: string | Buffer, during: () => void) => {
        writeFileSync(bridge, before);
        mutate = during;
        return JSON.parse((await linuxExec(["nodejs"], "x", { timeoutMs: 20_000 })).stdout).root;
      };
      expect(await attempt(JSON.stringify({ pid: 4242 }), () => {})).toBe(appRoot);
      expect(await attempt(JSON.stringify({ pid: 4242 }), () => rmSync(bridge, { force: true }))).toBeNull();
      expect(await attempt(JSON.stringify({ pid: 4242 }), () => writeFileSync(bridge, JSON.stringify({ pid: 4343 })))).toBeNull();
      // Same pid, different bytes: any change during verification is rejected.
      expect(await attempt(JSON.stringify({ pid: 4242 }), () => writeFileSync(bridge, JSON.stringify({ pid: 4242, startedAt: 2 })))).toBeNull();
      expect(await attempt(JSON.stringify({ pid: 4242 }), () => writeFileSync(bridge, "not json"))).toBeNull();
      // Invalid UTF-8 never decodes leniently: a 0x80 -> 0x81 rewrite (both U+FFFD when lenient) is rejected, and so is a stable invalid file.
      const bytes = (byte: number) => Buffer.concat([Buffer.from('{"pid":4242,"n":"'), Buffer.from([byte]), Buffer.from('"}')]);
      expect(await attempt(bytes(0x80), () => writeFileSync(bridge, bytes(0x81)))).toBeNull();
      expect(await attempt(bytes(0x80), () => {})).toBeNull();
      // A bridge without a JSON-number pid never selects the app, even when it stays stable.
      for (const content of ["{}", '{"pid":true}', '{"pid":"4242"}', '{"pid":0}', '{"pid":1.5}', "null"]) {
        expect(await attempt(content, () => {})).toBeNull();
      }
    } finally {
      server.stop(true);
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform !== "linux")("a foreign binary inside an ego-lite-* directory is not an ego app", () => {
    const dir = mkdtempSync(join(tmpdir(), "ego-lite-foreign-"));
    const keys = ["EGO_LITE_HOST", "EGO_LITE_SOURCE_DIR", "EGO_LITE_APP_PROFILE_ROOT"] as const;
    const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    let running: ReturnType<typeof Bun.spawn> | undefined;
    try {
      delete process.env.EGO_LITE_SOURCE_DIR;
      copyFileSync("/bin/sleep", join(dir, "other-app"));
      chmodSync(join(dir, "other-app"), 0o755);
      running = Bun.spawn([join(dir, "other-app"), "30"], { stdout: "ignore", stderr: "ignore" });
      mkdirSync(join(dir, "resources", "ego-lite", "linux"), { recursive: true });
      writeFileSync(join(dir, "resources", "ego-lite", "linux", "ego-browser.mjs"), "");
      mkdirSync(join(dir, "root", "chromium-profile"), { recursive: true });
      writeFileSync(join(dir, "root", "chromium-profile", "ego-lite-bridge.json"), JSON.stringify({ pid: running.pid }));
      delete process.env.EGO_LITE_HOST;
      process.env.EGO_LITE_SOURCE_DIR = join(dir, "no-source");
      process.env.EGO_LITE_APP_PROFILE_ROOT = join(dir, "root");
      expect(linuxHostPath()).toBe(join(dir, "no-source", "platform", "linux", "ego-browser.mjs"));
    } finally {
      running?.kill();
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform !== "linux")("linuxExec never runs an SDK host bound to a stale or foreign bridge pid", async () => {
    const dir = mkdtempSync(join(tmpdir(), "foreign-"));
    const keys = ["EGO_LITE_HOST", "EGO_LITE_SOURCE_DIR", "EGO_LITE_CDP_PORT", "XDG_STATE_HOME", "EGO_LITE_APP_PROFILE_ROOT", "EGO_LITE_APP_LAUNCHER", "HOME"] as const;
    const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/browser/app-1" }) });
    let running: ReturnType<typeof Bun.spawn> | undefined;
    try {
      delete process.env.EGO_LITE_SOURCE_DIR;
      copyFileSync("/bin/sleep", join(dir, "other-app"));
      chmodSync(join(dir, "other-app"), 0o755);
      running = Bun.spawn([join(dir, "other-app"), "30"], { stdout: "ignore", stderr: "ignore" });
      // A host module sits beside the foreign executable; it must never be used because the pid is not an ego-lite binary.
      const foreignHost = join(dir, "resources", "ego-lite", "linux", "ego-browser.mjs");
      mkdirSync(join(dir, "resources", "ego-lite", "linux"), { recursive: true });
      writeFileSync(foreignHost, "console.log('FOREIGN')");
      const appRoot = join(dir, "app");
      const appProfile = join(appRoot, "chromium-profile");
      mkdirSync(appProfile, { recursive: true });
      writeFileSync(join(appProfile, "DevToolsActivePort"), `${server.port}\n/devtools/browser/app-1\n`);
      Object.assign(process.env, { EGO_LITE_CDP_PORT: String(server.port), XDG_STATE_HOME: dir, EGO_LITE_APP_PROFILE_ROOT: appRoot, EGO_LITE_APP_LAUNCHER: join(dir, "no-launcher"), HOME: dir });
      delete process.env.EGO_LITE_HOST;
      const dead = Bun.spawn(["/bin/true"]);
      await dead.exited;
      for (const pid of [running.pid, dead.pid]) {
        writeFileSync(join(appProfile, "ego-lite-bridge.json"), JSON.stringify({ pid }));
        const result = await linuxExec(["nodejs"], "x", { timeoutMs: 20_000 });
        expect(result.stdout).not.toContain("FOREIGN");
        expect(result.stderr).not.toContain(foreignHost);
      }
    } finally {
      running?.kill();
      server.stop(true);
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("linuxExec starts the ego app when it is off and never falls back to Chromium when it cannot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ego-launch-"));
    const keys = ["EGO_LITE_HOST", "EGO_LITE_SOURCE_DIR", "EGO_LITE_CDP_PORT", "XDG_STATE_HOME", "EGO_LITE_APP_PROFILE_ROOT", "EGO_LITE_PROFILE_ROOT", "EGO_LITE_APP_LAUNCHER"] as const;
    const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    // A live Chromium on the CDP port: the app path must win over it, and a failed launch must not land here.
    let server: ReturnType<typeof Bun.serve> | undefined;
    try {
      delete process.env.EGO_LITE_PROFILE_ROOT;
      delete process.env.EGO_LITE_SOURCE_DIR;
      server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/browser/app-1" }) });
      const host = join(dir, "host.mjs");
      writeFileSync(host, `let input = ""; for await (const chunk of process.stdin) input += chunk;
console.log(JSON.stringify({ input, root: process.env.EGO_LITE_PROFILE_ROOT, dir: process.env.EGO_LITE_PROFILE_DIR }));`);
      const launcher = join(dir, "ego-lite");
      writeFileSync(launcher, "#!/bin/sh\n");
      const appRoot = join(dir, "app");
      const appProfile = join(appRoot, "chromium-profile");
      Object.assign(process.env, { EGO_LITE_HOST: host, EGO_LITE_CDP_PORT: String(server!.port), XDG_STATE_HOME: dir, EGO_LITE_APP_PROFILE_ROOT: appRoot, EGO_LITE_APP_LAUNCHER: launcher });
      const startApp = () => {
        mkdirSync(appProfile, { recursive: true });
        writeFileSync(join(appProfile, "ego-lite-bridge.json"), JSON.stringify({ pid: process.pid }));
        writeFileSync(join(appProfile, "DevToolsActivePort"), `${server!.port}\n/devtools/browser/app-1\n`);
      };

      const launched: string[] = [];
      // The fake launcher brings the app up as it returns; the executor then finds it on its next probe.
      const exec = createLinuxExec({ launchApp: async (path) => { launched.push(path); startApp(); }, appStartTimeoutMs: 5_000 });
      const first = await exec(["nodejs"], "after-launch", { timeoutMs: 20_000 });
      expect(first.code).toBe(0);
      expect(JSON.parse(first.stdout)).toEqual({ input: "after-launch", root: appRoot });
      expect(launched).toEqual([launcher]);
      // The app is up now: the next call attaches without launching again.
      expect(JSON.parse((await exec(["nodejs"], "running", { timeoutMs: 20_000 })).stdout).root).toBe(appRoot);
      expect(launched).toHaveLength(1);

      rmSync(appRoot, { recursive: true, force: true });
      // A call cancelled before it starts launches nothing.
      let cancelledLaunches = 0;
      const cancelled = new AbortController();
      cancelled.abort();
      const skipped = await createLinuxExec({ launchApp: async () => { cancelledLaunches++; }, appStartTimeoutMs: 300 })(["nodejs"], "never", { timeoutMs: 20_000, signal: cancelled.signal });
      expect(skipped.killed).toBe(true);
      expect(cancelledLaunches).toBe(0);
      const silent = createLinuxExec({ launchApp: async () => {}, appStartTimeoutMs: 300 });
      const timedOut = await silent(["nodejs"], "never", { timeoutMs: 20_000 });
      expect(timedOut.code).toBe(1);
      expect(timedOut.stdout).toBe("");
      expect(timedOut.stderr).toContain("다른 브라우저로 대신하지 않는다");
      expect(existsSync(join(dir, "cuelo-ego-browser", "DevToolsActivePort"))).toBe(false);

      const broken = createLinuxExec({ launchApp: async () => { throw new Error("no display"); }, appStartTimeoutMs: 5_000 });
      const refused = await broken(["nodejs"], "never", { timeoutMs: 20_000 });
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("no display");
      expect(refused.stdout).toBe("");
    } finally {
      server?.stop(true);
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a shutdown cleanup never starts a closed ego app, while normal execution still does", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ego-shutdown-"));
    const keys = ["EGO_LITE_HOST", "EGO_LITE_SOURCE_DIR", "EGO_LITE_CDP_PORT", "XDG_STATE_HOME", "EGO_LITE_APP_PROFILE_ROOT", "EGO_LITE_PROFILE_ROOT", "EGO_LITE_APP_LAUNCHER"] as const;
    const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    let server: ReturnType<typeof Bun.serve> | undefined;
    const seenLog = join(dir, "seen.log");
    try {
      delete process.env.EGO_LITE_PROFILE_ROOT;
      delete process.env.EGO_LITE_SOURCE_DIR;
      server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/browser/app-1" }) });
      const host = join(dir, "host.mjs");
      writeFileSync(host, `import { appendFileSync } from "node:fs";
let input = ""; for await (const chunk of process.stdin) input += chunk;
appendFileSync(${JSON.stringify(seenLog)}, input + "\\n---\\n");
console.log("ok");`);
      const launcher = join(dir, "ego-lite");
      writeFileSync(launcher, "#!/bin/sh\n");
      const appRoot = join(dir, "app");
      const appProfile = join(appRoot, "chromium-profile");
      Object.assign(process.env, { EGO_LITE_HOST: host, EGO_LITE_CDP_PORT: String(server!.port), XDG_STATE_HOME: dir, EGO_LITE_APP_PROFILE_ROOT: appRoot, EGO_LITE_APP_LAUNCHER: launcher });
      const startApp = () => {
        mkdirSync(appProfile, { recursive: true });
        writeFileSync(join(appProfile, "ego-lite-bridge.json"), JSON.stringify({ pid: process.pid }));
        writeFileSync(join(appProfile, "DevToolsActivePort"), `${server!.port}\n/devtools/browser/app-1\n`);
      };
      const stopApp = () => rmSync(appRoot, { recursive: true, force: true });
      const launched: string[] = [];
      const linux = createLinuxExec({ launchApp: async (path) => { launched.push(path); startApp(); }, appStartTimeoutMs: 5_000 });
      const chain: any = new Proxy(() => chain, { get: () => chain, apply: () => chain });
      const tool = createFactory(linux, "linux")({ zod: { object: () => chain, string: () => chain, enum: () => chain, boolean: () => chain, number: () => chain, array: () => chain } } as any) as any;
      const ctx = { sessionManager: { getSessionId: () => UUID_A } } as any;
      const shutdown = { reason: "shutdown", previousSessionFile: undefined } as const;

      // 조건 A: 취소된 실행은 공간도 앱도 열지 않았다. 그 정리가 꺼진 앱을 새로 켜면 안 된다(이슈 #75).
      stopApp();
      const cancelled = new AbortController();
      cancelled.abort();
      await expect(tool.execute("1", { script: "never" }, undefined, ctx, cancelled.signal)).rejects.toThrow("중단");
      await tool.onSession(shutdown, ctx);
      expect(launched).toEqual([]);
      // 앱이 꺼져 있었으므로 정리 스크립트는 호스트에 닿지 않는다.
      expect(existsSync(seenLog)).toBe(false);

      // 앱이 살아 있으면 정리는 지금처럼 실제 SDK 정리를 돌고, 정규 실행은 앱을 띄운다.
      await tool.execute("2", { script: "work" }, undefined, ctx);
      expect(launched).toEqual([launcher]);
      await tool.onSession(shutdown, ctx);
      expect(launched).toEqual([launcher]);
      expect(readFileSync(seenLog, "utf8")).toContain("const found = (await taskSpaces.list())");

      // 조건 B: 정상 사용 뒤 사용자가 앱을 닫았다. 그 정리가 앱을 다시 켜면 안 된다.
      await tool.execute("3", { script: "work" }, undefined, ctx);
      expect(launched).toEqual([launcher]);
      stopApp();
      await tool.onSession(shutdown, ctx);
      expect(launched).toEqual([launcher]);
      // 앱이 꺼져 있으면 정리 스크립트는 실행되지 않는다(호스트 stdin에 한 번도 닿지 않는다).
      expect(readFileSync(seenLog, "utf8").match(/const found = \(await taskSpaces\.list\(\)\)/g)).toHaveLength(1);
    } finally {
      server?.stop(true);
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("defaultExec with a stand-in ego-browser on PATH", () => {
  const dir = mkdtempSync(join(tmpdir(), "ego-exec-"));
  const originalPath = process.env.PATH;
  afterAll(() => {
    process.env.PATH = originalPath;
    rmSync(dir, { recursive: true, force: true });
  });
  function installStandIn(body: string): void {
    const file = join(dir, "ego-browser");
    writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(file, 0o755);
    process.env.PATH = `${dir}:${originalPath}`;
  }

  test("feeds the script through stdin and returns the child's streams and exit code", async () => {
    installStandIn('echo "args:$*"; cat; echo oops >&2; exit 3');
    const result = await defaultExec(["nodejs"], "한글 script\nline2", { timeoutMs: 5000 });
    expect(result.code).toBe(3);
    expect(result.stdout).toBe("args:nodejs\n한글 script\nline2");
    expect(result.stderr).toBe("oops\n");
    expect(result.killed).toBe(false);
  });

  test("kills a run that outlives its timeout", async () => {
    installStandIn("exec sleep 30");
    const started = Date.now();
    const result = await defaultExec(["nodejs"], "", { timeoutMs: 200 });
    expect(result.killed).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test("settles at the timeout even when a descendant keeps the pipes open, and kills the whole process group", async () => {
    // 하위 프로세스를 PID로만 식별한다: 같은 명령을 쓰는 다른 프로세스가 있어도 결과가 바뀌지 않는다.
    const pidFile = join(dir, "descendant.pid");
    installStandIn(`sleep 6 &\necho $! > "${pidFile}"\nwait\necho late`);
    const started = Date.now();
    const result = await defaultExec(["nodejs"], "", { timeoutMs: 300 });
    expect(result.killed).toBe(true);
    expect(Date.now() - started).toBeLessThan(3000);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(pid).toBeGreaterThan(1);
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let waited = 0; alive() && waited < 1000; waited += 20) await Bun.sleep(20);
    expect(alive()).toBe(false);
  });

  test("an abort signal stops the run the same way", async () => {
    installStandIn("sleep 6\necho late");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const started = Date.now();
    const result = await defaultExec(["nodejs"], "", { timeoutMs: 20_000, signal: controller.signal });
    expect(result.killed).toBe(true);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test("a missing executable rejects with ENOENT so the tool can report ego lite as unavailable", async () => {
    process.env.PATH = dir;
    rmSync(join(dir, "ego-browser"), { force: true });
    await expect(defaultExec(["nodejs"], "", { timeoutMs: 1000 })).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("running app host and shared tab prelude", () => {
  test.skipIf(process.platform !== "linux")("linuxHostPath follows the running app's bundled host and falls back when it is gone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ego-host-"));
    const saved = { host: process.env.EGO_LITE_HOST, app: process.env.EGO_LITE_APP_PROFILE_ROOT, source: process.env.EGO_LITE_SOURCE_DIR };
    let running: ReturnType<typeof Bun.spawn> | undefined;
    try {
      delete process.env.EGO_LITE_SOURCE_DIR;
      copyFileSync("/bin/sleep", join(dir, "ego-lite"));
      chmodSync(join(dir, "ego-lite"), 0o755);
      running = Bun.spawn([join(dir, "ego-lite"), "30"], { stdout: "ignore", stderr: "ignore" });
      const host = join(dir, "resources", "ego-lite", "linux", "ego-browser.mjs");
      mkdirSync(join(dir, "resources", "ego-lite", "linux"), { recursive: true });
      mkdirSync(join(dir, "resources", "ego-lite", "ego-browser"), { recursive: true });
      writeFileSync(host, "");
      writeFileSync(join(dir, "resources", "ego-lite", "ego-browser", "SKILL.md"), "");
      mkdirSync(join(dir, "root", "chromium-profile"), { recursive: true });
      writeFileSync(join(dir, "root", "chromium-profile", "ego-lite-bridge.json"), JSON.stringify({ pid: running.pid }));
      delete process.env.EGO_LITE_HOST;
      process.env.EGO_LITE_APP_PROFILE_ROOT = join(dir, "root");
      expect(linuxHostPath()).toBe(host);
      expect(linuxGuidePath(host)).toBe(join(dir, "resources", "ego-lite", "ego-browser", "SKILL.md").replace(/\/+/g, "/"));
      process.env.EGO_LITE_HOST = "/x/override.mjs";
      expect(linuxHostPath()).toBe("/x/override.mjs");
      delete process.env.EGO_LITE_HOST;
      running.kill();
      await running.exited;
      delete process.env.EGO_LITE_HOST;
      expect(linuxHostPath()).toContain("ego-lite-linux-source");
    } finally {
      running?.kill();
      for (const [key, value] of [["EGO_LITE_HOST", saved.host], ["EGO_LITE_APP_PROFILE_ROOT", saved.app], ["EGO_LITE_SOURCE_DIR", saved.source]] as const) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const run = async (managed: Record<string, unknown>) => {
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
    const prelude = buildPrelude("s", "user", "linux");
    const fn = new AsyncFunction("taskSpaces", "taskSpace", "ego", "page", `${prelude}return task;`);
    return fn({ useOrCreate: async () => ({ id: 7, name: "s" }) }, async () => managed, { taskPages: () => {} }, undefined);
  };

  test("EGO_LITE_HOST overrides every other host choice", () => {
    const saved = { host: process.env.EGO_LITE_HOST, source: process.env.EGO_LITE_SOURCE_DIR };
    try {
      delete process.env.EGO_LITE_SOURCE_DIR;
      process.env.EGO_LITE_HOST = "/x/override.mjs";
      expect(linuxHostPath()).toBe("/x/override.mjs");
      expect(linuxHostPath(false)).toBe("/x/override.mjs");
    } finally {
      for (const [key, value] of [["EGO_LITE_HOST", saved.host], ["EGO_LITE_SOURCE_DIR", saved.source]] as const) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });

  test("task.useSharedUserTab delegates to the SDK TaskSpace and adds waitForTimeout", async () => {
    const calls: unknown[][] = [];
    const task = await run({ useSharedUserTab: async (...args: unknown[]) => { calls.push(args); return {}; } });
    const shared = await task.useSharedUserTab("T1");
    expect(calls).toEqual([["T1"]]);
    expect(typeof shared.waitForTimeout).toBe("function");
  });

  test("task.useSharedUserTab fails clearly when the SDK lacks it", async () => {
    const task = await run({});
    await expect(task.useSharedUserTab("T1")).rejects.toThrow(/shared-tab support/);
  });

  // Mirrors the SDK SharedUserPage class seen in 12-04 home sessions (methods on the class, not the instance): text()
  // rejects a missing selector and screenshot() passes its first argument to path.isAbsolute, so anything but a string
  // throws ERR_INVALID_ARG_TYPE.
  const typeError = () => Object.assign(new TypeError('The "path" argument must be of type string.'), { code: "ERR_INVALID_ARG_TYPE" });
  class SharedUserPage {
    id = "T1";
    constructor(private calls: unknown[][], private saved: (path: string) => unknown) {}
    async text(selector?: string) {
      if (!selector) throw new Error("Expected a CSS selector.");
      return `text of ${selector}`;
    }
    async screenshot(...args: unknown[]) {
      this.calls.push(args);
      if (typeof args[0] !== "string") throw typeError();
      return this.saved(args[0]);
    }
  }
  const sharedPage = (calls: unknown[][], saved: (path: string) => unknown = (path) => `saved:${path}`) => new SharedUserPage(calls, saved);

  test("shared tab pages read the whole page when text() has no selector and keep later arguments", async () => {
    const seen: unknown[][] = [];
    const task = await run({ useSharedUserTab: async () => ({ text: async (...args: unknown[]) => { seen.push(args); return "ok"; } }) });
    const shared = await task.useSharedUserTab("T1");
    await shared.text();
    await shared.text(undefined, 7);
    await shared.text("main", 8);
    expect(seen).toEqual([["body"], ["body", 7], ["main", 8]]);
    const sdk = await (await run({ useSharedUserTab: async () => sharedPage([]) })).useSharedUserTab("T1");
    expect(await sdk.text()).toBe("text of body");
  });

  test("a string screenshot the SDK saves without a result returns that path", async () => {
    const calls: unknown[][] = [];
    const task = await run({ useSharedUserTab: async () => sharedPage(calls, () => undefined) });
    const shared = await task.useSharedUserTab("T1");
    expect(await shared.screenshot("/tmp/b.png", 7)).toBe("/tmp/b.png");
    expect(calls).toEqual([["/tmp/b.png", 7]]);
  });

  test("shared tab screenshots forward the original arguments, then retry once with a path string", async () => {
    const calls: unknown[][] = [];
    const task = await run({ useSharedUserTab: async () => sharedPage(calls) });
    const shared = await task.useSharedUserTab("T1");
    expect(await shared.screenshot({ path: "/tmp/a.png" })).toBe("saved:/tmp/a.png");
    expect(await shared.screenshot("/tmp/b.png")).toBe("saved:/tmp/b.png");
    const generated = await shared.screenshot();
    expect(generated).toMatch(/^saved:\/tmp\/ego-shared-tab-\d+-[0-9a-f-]{36}\.png$/);
    expect(calls).toEqual([[{ path: "/tmp/a.png" }], ["/tmp/a.png"], ["/tmp/b.png"], [], [generated.slice("saved:".length)]]);
  });

  test("a shared tab screenshot without an SDK result returns its own path, unique across calls and scripts", async () => {
    const first = await (await run({ useSharedUserTab: async () => sharedPage([], () => undefined) })).useSharedUserTab("T1");
    const second = await (await run({ useSharedUserTab: async () => sharedPage([], () => undefined) })).useSharedUserTab("T1");
    const realNow = Date.now;
    Date.now = () => 1234;
    try {
      const paths = await Promise.all([first.screenshot(), first.screenshot(), second.screenshot()]);
      for (const path of paths) expect(path).toMatch(/^\/tmp\/ego-shared-tab-1234-[0-9a-f-]{36}\.png$/);
      expect(new Set(paths).size).toBe(3);
    } finally {
      Date.now = realNow;
    }
  });

  test("a string screenshot path the SDK rejects is not retried", async () => {
    let count = 0;
    const rejected = typeError();
    const task = await run({ useSharedUserTab: async () => ({ screenshot: async () => { count += 1; throw rejected; } }) });
    const shared = await task.useSharedUserTab("T1");
    await expect(shared.screenshot("/tmp/b.png")).rejects.toBe(rejected);
    expect(count).toBe(1);
  });

  test("the facade forwards fields, key listing, writes and freezing to the SDK page and adds the wait helper", async () => {
    const page = sharedPage([]);
    const task = await run({ useSharedUserTab: async () => page });
    const shared = await task.useSharedUserTab("T1");
    const other = await task.useSharedUserTab("T1");
    expect([shared.id, { ...shared }.id, "waitForTimeout" in shared, "id" in shared]).toEqual(["T1", "T1", true, true]);
    expect(Object.keys(shared)).toEqual(Object.keys(page));
    shared.id = "T2";
    expect([page.id, other.id]).toEqual(["T2", "T2"]);
    Object.freeze(shared);
    expect(Object.isFrozen(page)).toBe(true);
    expect(await shared.text()).toBe("text of body");
    expect(await shared.screenshot({ path: "/tmp/a.png" })).toBe("saved:/tmp/a.png");
  });

  test("listing keys does not read SDK getters", async () => {
    const page = { get title() { throw new Error("not loaded"); } };
    const shared = await (await run({ useSharedUserTab: async () => page })).useSharedUserTab("T1");
    expect(Object.keys(shared)).toEqual(["title"]);
  });

  test("ordinary SDK methods stay bound to the SDK page and the wait fallback really waits", async () => {
    const page = { info() { return this === page; } };
    const shared = await (await run({ useSharedUserTab: async () => page })).useSharedUserTab("T1");
    const { info } = shared;
    expect(info()).toBe(true);
    const started = performance.now();
    await shared.waitForTimeout(30);
    expect(performance.now() - started).toBeGreaterThanOrEqual(25);
  });

  test("an SDK wait method is used, a setter-only locked wait is reported as is, and each read hits a getter once", async () => {
    const page = { waitForTimeout() { return this === page ? "sdk wait" : "detached"; } };
    const shared = await (await run({ useSharedUserTab: async () => page })).useSharedUserTab("T1");
    const { waitForTimeout } = shared;
    expect(waitForTimeout(1)).toBe("sdk wait");

    const setterOnly = Object.defineProperty({}, "waitForTimeout", { set() {} });
    const locked = await (await run({ useSharedUserTab: async () => setterOnly })).useSharedUserTab("T1");
    expect(locked.waitForTimeout).toBeUndefined();

    let reads = 0;
    const counted = await (await run({ useSharedUserTab: async () => ({ get text() { reads += 1; return reads; } }) })).useSharedUserTab("T1");
    expect([counted.text, reads]).toEqual([1, 1]);
  });

  test("a successful options screenshot without a result returns the path asked for at call time", async () => {
    let saved: unknown;
    const page = { async screenshot(options: { path: string }) { saved = options.path; return null; } };
    const shared = await (await run({ useSharedUserTab: async () => page })).useSharedUserTab("T1");
    const options = { path: "/tmp/a.png" };
    const done = shared.screenshot(options);
    options.path = "/tmp/b.png";
    expect(await done).toBe("/tmp/a.png");
    expect(saved).toBe("/tmp/a.png");
  });

  test("sealed but writable SDK methods are still adapted, and a throwing path getter does not block the SDK call", async () => {
    const sealed = Object.seal({ text(selector?: string) { return selector; } });
    const shared = await (await run({ useSharedUserTab: async () => sealed })).useSharedUserTab("T1");
    expect(await shared.text()).toBe("body");

    let calls = 0;
    const page = { async screenshot() { calls += 1; return "ok"; } };
    const adapted = await (await run({ useSharedUserTab: async () => page })).useSharedUserTab("T1");
    expect(await adapted.screenshot({ get path(): string { throw new Error("path read"); } })).toBe("ok");
    expect(calls).toBe(1);
  });

  test("frozen class instances are adapted, locked own methods are returned as is, reuse never retries twice", async () => {
    const calls: unknown[][] = [];
    const frozen = Object.freeze(sharedPage(calls));
    const shared = await (await run({ useSharedUserTab: async () => frozen })).useSharedUserTab("T1");
    expect(await shared.text()).toBe("text of body");
    expect(await shared.screenshot({ path: "/tmp/a.png" })).toBe("saved:/tmp/a.png");
    expect(typeof shared.waitForTimeout).toBe("function");

    const ownText = async () => "own";
    const lockedPage = Object.freeze({ text: ownText });
    const locked = await (await run({ useSharedUserTab: async () => lockedPage })).useSharedUserTab("T1");
    expect(locked.text).toBe(ownText);

    let count = 0;
    const rejecting = { screenshot: async () => { count += 1; throw typeError(); } };
    const again = await run({ useSharedUserTab: async () => rejecting });
    await again.useSharedUserTab("T1");
    const reused = await again.useSharedUserTab("T1");
    await expect(reused.screenshot({ path: "/tmp/a.png" })).rejects.toThrow(/must be of type string/);
    expect(count).toBe(2);
    expect(Object.keys(rejecting)).toEqual(["screenshot"]);
  });

  test("a {path} getter is read once per attempt for the retry", async () => {
    const calls: unknown[][] = [];
    const shared = await (await run({ useSharedUserTab: async () => sharedPage(calls) })).useSharedUserTab("T1");
    let reads = 0;
    expect(await shared.screenshot({ get path() { reads += 1; return "/tmp/g.png"; } })).toBe("saved:/tmp/g.png");
    expect(calls[1]).toEqual(["/tmp/g.png"]);
    expect(reads).toBe(1);
  });

  test("shared tab screenshot passes other SDK errors through after one call", async () => {
    let count = 0;
    const closed = new Error("tab closed");
    const task = await run({ useSharedUserTab: async () => ({ screenshot: async () => { count += 1; throw closed; } }) });
    const shared = await task.useSharedUserTab("T1");
    await expect(shared.screenshot({ path: "/tmp/a.png" })).rejects.toBe(closed);
    expect(count).toBe(1);
  });
});

// intent: 실제 생성 스크립트를 Linux 머리말과 함께 돌린다. 가짜 탭은 ego 앱 SharedUserPage의 오류 문구·코드를 그대로 흉내 낸다.
describe("ego_browser intent", () => {
  const notFound = (selector: string) => new Error(`Expected one element for ${selector}; matched 0.`);
  class FakeTab {
    typed: string[] = [];
    constructor(
      readonly targetId: string,
      readonly log: string[],
      readonly nodes: Map<string, string>,
      public href = "https://example.test/form",
      readonly on: Record<string, (tab: FakeTab) => void> = {},
      readonly fail: Record<string, Error> = {},
    ) {}
    async info() { return { url: this.href, title: "t" }; }
    async url() { return this.href; }
    async waitForSelector(selector: string, { timeout }: { timeout: number }) {
      const end = Date.now() + timeout;
      while (!this.nodes.has(selector)) {
        if (Date.now() >= end) throw Object.assign(new Error("Timed out waiting on the shared user tab."), { code: "EGO_SHARED_TAB_TIMEOUT" });
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    }
    async text(selector: string) { if (!this.nodes.has(selector)) throw notFound(selector); return this.nodes.get(selector); }
    private input(kind: string, selector?: string) {
      if (this.fail[kind]) throw this.fail[kind];
      this.log.push(`${this.targetId}:${kind}${selector ? `:${selector}` : ""}`);
      this.on[`${kind}${selector ? `:${selector}` : ""}`]?.(this);
    }
    async click(selector: string) { if (!this.nodes.has(selector)) throw notFound(selector); this.input("click", selector); }
    async fill(selector: string, text: string) { if (!this.nodes.has(selector)) throw notFound(selector); this.typed.push(text); this.input("fill", selector); }
    async focus(selector: string) { if (!this.nodes.has(selector)) throw notFound(selector); }
    async type(text: string) { this.typed.push(text); this.input("type"); }
    async press(key: string) { this.input(`press ${key}`); }
    keyboard = { insertText: async (text: string) => { this.typed.push(text); this.input("insertText"); }, press: async (key: string) => this.input(`press ${key}`) };
    async release() { this.log.push(`${this.targetId}:release`); }
  }

  function host(shared: string[], tabs: FakeTab[], managed?: FakeTab, attachError?: Error) {
    const log: string[] = [];
    const calls: string[] = [];
    const exec: Exec = async (_args, input) => {
      calls.push(input);
      const out: string[] = [];
      const taskSpaces = { useOrCreate: async (name: string) => ({ id: 3, name }), list: async () => [{ id: 3, name: "", createdBy: "agent", ownership: "agent" }] };
      const taskSpace = async () => ({
        useSharedUserTab: async (id: string) => { log.push(`attach:${id}`); if (attachError) throw attachError; return tabs.find((tab) => tab.targetId === id); },
        pages: async () => [],
        finish: async ({ keep }: { keep: string[] }) => ({ finished: true, kept: keep }),
      });
      const list = async () => ({ tabs: shared.map((targetId) => ({ targetId, title: "t", url: "u" })) });
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      const print = { log: (...parts: unknown[]) => out.push(parts.join(" ")), error: (...parts: unknown[]) => out.push(parts.join(" ")) };
      try {
        await new AsyncFunction("taskSpaces", "taskSpace", "ego", "page", "console", "listSharedUserTabs", input)(taskSpaces, taskSpace, { taskPages() {} }, managed, print, list);
        return { code: 0, stdout: "", stderr: out.join("\n"), killed: false };
      } catch (error) {
        return { code: 1, stdout: "", stderr: [...out, (error as Error).stack].join("\n"), killed: false };
      }
    };
    return { exec, log, calls };
  }
  const deps = (exec: Exec) => ({ exec, sessionId: UUID_A, host: "linux" as const });
  const KOREAN = "안녕하세요 원격 입력";

  test("drives only the requested shared tab and verifies by a DOM condition that was false before input", async () => {
    const log: string[] = [];
    const other = new FakeTab("A", log, new Map([["#save", ""], ["#name", ""]]));
    const wanted = new FakeTab("B", log, new Map([["#save", ""], ["#name", ""]]), undefined, { "click:#save": (tab) => tab.nodes.set("#status", "저장됨") });
    const { exec, log: sdk } = host(["A", "B"], [other, wanted]);
    const run = await runEgoBrowser({ intent: { targetId: "B", actions: [{ kind: "fill", selector: "#name", text: KOREAN }, { kind: "click", selector: "#save" }], postcondition: { kind: "text", selector: "#status", includes: "저장됨" } } }, deps(exec));
    expect(run.automation).toEqual({ status: "verified", reason: expect.any(String), mode: "shared", targetId: "B" });
    expect(sdk).toEqual(["attach:B"]);
    expect(log).toEqual(["B:fill:#name", "B:click:#save", "B:release"]);
    expect(wanted.typed).toEqual([KOREAN]);
    expect(other.typed).toEqual([]);
    expect(JSON.stringify(run.automation)).not.toContain(KOREAN);
    expect(run.text).not.toContain(KOREAN);
  });

  test("a target that is not shared stops without attaching, navigating or typing anywhere", async () => {
    const log: string[] = [];
    const tabs = [new FakeTab("A", log, new Map([["#save", ""]]))];
    const managed = new FakeTab("managed", log, new Map([["#save", ""]]));
    const { exec, log: sdk } = host(["A"], tabs, managed);
    const run = await runEgoBrowser({ intent: { targetId: "B", actions: [{ kind: "click", selector: "#save" }], postcondition: { kind: "selector", selector: "#done" } } }, deps(exec));
    expect(run.automation).toMatchObject({ status: "stopped", mode: "shared", targetId: "B" });
    expect(run.automation!.reason).toContain("not shared");
    expect(sdk).toEqual([]);
    expect(log).toEqual([]);
  });

  test("unsharing or user control during the run stops; the same tab is never swapped", async () => {
    for (const fail of [
      Object.assign(new Error("The user tab is not shared or its previous share ended."), { code: "EGO_TAB_NOT_SHARED" }),
      new Error("taskPages.list: The user has taken control of this task space, so browser commands are paused.\nThis is a hard stop"),
      new Error("A permission prompt for camera has appeared"),
    ]) {
      const log: string[] = [];
      const tab = new FakeTab("B", log, new Map([["#save", ""]]), undefined, {}, { click: fail });
      const { exec, log: sdk } = host(["A", "B"], [new FakeTab("A", log, new Map([["#save", ""]])), tab]);
      const run = await runEgoBrowser({ intent: { targetId: "B", actions: [{ kind: "click", selector: "#save" }], postcondition: { kind: "selector", selector: "#done" } } }, deps(exec));
      expect(run.automation?.status).toBe("stopped");
      expect(sdk).toEqual(["attach:B"]);
      expect(log).toEqual(["B:release"]);
    }
  });

  test("a lookup failure before any input is a miss and sends nothing", async () => {
    const log: string[] = [];
    const tab = new FakeTab("B", log, new Map([["#other", ""]]));
    const { exec } = host(["B"], [tab]);
    const missing = await runEgoBrowser({ intent: { targetId: "B", actions: [{ kind: "click", selector: "#save" }], postcondition: { kind: "selector", selector: "#done" }, waitMs: 20 } }, deps(exec));
    expect(missing.automation).toMatchObject({ status: "miss", step: 0, code: "EGO_SHARED_TAB_TIMEOUT" });
    const ambiguous = new FakeTab("B", log, new Map([["#save", ""]]), undefined, {}, { click: new Error("Expected one element for #save; matched 2.") });
    const second = await runEgoBrowser({ intent: { targetId: "B", actions: [{ kind: "click", selector: "#save" }], postcondition: { kind: "selector", selector: "#done" } } }, deps(host(["B"], [ambiguous]).exec));
    expect(second.automation).toMatchObject({ status: "miss", step: 0 });
    expect(log).toEqual(["B:release", "B:release"]);
  });

  test("a postcondition that already holds is a miss: it cannot prove the action, so no input is sent", async () => {
    const log: string[] = [];
    const tab = new FakeTab("B", log, new Map([["#save", ""], ["#done", "ok"]]));
    const run = await runEgoBrowser({ intent: { targetId: "B", actions: [{ kind: "click", selector: "#save" }], postcondition: { kind: "selector", selector: "#done" } } }, deps(host(["B"], [tab]).exec));
    expect(run.automation?.status).toBe("miss");
    expect(log).toEqual(["B:release"]);
  });

  test("input that landed without the postcondition, or a later failure, is uncertain, never verified", async () => {
    const log: string[] = [];
    const quiet = new FakeTab("B", log, new Map([["#save", ""]]));
    const unmet = await runEgoBrowser({ intent: { targetId: "B", actions: [{ kind: "click", selector: "#save" }], postcondition: { kind: "selector", selector: "#done" }, waitMs: 30 } }, deps(host(["B"], [quiet]).exec));
    expect(unmet.automation?.status).toBe("uncertain");
    const later = new FakeTab("B", log, new Map([["#save", ""], ["#next", ""]]), undefined, {}, { "press Enter": new Error("Expected one element for #next; matched 0.") });
    const partial = await runEgoBrowser({ intent: { targetId: "B", actions: [{ kind: "click", selector: "#save" }, { kind: "press", key: "Enter" }], postcondition: { kind: "selector", selector: "#done" } } }, deps(host(["B"], [later]).exec));
    expect(partial.automation).toMatchObject({ status: "uncertain", step: 1 });
    const dropped = new FakeTab("B", log, new Map([["#save", ""]]), undefined, {}, { click: new Error("socket hang up") });
    const transport = await runEgoBrowser({ intent: { targetId: "B", actions: [{ kind: "click", selector: "#save" }], postcondition: { kind: "selector", selector: "#done" } } }, deps(host(["B"], [dropped]).exec));
    expect(transport.automation).toMatchObject({ status: "uncertain", step: 0 });
  });

  test("the managed page path types through keyboard.insertText and verifies by URL on the same page", async () => {
    const log: string[] = [];
    const managed = new FakeTab("managed", log, new Map([["#q", ""]]), "https://example.test/", { insertText: (tab) => { tab.href = "https://example.test/search?q=1"; } });
    const run = await runEgoBrowser({ intent: { actions: [{ kind: "type", selector: "#q", text: KOREAN }], postcondition: { kind: "url", includes: "search?q=" } } }, deps(host([], [], managed).exec));
    expect(run.automation).toEqual({ status: "verified", reason: expect.any(String), mode: "managed" });
    expect(managed.typed).toEqual([KOREAN]);
    expect(log).toEqual(["managed:insertText"]);
  });

  test("profile refusal, a missing ego, Windows shared tabs and a missing verify profile stop without a substitute browser", async () => {
    const intent = { actions: [{ kind: "click" as const, selector: "#a" }], postcondition: { kind: "selector" as const, selector: "#b" } };
    const { exec, calls } = fakeExec(ok(""));
    expect((await runEgoBrowser({ intent, profile: "verify" }, deps(exec))).automation?.status).toBe("stopped");
    expect((await runEgoBrowser({ intent: { ...intent, targetId: "B" } }, { exec, sessionId: "s", host: "official" })).automation?.status).toBe("stopped");
    expect(calls).toHaveLength(0);
    const enoent = Object.assign(new Error("spawn"), { code: "ENOENT" });
    for (const down of [fakeExec(enoent).exec, fakeExec({ code: 127, stdout: "", stderr: "", killed: false }).exec]) {
      const run = await runEgoBrowser({ intent }, deps(down));
      expect(run.automation?.status).toBe("stopped");
      expect(run.text).not.toContain("browser.open");
    }
    const noVerify = fakeExec({ code: 1, stdout: "", stderr: `Error: ${VERIFY_PROFILE_MISSING}(이름)`, killed: false });
    expect((await runEgoBrowser({ intent, profile: "verify" }, { exec: noVerify.exec, sessionId: "s", host: "official" })).automation?.status).toBe("stopped");
  });

  test("an SDK hard stop is stopped, a timeout or missing result is uncertain, and bad intents never launch ego", async () => {
    const intent = { actions: [{ kind: "click" as const, selector: "#a" }], postcondition: { kind: "selector" as const, selector: "#b" } };
    const hard = "The user has taken control of this task space, so browser commands are paused.\nThis is a hard stop, not an obstacle to route around — do not retry and do not take control back on your own.";
    expect((await runEgoBrowser({ intent }, deps(fakeExec(ok(hard)).exec))).automation?.status).toBe("stopped");
    expect((await runEgoBrowser({ intent }, deps(fakeExec({ code: 0, stdout: "", stderr: "", killed: true }).exec))).automation?.status).toBe("uncertain");
    expect((await runEgoBrowser({ intent }, deps(fakeExec(ok("")).exec))).automation?.status).toBe("uncertain");
    const { exec, calls } = fakeExec(ok(""));
    await expect(runEgoBrowser({ script: "1", intent }, deps(exec))).rejects.toThrow("not both");
    await expect(runEgoBrowser({ intent: { ...intent, actions: [{ kind: "click", selector: "loc=role:button" }] } }, deps(exec))).rejects.toThrow("CSS");
    await expect(runEgoBrowser({ intent: { ...intent, targetId: "B", actions: [{ kind: "press", key: "a" }] } }, deps(exec))).rejects.toThrow("type for text");
    await expect(runEgoBrowser({ intent: { ...intent, actions: [{ kind: "waitFor", selector: "#a" }] } }, deps(exec))).rejects.toThrow("input action");
    await expect(runEgoBrowser({ intent: { actions: intent.actions } as never }, deps(exec))).rejects.toThrow("postcondition");
    await expect(runEgoBrowser({ intent: { ...intent, actions: [{ kind: "eval", selector: "#a" } as never] } }, deps(exec))).rejects.toThrow("kind");
    await expect(runEgoBrowser({ intent: { ...intent, actions: [{ kind: "click", selector: "#a" }, , ] as never } }, deps(exec))).rejects.toThrow("actions[1].kind");
    expect(calls).toHaveLength(0);
  });

  test("an optional argument sent empty counts as not given", async () => {
    const { exec, calls } = fakeExec(ok("ran"));
    const blank = { actions: [], postcondition: { kind: "selector", selector: "body", includes: "" }, targetId: "", waitMs: 0 } as never;
    expect((await runEgoBrowser({ script: "console.log('ran')", intent: blank }, deps(exec))).text).toContain("ran");
    expect(calls[0].input).toContain("console.log('ran')");
    const intent = { actions: [{ kind: "click" as const, selector: "#a" }], postcondition: { kind: "selector" as const, selector: "#b" } };
    expect((await runEgoBrowser({ script: " ", intent }, deps(exec))).automation).toBeDefined();
    await expect(runEgoBrowser({ script: "", intent: blank }, deps(exec))).rejects.toThrow("targetId");
    await expect(runEgoBrowser({ script: "" }, deps(exec))).rejects.toThrow("script");
    expect(calls).toHaveLength(2);
  });

  const clickDone = { actions: [{ kind: "click" as const, selector: "#save" }], postcondition: { kind: "selector" as const, selector: "#done" } };

  test("R1-OAI-1: a postcondition that turns true during the preparatory waits is a miss and the click is not sent", async () => {
    const log: string[] = [];
    const tab = new FakeTab("B", log, new Map([["#save", ""], ["#ready", ""]]));
    const wait = tab.waitForSelector.bind(tab);
    tab.waitForSelector = async (selector, options) => { await wait(selector, options); if (selector === "#ready") tab.nodes.set("#done", ""); };
    const run = await runEgoBrowser({ intent: { targetId: "B", actions: [{ kind: "waitFor", selector: "#ready" }, ...clickDone.actions], postcondition: clickDone.postcondition } }, deps(host(["B"], [tab]).exec));
    expect(run.automation?.status).toBe("miss");
    expect(log).toEqual(["B:release"]);
  });

  test("R1-OAI-2: a positive read that finishes after the wait budget is uncertain, not verified", async () => {
    const log: string[] = [];
    const tab = new FakeTab("B", log, new Map([["#save", ""]]));
    let reads = 0;
    tab.info = async () => {
      if (reads++ === 0) return { url: "https://example.test/form", title: "t" };
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { url: "https://example.test/saved", title: "t" };
    };
    const run = await runEgoBrowser({ intent: { targetId: "B", actions: clickDone.actions, postcondition: { kind: "url", includes: "saved" }, waitMs: 10 } }, deps(host(["B"], [tab]).exec));
    expect(run.automation?.status).toBe("uncertain");
    expect(log).toEqual(["B:click:#save", "B:release"]);
  });

  test("R1-OAI-3: a positive marker needs a clean exit and a valid post-input fact", async () => {
    const marker = (fact: object) => `cuelo-ego-intent: ${JSON.stringify(fact)}`;
    for (const result of [
      { code: 1, stdout: "", stderr: `${marker({ phase: "post", inputs: 1, met: true })}\nError: disconnected`, killed: false },
      ok("", marker({ phase: "invalid", inputs: 0, met: true })),
      ok("", marker({ phase: "post", inputs: 0, met: true })),
      ok("", marker({ phase: "post", inputs: 1, met: "yes" })),
    ]) {
      expect((await runEgoBrowser({ intent: clickDone }, deps(fakeExec(result).exec))).automation?.status).toBe("uncertain");
    }
    expect((await runEgoBrowser({ intent: clickDone }, deps(fakeExec(ok("", marker({ phase: "post", inputs: 1, met: true }))).exec))).automation?.status).toBe("verified");
  });

  test("R1-OAI-4: SDK error text (which can carry typed or page text) never reaches logs, details or the reply", async () => {
    const log: string[] = [];
    const tab = new FakeTab("B", log, new Map([["#save", ""], ["#name", ""]]), undefined, {}, { click: new Error('Expected one element for [value="SENTINEL-비밀"]; matched 2.') });
    const run = await runEgoBrowser({ intent: { targetId: "B", actions: [{ kind: "fill", selector: "#name", text: "SENTINEL-비밀" }, ...clickDone.actions], postcondition: clickDone.postcondition } }, deps(host(["B"], [tab]).exec));
    expect(run.automation).toMatchObject({ status: "uncertain", step: 1 });
    for (const out of [run.result!.stdout, run.result!.stderr, JSON.stringify(run.automation), run.text]) expect(out).not.toContain("SENTINEL");
  });

  test("R1-OAI-5: an unrecognized failure before input is uncertain, not a miss or a stop", async () => {
    const log: string[] = [];
    const waitBroken = new FakeTab("B", log, new Map([["#save", ""]]));
    waitBroken.waitForSelector = async () => { throw new Error("socket hang up"); };
    const readBroken = new FakeTab("B", log, new Map([["#save", ""]]));
    readBroken.info = async () => { throw new Error("socket hang up"); };
    const attachBroken = host(["B"], [], undefined, new Error("socket hang up"));
    for (const [exec, postcondition] of [
      [host(["B"], [waitBroken]).exec, clickDone.postcondition],
      [host(["B"], [readBroken]).exec, { kind: "url", includes: "saved" }],
      [attachBroken.exec, clickDone.postcondition],
    ] as const) {
      const run = await runEgoBrowser({ intent: { targetId: "B", actions: clickDone.actions, postcondition } }, deps(exec));
      expect(run.automation?.status).toBe("uncertain");
    }
    expect(log.filter((line) => !line.endsWith(":release"))).toEqual([]);
  });

  test("R1-OAI-6: an executor rejection other than a missing ego is an uncertain result, not a thrown error", async () => {
    const run = await runEgoBrowser({ intent: clickDone }, deps(fakeExec(Object.assign(new Error("broken pipe"), { code: "EPIPE" })).exec));
    expect(run.automation).toMatchObject({ status: "uncertain" });
    expect(run.automation!.reason).toContain("EPIPE");
  });

  test("R1-OAI-7: a revoked share seen while releasing the handle stops even after the DOM condition held", async () => {
    const log: string[] = [];
    const tab = new FakeTab("B", log, new Map([["#save", ""]]), undefined, { "click:#save": (t) => t.nodes.set("#done", "") });
    tab.release = async () => { throw Object.assign(new Error("share ended"), { code: "EGO_TAB_NOT_SHARED" }); };
    const run = await runEgoBrowser({ intent: { targetId: "B", ...clickDone } }, deps(host(["B"], [tab]).exec));
    expect(run.automation).toMatchObject({ status: "stopped", code: "EGO_TAB_NOT_SHARED" });
  });

  test("R2-OAI-1/R2-OAI-2: the precheck runs before focus, so focus handlers cannot hide a true condition or redirect typing", async () => {
    const log: string[] = [];
    const clearing = new FakeTab("B", log, new Map([["#name", ""], ["#done", ""]]));
    clearing.focus = async () => { clearing.nodes.delete("#done"); };
    const hidden = await runEgoBrowser({ intent: { targetId: "B", actions: [{ kind: "type", selector: "#name", text: "x" }], postcondition: { kind: "selector", selector: "#done" } } }, deps(host(["B"], [clearing]).exec));
    expect(hidden.automation?.status).toBe("miss");
    expect(clearing.typed).toEqual([]);
    let active = "";
    const typedInto: string[] = [];
    const moving = new FakeTab("B", log, new Map([["#name", ""], ["#other", ""]]));
    moving.focus = async (selector) => { active = selector; };
    moving.info = async () => { active = "#other"; return { url: moving.href, title: "t" }; };
    moving.type = async () => { typedInto.push(active); };
    await runEgoBrowser({ intent: { targetId: "B", actions: [{ kind: "type", selector: "#name", text: "x" }], postcondition: { kind: "url", includes: "saved" }, waitMs: 10 } }, deps(host(["B"], [moving]).exec));
    expect(typedInto).toEqual(["#name"]);
  });

  test("R3-OAI-1: a postcondition satisfied by focus alone is a miss and the text is not typed", async () => {
    const log: string[] = [];
    const tab = new FakeTab("B", log, new Map([["#name", ""]]));
    tab.focus = async () => { tab.nodes.set("#done", ""); };
    const run = await runEgoBrowser({ intent: { targetId: "B", actions: [{ kind: "type", selector: "#name", text: "x" }], postcondition: { kind: "selector", selector: "#done" } } }, deps(host(["B"], [tab]).exec));
    expect(run.automation?.status).toBe("miss");
    expect(tab.typed).toEqual([]);
  });

  test("R2-ANT-1: a wait-style timeout raised while dispatching is uncertain, not a miss", async () => {
    const log: string[] = [];
    const tab = new FakeTab("B", log, new Map([["#save", ""]]), undefined, {}, { click: Object.assign(new Error("Timed out waiting on the shared user tab."), { code: "EGO_SHARED_TAB_TIMEOUT" }) });
    const run = await runEgoBrowser({ intent: { targetId: "B", ...clickDone } }, deps(host(["B"], [tab]).exec));
    expect(run.automation).toMatchObject({ status: "uncertain", step: 0 });
  });

  test("the session tool returns details.automation as a non-error result", async () => {
    const chain: any = new Proxy(() => chain, { get: () => chain, apply: () => chain });
    const log: string[] = [];
    const tab = new FakeTab("B", log, new Map([["#save", ""]]), undefined, { "click:#save": (t) => t.nodes.set("#done", "") });
    const tool = createFactory(host(["B"], [tab]).exec, "linux")({ zod: chain } as any) as any;
    const result = await tool.execute("1", { intent: { targetId: "B", actions: [{ kind: "click", selector: "#save" }], postcondition: { kind: "selector", selector: "#done" } } }, undefined, { sessionManager: { getSessionId: () => UUID_A } });
    expect(result.isError).toBe(false);
    expect(result.details.automation).toMatchObject({ status: "verified", mode: "shared", targetId: "B" });
    expect(result.content[0].text.startsWith("[automation verified]")).toBe(true);
  });
});
