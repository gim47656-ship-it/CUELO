#!/usr/bin/env node
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { setMaxListeners } from "node:events";
import { createRequire } from "node:module";
import { appendFileSync, constants, closeSync, copyFileSync, cpSync, existsSync, globSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, statSync, statfsSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, constants as osConstants, homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const harness = join(root, "Tools/OMP_Global_Config");
const corePackage = "@oh-my-pi/pi-coding-agent";
const coreVersionPattern = "\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?";
const coreVersion = new RegExp(`^${coreVersionPattern}$`);
const suites = ["harness-extensions", "harness-core", "public-notes", "public-scan", "private-files", "app"];
const usage = `Usage: node bin/ci-local.mjs <${suites.join(" | ")}> [...]`;
// Keep small shared hosts serial. On larger hosts, overlapping many disk-backed SDK and git
// fixtures can exhaust the five-second test budget even with no other suite running.
// Local publication starts the app, extension and core suites together. On a
// 12-core host with a running VM, their workers and tmpfs exhausted RAM. Leave
// room for the candidate install and the desktop before enabling nested workers.
const availableGiB = () => process.env.OMP_FINALIZE_RUN_ID && process.env.GITHUB_ACTIONS !== "true"
  ? process.availableMemory() / 1024 ** 3 : Infinity;
const sharedGiB = availableGiB();

// Files a gate rejects are rejected again on a rerun. ci-local then exits with this status, and finalize-checks stops the other
// suites and skips the rerun. A kill, an ESLint crash or a failed test exits 1 and keeps the rerun. A gate script that throws
// also exits 1 and so counts as a rejection: publication is refused without the rerun, never let through.
const findingStatus = 65;

// ci.yml names a JSON-lines file in CUELO_CI_CHECKS; each check below is appended to it for the job summary
// (.github/scripts/ci-summary.mjs), which counts preflight gates apart from direct tests. Unset elsewhere.
let checksFile;
async function phase(category, name, body) {
  const start = performance.now();
  let outcome = "failure";
  try {
    const value = await body();
    outcome = "success";
    return value;
  } catch (error) {
    // tsc exits 2 on type errors; for ESLint 2 is a crash. The public scan runs in this process and marks what it found by its message.
    if (category === "gate" && (error.failure === "exit 1" || (name === "typecheck" && error.failure === "exit 2")
      || error.message.startsWith("public content scan:"))) error.finding = true;
    throw error;
  } finally {
    if (checksFile) {
      appendFileSync(checksFile, `${JSON.stringify({ category, name, outcome, seconds: Number(((performance.now() - start) / 1000).toFixed(1)) })}\n`);
    }
  }
}

// Reserve file-by-file isolation of the entire app suite for larger hosts.
// Measured on a 16-core PC (2026-12-26, anonymous plus tmpfs memory): two workers took 119 s and peaked at 2.9 GiB, four took 69 s and 4.4 GiB.
// Beside the four extension and five core workers below that stays under 10 GiB, and under 16 GiB the finalize runner starts only two suites together.
export function appTestFlags(cores, gib) {
  if (cores < 8 || gib < 12) return [];
  return [gib >= 20 ? "--parallel" : `--parallel=${cores >= 12 ? 4 : 2}`];
}

export function harnessWidth(cores, gib) {
  const half = Math.max(1, Math.floor(cores / 2));
  // Below eight cores the finalizer runs just one suite at a time. Two
  // extension workers can overlap independent Git and PowerShell fixtures.
  if (cores < 8) return { extensions: cores >= 4 && gib >= 12 ? 2 : 1, core: gib >= 20 ? half : Math.min(2, half) };
  // 2026-12-26, 16 cores alone: eight extension workers took 105 s and 4.5 GiB against 147 s and 3.2 GiB for four. Six leave room for the app and core suites beside them.
  const extensions = cores >= 16 && gib >= 16 ? 6 : 4;
  if (gib >= 20) return { extensions, core: half };
  // Measured on a 16-core PC (2026-12-22, anonymous plus tmpfs memory): four extension workers peak at 1.9 GiB, five core workers at 3.4 GiB. The old steps assumed several times that
  // and ran the extension tests one at a time on a PC with 11 GiB available: 377 s against 148 s at width 3.
  // From 10 GiB the finalize runner starts two suites together; below that it starts one, which then has the memory to itself.
  if (gib >= 10) return { extensions: cores >= 12 ? extensions : 2, core: Math.min(half - 1, gib >= 12 ? 5 : 4) };
  if (gib >= 7) return { extensions: 3, core: 3 };
  return { extensions: 1, core: Math.min(2, half) };
}

export function parseSuites(args) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) return [];
  if (args.length === 0) throw new Error(usage);
  const unknown = args.find((arg) => !suites.includes(arg));
  if (unknown !== undefined) throw new Error(`Unknown suite: ${unknown}\n${usage}`);
  return [...new Set(args)];
}

/** CUELO_CI_SHARD=<index>/<count> splits app, harness-extensions or harness-core across CI runners; the union of all shards is the whole suite. */
export function parseShard(value) {
  if (value === undefined || value === "") return undefined;
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value);
  if (!match || Number(match[1]) > Number(match[2])) throw new Error(`Invalid CUELO_CI_SHARD ${JSON.stringify(value)}: expected <index>/<count>, index 1..count`);
  return { index: Number(match[1]), count: Number(match[2]) };
}

export function shardFiles(files, shard) {
  return shard ? files.filter((_, position) => position % shard.count === shard.index - 1) : files;
}

export function coreCacheKey(version, platform = process.platform, arch = process.arch) {
  if (!coreVersion.test(version)) {
    throw new Error(`Expected an exact ${corePackage} version, got ${version}`);
  }
  return `${platform}-${arch}-${version}`;
}

function runChild(program, args, options, signal) {
  signal.throwIfAborted();
  return new Promise((done) => {
    const group = process.platform !== "win32";
    const child = spawn(program, args, { ...options, detached: group });
    let startError;
    const stop = () => {
      if (!child.pid) return;
      try {
        if (group) process.kill(-child.pid, signal.reason.signal);
        else child.kill(signal.reason.signal);
      } catch (error) {
        if (error.code !== "ESRCH") console.error(error.message);
      }
    };
    signal.addEventListener("abort", stop, { once: true });
    child.on("error", (error) => { startError = error.message; });
    child.on("close", (code, bySignal) => {
      signal.removeEventListener("abort", stop);
      done(startError ?? (code === 0 ? undefined : bySignal ?? `exit ${code}`));
    });
  });
}

async function run([program, ...args], cwd, env, signal) {
  console.log(`$ ${[program, ...args].join(" ")}`);
  const failure = await runChild(program, args, { cwd, env, stdio: ["ignore", "inherit", "inherit"] }, signal);
  signal.throwIfAborted();
  if (failure) throw Object.assign(new Error(`${[program, ...args].join(" ")}: ${failure}`), { failure });
}

