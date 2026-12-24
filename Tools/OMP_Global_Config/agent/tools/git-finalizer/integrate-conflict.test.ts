// git_integrate: committed range, paused rebase recovery, branch retention and vm_build evidence (split from integrate.test.ts).
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runResolve, runReview, spawnExec } from "../../extensions/lib/cross-review";
import { createRoutingLedger, readCrossReviewRecords } from "../../extensions/lib/routing-ledger";
import { commitIn, type Fixture, fixture, git, integrate, ledgers, pushOther, rebasing, refusedText, remoteFile, remoteRef, stateFile, TIMEOUT, useIntegrateEnvironment } from "./integrate-fixture";

useIntegrateEnvironment();

describe("git_integrate", () => {
  test("committed range rejects a later declared check failure before publishing", async () => {
    const f = await fixture();
    const wipe = "import { rmSync } from 'node:fs';\nexport const wipe = (path: string) => rmSync(path, { recursive: true });\n";
    await writeFile(join(f.tree, "wipe.ts"), wipe);
    const ledger = process.env.OMP_CROSS_REVIEW_LEDGER!;
    const deps = {
      cwd: f.tree, exec: spawnExec(), sessionId: "committed-range-test", snapshotRoot: join(ledgers, "snapshots"),
      readAll: () => readCrossReviewRecords(ledger), append: createRoutingLedger(ledger).append,
      complete: async () => ({ model: "openai-codex/gpt-6-astra", text: '{"findings":[]}' }),
    };
    const command = "bun build --target=node wipe.ts";
    const startedAt = Date.now() + 60_000;
    const success = { tool: "bash" as const, command, exitCode: 0, isError: false, output: "", startedAt, endedAt: startedAt + 1, dirs: [realpathSync(f.tree)] };
    const review = await runReview({ files: ["wipe.ts"], acceptance: "keep the reviewed source", authors: ["anthropic/claude-opus-5-5"], checks: [command], sessionRuns: [success] }, deps, new AbortController().signal);
    expect(await runResolve({ reviewId: review.reviewId, resolutions: [] }, deps)).toMatchObject({ pass: true });
    await commitIn(f.tree, { "wipe.ts": wipe }, "feat: reviewed wipe");
    const target = await pushOther(f, { "a.txt": "changed upstream\n" }, "advance target");
    const failedAt = startedAt + 10;
    const branch = [
      { type: "message", timestamp: new Date(failedAt).toISOString(), message: { role: "assistant", content: [{ type: "toolCall", id: "failed", name: "bash", arguments: { command } }] } },
      { type: "custom", customType: "cross-review-run-dirs", data: { toolCallId: "failed", dirs: success.dirs } },
      { type: "message", message: { role: "toolResult", toolCallId: "failed", timestamp: failedAt + 1, details: { exitCode: 1 }, isError: true } },
    ];
    const refused = await integrate(f.tree, { checks: [command] }, undefined, undefined, branch);
    expect(refused.output?.details).toMatchObject({ ok: false, stage: "cross-review" });
    expect(refused.output?.content[0]?.text).toContain(`Rerun \`${command}\``);
    expect(remoteRef(f)).toBe(target);
    const rerun = { ...success, startedAt: failedAt + 2, endedAt: failedAt + 3 };
    expect(await runResolve({ reviewId: review.reviewId, resolutions: [], sessionRuns: [rerun] }, deps)).toMatchObject({ pass: true });
    const published = await integrate(f.tree, { checks: [command] }, undefined, undefined, branch);
    expect(published.output?.details).toMatchObject({ ok: true, stage: "complete" });
    expect(remoteFile(f, "wipe.ts")).toBe(wipe.trim());
  }, TIMEOUT);

  test("committed range rejects a later failed resolve of the same blob with no failed check", async () => {
    const f = await fixture();
    const source = (retries: number) => `import { rmSync } from 'node:fs';\nexport const wipe = (path: string) => rmSync(path, { recursive: true, maxRetries: ${retries} });\n`;
    const file = "wipe.ts";
    await writeFile(join(f.tree, file), source(1));
    const second = join(f.tree, "b.ts");
    const before = "export const b = 1;\n";
    await writeFile(second, before);
    const ledger = process.env.OMP_CROSS_REVIEW_LEDGER!;
    const deps = {
      cwd: f.tree, exec: spawnExec(), sessionId: "committed-range-resolve-411", snapshotRoot: join(ledgers, "snapshots"),
      readAll: () => readCrossReviewRecords(ledger), append: createRoutingLedger(ledger).append,
      complete: async () => ({ model: "openai-codex/gpt-6-astra", text: '{"findings":[]}' }),
    };
    const command = `test -s ${file}`;
    const { reviewId } = await runReview({ files: [file, "b.ts"], acceptance: "Keep the reviewed source", authors: ["anthropic/claude-opus-5-5"], checks: [command] }, deps, new AbortController().signal);
    await commitIn(f.tree, { [file]: source(2) }, "feat: current wipe");
    const check = Bun.spawnSync(["bash", "-c", command], { cwd: f.tree, env: process.env });
    expect(check.exitCode).toBe(0);
    const startedAt = Date.now() + 1_000;
    const pass = await runResolve({
      reviewId, resolutions: [], unreviewedAcknowledgements: [{ path: file, evidence: command }],
      sessionRuns: [{ tool: "bash", command, exitCode: 0, isError: false, output: "", startedAt, endedAt: startedAt + 1, dirs: [realpathSync(f.tree)] }],
    }, deps);
    expect(pass.pass).toBe(true);
    expect((await runResolve({ reviewId, resolutions: [] }, deps)).pass).toBe(true);
    await writeFile(second, "export const b = 2;\n");
    const fail = await runResolve({ reviewId, resolutions: [] }, deps);
    expect(fail).toMatchObject({ pass: false, unreviewedBlocking: ["b.ts"] });
    expect(fail.files.find(row => row.path === file)).toEqual(pass.files.find(row => row.path === file));
    await writeFile(second, before);
    const target = remoteRef(f);
    const refused = await integrate(f.tree, { checks: [command] });
    expect(refused.output?.details).toMatchObject({ ok: false, stage: "cross-review" });
    expect(refused.output?.content[0]?.text).toContain("Committed review required");
    expect(remoteRef(f)).toBe(target);
  }, TIMEOUT);

  test("a resolved code conflict must pass the git_finalize review gate before the rebase continues", async () => {
    // 푼 내용이 주석만 다르면 게이트가 검토를 요구하지 않으므로 세 판의 코드 자체를 다르게 둔다.
    const wipe = (retries: number) => `import { rmSync } from "node:fs";\nexport const wipe = (path: string) => rmSync(path, { recursive: true, maxRetries: ${retries} });\n`;
    const f = await fixture({ "wipe.ts": "export const wipe = (_path: string) => undefined;\n" });
    await commitIn(f.tree, { "wipe.ts": wipe(1) }, "feat: session wipe");
    const targetSha = await pushOther(f, { "wipe.ts": wipe(2) }, "fix: target wipe");
    expect((await integrate(f.tree, { checks: ["bun build --target=node wipe.ts"] })).output?.details.stage).toBe("conflict");
    await writeFile(join(f.tree, "wipe.ts"), wipe(3));
    // 세션(편집기)이 먼저 stage해 충돌 목록과 작업 트리 변경에서 사라져도 게이트를 지나지 못한다.
    git(f.tree, ["add", "wipe.ts"]);
    const index = git(f.tree, ["ls-files", "--stage"]);
    const head = git(f.tree, ["rev-parse", "HEAD"]);

    const refused = await integrate(f.tree, { action: "continue" });
    expect(refusedText(refused, "cross-review")).toContain("git_integrate failed at cross-review");
    expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(head);
    expect(git(f.tree, ["ls-files", "--stage"])).toBe(index);
    expect(rebasing(f)).toBe(true);
    expect(remoteRef(f)).toBe(targetSha);

    const ledger = process.env.OMP_CROSS_REVIEW_LEDGER!;
    const store = createRoutingLedger(ledger);
    const deps = {
      cwd: f.tree, sessionId: "integrate-test", mainModel: "anthropic/claude-opus-5-5", exec: spawnExec(),
      readAll: () => readCrossReviewRecords(ledger), append: (record: Parameters<typeof store.append>[0]) => store.append(record),
      snapshotRoot: join(ledgers, "snapshots"),
      complete: async () => ({ model: "openai-codex/gpt-6-astra", text: "{\"findings\":[]}" }),
    };
    const startedAt = Date.UTC(2100, 0);
    const review = await runReview({ files: ["wipe.ts"], acceptance: "keeps both wipes", authors: ["main"], checks: ["./check"], sessionRuns: [{ tool: "bash", command: "./check", exitCode: 0, isError: false, output: "", startedAt, endedAt: startedAt + 1, dirs: [realpathSync(f.tree)] }] }, deps, new AbortController().signal);
    expect((await runResolve({ reviewId: review.reviewId, resolutions: [] }, deps)).pass).toBe(true);

    if (process.platform !== "win32") {
      const path = process.env.PATH;
      await writeFile(join(f.root, "git"), `#!/bin/sh\nif [ "$*" = 'rev-parse -q --verify :wipe.ts' ]; then echo 'fixture: index read failed' >&2; exit 128; fi\nexec "${Bun.which("git")}" "$@"\n`, { mode: 0o755 });
      process.env.PATH = `${f.root}:${path}`;
      try {
        const unreadable = await integrate(f.tree, { action: "continue" });
        expect(unreadable.output).toBeUndefined();
        expect(unreadable.error?.message).toContain("fixture: index read failed");
        expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(head);
        expect(git(f.tree, ["ls-files", "--stage"])).toBe(index);
        expect(rebasing(f)).toBe(true);
        expect(remoteRef(f)).toBe(targetSha);
      } finally { process.env.PATH = path; }
    }

    const passed = await integrate(f.tree, { action: "continue" });
    expect(passed.error).toBeUndefined();
    expect(passed.output?.details.stage).toBe("complete");
    expect(remoteFile(f, "wipe.ts")).toBe(wipe(3).trim());
  }, TIMEOUT);

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an unreadable paused rebase identity is an I/O error", async () => {
    const f = await fixture();
    await commitIn(f.tree, { "a.txt": "session\n" }, "session change");
    const tip = await pushOther(f, { "a.txt": "target\n" }, "target change");
    expect((await integrate(f.tree, { checks: [] })).output?.details.stage).toBe("conflict");
    const headName = join(git(f.tree, ["rev-parse", "--absolute-git-dir"]), "rebase-merge", "head-name");
    await chmod(headName, 0);
    try {
      const failed = await integrate(f.tree, { action: "continue" });
      expect(failed.output).toBeUndefined();
      expect(failed.error?.message).toMatch(/EACCES.*head-name/);
      expect(rebasing(f)).toBe(true);
      expect(remoteRef(f)).toBe(tip);
    } finally { await chmod(headName, 0o644); }
  }, TIMEOUT);

  test("explicit abort recovers a paused rebase even if its state file is truncated", async () => {
    const f = await fixture();
    const head = await commitIn(f.tree, { "a.txt": "session\n" }, "session change");
    const tip = await pushOther(f, { "a.txt": "target\n" }, "target change");
    expect((await integrate(f.tree, { checks: [] })).output?.details.stage).toBe("conflict");
    await writeFile(stateFile(f), "{");
    const result = await integrate(f.tree, { action: "abort" });
    expect(result.error).toBeUndefined();
    expect(result.output?.details).toMatchObject({ ok: true, stage: "aborted", head });
    expect(result.output?.content[0].text).toContain(`Current HEAD: ${head}; original HEAD unknown`);
    expect(result.output?.content[0].text).toContain("verification was skipped");
    expect(rebasing(f)).toBe(false);
    expect(existsSync(stateFile(f))).toBe(false);
    expect(remoteRef(f)).toBe(tip);
  }, TIMEOUT);

  test("abort rejects a well-formed unsupported state without touching the paused rebase", async () => {
    const f = await fixture();
    await commitIn(f.tree, { "a.txt": "session\n" }, "session change");
    const tip = await pushOther(f, { "a.txt": "target\n" }, "target change");
    expect((await integrate(f.tree, { checks: [] })).output?.details.stage).toBe("conflict");
    const index = git(f.tree, ["ls-files", "--stage"]);
    const path = stateFile(f);
    const unsupported = JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), version: 2 });
    await writeFile(path, unsupported);
    const result = await integrate(f.tree, { action: "abort" });
    expect(result.output).toBeUndefined();
    expect(result.error?.message).toContain("unsupported paused state");
    expect(rebasing(f)).toBe(true);
    expect(await readFile(path, "utf8")).toBe(unsupported);
    expect(git(f.tree, ["ls-files", "--stage"])).toBe(index);
    expect(remoteRef(f)).toBe(tip);
  }, TIMEOUT);

  test("a resolved visible artifact with an added middle dot remains blocked", async () => {
    const f = await fixture({ "report.html": "<p>base</p>\n" });
    await commitIn(f.tree, { "report.html": "<p>session</p>\n" }, "session artifact");
    const tip = await pushOther(f, { "report.html": "<p>target</p>\n" }, "target artifact");
    expect((await integrate(f.tree, { checks: [] })).output?.details.stage).toBe("conflict");
    await writeFile(join(f.tree, "report.html"), "<p>저장·보관</p>\n");
    git(f.tree, ["add", "report.html"]);
    const index = git(f.tree, ["ls-files", "--stage"]);
    const head = git(f.tree, ["rev-parse", "HEAD"]);
    const result = await integrate(f.tree, { action: "continue" });
    expect(refusedText(result, "slop-gate")).toContain("report.html");
    expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(head);
    expect(git(f.tree, ["ls-files", "--stage"])).toBe(index);
    expect(remoteRef(f)).toBe(tip);
    expect(rebasing(f)).toBe(true);
  }, TIMEOUT);

  test("continue refuses staged markers of the repository's marker size, also with the apply rebase backend configured", async () => {
    const f = await fixture({ ".gitattributes": "a.txt conflict-marker-size=10\n" });
    git(f.work, ["config", "rebase.backend", "apply"]);
    await commitIn(f.tree, { "a.txt": "session-a\n" }, "feat: session");
    await pushOther(f, { "a.txt": "target-a\n" }, "fix: target");
    expect((await integrate(f.tree, { checks: [] })).output?.details.stage).toBe("conflict");
    expect(await readFile(join(f.tree, "a.txt"), "utf8")).toContain("<<<<<<<<<< ");
    git(f.tree, ["add", "a.txt"]);
    expect(refusedText(await integrate(f.tree, { action: "continue" }), "conflict")).toContain("conflict markers remain in: a.txt");
    await writeFile(join(f.tree, "a.txt"), "target-a\nsession-a\n");
    const done = await integrate(f.tree, { action: "continue" });
    expect(done.error).toBeUndefined();
    expect(done.output?.details.stage).toBe("complete");
    expect(remoteFile(f, "a.txt")).toBe("target-a\nsession-a");
  }, TIMEOUT);

  test("continue reports a conflict the paused state never listed instead of staging it", async () => {
    const f = await fixture({ "m.txt": "base-m\n" });
    await commitIn(f.tree, { "a.txt": "session-a\n", "m.txt": "session-m\n" }, "feat: session");
    await pushOther(f, { "a.txt": "target-a\n", "m.txt": "target-m\n" }, "fix: target");
    expect((await integrate(f.tree, { checks: [] })).output?.details.stage).toBe("conflict");
    // A rebase paused by the previous tool version kept the source manifest conflict out of the session's list.
    const path = stateFile(f);
    await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), pending: ["a.txt"] }));
    await writeFile(join(f.tree, "a.txt"), "target-a\nsession-a\n");
    const reported = await integrate(f.tree, { action: "continue" });
    expect(reported.output?.details).toMatchObject({ ok: false, stage: "conflict", conflicts: [{ path: "m.txt", kind: "both-modified" }] });
    expect(rebasing(f)).toBe(true);
    expect(git(f.tree, ["diff", "--name-only", "--diff-filter=U"]).split("\n").sort()).toEqual(["a.txt", "m.txt"]);
    await writeFile(join(f.tree, "m.txt"), "target-m\n");
    const done = await integrate(f.tree, { action: "continue" });
    expect(done.error).toBeUndefined();
    expect(done.output?.details.stage).toBe("complete");
    expect(remoteFile(f, "a.txt")).toBe("target-a\nsession-a");
    expect(remoteFile(f, "m.txt")).toBe("target-m");
  }, TIMEOUT);

  test("the session branch's remote copy follows only its own upstream and only when HEAD is the rebased tip", async () => {
    const f = await fixture();
    const base = git(f.tree, ["rev-parse", "HEAD"]);
    await commitIn(f.tree, { "b.txt": "session-b\n" }, "feat: session b");
    git(f.tree, ["push", "-q", "-u", "origin", "wt/x"]);
    const published = remoteRef(f, "refs/heads/wt/x");
    await pushOther(f, { "a.txt": "target-a\n" }, "fix: target a");
    // 실패한 검사가 HEAD를 옮겼으면 원격 사본을 그 HEAD로 바꾸지 않는다.
    const script = join(f.root, "detach.sh");
    await writeFile(script, `git checkout -q --detach ${base}\nexit 1\n`);
    const failed = await integrate(f.tree, { checks: [`bash ${script}`] });
    expect(failed.error?.message).toContain("git_integrate failed at checks");
    expect(failed.error?.message).toContain("the remote copy was left unchanged");
    expect(remoteRef(f, "refs/heads/wt/x")).toBe(published);
    git(f.tree, ["checkout", "-q", "wt/x"]);
    // 다른(공용) 브랜치를 따라가는 세션 브랜치는 그 브랜치를 움직이지 않는다.
    git(f.other, ["push", "-q", "origin", `${base}:refs/heads/develop`]);
    git(f.tree, ["config", "branch.wt/x.merge", "refs/heads/develop"]);
    const done = await integrate(f.tree, { checks: [] });
    expect(done.output?.details).toMatchObject({ ok: true, stage: "complete" });
    expect(done.output?.details.branchSync).toContain("not its own refs/heads/wt/x");
    expect(remoteRef(f, "refs/heads/develop")).toBe(base);
  }, TIMEOUT);

  test("keeps wt/nightly-* (updated only) and a session copy that holds commits from elsewhere", async () => {
    const f = await fixture();
    const before = git(f.work, ["rev-parse", "HEAD"]);
    // 야간 브랜치는 아침 보고가 읽으므로 지우지 않고 rebase된 tip으로 맞춘다. 날짜 뒤에 접미사가 붙어도 같다.
    git(f.tree, ["checkout", "-q", "-b", "wt/nightly-20261106-extra"]);
    await commitIn(f.tree, { "b.txt": "nightly-b\n" }, "feat: nightly b");
    git(f.tree, ["push", "-q", "-u", "origin", "wt/nightly-20261106-extra"]);
    await pushOther(f, { "a.txt": "target-a\n" }, "fix: target a");
    const nightly = await integrate(f.tree, { checks: [] });
    expect(nightly.output?.details).toMatchObject({ ok: true, stage: "complete" });
    expect(remoteRef(f)).toBe(nightly.output?.details.commitSha);
    expect(remoteRef(f)).not.toBe(before);
    expect(git(f.work, ["rev-parse", "HEAD"])).toBe(before);
    expect(nightly.output?.details.mainCheckoutSynced).toBeNull();
    expect(nightly.output?.details.mainCheckout).toContain("wt/nightly-* policy");
    expect(nightly.output?.content[0].text).toContain("Main checkout: skipped");
    expect(nightly.output?.content[0].text).not.toContain("WARNING: Main checkout not synchronized");
    expect(remoteRef(f, "refs/heads/wt/nightly-20261106-extra")).toBe(remoteRef(f));
    // 야간 브랜치는 로컬도 그대로다.
    expect(nightly.output?.details.localBranch).toContain("wt/nightly-* stays");
    expect(git(f.tree, ["symbolic-ref", "--short", "HEAD"])).toBe("wt/nightly-20261106-extra");
    // 다른 곳에서 세션 원격 사본에 커밋을 올렸으면 그 사본을 지우지 않는다.
    git(f.tree, ["checkout", "-q", "wt/x"]);
    git(f.tree, ["reset", "-q", "--hard", remoteRef(f)]);
    await commitIn(f.tree, { "c.txt": "session-c\n" }, "feat: session c");
    git(f.tree, ["push", "-q", "-u", "origin", "wt/x"]);
    git(f.other, ["fetch", "-q", "origin", "wt/x"]);
    git(f.other, ["checkout", "-q", "-b", "foreign", "FETCH_HEAD"]);
    const foreign = await commitIn(f.other, { "d.txt": "foreign-d\n" }, "feat: foreign d");
    git(f.other, ["push", "-q", "origin", "foreign:wt/x"]);
    git(f.other, ["checkout", "-q", "main"]);
    const kept = await integrate(f.tree, { checks: [] });
    expect(kept.output?.details).toMatchObject({ ok: true, stage: "complete" });
    expect(kept.output?.details.branchSync).toContain("has commits this worktree did not start from");
    expect(remoteRef(f, "refs/heads/wt/x")).toBe(foreign);
    // 원격 사본을 남긴 경우 로컬 브랜치도 남긴다.
    expect(kept.output?.details.localBranch).toBe("the local branch was kept because its remote copy was kept");
    expect(git(f.tree, ["symbolic-ref", "--short", "HEAD"])).toBe("wt/x");
  }, TIMEOUT);

  // 앞선 실행이 rebase만 마치고 멈춘 상태: 로컬은 rebase된 커밋, 원격 사본은 rebase 전 커밋이다(2026-12-24 G31 게시 때 실제로 남았다).
  async function leftRebased(): Promise<{ f: Fixture; stale: string }> {
    const f = await fixture();
    const stale = await commitIn(f.tree, { "b.txt": "session-b\n" }, "feat: session b");
    git(f.tree, ["push", "-q", "-u", "origin", "wt/x"]);
    await pushOther(f, { "a.txt": "target-a\n" }, "fix: target a");
    git(f.tree, ["fetch", "-q", "origin", "main"]);
    git(f.tree, ["rebase", "-q", "FETCH_HEAD"]);
    expect(git(f.tree, ["rev-parse", "HEAD"])).not.toBe(stale);
    expect(remoteRef(f, "refs/heads/wt/x")).toBe(stale);
    return { f, stale };
  }
  const remoteCopyGone = (f: Fixture) => git(f.root, ["--git-dir", f.remote, "show-ref", "--verify", "--quiet", "refs/heads/wt/x"], 1);

  test("a retry after an earlier run left the branch rebased still deletes the session's own old copy", async () => {
    const { f } = await leftRebased();
    const { output } = await integrate(f.tree, { checks: [] });
    expect(output?.details).toMatchObject({ ok: true, stage: "complete", branchSync: "deleted origin refs/heads/wt/x (its work is in main)" });
    remoteCopyGone(f);
    expect(output?.details.localBranch).toContain("removed the local branch wt/x");
  }, TIMEOUT);

  test("with nothing to publish it clears an old copy left behind, and the next commit publishes normally", async () => {
    const { f } = await leftRebased();
    git(f.tree, ["push", "-q", "origin", "HEAD:main"]);
    const { output } = await integrate(f.tree, { checks: [] });
    expect(output?.details).toMatchObject({ ok: true, stage: "up-to-date", branchSync: "deleted origin refs/heads/wt/x (its work is in main)" });
    remoteCopyGone(f);
    git(f.tree, ["symbolic-ref", "-q", "HEAD"], 1);
    const next = await commitIn(f.tree, { "c.txt": "session-c\n" }, "feat: session c");
    expect((await integrate(f.tree, { checks: [] })).output?.details).toMatchObject({ ok: true, stage: "complete", commitSha: next });
  }, TIMEOUT);

  test("keeps an old copy whose work is not all in the target, or that this branch never held", async () => {
    // 이 브랜치가 올렸지만 로컬에서 버린 커밋: 원격 사본이 그 작업의 유일한 사본이다.
    const dropped = await fixture();
    await commitIn(dropped.tree, { "b.txt": "only here\n" }, "feat: dropped locally");
    git(dropped.tree, ["push", "-q", "-u", "origin", "wt/x"]);
    const only = git(dropped.tree, ["rev-parse", "HEAD"]);
    git(dropped.tree, ["reset", "-q", "--hard", "HEAD~1"]);
    const kept = await integrate(dropped.tree, { checks: [] });
    expect(kept.output?.details.stage).toBe("up-to-date");
    expect(kept.output?.details.branchSync).toContain("has commits this worktree did not start from");
    expect(remoteRef(dropped, "refs/heads/wt/x")).toBe(only);
    expect(git(dropped.tree, ["symbolic-ref", "--short", "HEAD"])).toBe("wt/x");
    // 공백만 다르게 고쳐 게시했으면 옛 내용은 대상에 없다(git cherry는 둘을 같다고 본다).
    const amended = await fixture();
    const spaced = await commitIn(amended.tree, { "c.txt": "A B\n" }, "feat: spaced");
    git(amended.tree, ["push", "-q", "-u", "origin", "wt/x"]);
    await writeFile(join(amended.tree, "c.txt"), "AB\n");
    git(amended.tree, ["commit", "-q", "-a", "--amend", "-m", "feat: joined"]);
    expect((await integrate(amended.tree, { checks: [] })).output?.details).toMatchObject({ ok: true, stage: "complete" });
    expect(remoteRef(amended, "refs/heads/wt/x")).toBe(spaced);
    // merge 커밋에만 있는 변경은 git cherry가 건너뛰고, 서로 지우면 합친 트리도 같다. 그래도 게시된 적이 없으므로 남긴다.
    const merged = await fixture();
    for (const [name, step] of [["b1", "add"], ["b2", "remove"]] as const) {
      await pushOther(merged, { [`${name}.txt`]: `${name}\n` }, `fix: target ${name}`);
      git(merged.tree, ["fetch", "-q", "origin", "main"]);
      git(merged.tree, ["merge", "-q", "--no-ff", "--no-commit", "FETCH_HEAD"]);
      if (step === "add") await writeFile(join(merged.tree, "only.txt"), "merge only\n");
      git(merged.tree, step === "add" ? ["add", "only.txt"] : ["rm", "-q", "-f", "only.txt"]);
      git(merged.tree, ["commit", "-q", "-m", `merge ${name}`]);
    }
    const mergeTip = git(merged.tree, ["rev-parse", "HEAD"]);
    git(merged.tree, ["push", "-q", "-u", "origin", "wt/x"]);
    git(merged.tree, ["reset", "-q", "--hard", remoteRef(merged)]);
    expect((await integrate(merged.tree, { checks: [] })).output?.details.stage).toBe("up-to-date");
    expect(remoteRef(merged, "refs/heads/wt/x")).toBe(mergeTip);
    // 검사가 실패하면 아직 게시한 것이 없으므로 옛 사본을 바꾸지 않는다.
    const failing = await leftRebased();
    expect((await integrate(failing.f.tree, { checks: ["exit 1"] })).error?.message).toContain("git_integrate failed at checks");
    expect(remoteRef(failing.f, "refs/heads/wt/x")).toBe(failing.stale);
    // 같은 변경이라도 다른 곳에서 올린 커밋이면 이 worktree의 것이 아니다.
    const { f, stale } = await leftRebased();
    git(f.other, ["fetch", "-q", "origin", "wt/x"]);
    git(f.other, ["checkout", "-q", "-b", "foreign", "FETCH_HEAD"]);
    git(f.other, ["commit", "-q", "--amend", "-m", "feat: reworded elsewhere"]);
    git(f.other, ["push", "-q", "--force", "origin", "foreign:wt/x"]);
    const foreign = remoteRef(f, "refs/heads/wt/x");
    expect(foreign).not.toBe(stale);
    expect((await integrate(f.tree, { checks: [] })).output?.details.branchSync).toContain("has commits this worktree did not start from");
    expect(remoteRef(f, "refs/heads/wt/x")).toBe(foreign);
  }, TIMEOUT);

  test("keeps the local branch attached when the re-attach record cannot be written", async () => {
    const f = await fixture();
    await commitIn(f.tree, { "b.txt": "session-b\n" }, "feat: session b");
    await mkdir(git(f.tree, ["rev-parse", "--path-format=absolute", "--git-path", "git-integrate-retired.json"]), { recursive: true });
    const { output, error } = await integrate(f.tree, { checks: [] });
    expect(error).toBeUndefined();
    expect(output?.details.localBranch).toContain("the local branch was kept: could not write");
    expect(git(f.tree, ["symbolic-ref", "--short", "HEAD"])).toBe("wt/x");
    expect(git(f.tree, ["rev-parse", "wt/x"])).toBe(remoteRef(f));
  }, TIMEOUT);

  test("abort after a conflict in a re-rebase returns to the head from before start", async () => {
    const f = await fixture();
    const origHead = await commitIn(f.tree, { "a.txt": "session-a\n" }, "feat: session a");
    await pushOther(f, { "b.txt": "target-b\n" }, "fix: target b");
    const script = join(f.root, "conflicting-move.sh");
    const marker = JSON.stringify(`${script}.done`);
    // 첫 rebase는 깨끗하고, 첫 검사 도중 다른 세션이 같은 줄을 고쳐 두 번째 rebase가 충돌한다.
    await writeFile(script, [
      `if [ ! -f ${marker} ]; then`,
      `  touch ${marker}`,
      `  cd ${JSON.stringify(f.other)} && git pull -q --ff-only && echo target-a > a.txt && git commit -q -am 'fix: target a' && git push -q origin main`,
      "fi",
    ].join("\n"));
    const stopped = await integrate(f.tree, { checks: [`bash ${script}`] });
    expect(stopped.output?.details).toMatchObject({ ok: false, stage: "conflict" });
    expect(git(f.tree, ["rev-parse", "ORIG_HEAD"])).not.toBe(origHead);
    const aborted = await integrate(f.tree, { action: "abort" });
    expect(aborted.error).toBeUndefined();
    expect(aborted.output?.details).toMatchObject({ stage: "aborted", head: origHead });
    expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(origHead);
    expect(git(f.tree, ["status", "--porcelain"])).toBe("");
    expect(existsSync(stateFile(f))).toBe(false);
  }, TIMEOUT);

  test("refuses the main checkout, detached HEAD, the target branch, tracked changes and guarded check commands", async () => {
    const f = await fixture();
    expect(refusedText(await integrate(f.work, { checks: [] }), "repository")).toContain("main checkout");
    expect(refusedText(await integrate(f.tree, { checks: ["git push origin main"] }), "command-guard")).toContain("refused by the command guard");
    await writeFile(join(f.tree, "a.txt"), "dirty\n");
    expect(refusedText(await integrate(f.tree, { checks: [] }), "index-preflight")).toContain("tracked changes are present");
    git(f.tree, ["checkout", "-q", "--", "a.txt"]);
    expect(refusedText(await integrate(f.tree, { checks: [], target: "wt/x" }), "repository")).toContain("is on the target branch wt/x");
    git(f.tree, ["checkout", "-q", "--detach"]);
    expect(refusedText(await integrate(f.tree, { checks: [] }), "repository")).toContain("HEAD is detached");
    expect(remoteRef(f)).toBe(git(f.work, ["rev-parse", "HEAD"]));
  }, TIMEOUT);

  describe("Linux-unbuildable code with vm_build evidence", () => {
    const savedLedger = process.env.CUELO_VM_BUILD_LEDGER;
    afterAll(() => {
      if (savedLedger === undefined) delete process.env.CUELO_VM_BUILD_LEDGER; else process.env.CUELO_VM_BUILD_LEDGER = savedLedger;
    });
    async function vbFixture() {
      const f = await fixture({ "App/Main.vb": "Module Main\nEnd Module\n" });
      const session = await commitIn(f.tree, { "App/Main.vb": "Module Main\n  Sub Run()\n  End Sub\nEnd Module\n" }, "feat: vb change");
      process.env.CUELO_VM_BUILD_LEDGER = join(f.root, "builds.jsonl");
      return { f, session };
    }
    async function record(f: Fixture, commit: string, commonDir = realpathSync(join(f.work, ".git"))) {
      const row = { version: 1, at: "2026-11-30T00:00:00.000Z", commonDir, repo: f.tree, host: "vm", vmPath: "D:\\r",
        commit, tree: git(f.tree, ["rev-parse", `${commit}^{tree}`]), project: "App/App.vbproj", action: "build", engine: "msbuild", exitCode: 0 };
      await writeFile(process.env.CUELO_VM_BUILD_LEDGER!, `${JSON.stringify(row)}\n`, { flag: "a" });
    }

    test("without a check or a matching record it refuses and names the vm_build to run", async () => {
      const { f, session } = await vbFixture();
      const text = refusedText(await integrate(f.tree, { checks: [] }), "finalize-checks");
      expect(text).toContain(`a passing vm_build of the integrated tree ${git(f.tree, ["rev-parse", `${session}^{tree}`])}`);
      expect(text).toContain(`vm_build with revision ${session} and project`);
      expect(text).toContain("(the current commit of wt/x; the rebase onto main changed nothing)");
      expect(remoteRef(f)).toBe(git(f.work, ["rev-parse", "HEAD"]));
    }, TIMEOUT);

    test("with only a source-check script or a same-tree record from another repository it refuses; this repository's record publishes", async () => {
      const { f, session } = await vbFixture();
      const script = join(f.root, "source-check.py");
      await writeFile(script, "print('source ok')\n");
      const checks = [`python3 ${script}`];
      const other = join(f.root, "other-repo");
      await mkdir(other);
      git(other, ["init", "-q"]);
      await record(f, session, realpathSync(join(other, ".git")));
      const text = refusedText(await integrate(f.tree, { checks }), "finalize-checks");
      expect(text).toContain(`vm_build with revision ${session}`);
      await record(f, session);
      const { output, error } = await integrate(f.tree, { checks });
      expect(error).toBeUndefined();
      expect(output?.details).toMatchObject({ ok: true, stage: "complete", commitSha: session, vmBuild: { commit: session }, checks: [{ command: checks[0] }] });
      expect(remoteRef(f)).toBe(session);
    }, TIMEOUT);

    test("a passing vm_build of the identical tree discharges the integration check and publishes", async () => {
      const { f, session } = await vbFixture();
      await record(f, session);
      const { output, error } = await integrate(f.tree, { checks: [] });
      expect(error).toBeUndefined();
      expect(output?.details).toMatchObject({ ok: true, stage: "complete", commitSha: session, vmBuild: { commit: session, project: "App/App.vbproj" } });
      expect(output?.content[0].text).toContain("Integration check: vm_build passed for the identical tree");
      expect(remoteRef(f)).toBe(session);
    }, TIMEOUT);

    test("when the rebase changes the tree it refuses with the rebased revision to build, and that build is accepted on retry", async () => {
      const { f, session } = await vbFixture();
      await record(f, session);
      await pushOther(f, { "a.txt": "target-a\n" }, "fix: target a");
      const text = refusedText(await integrate(f.tree, { checks: [] }), "finalize-checks");
      expect(text).toContain(`The recorded vm_build passed for wt/x at ${session}, but rebasing onto main`);
      const rebased = /vm_build with revision ([0-9a-f]{40})/.exec(text)?.[1];
      expect(rebased).toBeDefined();
      expect(git(f.tree, ["rev-parse", `refs/cuelo/integrate-failed/wt/x/${rebased}`])).toBe(rebased!);
      expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(session);
      await record(f, rebased!);
      const { output, error } = await integrate(f.tree, { checks: [] });
      expect(error).toBeUndefined();
      expect(output?.details).toMatchObject({ ok: true, stage: "complete", vmBuild: { commit: rebased } });
      expect(git(f.root, ["--git-dir", f.remote, "rev-parse", `${remoteRef(f)}^{tree}`])).toBe(git(f.tree, ["rev-parse", `${rebased}^{tree}`]));
    }, TIMEOUT);

    test("finalizeChecksWaiver with a stated reason publishes without a dialog and records the reason", async () => {
      const { f } = await vbFixture();
      const session = await commitIn(f.tree, { " lead.vb": "Module Lead\nEnd Module\n" }, "feat: leading-space file");
      const waived = await integrate(f.tree, { checks: [], finalizeChecksWaiver: "VM build verified by hand" });
      expect(waived.error).toBeUndefined();
      expect(waived.output?.details).toMatchObject({ ok: true, stage: "complete", commitSha: session, integrationWaiver: "VM build verified by hand" });
    }, TIMEOUT);
  });
});
