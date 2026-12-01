import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runResolve, runReview, spawnExec } from "../../extensions/lib/cross-review";
import { createRoutingLedger, readCrossReviewRecords } from "../../extensions/lib/routing-ledger";
import { finalizeTool, type ToolApi } from "./index";

const schema: object = new Proxy(function schema() {}, { get: () => schema, apply: () => schema });

test("git_finalize refuses a matching later failed resolve before staging", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "finalizer-411-")));
  const cwd = join(dir, "work");
  const oldLedger = process.env.OMP_CROSS_REVIEW_LEDGER;
  const ledger = join(dir, "ledger.jsonl");
  process.env.OMP_CROSS_REVIEW_LEDGER = ledger;
  const gitEnv = Object.entries(process.env).filter(([key]) => /^GIT_/i.test(key));
  for (const [key] of gitEnv) delete process.env[key];
  try {
    mkdirSync(cwd);
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], { cwd, env: process.env, stdout: "pipe", stderr: "pipe" });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return result.stdout.toString().trim();
    };
    git("init", "-q");
    git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
    const head = git("rev-parse", "HEAD");
    const path = "a.ts";
    const source = join(cwd, path);
    writeFileSync(source, "export const a = 1;\n");
    const second = join(cwd, "b.ts");
    const before = "export const b = 1;\n";
    writeFileSync(second, before);
    const deps = {
      cwd, exec: spawnExec(), sessionId: "finalizer-411", snapshotRoot: join(dir, "snapshots"),
      readAll: () => readCrossReviewRecords(ledger), append: createRoutingLedger(ledger).append,
      complete: async () => ({ model: "openai-codex/reviewer-fixture", text: '{"findings":[]}' }),
    };
    const command = `test -s ${path}`;
    const signal = new AbortController().signal;
    const { reviewId } = await runReview({ files: [path, "b.ts"], authors: ["anthropic/claude-opus-5-5"], acceptance: "Current reviewed source is present", checks: [command] }, deps, signal);
    writeFileSync(source, "export const a = 2;\n");
    const check = Bun.spawnSync(["bash", "-c", command], { cwd, env: process.env });
    expect(check.exitCode).toBe(0);
    const startedAt = Date.now() + 1_000;
    const pass = await runResolve({ reviewId, resolutions: [], unreviewedAcknowledgements: [{ path, evidence: command }], sessionRuns: [
      { tool: "bash", command, exitCode: check.exitCode!, isError: false, output: "", startedAt, endedAt: startedAt + 1, dirs: [cwd] },
    ] }, deps);
    expect(pass.pass).toBe(true);
    expect((await runResolve({ reviewId, resolutions: [] }, deps)).pass).toBe(true);
    writeFileSync(second, "export const b = 2;\n");
    const fail = await runResolve({ reviewId, resolutions: [] }, deps);
    expect(fail).toMatchObject({ pass: false, unreviewedBlocking: ["b.ts"] });
    expect(fail.files.find(file => file.path === path)).toEqual(pass.files.find(file => file.path === path));
    writeFileSync(second, before);
    const preflights: string[][] = [];
    const tool = finalizeTool({ cwd, zod: schema, exec: (program: string, args: string[], options: { cwd: string }) => {
      if (!/^(?:pwsh|powershell\.exe)$/.test(program)) return deps.exec(program, args, options);
      preflights.push(args);
      if (!args.includes("-PreflightOnly") || args.includes("-PinPublicationTarget")) throw new Error("Reached post-gate publication path");
      return { code: 0, stdout: JSON.stringify({ ok: true, stage: "preflight", repositoryRoot: cwd, repositoryFiles: [path] }), stderr: "" };
    } } as unknown as ToolApi);
    const result = await tool.execute("fixture", { files: [path], message: "fixture", crossReviewHighRisk: [path] }, undefined, {} as never, signal);
    expect(result.details).toMatchObject({ refused: { by: "cross-review" } });
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining("git_finalize failed at cross-review") });
    expect(preflights).toHaveLength(1);
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("diff", "--cached", "--name-only")).toBe("");
  } finally {
    for (const [key, value] of gitEnv) if (value !== undefined) process.env[key] = value;
    if (oldLedger === undefined) delete process.env.OMP_CROSS_REVIEW_LEDGER;
    else process.env.OMP_CROSS_REVIEW_LEDGER = oldLedger;
    rmSync(dir, { recursive: true, force: true });
  }
});
