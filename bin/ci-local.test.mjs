import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { coreCacheKey, coreInstallManifest, extensionTestCommand, harnessCorePin, linkHarness, makeCoreRunDir, obsoleteCorePins, parseShard, parseSuites, reusableCore,
  appTestFlags, changedTestCommand, harnessWidth, runApp, runCoreQueue, runsFixedSteps, setupTestCommands, shardFiles, verifyForkCore, withPrivateCache, withTestScratch } from "./ci-local.mjs";

const runner = fileURLToPath(new URL("./ci-local.mjs", import.meta.url));

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "cuelo-ci-local-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("suite selection preserves order and runs each suite at most once", () => {
  assert.deepEqual(parseSuites(["app", "harness-core", "app", "harness-extensions"]),
    ["app", "harness-core", "harness-extensions"]);
});

test("a persistent core failure stops its retry, but a recovered or unknown hint cannot skip tests", async (t) => {
  const log = join(fixture(t), "failure.log");
  writeFileSync(log, "fixture failure\n");
  for (const [first, fails] of [["b.ts", true], ["b.ts", false], ["../other.ts", false], [undefined, false]]) {
    const queue = ["a.ts", "b.ts", "c.ts"].map(name => ({ name, log }));
    const seen = [];
    const result = runCoreQueue(queue, 2, new AbortController().signal, first, async test => {
      seen.push(test.name);
      if (fails && test.name === first) test.failure = "exit 1";
    });
    if (fails) await assert.rejects(result, /Failed: b\.ts \(exit 1\)/);
    else await result;
    if (first === "b.ts") assert.equal(seen[0], first);
    assert.deepEqual(seen.sort(), fails ? ["b.ts"] : ["a.ts", "b.ts", "c.ts"]);
  }
});

test("long core jobs start early without changing the report or displacing a retry", async () => {
  const names = ["a.ts", "core-relay-regression-test.ts", "core-patch-test.ts", "b.ts"];
  const runs = names.map(name => ({ name }));
  for (const [width, expected] of [[2, [3, 0, 1, 2]], [4, [3, 2, 1, 0]]]) {
    const started = [];
    await runCoreQueue(runs, width, new AbortController().signal, "b.ts", async job => started.push(job.name));
    assert.deepEqual(started, expected.map(i => names[i]));
    assert.deepEqual(runs.map(job => job.name), names);
  }
});

test("shards cover every core test file exactly once and reject malformed specs", () => {
  const files = Array.from({ length: 23 }, (_, index) => `patches/core-${index}-test.ts`);
  for (const count of [1, 2, 3, 9]) {
    const parts = Array.from({ length: count }, (_, index) => shardFiles(files, parseShard(`${index + 1}/${count}`)));
    assert.deepEqual(parts.flat().sort(), [...files].sort());
    assert.equal(new Set(parts.flat()).size, files.length);
  }
  assert.equal(parseShard(undefined), undefined);
  assert.deepEqual(shardFiles(files, undefined), files);
  for (const bad of ["0/2", "3/2", "1/0", "1-2", "a/b", "1/2/3"]) assert.throws(() => parseShard(bad), /CUELO_CI_SHARD/);
});

test("low-memory and small hosts avoid isolating every app file", () => {
  assert.deepEqual(appTestFlags(12, 11.99), []);
  assert.deepEqual(appTestFlags(7, 32), []);
  assert.deepEqual(appTestFlags(8, 12), ["--parallel=2"]);
  assert.deepEqual(appTestFlags(11, 19.99), ["--parallel=2"]);
  assert.deepEqual(appTestFlags(12, 12), ["--parallel=4"]);
  assert.deepEqual(appTestFlags(12, 19.99), ["--parallel=4"]);
  assert.deepEqual(appTestFlags(12, 20), ["--parallel"]);
});

