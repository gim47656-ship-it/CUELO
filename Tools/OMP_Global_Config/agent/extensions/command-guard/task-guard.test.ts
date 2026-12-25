import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BroadcastChannel } from "node:worker_threads";

import {
  bindSpawnAliases,
  bindTaskGuardSession,
  buildOwnershipReport,
  CANCEL_REFUND_LIMIT,
  claimSharedWriters,
  createEgoLiteProbe,
  createLinuxEgoProbe,
  createOwnershipState,
  createTaskGuardState,
  createWriterClaimState,
  decideOwnerWrite,
  diffTreeSnapshots,
  getTaskGuardUsage,
  hasUnreportedChildren,
  isPathOwned,
  matchBlockedEvalModelBridge,
  matchRelayBrowserOpen,
  matchUserEgoAppCdp,
  noteOwnershipWrites,
  noteUserRedirect,
  OWNERSHIP_MAIN_WRITER,
  parseOwnedPaths,
  readCancelledChildIds,
  readGuardField,
  readSettledTaskIds,
  readSpawnProgress,
  registerSpawnedMakers,
  releaseCancelledSpawns,
  reportOwnedChildren,
  reserveTaskCall,
  reservedMakers,
  resetTaskGuardState,
  settleSharedWriters,
  settleTaskCall,
  stripScopePrefix,
  TASK_BUDGET_LIMITS,
  type OwnershipOutsideRow,
  type RunningTaskJob,
  type TaskGuardDecision,
  type TaskGuardState,
  type TreeSnapshot,
  type WriterClaimState,
  unbindTaskGuardSession,
  unreportedOwnedChildIds,
} from "./task-guard";

function brief(overrides: Partial<Record<string, string>> = {}): string {
  const values = {
    WORK_CLASS: "feature",
    PURPOSE: "primary",
    BLOCKS_PRIMARY: "yes",
    PRIMARY_DELIVERABLE: "Arena에서 A/B 토론을 실행할 수 있다",
    OWNED_PATHS: "agent/extensions/command-guard/",
    ...overrides,
  };
  const finding = values.FINDING_ID ? `\nFINDING_ID: ${values.FINDING_ID}` : "";
  const owned = values.OWNED_PATHS ? `\nOWNED_PATHS: ${values.OWNED_PATHS}` : "";
  return `TASK_GUARD:\nWORK_CLASS: ${values.WORK_CLASS}\nPURPOSE: ${values.PURPOSE}\nBLOCKS_PRIMARY: ${values.BLOCKS_PRIMARY}\nPRIMARY_DELIVERABLE: ${values.PRIMARY_DELIVERABLE}${owned}${finding}\n\nImplement the requested slice.`;
}

function flat(agent: string, task: string) {
  return { agent, task };
}

/** 트리 스냅샷 테스트용 plain data. 실제 git 호출은 여기서 만들지 않는다. */
function snap(entries: Array<[string, string | undefined]>): TreeSnapshot {
  return new Map(entries);
}

/** 실제 async spawn 결과처럼 progress 행과 registry의 task job으로 tasks[] index에 canonical id를 묶는다. */
function settleSpawned(state: TaskGuardState, toolCallId: string, ids: readonly string[]): void {
  const startTime = Date.now();
  settleTaskCall(state, toolCallId, {
    executed: true,
    isError: false,
    details: { progress: ids.map((id, index) => ({ index, id, status: "pending" })), async: { jobId: ids[0] } },
    registry: ids.map((id) => ({ id, agentId: id, startTime })),
  });
}

/** primary Maker 한도를 spawn된 named child로 정확히 채우고 그 이름을 순서대로 돌려준다. */
function fillPrimaryMakers(state: TaskGuardState): string[] {
  const names: string[] = [];
  for (let index = 0; index < TASK_BUDGET_LIMITS.primaryMaker; index += 1) {
    const name = `Filler${index}`;
    const spawn = { tasks: [{ agent: "maker", name, task: brief() }] };
    expect(reserveTaskCall(state, `fill-${index}`, spawn).ok).toBe(true);
    settleSpawned(state, `fill-${index}`, [name]);
    names.push(name);
  }
  return names;
}

/** lock을 확립하는 첫 child. 이후 항목은 lock에서 파생할 수 있다. */
function lockedState(): TaskGuardState {
  const state = createTaskGuardState();
  expect(reserveTaskCall(state, "lock", flat("maker", brief())).ok).toBe(true);
  return state;
}

