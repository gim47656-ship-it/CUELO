import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync, appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "bun:test";

const binDir = dirname(fileURLToPath(import.meta.url));
const script = join(binDir, "prepare-runtime.js");
const { packageDigests } = createRequire(import.meta.url)("./core-fork-tree.js");
const commit = "a".repeat(40);
const scratch = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * An installed-package layout around a copy of the real script (it finds its package from its own
 * location). apply-notices.mjs is a stand-in that appends its name and arguments to calls.log, so a
 * test sees whether preparation reached it. Unless coreFork names its own trees, they are the digests
 * of the installed packages that carry a cueloFork manifest, taken right after installation.
 */
function packageDir({ coreFork, dependencies, overrides, installed }) {
  const dir = mkdtempSync(join(tmpdir(), "cuelo-prepare-runtime-"));
  scratch.push(dir);
  mkdirSync(join(dir, "bin"));
  copyFileSync(script, join(dir, "bin", "prepare-runtime.js"));
  copyFileSync(join(binDir, "core-fork-tree.js"), join(dir, "bin", "core-fork-tree.js"));
  mkdirSync(join(dir, ".next", "cuelo"), { recursive: true });
  writeFileSync(join(dir, ".next", "cuelo", "serve.js"), "test");
  writeFileSync(join(dir, ".next", "BUILD_ID"), "test");
  const root = join(dir, "node_modules", "@oh-my-pi");
  for (const [name, manifest] of Object.entries(installed)) {
    const target = join(root, name);
    mkdirSync(join(target, "dist"), { recursive: true });
    writeFileSync(join(target, "package.json"), JSON.stringify({ name: `@oh-my-pi/${name}`, version: "19.4.9", ...manifest }));
    writeFileSync(join(target, "dist", "index.js"), `export const name = ${JSON.stringify(name)};\n`);
  }
  const declared = coreFork && !("trees" in coreFork)
    ? { ...coreFork, trees: packageDigests(root, Object.keys(installed).filter((name) => installed[name].cueloFork)) }
    : coreFork;
  writeFileSync(join(dir, "package.json"), JSON.stringify({
    name: "cuelo", cueloBuild: { distribution: "cuelo", coreVersion: "19.4.9", ...(declared ? { coreFork: declared } : {}) }, dependencies, overrides,
  }));
  const patches = join(dir, "Tools", "OMP_Global_Config", "patches");
  mkdirSync(patches, { recursive: true });
  writeFileSync(join(patches, "apply-notices.mjs"),
    `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(join(dir, "calls.log"))}, ["apply-notices.mjs", ...process.argv.slice(2)].join(" ") + "\\n");\n`);
  return dir;
}

function prepare(dir, ...args) {
  const result = spawnSync(process.execPath, [join(dir, "bin", "prepare-runtime.js"), ...args], { encoding: "utf8" });
  const calls = existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n") : [];
  return { status: result.status, stderr: result.stderr, calls };
}

const tarball = (name) => `https://github.com/gim47656-ship-it/oh-my-pi-cuelo/releases/download/v19.4.9-cuelo.1/oh-my-pi-${name}-19.4.9.tgz`;
const forkDependencies = {
  "@oh-my-pi/pi-coding-agent": tarball("pi-coding-agent"), "@oh-my-pi/pi-agent-core": tarball("pi-agent-core"),
  "@oh-my-pi/pi-ai": tarball("pi-ai"), "@oh-my-pi/pi-tui": "19.4.9", "left-pad": "https://example.invalid/left-pad.tgz",
};
const fork = { cueloFork: { commit } };
const forkInstalled = { "pi-coding-agent": fork, "pi-agent-core": fork, "pi-ai": fork, "pi-tui": {} };

test("a package that declares no fork is refused before anything runs", () => {
  const dir = packageDir({
    dependencies: { "@oh-my-pi/pi-coding-agent": "19.4.9", "@oh-my-pi/pi-agent-core": "19.4.9", "@oh-my-pi/pi-ai": "19.4.9", "@oh-my-pi/pi-tui": "19.4.9" },
    installed: { "pi-coding-agent": {}, "pi-agent-core": {}, "pi-ai": {}, "pi-tui": {} },
  });
  for (const args of [[], ["--source"], ["--check"]]) {
    const result = prepare(dir, ...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /cueloBuild\.coreFork\.commit is missing/);
    assert.match(result.stderr, /@oh-my-pi\/pi-coding-agent: must be the fork build; the stock npm core is not supported/);
    assert.deepEqual(result.calls, []);
  }
});

test("a static build without its application server is not installable", () => {
  const dir = packageDir({ coreFork: { commit }, dependencies: forkDependencies, installed: forkInstalled });
  rmSync(join(dir, ".next", "cuelo", "serve.js"));
  const result = prepare(dir, "--check");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no application server/);
  assert.deepEqual(result.calls, []);
});

test("a verified agent fork needs only notices for package, source and check", () => {
  for (const args of [[], ["--source"], ["--check"]]) {
    const dir = packageDir({ coreFork: { commit }, dependencies: forkDependencies, installed: forkInstalled });
    const result = prepare(dir, ...args);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls, [args[0] === "--check" ? "apply-notices.mjs --check" : "apply-notices.mjs"]);
  }
});

