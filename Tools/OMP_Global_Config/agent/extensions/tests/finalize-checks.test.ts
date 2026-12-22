import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync, watch } from "node:fs";
import { copyFile, mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Process } from "@oh-my-pi/pi-natives";
import { FINALIZE_CHECKS_CONFIG, finalizeChecksNote, localCheckSlots, matches, runFinalizeChecks } from "../lib/finalize-checks";
import { spawnExec } from "../lib/cross-review";

// Most cases take ~0.1 s alone, but spawn many git processes; under parallel ci-local load one `git add` took 5 s and bun's
// default 5 s limit killed it. Cases with their own limit below keep it.
setDefaultTimeout(30_000);
const roots: string[] = [];
const appTrust = Symbol.for("cuelo.finalizeChecksProjectTrust");
const bun = (script: string, ...args: string[]) => [process.execPath, "-e", script, ...args];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const scratch = await mkdtemp(join(homedir(), "omp-finalize-check-"));
  roots.push(scratch);
  const root = join(scratch, "work");
  const artifacts = join(scratch, "artifacts");
  const ledgerDir = join(scratch, "ledger");
  const configPath = join(root, FINALIZE_CHECKS_CONFIG);
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src", "main.txt"), "base\n");
  await writeFile(join(root, "peer.txt"), "base peer\n");
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: root });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  git("init", "-q");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("add", "src/main.txt", "peer.txt");
  git("commit", "-qm", "base");
  const sessionManager = { getArtifactManager: () => ({ dir: artifacts }) };
  return {
    scratch, root, configPath, sessionManager, git,
    config: (checks: unknown[]) => writeFile(configPath, JSON.stringify({ version: 1, checks })),
    // Serial unless a case asks otherwise: most cases assert execution order or a later check's writes.
    run: (options: Partial<Pick<Parameters<typeof runFinalizeChecks>[0], "files" | "waiver" | "authorizeWaiver" | "publicationCandidate" | "configBase" | "configHead" | "signal" | "git" | "exec" | "concurrency">> = {}) =>
      runFinalizeChecks({ root, ledgerDir, files: ["src/main.txt"], concurrency: 1, ...options, sessionManager: sessionManager as never }),
  };
}

test("a pinned release bump keeps public checks and any suite with a matching source change", async () => {
  const f = await fixture();
  const pkg = join(f.root, "package.json");
  const manifest = (version: string, extra = {}) => JSON.stringify({ name: "cuelo", version, ...extra }, null, 2) + "\n";
  await writeFile(pkg, manifest("1.0.0"));
  await f.config(["src/", "lib/", "public"].map(name => ({ name, command: bun("console.log('checked')"),
    paths: name === "public" ? ["package.json"] : [name, "package.json", "!version-only:package.json"] })));
  f.git("add", "."); f.git("commit", "-qm", "release base");
  const configBase = f.git("rev-parse", "HEAD");
  const files = ["package.json", "src/main.txt"];
  await writeFile(pkg, manifest("1.0.1"));
  await writeFile(join(f.root, "src/main.txt"), "changed");
  const names = (result: Awaited<ReturnType<typeof f.run>>) => result?.checks.map(check => check.name);
  expect(names(await f.run({ publicationCandidate: true, files }))).toEqual(["src/", "public"]);
  f.git("commit", "-qam", "version and source");
  expect(names(await f.run({ configBase, configHead: f.git("rev-parse", "HEAD"), files }))).toEqual(["src/", "public"]);
  await writeFile(pkg, manifest("1.0.2", { scripts: { test: "bun test" } }));
  expect(names(await f.run({ publicationCandidate: true, files: ["package.json"] }))).toEqual(["src/", "lib/", "public"]);
});

test("matches only exact files and directory prefixes, keeps order, and passes literal argv/env in the root", async () => {
  const f = await fixture();
  const marker = join(f.scratch, "runs.txt");
  const append = `const fs = require('node:fs'); fs.appendFileSync(process.argv[1], JSON.stringify([process.cwd(), process.argv[2], !!process.env.PATH]) + '\\n');`;
  await f.config([
    { name: "not-this-directory", paths: ["sr/"], command: bun("process.exit(9)") },
    { name: "not-an-exact-file", paths: ["src"], command: bun("process.exit(9)") },
    { name: "exact", paths: ["src/main.txt"], command: bun(append, marker, "a | b && c; <d>") },
    { name: "directory", paths: ["src/"], command: bun(append, marker, "second") },
  ]);
  const result = await f.run();
  expect(result?.checks).toEqual([
    { name: "exact", reused: false, seconds: expect.any(Number) },
    { name: "directory", reused: false, seconds: expect.any(Number) },
  ]);
  expect((await readFile(marker, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line))).toEqual([
    [f.root, "a | b && c; <d>", true], [f.root, "second", true],
  ]);
  expect(finalizeChecksNote(result)).toMatch(/exact ran \(.+s\); directory ran \(.+s\)/);
});

test('"." selects every file, nested and dotfiles included; other entries keep their exact/prefix meaning', () => {
  for (const file of ["a", "src/deep/main.txt", ".github/x.yml", ".finalize-checks.json", "doc/history/x.md"]) expect(matches(["."], file)).toBe(true);
  expect(matches(["src/"], "src/a")).toBe(true);
  expect(matches(["src/"], "srcx/a")).toBe(false);
  expect(matches(["src/main.txt"], "src/main.txt")).toBe(true);
  expect(matches(["src/main.txt"], "src/main.txt2")).toBe(false);
  expect(matches(["src"], "src/main.txt")).toBe(false);
});

test('a check whose paths are ["."] runs for any changed file', async () => {
  const f = await fixture();
  const marker = join(f.scratch, "runs.txt");
  await f.config([{ name: "everything", paths: ["."], command: bun(`require('node:fs').appendFileSync(process.argv[1], 'run\\n');`, marker) }]);
  expect((await f.run())?.checks).toEqual([{ name: "everything", reused: false, seconds: expect.any(Number) }]);
  expect((await f.run())?.checks[0].reused).toBe(true);
  await writeFile(join(f.root, "peer.txt"), "changed input\n");
  expect((await f.run())?.checks[0].reused).toBe(false);
  await writeFile(join(f.root, "src", "new-untracked.txt"), "untracked input\n");
  expect((await f.run())?.checks[0].reused).toBe(false);
  expect(await readFile(marker, "utf8")).toBe("run\n".repeat(3));
});

