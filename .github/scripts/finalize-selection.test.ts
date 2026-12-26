// Exercise the finalize runner's selection rule on the committed path configuration.
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

import { matches, selectsCheck } from "../../Tools/OMP_Global_Config/agent/extensions/lib/finalize-checks.ts";
import { APP_JOBS } from "./ci-scope.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const checks: { name: string; paths: string[]; command: string[] }[] = JSON.parse(readFileSync(join(root, ".finalize-checks.json"), "utf8")).checks;
const selected = (...files: string[]) => checks.filter(check => files.some(file => selectsCheck(check.paths, file))).map(check => check.name);

test("preflight alone skips app and core without losing shared or mixed inputs", () => {
  const lib = "Tools/OMP_Global_Config/agent/extensions/lib/";
  const preflight = `${lib}preflight-check.ts`;
  const core = "Tools/OMP_Global_Config/patches/core-finalize-background-test.ts";
  const shared = ["harness-extensions", "harness-core", "app", "public-scan", "private-files"];
  const withCore = shared.filter(name => name !== "app");
  expect(selected(preflight)).toEqual(["harness-extensions", "public-scan", "private-files"]);
  expect(selected(preflight, core)).toEqual(withCore);
  expect(selected("lib/new-session-model.test.ts", preflight)).toEqual(shared.filter(name => name !== "harness-core"));
  expect(selected(preflight, core, "lib/new-session-model.test.ts")).toEqual(shared);
  // The core background fixture loads git-finalizer; install.test.mjs loads slop-gate/review, which imports cross-review.
  for (const file of ["finalize-checks.ts", "finalize-remote.ts"]) expect(selected(lib + file)).toEqual(withCore);
  for (const file of ["cross-review.ts", "native-judge.ts", "unknown.ts", "preflight-check.ts.bak"]) {
    expect(selected(lib + file)).toEqual(shared);
  }
  expect(selected(preflight, ".finalize-checks.json")).toEqual(checks.map(check => check.name));
  expect(checks.filter(check => matches(check.paths, preflight)).map(check => check.name)).toEqual(shared);
});

test("exact exclusions narrow only directory selection, never explicit files, wildcards or candidate matching", () => {
  const paths = ["lib/", "!exclude-file:lib/a.ts", "!exclude-file:lib/sub/"];
  expect(selectsCheck(paths, "lib/a.ts")).toBe(false);
  expect(matches(paths, "lib/a.ts")).toBe(true);
  expect(selectsCheck(paths, "lib/sub/a.ts")).toBe(true);
  expect(selectsCheck([...paths, "lib/a.ts"], "lib/a.ts")).toBe(true);
  expect(selectsCheck([...paths, "."], "lib/a.ts")).toBe(true);
});

test("public-scan and private-files run the ci-local suites of the same name", () => {
  expect(checks.find((check) => check.name === "public-scan")?.command).toEqual(["node", "bin/ci-local.mjs", "public-scan"]);
  expect(checks.find((check) => check.name === "private-files")?.command).toEqual(["node", "bin/ci-local.mjs", "private-files"]);
});

test("public-scan is selected for every top-level path the mirror publishes, so a new one cannot slip through", () => {
  for (const file of ["lib/a.test.ts", ".dockerignore", "docs/harness.md", "Tools/OMP_Global_Config/patches/core-x-test.ts"]) {
    expect(selected(file)).toContain("public-scan");
  }
  const ignore = join(root, ".publicignore");
  if (!existsSync(ignore)) return; // the public mirror has no .publicignore
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean);
  const hidden = new Set(git("ls-files", "-z", "-ci", `--exclude-from=${ignore}`));
  expect(git("ls-files", "-z").filter((file) => !hidden.has(file) && !selected(file).includes("public-scan"))).toEqual([]);
});

// "." becomes allowed in the committed config once 0.10.411 is the installed runner everywhere; older runners reject it.
test("every path entry in .finalize-checks.json is valid under the previous runner's rule", () => {
  for (const check of checks) {
    expect(check.paths.length).toBeGreaterThan(0);
    for (const path of check.paths) {
      expect(path, `${check.name}: ${path}`).toMatch(/^(?!\.{1,2}\/?$)[^\\\0\r\n]+$/);
      expect(path.replace(/\/$/, "").split("/").every((part) => part !== "" && part !== "." && part !== "..")).toBe(true);
      expect(/^[A-Za-z]:/.test(path)).toBe(false);
    }
  }
});

test("a policy change that decides what the mirror publishes selects public-scan", () => {
  for (const file of [".publicignore", ".publicdeny"]) expect(selected(file)).toContain("public-scan");
});