test("app gates block tests on failure and the candidate runs every file once across both processes", async (t) => {
  const dir = fixture(t);
  const calls = join(dir, "calls");
  const scripts = Object.fromEntries(["typecheck", "lint", "test"].map(name => [name, `bun check.js ${name}`]));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts }));
  writeFileSync(join(dir, "check.js"), `
    const name = process.argv[2];
    require("node:fs").appendFileSync("calls", name + "\\n");
    if (name === "test") require("node:fs").writeFileSync("args", process.argv.slice(3).join(" "));
    if (process.env.FAIL_CHECKS.split(",").includes(name)) process.exit(name === "lint" ? 22 : 21);
  `);
  const run = (gib, failures, shard, cores = 8, job = "") => {
    writeFileSync(calls, "");
    return runApp({ ...process.env, GITHUB_ACTIONS: String(!!job), GITHUB_JOB: job, FAIL_CHECKS: failures }, new AbortController().signal,
      { cwd: dir, cores, gib }, shard && parseShard(shard));
  };
  const steps = () => readFileSync(calls, "utf8").trim().split("\n");
  await assert.rejects(run(11, "typecheck"), /typecheck: exit 21/);
  assert.deepEqual(steps(), ["typecheck"]);
  await run(11, "");
  assert.doesNotMatch(readFileSync(join(dir, "args"), "utf8"), /--parallel/);
  await assert.rejects(run(12, "typecheck,lint"), /typecheck: exit 21; bun run lint: exit 22/);
  assert.deepEqual(steps().sort(), ["lint", "typecheck"]);
  await assert.rejects(run(12, "lint"), /lint: exit 22/);
  assert.deepEqual(steps().sort(), ["lint", "typecheck"]);
  await run(12, "");
  assert.equal(steps().at(-1), "test");
  assert.deepEqual(steps().sort(), ["lint", "test", "typecheck"]);
  // A gate failure still stops both test processes. Low memory retains one process.
  await assert.rejects(run(12, "typecheck,lint", undefined, 4), /typecheck: exit 21; bun run lint: exit 22/);
  assert.deepEqual(steps().sort(), ["lint", "typecheck"]);
  await run(11, "", undefined, 4);
  assert.equal(steps().at(-1), "test");
  assert.equal(readFileSync(join(dir, "args"), "utf8"), "--timeout=60000");
  // A run without the public build job still covers both gates across its shards.
  for (const [shard, expected] of [["1/3", ["test"]], ["2/3", ["typecheck", "test"]], ["3/3", ["lint", "test"]],
    ["1/2", ["lint", "test"]], ["2/2", ["typecheck", "test"]], ["1/1", ["typecheck", "lint", "test"]]]) {
    await run(11, "", shard);
    assert.deepEqual(steps(), expected, shard);
    const args = readFileSync(join(dir, "args"), "utf8");
    if (shard !== "1/1") assert.match(args, new RegExp(`--isolate --shard=${shard}`));
  }
  // A failed check blocks its own shard's tests.
  await assert.rejects(run(11, "typecheck", "2/3"), /typecheck: exit 21/);
  assert.deepEqual(steps(), ["typecheck"]);
  await assert.rejects(run(11, "lint", "3/3"), /lint: exit 22/);
  assert.deepEqual(steps(), ["lint"]);

  for (const [shard, expected] of [["1/3", ["test"]], ["2/3", ["typecheck", "test"]], ["3/3", ["test"]]]) {
    await run(7, "", shard, 2, "verify-linux");
    assert.deepEqual(steps(), expected, shard);
    assert.equal(readFileSync(join(dir, "args"), "utf8"), `--isolate --shard=${shard}`);
  }
  await assert.rejects(run(7, "lint", "3/3", 2, "candidate"), /lint: exit 22/);
  assert.deepEqual(steps(), ["lint"]);

  // Only the two known Git files move. New siblings and nested names stay with the SDK.
  const waits = ["session-index/nested/a", "security-audit/b", "session-worktree/index", "session-worktree/maintenance"];
  const serial = ["session-index-other/c", "d", "session-worktree/runtime", "session-worktree/new",
    "session-worktree/nested/index", "session-worktree-other/maintenance"];
  const files = [...waits, ...serial];
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { ...scripts, test: "bun test ./lib" } }));
  for (const file of files) {
    const path = join(dir, "lib", `${file}.test.ts`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `import { test } from "bun:test";
      test("${file}", () => {
        require("node:fs").appendFileSync("calls", "${file} " + process.pid + "\\n");
        if (process.env.FAIL_CHECKS.split(",").includes("${file}")) throw new Error("fixture failure");
      });`);
  }
  const candidate = (failures) => runApp({ ...process.env, GITHUB_ACTIONS: "true", FAIL_CHECKS: failures },
    new AbortController().signal, { cwd: dir, cores: 2, gib: 7 });
  const checkFiles = (records, split) => {
    assert.deepEqual(records.map(line => line.split(" ")[0]).sort(), [...files].sort());
    const workers = Object.fromEntries(records.map(line => line.split(" ")));
    for (const file of waits) assert.equal(workers[file], workers["security-audit/b"], file);
    for (const file of serial) assert.equal(workers[file], workers.d, file);
    if (split) assert.notEqual(workers.d, workers["security-audit/b"]);
    else assert.equal(workers.d, workers["security-audit/b"]);
  };
  let available = 12;
  writeFileSync(calls, "");
  await runApp({ ...process.env, GITHUB_ACTIONS: "false", FAIL_CHECKS: "" }, new AbortController().signal,
    { cwd: dir, cores: 4, get gib() { return available--; } });
  checkFiles(steps().slice(2), false);
  await run(12, "", undefined, 4);
  checkFiles(steps().slice(2), true);
  writeFileSync(calls, "");
  await candidate("");
  const [typecheck, lint, ...records] = steps();
  assert.deepEqual([typecheck, lint], ["typecheck", "lint"]);
  checkFiles(records, true);
  await assert.rejects(candidate("session-worktree/index"), /^Error: bun test --isolate .*: exit 1$/);
  await assert.rejects(candidate("session-worktree/runtime"), /^Error: bun run test .*: exit 1$/);
  await assert.rejects(candidate("session-worktree/runtime,session-worktree/maintenance"),
    /bun run test .*: exit 1; bun test --isolate .*: exit 1/);
});

