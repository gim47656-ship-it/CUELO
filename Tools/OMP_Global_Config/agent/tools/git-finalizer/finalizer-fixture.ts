// Shared fixtures for the finalizer*.test.ts files (split so no single file dominates the parallel test run).
import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { accessSync, constants, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { access, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { finalizeTool as factory } from "./index";

export const scriptPath = fileURLToPath(new URL("./finalizer.ps1", import.meta.url));
export const powerShell = process.platform === "win32" ? "powershell.exe" : "pwsh";

export const tempRoots: string[] = [];
// 각 테스트는 PowerShell 5.1 기동과 bare remote push를 실제로 한다. GitHub Windows 러너에서 평소 2~7초지만
// 느린 순간 20초까지 걸려 15초 제한을 넘긴 적이 있다(run 36151513593).
export const TEST_TIMEOUT_MS = 60_000;
// finalize-checks creates its run directory under the session artifact dir (default: the real, possibly read-only profile); give every call a temp one.
// One directory per test process, removed at exit, so files sharing this module never delete each other's directory.
export const defaultArtifactsDir = realpathSync(mkdtempSync(join(tmpdir(), "finalizer-artifacts-")));
process.on("exit", () => rmSync(defaultArtifactsDir, { recursive: true, force: true }));

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface FinalizerOutput {
  ok: boolean;
  stage: string;
  error?: string;
  commitSha?: string;
  resumedPush?: boolean;
  outsideCwdReason?: string;
  leftoverScope?: string;
  leftoverTotal?: number;
  leftoverFiles?: string[];
  refusedBy?: string;
}

export function run(command: string, args: string[], cwd?: string): CommandResult {
  const result = Bun.spawnSync({
    cmd: [command, ...args],
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode,
    stdout: result.stdout.toString().trim(),
    stderr: result.stderr.toString().trim(),
  };
}

export function git(cwd: string, args: string[], expectedCode = 0): string {
  const result = run("git", args, cwd);
  expect(result.code, result.stderr || result.stdout).toBe(expectedCode);
  return result.stdout;
}

/** A writable parent that is neither the temp dir nor inside the checkout: the home dir, unless it is read-only, under /tmp, or the checkout itself (then /var/tmp). */
export function nonTmpBase(): string {
  const checkout = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
  for (const base of [homedir(), "/var/tmp"]) {
    try {
      if (base.startsWith("/tmp/") || base === "/tmp" || base.startsWith(`${realpathSync(tmpdir())}/`)) continue;
      if (relative(checkout, base) === "" || !relative(checkout, base).startsWith("..")) continue;
      accessSync(base, constants.W_OK);
      return base;
    } catch { /* next candidate */ }
  }
  throw new Error("no writable non-temp base directory for finalizer fixtures");
}

export async function createRepository(tempParent = tmpdir()): Promise<{ root: string; remote: string; work: string }> {
  const root = await mkdtemp(join(tempParent, "omp-finalizer-test-"));
  tempRoots.push(root);
  const remote = join(root, "remote.git");
  const work = join(root, "work");
  await mkdir(work);
  expect(run("git", ["init", "--bare", remote]).code).toBe(0);
  expect(run("git", ["init", "--initial-branch=main"], work).code).toBe(0);
  git(work, ["config", "user.name", "OMP Finalizer Test"]);
  git(work, ["config", "user.email", "omp-finalizer@example.invalid"]);
  await writeFile(join(work, "a.txt"), "base-a\n");
  await writeFile(join(work, "b.txt"), "base-b\n");
  git(work, ["add", "--", "a.txt", "b.txt"]);
  git(work, ["commit", "-m", "base"]);
  git(work, ["remote", "add", "origin", remote]);
  git(work, ["push", "-u", "origin", "main"]);
  return { root, remote, work };
}

export async function createAdditionalRepository(
  root: string,
  name: string,
): Promise<{ remote: string; work: string }> {
  const remote = join(root, `${name}-remote.git`);
  const work = join(root, name);
  await mkdir(work);
  expect(run("git", ["init", "--bare", remote]).code).toBe(0);
  expect(run("git", ["init", "--initial-branch=main"], work).code).toBe(0);
  git(work, ["config", "user.name", "OMP Finalizer Test"]);
  git(work, ["config", "user.email", "omp-finalizer@example.invalid"]);
  await writeFile(join(work, "a.txt"), `base-${name}-a\n`);
  await writeFile(join(work, "b.txt"), `base-${name}-b\n`);
  git(work, ["add", "--", "a.txt", "b.txt"]);
  git(work, ["commit", "-m", "base"]);
  git(work, ["remote", "add", "origin", remote]);
  git(work, ["push", "-u", "origin", "main"]);
  return { remote, work };
}

export async function createManifestRepository() {
  const repository = await createRepository();
  const { work } = repository;
  const helper = join(work, "Tools", "CUELO_Setup", "files");
  await mkdir(helper, { recursive: true });
  await writeFile(join(helper, "source-build-helper.js"), "// fixture helper\n");
  await writeFile(join(work, "package.json"), JSON.stringify({ files: ["Tools/runtime/entry.js"] }));
  await mkdir(join(work, "Tools", "runtime"), { recursive: true });
  await writeFile(join(work, "Tools", "runtime", "entry.js"), "runtime\n");
  const sourceHash = (text: string) =>
    createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex");
  const manifestPath = join(helper, "source-integrity.json");
  await writeFile(manifestPath, JSON.stringify({
    files: {
      "a.txt": sourceHash("base-a\n"),
      "b.txt": sourceHash("base-b\n"),
      "package.json": sourceHash(JSON.stringify({ files: ["Tools/runtime/entry.js"] })),
      "Tools/runtime/entry.js": sourceHash("runtime\n"),
    },
  }));
  git(work, ["add", "--", "package.json", "Tools"]);
  git(work, ["commit", "-m", "manifest fixture"]);
  git(work, ["push"]);
  return { ...repository, manifestPath };
}

// 도구 스키마 선언이 체인(`.optional()`)을 쓰므로 어느 호출이든 자기 자신을 돌려주는 값으로 받는다.
export const schemaNode: object = new Proxy(function node() {}, { get: () => schemaNode, apply: () => schemaNode });
export type ToolOutcome = { error?: Error; output?: { content: { text: string }[]; details: unknown; isError?: boolean } };

export async function startTool(
  work: string,
  files: string[],
  extra: Record<string, unknown> = {},
  artifactsDir: string = defaultArtifactsDir,
  signal?: AbortSignal,
  /** Runs before each exec, e.g. to change the repository between the pinned preflight and the commit run. */
  beforeExec?: (command: string, args: string[]) => void,
  branch?: readonly unknown[],
): Promise<ToolOutcome> {
  const pi = {
    cwd: work,
    zod: { object: () => ({}), array: () => schemaNode, string: () => schemaNode, boolean: () => schemaNode },
    exec: async (command: string, args: string[], options: { cwd: string }) => { beforeExec?.(command, args); return run(command, args, options.cwd); },
  };
  const tool = factory(pi as never);
  try {
    const sessionManager = { ...(artifactsDir ? { getArtifactManager: () => ({ dir: artifactsDir }) } : {}), ...(branch ? { getBranch: () => branch } : {}) };
    const ctx = artifactsDir || branch ? { sessionManager } : {};
    return { output: await tool.execute("fixture", { files, message: "manifest case", ...extra }, undefined, ctx as never, signal) };
  } catch (error) {
    return { error: error as Error };
  }
}

export async function getUnusedDriveLetter(): Promise<string> {
  for (let code = "Z".charCodeAt(0); code >= "T".charCodeAt(0); code -= 1) {
    const drive = `${String.fromCharCode(code)}:`;
    try {
      await access(`${drive}\\`);
    } catch {
      return drive;
    }
  }
  throw new Error("No unused drive letter is available for the drive-root repository test.");
}

export async function startFinalizer(
  root: string,
  work: string,
  name: string,
  files: string[],
  message: string,
  extra: Record<string, unknown> = {},
  env?: NodeJS.ProcessEnv,
): Promise<{ result: CommandResult; output: FinalizerOutput }> {
  const request = join(root, `${name}.json`);
  await writeFile(request, JSON.stringify({ cwd: work, files, message, ...extra }), "utf8");
  const process = Bun.spawn({
    cmd: [powerShell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-Request", request],
    cwd: work,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  const result = { code, stdout: stdout.trim(), stderr: stderr.trim() };
  const line = result.stdout.split(/\r?\n/).filter(Boolean).at(-1);
  if (!line) throw new Error(`Finalizer returned no JSON. stderr=${result.stderr}`);
  return { result, output: JSON.parse(line) as FinalizerOutput };
}

/** Register with `afterEach(cleanTempRoots)` in every test file that creates repositories. */
export async function cleanTempRoots(): Promise<void> {
  await Promise.all(tempRoots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
}

export function refusalText(outcome: ToolOutcome, by: string): string {
  expect(outcome.error).toBeUndefined();
  expect(outcome.output).toMatchObject({ isError: false, details: { ok: false, refused: { by } } });
  const text = outcome.output!.content[0]!.text;
  expect(text.split("\n")[0]).toBe(`[refused by ${by}] Not executed.`);
  return text;
}
