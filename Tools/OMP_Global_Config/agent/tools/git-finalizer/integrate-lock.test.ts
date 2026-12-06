// git_integrate: the integrate lock shared with git_finalize (split from integrate.test.ts).
import { describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { commitIn, finalizerScript, fixture, git, holdLock, integrate, isAncestor, lockScript, powerShell, readLockReply, remoteRef, settledWithin, TIMEOUT, useIntegrateEnvironment } from "./integrate-fixture";

useIntegrateEnvironment();

describe("integrate lock", () => {
  test("reads split UTF-8 JSON through the first newline", async () => {
    const bytes = new TextEncoder().encode('{"locked":false,"error":"잠금"}\r\n');
    const split = new ReadableStream<Uint8Array>({
      start(controller) { for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); controller.close(); },
    });
    expect(await readLockReply(split)).toEqual({ locked: false, error: "잠금" });
  });

  test("an expired lock wait reports busy without touching the checkout or remote", async () => {
    const f = await fixture();
    const head = git(f.tree, ["rev-parse", "HEAD"]);
    const index = git(f.tree, ["ls-files", "--stage"]);
    const held = await holdLock(f.tree);
    try {
      expect(held.reply.locked).toBe(true);
      const blocked = await holdLock(f.work, { wait: 1 });
      expect(blocked.reply).toMatchObject({ locked: false, busy: true });
      expect(blocked.reply.error).toContain("waiting for the repository finalizer lock");
      expect(await blocked.release()).toBe(2);
      expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(head);
      expect(git(f.tree, ["ls-files", "--stage"])).toBe(index);
      expect(remoteRef(f)).toBe(head);
    } finally { await held.release(); }
  }, TIMEOUT);

  test.skipIf(process.platform === "win32")("finalizer and integrate lock wait expiry is a tool error", async () => {
    const f = await fixture();
    const head = git(f.tree, ["rev-parse", "HEAD"]);
    const index = git(f.tree, ["ls-files", "--stage"]);
    const held = await holdLock(f.tree);
    const path = process.env.PATH;
    try {
      expect(held.reply.locked).toBe(true);
      // Same lock/expiry paths as production, with only the fixture deadlines shortened.
      const script = join(f.root, "finalizer.ps1");
      await writeFile(script, (await readFile(finalizerScript, "utf8")).replace("FromSeconds(120)", "FromSeconds(1)"));
      await writeFile(join(f.work, "a.txt"), "candidate\n");
      const request = join(f.root, "request.json");
      await writeFile(request, JSON.stringify({ cwd: f.work, files: ["a.txt"], message: "must not publish" }));
      const child = Bun.spawn([powerShell, "-NoProfile", "-File", script, "-Request", request], { cwd: f.work, stdout: "pipe" });
      const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      const finalizer = JSON.parse(text.trim().split("\n").at(-1)!);

      await writeFile(join(f.root, powerShell), `#!/usr/bin/env bash\nargs=("$@")\nfor (( i=0; i<\${#args[@]}; i++ )); do\n  if [[ "\${args[i]}" == -WaitSeconds ]]; then args[i+1]=1; fi\ndone\nexec "${Bun.which(powerShell)}" "\${args[@]}"\n`, { mode: 0o755 });
      process.env.PATH = `${f.root}:${path}`;
      const integrated = await integrate(f.tree, { checks: [] });
      expect(code).toBe(1);
      expect(finalizer).toMatchObject({ ok: false, stage: "lock", error: expect.stringContaining("Timed out waiting") });
      expect(finalizer.refusedBy).toBeUndefined();
      expect(integrated.output).toBeUndefined();
      expect(integrated.error?.message).toMatch(/git_integrate failed at lock:.*Timed out/);
      expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(head);
      expect(git(f.tree, ["ls-files", "--stage"])).toBe(index);
      expect(remoteRef(f)).toBe(head);
    } finally { process.env.PATH = path; await held.release(); }
  }, TIMEOUT);

  test("is the git_finalize mutex: a held lock makes finalizer.ps1 and git_integrate wait until it is released", async () => {
    const f = await fixture();
    await commitIn(f.tree, { "b.txt": "session-b\n" }, "feat: session b");
    // worktree에서 잡은 잠금과 main checkout의 finalizer.ps1이 같은 이름을 쓴다(공용 git dir + remote + ref).
    const held = await holdLock(f.tree);
    expect(held.reply.locked).toBe(true);
    await writeFile(join(f.work, "f.txt"), "finalized\n");
    const request = join(f.root, "request.json");
    await writeFile(request, JSON.stringify({ cwd: f.work, files: ["f.txt"], message: "docs: finalized" }));
    const finalizer = Bun.spawn({ cmd: [powerShell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", finalizerScript, "-Request", request], cwd: f.work, stdout: "pipe", stderr: "pipe" });
    expect(await settledWithin(finalizer.exited, 4000)).toBe(false);
    expect(await held.release()).toBe(0);
    expect(await finalizer.exited).toBe(0);
    const finalized = remoteRef(f);

    const again = await holdLock(f.work);
    expect(again.reply.locked).toBe(true);
    const integrating = integrate(f.tree, { checks: [] });
    expect(await settledWithin(integrating, 4000)).toBe(false);
    await again.release();
    const { output, error } = await integrating;
    expect(error).toBeUndefined();
    expect(output?.details).toMatchObject({ ok: true, stage: "complete" });
    expect(isAncestor(f, finalized, remoteRef(f))).toBe(true);
  }, TIMEOUT);

  test("releases when its parent dies or the hold limit passes", async () => {
    const f = await fixture();
    // 부모(도구 프로세스 역할)가 SIGKILL로 죽으면 보유자의 표준 입력이 닫혀 잠금이 풀린다.
    const parent = join(f.root, "parent.mjs");
    await writeFile(parent, [
      "import { spawn } from 'node:child_process';",
      `spawn(${JSON.stringify(powerShell)}, ['-NoProfile', '-File', ${JSON.stringify(lockScript)}, '-Repository', ${JSON.stringify(f.tree)}, '-Remote', 'origin', '-UpstreamRef', 'refs/heads/main', '-MaxHoldSeconds', '100'], { stdio: ['pipe', 'inherit', 'inherit'] });`,
      "setInterval(() => {}, 1000);",
    ].join("\n"));
    const host = Bun.spawn({ cmd: ["bun", parent], stdout: "pipe", stderr: "pipe" });
    expect((await readLockReply(host.stdout)).locked).toBe(true);
    host.kill("SIGKILL");
    await host.exited;
    const started = performance.now();
    const next = await holdLock(f.tree, { wait: 20 });
    expect(next.reply.locked).toBe(true);
    expect(performance.now() - started).toBeLessThan(15_000);
    await next.release();

    // 입력이 닫히지 않아도 상한이 지나면 놓고 종료 코드 3으로 끝난다.
    const stuck = await holdLock(f.tree, { maxHold: 2 });
    expect(stuck.reply.locked).toBe(true);
    expect(await stuck.child.exited).toBe(3);
    const after = await holdLock(f.tree, { wait: 5 });
    expect(after.reply.locked).toBe(true);
    await after.release();
  }, TIMEOUT);
});