test('end to end: a check selected by "." refuses a pushed offending file with its reason, passes once fixed; a path-scoped check ignores unrelated files', async () => {
  // Generic runner behavior. The concrete regressions (personal path, bun:test in evals, history reads) are tested in
  // .github/scripts/pre-push-scan.test.mjs and public-scan-suite.test.mjs.
  const f = await fixture();
  const scan = `const fs = require('node:fs'); const text = fs.readFileSync('src/main.txt', 'utf8'); if (text.includes('OFFENDING')) { console.error('src/main.txt:1: offending content'); process.exit(3); }`;
  await f.config([
    { name: "scan-everything", paths: ["."], command: bun(scan) },
    { name: "scoped", paths: ["evals/"], command: bun("process.exit(9)") },
  ]);
  await writeFile(join(f.root, "src", "main.txt"), "OFFENDING\n");
  const message = await f.run().then(() => "", (error: Error) => error.message);
  expect(message).toContain("scan-everything exited 3");
  expect(message).toContain("src/main.txt:1: offending content");
  expect(message).not.toContain("scoped");
  await writeFile(join(f.root, "src", "main.txt"), "fixed\n");
  expect((await f.run())?.checks).toEqual([{ name: "scan-everything", reused: false, seconds: expect.any(Number) }]);
});

test("uses the checkout in place with only requested changes", async () => {
  const f = await fixture();
  const marker = join(f.scratch, "cwd.txt");
  await f.config([{ name: "pwd", paths: ["src/"], command: bun(`require('node:fs').writeFileSync(process.argv[1], process.cwd())`, marker) }]);
  await writeFile(join(f.root, "src", "main.txt"), "changed\n");
  const result = await f.run({ publicationCandidate: true, files: [FINALIZE_CHECKS_CONFIG, "src/main.txt"] });
  expect(result?.checks[0]?.reused).toBe(false);
  expect(await readFile(marker, "utf8")).toBe(f.root);
  expect(result?.candidateTree).toBeUndefined();
});

test("the receipt follows candidate content across excluded edits, not the dirty checkout", async () => {
  const f = await fixture();
  const marker = join(f.scratch, "cwd.txt");
  await f.config([{ name: "candidate", paths: ["src/"], command: bun(`
    const fs = require('node:fs');
    if (fs.existsSync('peer.txt') || fs.existsSync('src/unrequested.txt') || fs.existsSync('ignored-input.txt')) process.exit(7);
    fs.writeFileSync(process.argv[1], process.cwd());
  `, marker) }]);
  await writeFile(join(f.root, ".gitignore"), "/ignored-input.txt\n");
  f.git("add", FINALIZE_CHECKS_CONFIG, ".gitignore");
  f.git("commit", "-qm", "configure candidate");
  const worktrees = f.git("worktree", "list", "--porcelain");
  await rm(join(f.root, "peer.txt"));
  const unrequested = join(f.root, "src", "unrequested.txt");
  await writeFile(unrequested, "first excluded edit\n");
  await writeFile(join(f.root, "ignored-input.txt"), "not transferred\n");
  const options = { publicationCandidate: true, files: ["src/main.txt", "peer.txt"] };
  const first = await f.run(options);
  const candidate = await readFile(marker, "utf8");
  expect(first?.checks[0]?.reused).toBe(false);
  expect(candidate).not.toBe(f.root);
  expect(existsSync(candidate)).toBe(false);
  expect(f.git("worktree", "list", "--porcelain")).toBe(worktrees);
  await writeFile(unrequested, "second excluded edit\n");
  expect((await f.run(options))?.checks[0]?.reused).toBe(true);
  await writeFile(join(f.root, "src", "main.txt"), "new candidate content\n");
  expect((await f.run(options))?.checks[0]?.reused).toBe(false);
  expect(f.git("diff", "--cached", "--name-only")).toBe("");
});