describe("ordered task steps", () => {
  test("canonicalizes first-step and legacy briefs in place within a mixed batch", () => {
    const start = "TASK_GUARD:\nWORK_CLASS: maint\nOWNED_PATHS: a.ts\nTASK_TITLE: 발주 시험\n\nInspect first.";
    const followup = "  Run the check.\r\nReport results.  ";
    const legacy = "TASK_GUARD:\nOWNED_PATHS: b.ts\n\nFix the docs.";
    const state = createTaskGuardState();
    const input = { context: "shared", tasks: [{ name: "Stepped", steps: [start, followup] }, { name: "Legacy", task: legacy }] };
    const result = reserveTaskCall(state, "mixed", input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const tasks = result.input?.tasks as Record<string, unknown>[];
    expect(tasks[0]).toMatchObject({ name: "Stepped", agent: "maker", steps: [expect.stringContaining("WORK_CLASS: maintenance"), followup] });
    expect(tasks[0]).not.toHaveProperty("task");
    expect(tasks[1]).toMatchObject({ name: "Legacy", agent: "maker", task: expect.stringContaining("PRIMARY_DELIVERABLE: 발주 시험") });
    expect(tasks[1]).not.toHaveProperty("steps");
    expect(input.tasks[0]?.steps).toEqual([start, followup]);
    expect(getTaskGuardUsage(state).total).toBe(2);
    expect(reserveTaskCall(createTaskGuardState(), "single", { steps: [brief()] }).ok).toBe(true);
  });

  test("step two cannot supply ownership, and malformed shapes consume no budget", () => {
    const state = createTaskGuardState();
    const noGuard = reserveTaskCall(state, "late", { name: "LateGuard", steps: ["Inspect first", brief()] });
    expect(noGuard).toMatchObject({ ok: false, reason: expect.stringContaining("OWNED_PATHS") });
    for (const item of [{ steps: [] }, { steps: [brief(), " "] }, { steps: [brief(), 7] }, { task: brief(), steps: ["verify"] }]) {
      for (const input of [item, { tasks: [item] }, { ...item, tasks: [{ task: brief() }] }]) {
        const state = createTaskGuardState();
        const decision = reserveTaskCall(state, "steps", input);
        expect(decision.ok).toBe(false);
        if (!decision.ok) expect(decision.reason).toContain("steps");
        expect(getTaskGuardUsage(state)).toEqual({ primaryMaker: 0, reworkMaker: 0, total: 0 });
      }
    }
  });
});

describe("dispatch rejection repair blocks", () => {
  test("alias children and missing ownership still reject with usable correction snippets and no budget consumption", () => {
    for (const [input, snippet] of [
      [flat("seance", brief()), '"agent": "maker"'],
      [flat("maker", brief({ OWNED_PATHS: "" })), "OWNED_PATHS: <cwd 상대경로, 콤마 구분>"],
    ] as const) {
      const state = createTaskGuardState();
      const result = reserveTaskCall(state, "rejected", input);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain(snippet);
      expect(getTaskGuardUsage(state).total).toBe(0);
    }
  });
});

describe("TaskBudget", () => {
  test("static 누적 한도는 8-slot 두 primary wave와 한 rework·cancel wave를 허용한다", () => {
    expect(TASK_BUDGET_LIMITS).toEqual({
      primaryMaker: 16,
      reworkMaker: 8,
      total: 24,
    });
    expect(CANCEL_REFUND_LIMIT).toBe(8);
  });

  test("8-item primary batch 두 번은 통과하고 17번째는 거부한다", () => {
    const state = createTaskGuardState();
    const wave = () => ({
      tasks: Array.from({ length: 8 }, () => ({ agent: "maker", task: brief() })),
    });

    expect(reserveTaskCall(state, "wave-1", wave()).ok).toBe(true);
    expect(reserveTaskCall(state, "wave-2", wave()).ok).toBe(true);
    expect(getTaskGuardUsage(state)).toEqual({
      primaryMaker: 16,
      reworkMaker: 0,
      total: 16,
    });

    const over = reserveTaskCall(state, "over", flat("maker", brief()));
    expect(over.ok).toBe(false);
    if (!over.ok) {
      expect(over.reason).toContain("primary Maker");
      expect(over.reason).toContain("current=16 requested=1 next=17 limit=16");
    }
  });

  test("한도 초과 batch는 current/requested/next/limit를 알리고 usage를 소비하지 않는다", () => {
    const state = createTaskGuardState();
    for (let index = 0; index < 13; index += 1) {
      expect(reserveTaskCall(state, `fill-${index}`, flat("maker", brief())).ok).toBe(true);
    }
    const rejected = reserveTaskCall(state, "batch-over", {
      tasks: Array.from({ length: 4 }, () => ({ agent: "maker", task: brief() })),
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.reason).toContain("current=13 requested=4 next=17 limit=16");
    }
    expect(getTaskGuardUsage(state)).toEqual({
      primaryMaker: 13,
      reworkMaker: 0,
      total: 13,
    });

    const remaining = reserveTaskCall(state, "remaining", {
      tasks: Array.from({ length: 3 }, () => ({ agent: "maker", task: brief() })),
    });
    expect(remaining.ok).toBe(true);
    expect(getTaskGuardUsage(state).primaryMaker).toBe(16);
  });

  test("full 8-item rework batch는 통과하고 9번째는 거부한다", () => {
    const state = createTaskGuardState();
    const rework = brief({ PURPOSE: "rework", FINDING_ID: "F-17" });
    expect(
      reserveTaskCall(state, "rework-wave", {
        tasks: Array.from({ length: 8 }, () => ({ agent: "maker", task: rework })),
      }).ok,
    ).toBe(true);
    expect(getTaskGuardUsage(state)).toEqual({
      primaryMaker: 0,
      reworkMaker: 8,
      total: 8,
    });

    const over = reserveTaskCall(state, "rework-over", flat("maker", rework));
    expect(over.ok).toBe(false);
    if (!over.ok) {
      expect(over.reason).toContain("rework Maker");
      expect(over.reason).toContain("current=8 requested=1 next=9 limit=8");
    }
  });

  test("primary 16과 rework 8을 합친 total 24 위 spawn은 거부한다", () => {
    const state = createTaskGuardState();
    fillPrimaryMakers(state);
    const rework = brief({ PURPOSE: "rework", FINDING_ID: "F-17" });
    expect(
      reserveTaskCall(state, "rework-wave", {
        tasks: Array.from({ length: 8 }, () => ({ agent: "maker", task: rework })),
      }).ok,
    ).toBe(true);
    expect(getTaskGuardUsage(state)).toEqual({
      primaryMaker: 16,
      reworkMaker: 8,
      total: 24,
    });

    const over = reserveTaskCall(state, "total-over", flat("maker", rework));
    expect(over.ok).toBe(false);
    if (!over.ok) {
      expect(over.reason).toContain("총 child spawn");
      expect(over.reason).toContain("current=24 requested=1 next=25 limit=24");
    }
    expect(getTaskGuardUsage(state).total).toBe(24);
  });

  test("rework Maker는 FINDING_ID가 있어야 한다", () => {
    const state = createTaskGuardState();
    const missing = reserveTaskCall(state, "1", flat("maker", brief({ PURPOSE: "rework" })));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toMatch(/FINDING_ID/);
    expect(getTaskGuardUsage(state).total).toBe(0);
  });
});

describe("SideQuestGuard", () => {
  test("primary deliverable을 진전시키지 않는 child는 차단한다", () => {
    const state = createTaskGuardState();
    const decision = reserveTaskCall(
      state,
      "1",
      flat("maker", brief({ BLOCKS_PRIMARY: "no" })),
    );
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.reason).toMatch(/SideQuestGuard/);
    expect(getTaskGuardUsage(state).total).toBe(0);
  });

  test("additional deliverables count against the same budget", () => {
    const state = lockedState();
    for (const [label, drift] of [
      ["WORK_CLASS", brief({ WORK_CLASS: "diagnostic" })],
      ["PRIMARY_DELIVERABLE", brief({ PRIMARY_DELIVERABLE: "관측 로그를 정리한다" })],
    ] as const) {
      const decision = reserveTaskCall(state, `drift-${label}`, flat("maker", drift));
      expect(decision.ok).toBe(true);
    }
    expect(getTaskGuardUsage(state).primaryMaker).toBe(3);
  });

  test("lock 없는 첫 child의 미기재와 폐지된 역할을 차단한다", () => {
    const state = createTaskGuardState();
    // No title/name is available as a fallback in this malformed input.
    const missing = reserveTaskCall(state, "1", flat("maker", "Do the work"));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toMatch(/PRIMARY_DELIVERABLE/);

    const unknown = reserveTaskCall(state, "2", flat("scout", brief()));
    expect(unknown.ok).toBe(false);
  });

  test("batch 중 하나라도 side quest면 전체 호출을 거부하고 budget을 소비하지 않는다", () => {
    const state = createTaskGuardState();
    const decision = reserveTaskCall(state, "1", {
      tasks: [
        { agent: "maker", task: brief() },
        { agent: "maker", task: brief({ BLOCKS_PRIMARY: "no" }) },
      ],
    });
    expect(decision.ok).toBe(false);
    expect(getTaskGuardUsage(state)).toEqual({
      primaryMaker: 0,
      reworkMaker: 0,
      total: 0,
    });
  });

  test("tool_result 없이 끝난 호출은 선점한 budget을 되돌린다", () => {
    const state = createTaskGuardState();
    expect(reserveTaskCall(state, "1", flat("maker", brief())).ok).toBe(true);
    settleTaskCall(state, "1", { executed: false, isError: true, details: {} });
    expect(getTaskGuardUsage(state).total).toBe(0);
    expect(reserveTaskCall(state, "2", flat("maker", brief())).ok).toBe(true);
  });
});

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

  test("eval 안의 Main 게이트 도구 호출은 직접 호출 안내와 함께 차단한다", () => {
    const blocked = [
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
    for (const code of blocked) {
      for (const language of ["py", "js"] as const) {
        const reason = matchBlockedEvalModelBridge({ language, code });
        expect(reason).toMatch(/EvalGateGuard/);
        expect(reason).toMatch(/직접 호출/);
        expect(matchBlockedEvalModelBridge({ language, code, timeout: 0 })).toBeUndefined();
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
      expect(matchBlockedEvalModelBridge({ language: "py", code })).toBeUndefined();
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
});

describe("UserEgoAppGuard", () => {
  const userPort = () => "35219\n";

  test("사용자 ego 앱의 포트 파일을 읽거나 지금 그 포트로 접속하는 명령을 막는다", () => {
    const blocked = [
      "cat ~/.local/share/ego-lite-gui/chromium-profile/DevToolsActivePort",
      'p = open(os.path.expanduser("~/.local/share/ego-lite-gui/chromium-profile/DevToolsActivePort")).read()',
      'const file = join(homedir(), ".local/share/ego-lite-gui", "chromium-profile", "DevToolsActivePort");',
      "curl -s http://127.0.0.1:35219/json/version",
      'const ws = new WebSocket("ws://localhost:35219/devtools/browser/abc");',
      "chromium --remote-debugging-address=[::1]:35219",
      "import socket; socket.create_connection(('127.0.0.1', 35219))",
      'await fetch(new URL("/json", `http://localhost:${35219}`));',
      'const conn = { host: "127.0.0.1", port: 35219 };',
    ];
    for (const text of blocked) {
      const reason = matchUserEgoAppCdp(text, userPort);
      expect(reason).toMatch(/UserEgoAppGuard/);
      expect(reason).toMatch(/`ego_browser`/);
    }
  });

  test("ego_browser CDP, 다른 포트, 임시 프로필 사본, 프로필 파일 복사는 막지 않는다", () => {
    const allowed = [
      "curl -s http://127.0.0.1:32899/json/version",
      "curl -s http://127.0.0.1:352190/json",
      "curl -s http://127.0.0.1:3521/json",
      'const [port] = (await readFile(join(profileDir, "DevToolsActivePort"), "utf8")).split("\\n");',
      "cp ~/.local/share/ego-lite-gui/chromium-profile/Default/Cookies /tmp/copy.db",
      "echo 35219",
    ];
    for (const text of allowed) expect(matchUserEgoAppCdp(text, userPort)).toBeUndefined();
  });

  test("사용자 앱 포트를 모르면 포트 접속은 판정하지 않고 포트 파일 경로만 막는다", () => {
    const noApp = () => undefined;
    expect(matchUserEgoAppCdp("curl -s http://127.0.0.1:35219/json", noApp)).toBeUndefined();
    expect(matchUserEgoAppCdp("cat ~/.local/share/ego-lite-gui/chromium-profile/DevToolsActivePort", noApp)).toMatch(/UserEgoAppGuard/);
    expect(matchUserEgoAppCdp(undefined, userPort)).toBeUndefined();
  });
});

describe("취소 환불", () => {
  // `write proc://<id>/kill` 결과: details.proc = executeCancel details(`cancelled[]`는 id·status).
  const killDetails = (...outcomes: Array<[string, string]>) => ({
    proc: { op: "cancel", jobs: [], cancelled: outcomes.map(([id, status]) => ({ id, status })) },
  });

  test("proc kill 결과에서 런타임이 cancelled로 확인한 id만 읽는다", () => {
    expect(
      readCancelledChildIds(killDetails(["LiveServer", "cancelled"], ["Done", "already_completed"], ["Foreign", "not_found"])),
    ).toEqual(["LiveServer"]);
    expect(readCancelledChildIds({ proc: { action: "stop", daemon: {} } })).toEqual([]);
    expect(readCancelledChildIds(undefined)).toEqual([]);
  });

  test("취소가 확인된 named child의 슬롯은 다시 쓸 수 있다", () => {
    const state = createTaskGuardState();
    const names = fillPrimaryMakers(state);
    expect(reserveTaskCall(state, "over", flat("maker", brief())).ok).toBe(false);

    const cancelled = names.slice(0, CANCEL_REFUND_LIMIT);
    expect(
      releaseCancelledSpawns(
        state,
        readCancelledChildIds(killDetails(...cancelled.map((name): [string, string] => [name, "cancelled"]))),
      ),
    ).toBe(CANCEL_REFUND_LIMIT);
    const remaining = TASK_BUDGET_LIMITS.primaryMaker - CANCEL_REFUND_LIMIT;
    expect(getTaskGuardUsage(state)).toEqual({
      primaryMaker: remaining,
      reworkMaker: 0,
      total: remaining,
    });
    expect(reserveTaskCall(state, "after", flat("maker", brief())).ok).toBe(true);
  });

  test("이름 없는 spawn과 취소되지 않은 job은 환불하지 않는다", () => {
    const state = createTaskGuardState();
    expect(reserveTaskCall(state, "1", flat("maker", brief())).ok).toBe(true);
    settleSpawned(state, "1", ["QuietOtter"]);
    expect(releaseCancelledSpawns(state, ["QuietOtter", "Unknown"])).toBe(0);
    expect(getTaskGuardUsage(state).primaryMaker).toBe(1);
  });

  test("full 8-slot refund는 모두 재사용할 수 있고 9번째 refund는 허용하지 않는다", () => {
    const state = createTaskGuardState();
    const named = (name: string) => ({ tasks: [{ agent: "maker", name, task: brief() }] });
    const names = fillPrimaryMakers(state);
    const cancelled = names.slice(0, CANCEL_REFUND_LIMIT);
    expect(releaseCancelledSpawns(state, cancelled)).toBe(8);

    const refilled = cancelled.map((name) => `${name}-again`);
    refilled.forEach((name, index) => {
      expect(reserveTaskCall(state, `refill-${index}`, named(name)).ok).toBe(true);
      settleSpawned(state, `refill-${index}`, [name]);
    });
    expect(getTaskGuardUsage(state)).toEqual({
      primaryMaker: 16,
      reworkMaker: 0,
      total: 16,
    });
    expect(releaseCancelledSpawns(state, [refilled[0]!])).toBe(0);
    expect(getTaskGuardUsage(state).primaryMaker).toBe(16);
    expect(reserveTaskCall(state, "over", named("Extra")).ok).toBe(false);
  });
});

describe("호출·child 단위 정산", () => {
  const named = (name: string, task = brief()) => ({ tasks: [{ agent: "maker", name, task }] });
  const pair = () => ({
    tasks: [
      { agent: "maker", name: "Fix", task: brief({ OWNED_PATHS: "src/a.ts" }) },
      { agent: "maker", name: "Fix", task: brief({ OWNED_PATHS: "src/b.ts" }) },
    ],
  });
  const noResultEnd = { executed: false, isError: true, details: {} } as const;

  test("실행 전에 끝난 호출은 그 호출 예약만 풀어 16번 거절 뒤에도 primary를 발주하고 다른 호출은 남긴다", () => {
    const state = createTaskGuardState();
    expect(reserveTaskCall(state, "bravo", named("Bravo")).ok).toBe(true);
    for (let index = 0; index < 16; index += 1) {
      expect(reserveTaskCall(state, `denied-${index}`, named("Fix")).ok).toBe(true);
      expect(settleTaskCall(state, `denied-${index}`, noResultEnd)?.released).toEqual([0]);
      expect(settleTaskCall(state, `denied-${index}`, noResultEnd)?.released).toEqual([]);
    }
    expect(getTaskGuardUsage(state).total).toBe(1);
    expect(reservedMakers(state, "bravo")?.map((maker) => maker.name)).toEqual(["Bravo"]);
    for (let index = 0; index < 15; index += 1) {
      expect(reserveTaskCall(state, `after-${index}`, named(`After${index}`)).ok).toBe(true);
    }
    expect(reserveTaskCall(state, "over", named("Over")).ok).toBe(false);
  });

  test("부분 spawn은 registry에 등록된 child만 남기고, registry를 못 읽으면 둘 다 유지한다", () => {
    const partial = {
      executed: true,
      isError: false,
      details: { progress: [{ index: 0, id: "Fix", status: "pending" }, { index: 1, id: "Fix-2", status: "failed" }] },
    } as const;
    const state = createTaskGuardState();
    expect(reserveTaskCall(state, "call", pair()).ok).toBe(true);
    expect(
      settleTaskCall(state, "call", { ...partial, registry: [{ id: "Fix", agentId: "Fix", startTime: Date.now() }] })
        ?.released,
    ).toEqual([1]);
    expect(getTaskGuardUsage(state).total).toBe(1);
    // 시작한 child는 뒤따르는 오류 end나 중복 결과로 해제하지 않는다.
    settleTaskCall(state, "call", noResultEnd);
    settleTaskCall(state, "call", { executed: true, isError: true, details: undefined, registry: [] });
    expect(getTaskGuardUsage(state).total).toBe(1);

    const unknown = createTaskGuardState();
    expect(reserveTaskCall(unknown, "call", pair()).ok).toBe(true);
    expect(settleTaskCall(unknown, "call", partial)?.released).toEqual([]);
    expect(getTaskGuardUsage(unknown).total).toBe(2);
  });

  test("결과가 child 없음을 보이면 해제하고, receipt를 잃은 실행 오류는 묶이지 않은 새 job이 없을 때만 해제한다", () => {
    type Outcome = Parameters<typeof settleTaskCall>[2];
    // job 시각을 실제 예약 시각에서 만들어야 실행 지연과 무관하게 '예약 이후 job'이 된다.
    const settleOne = (outcome: Outcome | ((reservedAt: number) => Outcome)) => {
      const state = createTaskGuardState();
      expect(reserveTaskCall(state, "call", named("Fix")).ok).toBe(true);
      const reservedAt = state.reservations.get("call")!.reservedAt;
      settleTaskCall(state, "call", typeof outcome === "function" ? outcome(reservedAt) : outcome);
      return getTaskGuardUsage(state).total;
    };
    // 모드 오류·전부 등록 실패는 isError 없이 child 기록이 빈 details를 돌려준다.
    expect(settleOne({ executed: true, isError: false, details: { results: [] }, registry: [] })).toBe(0);
    expect(settleOne({ executed: true, isError: true, details: undefined, registry: [] })).toBe(0);
    const lateJob = (reservedAt: number) => [{ id: "Fix", agentId: "Fix", startTime: reservedAt + 1 }];
    expect(
      settleOne((reservedAt) => ({ executed: true, isError: true, details: undefined, registry: lateJob(reservedAt) })),
    ).toBe(1);
    expect(settleOne({ executed: true, isError: true, details: undefined })).toBe(1);
  });

  test("결과 없는 end 뒤 늦은 spawn 증거는 다시 과금하고, 환불된 child는 다시 과금하지 않는다", () => {
    const state = createTaskGuardState();
    expect(reserveTaskCall(state, "late", named("Fix")).ok).toBe(true);
    settleTaskCall(state, "late", noResultEnd);
    expect(getTaskGuardUsage(state).total).toBe(0);
    const running = { executed: true, isError: false, details: { progress: [{ index: 0, id: "Fix", status: "running" }] } };
    expect(settleTaskCall(state, "late", running)?.recharged).toEqual([0]);
    expect(getTaskGuardUsage(state).total).toBe(1);
    expect(releaseCancelledSpawns(state, ["Fix"])).toBe(1);
    expect(settleTaskCall(state, "late", running)?.recharged).toEqual([]);
    expect(releaseCancelledSpawns(state, ["Fix"])).toBe(0);
    expect(getTaskGuardUsage(state)).toEqual({ primaryMaker: 0, reworkMaker: 0, total: 0 });
    expect(state.refunded).toBe(1);
  });

  test("같은 이름 child는 canonical id로 정확한 종류만 한 번씩 환불한다", () => {
    const state = createTaskGuardState();
    expect(reserveTaskCall(state, "primary", named("Fix")).ok).toBe(true);
    settleSpawned(state, "primary", ["Fix"]);
    const rework = brief({ PURPOSE: "rework", FINDING_ID: "F-19" });
    expect(reserveTaskCall(state, "rework", named("Fix", rework)).ok).toBe(true);
    settleSpawned(state, "rework", ["Fix-2"]);
    expect(getTaskGuardUsage(state)).toEqual({ primaryMaker: 1, reworkMaker: 1, total: 2 });

    expect(releaseCancelledSpawns(state, ["Fix-2"])).toBe(1);
    expect(getTaskGuardUsage(state)).toEqual({ primaryMaker: 1, reworkMaker: 0, total: 1 });
    expect(releaseCancelledSpawns(state, ["Fix-2"])).toBe(0);
    expect(releaseCancelledSpawns(state, ["Fix"])).toBe(1);
    expect(getTaskGuardUsage(state).total).toBe(0);

    // 새 요청의 첫 child가 Fix-3이면 표시 이름 Fix로는 환불하지 않는다.
    const next = createTaskGuardState();
    expect(reserveTaskCall(next, "call", named("Fix")).ok).toBe(true);
    settleSpawned(next, "call", ["Fix-3"]);
    expect(releaseCancelledSpawns(next, ["Fix"])).toBe(0);
    expect(releaseCancelledSpawns(next, ["Fix-3"])).toBe(1);
  });

  test("job id가 충돌해 agent id와 다르면 receipt의 agentUrlId로 실제 child를 찾는다", () => {
    const receipt = {
      proc: {
        op: "cancel",
        jobs: [
          { id: "Fix-2", type: "task", status: "cancelled", agentUrlId: "Fix" },
          { id: "Server", type: "bash", status: "cancelled" },
        ],
        cancelled: [
          { id: "Fix-2", status: "cancelled" },
          { id: "Server", status: "cancelled" },
        ],
      },
    };
    expect(readCancelledChildIds(receipt)).toEqual(["Fix"]);
    const state = createTaskGuardState();
    expect(reserveTaskCall(state, "call", pair()).ok).toBe(true);
    settleSpawned(state, "call", ["Fix", "Fix-2"]);
    expect(releaseCancelledSpawns(state, readCancelledChildIds(receipt))).toBe(1);
    expect(releaseCancelledSpawns(state, ["Fix-2"])).toBe(1);
    expect(releaseCancelledSpawns(state, ["Fix"])).toBe(0);
  });
});

describe("사용자 redirect", () => {
  test("사람이 방향을 바꾸면 deliverable lock만 풀고 budget은 유지한다", () => {
    const state = createTaskGuardState();
    expect(reserveTaskCall(state, "1", flat("maker", brief())).ok).toBe(true);

    const redirected = brief({ PRIMARY_DELIVERABLE: "Run X-Ray 화면" });
    const drift = reserveTaskCall(state, "2", flat("maker", redirected));
    expect(drift.ok).toBe(true);

    expect(noteUserRedirect(state)).toBe(true);
    // Both dispatches remain charged after redirect.
    for (let index = 2; index < TASK_BUDGET_LIMITS.primaryMaker; index += 1) {
      expect(reserveTaskCall(state, `r${index}`, flat("maker", redirected)).ok).toBe(true);
    }
    expect(getTaskGuardUsage(state).primaryMaker).toBe(TASK_BUDGET_LIMITS.primaryMaker);

    const overBudget = reserveTaskCall(state, "over", flat("maker", redirected));
    expect(overBudget.ok).toBe(false);
  });
});

describe("OWNED_PATHS", () => {
  test("maker spawn은 OWNED_PATHS가 없으면 거부한다", () => {
    const state = createTaskGuardState();
    const missing = reserveTaskCall(state, "1", flat("maker", brief({ OWNED_PATHS: "" })));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toMatch(/OWNED_PATHS/);
    expect(getTaskGuardUsage(state).total).toBe(0);
  });

  test("비운 OWNED_PATHS 값 다음 줄의 필드를 소유 경로로 읽지 않는다", () => {
    const state = createTaskGuardState();
    const task = "TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Arena 토론 실행\nOWNED_PATHS:\nFINDING_ID: F-1\n\n지적을 고쳐라.";
    const decision = reserveTaskCall(state, "empty-owned", flat("maker", task));
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.reason).toMatch(/OWNED_PATHS가 필요/);
    expect(getTaskGuardUsage(state).total).toBe(0);
  });

  test("비운 PRIMARY_DELIVERABLE 값 다음 줄을 완료물로 잠그지 않는다", () => {
    const state = createTaskGuardState();
    const task = "TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE:\nOWNED_PATHS: src/a.ts\n\n보고서를 만든다.";
    const decision = reserveTaskCall(state, "empty-deliverable", flat("maker", task));
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.reason).toMatch(/PRIMARY_DELIVERABLE이 비어/);
    expect(state.lock).toBeUndefined();
    expect(getTaskGuardUsage(state).total).toBe(0);
  });

  test("같은 줄의 값은 공백 종류와 줄바꿈 형식에 관계없이 읽고 줄은 넘지 않는다", () => {
    expect(readGuardField("\u00a0OWNED_PATHS\u00a0:\u00a0src/a.ts\u00a0", "OWNED_PATHS")).toBe("src/a.ts");
    expect(readGuardField("\tOWNED_PATHS:\tsrc/a.ts  ", "OWNED_PATHS")).toBe("src/a.ts");
    expect(readGuardField("WORK_CLASS: feature\r\nOWNED_PATHS: src/a.ts\r\nFINDING_ID: F-1", "OWNED_PATHS")).toBe("src/a.ts");
    expect(readGuardField("OWNED_PATHS:   \r\nFINDING_ID: F-1", "OWNED_PATHS")).toBeUndefined();
  });

  test("콤마로 나눈 소유 경로를 maker 항목별로 남긴다", () => {
    const state = createTaskGuardState();
    const decision = reserveTaskCall(state, "1", {
      tasks: [
        { agent: "maker", name: "First", task: brief({ OWNED_PATHS: "x/" }) },
        { agent: "maker", name: "Guard", task: brief({ OWNED_PATHS: "a/b/, c.txt" }) },
        { agent: "maker", task: brief({ OWNED_PATHS: "." }) },
      ],
    });
    expect(decision.ok).toBe(true);
    // 이름 없는 항목에는 name 키가 없고, index는 전체 tasks[] 기준을 유지한다.
    expect(reservedMakers(state, "1")).toEqual([
      { name: "First", index: 0, ownedPaths: ["x/"] },
      { name: "Guard", index: 1, ownedPaths: ["a/b/", "c.txt"] },
      { index: 2, ownedPaths: ["."] },
    ]);
  });

  test("빈 항목과 앞뒤 공백은 버리고 선행 ./는 떼어낸다", () => {
    expect(parseOwnedPaths(" a/b/ , c.txt ,, ")).toEqual(["a/b/", "c.txt"]);
    expect(parseOwnedPaths("./a/b/, ./c.txt")).toEqual(["a/b/", "c.txt"]);
    expect(parseOwnedPaths(undefined)).toEqual([]);
  });

  test("parent segments normalize inside cwd and cwd aliases retain whole-tree ownership", () => {
    expect(parseOwnedPaths("src/.., src/../lib/, src/../a.ts")).toEqual([".", "lib/", "a.ts"]);
    expect(isPathOwned(["src/.."], "any/file.ts")).toBe(true);
    expect(isPathOwned(["src/../lib/"], "lib/a.ts")).toBe(true);
    expect(isPathOwned(["lib/"], "src/../lib/a.ts")).toBe(true);
    const state = createWriterClaimState();
    claimSharedWriters(state, "parent", [{ name: "Alpha", index: 0, ownedPaths: ["src/../lib/"] }]);
    expect(decideOwnerWrite({ cwd: "/repo", state, running: () => [] }, "Beta", ["src/../lib/a.ts"])?.conflict)
      .toEqual({ owner: "Alpha", path: "lib/a.ts" });
    const guard = createTaskGuardState();
    expect(reserveTaskCall(guard, "cwd", flat("maker", brief({ OWNED_PATHS: "src/.." }))).ok).toBe(true);
    expect(reservedMakers(guard, "cwd")[0]?.ownedPaths).toEqual(["."]);
  });

  test("terminal parent and dot segments retain directory ownership", () => {
    expect(parseOwnedPaths("lib/sub/.., lib/sub/../a.ts, lib/., lib/sub/../")).toEqual(["lib/", "lib/a.ts", "lib/", "lib/"]);
    expect(isPathOwned(["lib/sub/.."], "lib/a.ts")).toBe(true);
    const state = createWriterClaimState();
    claimSharedWriters(state, "directory", [{ name: "Alpha", index: 0, ownedPaths: ["lib/sub/.."] }]);
    expect(decideOwnerWrite({ cwd: "/repo", state, running: () => [] }, "Beta", ["lib/a.ts"])?.conflict)
      .toEqual({ owner: "Alpha", path: "lib/a.ts" });
  });

  test("반복 구분자와 내부 .는 한 표기로 접고 isPathOwned도 같은 소유로 본다", () => {
    expect(parseOwnedPaths("src//view.ts, src/./view.ts, a//b/, .")).toEqual(["src/view.ts", "src/view.ts", "a/b/", "."]);
    expect(isPathOwned(["src//view.ts"], "src/view.ts")).toBe(true);
    expect(isPathOwned(["src/view.ts"], "src/./view.ts")).toBe(true);
    expect(isPathOwned(["a//b/"], "a/b/c.ts")).toBe(true);
    expect(isPathOwned(["a//b"], "a/b/c.ts")).toBe(false);
    const state = createTaskGuardState();
    for (const escaping of ["a/./../../x", "//etc/x", "./../x", "/", "//", "\\", "/./", "C:\\", "C:/.", "C:/./.", "C:\\."]) {
      expect(reserveTaskCall(state, escaping, flat("maker", brief({ OWNED_PATHS: escaping }))).ok).toBe(false);
    }
  });

  test("절대경로 OWNED_PATHS는 거부한다", () => {
    const state = createTaskGuardState();
    for (const absolute of ["C:\\proj\\a/", "/etc/x", "\\\\server\\share\\a"]) {
      const decision = reserveTaskCall(state, absolute, flat("maker", brief({ OWNED_PATHS: absolute })));
      expect(decision.ok).toBe(false);
      if (!decision.ok) expect(decision.reason).toMatch(/절대경로/);
    }
    expect(getTaskGuardUsage(state).total).toBe(0);
  });

  test("cwd 밖을 가리키는 `..` 표기는 거부한다", () => {
    const state = createTaskGuardState();
    for (const escaping of ["../x.txt", "..", "..\\x.txt", "a/../../x", "../src/../x"]) {
      const decision = reserveTaskCall(state, escaping, flat("maker", brief({ OWNED_PATHS: escaping })));
      expect(decision.ok).toBe(false);
      if (!decision.ok) expect(decision.reason).toMatch(/OWNED_PATHS/);
    }
    // cwd 안에 머무는 표기는 계속 허용한다.
    expect(
      reserveTaskCall(state, "ok", flat("maker", brief({ OWNED_PATHS: "sub/dir/, c.txt, a/../b.txt" }))).ok,
    ).toBe(true);
  });
});

describe("완료 스냅샷 접두사 처리", () => {
  test("cwd→root 접두사를 대소문자 무시로 떼어낸다", () => {
    expect(stripScopePrefix("Tools/App/src/a.ts", "Tools/App/")).toBe("src/a.ts");
    // show-prefix와 status 경로의 케이싱이 어긋나도 같은 경로로 본다.
    expect(stripScopePrefix("tools/app/src/a.ts", "Tools/App/")).toBe("src/a.ts");
    expect(stripScopePrefix("Tools/App/src/a.ts", "tools/app/")).toBe("src/a.ts");
    expect(stripScopePrefix("Tools\\App\\src\\a.ts", "Tools/App/")).toBe("src/a.ts");
    // 저장소 root가 세션이면 접두사가 없다.
    expect(stripScopePrefix("src/a.ts", "")).toBe("src/a.ts");
  });

  test("접두사가 맞지 않으면 항목을 버리지 않고 undefined를 돌린다", () => {
    expect(stripScopePrefix("Other/src/a.ts", "Tools/App/")).toBeUndefined();
    expect(stripScopePrefix("Tools/Other/a.ts", "Tools/App/")).toBeUndefined();
    expect(stripScopePrefix("Tools/App", "Tools/App/")).toBeUndefined();
  });
});

describe("소유 경로 판정", () => {
  test("디렉터리 prefix·정확한 파일·`.` 의미를 구분한다", () => {
    expect(isPathOwned(["evals/"], "evals/cases/a.json")).toBe(true);
    expect(isPathOwned(["evals/"], "evals2/x.json")).toBe(false);
    expect(isPathOwned(["evals/x.json"], "evals/x.json")).toBe(true);
    expect(isPathOwned(["evals/x.json"], "evals/x.json.bak")).toBe(false);
    expect(isPathOwned(["evals"], "evals/x.json")).toBe(false);
    expect(isPathOwned(["."], "any/where.txt")).toBe(true);
    expect(isPathOwned(["evals/x.json"], "EVALS\\X.JSON")).toBe(true);
  });
});

describe("OwnershipGuard 보고 줄", () => {
  test("계약 형식대로 만들고 공백·콤마를 이스케이프한다", () => {
    expect(
      buildOwnershipReport({
        child: "Maker A",
        ownedPaths: ["src/", "a,b.txt"],
        changedPaths: ["src/a.ts", "outside/x y.json"],
        concurrent: ["Other,One"],
      }),
    ).toBe(
      "[OwnershipGuard] child=Maker%20A owned=src/,a%2Cb.txt outside=outside/x%20y.json concurrent=Other%2COne",
    );
  });

  test("소유 밖 변경이 없으면 none, 판정할 수 없으면 unobserved다", () => {
    expect(
      buildOwnershipReport({
        child: "M1",
        ownedPaths: ["src/"],
        changedPaths: ["src/a.ts"],
        concurrent: [],
      }),
    ).toBe("[OwnershipGuard] child=M1 owned=src/ outside=none concurrent=none");
    expect(buildOwnershipReport({ child: "M1", ownedPaths: ["src/"], concurrent: [] })).toBe(
      "[OwnershipGuard] child=M1 owned=src/ outside=unobserved concurrent=none",
    );
  });
  test("긴 소유 밖 목록은 20개와 남은 개수를 표시한다", () => {
    const paths = Array.from({ length: 25 }, (_, i) => `x/${String(i).padStart(2, "0")}.ts`);
    for (const attribute of [undefined, () => undefined]) {
      const report = buildOwnershipReport({ child: "A", ownedPaths: ["a/"], changedPaths: paths, concurrent: ["B"], attribute });
      expect(report).toContain(`${paths.slice(0, 20).join(",")} +5 more`);
      expect(report).not.toContain(paths[20]);
    }
  });

});

describe("트리 스냅샷 diff", () => {
  test("새 파일·이미 dirty였던 파일 변경·삭제를 잡는다", () => {
    const before = snap([
      ["dirty.txt", "h1"],
      ["gone.txt", "h2"],
    ]);
    const after = snap([
      ["dirty.txt", "h3"],
      ["new.txt", "h4"],
    ]);
    expect(diffTreeSnapshots(before, after)).toEqual(["dirty.txt", "gone.txt", "new.txt"]);
  });

  test("지문이 그대로인 dirty 파일은 보고하지 않는다", () => {
    const before = snap([["dirty.txt", "h1"]]);
    expect(diffTreeSnapshots(before, snap([["dirty.txt", "h1"]]))).toEqual([]);
  });
});

describe("child 완료 보고", () => {
  test("한 번만 보고하고 소유 밖 변경을 남긴다", () => {
    const state = createOwnershipState();
    registerSpawnedMakers(
      state,
      "call-1",
      [{ name: "Alpha", index: 0, ownedPaths: ["src/"] }],
      snap([["src/a.ts", "h1"]]),
    );
    expect(reportOwnedChildren(state, ["Alpha"], snap([["src/a.ts", "h2"], ["x.txt", "h1"]]))).toEqual([
      "[OwnershipGuard] child=Alpha owned=src/ outside=x.txt concurrent=none",
    ]);
    expect(reportOwnedChildren(state, ["Alpha"], snap([["src/a.ts", "h3"], ["y.txt", "h1"]]))).toEqual([]);
  });

  test("소유 밖 변경이 없거나 관측하지 못하면 줄을 내지 않고 보고를 마친다", () => {
    const state = createOwnershipState();
    registerSpawnedMakers(state, "call-1", [{ name: "Clean", index: 0, ownedPaths: ["src/"] }], snap([]));
    registerSpawnedMakers(state, "call-2", [{ name: "Blind", index: 0, ownedPaths: ["src/"] }], undefined);
    expect(reportOwnedChildren(state, ["Clean", "Blind"], snap([["src/a.ts", "h1"]]))).toEqual([]);
    expect(hasUnreportedChildren(state)).toBe(false);
  });

  test("이름 없는 spawn은 progress id 별칭으로 되찾아 child=unnamed로 보고한다", () => {
    const state = createOwnershipState();
    const makers = [{ index: 0, ownedPaths: ["src/"] }];
    registerSpawnedMakers(state, "call-1", makers, snap([["src/a.ts", "h1"]]));
    bindSpawnAliases(state, "call-1", makers, [{ index: 0, id: "BoldFalcon" }]);
    expect(reportOwnedChildren(state, ["BoldFalcon"], snap([["src/a.ts", "h1"], ["x.txt", "h1"]]))).toEqual([
      "[OwnershipGuard] child=unnamed owned=src/ outside=x.txt concurrent=none",
    ]);
  });

  test("같은 이름을 다시 spawn해도 보고된 항목이 가리지 않는다", () => {
    const state = createOwnershipState();
    registerSpawnedMakers(state, "call-1", [{ name: "Alpha", index: 0, ownedPaths: ["src/"] }], snap([]));
    expect(reportOwnedChildren(state, ["Alpha"], snap([["x.txt", "h1"]]))).toEqual([
      "[OwnershipGuard] child=Alpha owned=src/ outside=x.txt concurrent=none",
    ]);
    registerSpawnedMakers(state, "call-2", [{ name: "Alpha", index: 0, ownedPaths: ["src/"] }], snap([]));
    expect(reportOwnedChildren(state, ["Alpha"], snap([["y.txt", "h1"]]))).toEqual([
      "[OwnershipGuard] child=Alpha owned=src/ outside=y.txt concurrent=none",
    ]);
  });

  test("한 호출의 unnamed maker는 항목별로 각각 보고한다", () => {
    const state = createOwnershipState();
    const makers = [
      { index: 0, ownedPaths: ["a/"] },
      { index: 1, ownedPaths: ["b/"] },
    ];
    registerSpawnedMakers(state, "call-1", makers, snap([]));
    bindSpawnAliases(state, "call-1", makers, [
      { index: 0, id: "BoldFalcon" },
      { index: 1, id: "CalmOtter" },
    ]);
    noteOwnershipWrites(state, "BoldFalcon", ["x.txt"]);
    noteOwnershipWrites(state, "CalmOtter", ["y.txt"]);
    const tree = snap([["x.txt", "h1"], ["y.txt", "h1"]]);
    expect(reportOwnedChildren(state, ["BoldFalcon"], tree)).toEqual([
      "[OwnershipGuard] child=unnamed owned=a/ outside=x.txt concurrent=unnamed",
    ]);
    expect(reportOwnedChildren(state, ["CalmOtter"], tree)).toEqual([
      "[OwnershipGuard] child=unnamed owned=b/ outside=y.txt concurrent=unnamed",
    ]);
  });

  test("살아 있는 동안 겹친 sibling이 있고 누가 썼는지 기록이 없으면 unattributed로 남긴다", () => {
    const state = createOwnershipState();
    registerSpawnedMakers(state, "call-1", [{ name: "Alpha", index: 0, ownedPaths: ["a/"] }], snap([]));
    registerSpawnedMakers(state, "call-2", [{ name: "Beta", index: 0, ownedPaths: ["b/"] }], snap([]));
    expect(reportOwnedChildren(state, ["Beta"], snap([["unknown/x.txt", "h1"]]))[0]).toBe(
      "[OwnershipGuard] child=Beta owned=b/ outside=none unattributed=unknown/x.txt concurrent=Alpha",
    );
  });

  test("동시 sibling 소유 경로의 기록 없는 변경은 sibling에 귀속한다", () => {
    const state = createOwnershipState();
    registerSpawnedMakers(state, "call-1", [{ name: "A", index: 0, ownedPaths: ["a/"] }], snap([]));
    registerSpawnedMakers(state, "call-2", [{ name: "B", index: 0, ownedPaths: ["b/"] }], snap([]));
    const rows: OwnershipOutsideRow[] = [];
    expect(reportOwnedChildren(state, ["A"], snap([["b/x.ts", "h1"], ["unknown.ts", "h1"]]), row => rows.push(row))).toEqual([
      "[OwnershipGuard] child=A owned=a/ outside=none unattributed=unknown.ts concurrent=B",
    ]);
    expect(rows[0]?.elsewhere).toEqual(["b/x.ts"]);
  });

  test("생략된 경로도 원본 진단 행에는 모두 남는다", () => {
    const state = createOwnershipState();
    registerSpawnedMakers(state, "call-1", [{ name: "A", index: 0, ownedPaths: ["a/"] }], snap([]));
    registerSpawnedMakers(state, "call-2", [{ name: "B", index: 0, ownedPaths: ["b/"] }], snap([]));
    const paths = Array.from({ length: 25 }, (_, i) => `x/${String(i).padStart(2, "0")}.ts`);
    const rows: OwnershipOutsideRow[] = [];
    const lines = reportOwnedChildren(state, ["A"], snap(paths.map(path => [path, "h1"])), row => rows.push(row));
    expect(lines[0]).toContain(" +5 more");
    expect(rows[0]?.unattributed).toEqual(paths);
  });

  test("직접 쓴 기록은 sibling 소유 경로보다 우선한다", () => {
    const state = createOwnershipState();
    registerSpawnedMakers(state, "call", [
      { name: "A", index: 0, ownedPaths: ["a/"] },
      { name: "B", index: 1, ownedPaths: ["b/"] },
    ], snap([]));
    noteOwnershipWrites(state, "A", ["b/x.ts"]);
    expect(reportOwnedChildren(state, ["A"], snap([["b/x.ts", "h1"]]))[0]).toContain("outside=b/x.ts");
  });

  // 2026-10-27T22:13Z: CiReductionAudit 완료 보고의 outside=에 형제 Maker GuardAudit·Pr16573WinVerify가 쓴 evidence 파일이 올라왔다.
  test("sibling·Main이 쓴 경로는 완료한 child의 소유 밖 변경으로 보고하지 않는다", () => {
    const state = createOwnershipState();
    const spawn = (call: string, name: string, owned: string) =>
      registerSpawnedMakers(state, call, [{ name, index: 0, ownedPaths: [owned] }], snap([]));
    spawn("call-1", "CiReductionAudit", "doc/ci/");
    spawn("call-2", "GuardAudit", "doc/guard/");
    spawn("call-3", "Pr16573WinVerify", "doc/pr/");
    noteOwnershipWrites(state, "GuardAudit", ["doc/history/evidence/own.py.txt"]);
    noteOwnershipWrites(state, "Pr16573WinVerify-2", ["doc/history/evidence/run.ps1"]);
    noteOwnershipWrites(state, OWNERSHIP_MAIN_WRITER, ["HANDOFF.md"]);
    noteOwnershipWrites(state, "CiReductionAudit", ["HANDOFF.md", "Doc/Shared.md"]);
    const rows: OwnershipOutsideRow[] = [];
    const tree = snap([
      ["doc/history/evidence/own.py.txt", "h1"],
      ["doc/history/evidence/run.ps1", "h1"],
      ["HANDOFF.md", "h2"],
      ["doc/shared.md", "h3"],
    ]);
    expect(reportOwnedChildren(state, ["CiReductionAudit"], tree, (row) => rows.push(row))).toEqual([
      "[OwnershipGuard] child=CiReductionAudit owned=doc/ci/ outside=doc/shared.md,handoff.md concurrent=GuardAudit,Pr16573WinVerify",
    ]);
    expect(rows[0]?.elsewhere).toEqual(["doc/history/evidence/own.py.txt", "doc/history/evidence/run.ps1"]);
  });

  test("자식이 뜨기 전의 쓰기는 귀속 근거가 아니다", () => {
    const state = createOwnershipState();
    registerSpawnedMakers(state, "call-1", [{ name: "Alpha", index: 0, ownedPaths: ["a/"] }], snap([]));
    noteOwnershipWrites(state, "Alpha", ["early.txt"]);
    registerSpawnedMakers(state, "call-2", [{ name: "Beta", index: 0, ownedPaths: ["b/"] }], snap([]));
    noteOwnershipWrites(state, "Alpha", ["late.txt"]);
    expect(reportOwnedChildren(state, ["Beta"], snap([["early.txt", "h1"], ["late.txt", "h1"]]))[0]).toBe(
      "[OwnershipGuard] child=Beta owned=b/ outside=none unattributed=early.txt concurrent=Alpha",
    );
  });

  // R1-OAI-6: `Build`와 `Build-2`를 함께 띄우면 `Build-2`의 쓰기는 이름 충돌 변형이 아니라 그 sibling의 것이다.
  test("다른 child의 정확한 이름은 이름 충돌 변형 추정보다 앞선다", () => {
    const state = createOwnershipState();
    registerSpawnedMakers(state, "call-1", [{ name: "Build", index: 0, ownedPaths: ["a/"] }], snap([]));
    registerSpawnedMakers(state, "call-2", [{ name: "Build-2", index: 0, ownedPaths: ["b/"] }], snap([]));
    noteOwnershipWrites(state, "Build-2", ["b/own.ts"]);
    noteOwnershipWrites(state, "Build-3", ["c/stray.ts"]);
    const tree = snap([["b/own.ts", "h1"], ["c/stray.ts", "h1"]]);
    expect(reportOwnedChildren(state, ["Build"], tree)).toEqual([
      "[OwnershipGuard] child=Build owned=a/ outside=c/stray.ts concurrent=Build-2",
    ]);
  });

  test("시작 전에 이미 끝난 sibling은 attribution 후보가 아니다", () => {
    const state = createOwnershipState();
    registerSpawnedMakers(state, "call-1", [{ name: "Alpha", index: 0, ownedPaths: ["a/"] }], snap([]));
    reportOwnedChildren(state, ["Alpha"], snap([]));
    registerSpawnedMakers(state, "call-2", [{ name: "Beta", index: 0, ownedPaths: ["b/"] }], snap([]));
    expect(reportOwnedChildren(state, ["Beta"], snap([["x.txt", "h1"]]))[0]).toContain("concurrent=none");
  });

  // 교차검토 R1-OAI-1: 같은 호출(예약)이라도 먼저 끝난 sibling은 시간이 겹치지 않으므로 그 소유 경로로 귀속하지 않는다.
  test("같은 호출에서 먼저 끝난 sibling의 소유 경로는 귀속 근거가 아니다", () => {
    const state = createOwnershipState();
    registerSpawnedMakers(state, "call-1", [{ name: "Alpha", index: 0, ownedPaths: ["a/"] }], snap([]));
    reportOwnedChildren(state, ["Alpha"], snap([]));
    registerSpawnedMakers(state, "call-1", [{ name: "Beta", index: 1, ownedPaths: ["b/"] }], snap([]));
    const rows: OwnershipOutsideRow[] = [];
    reportOwnedChildren(state, ["Beta"], snap([["a/x.ts", "h1"]]), row => rows.push(row));
    expect(rows[0]?.elsewhere).toEqual([]);
    expect(rows[0]?.outside).toEqual(["a/x.ts"]);
  });

  test("등록되지 않은 id는 보고하지 않는다", () => {
    const state = createOwnershipState();
    expect(hasUnreportedChildren(state)).toBe(false);
    expect(reportOwnedChildren(state, ["Nope"], snap([]))).toEqual([]);
  });

  test("이미 보고된 child만 있으면 스냅샷 대상이 비어 있다", () => {
    const state = createOwnershipState();
    registerSpawnedMakers(state, "call-1", [{ name: "Alpha", index: 0, ownedPaths: ["src/"] }], snap([]));
    expect(unreportedOwnedChildIds(state, ["Alpha", "Unknown"])).toEqual(["Alpha"]);
    reportOwnedChildren(state, ["Alpha"], snap([]));
    expect(unreportedOwnedChildIds(state, ["Alpha", "Unknown"])).toEqual([]);
    expect(hasUnreportedChildren(state)).toBe(false);
  });
});

describe("범위 밖 완료 보고 기록", () => {
  test("outside 목록과 unobserved 보고만 행으로 넘기고 outside=none은 넘기지 않는다", () => {
    const state = createOwnershipState();
    registerSpawnedMakers(state, "call-1", [{ name: "Clean", index: 0, ownedPaths: ["src/", "docs/"] }], snap([]));
    registerSpawnedMakers(state, "call-2", [{ name: "Stray", index: 0, ownedPaths: ["src/"] }], snap([]));
    registerSpawnedMakers(state, "call-3", [{ name: "Blind", index: 0, ownedPaths: ["SRC/"] }], undefined);
    bindSpawnAliases(state, "call-2", [{ name: "Stray", index: 0, ownedPaths: ["src/"] }], [{ index: 0, id: "Stray-2" }]);
    noteOwnershipWrites(state, "Stray-2", ["docs/b.md"]);
    const rows: OwnershipOutsideRow[] = [];
    reportOwnedChildren(state, ["Clean", "Stray-2", "Blind"], snap([["src/a.ts", "h1"], ["docs/b.md", "h2"]]), (row) => rows.push(row));
    expect(rows).toEqual([
      {
        child: "Stray",
        childIds: ["Stray", "Stray-2"],
        owned: ["src/"],
        outside: ["docs/b.md"],
        unattributed: [],
        elsewhere: [],
        concurrent: ["Blind", "Clean"],
      },
      {
        child: "Blind",
        childIds: ["Blind"],
        owned: ["src/"],
        outside: "unobserved",
        unattributed: [],
        elsewhere: [],
        concurrent: ["Clean", "Stray"],
      },
    ]);
  });
});

describe("OwnerWriteGuard 판정", () => {
  const view = (state: WriterClaimState, running: RunningTaskJob[] | undefined) => ({
    cwd: "/repo",
    state,
    running: () => running,
  });

  test("spawn 호출이 끝나기 전(foreground) child도 owner이고, 이름 충돌 변형 id는 자기로 본다", () => {
    const state = createWriterClaimState();
    claimSharedWriters(state, "call-1", [
      { name: "Alpha", index: 0, ownedPaths: ["src/a.ts"] },
      { index: 1, ownedPaths: ["src/u.ts"] },
    ]);
    // foreground child는 job snapshot에 보이지 않는다.
    const foreground = view(state, []);
    expect(decideOwnerWrite(foreground, "Beta", ["src/a.ts"])?.conflict).toEqual({ owner: "Alpha", path: "src/a.ts" });
    expect(decideOwnerWrite(foreground, "Alpha-2", ["src/a.ts"])?.conflict).toBeUndefined();
    // 이름 없는 in-flight spawn은 자기일 수 있어 막을 근거가 아니다.
    expect(decideOwnerWrite(foreground, "Beta", ["src/u.ts"])).toEqual({ unknown: ["in-flight:call-1#1"] });
    settleSharedWriters(state, "call-1", [{ index: 0, id: "Alpha" }]);
    expect(decideOwnerWrite(foreground, "Beta", ["src/a.ts"])?.conflict).toBeUndefined();
    expect(decideOwnerWrite(view(state, undefined), "Beta", ["src/a.ts"])).toBeUndefined();
  });

  test("같은 canonical id를 다시 쓴 spawn은 가장 최근 주장으로 판정하고, 주장 없는 실행 중 job은 미상으로만 남긴다", () => {
    const state = createWriterClaimState();
    claimSharedWriters(state, "call-1", [{ name: "Alpha", index: 0, ownedPaths: ["old/"] }]);
    settleSharedWriters(state, "call-1", [{ index: 0, id: "Alpha" }]);
    claimSharedWriters(state, "call-2", [{ name: "Alpha", index: 0, ownedPaths: ["new/"] }]);
    settleSharedWriters(state, "call-2", [{ index: 0, id: "Alpha" }]);
    const live = view(state, [{ id: "job-alpha", agentId: "Alpha" }, { id: "job-ghost", agentId: "Ghost" }]);
    expect(decideOwnerWrite(live, "Beta", ["old/x.ts"])).toEqual({ unknown: ["Ghost"] });
    expect(decideOwnerWrite(live, "Beta", ["NEW/x.ts"])?.conflict).toEqual({ owner: "Alpha", path: "NEW/x.ts" });
  });

  test("실행 중 job은 job id가 아니라 canonical agent id로 주장과 자기를 가른다", () => {
    const state = createWriterClaimState();
    claimSharedWriters(state, "call-1", [{ name: "Alpha", index: 0, ownedPaths: ["a/"] }]);
    settleSharedWriters(state, "call-1", [{ index: 0, id: "Alpha" }]);
    claimSharedWriters(state, "call-2", [{ name: "Beta", index: 0, ownedPaths: ["b/"] }]);
    settleSharedWriters(state, "call-2", [{ index: 0, id: "Beta" }]);
    // job handle 이름이 다른 agent id와 같아도 실행 중인 것은 agent Alpha뿐이다.
    const live = view(state, [{ id: "Beta", agentId: "Alpha" }]);
    expect(decideOwnerWrite(live, "Gamma", ["a/x.ts"])?.conflict).toEqual({ owner: "Alpha", path: "a/x.ts" });
    expect(decideOwnerWrite(live, "Gamma", ["b/x.ts"])?.conflict).toBeUndefined();
    expect(decideOwnerWrite(live, "Beta", ["a/x.ts"])?.conflict).toEqual({ owner: "Alpha", path: "a/x.ts" });
  });

  test("격리 요청 spawn은 쓰기 소유를 주장하지 않으며 항목 값이 상위 isolated보다 우선한다", () => {
    const state = createTaskGuardState();
    const decision = reserveTaskCall(state, "iso", {
      isolated: true,
      tasks: [
        { agent: "maker", name: "Kept", task: brief({ OWNED_PATHS: "a/" }) },
        { agent: "maker", name: "Shared", isolated: false, task: brief({ OWNED_PATHS: "b/" }) },
        { agent: "maker", name: "Capture", isolated: "capture", task: brief({ OWNED_PATHS: "c/" }) },
      ],
    });
    expect(decision.ok).toBe(true);
    const writers = createWriterClaimState();
    claimSharedWriters(writers, "iso", reservedMakers(state, "iso") ?? []);
    expect([...writers.claims.values()].map((claim) => claim.child)).toEqual(["Shared"]);
  });
});

describe("완료 관측 표면 파싱", () => {
  test("task 결과 progress에서 index·id·status를 읽는다", () => {
    expect(
      readSpawnProgress({
        progress: [
          { index: 0, id: "Alpha", status: "pending" },
          { index: 1, id: "Beta", status: "completed" },
        ],
      }),
    ).toEqual([
      { index: 0, id: "Alpha", status: "pending" },
      { index: 1, id: "Beta", status: "completed" },
    ]);
    expect(readSpawnProgress(undefined)).toEqual([]);
  });

  test("wait·async-result·read proc:// jobs[]에서 종료된 task job id만 읽는다", () => {
    expect(
      readSettledTaskIds({
        jobs: [
          { id: "Alpha", type: "task", status: "completed" },
          { id: "Beta", type: "task", status: "running" },
          { id: "bash_1", type: "bash", status: "completed" },
        ],
      }),
    ).toEqual(["Alpha"]);
    // async-result 전달은 status 없이 jobId만 온다.
    expect(readSettledTaskIds({ jobs: [{ jobId: "Beta", type: "task" }] })).toEqual(["Beta"]);
    expect(readSettledTaskIds(undefined)).toEqual([]);
  });
});

/** 교체 입력에서 해당 항목의 본문. 교체가 일어나지 않았으면 undefined. */
function rewrittenTask(decision: TaskGuardDecision, index = 0): string | undefined {
  if (!decision.ok || !decision.input) return undefined;
  const tasks = decision.input.tasks as Array<{ task: string }> | undefined;
  return tasks ? tasks[index]?.task : (decision.input.task as string | undefined);
}

describe("TASK_GUARD 파생", () => {
  test("제목으로 채운 완료물은 다른 작업의 제목을 덮지 않고 명시한 공통 완료물만 물려준다", () => {
    const state = createTaskGuardState();
    const task = (title: string, path: string) => `TASK_GUARD:\nOWNED_PATHS: ${path}\n\nTASK_TITLE: ${title}`;
    const first = task("추론 판정", "a.ts");
    const second = task("알림 확인", "b.ts");
    const batch = reserveTaskCall(state, "batch", { tasks: [{ task: first }, { task: second }] });
    expect(rewrittenTask(batch, 0)).toContain("PRIMARY_DELIVERABLE: 추론 판정");
    expect(rewrittenTask(batch, 1)).toContain("PRIMARY_DELIVERABLE: 알림 확인");
    const followup = reserveTaskCall(state, "next", flat("maker", task("대화 복귀", "c.ts")));
    expect(rewrittenTask(followup)).toContain("PRIMARY_DELIVERABLE: 대화 복귀");
    const shared = reserveTaskCall(lockedState(), "next", flat("maker", second));
    expect(rewrittenTask(shared)).toContain("PRIMARY_DELIVERABLE: Arena에서 A/B 토론을 실행할 수 있다");
  });

  test("lock 아래 maker는 OWNED_PATHS만 적어도 통과하고 나머지를 파생한다", () => {
    const state = lockedState();
    const decision = reserveTaskCall(state, "2", {
      tasks: [{ agent: "maker", task: "TASK_GUARD:\nOWNED_PATHS: agent/a.ts\n\n두 번째 슬라이스." }],
    });
    expect(decision.ok).toBe(true);
    const body = rewrittenTask(decision);
    expect(body).toContain("WORK_CLASS: feature");
    expect(body).toContain("PURPOSE: primary");
    expect(body).toContain("BLOCKS_PRIMARY: yes");
    expect(body).toContain("PRIMARY_DELIVERABLE: Arena에서 A/B 토론을 실행할 수 있다");
    expect(body).toContain("OWNED_PATHS: agent/a.ts");
    expect(body).toContain("두 번째 슬라이스.");
    expect(getTaskGuardUsage(state).primaryMaker).toBe(2);
  });

  test("FINDING_ID만 적으면 rework로 집계한다", () => {
    const state = lockedState();
    const decision = reserveTaskCall(
      state,
      "2",
      flat("maker", "TASK_GUARD:\nOWNED_PATHS: a.ts\nFINDING_ID: F-3\n\n지적을 고쳐라."),
    );
    expect(decision.ok).toBe(true);
    const body = rewrittenTask(decision);
    expect(body).toContain("PURPOSE: rework");
    expect(body).toContain("FINDING_ID: F-3");
    expect(getTaskGuardUsage(state)).toMatchObject({ primaryMaker: 1, reworkMaker: 1, total: 2 });
  });

  test("PURPOSE: rework인데 FINDING_ID가 없으면 거부한다", () => {
    const state = lockedState();
    const decision = reserveTaskCall(
      state,
      "2",
      flat("maker", "TASK_GUARD:\nPURPOSE: rework\nOWNED_PATHS: a.ts\n\n고쳐라."),
    );
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.reason).toMatch(/rework spawn에는 기존 FINDING_ID/);
  });

  test("잘못 적은 값은 lock이 있어도 거부한다(빈 값과 구분)", () => {
    const state = lockedState();
    const wrong = reserveTaskCall(
      state,
      "2",
      flat("maker", "TASK_GUARD:\nWORK_CLASS: impossible\nOWNED_PATHS: a.ts\n\n작업."),
    );
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.reason).toMatch(/WORK_CLASS는 feature\|maintenance\|diagnostic/);

    const badPurpose = reserveTaskCall(
      state,
      "3",
      flat("maker", "TASK_GUARD:\nPURPOSE: makeit\nOWNED_PATHS: a.ts\n\n작업."),
    );
    expect(badPurpose.ok).toBe(false);
    if (!badPurpose.ok) expect(badPurpose.reason).toMatch(/PURPOSE는 primary\|rework/);
  });

  test("title도 name도 없는 첫 child는 PRIMARY_DELIVERABLE을 요구한다", () => {
    const state = createTaskGuardState();
    const decision = reserveTaskCall(
      state,
      "1",
      flat("maker", "TASK_GUARD:\nWORK_CLASS: feature\nOWNED_PATHS: a.ts\n\n작업."),
    );
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.reason).toMatch(/PRIMARY_DELIVERABLE이 비어 있습니다/);
  });

  test("lock과 다른 PRIMARY_DELIVERABLE은 추가 완료물로 받는다", () => {
    const state = lockedState();
    const decision = reserveTaskCall(
      state,
      "2",
      flat("maker", brief({ PRIMARY_DELIVERABLE: "관측 로그를 정리한다" })),
    );
    expect(decision.ok).toBe(true);
  });

  test("모두 명시한 항목의 본문은 바꾸지 않는다", () => {
    const state = createTaskGuardState();
    const decision = reserveTaskCall(state, "1", flat("maker", brief()));
    expect(decision.ok).toBe(true);
    if (decision.ok) expect(decision.input).toBeUndefined();
  });

  test("교체 입력은 원본을 변형하지 않고 다른 키를 보존한다", () => {
    const state = lockedState();
    const task = "TASK_GUARD:\nOWNED_PATHS: a.ts\n\n작업.";
    const item = { agent: "maker", name: "Audit", task };
    const input = { context: "shared", model: "slow", tasks: [item] };
    const decision = reserveTaskCall(state, "2", input);
    expect(decision.ok).toBe(true);
    expect(item.task).toBe(task);
    expect(input.tasks[0]).toBe(item);
    if (!decision.ok || !decision.input) throw new Error("교체 입력이 없다");
    expect(decision.input.context).toBe("shared");
    expect(decision.input.model).toBe("slow");
    const replaced = (decision.input.tasks as Array<Record<string, unknown>>)[0]!;
    expect(replaced).not.toBe(item);
    expect(replaced.name).toBe("Audit");
    expect(replaced.agent).toBe("maker");
    expect(replaced.task).toContain("WORK_CLASS: feature");
  });

  test("agent를 생략한 항목은 maker로 예약하고 반환 input에 maker를 기록한다", () => {
    const state = createTaskGuardState();
    const input = { context: "shared", tasks: [{ name: "Omitted", task: brief() }, { name: "Explicit", agent: "maker", task: brief() }] };
    const decision = reserveTaskCall(state, "omitted", input);
    expect(decision.ok).toBe(true);
    if (!decision.ok || !decision.input) throw new Error("agent 기록 입력이 없다");
    const [omitted, explicit] = decision.input.tasks as Array<Record<string, unknown>>;
    expect(omitted!.agent).toBe("maker");
    expect(omitted!.task).toBe(brief());
    expect(explicit).toBe(input.tasks[1]);
    expect(reservedMakers(state, "omitted")?.map((maker) => maker.name)).toEqual(["Omitted", "Explicit"]);
    expect("agent" in input.tasks[0]!).toBe(false);

    const single = reserveTaskCall(createTaskGuardState(), "single", { name: "One", task: brief() });
    expect(single.ok && single.input?.agent).toBe("maker");
  });

  test("명시한 task·scout 같은 다른 agent와 문자열이 아닌 agent는 계속 거절하고 예약하지 않는다", () => {
    const state = createTaskGuardState();
    for (const agent of ["task", "scout", "reviewer", "", 7]) {
      const decision = reserveTaskCall(state, `bad-${String(agent)}`, { tasks: [{ agent, task: brief() }] });
      expect(decision.ok).toBe(false);
    }
    const task = reserveTaskCall(state, "task", { tasks: [{ agent: "task", task: brief() }] });
    if (!task.ok) expect(task.reason).toContain("허용 child는 maker뿐입니다: task");
    expect(getTaskGuardUsage(state).total).toBe(0);
  });

  test("블록만 치환하고 앞뒤 본문은 그대로 둔다", () => {
    const state = lockedState();
    const task =
      "# Target\n앞 본문은 보존된다.\n\nTASK_GUARD:\nOWNED_PATHS: a.ts\n\n# Change\n뒤 본문도 보존된다.\n";
    const decision = reserveTaskCall(state, "2", flat("maker", task));
    expect(decision.ok).toBe(true);
    const body = rewrittenTask(decision) ?? "";
    expect(body.startsWith("# Target\n앞 본문은 보존된다.\n\nTASK_GUARD:\n")).toBe(true);
    expect(body.endsWith("\n\n# Change\n뒤 본문도 보존된다.\n")).toBe(true);
    expect(body).toContain("PRIMARY_DELIVERABLE: Arena에서 A/B 토론을 실행할 수 있다");
    // 블록이 두 번 생기지 않는다.
    expect(body.match(/^TASK_GUARD:$/gm)?.length).toBe(1);
  });

  test("빈 줄 없이 이어진 라우팅 이유와 과제 본문을 guard 파생에서 보존한다", () => {
    const state = lockedState();
    const suffix = [
      "ROUTING_REASON: 사용자가 모델을 직접 골랐다",
      "# Target",
      "앱 설정을 확인한다.",
    ].join("\n");
    const decision = reserveTaskCall(
      state,
      "no-gap-brief",
      flat("maker", `TASK_GUARD:\nOWNED_PATHS: a.ts\n${suffix}`),
    );
    expect(decision.ok).toBe(true);
    const body = rewrittenTask(decision) ?? "";
    expect(body).toContain("PURPOSE: primary");
    expect(body).toContain("BLOCKS_PRIMARY: yes");
    expect(body.endsWith(`\n${suffix}`)).toBe(true);
  });
});

