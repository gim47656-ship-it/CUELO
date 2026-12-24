#!/usr/bin/env node
"use strict";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("node:fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("node:path");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { spawnSync } = require("node:child_process");

const pkgDir = path.resolve(__dirname, "..");
const isCheck = process.argv.length === 3 && process.argv[2] === "--check";
// --source: a source checkout's own node_modules, prepared before typecheck/test/build.
const isSource = process.argv.length === 3 && process.argv[2] === "--source";
if (process.argv.length > (isCheck || isSource ? 3 : 2)) {
  console.error("Usage: node bin/prepare-runtime.js [--check|--source]");
  process.exit(1);
}

// 소스 체크아웃의 npm postinstall은 작업 중인 node_modules를 수정하지 않는다.
// 서버 준비 검사는 bun.lock을 추가해도 이 소스 분기를 사용하지 않는다.
if (!isCheck && !isSource &&
    fs.existsSync(path.join(pkgDir, "bun.lock")) &&
    fs.existsSync(path.join(pkgDir, "app", "layout.tsx"))) {
  console.log("CUELO source install: runtime patch preparation is handled by the source release path.");
  process.exit(0);
}

const buildId = path.join(pkgDir, ".next", "BUILD_ID");
if (!isSource && !fs.existsSync(buildId)) {
  console.error("CUELO npm package has no production build (.next/BUILD_ID). Install a prepared tarball.");
  process.exit(1);
}

const coreRoot = path.join(pkgDir, "node_modules", "@oh-my-pi");
const corePackages = ["pi-coding-agent", "pi-agent-core", "pi-ai", "pi-tui"];
const actualRoot = fs.realpathSync(pkgDir);
for (const name of corePackages) {
  const expected = path.join(coreRoot, name);
  let actual;
  try {
    actual = fs.realpathSync(expected);
  } catch {
    console.error(`CUELO requires a package-owned SDK at ${expected}. Install globally into an isolated prefix, not a hoisted/shared dependency tree.`);
    process.exit(1);
  }
  const expectedRelative = path.join("node_modules", "@oh-my-pi", name);
  const actualRelative = path.relative(actualRoot, actual);
  if ((process.platform === "win32" ? actualRelative.toLowerCase() : actualRelative) !==
      (process.platform === "win32" ? expectedRelative.toLowerCase() : expectedRelative)) {
    console.error(`CUELO refuses to patch an SDK outside its own package: ${actual}`);
    process.exit(1);
  }
}

// Bun's default install links package files to its shared cache (nlink > 1), and the patches
// rewrite files in place, which would change the cached copy for every project. Give the
// package-owned @oh-my-pi files their own bytes first. Symlinks are never followed.
function detachLinkedFiles(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      detachLinkedFiles(file);
    } else if (entry.isFile() && fs.lstatSync(file).nlink > 1) {
      const copy = `${file}.detach-${process.pid}`;
      try {
        fs.copyFileSync(file, copy);
        fs.renameSync(copy, file);
      } catch (error) {
        fs.rmSync(copy, { force: true });
        throw error;
      }
    }
  }
}
if (isSource) {
  for (const entry of fs.readdirSync(coreRoot, { withFileTypes: true })) {
    if (entry.isDirectory()) detachLinkedFiles(path.join(coreRoot, entry.name));
  }
}

