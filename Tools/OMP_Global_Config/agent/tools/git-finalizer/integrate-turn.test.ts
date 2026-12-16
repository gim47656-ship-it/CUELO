// git_integrate: the local integration turn that lines up same-target runs (split from integrate-lock.test.ts).
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { commitIn, finalizerScript, fixture, git, holdLock, integrate, isAncestor, powerShell, pushOther, rebasing, refusedText, remoteRef, settledWithin, stateFile, TIMEOUT, useIntegrateEnvironment, type Fixture } from "./integrate-fixture";

useIntegrateEnvironment();

/** 같은 저장소의 두 번째 linked worktree(wt/y). 두 세션이 같은 common dir, 원격, 대상으로 게시한다. */
function secondTree(f: Fixture): string {
  const tree = join(f.root, "work-worktrees", "wt-y");
  git(f.work, ["worktree", "add", "-q", "-b", "wt/y", tree]);
  return tree;
}

/** 실행마다 한 줄을 남기고 잠깐 머무는 검사. 동시에 돈 검사는 겹친 줄로 드러난다. */
async function slowCheck(f: Fixture, seconds: number) {
  const log = join(f.root, "checks.log");
  const script = join(f.root, "slow-check.sh");
  await writeFile(script, `set -e\necho "start $(basename "$PWD")" >> ${JSON.stringify(log)}\nsleep ${seconds}\necho "end $(basename "$PWD")" >> ${JSON.stringify(log)}\n`);
  return { command: `bash ${script}`, lines: async () => existsSync(log) ? (await readFile(log, "utf8")).trim().split("\n") : [] };
}