test("--source detaches a verified SDK from Bun's linked cache, and leaves a refused one untouched", () => {
  const linkedFile = (dir) => {
    const file = join(dir, "node_modules", "@oh-my-pi", "pi-coding-agent", "dist", "index.js");
    linkSync(file, join(dir, "cached.js"));
    return file;
  };
  const refused = packageDir({ coreFork: { commit }, dependencies: forkDependencies, installed: { ...forkInstalled, "pi-ai": {} } });
  const kept = linkedFile(refused);
  const inode = statSync(kept).ino;
  assert.equal(prepare(refused, "--source").status, 1);
  assert.deepEqual([statSync(kept).ino, statSync(kept).nlink], [inode, 2]);

  const verified = packageDir({ coreFork: { commit }, dependencies: forkDependencies, installed: forkInstalled });
  const detached = linkedFile(verified);
  assert.equal(prepare(verified, "--source").status, 0);
  assert.equal(statSync(detached).nlink, 1);
  assert.equal(readFileSync(detached, "utf8"), readFileSync(join(verified, "cached.js"), "utf8"));
});

test("a stock agent package is refused even when the other packages are the fork", () => {
  const dir = packageDir({
    coreFork: { commit }, dependencies: { ...forkDependencies, "@oh-my-pi/pi-coding-agent": "19.4.9" },
    installed: { ...forkInstalled, "pi-coding-agent": {} },
  });
  const result = prepare(dir, "--source");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /@oh-my-pi\/pi-coding-agent: must be the fork build; the stock npm core is not supported/);
  assert.deepEqual(result.calls, []);
});

test("an npm build where the fork is declared stops before any patch runs", () => {
  const dir = packageDir({
    coreFork: { tag: "v19.4.9-cuelo.1", commit }, dependencies: forkDependencies,
    installed: { ...forkInstalled, "pi-ai": {} },
  });
  for (const args of [[], ["--check"]]) {
    const result = prepare(dir, ...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /@oh-my-pi\/pi-ai: installed build is not a fork build/);
    assert.doesNotMatch(result.stderr, /pi-tui|pi-coding-agent:|left-pad/);
    assert.deepEqual(result.calls, []);
  }
});

test("a fork build of another commit, or a missing package, stops preparation", () => {
  const other = "b".repeat(40);
  const dir = packageDir({
    coreFork: { tag: "v19.4.9-cuelo.1", commit }, dependencies: { ...forkDependencies, "@oh-my-pi/pi-utils": tarball("pi-utils") },
    installed: { ...forkInstalled, "pi-agent-core": { cueloFork: { commit: other } } },
  });
  const result = prepare(dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, new RegExp(`@oh-my-pi/pi-agent-core: installed fork build ${other}, expected ${commit}`));
  assert.match(result.stderr, /@oh-my-pi\/pi-utils: cannot read the installed manifest \(ENOENT\)/);
  assert.deepEqual(result.calls, []);
});

test("coreFork without a fork tarball dependency, or without a commit, is refused", () => {
  const plain = { "@oh-my-pi/pi-coding-agent": "19.4.9", "@oh-my-pi/pi-agent-core": "19.4.9", "@oh-my-pi/pi-ai": "19.4.9", "@oh-my-pi/pi-tui": "19.4.9" };
  const noTarball = prepare(packageDir({ coreFork: { tag: "v19.4.9-cuelo.1", commit }, dependencies: plain, installed: forkInstalled }));
  assert.equal(noTarball.status, 1);
  assert.match(noTarball.stderr, /no @oh-my-pi dependency points at a fork tarball/);
  assert.deepEqual(noTarball.calls, []);
  const noCommit = prepare(packageDir({ coreFork: { tag: "v19.4.9-cuelo.1" }, dependencies: forkDependencies, installed: forkInstalled }));
  assert.equal(noCommit.status, 1);
  assert.match(noCommit.stderr, /cueloBuild\.coreFork\.commit is missing/);
  assert.deepEqual(noCommit.calls, []);
});

test("a fork package whose files changed after installation stops preparation", () => {
  for (const damage of [
    (pkg) => appendFileSync(join(pkg, "dist", "index.js"), "// edited\n"),
    (pkg) => rmSync(join(pkg, "dist"), { recursive: true }),
  ]) {
    const dir = packageDir({ coreFork: { tag: "v19.4.9-cuelo.1", commit }, dependencies: forkDependencies, installed: forkInstalled });
    damage(join(dir, "node_modules", "@oh-my-pi", "pi-ai"));
    const result = prepare(dir, "--check");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /@oh-my-pi\/pi-ai: installed files differ from the declared build/);
    assert.doesNotMatch(result.stderr, /pi-coding-agent:|pi-agent-core:/);
    assert.deepEqual(result.calls, []);
  }
});