function coreTarget(directory) {
  return join(directory, "node_modules", corePackage);
}

// 코어는 이 기계용 네이티브 패키지만 받는다. x64로 고정하면 arm64(Oracle)에서는 받은 코어를 매번 없다고 읽었다(11-21 야간).
const nativePackage = `pi-natives-${process.platform}-${process.arch}`;

// The SDK is fork-supplied (package.json cueloBuild.coreFork): the harness core is installed from the app's own fork
// tarball dependency and overrides, under a pin naming the fork commit, so an npm core of the same version is never
// taken for it.
const forkPin = /^(.+)-fork\.([0-9a-f]{12})$/;

export function harnessCorePin({ cueloBuild: { coreVersion: version, coreFork } }) {
  if (!coreFork?.commit) throw new Error("package.json cueloBuild.coreFork.commit is missing: the stock npm core is not supported");
  return `${version}-fork.${coreFork.commit.slice(0, 12)}`;
}

export function coreInstallManifest(manifest) {
  return { dependencies: { [corePackage]: manifest.dependencies[corePackage] }, overrides: manifest.overrides };
}

export function reusableCore(directory, pin) {
  const target = coreTarget(directory);
  const manifest = join(target, "package.json");
  if (!statSync(manifest, { throwIfNoEntry: false })?.isFile()) return false;
  const fork = forkPin.exec(pin);
  if (!fork) throw new Error(`Expected a fork core pin, got ${pin}`);
  try {
    const installed = JSON.parse(readFileSync(manifest, "utf8"));
    const commit = installed?.cueloFork?.commit;
    return installed?.version === fork[1] && typeof commit === "string" && commit.startsWith(fork[2]) &&
      statSync(join(target, "src/registry/agent-registry.ts"), { throwIfNoEntry: false })?.isFile() === true &&
      statSync(join(target, "..", nativePackage), { throwIfNoEntry: false })?.isDirectory() === true;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

/** The declared file digests, as bin/prepare-runtime.js checks them: a cached core may have been edited since it was installed. */
export function verifyForkCore(directory, coreFork) {
  // Loaded here: tests run this script alone in scratch repositories.
  const { verifyTrees } = createRequire(import.meta.url)("./core-fork-tree.js");
  const problems = verifyTrees(dirname(coreTarget(directory)), coreFork.trees ?? {}, [basename(corePackage)]);
  if (problems.length) {
    throw new Error(`Harness core is not the declared fork build ${coreFork.commit}:\n  ${problems.join("\n  ")}\nIf it came from the pristine core cache, delete that cache entry and run this again.`);
  }
}

export function makeCoreRunDir(parent) {
  mkdirSync(parent, { recursive: true });
  for (const entry of readdirSync(parent, { withFileTypes: true })) {
    const owner = /^run-([1-9]\d*)-[A-Za-z0-9]{6}$/.exec(entry.name);
    if (!owner || !entry.isDirectory()) continue;
    try {
      process.kill(Number(owner[1]), 0);
    } catch (error) {
      if (error.code === "ESRCH") rmSync(join(parent, entry.name), { recursive: true, force: true });
      else if (error.code !== "EPERM" && error.code !== "ERR_OUT_OF_RANGE") throw error;
    }
  }
  return mkdtempSync(join(parent, `run-${process.pid}-`));
}

/** Same layout as an installed CUELO package: the core finds the harness at <package>/Tools/OMP_Global_Config. */
export function linkHarness(checkout, target = harness) {
  mkdirSync(join(checkout, "Tools"), { recursive: true });
  symlinkSync(target, join(checkout, "Tools", "OMP_Global_Config"), "junction");
}

async function installCore(directory, pin, env, signal) {
  mkdirSync(directory, { recursive: true });
  const manifest = coreInstallManifest(JSON.parse(readFileSync(join(root, "package.json"), "utf8")));
  writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "ci-core", private: true, ...manifest }), { flag: "wx" });
  console.log(`Installing core ${pin}: ${directory}`);
  // The shared Bun cache may contain SDK files that older tools patched in place.
  const downloadEnv = { ...env, BUN_INSTALL_CACHE_DIR: join(directory, "..", "bun-download") };
  await run(["bun", "install", "--backend=copyfile"], directory, downloadEnv, signal);
  if (!reusableCore(directory, pin)) throw new Error(`Core ${pin} or ${nativePackage} is missing: ${directory}`);
}

/** Cache entries to delete: all but the active pin and the most recently installed other one. */
export function obsoleteCorePins(entries, activePin) {
  const prefix = `${process.platform}-${process.arch}-`;
  return entries.filter(({ name }) => name !== activePin && name.startsWith(prefix) && coreVersion.test(name.slice(prefix.length)))
    .sort((a, b) => b.installedAt - a.installedAt || a.name.localeCompare(b.name))
    .slice(1)
    .map(({ name }) => name);
}