test("the other new checks are selected by the files they guard", () => {
  expect(selected("Tools/OMP_Global_Config/evals/x.test.mjs")).toContain("private-files");
  expect(selected("Tools/OMP_Global_Config/patches/core-x-test.ts")).toContain("harness-core");
  expect(selected("Tools/OMP_Global_Config/patches/core-x-test.ts")).toContain("private-files");
  for (const file of [".github/scripts/x.mjs", ".github/workflows/ci.yml", "bin/ci-local.mjs", "Tools/OMP_Global_Config/agent/extensions/tests/x.test.ts", "Tools/OMP_Global_Config/agent/tools/git-finalizer/tests/history.test.ts"]) {
    expect(selected(file)).toContain("private-files");
  }
  expect(selected("doc/history/2026/12/02-harness-411/maker-X.md")).toEqual([]);
});

// The tests only help if CI and `private-files` actually run them, and the one that imports the runner runs after an install.
type Step = { name?: string; run?: string };
const stepsOf = (job: { steps?: Step[] }) => job.steps ?? [];

test("ci.yml parses; its private job installs before the runner-importing test and runs the node tests", () => {
  const workflow = parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")) as { jobs: Record<string, { steps?: Step[] }> };
  const jobs = Object.values(workflow.jobs);
  const job = jobs.find((candidate) => stepsOf(candidate).some((step) => step.run?.includes("finalize-selection.test.ts")));
  expect(job).toBeDefined();
  const runs = stepsOf(job!).map((step) => step.run ?? "");
  const test = runs.findIndex((run) => run.includes("bun test ./.github/scripts/finalize-selection.test.ts"));
  expect(test).toBeGreaterThan(-1);
  expect(runs.slice(0, test).some((run) => /^bun install\b/m.test(run))).toBe(true);
  const nodeTests = runs.filter((run) => run.includes("pre-push-scan.test.mjs") && run.includes("public-scan-suite.test.mjs"));
  expect(nodeTests.length).toBe(1);
});

test("the public matrix names every app job the selector requires and leaves no shard out", () => {
  type Entry = { task?: string; suite?: string; shard?: string };
  const { jobs } = parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")) as { jobs: Record<string, { strategy: { matrix: { include: Entry[] } } }> };
  const app = jobs["verify-linux"].strategy.matrix.include;
  expect(app.map(({ task, shard }) => `Verify ${task}${shard ? ` ${shard}` : ""} (Linux)`)).toEqual(APP_JOBS);
  const shards: Record<string, string[]> = {};
  for (const { task, suite, shard } of [...app, ...jobs["harness-linux"].strategy.matrix.include]) if (shard) (shards[suite ?? task!] ??= []).push(shard);
  expect(Object.keys(shards).sort()).toEqual(["app", "core", "extensions"]);
  for (const [suite, found] of Object.entries(shards)) {
    expect(found, suite).toEqual(found.map((_, index) => `${index + 1}/${found.length}`));
  }
});

test("private-files and the shared install use the same once-per-run helper and cache variable", () => {
  const local = readFileSync(join(root, "bin/ci-local.mjs"), "utf8");
  const body = local.slice(local.indexOf("async function runPrivateFiles"), local.indexOf("async function main"));
  const install = body.indexOf("prepareSource(env, signal, installCache, runId)");
  expect(install).toBeGreaterThan(-1);
  expect(body.indexOf('"./.github/scripts/finalize-selection.test.ts"')).toBeGreaterThan(install);
  for (const name of ["pre-push-scan.mjs", "pre-push-scan.test.mjs", "public-scan-suite.test.mjs"]) expect(body).toContain(name);
  // one helper owns the install command and OMP_FINALIZE_BUN_CACHE -> BUN_INSTALL_CACHE_DIR; prepareSource runs it (and
  // prepare:source) once per finalize run (OMP_FINALIZE_RUN_ID), and the dependency-preparing suites call only prepareSource
  const helper = local.slice(local.indexOf("async function installDependencies"), local.indexOf("// publish-public.yml"));
  expect(helper).toContain("BUN_INSTALL_CACHE_DIR: installCache");
  expect(helper).toContain('"install", "--frozen-lockfile", "--backend=copyfile"');
  expect(local.match(/"install", "--frozen-lockfile"/g)?.length).toBe(1);
  expect(local.match(/installDependencies\(env, signal, installCache\)/g)?.length).toBe(2); // definition + prepareSource
  expect(local.match(/prepareSource\(env, signal, installCache, runId\)/g)?.length).toBe(3); // definition + two callers
  expect(local).toContain("OMP_FINALIZE_BUN_CACHE: installCache");
  expect(local).toContain("OMP_FINALIZE_RUN_ID: runId");
});
