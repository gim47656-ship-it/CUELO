import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { coreCacheKey, linkHarness, makeCoreRunDir, obsoleteCorePins, parseSuites, reusableCore } from "./ci-local.mjs";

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
  const env = { HOME: dir, PATH: dir, OMP_NUM_THREADS: "1", OMP_FINALIZE_BUN_CACHE: join(dir, "generated-cache"), CUELO_CI_CORE_DIR: join(dir, "core") };
  for (const key of keys) env[key] = "fixture";
  // Stop at the first child without ever invoking a package manager or preparing a source tree.
  const node = process.execPath;
  const absent = [...keys, "OMP_FINALIZE_BUN_CACHE", "CUELO_CI_CORE_DIR"];
  writeFileSync(probe, `#!${node}
    const e = process.env;
    require("fs").writeFileSync(${JSON.stringify(join(dir, "report"))}, JSON.stringify([
      e.PATH, e.BUN_INSTALL_CACHE_DIR, e.OMP_NUM_THREADS, ...${JSON.stringify(absent)}.map(k => Object.hasOwn(e,k))]));
    process.exit(21);`, { mode: 0o755 });
  const result = spawnSync(node, [runner, "app"], { env, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /exit 21/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "report"), "utf8")), [dir, env.OMP_FINALIZE_BUN_CACHE, "1", ...absent.map(() => false)]);
});

test("pristine cache key follows the exact core pin and platform", () => {
  const initial = coreCacheKey("19.0.1", "linux", "x64");
  assert.notEqual(initial, coreCacheKey("19.0.2", "linux", "x64"));
  assert.notEqual(initial, coreCacheKey("19.0.1", "linux", "arm64"));
  assert.throws(() => coreCacheKey("^19.0.1", "linux", "x64"), /exact/);
});

test("reuses a complete pristine installation of the exact pinned core", (t) => {
  const dir = fixture(t);
  const scope = join(dir, "node_modules/@oh-my-pi");
  const target = join(scope, "pi-coding-agent");
  assert.equal(reusableCore(dir, "19.0.1"), false);
  mkdirSync(join(target, "src/registry"), { recursive: true });
  writeFileSync(join(target, "package.json"), '{"version":"19.0.1"}');
  assert.equal(reusableCore(dir, "19.0.1"), false);
  writeFileSync(join(target, "src/registry/agent-registry.ts"), "");
  assert.equal(reusableCore(dir, "19.0.1"), false);
  // 다른 아키텍처의 네이티브 패키지만 있으면 이 기계에서는 돌 수 없다.
  const other = process.arch === "x64" ? "arm64" : "x64";
  const otherDir = join(scope, `pi-natives-${process.platform}-${other}`);
  mkdirSync(otherDir);
  assert.equal(reusableCore(dir, "19.0.1"), false);
  rmSync(otherDir, { recursive: true });
  mkdirSync(join(scope, `pi-natives-${process.platform}-${process.arch}`));
  assert.equal(reusableCore(dir, "19.0.1"), true);
  assert.equal(reusableCore(dir, "19.0.2"), false);
});

test("keeps the just-installed pin and latest previous pin even after a clock change", () => {
  const old = coreCacheKey("18.22.0");
  const active = coreCacheKey("19.0.1");
  const recentBackport = coreCacheKey("18.23.0");
  assert.deepEqual(obsoleteCorePins([
    { name: old, installedAt: 1 },
    { name: recentBackport, installedAt: 3 },
    { name: active, installedAt: 0 },
    { name: "elsewhere-x64-19.0.1", installedAt: 4 },
    { name: ".lock", installedAt: 5 },
  ], active), [old]);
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

test("finalize config selects only affected suites, or all suites for shared CI inputs", () => {
  const { version, checks } = JSON.parse(readFileSync(new URL("../.finalize-checks.json", import.meta.url), "utf8"));
  assert.equal(version, 1);
  const selected = (...paths) => checks.filter((check) => paths.some((file) => check.paths.some((pattern) =>
    pattern.endsWith("/") ? file.startsWith(pattern) : file === pattern))).map((check) => check.name);
  const all = ["harness-extensions", "harness-core", "public-notes", "app"];
  assert.deepEqual(checks.map((check) => check.command), all.map((suite) => ["node", "bin/ci-local.mjs", suite]));
  assert.deepEqual(selected("doc/history/x.md", "HANDOFF.md", "docs/harness.md"), []);
  assert.deepEqual(selected("README.md"), ["public-notes"]);
  assert.ok(selected("Tools/CUELO_Setup/files/x.js").includes("harness-extensions"));
  assert.deepEqual(selected("CHANGELOG.md"), ["public-notes"]);
  assert.deepEqual(selected(".github/scripts/public-notes-scan.py"), ["public-notes", "app"]);
  assert.deepEqual(selected("Tools/OMP_Global_Config/agent/extensions/x.ts"), ["harness-extensions"]);
  assert.deepEqual(selected("Tools/OMP_Global_Config/patches/core-example-test.ts"), ["harness-extensions", "harness-core"]);
  assert.deepEqual(selected("Tools/OMP_Global_Config/patches/apply-core-patch.mjs"), all);
  assert.deepEqual(selected("lib/x.ts"), ["app"]);
  assert.deepEqual(selected("tsconfig.typecheck.json"), ["app"]);
  for (const path of [".finalize-checks.json", "bin/ci-local.mjs", ".github/workflows/ci.yml", "package.json", "bun.lock"]) {
    assert.deepEqual(selected(path), all, path);
  }
});

test("harness-extensions runs the CI policy and helper steps and every referenced file exists", () => {
  // Comments are stripped so a commented-out command cannot satisfy the assertions.
  const source = readFileSync(runner, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const body = /async function runExtensions\([^)]*\) \{([\s\S]*?)\n\}/.exec(source)?.[1] ?? "";
  const root = fileURLToPath(new URL("../", import.meta.url));
  const harness = join(root, "Tools/OMP_Global_Config");
  const setup = join(root, "Tools/CUELO_Setup");
  assert.match(body, /"patches\/validate-harness-policy\.mjs"\], harness/);
  assert.match(body, /"patches\/build-agents\.mjs", "--check"\], harness/);
  const helper = /"--test", ((?:"files\/[^"]+", ?)*"files\/[^"]+")\], join\(root, "Tools\/CUELO_Setup"\)/.exec(body);
  assert.ok(helper, "setup helper test invocation");
  const helperFiles = [...helper[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(helperFiles, ["files/source-build-helper.test.js", "files/native-runtime-patch.test.js", "files/set-release-version.test.js"]);
  for (const file of ["patches/check-extension-duplicates.mjs", "patches/validate-harness-policy.mjs", "patches/build-agents.mjs"]) assert.ok(existsSync(join(harness, file)), file);
  for (const file of helperFiles) assert.ok(existsSync(join(setup, file)), file);
  // Every path-like argument runExtensions passes to a runner must exist (relative to the harness dir unless it is a setup helper file).
  const referenced = [...body.matchAll(/"((?:\.\/)?(?:patches|agent|skill-cost)\/[^"]*|\.\/skill-cost)"/g)].map((match) => match[1]);
  assert.ok(referenced.includes("agent/skills/kill-ai-slop/scripts/scan.test.mjs"));
  for (const file of referenced) assert.ok(existsSync(join(harness, file)), file);
  // thin-main.test.ts lives under this root, so it runs before every push.
  assert.ok(referenced.includes("./agent/extensions/tests"));
  assert.ok(existsSync(join(harness, "agent/extensions/tests/thin-main.test.ts")));
});