test("an explicit temp directory controls the isolated checkout and cannot put it in the source tree", async () => {
  const f = await fixture();
  const marker = join(f.scratch, "cwd.txt");
  await f.config([{ name: "cwd", paths: ["src/"], command: bun(`require("node:fs").writeFileSync(process.argv[1], process.cwd())`, marker) }]);
  await writeFile(join(f.root, "peer.txt"), "excluded");
  const options = { publicationCandidate: true, files: [FINALIZE_CHECKS_CONFIG, "src/main.txt"] };
  const previous = process.env.TMPDIR;
  try {
    process.env.TMPDIR = f.scratch;
    await f.run(options);
    const candidate = await readFile(marker, "utf8");
    expect(candidate.startsWith(join(f.scratch, "omp-publication-"))).toBe(true);
    expect(existsSync(candidate)).toBe(false);
    process.env.TMPDIR = join(f.root, "src");
    await expect(f.run(options)).rejects.toThrow("must be outside the repository");
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
});

test.skipIf(process.platform !== "linux")("WSL candidate stages with the source Git's CRLF policy", async () => {
  const f = await fixture();
  f.git("config", "core.autocrlf", "false");
  await f.config([{ name: "line endings", paths: ["src/"], command: bun(`
    if (require('node:fs').readFileSync('src/main.txt', 'utf8') !== 'changed\\n') process.exit(7)
  `) }]);
  await writeFile(join(f.root, "src", "main.txt"), "changed\r\n");
  await writeFile(join(f.root, "peer.txt"), "local only\n");
  const exec = spawnExec();
  const result = await f.run({
    publicationCandidate: true, files: [FINALIZE_CHECKS_CONFIG, "src/main.txt"], git: "git.exe",
    exec: (command, args, opts) => {
      if (command === "wslpath") return Promise.resolve({ code: 0, stdout: args[1] });
      return command === "git.exe" ? exec("git", ["-c", "core.autocrlf=true", ...args], opts) : exec(command, args, opts);
    },
  });
  expect(result?.checks).toHaveLength(1);
  expect(await readFile(join(f.root, "src", "main.txt"), "utf8")).toBe("changed\r\n");
  expect(f.git("diff", "--cached", "--name-only")).toBe("");
});

test.each(["src/report.txt", "report.txt"])("allows generated untracked report %s but does not cache a changed input view", async (report) => {
  const f = await fixture();
  await f.config([{ name: "report", paths: ["src/"], command: bun(`require('node:fs').appendFileSync(process.argv[1], 'x')`, report) }]);
  const options = { publicationCandidate: true, files: [FINALIZE_CHECKS_CONFIG, "src/main.txt"] };
  const first = await f.run(options);
  expect(first?.checks[0].reused).toBe(false);
  expect(first?.candidateTree).toBeUndefined();
  const second = await f.run(options);
  expect(second?.checks[0].reused).toBe(false);
  expect(second?.candidateTree).toBeDefined();
  expect(await readFile(join(f.root, report), "utf8")).toBe("x");
  await rm(join(f.root, report));
  expect((await f.run(options))?.checks[0].reused).toBe(false);
});

test("cleans up the candidate after abort and retains the check's log", async () => {
  const f = await fixture();
  const marker = join(f.scratch, "started");
  await f.config([{ name: "abortable", paths: ["src/"], command: bun(`
    console.log('ready to cancel');
    const fs = require('node:fs');
    fs.watch('.');
    fs.writeFileSync(process.argv[1] + '.tmp', process.cwd());
    fs.renameSync(process.argv[1] + '.tmp', process.argv[1]);
  `, marker) }]);
  await writeFile(join(f.root, "peer.txt"), "dirty\n");
  const before = f.git("worktree", "list", "--porcelain");
  const controller = new AbortController();
  const watcher = watch(f.scratch, (_, file) => { if (file === "started") controller.abort(); });
  try {
    await expect(f.run({ publicationCandidate: true, files: [FINALIZE_CHECKS_CONFIG, "src/main.txt"], signal: controller.signal }))
      .rejects.toThrow(/abortable was cancelled[\s\S]*ready to cancel[\s\S]*Full log:/);
    const cwd = await readFile(marker, "utf8");
    expect(cwd).not.toBe(f.root);
    expect(existsSync(cwd)).toBe(false);
    expect(f.git("worktree", "list", "--porcelain")).toBe(before);
  } finally {
    watcher.close();
  }
});

// Checks that meet through marker files in a shared directory: `meet` writes the marker `me` (the run id and pid), then on
// marker `wait` writes `src/main.txt` when told to, marks `<me>-done` and exits with `code`; `hold` never exits by itself.
// The marker is renamed into place so a watcher that reacts to its existence never reads it half written (CI 12-07:
// an abort landed between create and write and left an empty marker).
const meeting = `const fs = require('node:fs'), path = require('node:path');
const [dir, me, wait, code, write] = process.argv.slice(1);
fs.writeFileSync(path.join(dir, me + '.partial'), JSON.stringify([process.env.OMP_FINALIZE_RUN_ID, process.pid]));
fs.renameSync(path.join(dir, me + '.partial'), path.join(dir, me));
if (wait === 'hold') setInterval(() => {}, 60_000);
else {
  let done = false;
  const go = () => {
    if (done || !fs.existsSync(path.join(dir, wait))) return;
    done = true;
    if (write) fs.writeFileSync('src/main.txt', 'changed by ' + me);
    fs.writeFileSync(path.join(dir, me + '-done'), '');
    process.exit(Number(code));
  };
  fs.watch(dir, go);
  go();
}`;
const meet = (dir: string, name: string, paths: string[], wait: string, code = 0, write = false) =>
  ({ name, paths, timeoutSeconds: 20, command: bun(meeting, dir, name, wait, String(code), write ? "write" : "") });
const marker = async (dir: string, name: string) => JSON.parse(await readFile(join(dir, name), "utf8")) as [string, number];
const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };

test("physical RAM boundaries for heavy local checks", () => {
  const gib = 1024 ** 3;
  expect([0, 5*gib - 1, 5*gib, 10*gib - 1, 10*gib, 16*gib - 1, 16*gib, 48*gib].map(localCheckSlots))
    .toEqual([0, 0, 1, 1, 2, 2, 4, 4]);
});

const suite = (name: string) => ({ name, paths: ["src/"], command: ["node", "bin/ci-local.mjs", name], timeoutSeconds: 5 });

test.skipIf(process.platform !== "linux")("low RAM admits a light check, then resumes two heavy checks without losing order", async () => {
  const f = await fixture();
  const ready = join(f.scratch, "light");
  await mkdir(join(f.root, "bin"));
  await writeFile(join(f.root, "bin", "ci-local.mjs"), `
    import fs from "node:fs";
    import { join } from "node:path";
    const dir = ${JSON.stringify(f.scratch)};
    if (!fs.existsSync(join(dir, "light"))) process.exit(1);
    const me = process.argv[2];
    fs.writeFileSync(join(dir, me), "");
    const other = join(dir, me === "app" ? "harness-core" : "app");
    if (!fs.existsSync(other)) {
      const timer = setInterval(() => { if (fs.existsSync(other)) clearInterval(timer); }, 10);
    }
  `);
  await f.config([
    { ...suite("app"), name: "renamed" },
    suite("harness-core"),
    { name: "app", paths: ["src/"], command: bun(`require("fs").writeFileSync(process.argv[1], "ok")`, ready) },
  ]);
  const options = { root: f.root, files: ["src/main.txt"], ledgerDir: join(f.scratch, "ledger"), sessionManager: f.sessionManager as never,
    localResources: { cores: 12, availableBytes: () => (existsSync(ready) ? 10 : 4) * 1024 ** 3 } };
  expect((await runFinalizeChecks(options))?.checks.map(c => c.name)).toEqual(["renamed", "harness-core", "app"]);
  expect((await runFinalizeChecks(options))?.checks.every(c => c.reused)).toBe(true);
});

test.each(process.platform === "linux" ? [1, 2] : [])("cancels a memory wait with %i pending checks", async count => {
  const f = await fixture();
  const controller = new AbortController();
  await f.config([suite("app"), suite("harness-core")].slice(0, count));
  await expect(runFinalizeChecks({ root: f.root, files: ["src/main.txt"], ledgerDir: join(f.scratch, "ledger"),
    localResources: { cores: 12, availableBytes: () => 0 }, signal: controller.signal, onProgress: () => controller.abort() }))
    .rejects.toThrow(/abort/i);
  expect(controller.signal.aborted).toBe(true);
});

test.skipIf(process.platform !== "linux")("persistent memory pressure refuses publication instead of skipping a required check", async () => {
  const f = await fixture();
  await f.config([suite("private-files")]);
  const now = performance.now.bind(performance);
  const clock = spyOn(performance, "now");
  try {
    await expect(runFinalizeChecks({ root: f.root, files: ["src/main.txt"], ledgerDir: join(f.scratch, "ledger"),
      localResources: { cores: 12, availableBytes: () => 0 },
      onProgress: () => { clock.mockReturnValue(now() + 121_000); } }))
      .rejects.toThrow(/Less than 5 GiB/);
    expect(existsSync(join(f.scratch, "ledger"))).toBe(false);
  } finally {
    clock.mockRestore();
  }
});