describe("폰 앱 조작 child 면제(2026-11-15)", () => {
  const operate = (overrides: Record<string, unknown> = {}) => ({
    agent: "phone-operator",
    task: "계산기에서 1, 2, +, 3, = 를 눌러 결과를 알려 줘.",
    ...overrides,
  });

  test("model·격리 지정 없는 phone-operator는 maker 계약 없이 child 1로 통과하고 lock을 세우지 않는다", () => {
    const state = createTaskGuardState();
    const decision = reserveTaskCall(state, "phone-op", operate());
    expect(decision.ok).toBe(true);
    expect(decision.ok && decision.input).toBeUndefined();
    expect(getTaskGuardUsage(state)).toEqual({ primaryMaker: 0, reworkMaker: 0, total: 1 });
    expect(reservedMakers(state, "phone-op")).toBeUndefined();
    expect(state.lock).toBeUndefined();
  });

  test("model이나 격리를 지정한 phone-operator, 다른 표기는 면제하지 않는다", () => {
    for (const input of [
      operate({ model: "anthropic/claude-opus-5-5" }),
      // 형식이 틀린 model도 지정으로 본다(정규화가 버려도 면제되지 않는다).
      operate({ model: null }),
      operate({ model: 42 }),
      operate({ isolated: true }),
      { tasks: [operate()], isolated: true },
      // 상위 격리는 항목의 격리 해제로 가려지지 않는다.
      { tasks: [operate({ isolated: false })], isolated: true },
      operate({ agent: "Phone-Operator" }),
    ]) {
      const state = createTaskGuardState();
      const decision = reserveTaskCall(state, "phone-op-bad", input);
      expect(decision.ok).toBe(false);
      expect(getTaskGuardUsage(state)).toEqual({ primaryMaker: 0, reworkMaker: 0, total: 0 });
    }
  });
});