describe("integration turn", () => {
  test("concurrent same-target runs check once each on the tip the other published", async () => {
    const f = await fixture();
    const y = secondTree(f);
    await commitIn(f.tree, { "x.txt": "session-x\n" }, "feat: session x");
    await commitIn(y, { "y.txt": "session-y\n" }, "feat: session y");
    const check = await slowCheck(f, 2);

    const [a, b] = await Promise.all([integrate(f.tree, { checks: [check.command] }), integrate(y, { checks: [check.command] })]);
    expect(a.error).toBeUndefined();
    expect(b.error).toBeUndefined();
    expect(a.output?.details).toMatchObject({ ok: true, stage: "complete", moves: 0 });
    expect(b.output?.details).toMatchObject({ ok: true, stage: "complete", moves: 0 });
    // 검사는 두 번뿐이고 겹치지 않는다(start/end가 번갈아 나온다). 앞선 쪽 게시 뒤에 들어온 쪽은 그 tip 위에서 검사했다.
    const lines = await check.lines();
    expect(lines).toHaveLength(4);
    expect(lines.map((line) => line.split(" ")[0])).toEqual(["start", "end", "start", "end"]);
    const [first, second] = lines[0] === "start wt-x" ? [a, b] : [b, a];
    expect(second.output?.details.turnWaitSeconds).toBeGreaterThanOrEqual(1);
    expect(first.output?.details.turnWaitSeconds).toBeLessThan(1);
    expect(isAncestor(f, first.output!.details.commitSha, second.output!.details.commitSha)).toBe(true);
    expect(remoteRef(f)).toBe(second.output!.details.commitSha);
  }, TIMEOUT);

  test("a turn wait that expires is reported as busy for the turn only, never as acquired", async () => {
    const f = await fixture();
    const held = await holdLock(f.tree, { purpose: "turn" });
    try {
      const finalizeLock = await holdLock(f.work, { wait: 1 });
      expect(finalizeLock.reply).toMatchObject({ locked: true, waitedMs: expect.any(Number) });
      await finalizeLock.release();
      const waiting = await holdLock(f.work, { purpose: "turn", wait: 1 });
      expect(waiting.reply).toMatchObject({ locked: false, busy: true, name: expect.stringMatching(/^OMP-GitIntegrateTurn-/) });
      expect(waiting.reply.error).toContain("Timed out after 1 s waiting for the local git_integrate turn");
      expect(await waiting.child.exited).toBe(2);
    } finally { await held.release(); }
  }, TIMEOUT);

  test("a held turn makes git_integrate wait but never git_finalize; cancelling the wait pushes nothing", async () => {
    const f = await fixture();
    await commitIn(f.tree, { "x.txt": "session-x\n" }, "feat: session x");
    const before = remoteRef(f);
    const held = await holdLock(f.tree, { purpose: "turn" });
    try {
      expect(held.reply.locked).toBe(true);
      // 짧은 게시 잠금은 다른 mutex다. turn을 쥔 동안에도 main checkout의 finalizer.ps1은 바로 게시한다.
      await writeFile(join(f.work, "f.txt"), "finalized\n");
      const request = join(f.root, "request.json");
      await writeFile(request, JSON.stringify({ cwd: f.work, files: ["f.txt"], message: "docs: finalized" }));
      const finalizer = Bun.spawn({ cmd: [powerShell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", finalizerScript, "-Request", request], cwd: f.work, stdout: "pipe", stderr: "pipe" });
      expect(await settledWithin(finalizer.exited, 60_000)).toBe(true);
      expect(await finalizer.exited).toBe(0);
      const finalized = remoteRef(f);
      expect(finalized).not.toBe(before);

      const controller = new AbortController();
      const waiting = integrate(f.tree, { checks: [] }, undefined, undefined, undefined, controller.signal);
      expect(await settledWithin(waiting, 3000)).toBe(false);
      controller.abort();
      expect(await settledWithin(waiting, 10_000)).toBe(true);
      const { output, error } = await waiting;
      expect(error?.name ?? output?.details.ok).not.toBe(true);
      expect(remoteRef(f)).toBe(finalized);
      expect(existsSync(stateFile(f))).toBe(false);
      expect(rebasing(f)).toBe(false);
    } finally { await held.release(); }
    const done = await integrate(f.tree, { checks: [] });
    expect(done.output?.details).toMatchObject({ ok: true, stage: "complete" });
  }, TIMEOUT);

  test("a worktree that changes while start waits for the turn is refused before any fetch, rebase or push", async () => {
    const f = await fixture();
    await commitIn(f.tree, { "x.txt": "session-x\n" }, "feat: session x");
    const before = remoteRef(f);
    const held = await holdLock(f.tree, { purpose: "turn" });
    const waiting = integrate(f.tree, { checks: [] });
    let moved: string;
    try {
      expect(await settledWithin(waiting, 3000)).toBe(false);
      moved = await commitIn(f.tree, { "x.txt": "session-x2\n" }, "feat: session x2");
    } finally { await held.release(); }
    const refused = await waiting;
    expect(refusedText(refused, "repository")).toContain("the worktree changed while waiting for the local git_integrate turn");
    expect(remoteRef(f)).toBe(before);
    expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(moved);
    expect(git(f.tree, ["symbolic-ref", "--short", "HEAD"])).toBe("wt/x");
    expect(existsSync(stateFile(f))).toBe(false);
    expect(rebasing(f)).toBe(false);
  }, TIMEOUT);

  test("a tracked edit made while continue waits for the turn is refused and nothing is pushed", async () => {
    const f = await fixture();
    await commitIn(f.tree, { "a.txt": "session-x\n" }, "feat: session x");
    await pushOther(f, { "a.txt": "target-a\n" }, "fix: target a");
    expect((await integrate(f.tree, { checks: [] })).output?.details.stage).toBe("conflict");
    await writeFile(join(f.tree, "a.txt"), "target-a\nsession-x\n");
    const before = remoteRef(f);
    const held = await holdLock(f.tree, { purpose: "turn" });
    const waiting = integrate(f.tree, { action: "continue" });
    try {
      expect(await settledWithin(waiting, 3000)).toBe(false);
      expect(rebasing(f)).toBe(false);
      await writeFile(join(f.tree, "b.txt"), "edited while waiting\n");
    } finally { await held.release(); }
    const refused = await waiting;
    expect(refusedText(refused, "index-preflight")).toContain("b.txt");
    expect(remoteRef(f)).toBe(before);
    expect(existsSync(stateFile(f))).toBe(false);
  }, TIMEOUT);

  test("cancelling the turn holder during its checks lets the next run in at once", async () => {
    const f = await fixture();
    const y = secondTree(f);
    await commitIn(f.tree, { "x.txt": "session-x\n" }, "feat: session x");
    await commitIn(y, { "y.txt": "session-y\n" }, "feat: session y");
    const before = remoteRef(f);
    const check = await slowCheck(f, 30);
    const controller = new AbortController();
    const holder = integrate(f.tree, { checks: [check.command] }, undefined, undefined, undefined, controller.signal);
    for (let i = 0; i < 100 && !(await check.lines()).length; i++) await Bun.sleep(100);
    expect(await check.lines()).toEqual(["start wt-x"]);
    controller.abort();
    expect(await settledWithin(holder, 10_000)).toBe(true);
    expect(remoteRef(f)).toBe(before);

    const next = await integrate(y, { checks: [] });
    expect(next.output?.details).toMatchObject({ ok: true, stage: "complete", moves: 0 });
    expect(next.output?.details.turnWaitSeconds).toBeLessThan(5);
  }, TIMEOUT);

  test("a turn holder killed during the checks fails the run explicitly and pushes nothing", async () => {
    const f = await fixture();
    await commitIn(f.tree, { "x.txt": "session-x\n" }, "feat: session x");
    const before = remoteRef(f);
    const script = join(f.root, "kill-turn.sh");
    await writeFile(script, `pkill -KILL -f -- ${JSON.stringify(`-Repository ${f.tree} .*-Purpose turn`)}\nsleep 20\n`);
    const started = performance.now();
    const { output, error } = await integrate(f.tree, { checks: [`bash ${script}`] });
    expect(output).toBeUndefined();
    expect(error?.message).toContain("git_integrate failed at lock: the local git_integrate turn holder exited early");
    expect(performance.now() - started).toBeLessThan(15_000);
    expect(remoteRef(f)).toBe(before);
  }, TIMEOUT);

  test("the continue refresh counts toward the target movement limit", async () => {
    const f = await fixture();
    await commitIn(f.tree, { "a.txt": "session-x\n" }, "feat: session x");
    await pushOther(f, { "a.txt": "target-a\n" }, "fix: target a");
    expect((await integrate(f.tree, { checks: [] })).output?.details.stage).toBe("conflict");
    const state = JSON.parse(await readFile(stateFile(f), "utf8"));
    await writeFile(stateFile(f), JSON.stringify({ ...state, moves: 3 }));
    const moved = await pushOther(f, { "c.txt": "c\n" }, "fix: target c");
    await writeFile(join(f.tree, "a.txt"), "target-a\nsession-x\n");
    const { error } = await integrate(f.tree, { action: "continue" });
    expect(error?.message).toContain("git_integrate failed at target-moved: origin refs/heads/main moved 4 times");
    expect(remoteRef(f)).toBe(moved);
    expect(existsSync(stateFile(f))).toBe(false);
    expect(rebasing(f)).toBe(false);
  }, TIMEOUT);

  test("a run stopped on a conflict releases the turn; its continue rebases onto the newer tip before checking once", async () => {
    const f = await fixture();
    const y = secondTree(f);
    await commitIn(f.tree, { "a.txt": "session-x\n" }, "feat: session x");
    await commitIn(y, { "y.txt": "session-y\n" }, "feat: session y");
    await commitIn(f.other, { "a.txt": "target-a\n" }, "fix: target a");
    git(f.other, ["push", "-q", "origin", "main"]);

    const check = await slowCheck(f, 0);
    const stopped = await integrate(f.tree, { checks: [check.command] });
    expect(stopped.output?.details.stage).toBe("conflict");
    expect(rebasing(f)).toBe(true);
    // 멈춘 세션은 차례를 쥐지 않는다. 다른 세션은 기다리지 않고 게시한다.
    const other = await integrate(y, { checks: [] });
    expect(other.output?.details).toMatchObject({ ok: true, stage: "complete", moves: 0 });
    expect(other.output?.details.turnWaitSeconds).toBeLessThan(5);

    await writeFile(join(f.tree, "a.txt"), "target-a\nsession-x\n");
    const done = await integrate(f.tree, { action: "continue" });
    expect(done.error).toBeUndefined();
    expect(done.output?.details).toMatchObject({ ok: true, stage: "complete", commitSha: remoteRef(f) });
    expect(git(f.tree, ["rev-parse", "HEAD~1"])).toBe(other.output!.details.commitSha);
    // 검사 전에 대상을 다시 받아 그 위에서 한 번만 검사한다(낡은 기준 검사 뒤 이동으로 다시 검사하지 않는다).
    expect(await check.lines()).toEqual(["start wt-x", "end wt-x"]);
  }, TIMEOUT);
});