test("concurrent checks run together under one run id, keep their order and reuse their passes", async () => {
  const f = await fixture();
  // Each check exits only after the other started, so a serial run would time out.
  await f.config([meet(f.scratch, "a", ["src/"], "b"), meet(f.scratch, "b", ["src/"], "a")]);
  const result = await f.run({ concurrency: 2 });
  expect(result?.checks.map(({ name, reused }) => [name, reused])).toEqual([["a", false], ["b", false]]);
  const [[runA], [runB]] = await Promise.all([marker(f.scratch, "a"), marker(f.scratch, "b")]);
  expect(runA).toMatch(/^[0-9a-f-]{36}$/);
  expect(runB).toBe(runA);
  expect((await f.run({ concurrency: 2 }))?.checks.map(({ reused }) => reused)).toEqual([true, true]);
});

test("a concurrent failure lets the other checks finish, reruns only itself alone and is the failure reported", async () => {
  const f = await fixture();
  // held is still running when failing exits, and passes 0.5 s later; cancelling it then would lose its pass.
  const held = `const fs = require('node:fs'), p = require('node:path'), dir = process.argv[1];
fs.writeFileSync(p.join(dir, 'held'), '[]');
const t = setInterval(() => { if (!fs.existsSync(p.join(dir, 'failing-done'))) return; clearInterval(t);
  setTimeout(() => { fs.appendFileSync(p.join(dir, 'held-runs'), 'x'); process.exit(0); }, 500); }, 20);`;
  // failing exits once held has started, with 3 while the flag file exists.
  const failing = `const fs = require('node:fs'), p = require('node:path'), dir = process.argv[1];
const t = setInterval(() => { if (!fs.existsSync(p.join(dir, 'held'))) return; clearInterval(t);
  fs.writeFileSync(p.join(dir, 'failing-done'), ''); process.exit(fs.existsSync(p.join(dir, 'flag')) ? 3 : 0); }, 20);`;
  await writeFile(join(f.scratch, "flag"), "");
  await f.config([{ name: "held", paths: ["src/"], timeoutSeconds: 20, command: bun(held, f.scratch) },
    { name: "failing", paths: ["src/"], timeoutSeconds: 20, command: bun(failing, f.scratch) }]);
  const error = await f.run({ concurrency: 2 }).catch((caught: Error) => caught);
  expect(String(error)).toMatch(/failing exited 3[\s\S]*Full log: .*2-alone\.log/);
  expect(String(error)).not.toMatch(/held was cancelled/);
  expect(await readFile(join(f.scratch, "held-runs"), "utf8")).toBe("x");
  // held's pass was recorded although failing refused the run: the next run reuses it.
  await rm(join(f.scratch, "flag"));
  expect((await f.run({ concurrency: 2 }))?.checks.map(({ name, reused }) => [name, reused])).toEqual([["held", true], ["failing", false]]);
  expect(await readFile(join(f.scratch, "held-runs"), "utf8")).toBe("x");
});

test("a finding from the real ci-local stops the checks still running and is refused without a rerun", async () => {
  const f = await fixture();
  await mkdir(join(f.root, "bin"));
  await mkdir(join(f.root, ".github", "scripts"), { recursive: true });
  await copyFile(fileURLToPath(new URL("../../../../../bin/ci-local.mjs", import.meta.url)), join(f.root, "bin", "ci-local.mjs"));
  // held never ends on its own; the scan rejects the files once held has started.
  await writeFile(join(f.root, ".github", "scripts", "public-notes-scan.py"), `import os, time
while not os.path.exists(${JSON.stringify(join(f.scratch, "held"))}): time.sleep(0.02)
open(${JSON.stringify(join(f.scratch, "scans"))}, "a").write("x")
raise SystemExit(1)
`);
  await f.config([meet(f.scratch, "held", ["src/"], "hold"), { ...suite("public-notes"), timeoutSeconds: 20 }]);
  const error = await f.run({ concurrency: 2 }).catch((caught: Error) => caught);
  expect(String(error)).toMatch(/public-notes exited 65[\s\S]*Full log: .*\/2\.log\n/);
  expect(await readFile(join(f.scratch, "scans"), "utf8")).toBe("x");
  expect(gone((await marker(f.scratch, "held"))[1])).toBe(true);
});

test("only the isolated core retry receives the earlier failed filename", async () => {
  const f = await fixture();
  const script = `const fs = require('node:fs');
    fs.appendFileSync(process.argv[1], (process.env.CUELO_CI_CORE_FIRST || 'initial') + '\\n');
    console.error('=== harness-core: failed (249.7s): Failed: core-account-order-test.ts (exit 1) ===');
    process.exit(1);`;
  const seen = join(f.scratch, "attempts");
  await f.config([
    { name: "harness-core", paths: ["src/"], command: bun(script, seen) },
    { name: "other", paths: ["src/"], command: bun("process.exit(0)", f.scratch) },
  ]);
  await expect(f.run({ concurrency: 2 })).rejects.toThrow(/harness-core exited 1/);
  expect(await readFile(seen, "utf8")).toBe("initial\ncore-account-order-test.ts\n");
});

test("a check that fails beside others passes when it runs once more alone; the others run once", async () => {
  const f = await fixture();
  // Fails the first time only, like a timing test on a loaded PC; the second, solo run passes.
  const once = `const fs = require('node:fs'), p = require('node:path').join(process.argv[1], 'flaky-ran');
if (!fs.existsSync(p)) { fs.writeFileSync(p, '1'); process.exit(4); }`;
  await f.config([
    { name: "flaky", paths: ["src/"], timeoutSeconds: 20, command: bun(once, f.scratch) },
    { name: "steady", paths: ["src/"], timeoutSeconds: 20, command: bun("require('node:fs').appendFileSync(require('node:path').join(process.argv[1], 'steady-runs'), 'x')", f.scratch) },
  ]);
  const result = await f.run({ concurrency: 2 });
  expect(result?.checks.map(({ name, reused }) => [name, reused])).toEqual([["flaky", false], ["steady", false]]);
  expect(await readFile(join(f.scratch, "steady-runs"), "utf8")).toBe("x");
});