test("only a sealed, same-parent Maker admission can restore a saved grant", async () => {
  const profile = mkdtempSync(join(tmpdir(), "cuelo-scope-admission-"));
  const parentSessionId = crypto.randomUUID();
  const state = createTaskGuardState(), reopened = createTaskGuardState(), foreign = createTaskGuardState();
  const mint = Reflect.get(globalThis, Symbol.for("@cuelo/scope-worker/grant"));
  const restore = Reflect.get(globalThis, Symbol.for("@cuelo/scope-worker/restore"));
  const revise = Reflect.get(globalThis, Symbol.for("@cuelo/scope-worker/revise"));
  const identity = { parentSessionId, sessionId: crypto.randomUUID(), cwd: "/fixture", id: "MakerA", file: "/fixture/parent/MakerA.jsonl" };
  const request = (parent: { address: string; key: string }, op: string, extra = {}) => {
    const channel = new BroadcastChannel(parent.address);
    const request = crypto.randomUUID();
    let timer: ReturnType<typeof setTimeout>;
    return new Promise<{ lease?: string; owned?: string[] }>((resolve, reject) => {
      timer = setTimeout(() => reject(Error(`Scope broker timed out: ${op}`)), 1500);
      channel.onmessage = ({ data }) => {
        if (data.reply !== request) return;
        if (data.error) reject(Error(data.error));
        else resolve(data);
      };
      channel.postMessage({ op, key: parent.key, request, ...extra });
    }).finally(() => { clearTimeout(timer); channel.close(); });
  };
  bindTaskGuardSession(parentSessionId, state);
  try {
    expect(() => mint(parentSessionId, "unknown", 0, identity.id, identity.cwd, profile)).toThrow(/missing admitted/);
    expect(reserveTaskCall(state, "allowed", { agent: "maker", name: identity.id, task: brief({ OWNED_PATHS: "own/" }) }).ok).toBe(true);
    const { parent } = mint(parentSessionId, "allowed", 0, identity.id, identity.cwd, profile);
    expect(restore(profile, identity)).toBeUndefined();
    const binding = { sessionId: identity.sessionId, file: identity.file };
    await expect(request(parent, "seal", { binding })).rejects.toThrow(/invalid grant binding/);
    const { lease } = await request(parent, "acquire");
    await request(parent, "seal", { binding });
    expect(restore(profile, identity).parent).toEqual(parent);
    await request(parent, "release", { lease });
    const usage = getTaskGuardUsage(state);
    await revise(parentSessionId, identity.id, "peer/", identity.sessionId);
    expect(getTaskGuardUsage(state)).toEqual(usage);
    unbindTaskGuardSession(parentSessionId, state); // Drop the entire in-memory broker.
    expect(restore(profile, identity)).toBeUndefined();
    bindTaskGuardSession(parentSessionId, reopened);
    bindTaskGuardSession("foreign", foreign);
    for (const changed of [{ parentSessionId: "foreign" }, { sessionId: "unknown" }, { id: "MakerB" }, { cwd: "/elsewhere" }, { file: "/copied.jsonl" }]) {
      expect(restore(profile, { ...identity, ...changed })).toBeUndefined();
    }
    const recovered = restore(profile, identity);
    expect(recovered.parent.address).not.toBe(parent.address);
    expect((await request(recovered.parent, "acquire")).owned).toEqual(["peer/"]);
    expect(getTaskGuardUsage(reopened).total).toBe(0);
  } finally {
    unbindTaskGuardSession(parentSessionId, state);
    unbindTaskGuardSession(parentSessionId, reopened);
    unbindTaskGuardSession("foreign", foreign);
    rmSync(profile, { recursive: true, force: true });
  }
});