test("only a gate that rejects the files counts as a finding; crashes, kills and failed tests keep their rerun", { skip: process.platform === "win32" }, async (t) => {
  const dir = fixture(t);
  const scripts = Object.fromEntries(["typecheck", "lint", "test"].map(name => [name, `bun check.js ${name}`]));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts }));
  // lint answers half a second after typecheck has started, so an exit there is always seen first; "hold" never ends on its own.
  writeFileSync(join(dir, "check.js"), `
    const fs = require("node:fs"), name = process.argv[2], exits = JSON.parse(process.env.EXITS);
    const end = () => exits[name] === "hold" ? setInterval(() => {}, 60_000) : process.exit(exits[name] ?? 0);
    if (name === "typecheck") fs.writeFileSync("typecheck.pid", String(process.pid));
    if (name !== "lint" || !exits.typecheck) end();
    else {
      const wait = setInterval(() => { if (!fs.existsSync("typecheck.pid")) return; clearInterval(wait); setTimeout(end, 500); }, 20);
    }
  `);
  const pid = join(dir, "typecheck.pid");
  const alive = (id) => { try { process.kill(id, 0); return true; } catch { return false; } };
  for (const [gib, exits, finding] of [
    [12, { lint: 1 }, true], [11, { lint: 1 }, true], [12, { typecheck: 2 }, true], [12, { typecheck: "hold", lint: 1 }, true],
    [12, { lint: 2 }, false], [12, { typecheck: 134 }, false], [12, { typecheck: 134, lint: 1 }, false], [12, { test: 1 }, false],
  ]) {
    rmSync(pid, { force: true });
    await assert.rejects(runApp({ ...process.env, GITHUB_ACTIONS: "false", EXITS: JSON.stringify(exits) }, new AbortController().signal,
      { cwd: dir, cores: 8, gib }), (error) => assert.equal(Boolean(error.finding), finding, `${gib} ${JSON.stringify(exits)}`) ?? true);
    if (exits.typecheck !== "hold") continue;
    const held = Number(readFileSync(pid, "utf8"));
    for (let i = 0; alive(held) && i < 100; i++) await new Promise((done) => setTimeout(done, 50));
    assert.equal(alive(held), false, "a rejection by lint stops the typecheck still running");
  }
  // The command line reports it: public-notes starts python3, a finding exits 1 and a missing script exits 2.
  for (const [end, status] of [["process.exit(1)", 65], ["process.exit(2)", 1], ["process.kill(process.pid, 'SIGKILL')", 1]]) {
    writeFileSync(join(dir, "python3"), `#!${process.execPath}\n${end};`, { mode: 0o755 });
    const result = spawnSync(process.execPath, [runner, "public-notes"], { env: { HOME: dir, PATH: dir }, encoding: "utf8" });
    assert.equal(result.status, status, `${end}: ${result.stderr}`);
  }
});

test("shared memory limits nested workers without changing extension coverage", () => {
  const serial = extensionTestCommand(undefined, false, 1);
  for (const [cores, gib, extensions, core] of [
    [16, 6.99, 1, 2], [16, 7, 3, 3], [16, 9.99, 3, 3], [16, 10, 4, 4], [16, 12, 4, 5], [16, 15.99, 4, 5], [16, 16, 6, 5], [16, 20, 6, 8],
    [12, 9.99, 3, 3], [12, 10, 4, 4], [12, 12, 4, 5], [12, 20, 4, 6],
    [8, 6.99, 1, 2], [8, 10, 2, 3], [8, 19.99, 2, 3],
    [7, 20, 2, 3], [4, 11.99, 1, 2], [4, 12, 2, 2], [4, 16, 2, 2], [3, 32, 1, 1], [1, 16, 1, 1],
  ]) {
    const width = harnessWidth(cores, gib);
    assert.deepEqual(width, { extensions, core });
    const argv = extensionTestCommand(undefined, false, width.extensions);
    assert.deepEqual(argv.filter(arg => !arg.startsWith("--parallel")), serial);
    assert.deepEqual(argv.filter(arg => arg.startsWith("--parallel")), extensions === 1 ? [] : [`--parallel=${extensions}`]);
  }
});

test("extension shards share test directories and only the candidate matrix uses timing weights", () => {
  const unsharded = extensionTestCommand(undefined, true, 1);
  assert.ok(!unsharded.some((arg) => arg.startsWith("--shard") || arg === "--isolate"));
  const timings = "--timings=agent/extensions/tests/fixtures/extension-timings.json";
  for (const count of [3, 6]) {
    for (let index = 1; index <= count; index++) {
      const shard = `${index}/${count}`;
      const argv = extensionTestCommand(parseShard(shard), true, 1);
      assert.deepEqual(argv, ["bun", "test", "--isolate", `--shard=${shard}`, ...(count === 3 ? [timings] : []), ...unsharded.slice(2)]);
    }
  }
  assert.deepEqual(extensionTestCommand(parseShard("1/1"), true, 1), unsharded);
  assert.ok(extensionTestCommand(undefined, false, 1).includes("--timeout=60000"));
  assert.deepEqual([undefined, "1/3", "2/3", "3/3"].map((spec) => runsFixedSteps(parseShard(spec))), [true, true, false, false]);
});