// Fork supply (package.json cueloBuild.coreFork): the changed SDK packages come as tarballs built
// from the oh-my-pi-cuelo fork, each manifest carrying cueloFork.commit. A fork pi-coding-agent
// already contains what the core patch used to add, so the patch script runs only on an npm build of
// it. What must never happen is the manifest naming the fork while an npm build is installed: the
// runtime would then differ from the declared one without a sign. So the installed
// packages are compared with the declared commit and with the declared file digests
// (cueloBuild.coreFork.trees, see bin/core-fork-tree.js) first, and a mismatch stops before any
// patch runs. The digests catch what the commit cannot: an installer trusts a package folder once
// installed, so edited or deleted files survive a reinstall that reports no changes.
const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
const coreFork = manifest.cueloBuild?.coreFork;
let verifiedAgentFork = false;
if (coreFork) {
  // An @oh-my-pi dependency or top-level override is the npm build only when its spec is exactly
  // cueloBuild.coreVersion; anything else (a release URL, a local tarball such as 19.4.9-cuelo.1.tgz)
  // is fork supply. Override keys may carry a version selector (@oh-my-pi/pi-catalog@19.4.9). Nested
  // overrides are refused: they install a second copy under the parent, which this check would not read.
  const npmVersion = manifest.cueloBuild?.coreVersion;
  const packageName = (key) => key.replace(/^(@oh-my-pi\/[^@]+)@.*$/, "$1");
  const problems = [];
  const specs = [...Object.entries(manifest.dependencies ?? {})];
  for (const [key, spec] of Object.entries(manifest.overrides ?? {})) {
    if (typeof spec === "string") specs.push([packageName(key), spec]);
    else if ((key.startsWith("@oh-my-pi/") && spec && "." in spec) || JSON.stringify(spec).includes("@oh-my-pi/")) {
      problems.push(`overrides.${key}: nested overrides of SDK packages are not supported with cueloBuild.coreFork; use a top-level override`);
    }
  }
  // npm applies overrides only from the root manifest of an install, so a global or nested install of
  // this package ignores them and fetches the npm build of any fork package that is not a direct
  // dependency (seen with cuelo@0.10.473 via npm install -g). Each fork package must be a direct
  // dependency with the same spec; the override only keeps dependents' nested ranges on it.
  for (const [key, spec] of Object.entries(manifest.overrides ?? {})) {
    const name = packageName(key);
    if (typeof spec !== "string" || !name.startsWith("@oh-my-pi/") || spec === npmVersion) continue;
    if (manifest.dependencies?.[name] !== spec) problems.push(`dependencies.${name}: must equal its fork override; npm ignores overrides outside the install root`);
  }
  // Every check below reads node_modules/@oh-my-pi/<name>. A second copy installed under some
  // dependent (node_modules/<pkg>/node_modules/@oh-my-pi/...) would be loaded by that dependent
  // unchecked, so any such copy stops preparation.
  const nestedCopies = [];
  const visitPackage = (dir) => {
    const inner = path.join(dir, "node_modules");
    if (!fs.existsSync(inner)) return;
    const sdkDir = path.join(inner, "@oh-my-pi");
    if (fs.existsSync(sdkDir)) {
      for (const name of fs.readdirSync(sdkDir)) nestedCopies.push(path.relative(pkgDir, path.join(sdkDir, name)));
    }
    scanModules(inner);
  };
  const scanModules = (modulesDir) => {
    for (const entry of fs.readdirSync(modulesDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const dir = path.join(modulesDir, entry.name);
      if (!entry.name.startsWith("@")) visitPackage(dir);
      else for (const scoped of fs.readdirSync(dir, { withFileTypes: true })) if (scoped.isDirectory()) visitPackage(path.join(dir, scoped.name));
    }
  };
  scanModules(path.join(pkgDir, "node_modules"));
  for (const copy of nestedCopies) problems.push(`${copy}: a second SDK copy is installed under a dependent and would load unchecked`);
  const tarballSpecs = specs.filter(([name, spec]) => name.startsWith("@oh-my-pi/") && spec !== npmVersion);
  const supplied = [...new Set([
    ...tarballSpecs.map(([name]) => name.slice("@oh-my-pi/".length)),
    ...Object.keys(coreFork.trees ?? {}),
  ])];
  if (typeof coreFork.commit !== "string" || !coreFork.commit) problems.push("cueloBuild.coreFork.commit is missing");
  if (tarballSpecs.length === 0) problems.push("cueloBuild.coreFork is set but no @oh-my-pi dependency points at a fork tarball");
  for (const name of supplied) {
    let installed;
    try {
      installed = JSON.parse(fs.readFileSync(path.join(coreRoot, name, "package.json"), "utf8")).cueloFork?.commit;
    } catch (error) {
      problems.push(`@oh-my-pi/${name}: cannot read the installed manifest (${error.code ?? error.message})`);
      continue;
    }
    if (installed !== coreFork.commit) {
      problems.push(`@oh-my-pi/${name}: installed ${installed ? `fork build ${installed}` : "build is not a fork build"}, expected ${coreFork.commit}`);
    }
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { verifyTrees } = require("./core-fork-tree.js");
  problems.push(...verifyTrees(coreRoot, coreFork.trees ?? {}, supplied).map((problem) => `@oh-my-pi/${problem}`));
  if (problems.length > 0) {
    console.error("CUELO runtime preparation stopped: the installed SDK is not the fork build package.json declares.");
    for (const problem of problems) console.error(`  ${problem}`);
    console.error("Reinstall the dependencies from the lockfile (bun install --frozen-lockfile), then run this again.");
    process.exit(1);
  }
  // A fork of a sibling package alone says nothing about the coding agent.
  verifiedAgentFork = supplied.includes("pi-coding-agent");
}

const sdk = path.join(coreRoot, "pi-coding-agent");
const home = path.join(pkgDir, ".runtime-patch-home");
if (!isCheck) fs.mkdirSync(home, { recursive: true });
const env = { ...process.env, OMP_CORE_PATCH_TARGET: sdk, HOME: home, USERPROFILE: home };
const mode = isCheck ? ["--check"] : [];
const scripts = verifiedAgentFork ? ["apply-notices.mjs"] : ["apply-core-patch.mjs", "apply-notices.mjs"];
for (const name of scripts) {
  const script = path.join(pkgDir, "Tools", "OMP_Global_Config", "patches", name);
  const result = spawnSync(process.execPath, [script, ...mode], {
    cwd: pkgDir,
    env,
    encoding: "utf8",
    stdio: isCheck ? "pipe" : "inherit",
  });
  if (result.error || result.status !== 0) {
    if (isCheck) {
      if (result.stdout) process.stderr.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
    }
    console.error(`CUELO runtime preparation ${isCheck ? "check" : "apply"} failed at ${path.basename(script)}: ${result.error?.message ?? `exit ${result.status}`}`);
    if (isCheck) console.error("If installation scripts did not run, use npm run prepare:runtime inside the installed cuelo package.");
    process.exit(1);
  }
}
if (!isCheck) {
  if (verifiedAgentFork) console.log(`CUELO SDK is the fork build ${coreFork.commit}: verified, no core patch applied.`);
  else console.log(isSource
    ? "CUELO source SDK core patches applied inside this checkout."
    : "CUELO npm runtime patches applied and verified inside this package.");
}
