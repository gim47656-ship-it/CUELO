// The push path filters of ci.yml and publish-public.yml decide which pushes start CI and the
// mirror publish. A filter that ignores a file the mirror receives or the private job reads
// would silently skip the check that guards it, so this test replays both filters over every
// tracked file. It needs .publicignore, which the public mirror does not carry, and skips there.
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parsePushPathsFilter, pushStartsWorkflow } from "./paths-filter.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const suite = existsSync(join(root, ".publicignore")) ? describe : describe.skip;

const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const lines = (output) => output.split("\0").filter(Boolean);
const filterOf = (name) => parsePushPathsFilter(readFileSync(join(root, ".github", "workflows", name), "utf8"));

suite("push path filters", () => {
  const tracked = lines(git("ls-files", "-z"));
  // The same selection publish-public.yml uses to remove private files from the mirror tree.
  const privateOnly = new Set(lines(git("ls-files", "-z", "-ci", "--exclude-from=.publicignore")));
  const mirrored = tracked.filter((path) => !privateOnly.has(path));
  // App source: every tracked file outside doc/ and HANDOFF.md, plus only the packaged parts of Tools/.
  const packagedTools = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).files
    .filter((entry) => entry.startsWith("Tools/")).map((entry) => entry.replace(/\/+$/, ""));
  const appSource = tracked.filter((path) => !path.startsWith("doc/") && path !== "HANDOFF.md" &&
    (!path.startsWith("Tools/") || packagedTools.some((entry) => path === entry || path.startsWith(`${entry}/`))));
  const privateJobInputs = tracked.filter((path) =>
    [
      ".github/",
      "Tools/CUELO_Setup/files/",
      "Tools/CUELO_Setup/linux/",
      "Tools/CUELO_Setup/wsl/",
      "Tools/OMP_Global_Config/evals/",
      "Tools/OMP_Global_Config/agent/",
      "Tools/OMP_Global_Config/patches/",
    ].some((prefix) => path.startsWith(prefix)),
  );
  const ci = filterOf("ci.yml");
  const publish = filterOf("publish-public.yml");
  const skippedBy = (filter, paths) => paths.filter((path) => !pushStartsWorkflow(filter, [path]));

  test("both workflows keep a push path filter this repository can read", () => {
    expect(ci?.pathsIgnore?.length).toBeGreaterThan(0);
    expect(publish?.paths?.length).toBeGreaterThan(0);
  });

  test("CI is never skipped for a file the mirror receives, app source, or a file the private job reads", () => {
    expect(mirrored.length).toBeGreaterThan(1000);
    expect(appSource.length).toBeGreaterThan(1000);
    expect(skippedBy(ci, mirrored)).toEqual([]);
    expect(skippedBy(ci, appSource)).toEqual([]);
    expect(skippedBy(ci, privateJobInputs)).toEqual([]);
  });

  test("the mirror publish is never skipped for a file the mirror receives or for the files that decide what it receives", () => {
    const deciders = [".publicignore", ".publicdeny", ".github/workflows/publish-public.yml", ".github/scripts/public-content-scan.py", ".github/scripts/public-notes-scan.py"];
    expect(skippedBy(publish, mirrored)).toEqual([]);
    expect(skippedBy(publish, deciders)).toEqual([]);
  });

  test("each workflow starts for a push that changes its own file", () => {
    expect(pushStartsWorkflow(ci, [".github/workflows/ci.yml"])).toBe(true);
    expect(pushStartsWorkflow(publish, [".github/workflows/publish-public.yml"])).toBe(true);
  });

  test("a push of private records only starts neither workflow, and one more file starts it", () => {
    const records = ["doc/history/2026/10/28-x/main.md", "HANDOFF.md", "Tools/OMP_Global_Config/HANDOFF.md", "Tools/OMP_Global_Config/doc/history/a.md", "Tools/OMP_Global_Config/memory-sync/memories.jsonl"];
    expect(pushStartsWorkflow(ci, records)).toBe(false);
    expect(pushStartsWorkflow(publish, records)).toBe(false);
    for (const extra of ["Tools/OMP_Global_Config/agent/rules/subagent.md", "lib/rpc-manager.ts", "AGENTS.md"]) {
      expect(pushStartsWorkflow(ci, [...records, extra])).toBe(true);
    }
    for (const extra of ["Tools/OMP_Global_Config/agent/rules/subagent.md", "lib/rpc-manager.ts", "CHANGELOG.md"]) {
      expect(pushStartsWorkflow(publish, [...records, extra])).toBe(true);
    }
  });

  test("private harness files the private job reads still start CI, while the mirror publish skips what it never receives", () => {
    const privateHarness = ["Tools/OMP_Global_Config/agent/config.yml", "Tools/OMP_Global_Config/agent/models.yml", "Tools/OMP_Global_Config/evals/analyze-evals.mjs"];
    for (const path of privateHarness) {
      expect(pushStartsWorkflow(ci, [path])).toBe(true);
      expect(pushStartsWorkflow(publish, [path])).toBe(false);
    }
  });
});

describe("upkeep-reader macOS gating", () => {
  const text = readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8");
  const job = text.slice(text.indexOf("\n  upkeep-reader:"), text.indexOf("\n  harness-linux:"));
  test("the job-level if never reads the matrix context, which GitHub rejects there", () => {
    const condition = job.slice(job.indexOf("    if: >-"), job.indexOf("    strategy:"));
    expect(condition).not.toContain("matrix");
  });
  // Evaluates the workflow's own `if` and matrix expressions for a successful public push.
  const evaluate = (expr, app, reader) => {
    const js = expr.replace(/\s+/g, " ").replace(/!cancelled\(\)/g, "true").replace(/fromJSON\(/g, "JSON.parse(");
    const ctx = { github: { repository: "gim47656-ship-it/CUELO", event_name: "push" }, needs: { scope: { result: "success", outputs: { app, reader } } } };
    return new Function("github", "needs", `return (${js});`)(ctx.github, ctx.needs);
  };
  const jobIf = job.slice(job.indexOf("    if: >-") + "    if: >-".length, job.indexOf("    strategy:")).replace(/^\s*#.*$/gm, "");
  const matrixExpr = /matrix: \$\{\{ (.*) \}\}\n/.exec(job)[1];
  const targets = (app, reader) => (evaluate(jobIf, app, reader) ? evaluate(matrixExpr, app, reader).include.map((e) => e.target) : []);
  test("job and matrix per scope outcome: reader change builds all four, app change Linux only, docs nothing", () => {
    const all = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"];
    expect(targets("false", "true")).toEqual(all);
    expect(targets("false", "false")).toEqual([]);
    expect(targets("true", "false")).toEqual(["linux-x64", "linux-arm64"]);
    expect(targets("true", "true")).toEqual(all);
  });
  test("the job runs when either app or reader is not false", () => {
    expect(job).toContain("needs.scope.outputs.app != 'false' || needs.scope.outputs.reader != 'false'");
  });
  test("the darwin legs leave the matrix only when scope reports reader=false", () => {
    const [skipped, full] = job.match(/'(\{"include":.*?\})'/g).map((m) => JSON.parse(m.slice(1, -1)));
    expect(skipped.include.map((e) => e.target)).toEqual(["linux-x64", "linux-arm64"]);
    expect(full.include.map((e) => e.target)).toEqual(["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"]);
    expect(job).toContain("needs.scope.result == 'success' && needs.scope.outputs.reader == 'false'");
  });
});