test("a transitive SDK package supplied through overrides is held to the same commit and files", () => {
  const overrides = { "@oh-my-pi/pi-catalog": tarball("pi-catalog") };
  const dependencies = { ...forkDependencies, "@oh-my-pi/pi-catalog": tarball("pi-catalog") };
  const installed = { ...forkInstalled, "pi-catalog": fork };
  const matched = prepare(packageDir({ coreFork: { tag: "v19.4.9-cuelo.1", commit }, dependencies, overrides, installed }), "--check");
  assert.equal(matched.status, 0, matched.stderr);

  const npmBuild = prepare(packageDir({
    coreFork: { tag: "v19.4.9-cuelo.1", commit }, dependencies, overrides, installed: { ...installed, "pi-catalog": {} },
  }));
  assert.equal(npmBuild.status, 1);
  assert.match(npmBuild.stderr, /@oh-my-pi\/pi-catalog: installed build is not a fork build/);
  assert.match(npmBuild.stderr, /@oh-my-pi\/pi-catalog: no digest is declared/);
  assert.deepEqual(npmBuild.calls, []);
});

test("a fork override without the same direct dependency is refused, since npm -g ignores overrides", () => {
  const overrides = { "@oh-my-pi/pi-catalog": tarball("pi-catalog") };
  const installed = { ...forkInstalled, "pi-catalog": fork };
  for (const dependencies of [forkDependencies, { ...forkDependencies, "@oh-my-pi/pi-catalog": "19.4.9" }]) {
    const result = prepare(packageDir({ coreFork: { tag: "v19.4.9-cuelo.1", commit }, dependencies, overrides, installed }), "--check");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /dependencies\.@oh-my-pi\/pi-catalog: must equal its fork override; npm ignores overrides outside the install root/);
    assert.deepEqual(result.calls, []);
  }
});

test("a nested override is refused, and a tarball file named like a version is held to the fork build", () => {
  const nested = { "@oh-my-pi/pi-coding-agent": { "@oh-my-pi/pi-catalog": tarball("pi-catalog") } };
  const viaNested = prepare(packageDir({
    coreFork: { tag: "v19.4.9-cuelo.1", commit }, dependencies: forkDependencies, overrides: nested,
    installed: { ...forkInstalled, "pi-catalog": fork },
  }));
  assert.equal(viaNested.status, 1);
  assert.match(viaNested.stderr, /overrides\.@oh-my-pi\/pi-coding-agent: nested overrides of SDK packages are not supported/);
  assert.deepEqual(viaNested.calls, []);

  for (const spec of ["19.4.9.tgz", "19.4.9-cuelo.1.tgz"]) {
    const versionNamed = prepare(packageDir({
      coreFork: { tag: "v19.4.9-cuelo.1", commit }, dependencies: { ...forkDependencies, "@oh-my-pi/pi-tui": spec },
      installed: forkInstalled,
    }));
    assert.equal(versionNamed.status, 1, spec);
    assert.match(versionNamed.stderr, /@oh-my-pi\/pi-tui: installed build is not a fork build/);
    assert.match(versionNamed.stderr, /@oh-my-pi\/pi-tui: no digest is declared/);
    assert.deepEqual(versionNamed.calls, []);
  }
});

test("an override key with a version selector names the installed package folder", () => {
  const overrides = { "@oh-my-pi/pi-catalog@19.4.9": tarball("pi-catalog") };
  const result = prepare(packageDir({
    coreFork: { tag: "v19.4.9-cuelo.1", commit }, dependencies: { ...forkDependencies, "@oh-my-pi/pi-catalog": tarball("pi-catalog") }, overrides,
    installed: { ...forkInstalled, "pi-catalog": fork },
  }), "--check");
  assert.equal(result.status, 0, result.stderr);
});

test("a package declared in coreFork.trees is checked even without a tarball spec of its own", () => {
  const dir = packageDir({
    coreFork: { tag: "v19.4.9-cuelo.1", commit }, dependencies: forkDependencies,
    installed: { ...forkInstalled, "pi-utils": fork },
  });
  rmSync(join(dir, "node_modules", "@oh-my-pi", "pi-utils", "dist"), { recursive: true });
  const result = prepare(dir, "--check");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /@oh-my-pi\/pi-utils: installed files differ from the declared build/);
});

test("a second SDK copy under a dependent stops preparation, even when the root copy matches", () => {
  const dir = packageDir({ coreFork: { tag: "v19.4.9-cuelo.1", commit }, dependencies: forkDependencies, installed: forkInstalled });
  const nested = join(dir, "node_modules", "@scope", "consumer", "node_modules", "@oh-my-pi", "pi-ai");
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, "package.json"), JSON.stringify({ name: "@oh-my-pi/pi-ai", version: "19.4.9" }));
  const result = prepare(dir, "--check");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /node_modules\/@scope\/consumer\/node_modules\/@oh-my-pi\/pi-ai: a second SDK copy is installed/);
  assert.deepEqual(result.calls, []);
});

test("a nested override of a non-SDK child under an SDK package is allowed", () => {
  const result = prepare(packageDir({
    coreFork: { tag: "v19.4.9-cuelo.1", commit }, dependencies: forkDependencies,
    overrides: { "@oh-my-pi/pi-coding-agent": { helper: "1.2.3" } }, installed: forkInstalled,
  }), "--check");
  assert.equal(result.status, 0, result.stderr);
});