test("an abort stops every concurrent check", async () => {
  const f = await fixture();
  await f.config([meet(f.scratch, "one", ["src/"], "hold"), meet(f.scratch, "two", ["src/"], "hold")]);
  const controller = new AbortController();
  const watcher = watch(f.scratch, () => {
    if (existsSync(join(f.scratch, "one")) && existsSync(join(f.scratch, "two"))) controller.abort();
  });
  try {
    await expect(f.run({ concurrency: 2, signal: controller.signal })).rejects.toThrow(/one was cancelled/);
  } finally {
    watcher.close();
  }
  for (const name of ["one", "two"]) expect(gone((await marker(f.scratch, name))[1])).toBe(true);
});

test("a concurrent check that changes another check's inputs fails the run", async () => {
  const f = await fixture();
  await f.config([meet(f.scratch, "writer", ["peer.txt"], "reader", 0, true), meet(f.scratch, "reader", ["src/"], "writer-done")]);
  // The snapshot covers the publication files too, so the writer is refused as well; the first in config order is reported.
  await expect(f.run({ concurrency: 2, files: ["src/main.txt", "peer.txt"] }))
    .rejects.toThrow("writer's working-tree inputs changed while the checks ran concurrently");
});

test("rejects an unrequested config change, including deletion or an empty check list", async () => {
  const f = await fixture();
  const options = { publicationCandidate: true };
  const expected = "differs from the publication candidate. Include it in the publication or restore its committed version.";
  await f.config([{ name: "required", paths: ["src/"], command: bun("process.exit(7)") }]);
  await expect(f.run(options)).rejects.toThrow(expected);
  f.git("add", FINALIZE_CHECKS_CONFIG);
  f.git("commit", "-qm", "configure required check");
  await f.config([]);
  await expect(f.run(options)).rejects.toThrow(expected);
  await writeFile(f.configPath, "{");
  await expect(f.run(options)).rejects.toThrow(expected);
  await rm(f.configPath);
  await expect(f.run(options)).rejects.toThrow(expected);
});