async function copyPristineCore(cache, scratch, checkout, version, env, signal) {
  const parent = join(cache, "pristine");
  mkdirSync(parent, { recursive: true });
  const lock = openSync(join(parent, ".lock"), "a");
  try {
    // flock locks the inherited open file description; Node still owns it after flock exits.
    // Keep it through copy and eviction, then tests use only their private copies.
    const lockFailure = await runChild("flock", ["-x", "3"], { env, stdio: ["ignore", "inherit", "inherit", lock] }, signal);
    signal.throwIfAborted();
    if (lockFailure) throw new Error(`Cannot lock pristine core cache: ${lockFailure}`);
    const installedPin = coreCacheKey(version);
    const pristine = join(parent, installedPin);
    if (reusableCore(pristine, version)) {
      console.log(`Reusing pristine core ${version}: ${pristine}`);
    } else {
      const staging = join(scratch, "install");
      await installCore(staging, version, env, signal);
      if (statSync(pristine, { throwIfNoEntry: false })) renameSync(pristine, join(scratch, `invalid-${installedPin}`));
      renameSync(staging, pristine);
      const entries = readdirSync(parent, { withFileTypes: true }).filter((entry) => entry.isDirectory());
      for (const name of obsoleteCorePins(entries.map(({ name }) => ({
        name, installedAt: statSync(join(parent, name)).mtimeMs,
      })), installedPin)) {
        rmSync(join(parent, name), { recursive: true, force: true });
      }
    }
    const start = performance.now();
    cpSync(pristine, checkout, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
    console.log(`Copied pristine core (${((performance.now() - start) / 1000).toFixed(1)}s)`);
  } finally {
    closeSync(lock);
  }
}

async function prepareHarness(env, signal, coreDir) {
  await run(["bash", "-ec", "command -v bash; command -v pwsh"], harness, env, signal);
  const appManifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const version = harnessCorePin(appManifest);
  const { coreFork } = appManifest.cueloBuild;
  const explicitDir = coreDir && resolve(root, coreDir);
  const cache = join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "cuelo-ci-local");
  const scratch = makeCoreRunDir(explicitDir || join(cache, "runs"));
  let prepared = false;
  try {
    const checkout = join(scratch, "core");
    if (explicitDir) await installCore(checkout, version, env, signal);
    else await copyPristineCore(cache, scratch, checkout, version, env, signal);
    linkHarness(checkout);
    verifyForkCore(checkout, coreFork);
    console.log(`Verified scratch fork core ${version}`);
    const testEnv = { ...env, OMP_CORE_PATCH_TARGET: coreTarget(checkout) };
    prepared = true;
    return { env: testEnv, scratch };
  } finally {
    if (!prepared) rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * The bun flags of one shard. A shard also isolates each file: bun shares one module registry across
 * the files of a run, and a shard's different file set and order changed which file first loads the core and broke its
 * circular imports (2026-12-05: "Export named 'AuthStorage' not found" in shards 1-3, never unsharded).
 */
const bunShardFlags = (shard) => shard && shard.count > 1 ? ["--isolate", `--shard=${shard.index}/${shard.count}`] : [];

/**
 * The bun test argv every extension shard runs.
 * Local width 4: on a 12-core PC the whole suite took 89 s at --parallel=4 and 135 s at --parallel=2 (2026-12-06,
 * after splitting the long git-finalizer files so none exceeds about 18 s).
 */
export function extensionTestCommand(shard, githubActions = process.env.GITHUB_ACTIONS === "true", width) {
  // Each Actions shard has its own runner, unlike local suites sharing one machine.
  if (width === undefined) {
    const cores = availableParallelism();
    if (githubActions && cores < 8) width = shard?.count > 1 && cores >= 2 ? 2 : 1;
    else width = harnessWidth(cores, cores < 8 ? localHost().gib : sharedGiB).extensions;
  }
  // Three candidate shards used to put four long Git fixtures on the same runner.
  // Bun weights: median per-file test sums from three runs (2026-12-29), rounded to seconds, keeping 2s and up.
  const timings = githubActions && shard?.count === 3 ? ["--timings=agent/extensions/tests/fixtures/extension-timings.json"] : [];
  return ["bun", "test", ...(githubActions ? [] : ["--timeout=60000"]), ...(width > 1 ? [`--parallel=${width}`] : []),
    ...bunShardFlags(shard), ...timings, "./agent/extensions/tests", "./agent/extensions/command-guard",
    "./agent/tools/git-finalizer", "./agent/tools/windows-control", "./agent/tools/artifact-search",
    "./agent/tools/vm-build", "./agent/tools/ego-browser", "./agent/tools/deploy-verify",
    "./agent/tools/windows-build", "./agent/cuelo-plugins/scratch-dependency-hint", "./skill-cost", "./effort-judge"];
}

/** The same argv for the changed tests alone, each file isolated as in a shard. Undefined when no test the mirror receives changed. */
export function changedTestCommand(changed, hidden, command = extensionTestCommand()) {
  const dirs = command.filter((arg) => arg.startsWith("./"));
  // The names bun test finds in a directory.
  const tests = changed.filter((path) => /[._](?:test|spec)\.[cm]?[jt]sx?$/.test(path) && !hidden.has(path))
    .map((path) => path.replace("Tools/OMP_Global_Config/", "./")).filter((path) => dirs.some((dir) => path.startsWith(`${dir}/`)));
  return tests.length ? [...command.filter((arg) => !arg.startsWith("./")), "--isolate", ...tests] : undefined;
}

/** Only the first shard (or an unsharded run) runs a harness suite's fixed steps, so each runs exactly once per suite. */
export const runsFixedSteps = (shard) => !shard || shard.index === 1;

export function setupTestCommands(privateCheckout) {
  return privateCheckout ? [
    [process.execPath, "--test", "files/set-release-version.test.js"],
    ["bun", "test", "--timeout=30000", "./cloud/parity/parity.test.mjs", "./cloud/root-action/root-action.test.mjs"],
  ] : [];
}

/**
 * The gate that runs the changed extension tests as the public CI has them: in a copy of this checkout with one commit and without the
 * private files. The suite itself has those files: 4 of the 32 public CI failures from 2026-11-18 to 2026-12-28 came from a test
 * or script that opened one, each seen only after the push. Of the 114 harness commits since 2026-12-20 the changed tests take 1 s at the median
 * and 10 s at the 90th percentile at four workers. `scratch` belongs to this run, which removes it.
 */
function mirrorGate(env, scratch) {
  // GitHub runs the suite in the mirror itself.
  if (env.GITHUB_ACTIONS === "true" || !existsSync(join(root, ".publicignore"))) return [];
  const clean = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("GIT_")));
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: { ...clean, GIT_OPTIONAL_LOCKS: "0" }, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const files = (...args) => git(root, ...args).split("\0").filter((path) => path && existsSync(join(root, path)));
  const base = git(root, "merge-base", "HEAD", "origin/main").trim();
  const added = files("ls-files", "-z", "--others", "--exclude-standard");
  const hidden = new Set(files("ls-files", "-z", "--cached", "--others", "--ignored", "--exclude-from=.publicignore"));
  const command = changedTestCommand([...new Set([...files("diff", "--name-only", "-z", "--no-renames", base), ...added])], hidden);
  if (!command) return [];
  return [["changed tests without private files", async (signal) => {
    console.log("The changed tests also run without the private files, as on the public CI. "
      + "A test that needs one skips itself there: test.skipIf(!existsSync(<repository>/.publicignore)).");
    const mirror = join(scratch, "mirror");
    for (const path of new Set([...files("ls-files", "-z"), ...added])) if (!hidden.has(path)) cpSync(join(root, path), join(mirror, path), { verbatimSymlinks: true });
    git(mirror, "init", "-q", "--template=", "--initial-branch=main");
    git(mirror, "add", "-A");
    git(mirror, "-c", "user.name=ci", "-c", "user.email=ci@localhost", "commit", "-q", "-m", "mirror");
    // Real files, not a link to the folder: the installed core finds the harness beside itself, and it must find this copy.
    await run(["bash", "-ec", 'cp -al "$1" "$2" 2>/dev/null || { rm -rf "$2"; cp -a --reflink=auto "$1" "$2"; }', "cp", join(root, "node_modules"), join(mirror, "node_modules")], root, env, signal);
    await withPrivateCache(env, (testEnv) => run(command, join(mirror, "Tools/OMP_Global_Config"), testEnv, signal));
  }]];
}