test("a shard's real bun flags keep one test file's module and global state from reaching the next", () => {
  // Two files that each fail if another file ran before them in the same registry: the shard flags must pass them,
  // and the same flags without --isolate must not (2026-12-05: shared state broke shards 1-3 of harness-extensions).
  const dir = mkdtempSync(join(tmpdir(), "ci-local-isolate-"));
  try {
    writeFileSync(join(dir, "shared.ts"), "export const loads = (globalThis.__loads = ((globalThis.__loads as number) ?? 0) + 1);\n");
    for (const name of ["a", "b"]) {
      writeFileSync(join(dir, `${name}.test.ts`), `import { test, expect } from "bun:test";\nimport { loads } from "./shared";\n`
        + `test("${name} starts in a fresh registry", () => { expect(loads).toBe(1); expect((globalThis as any).__seen).toBeUndefined(); (globalThis as any).__seen = "${name}"; });\n`);
    }
    const flags = extensionTestCommand(parseShard("1/2"), true, false).filter((arg) => arg.startsWith("--") && !arg.startsWith("--shard="));
    assert.ok(flags.includes("--isolate"));
    const bun = (args) => spawnSync("bun", ["test", ...args, "./a.test.ts", "./b.test.ts"], { cwd: dir, encoding: "utf8" });
    const isolated = bun(flags);
    assert.equal(isolated.status, 0, isolated.stdout + isolated.stderr);
    const shared = bun(flags.filter((arg) => arg !== "--isolate"));
    assert.notEqual(shared.status, 0, "without --isolate the second file sees the first file's state");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI rejects missing or invalid suites before it prepares anything", () => {
  const node = process.versions.bun ? "node" : process.execPath;
  const help = spawnSync(node, [runner, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:.*harness-extensions.*harness-core.*app/);
  for (const args of [[], ["app", "typo"], ["app", "--help"]]) {
    const result = spawnSync(node, [runner, ...args], { encoding: "utf8" });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Usage:/);
    if (args.length) assert.match(result.stderr, /Unknown suite:/);
    assert.equal(result.stdout, "");
  }
});

test("clean check environment reaches the CI runner's first child", { skip: process.platform === "win32" }, (t) => {
  const dir = fixture(t);
  const probe = join(dir, "bun");
  const keys = ["oMp_CheckFixture", "cuELo_CheckFixture", "Pi_CheckFixture", "mNeMoPi_CheckFixture", "eGo_LiTe_CheckFixture", "pLuGiN_LaB_CheckFixture"];
  const env = { HOME: dir, PATH: dir, OMP_NUM_THREADS: "1", OMP_DAEMON_DIR: join(dir, "live"), OMP_FINALIZE_BUN_CACHE: join(dir, "generated-cache"), CUELO_CI_CORE_DIR: join(dir, "core") };
  for (const key of keys) env[key] = "fixture";
  // Stop at the first child without ever invoking a package manager or preparing a source tree.
  const node = process.execPath;
  const absent = [...keys, "OMP_FINALIZE_BUN_CACHE", "CUELO_CI_CORE_DIR"];
  writeFileSync(probe, `#!${node}
    const e = process.env;
    require("fs").writeFileSync(${JSON.stringify(join(dir, "report"))}, JSON.stringify([
      e.PATH, e.BUN_INSTALL_CACHE_DIR, e.OMP_NUM_THREADS, e.OMP_DAEMON_DIR, ...${JSON.stringify(absent)}.map(k => Object.hasOwn(e,k))]));
    process.exit(21);`, { mode: 0o755 });
  const result = spawnSync(node, [runner, "app"], { env, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /exit 21/);
  const { 3: daemons, ...seen } = JSON.parse(readFileSync(join(dir, "report"), "utf8"));
  assert.deepEqual(Object.values(seen), [dir, env.OMP_FINALIZE_BUN_CACHE, "1", ...absent.map(() => false)]);
  assert.match(daemons, /cuelo-daemon-/, "tests get a daemon directory of their own, never the user's");
  assert.equal(existsSync(daemons), false);
});

test("a run ends what still uses its daemon directory, also when interrupted meanwhile, and leaves a neighbour alone", { skip: process.platform !== "linux" }, (t) => {
  const dir = fixture(t);
  // A folder outside ASCII, and the variable as the first entry of the environment.
  const temp = join(dir, "임시");
  mkdirSync(temp);
  const slow = `const fs = require("fs"); setInterval(() => {}, 1000);
    process.on("SIGTERM", () => {
      process.kill(Number(process.env.RUNNER), "SIGTERM");
      setTimeout(() => { fs.writeFileSync("ended", ""); process.exit(); }, 300);
    });
    fs.writeFileSync("ready", "");`;
  writeFileSync(join(dir, "bun"), `#!${process.execPath}
    const fs = require("fs"), start = (code, OMP_DAEMON_DIR) => {
      const env = { OMP_DAEMON_DIR, PATH: "/usr/bin", RUNNER: String(process.ppid) };
      const child = require("child_process").spawn(process.execPath, ["-e", code], { cwd: ${JSON.stringify(dir)}, detached: true, stdio: "ignore", env });
      child.unref();
      return String(child.pid);
    };
    start(${JSON.stringify(slow)}, process.env.OMP_DAEMON_DIR + "/core-x-test.ts");
    fs.writeFileSync(${JSON.stringify(join(dir, "neighbour"))}, start("setInterval(() => {}, 1000)", process.env.OMP_DAEMON_DIR + "-other"));
    setInterval(() => { if (fs.existsSync(${JSON.stringify(join(dir, "ready"))})) process.exit(21); }, 10);`, { mode: 0o755 });
  const result = spawnSync(process.execPath, [runner, "app"], { env: { HOME: dir, PATH: dir, TMPDIR: temp }, encoding: "utf8" });
  const neighbour = Number(readFileSync(join(dir, "neighbour"), "utf8"));
  t.after(() => process.kill(neighbour, "SIGKILL"));
  assert.equal(result.status, 1);
  assert.equal(existsSync(join(dir, "ended")), true, result.stderr);
  assert.deepEqual(readdirSync(temp), []);
  process.kill(neighbour, 0);
});

test("concurrent suites of one finalize run install and prepare the checkout once", { skip: process.platform === "win32" }, async (t) => {
  const dir = fixture(t);
  const checkout = join(dir, "checkout");
  mkdirSync(join(checkout, "bin"), { recursive: true });
  writeFileSync(join(checkout, "bin", "ci-local.mjs"), readFileSync(runner));
  const calls = join(dir, "calls");
  // A package manager stand-in: installs and prepare:source succeed, the first app step stops the suite.
  writeFileSync(join(dir, "bun"), `#!${process.execPath}
    const args = process.argv.slice(2);
    require("fs").appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
    process.exit(args[0] === "install" || args[1] === "prepare:source" ? 0 : 21);`, { mode: 0o755 });
  const env = { HOME: dir, PATH: dir, OMP_FINALIZE_RUN_ID: "run-1" };
  const suite = () => new Promise((done) => spawn(process.execPath, [join(checkout, "bin", "ci-local.mjs"), "app"], { env, stdio: "ignore" }).on("close", done));
  assert.deepEqual(await Promise.all([suite(), suite(), suite()]), [1, 1, 1]);
  const count = (prefix) => readFileSync(calls, "utf8").split("\n").filter((line) => line.startsWith(prefix)).length;
  assert.deepEqual([count('["install"'), count('["run","prepare:source"'), count('["run","typecheck"')], [1, 1, 3]);
  // A later finalize run prepares again.
  env.OMP_FINALIZE_RUN_ID = "run-2";
  assert.equal(await suite(), 1);
  assert.deepEqual([count('["install"'), count('["run","prepare:source"')], [2, 2]);
});

test("pristine cache key follows the exact core pin and platform", () => {
  const initial = coreCacheKey("19.0.1", "linux", "x64");
  assert.notEqual(initial, coreCacheKey("19.0.2", "linux", "x64"));
  assert.notEqual(initial, coreCacheKey("19.0.1", "linux", "arm64"));
  assert.throws(() => coreCacheKey("^19.0.1", "linux", "x64"), /exact/);
});

test("reuses a complete installation of the exact pinned fork core", (t) => {
  const dir = fixture(t);
  const scope = join(dir, "node_modules/@oh-my-pi");
  const target = join(scope, "pi-coding-agent");
  const pin = "19.0.1-fork.0123456789ab";
  assert.equal(reusableCore(dir, pin), false);
  mkdirSync(join(target, "src/registry"), { recursive: true });
  writeFileSync(join(target, "package.json"), '{"version":"19.0.1","cueloFork":{"commit":"0123456789abcdef"}}');
  assert.equal(reusableCore(dir, pin), false);
  writeFileSync(join(target, "src/registry/agent-registry.ts"), "");
  assert.equal(reusableCore(dir, pin), false);
  // 다른 아키텍처의 네이티브 패키지만 있으면 이 기계에서는 돌 수 없다.
  const other = process.arch === "x64" ? "arm64" : "x64";
  const otherDir = join(scope, `pi-natives-${process.platform}-${other}`);
  mkdirSync(otherDir);
  assert.equal(reusableCore(dir, pin), false);
  rmSync(otherDir, { recursive: true });
  mkdirSync(join(scope, `pi-natives-${process.platform}-${process.arch}`));
  assert.equal(reusableCore(dir, pin), true);
  assert.equal(reusableCore(dir, "19.0.2-fork.0123456789ab"), false);
  assert.equal(reusableCore(dir, "19.0.1-fork.aaaaaaaaaaaa"), false);
  writeFileSync(join(target, "package.json"), '{"version":"19.0.1"}');
  assert.equal(reusableCore(dir, pin), false);
  assert.throws(() => reusableCore(dir, "19.0.1"), /Expected a fork core pin/);
});

test("the fork core check refuses edited files and a missing agent digest", (t) => {
  const { packageDigests } = createRequire(import.meta.url)("./core-fork-tree.js");
  const dir = fixture(t);
  const scope = join(dir, "node_modules/@oh-my-pi");
  mkdirSync(join(scope, "pi-coding-agent/src"), { recursive: true });
  writeFileSync(join(scope, "pi-coding-agent/src/a.ts"), "declared\n");
  const trees = packageDigests(scope, ["pi-coding-agent"]);
  verifyForkCore(dir, { commit: "abc", trees });
  assert.throws(() => verifyForkCore(dir, { commit: "abc" }), /pi-coding-agent: no digest is declared/);
  writeFileSync(join(scope, "pi-coding-agent/src/a.ts"), "edited\n");
  assert.throws(() => verifyForkCore(dir, { commit: "abc", trees }), /pi-coding-agent: installed files differ/);
});

test("the core install takes the app's fork tarball and overrides, and a manifest without the fork is refused", () => {
  const pkg = "@oh-my-pi/pi-coding-agent";
  const overrides = { "@oh-my-pi/pi-ai": "file:ai.tgz" };
  assert.deepEqual(coreInstallManifest({ dependencies: { [pkg]: "file:agent.tgz", "left-pad": "1.3.0" }, overrides }),
    { dependencies: { [pkg]: "file:agent.tgz" }, overrides });
  assert.equal(harnessCorePin({ cueloBuild: { coreVersion: "19.4.11", coreFork: { commit: "0123456789abcdef" } } }), "19.4.11-fork.0123456789ab");
  assert.throws(() => harnessCorePin({ cueloBuild: { coreVersion: "19.4.11" } }), /stock npm core is not supported/);
});

test("keeps the just-installed pin and latest previous pin even after a clock change", () => {
  const old = coreCacheKey("18.22.0");
  const active = coreCacheKey("19.0.1");
  const recentBackport = coreCacheKey("18.23.0");
  const entries = [
    { name: old, installedAt: 1 },
    { name: recentBackport, installedAt: 3 },
    { name: active, installedAt: 0 },
    { name: "elsewhere-x64-19.0.1", installedAt: 4 },
    { name: ".lock", installedAt: 5 },
  ];
  assert.deepEqual(obsoleteCorePins(entries, active), [old]);
});

test("sweeps only scratch runs owned by a dead PID", (t) => {
  const dir = fixture(t);
  const reaped = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(reaped.status, 0);
  const dead = join(dir, `run-${reaped.pid}-abcdef`);
  const live = join(dir, `run-${process.pid}-abcdef`);
  const unrelated = join(dir, "unrelated");
  for (const path of [dead, live, unrelated]) mkdirSync(path);
  const scratch = makeCoreRunDir(dir);
  assert.equal(existsSync(dead), false);
  assert.equal(existsSync(live), true);
  assert.equal(existsSync(unrelated), true);
  assert.equal(existsSync(scratch), true);
});

test("scratch core links the harness like an installed package, and cleanup leaves the harness intact", (t) => {
  const dir = fixture(t);
  const harness = join(dir, "harness");
  const checkout = join(dir, "run", "core");
  mkdirSync(harness);
  writeFileSync(join(harness, "keep.txt"), "x");
  mkdirSync(checkout, { recursive: true });
  linkHarness(checkout, harness);
  const link = join(checkout, "Tools", "OMP_Global_Config");
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(realpathSync(link), realpathSync(harness));
  rmSync(join(dir, "run"), { recursive: true, force: true });
  assert.equal(readFileSync(join(harness, "keep.txt"), "utf8"), "x");
});

test("finalize config selects the public scan for every published path, other suites only for affected paths, or all for shared CI inputs", () => {
  const { version, checks } = JSON.parse(readFileSync(new URL("../.finalize-checks.json", import.meta.url), "utf8"));
  assert.equal(version, 1);
  // Same rule as the previous finalize runner's `matches` (a .ts module that needs Bun, so it is replicated here); "." is not used in the committed config until 0.10.411 is installed everywhere.
  const selected = (...paths) => checks.filter((check) => paths.some((file) => check.paths.some((pattern) =>
    pattern.endsWith("/") ? file.startsWith(pattern) : file === pattern))).map((check) => check.name);
  const all = ["harness-extensions", "harness-core", "public-notes", "app", "public-scan", "private-files"];
  assert.deepEqual(checks.map((check) => check.command), all.map((suite) => ["node", "bin/ci-local.mjs", suite]));
  assert.deepEqual(selected("doc/history/x.md", "HANDOFF.md"), []);
  assert.deepEqual(selected("docs/harness.md"), ["public-scan"]);
  assert.deepEqual(selected("README.md"), ["public-notes", "public-scan"]);
  assert.ok(selected("Tools/CUELO_Setup/files/x.js").includes("harness-extensions"));
  assert.deepEqual(selected("CHANGELOG.md"), ["public-notes", "public-scan"]);
  assert.deepEqual(selected(".github/scripts/public-notes-scan.py"), ["public-notes", "app", "public-scan", "private-files"]);
  assert.deepEqual(selected("Tools/OMP_Global_Config/agent/extensions/x.ts"), ["harness-extensions", "public-scan", "private-files"]);
  assert.deepEqual(selected("Tools/OMP_Global_Config/patches/core-example-test.ts"), ["harness-extensions", "harness-core", "public-scan", "private-files"]);
  assert.deepEqual(selected("Tools/OMP_Global_Config/patches/apply-notices.mjs"), all.filter((name) => name !== "public-notes"));
  assert.deepEqual(selected("lib/x.ts"), ["app", "public-scan"]);
  assert.deepEqual(selected("tsconfig.typecheck.json"), ["app", "public-scan"]);
  for (const path of [".finalize-checks.json", "bin/ci-local.mjs", ".github/workflows/ci.yml"]) assert.deepEqual(selected(path), all, path);
  for (const path of ["package.json", "bun.lock"]) assert.deepEqual(selected(path), all.filter((name) => name !== "private-files"), path);
});

test("only the changed extension tests that the public mirror receives run in its copy, with the suite's own flags", () => {
  const at = (path) => `Tools/OMP_Global_Config/${path}`;
  const suite = extensionTestCommand(undefined, false, 4);
  const hidden = new Set([at("agent/extensions/tests/private.test.ts")]);
  const others = [at("agent/extensions/tests/private.test.ts"), at("agent/extensions/lib/helper.ts"), at("evals/outcome/run.test.mjs"), "lib/model-roles.test.mjs", "bin/ci-local.test.mjs"];
  assert.deepEqual(changedTestCommand([at("agent/tools/git-finalizer/note.test.ts"), ...others, at("effort-judge/judge.spec.ts")], hidden, suite),
    ["bun", "test", "--timeout=60000", "--parallel=4", "--isolate", "./agent/tools/git-finalizer/note.test.ts", "./effort-judge/judge.spec.ts"]);
  // An argv without a file would run every test under the harness.
  assert.equal(changedTestCommand(others, hidden, suite), undefined);
});

test("harness-extensions runs the CI policy and helper steps behind a public-mirror skip guard and referenced files exist", () => {
  // Comments are stripped so a commented-out command cannot satisfy the assertions.
  const source = readFileSync(runner, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const functionBody = (name) => new RegExp(`async function ${name}\\([^)]*\\) \\{([\\s\\S]*?)\\n\\}`).exec(source)?.[1] ?? "";
  const body = functionBody("runExtensions");
  const root = fileURLToPath(new URL("../", import.meta.url));
  const harness = join(root, "Tools/OMP_Global_Config");
  const setup = join(root, "Tools/CUELO_Setup");
  // The policy and agent steps sit inside an existence guard on agent/config.yml and print the skip line otherwise.
  assert.match(body, /if \(existsSync\(join\(harness, "agent\/config\.yml"\)\)\) \{\s*await run\(\[process\.execPath, "patches\/validate-harness-policy\.mjs"\], harness, env, signal\);\s*await run\(\[process\.execPath, "patches\/build-agents\.mjs", "--check"\], harness, env, signal\);\s*\} else \{\s*console\.log\("skipped: private inputs absent \(public mirror\)/);
  assert.deepEqual(setupTestCommands(false), []);
  const helperFiles = setupTestCommands(true).flat().filter(arg => arg.includes(".test.")).map(file => file.replace(/^\.\//, ""));
  assert.deepEqual(helperFiles, ["files/set-release-version.test.js",
    "cloud/parity/parity.test.mjs", "cloud/root-action/root-action.test.mjs"]);
  // The public mirror lacks .publicignore. Where it is present, a file may be absent only if it is publicignored; where it is not, only
  // the files this guard names as private may be absent.
  const ignoreFile = join(root, ".publicignore");
  const ignored = existsSync(ignoreFile)
    ? new Set(spawnSync("git", ["ls-files", "-z", "-ci", "--exclude-from=.publicignore"], { cwd: root, encoding: "utf8" }).stdout.split("\0").filter(Boolean))
    : undefined;
  const guarded = new Set(["Tools/OMP_Global_Config/agent/config.yml", ...helperFiles.map(file => `Tools/CUELO_Setup/${file}`)]);
  const mayBeAbsent = (rel) => ignored ? ignored.has(rel) : guarded.has(rel);
  if (ignored) for (const rel of guarded) assert.ok(ignored.has(rel), `${rel} guarded but not publicignored`);
  const need = (dir, file) => {
    const rel = join(dir, file).slice(root.length).replaceAll("\\", "/");
    assert.ok(existsSync(join(dir, file)) || mayBeAbsent(rel), rel);
  };
  need(harness, "agent/config.yml");
  for (const file of ["patches/check-extension-duplicates.mjs", "patches/validate-harness-policy.mjs", "patches/build-agents.mjs"]) need(harness, file);
  for (const file of helperFiles) need(setup, file);
  // Every path-like argument runExtensions passes to a runner must exist (relative to the harness dir); the bun test
  // directories come from extensionTestCommand, which every shard shares.
  const referenced = [...body.matchAll(/"((?:\.\/)?(?:patches|agent|skill-cost)\/[^"]*|\.\/skill-cost)"/g)].map((match) => match[1])
    .concat(extensionTestCommand(undefined).filter((arg) => arg.startsWith("./")));
  assert.ok(referenced.includes("agent/skills/kill-ai-slop/scripts/scan.test.mjs"));
  for (const file of referenced) need(harness, file.replace(/^\.\//, ""));
  // thin-main.test.ts lives under this root, so it runs before every push.
  assert.ok(referenced.includes("./agent/extensions/tests"));
  need(harness, "agent/extensions/tests/thin-main.test.ts");
});

test("public-scan, run for real in a scratch repository, refuses a staged personal path and names the file", () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-local-public-scan-"));
  try {
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_"))), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    const git = (...args) => spawnSync("git", args, { cwd: dir, env, encoding: "utf8" });
    for (const rel of ["bin/ci-local.mjs", ".github/scripts/public-content-scan.py"]) {
      mkdirSync(join(dir, rel, ".."), { recursive: true });
      writeFileSync(join(dir, rel), readFileSync(new URL(`../${rel}`, import.meta.url)));
    }
    writeFileSync(join(dir, ".publicignore"), "/doc/\n/.publicdeny\n");
    writeFileSync(join(dir, ".publicdeny"), "^private-fixture$\n");
    mkdirSync(join(dir, ".github/workflows"), { recursive: true });
    writeFileSync(join(dir, ".github/workflows/publish-public.yml"), "");
    mkdirSync(join(dir, "lib"));
    // Assembled at run time so this published test file passes the scanner itself.
    const bad = `const p = '${["", "home", "u", "x"].join("/")}';\n`;
    git("init", "-q");
    writeFileSync(join(dir, "lib/a.txt"), bad);
    git("add", "-A");
    const scan = () => spawnSync(process.execPath, ["bin/ci-local.mjs", "public-scan"], { cwd: dir, env, encoding: "utf8" });
    const refused = scan();
    assert.equal(refused.status, 65, "a finding, so git_finalize stops the other checks and does not rerun this one");
    assert.match(refused.stdout + refused.stderr, /lib\/a\.txt:1: user folder in a path/);
    writeFileSync(join(dir, "lib/a.txt"), "clean\n");
    git("add", "-A");
    assert.equal(scan().status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a core test's private scratch is removed when it passes or throws, and sandbox tests keep the inherited temp", async () => {
  const base = mkdtempSync(join(tmpdir(), "ci-local-scratch-"));
  try {
    let seen;
    assert.equal(await withTestScratch({ A: "1" }, "core-x-test.ts", async (env) => {
      seen = env.TMPDIR;
      writeFileSync(join(env.TMPDIR, "fixture"), "x");
      return 0;
    }, base), 0);
    assert.ok(seen.startsWith(join(base, "cuelo-core-test-")));
    await assert.rejects(withTestScratch({}, "core-y-test.ts", async (env) => {
      writeFileSync(join(env.TMPDIR, "fixture"), "x");
      throw new Error("killed");
    }, base), /killed/);
    assert.deepEqual(readdirSync(base), []);
    await withTestScratch({ A: "1" }, "core-patch-test.ts", async (env) => assert.deepEqual(env, { A: "1" }), base);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("a core fixture's late cache writer finishes before its scratch disappears", { skip: process.platform !== "linux" }, async (t) => {
  const base = fixture(t);
  const receipt = join(base, "closed");
  const scratch = await withTestScratch({ PATH: process.env.PATH }, "core-late-test.ts", async env => {
    const writer = spawn(process.execPath, ["-e", `
      const fs = require("node:fs");
      process.once("SIGTERM", () => {
        fs.writeFileSync(process.env.TMPDIR + "/cache", "last write");
        fs.writeFileSync("closed", "flushed");
        process.exit(0);
      });
      setTimeout(() => process.exit(1), 10000);
      process.stdout.write("ready");
    `], { env, cwd: base, stdio: ["ignore", "pipe", "inherit"] });
    t.after(() => { if (writer.exitCode === null && writer.signalCode === null) writer.kill("SIGKILL"); });
    await new Promise((resolve, reject) => {
      writer.once("error", reject);
      writer.once("exit", code => reject(new Error(`writer exited before ready: ${code}`)));
      writer.stdout.once("data", resolve);
    });
    return env.TMPDIR;
  }, base);
  assert.equal(readFileSync(receipt, "utf8"), "flushed");
  assert.equal(existsSync(scratch), false);
});

test("extension tests get a private pwsh cache that is removed afterwards; GitHub runs keep their environment", async () => {
  const base = mkdtempSync(join(tmpdir(), "ci-local-scratch-"));
  try {
    await assert.rejects(withPrivateCache({ A: "1" }, async (env) => {
      assert.equal(env.A, "1");
      assert.ok(env.XDG_CACHE_HOME.startsWith(join(base, "cuelo-extension-cache-")));
      writeFileSync(join(env.XDG_CACHE_HOME, "StartupProfileData-NonInteractive"), "x");
      throw new Error("killed");
    }, base), /killed/);
    assert.deepEqual(readdirSync(base), []);
    await withPrivateCache({ GITHUB_ACTIONS: "true" }, async (env) => assert.deepEqual(env, { GITHUB_ACTIONS: "true" }), base);
  } finally { rmSync(base, { recursive: true, force: true }); }
});