test.each(["modified", "removed", "renamed", "integration"])("baseline obligations: %s config", async (change) => {
  const f = await fixture();
  const runs = join(f.scratch, "markers");
  const report = (label: string, name = "check", paths = ["src/"]) => ({ name, paths, command: bun(
    `const fs = require("fs"); fs.appendFileSync(process.argv[1], JSON.stringify([process.argv[2], process.cwd(), fs.readFileSync("src/main.txt","utf8")])+"\\n")`, runs, label) });
  const unchanged = report("common", "common");
  const unmatched = report("unmatched", "unmatched", ["src"]);
  await f.config([report("old"), unchanged, unmatched]);
  f.git("add", FINALIZE_CHECKS_CONFIG);
  f.git("commit", "-qm", "baseline reporters");
  const base = f.git("rev-parse", "HEAD");
  const files = [FINALIZE_CHECKS_CONFIG, "src/main.txt"];
  if (change === "removed") await rm(f.configPath);
  else if (change === "renamed") {
    const newPath = "archived-checks.json";
    await writeFile(join(f.root, newPath), await readFile(f.configPath));
    await rm(f.configPath);
    files.push(newPath);
  } else await f.config([report("new"), unchanged, unmatched]);
  await writeFile(join(f.root, "src/main.txt"), "candidate\n");
  if (change === "integration") {
    f.git("add", ...files);
    f.git("commit", "-qm", "candidate reporters");
  } else await writeFile(join(f.root, "peer.txt"), "unrelated change");
  const options = change === "integration" ? { configBase: base, configHead: f.git("rev-parse", "HEAD"), files } : { publicationCandidate: true, files };
  const labels = change === "removed" || change === "renamed" ? ["old", "common"] : ["old", "common", "new"];
  const result = await f.run(options);
  expect(result?.checks.length).toBe(labels.length);
  const rows = (await readFile(runs, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  expect(rows.map(([label]) => label)).toEqual(labels);
  expect(new Set(rows.map(([, cwd]) => cwd)).size).toBe(1);
  expect(rows[0][1] === f.root).toBe(change === "integration");
  expect(rows.every(([, , text]) => text === "candidate\n")).toBe(true);
  expect((await f.run(options))?.checks.map(c => c.reused)).toEqual(labels.map(() => true));
});

test("baseline obligations: invalid committed or candidate config is diagnosed before checks", async () => {
  const f = await fixture();
  await writeFile(f.configPath, "{");
  f.git("add", FINALIZE_CHECKS_CONFIG);
  f.git("commit", "-qm", "malformed fixture");
  await f.config([]);
  const options = { publicationCandidate: true, files: [FINALIZE_CHECKS_CONFIG] };
  await expect(f.run(options)).rejects.toThrow(FINALIZE_CHECKS_CONFIG);
  f.git("add", FINALIZE_CHECKS_CONFIG);
  f.git("commit", "-qm", "valid fixture");
  await writeFile(f.configPath, "{");
  await expect(f.run(options)).rejects.toThrow(FINALIZE_CHECKS_CONFIG);
});

test("baseline obligations: integration verifies the committed candidate config", async () => {
  const f = await fixture();
  const base = f.git("rev-parse", "HEAD");
  await f.config([]);
  await expect(f.run({ configBase: base, configHead: base, files: ["src/main.txt"] })).rejects.toThrow("differs from the publication candidate");
});

test.each([false, true])("clean check environment for execution, version probes and reuse (isolated=%s)", async (isolated) => {
  const f = await fixture();
  const keys = ["oMp_CheckFixture", "cuELo_CheckFixture", "Pi_CheckFixture", "mNeMoPi_CheckFixture", "eGo_LiTe_CheckFixture", "pLuGiN_LaB_CheckFixture"];
  const report = join(f.scratch, "environment");
  const readProbe = `const {basename} = require("path"), e = process.env;
    require("fs").writeFileSync(process.argv[1], JSON.stringify([
      !!e.PATH, e.OMP_NUM_THREADS === "1", basename(e.OMP_FINALIZE_BUN_CACHE ?? "") === "finalize-checks-bun-cache",
      e.OMP_FINALIZE_BUN_CACHE === "inherited fixture", basename(e.BUN_INSTALL_CACHE_DIR ?? "") === "bun-cache" && e.PWD === process.cwd(),
      ...process.argv.slice(2).map(k => Object.hasOwn(e,k))]))`;
  await f.config([{ name: "environment", paths: ["src/"], command: bun(readProbe, report, ...keys) }]);
  const options = isolated ? { publicationCandidate: true, files: [FINALIZE_CHECKS_CONFIG, "src/main.txt"] } : {};
  if (isolated) await writeFile(join(f.root, "peer.txt"), "excluded");
  const oldThreads = process.env.OMP_NUM_THREADS;
  const oldCache = process.env.OMP_FINALIZE_BUN_CACHE;
  const path = process.env.PATH;
  if (process.platform !== "win32") {
    await writeFile(join(f.scratch, "node"), `#!/bin/sh\n[ -z "$oMp_CheckFixture" ] && printf 'v1.2.3\\n'\n`, { mode: 0o755 });
    process.env.PATH = `${f.scratch}${delimiter}${path}`;
  }
  try {
    process.env.OMP_NUM_THREADS = "1";
    process.env.OMP_FINALIZE_BUN_CACHE = "inherited fixture";
    for (const key of keys) process.env[key] = "fixture";
    await f.run(options);
    expect(JSON.parse(await readFile(report, "utf8"))).toEqual([true, true, isolated, false, isolated, ...keys.map(() => false)]);
    process.env[keys[0]] = "another fixture";
    expect((await f.run(options))?.checks[0].reused).toBe(true);
  } finally {
    for (const key of keys) delete process.env[key];
    if (oldThreads === undefined) delete process.env.OMP_NUM_THREADS; else process.env.OMP_NUM_THREADS = oldThreads;
    if (oldCache === undefined) delete process.env.OMP_FINALIZE_BUN_CACHE; else process.env.OMP_FINALIZE_BUN_CACHE = oldCache;
    if (path === undefined) delete process.env.PATH; else process.env.PATH = path;
  }
});

test("baseline obligations: a revised configuration replaces its named receipt slot", async () => {
  const f = await fixture();
  for (const timeoutSeconds of [60, 90]) {
    await f.config([{ name: "report", paths: ["src/"], command: bun("console.log('fixture')"), timeoutSeconds }]);
    expect((await f.run())?.checks[0].reused).toBe(false);
  }
  expect(await readdir(join(f.scratch, "ledger"))).toHaveLength(1);
});

test("reuses an identical pass and reruns for covered untracked or tracked content changes", async () => {
  const f = await fixture();
  const marker = join(f.scratch, "runs.txt");
  await f.config([{ name: "cached", paths: ["src/"], command: bun(`require('node:fs').appendFileSync(process.argv[1], 'run\\n');`, marker) }]);
  expect((await f.run())?.checks[0].reused).toBe(false);
  expect(finalizeChecksNote(await f.run())).toBe("Finalize checks: cached reused.");
  expect(await readFile(marker, "utf8")).toBe("run\n");
  await writeFile(join(f.root, "src", "input.txt"), "new untracked input\n");
  expect((await f.run())?.checks[0].reused).toBe(false);
  await writeFile(join(f.root, "src", "input.txt"), "different contents\n");
  expect((await f.run())?.checks[0].reused).toBe(false);
  await writeFile(join(f.root, "src", "main.txt"), "changed tracked contents\n");
  expect((await f.run())?.checks[0].reused).toBe(false);
  await writeFile(join(f.root, "peer.txt"), "tracked changes outside the matching paths also matter\n");
  expect((await f.run())?.checks[0].reused).toBe(false);
  expect(await readFile(marker, "utf8")).toBe("run\n".repeat(5));
});

test.each(process.platform === "win32" ? [] : ["node", "bun"])("reruns when the PATH's %s reports a new version", async (runtime) => {
  const f = await fixture();
  const executable = join(f.scratch, runtime);
  const version = `${executable}.version`;
  const marker = join(f.scratch, "runs.txt");
  await writeFile(executable, `#!/bin/sh
if [ "$1" = "--version" ]; then cat "$0.version"; else printf 'run\\n' >> "$1"; fi
`, { mode: 0o755 });
  await writeFile(version, "1.0.0\n");
  await f.config([{ name: "runtime", paths: ["src/"], command: [runtime, marker] }]);
  const path = process.env.PATH;
  process.env.PATH = `${f.scratch}${delimiter}${path ?? ""}`;
  try {
    expect((await f.run())?.checks[0].reused).toBe(false);
    expect((await f.run())?.checks[0].reused).toBe(true);
    await writeFile(version, "2.0.0\n");
    expect((await f.run())?.checks[0].reused).toBe(false);
    expect((await f.run())?.checks[0].reused).toBe(true);
    expect(await readFile(marker, "utf8")).toBe("run\n".repeat(2));
    await writeFile(version, "unknown\n");
    expect((await f.run())?.checks[0].reused).toBe(false);
    expect((await f.run())?.checks[0].reused).toBe(false);
    expect(await readFile(marker, "utf8")).toBe("run\n".repeat(4));
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
  }
});

test("publication reruns when an ignored installed package changes without a lockfile change", async () => {
  const f = await fixture();
  const installed = join(f.root, "node_modules", "fixture-dependency");
  const manifest = join(installed, "package.json");
  const marker = join(f.scratch, "version.txt");
  await mkdir(installed, { recursive: true });
  await writeFile(join(f.root, ".gitignore"), "/node_modules/\n");
  await writeFile(manifest, '{"name":"fixture-dependency","version":"1.0.0"}');
  await f.config([{ name: "dependency", paths: ["src/"], command: bun(`
    const fs = require('node:fs');
    fs.writeFileSync(process.argv[1], require('fixture-dependency/package.json').version);
  `, marker) }]);
  f.git("add", ".gitignore", FINALIZE_CHECKS_CONFIG);
  f.git("commit", "-qm", "configure dependency check");
  const options = { publicationCandidate: true };
  expect((await f.run(options))?.checks[0].reused).toBe(false);
  expect((await f.run(options))?.checks[0].reused).toBe(true);
  await writeFile(manifest, '{"name":"fixture-dependency","version":"2.0.0"}');
  expect((await f.run(options))?.checks[0].reused).toBe(false);
  expect(await readFile(marker, "utf8")).toBe("2.0.0");
});

test("reruns when a check reads changed untracked input outside its paths", async () => {
  const f = await fixture();
  const input = join(f.root, "local-input.txt");
  const marker = join(f.scratch, "input.txt");
  await writeFile(input, "before");
  await f.config([{ name: "input", paths: ["src/"], command: bun(`
    require('node:fs').copyFileSync('local-input.txt', process.argv[1]);
  `, marker) }]);
  expect((await f.run())?.checks[0].reused).toBe(false);
  expect((await f.run())?.checks[0].reused).toBe(true);
  await writeFile(input, "after");
  expect((await f.run())?.checks[0].reused).toBe(false);
  expect(await readFile(marker, "utf8")).toBe("after");
});

test("source-loaded runner writes the default ledger and logs only to the configured agent directory", async () => {
  const f = await fixture();
  const agentDir = join(f.scratch, "agent-profile");
  await f.config([{ name: "profile directory", paths: ["src/"], command: bun("") }]);
  const app = `
    import { runFinalizeChecks } from ${JSON.stringify(import.meta.resolve("../lib/finalize-checks"))};
    const opts = { root: process.argv[1], files: ["src/main.txt"] };
    console.log((await runFinalizeChecks(opts)).checks[0].reused, (await runFinalizeChecks(opts)).checks[0].reused);
  `;
  const result = Bun.spawnSync([
    process.execPath, "-e", app, f.root,
  ], {
    cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, OMP_FINALIZE_CHECKS_LEDGER: "" },
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString().trim()).toBe("false true");
  expect(await readdir(join(agentDir, "finalize-checks-ledger"))).toHaveLength(1);
  expect(await readdir(join(agentDir, "artifacts", "finalize-checks"))).toHaveLength(1);
  expect(existsSync(new URL("../../finalize-checks-ledger/", import.meta.url))).toBe(false);
});

test.skipIf(process.platform === "win32")("opaque symlinks disable reuse only within the matched check's paths", async () => {
  const f = await fixture();
  const target = join(f.scratch, "opaque.txt");
  await writeFile(target, "pass");
  await symlink(target, join(f.root, "src", "link.txt"));
  expect(Bun.spawnSync(["git", "add", "--", "src/link.txt"], { cwd: f.root }).exitCode).toBe(0);
  await f.config([
    { name: "link", paths: ["src/"], command: bun(`if (require('node:fs').readFileSync('src/link.txt', 'utf8') !== 'pass') process.exit(7);`) },
    { name: "other", paths: ["peer.txt"], command: bun("") },
  ]);
  const options = { files: ["src/main.txt", "peer.txt"] };
  expect((await f.run(options))?.checks.map((check) => check.reused)).toEqual([false, false]);
  expect((await f.run(options))?.checks.map((check) => check.reused)).toEqual([false, true]);
  await writeFile(target, "fail");
  await expect(f.run(options)).rejects.toThrow("link exited 7");
});

test.each(["regular", "ambiguous UTF-8", ...(process.platform === "win32" ? [] : ["external symlink"])])("blocks later check invalidation with %s inputs", async (kind) => {
  const f = await fixture();
  await writeFile(join(f.root, "src", "input.txt"), "pass");
  if (kind === "ambiguous UTF-8") await writeFile(join(f.root, "src", "\uFFFD"), "opaque");
  if (kind === "external symlink") {
    const target = join(f.scratch, "opaque.txt");
    await writeFile(target, "outside");
    await symlink(target, join(f.root, "src", "link.txt"));
    expect(Bun.spawnSync(["git", "add", "--", "src/link.txt"], { cwd: f.root }).exitCode).toBe(0);
  }
  await f.config([
    { name: "first", paths: ["src/"], command: bun(`if (require('node:fs').readFileSync('src/input.txt', 'utf8') !== 'pass') process.exit(7);`) },
    { name: "later", paths: ["peer.txt"], command: bun(`require('node:fs').writeFileSync('src/input.txt', 'fail');`) },
  ]);
  await expect(f.run({ files: ["src/main.txt", "peer.txt"] })).rejects.toThrow("first's working-tree inputs changed after it passed");
});

test("successful checks can create their own output but cannot reuse a pass on changed inputs", async () => {
  const f = await fixture();
  await f.config([{ name: "report", paths: ["src/"], command: bun(`require('node:fs').appendFileSync('src/report.txt', 'x');`) }]);
  expect((await f.run())?.checks[0].reused).toBe(false);
  expect((await f.run())?.checks[0].reused).toBe(false);
  expect(await readFile(join(f.root, "src", "report.txt"), "utf8")).toBe("xx");
});

test("failure reports the last 60 combined lines, full log, and other dirty paths without their contents", async () => {
  const f = await fixture();
  await writeFile(join(f.root, "peer.txt"), "private peer content\n");
  await f.config([{
    name: "failure", paths: ["src/"],
    command: bun(`for (let i = 0; i < 70; i++) require('node:fs').writeSync(i % 2 ? 1 : 2, 'line-' + i + '\\n'); process.exit(7);`),
  }]);
  const message = await f.run({ publicationCandidate: true, files: [FINALIZE_CHECKS_CONFIG, "src/main.txt"] }).then(() => "", (error: Error) => error.message);
  expect(message).toContain("failure exited 7");
  expect(message).toContain("isolated publication candidate");
  expect(message).toContain('Excluded dirty or index-hidden paths: "peer.txt".');
  expect(message).not.toContain("private peer content");
  expect(message).toContain("Last output:\nline-10\nline-11\n");
  expect(message).not.toContain("line-9\n");
  expect(message).toContain("line-69\nFull log:");
  const log = message.match(/^Full log: (.+)$/m)?.[1];
  expect(log).toBeDefined();
  expect((await readFile(log!, "utf8")).split("\n").slice(0, 2)).toEqual(["line-0", "line-1"]);
  expect(message).toContain("then call the publication tool again");
});

test.each(process.platform === "win32" ? [false] : [false, true])("timeout kills descendants and preserves output (direct fallback=%s)", async (fallback) => {
  const f = await fixture();
  const marker = join(f.scratch, "child-late.txt");
  const grandchild = `console.log('child started'); setTimeout(() => require('node:fs').writeFileSync(process.argv[1], 'leaked'), 1600);`;
  const command = `require('node:child_process').spawn(process.execPath, ['-e', process.argv[1], process.argv[2]], { stdio: 'inherit' }); setInterval(() => {}, 1000);`;
  await f.config([{ name: "slow", paths: ["src/"], command: bun(command, grandchild, marker), timeoutSeconds: 1 }]);
  const native = fallback ? spyOn(Process, "fromPid").mockReturnValue(null) : undefined;
  const message = await f.run().then(() => "", (error: Error) => error.message).finally(() => native?.mockRestore());
  expect(message).toContain("slow timed out after 1s");
  expect(message).toContain("child started");
  expect(message).toContain("Full log:");
  // An un-killed child would write after the timeout, not before it.
  await Bun.sleep(900);
  expect(await Bun.file(marker).exists()).toBe(false);
});

test.skipIf(process.platform === "win32")("SIGTERM gives a check's child time to clean up but the timeout still blocks", async () => {
  const f = await fixture();
  const marker = join(f.scratch, "cleaned.txt");
  const grandchild = `process.on('SIGTERM', () => { require('node:fs').writeFileSync(process.argv[1], 'clean'); process.exit(0); }); console.log('child ready'); setInterval(() => {}, 1000);`;
  const command = `process.on('SIGTERM', () => {}); require('node:child_process').spawn(process.execPath, ['-e', process.argv[1], process.argv[2]], { stdio: 'inherit' });`;
  await f.config([{ name: "cleanup", paths: ["src/"], command: bun(command, grandchild, marker), timeoutSeconds: 1 }]);
  await expect(f.run()).rejects.toThrow(/cleanup timed out after 1s[\s\S]*child ready/);
  expect(await readFile(marker, "utf8")).toBe("clean");
});

test.skipIf(process.platform === "win32")("a check ignoring SIGTERM is killed after the ten-second grace", async () => {
  const f = await fixture();
  const command = `process.on('SIGTERM', () => console.log('SIGTERM ignored')); setInterval(() => {}, 1000);`;
  await f.config([{ name: "stubborn", paths: ["src/"], command: bun(command), timeoutSeconds: 1 }]);
  // This exercises a real subprocess and the production grace, not a simulated timer.
  const started = performance.now();
  await expect(f.run()).rejects.toThrow(/stubborn timed out after 1s[\s\S]*SIGTERM ignored/);
  expect(performance.now() - started).toBeGreaterThanOrEqual(10_000);
}, 16_000);

test("waiver confirmation does not replace project trust; matching trusted execution still runs", async () => {
  const f = await fixture();
  const marker = join(f.scratch, "ran.txt");
  let trusted = false;
  const browser = Symbol.for("cuelo.finalizeChecksBrowser");
  Reflect.set(globalThis, browser, true);
  try {
    await f.config([{ name: "protected", paths: ["src/"], command: bun("require('node:fs').writeFileSync(process.argv[1], 'ran')", marker) }]);
    await expect(f.run()).rejects.toThrow(/project is untrusted.*was not executed/);
    expect(await Bun.file(marker).exists()).toBe(false);
  } finally {
    Reflect.deleteProperty(globalThis, browser);
  }
  Object.defineProperty(f.sessionManager, appTrust, { value: (root: string) => root === f.root && trusted });
  await expect(f.run()).rejects.toThrow(/project is untrusted.*was not executed/);
  expect(await Bun.file(marker).exists()).toBe(false);
  expect(await f.run({ files: ["peer.txt"] })).toBeUndefined();
  await expect(f.run({ waiver: "fixture", authorizeWaiver: async () => { throw new Error("must not ask"); } })).rejects.toThrow(/project is untrusted/);
  expect(await Bun.file(marker).exists()).toBe(false);
  trusted = true;
  expect((await f.run())?.checks[0]).toMatchObject({ name: "protected", reused: false });
  expect(await readFile(marker, "utf8")).toBe("ran");
});

test.each(["publication", "integration"])("waiver confirmation: %s denial binds candidate files and both definitions", async (kind) => {
  const f = await fixture();
  const marker = join(f.scratch, "ran");
  const check = (label: string) => ({ name: "report", paths: ["src/"], command: bun("require('fs').writeFileSync(process.argv[1],process.argv[2])", marker, label) });
  await f.config([check("baseline")]);
  f.git("add", FINALIZE_CHECKS_CONFIG);
  f.git("commit", "-qm", "baseline");
  const base = f.git("rev-parse", "HEAD");
  await f.config([check("candidate")]);
  const files = [FINALIZE_CHECKS_CONFIG, "src/main.txt"];
  if (kind === "integration") {
    f.git("add", FINALIZE_CHECKS_CONFIG);
    f.git("commit", "-qm", "candidate");
  }
  const options = { files, waiver: "fixture scope", ...(kind === "publication" ? { publicationCandidate: true }
    : { configBase: base, configHead: f.git("rev-parse", "HEAD") }) };
  await expect(f.run(options)).rejects.toThrow(/needs the publication tool's waiver handler/);
  const scopes: unknown[] = [];
  await expect(f.run({ ...options, authorizeWaiver: async (scope) => { scopes.push(scope); return false; } })).rejects.toThrow(/needs a stated reason/);
  expect(scopes).toEqual([{ gate: "finalize-checks", root: f.root, reason: "fixture scope",
    files: files.map(path => ({ path, fingerprint: `100644 blob ${f.git("hash-object", path)}` })),
    checks: ["baseline", "candidate"].map(label => JSON.stringify({ ...check(label), timeoutSeconds: 1200 })) }]);
  await expect(f.run({ ...options, authorizeWaiver: async () => { throw new Error("fixture UI stopped"); } })).rejects.toThrow(/Could not confirm/);
  expect(existsSync(marker)).toBe(false);
});

test("absent config does not ask for publication files or touch the session artifact store", async () => {
  const f = await fixture();
  const result = await runFinalizeChecks({
    root: f.root,
    files: async () => { throw new Error("the publication set should not be queried without a config"); },
  });
  expect(result).toBeUndefined();
});

test("invalid syntax, version, shape and arguments identify the config and cannot be waived", async () => {
  const f = await fixture();
  const check = { name: "check", paths: ["src/"], command: [process.execPath] };
  const bad = [
    "{", JSON.stringify({ version: 2, checks: [check] }), JSON.stringify({ version: 1, checks: {}, extra: true }),
    ...[{ name: "" }, { paths: ["../x"] }, { paths: [".."] }, { paths: ["./x"] }, { paths: ["./"] }, { paths: [""] }, { paths: ["/"] }, { paths: [] }, { paths: ["C:/x"] }, { paths: ["/x"] }, { paths: ["src//"] }, { command: [""] }, { command: "true" }, { timeoutSeconds: 2.5 }, { timeoutSeconds: 0 }, { unknown: "field" }]
      .map((change) => JSON.stringify({ version: 1, checks: [{ ...check, ...change }] })),
    JSON.stringify({ version: 1, checks: [check, check] }),
  ];
  for (const source of bad) {
    await writeFile(f.configPath, source);
    await expect(f.run({ waiver: "even with waiver" })).rejects.toThrow(f.configPath);
  }
});