async function runExtensions(env, signal, shard, scratch) {
  const tests = () => withPrivateCache(env, (testEnv) => run(extensionTestCommand(shard), harness, testEnv, signal));
  if (!runsFixedSteps(shard)) {
    await tests();
    return;
  }
  await runGates(["typecheck:tools", "lint:tools", ...mirrorGate(env, scratch)], env, signal);
  await run([process.execPath, "patches/check-extension-duplicates.mjs"], harness, env, signal);
  // CI step "Policy and generated agents": a policy or agent-source slip must fail before push, not after.
  // agent/config.yml is publicignored, so the public mirror has neither the policy inputs nor those two scripts' data.
  if (existsSync(join(harness, "agent/config.yml"))) {
    await run([process.execPath, "patches/validate-harness-policy.mjs"], harness, env, signal);
    await run([process.execPath, "patches/build-agents.mjs", "--check"], harness, env, signal);
  } else {
    console.log("skipped: private inputs absent (public mirror): policy and generated agents checks");
  }
  // Setup and cloud helpers are private; missing tests in a private checkout must fail.
  const setupDir = join(root, "Tools/CUELO_Setup");
  for (const command of setupTestCommands(existsSync(join(root, ".publicignore")))) {
    await run(command, setupDir, env, signal);
  }
  await tests();
  await run([process.execPath, "--test", "agent/skills/kill-ai-slop/scripts/scan.test.mjs"], harness, env, signal);
}

async function coreTest(file, log, env, signal) {
  const fd = openSync(log, "w");
  try {
    return await runChild("bun", ["run", file], { cwd: harness, env, stdio: ["ignore", fd, fd] }, signal);
  } finally {
    closeSync(fd);
  }
}

// Core tests write many short-lived fixture files. On a local disk that saturates the NVMe and slows every concurrent
// check, so local runs give each test a private directory in the RAM-backed /dev/shm. The runner removes that directory
// however the test ends, because a killed or timed-out test skips its own cleanup and RAM leaks until reboot. The sandbox
// tests keep /tmp: the sandbox binds only /tmp, so a command file elsewhere is refused. GitHub runners keep their temp.
const sandboxTempTests = new Set(["core-patch-test.ts", "core-scope-worker-test.ts"]);
const ramScratch = (() => {
  if (process.env.GITHUB_ACTIONS === "true" || process.platform !== "linux") return undefined;
  try {
    const { bavail, bsize } = statfsSync("/dev/shm");
    return bavail * bsize >= 4 * 1024 ** 3 ? "/dev/shm" : undefined;
  } catch {
    return undefined;
  }
})();

/** Runs `body` with the env a core test gets; a private scratch directory, if one is used, is removed afterwards. */
export async function withTestScratch(env, name, body, scratch = ramScratch) {
  if (!scratch || sandboxTempTests.has(name)) return body(env);
  const dir = mkdtempSync(join(scratch, "cuelo-core-test-"));
  try {
    return await body({ ...env, TMPDIR: dir });
  } finally {
    // Package discovery can outlive `bun run` and recreate TMPDIR while writing its compile cache.
    await stopProcessesUsing(dir, "TMPDIR");
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Local extension tests run with a private XDG_CACHE_HOME, removed afterwards. Their parallel PowerShell processes rewrite
 * ~/.cache/powershell/StartupProfileData-NonInteractive, and a torn copy made every later pwsh crash, git_finalize included
 * ("The given assembly name was invalid", 12-07 office laptop). GitHub runners keep their environment.
 */
export async function withPrivateCache(env, body, parent = tmpdir()) {
  if (env.GITHUB_ACTIONS === "true") return body(env);
  const dir = mkdtempSync(join(parent, "cuelo-extension-cache-"));
  try {
    return await body({ ...env, XDG_CACHE_HOME: dir });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The longest files first, measured on a 12-core host (2026-12-25). Rank only the selected shard and leave
// the original array in report order.
const longCoreTests = ["core-patch-test.ts", "core-relay-regression-test.ts", "core-async-success-summary-test.ts"];
function coreRank(name, parallel) {
  const rank = parallel >= 3 ? longCoreTests.indexOf(name) : -1;
  return rank === -1 ? longCoreTests.length : rank;
}

export async function runCoreQueue(queue, parallel, signal, first, execute) {
  const priority = first && queue.find(test => test.name === first);
  if (priority) {
    signal.throwIfAborted();
    await execute(priority);
    signal.throwIfAborted();
    if (priority.failure) {
      process.stdout.write(readFileSync(priority.log, "utf8"));
      throw new Error(`Failed: ${priority.name} (${priority.failure})`);
    }
  }
  const ordered = queue.toSorted((a, b) => coreRank(a.name, parallel) - coreRank(b.name, parallel));
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(parallel, queue.length) }, async () => {
    while (!signal.aborted && next < queue.length) {
      const test = ordered[next++];
      if (test !== priority) await execute(test);
    }
  }));
  signal.throwIfAborted();
}

async function runCore(env, signal, shard) {
  const all = globSync("patches/core-*-test.ts", { cwd: harness }).sort();
  const files = shardFiles(all, shard);
  if (shard) console.log(`Core shard ${shard.index}/${shard.count}: ${files.length} of ${all.length} test files`);
  // A local run shares the PC with the user's sessions; at full width timing-sensitive core tests starve
  // (2026-11-29: a 1.1 s test took 6.9 s). GitHub runners keep every core.
  const cores = Number(execFileSync("nproc", { encoding: "utf8", env }));
  const parallel = process.env.GITHUB_ACTIONS === "true" ? cores : harnessWidth(cores, Math.min(sharedGiB, availableGiB())).core;
  const logs = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), "cuelo-core-tests-"));
  const runs = files.map((file) => ({ file, name: basename(file), log: join(logs, `${basename(file)}.log`) }));
  try {
    console.log(`Running ${runs.length} core test files (bun run, up to ${parallel} at once)`);
    const first = !shard && env.GITHUB_ACTIONS !== "true" && process.env.OMP_FINALIZE_RUN_ID
      ? process.env.CUELO_CI_CORE_FIRST : undefined;
    await runCoreQueue(runs, parallel, signal, first, async test => {
      const started = performance.now();
      const testEnv = { ...env, OMP_DAEMON_DIR: join(env.OMP_DAEMON_DIR, test.name) };
      test.failure = await withTestScratch(testEnv, test.name, (scratchEnv) => coreTest(test.file, test.log, scratchEnv, signal));
      test.seconds = ((performance.now() - started) / 1000).toFixed(1);
    });
    const failed = [];
    let ptyPassed = false;
    for (const test of runs) {
      if (env.GITHUB_ACTIONS === "true") console.log(`::group::${test.name}`);
      else console.log(`--- ${test.name} (${test.seconds}s) ---`);
      const log = readFileSync(test.log, "utf8");
      process.stdout.write(log.endsWith("\n") ? log : `${log}\n`);
      if (env.GITHUB_ACTIONS === "true") console.log("::endgroup::");
      if (test.failure) failed.push(`${test.name} (${test.failure})`);
      if (test.name === "core-patch-test.ts") ptyPassed = log.includes("PASS  사용자 셸 PTY");
    }
    // The PTY check is required from the whole suite: a missing core-patch-test.ts fails every shard, and the shard that
    // owns it must show the PASS line.
    if (!all.includes("patches/core-patch-test.ts")) failed.push("core-patch-test.ts (missing; the user-shell PTY check did not run)");
    else if (runs.some((test) => test.name === "core-patch-test.ts") && !ptyPassed) failed.push("core-patch-test.ts (user-shell PTY check did not run)");
    if (failed.length) throw new Error(`Failed: ${failed.join(", ")}`);
  } finally {
    rmSync(logs, { recursive: true, force: true });
  }
}

const localHost = () => ({
  cwd: root,
  cores: availableParallelism(),
  get gib() { return Math.min(sharedGiB, process.availableMemory() / 1024 ** 3); },
});

/** A gate is a package script or [name, body]. App test workers have a separate budget. */
export async function runGates(gates, env, signal, { cwd, cores, gib } = localHost()) {
  // With four to seven cores the finalizer runs only this suite. Overlap the
  // independent type and lint checks, not a third gate that builds a mirror.
  const parallel = env.GITHUB_ACTIONS !== "true" && gib >= 12 && cores >= (gates.length === 2 ? 4 : 8);
  const check = ([name, body], stopSignal) => phase("gate", name, () => body(stopSignal));
  const checks = gates.map((gate) => typeof gate === "string" ? [gate, (stopSignal) => run(["bun", "run", gate], cwd, env, stopSignal)] : gate);
  if (parallel) {
    // A rejection stops the other gate. After any other failure both drain before the next suite or cleanup.
    const rejected = new AbortController();
    const either = AbortSignal.any([signal, rejected.signal]);
    const results = await Promise.allSettled(checks.map(gate => check(gate, either).catch((error) => {
      if (error.finding) rejected.abort(Object.assign(new Error(`stopped: ${gate[0]} rejected the files`), { signal: "SIGTERM" }));
      throw error;
    })));
    signal.throwIfAborted();
    const errors = results.filter(result => result.status === "rejected").map(result => result.reason).filter(error => error !== rejected.signal.reason);
    // Beside a crash or a kill the suite keeps its ordinary failure.
    if (errors.length) throw Object.assign(new AggregateError(errors, errors.map(error => error.message).join("; ")), { finding: errors.every(error => error.finding) });
  } else {
    for (const gate of checks) await check(gate, signal);
  }
}

export async function runApp(env, signal, host = localHost(), shard = undefined) {
  const { cwd, cores, gib } = host;
  const githubActions = env.GITHUB_ACTIONS === "true";
  // Only ci.yml's four-job matrix has a separate build runner that owns lint.
  // Local shards and publication candidates have no such companion.
  const checks = githubActions && env.GITHUB_JOB === "verify-linux" && shard?.count === 3
    ? ["typecheck"] : ["typecheck", "lint"];
  const gates = checks.filter((_, at) => !shard || (at + 1) % shard.count === shard.index - 1);
  await runGates(gates, env, signal, { cwd, cores, gib });
  const localTimeout = githubActions ? [] : ["--timeout=60000"];
  // Use the lower of the free memory on entry and what remains after the gates.
  const memory = githubActions ? Infinity : Math.min(gib, host.gib);
  const flags = appTestFlags(cores, memory);
  const splitWaits = githubActions ? cores >= 2 && gib >= 4 : cores >= 4 && memory >= 12;
  await phase("test", "app tests", async () => {
    const command = ["bun", "run", "test", ...flags, ...bunShardFlags(shard), ...localTimeout];
    if (shard || flags.length || !splitWaits) {
      return run(command, cwd, env, signal);
    }
    // Keep SDK imports in one process. On smaller local hosts, as on the candidate
    // runner, overlap only the SQLite, loopback and two independent Git fixtures.
    const waitDirs = ["lib/session-index", "lib/security-audit"];
    const gitTests = ["lib/session-worktree/index.test.ts", "lib/session-worktree/maintenance.test.ts"];
    const ignored = [...waitDirs.map(dir => `${dir}/**`), ...gitTests];
    const results = await Promise.allSettled([
      run([...command, ...ignored.map(pattern => `--path-ignore-patterns=${pattern}`)], cwd, env, signal),
      run(["bun", "test", "--isolate", ...localTimeout, ...[...waitDirs, ...gitTests].map(path => `./${path}`)], cwd, env, signal),
    ]);
    signal.throwIfAborted();
    const errors = results.filter(result => result.status === "rejected").map(result => result.reason);
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, errors.map(error => error.message).join("; "));
  });
}

// Copying keeps later writes to node_modules out of the Bun cache, so this install may use the
// cache git_finalize keeps between candidates.
async function installDependencies(env, signal, installCache) {
  const installEnv = installCache ? { ...env, BUN_INSTALL_CACHE_DIR: installCache } : env;
  await run(["bun", "install", "--frozen-lockfile", "--backend=copyfile"], root, installEnv, signal);
}

let sourcePrepared = false;

/**
 * Installs dependencies and runs prepare:source once. git_finalize runs its checks concurrently in one checkout and names the
 * run in OMP_FINALIZE_RUN_ID; a second install or SDK patch while another suite reads node_modules would race it. The first
 * suite of the run takes a lock file scoped to the run, prepares and stamps node_modules; the others wait and reuse it. The
 * holder removes the lock even when it fails, so nobody waits on a lost holder: the next suite takes the lock and prepares
 * again, as the solo rerun of a failed check does. Without a run id (a direct run or CI) nothing runs beside this process and
 * it prepares as before.
 */
async function prepareSource(env, signal, installCache, runId) {
  if (sourcePrepared) return;
  const prepare = async () => {
    await installDependencies(env, signal, installCache);
    await run(["bun", "run", "prepare:source"], root, env, signal);
  };
  if (!runId) await prepare();
  else {
    const stamp = join(root, "node_modules", ".cuelo-ci-local-prepared");
    const lock = join(tmpdir(), `cuelo-ci-local-${createHash("sha256").update(`${root}\0${runId}`).digest("hex").slice(0, 16)}.lock`);
    const stamped = () => existsSync(stamp) && readFileSync(stamp, "utf8") === runId;
    for (;;) {
      signal.throwIfAborted();
      if (stamped()) {
        console.log("Reusing the dependencies this finalize run already installed and prepared");
        break;
      }
      try {
        closeSync(openSync(lock, "wx"));
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        await new Promise((done) => setTimeout(done, 100));
        continue;
      }
      try {
        if (!stamped()) {
          await prepare();
          mkdirSync(dirname(stamp), { recursive: true });
          writeFileSync(stamp, runId);
        }
      } finally {
        rmSync(lock, { force: true });
      }
      break;
    }
  }
  sourcePrepared = true;
}

/** `tar -t --quoting-style=escape` output as raw (latin1) names: C escapes and octal bytes decoded, one name per line. */
export function archiveNames(listing) {
  const letters = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, "\\": 92, '"': 34 };
  return listing.split("\n").filter(Boolean).map((line) =>
    line.replace(/\\(?:([0-7]{3})|([abfnrtv\\"]))/g, (_, octal, letter) => String.fromCharCode(octal === undefined ? letters[letter] : Number.parseInt(octal, 8))));
}

/** Published names (raw latin1) that git archive omits because they, or a directory above them, carry export-ignore in the tree. */
function exportIgnored(names, tree, git) {
  if (!names.length) return new Set();
  const asked = new Set();
  for (const name of names) {
    const parts = name.split("/");
    for (let i = 1; i <= parts.length; i += 1) asked.add(parts.slice(0, i).join("/"));
  }
  const output = git("check-attr", "-z", "--stdin", `--source=${tree}`, "export-ignore", { input: Buffer.from([...asked].join("\0") + "\0", "latin1") });
  const fields = output.toString("latin1").split("\0");
  const set = new Set();
  for (let i = 0; i + 2 < fields.length; i += 3) if (fields[i + 2] === "set") set.add(fields[i]);
  const ignored = new Set();
  for (const name of names) {
    const parts = name.split("/");
    if (parts.some((_, i) => set.has(parts.slice(0, i + 1).join("/")))) ignored.add(name);
  }
  return ignored;
}

// Run the mirror's denylist and personal-string checks against staged public files.
// Never echo patterns, matched lines or git diagnostics containing private values.
function checkPublicPatterns(exported, env, patterns) {
  const rules = patterns.split(/\r?\n/).filter(line => !/^\s*(#|$)/.test(line));
  if (!rules.length) throw new Error("public-scan tool error: empty .publicdeny");
  const result = spawnSync("git", ["-c", "core.excludesFile=/dev/null", "grep", "--untracked", "--exclude-standard", "-IilzE", "-f", "-"], {
    cwd: exported, env, input: rules.join("\n") + "\n", encoding: "utf8",
  });
  if (result.error || (result.status !== 0 && result.status !== 1)) {
    throw new Error("public-scan tool error: git grep failed for .publicdeny");
  }
  if (result.status === 0) {
    const paths = result.stdout.split("\0").filter(Boolean).map(name => JSON.stringify(name));
    throw new Error(`public content scan: .publicdeny matched ${paths.join(", ")}`);
  }
}

// The mirror has no .publicignore in its index and already is the published tree.
async function runPublicScan(env, signal) {
  try {
    await scanPublished(env, signal);
  } catch (error) {
    if (signal.aborted || /^(?:public content scan|public-scan tool error|\.publicignore is missing)/.test(error.message)) throw error;
    throw new Error(`public-scan tool error: ${error.message.split("\n")[0]}`);
  }
}

async function scanPublished(env, signal) {
  // Names stay bytes: git archive keeps non-UTF-8 file names as they are.
  const gitEnv = { ...env, GIT_OPTIONAL_LOCKS: "0" };
  const git = (...args) => {
    const options = typeof args.at(-1) === "object" && !Array.isArray(args.at(-1)) ? args.pop() : {};
    return execFileSync("git", args, { cwd: root, env: gitEnv, maxBuffer: 256 * 1024 * 1024, ...options });
  };
  const split = (buffer) => buffer.toString("latin1").split("\0").filter(Boolean);
  if (!split(git("ls-files", "-z", "--", ".publicignore")).length) {
    // A mirror has neither file anywhere; a private checkout that lost .publicignore still has one of them in the index or in HEAD.
    const indexed = split(git("ls-files", "-z", "--", ".github/workflows/publish-public.yml")).length > 0;
    let committed = false;
    try { committed = split(git("ls-tree", "-z", "--name-only", "HEAD", "--", ".publicignore", ".github/workflows/publish-public.yml")).length > 0; } catch { /* no HEAD yet */ }
    if (indexed || committed) throw new Error(".publicignore is missing from the index: the mirror file selection is unknown");
    console.log("skipped: .publicignore absent (public mirror)");
    return;
  }
  const scratch = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), "cuelo-public-scan-"));
  try {
    // Even write-tree can change the index cache. A copy preserves sparse
    // entries, uninitialized submodules and intent-to-add without writing it.
    const gitPath = name => git("rev-parse", "--path-format=absolute", "--git-path", name).toString("utf8").trimEnd();
    const index = join(scratch, "index");
    copyFileSync(gitPath("index"), index);
    gitEnv.GIT_INDEX_FILE = index;
    if (process.env.OMP_FINALIZE_RUN_ID) {
      // The finalizer checks the candidate checkout before staging. Keep its
      // new objects in scratch, using the checkout's existing blobs read-only.
      gitEnv.GIT_ALTERNATE_OBJECT_DIRECTORIES = [JSON.stringify(gitPath("objects")), env.GIT_ALTERNATE_OBJECT_DIRECTORIES].filter(Boolean).join(delimiter);
      gitEnv.GIT_OBJECT_DIRECTORY = join(scratch, "objects");
      mkdirSync(gitEnv.GIT_OBJECT_DIRECTORY);
      const assumed = split(git("ls-files", "-vz")).filter(s => /^[a-z] /.test(s)).map(s => s.slice(2));
      if (assumed.length) {
        git("update-index", "--no-assume-unchanged", "-z", "--stdin", { input: Buffer.from(assumed.join("\0") + "\0", "latin1") });
      }
      git("-c", "core.excludesFile=/dev/null", "add", "-A", "--", ".");
      // Include untracked files hidden only by .git/info/exclude, not by the tree.
      const extra = git("ls-files", "-z", "--others", "--exclude-per-directory=.gitignore");
      if (extra.length) git("update-index", "--add", "-z", "--stdin", { input: extra });
    }
    const indexTree = git("write-tree").toString("utf8").trim();
    const ignoreFile = join(scratch, "publicignore");
    writeFileSync(ignoreFile, git("show", `${indexTree}:.publicignore`));
    const hidden = new Set(split(git("ls-files", "-z", "-ci", `--exclude-from=${ignoreFile}`)));
    // Gitlinks are submodule pointers, which the mirror receives as an empty directory at most.
    const published = split(git("ls-tree", "-r", "-z", indexTree)).filter((entry) => !entry.startsWith("160000 "))
      .map((entry) => entry.slice(entry.indexOf("\t") + 1)).filter((path) => !hidden.has(path));
    // Scan exactly what git archive ships: export-ignore attributes drop paths from the archive, as in the publish workflow.
    const archive = join(scratch, "index.tar");
    const exported = join(scratch, "tree");
    mkdirSync(exported);
    const tool = async (program, args, options = {}) => {
      const failure = await runChild(program, args, { cwd: root, env, stdio: ["ignore", "inherit", "inherit"], ...options }, signal);
      signal.throwIfAborted();
      if (failure) throw new Error(`public-scan tool error: ${program} ${args[0]}: ${failure}`);
    };
    const out = openSync(archive, "w");
    try {
      await tool("git", ["archive", "--format=tar", indexTree], { env: gitEnv, stdio: ["ignore", out, "inherit"] });
    } finally { closeSync(out); }
    const inArchive = new Set(archiveNames(execFileSync("tar", ["-tf", archive, "--quoting-style=escape"], { env, maxBuffer: 256 * 1024 * 1024 }).toString("latin1")));
    const missing = published.filter((path) => !inArchive.has(path));
    // Only export-ignore may drop a published file from the archive; anything else would be skipped silently.
    const ignored = exportIgnored(missing, indexTree, git);
    const lost = missing.filter((path) => !ignored.has(path));
    if (lost.length) throw new Error(`public-scan tool error: ${lost.length} published file(s) are absent from the archive without export-ignore, e.g. ${JSON.stringify(Buffer.from(lost[0], "latin1").toString("utf8"))}`);
    const extracted = published.filter((path) => inArchive.has(path));
    const list = join(scratch, "names");
    writeFileSync(list, Buffer.from(extracted.join("\0") + "\0", "latin1"));
    await tool("tar", ["-xf", archive, "-C", exported, "--null", "--verbatim-files-from", "-T", list]);
    // The mirror runs `git add -A` on the extracted tree, so the published .gitignore files drop their matches too. Only the
    // tree's own ignore files count: no user/global ignore file, core.excludesFile, info/exclude or template is read.
    const clean = Object.fromEntries(Object.entries(env).filter(([name]) => !/^(?:GIT_|XDG_CONFIG_HOME$)/i.test(name)));
    Object.assign(clean, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
    execFileSync("git", ["init", "-q", "--template="], { cwd: exported, env: clean });
    checkPublicPatterns(exported, clean, git("show", `${indexTree}:.publicdeny`).toString("utf8"));
    const kept = new Set(split(execFileSync("git", ["ls-files", "-z", "--others", "--exclude-per-directory=.gitignore"], { cwd: exported, env: clean, maxBuffer: 256 * 1024 * 1024 })));
    const scanned = extracted.filter((path) => kept.has(path));
    // NUL-separated end to end: names with newlines, spaces, dashes or non-ASCII bytes stay intact.
    const names = Buffer.from(scanned.join("\0") + "\0", "latin1");
    console.log(`$ python3 .github/scripts/public-content-scan.py <index tree> (${scanned.length} of ${published.length} published files; ${missing.length} export-ignored, ${extracted.length - scanned.length} gitignored)`);
    // The scanner exits 1 both for findings and for a crash (a Python traceback); findings are told apart by their report header.
    const result = await new Promise((done) => {
      const child = spawn("python3", [join(root, ".github/scripts/public-content-scan.py"), exported], { cwd: exported, env, stdio: ["pipe", "pipe", "pipe"] });
      const chunks = { out: [], err: [] };
      child.stdout.on("data", (chunk) => chunks.out.push(chunk));
      child.stderr.on("data", (chunk) => chunks.err.push(chunk));
      child.on("error", (error) => done({ status: error.message, out: "", err: "" }));
      child.on("close", (code) => done({ status: code, out: Buffer.concat(chunks.out).toString("utf8"), err: Buffer.concat(chunks.err).toString("utf8") }));
      child.stdin.on("error", () => {});
      child.stdin.end(names);
    });
    signal.throwIfAborted();
    process.stdout.write(result.out);
    process.stderr.write(result.err);
    if (result.status === 0) return;
    if (result.status === 1 && result.out.includes("Refusing to publish: personal-looking strings")) throw new Error("public content scan: personal-looking strings found (listed above)");
    throw new Error(`public-scan tool error: python3 scan exited ${result.status}: ${result.err.trim().split("\n").at(-1) ?? ""}`);
  } catch (error) {
    // Everything that is not a content finding is a tool failure, never a finding.
    if (error.message.startsWith("public content scan:") || error.message.startsWith("public-scan tool error:") || signal.aborted) throw error;
    throw new Error(`public-scan tool error: ${error.message.split("\n")[0]}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** An empty list must never reach `node --test`, which would then discover unrelated tests. */
export function evalsPlan(files, privateCheckout) {
  if (files.length) return { action: "run", files };
  return privateCheckout
    ? { action: "fail", message: "no evals/*.test.mjs found in a private checkout" }
    : { action: "skip", message: "skipped: no evals/*.test.mjs (public mirror)" };
}

// ci.yml private-file job steps that have no other local counterpart (all under a minute).
async function runPrivateFiles(env, signal, installCache, runId) {
  await run([process.execPath, ".github/scripts/pre-push-scan.mjs"], root, env, signal);
  const plan = evalsPlan(globSync("evals/*.test.mjs", { cwd: harness }).sort(), existsSync(join(root, ".publicignore")));
  if (plan.action === "fail") throw new Error(plan.message);
  if (plan.action === "skip") console.log(plan.message);
  else await run([process.execPath, "--test", ...plan.files], harness, env, signal);
  await run([process.execPath, "--test", ".github/scripts/ci-eval-scope.test.mjs", ".github/scripts/ci-scope.test.mjs", ".github/scripts/pre-push-scan.test.mjs", ".github/scripts/public-scan-suite.test.mjs"], root, env, signal);
  if (existsSync(join(root, ".publicignore"))) {
    // finalize-selection.test.ts imports the finalize runner, which needs installed dependencies (a publication candidate has none).
    await prepareSource(env, signal, installCache, runId);
    await run(["bun", "test", "./.github/scripts/ci-paths.test.mjs", "./.github/scripts/paths-filter.test.ts", "./.github/scripts/finalize-selection.test.ts"], root, env, signal);
    await run(["bun", "test", "--timeout=30000", "./memory-sync", ...globSync("evals/*.test.ts", { cwd: harness }).sort().map((file) => `./${file}`)], harness, env, signal);
  } else console.log("skipped: .publicignore absent (public mirror): push path filter tests");
}

/** End helpers using this run's daemon tree or a single test's private scratch, never the inherited temp. */
async function stopProcessesUsing(directory, variable = "OMP_DAEMON_DIR") {
  if (process.platform !== "linux") return;
  const prefix = `${variable}=`;
  const owned = `${prefix}${directory}/`;
  const left = () => readdirSync("/proc").filter((pid) => {
    if (!/^\d+$/.test(pid)) return false;
    try {
      const entry = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").find(e => e.startsWith(prefix));
      return entry !== undefined && `${entry}/`.startsWith(owned);
    } catch { return false; } // It ended meanwhile, or belongs to another user.
  });
  // Three seconds to end, then a kill. git_finalize kills an interrupted run after ten.
  for (let pids, tries = 0; tries < 50 && (pids = left()).length; tries++) {
    if (tries === 0 || tries >= 30) {
      for (const pid of pids) try { process.kill(Number(pid), tries ? "SIGKILL" : "SIGTERM"); } catch { /* It ended meanwhile. */ }
    }
    await new Promise(done => setTimeout(done, 100));
  }
}

async function main(args) {
  const selected = parseSuites(args);
  if (!selected.length) {
    console.log(usage);
    return;
  }
  // Consume CI controls here, but do not expose the invoking harness profile to project commands.
  const { CUELO_CI_CORE_DIR: coreDir, OMP_FINALIZE_BUN_CACHE: installCache, OMP_FINALIZE_RUN_ID: runId, CUELO_CI_SHARD: shardSpec, CUELO_CI_CHECKS } = process.env;
  checksFile = CUELO_CI_CHECKS;
  const shard = parseShard(shardSpec);
  if (shard && (selected.length !== 1 || !["app", "harness-extensions", "harness-core"].includes(selected[0]))) {
    throw new Error(`CUELO_CI_SHARD splits exactly one of app, harness-extensions or harness-core, not: ${selected.join(" ")}`);
  }
  // Same namespace boundary as the standalone finalize-checks extension, including OpenMP ICVs.
  const openMP = /^OMP_(?:AFFINITY_FORMAT|ALLOCATOR|AVAILABLE_DEVICES|CANCELLATION|DEBUG|DEFAULT_DEVICE|DISPLAY_AFFINITY|DISPLAY_ENV|DYNAMIC|MAX_ACTIVE_LEVELS|MAX_TASK_PRIORITY|NESTED|NUM_TEAMS|NUM_THREADS|PLACES|PROC_BIND|SCHEDULE|STACKSIZE|TARGET_OFFLOAD|TEAMS_THREAD_LIMIT|THREAD_LIMIT|THREADS_RESERVE|TOOL|TOOL_LIBRARIES|TOOL_VERBOSE_INIT|WAIT_POLICY)(?:_ALL|_DEV(?:_\d+)?)?$/i;
  const env = { NEXT_TELEMETRY_DISABLED: "1", ...Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^(?:OMP|PI|CUELO|MNEMOPI|EGO_LITE|EGO_BROWSER|PLUGIN_LAB)_/i.test(name) || openMP.test(name))) };
  // Local runs share the PC with user sessions; raise fixture deadlines (tests read this) 4x. GitHub runners keep 1.
  env.CUELO_TEST_DEADLINE_SCALE = process.env.GITHUB_ACTIONS === "true" ? "1" : "4";
  const controller = new AbortController();
  const { signal } = controller;
  setMaxListeners(Infinity, signal);
  const stop = (name) => controller.abort(Object.assign(new Error(`Interrupted by ${name}`), { signal: name }));
  const signals = process.platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGHUP", "SIGINT", "SIGQUIT", "SIGTERM"];
  const handlers = signals.map((name) => [name, () => stop(name)]);
  for (const [name, handler] of handlers) process.on(name, handler);
  // The omp daemon moves to any newer build that connects, and the core a run installs is always the newest: without a directory
  // of its own each run left the user's live daemon on files the run then deleted (32 times in five days, 2026-12-29).
  const daemons = mkdtempSync(join(tmpdir(), "cuelo-daemon-"));
  env.OMP_DAEMON_DIR = daemons;
  let preparedHarness;
  let harnessPreparationError;
  try {
    for (const suite of selected) {
      const start = performance.now();
      console.log(`\n=== CI local: ${suite} ===`);
      try {
        // The public release-notes scan needs no dependency install, so it runs before the install step.
        if (suite === "public-notes") {
          await phase("gate", "public release notes scan", () => run(["python3", ".github/scripts/public-notes-scan.py", root], root, env, signal));
          // A version-only package.json skips harness-extensions, whose tests also hold this check: 0.10.617 reached main with a stale setup guide.
          if (existsSync(join(root, ".publicignore"))) await phase("gate", "version pins", () => run([process.execPath, "Tools/CUELO_Setup/files/set-release-version.js", "--check"], root, env, signal));
          console.log(`=== ${suite}: passed (${((performance.now() - start) / 1000).toFixed(1)}s) ===`);
          continue;
        }
        if (suite === "public-scan" || suite === "private-files") {
          await (suite === "public-scan" ? phase("gate", "public content scan", () => runPublicScan(env, signal)) : runPrivateFiles(env, signal, installCache, runId));
          console.log(`=== ${suite}: passed (${((performance.now() - start) / 1000).toFixed(1)}s) ===`);
          continue;
        }
        // Mirror condition (public CI has one commit): fail fast, before the install, on a core test that needs private history.
        if (suite === "harness-core") await phase("gate", "pre-push scan", () => run([process.execPath, ".github/scripts/pre-push-scan.mjs"], root, env, signal));
        await phase("setup", "install and prepare:source", () => prepareSource(env, signal, installCache, runId));
        if (suite === "app") await runApp(env, signal, undefined, shard);
        else {
          if (harnessPreparationError) throw harnessPreparationError;
          if (!preparedHarness) {
            try {
              preparedHarness = await phase("setup", "harness core", () => prepareHarness(env, signal, coreDir));
            } catch (error) {
              harnessPreparationError = error;
              throw error;
            }
          }
          const name = shardSpec ? `${suite} ${shardSpec}` : suite;
          if (suite === "harness-extensions") await phase("test", name, () => runExtensions(preparedHarness.env, signal, shard, preparedHarness.scratch));
          else await phase("test", name, () => runCore(preparedHarness.env, signal, shard));
        }
        console.log(`=== ${suite}: passed (${((performance.now() - start) / 1000).toFixed(1)}s) ===`);
      } catch (error) {
        const status = error.finding ? findingStatus : 1;
        process.exitCode = signal.aborted ? 128 + osConstants.signals[signal.reason.signal] : [undefined, status].includes(process.exitCode) ? status : 1;
        console.error(`=== ${suite}: failed (${((performance.now() - start) / 1000).toFixed(1)}s): ${error.message} ===`);
        if ((!sourcePrepared && !["public-notes", "public-scan", "private-files"].includes(suite)) || signal.aborted) break;
      }
    }
  } finally {
    if (preparedHarness) rmSync(preparedHarness.scratch, { recursive: true, force: true });
    await stopProcessesUsing(daemons);
    rmSync(daemons, { recursive: true, force: true });
    for (const [name, handler] of handlers) process.removeListener(name, handler);
    console.log("\nCI-only checks not run here: next build, private-file job.");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 2;
  });
}
