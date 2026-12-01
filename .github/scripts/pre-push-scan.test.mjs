import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { evalsPlan } from "../../bin/ci-local.mjs";
import { scanEvalImports, scanHarness, scanHistoryReads } from "./pre-push-scan.mjs";

const git = `execFileSync("git", ["show", \`\${base}:x\`]);`;
const withSha = `const base = "0123abcd4567";\n${git}\n`;

test("bun:test import in evals is refused with file and line", () => {
  assert.deepEqual(scanEvalImports("evals/a.test.mjs", 'import x from "node:test";\nimport { test } from "bun:test";'),
    ["evals/a.test.mjs:2: bun:test import in a test CI runs with `node --test evals/*.test.mjs`"]);
  assert.deepEqual(scanEvalImports("evals/a.test.mjs", 'import x from "node:test";'), []);
});

test("a git history read of a pinned revision needs an explicit mirror-safe marker", () => {
  const f = "patches/core-x-test.ts";
  assert.match(scanHistoryReads(f, withSha)[0], /^patches\/core-x-test\.ts:2: .*mirror-safe/);
  // an unrelated SKIP or prose anywhere in the file exempts nothing
  assert.equal(scanHistoryReads(f, `${withSha}console.log("SKIP baseline unavailable"); // unavailable on the mirror`).length, 1);
  // marker on the call line, or directly above it, with a reason
  assert.deepEqual(scanHistoryReads(f, `const base = "0123abcd4567";\n// mirror-safe: returns undefined when the object is absent\n${git}\n`), []);
  assert.deepEqual(scanHistoryReads(f, `const base = "0123abcd4567";\n${git} // mirror-safe: caller prints SKIP\n`), []);
  // a marker without a reason, or two lines above, does not count
  assert.equal(scanHistoryReads(f, `const base = "0123abcd4567";\n// mirror-safe:\n${git}\n`).length, 1);
  assert.equal(scanHistoryReads(f, `const base = "0123abcd4567";\n// mirror-safe: x\n\n${git}\n`).length, 1);
  assert.deepEqual(scanHistoryReads(f, 'execFileSync("git", ["status"]); // abcdef12'), []);
});

test("shell-form, short and quoted revisions are caught; HEAD and fixture ids are not", () => {
  const f = "patches/a-test.ts";
  assert.equal(scanHistoryReads(f, 'execSync("git show 0123456789abcdef0123456789abcdef01234567:x")').length, 1);
  assert.equal(scanHistoryReads(f, 'git("show", "abc123:x")').length, 1);
  assert.equal(scanHistoryReads(f, 'git("show", "abcdefa:x")').length, 1);
  assert.deepEqual(scanHistoryReads(f, 'git("show", "HEAD:x"); const id = "abc1234";'), []);
  assert.deepEqual(scanHistoryReads(f, 'execFileSync("git", ["cat-file", "blob", release.blob], { maxBuffer: 16 * 1024 * 1024 })'), []);
});

test("scanHarness walks evals, patches and agent tests", () => {
  const dir = mkdtempSync(join(tmpdir(), "pre-push-scan-"));
  try {
    for (const [rel, text] of [["evals/b.test.mjs", 'import "bun:test";'], ["patches/core-y-test.ts", withSha], ["agent/extensions/tests/z.test.cjs", withSha.replace("\n", " // mirror-safe: tested\n")]]) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
    assert.equal(scanHarness(dir).length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the real harness tree is clean", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  execFileSync(process.execPath, [join(root, ".github/scripts/pre-push-scan.mjs"), join(root, "Tools/OMP_Global_Config")], { stdio: "pipe" });
});

test("bun:test mentioned in a comment is not an import, a line break does not hide one", () => {
  assert.deepEqual(scanEvalImports("evals/a.test.mjs", 'import { test } from "node:test"; // previously: import { test } from "bun:test"'), []);
  assert.equal(scanEvalImports("evals/a.test.mjs", 'import { test } from\n"bun:test";').length, 1);
  assert.deepEqual(scanEvalImports("evals/a.test.mjs", 'import { test } from "node:test"; // was bun:test'), []);
  assert.equal(scanEvalImports("evals/a.test.mjs", "const { test } = require('bun:test');").length, 1);
});

// Rule: an actual git invocation (shell `git ...`, argv with "git", or a git(...) helper) with subcommand
// show|archive|cat-file|log and a 4-40 digit hex revision argument needs a mirror-safe marker.
test("git invocations with a pinned revision are refused in every spelling", () => {
  const f = "patches/a-test.ts";
  for (const code of [
    'execSync("git cat-file -p abcd1234")',
    'execSync("git -C dir show abcdef0:file")',
    'execFileSync("git", [\n  "-C", dir,\n  "show",\n  "abcd:x",\n]);',
    'Bun.spawnSync(["git", "show", "abcd"])',
    'git("show", "abc123:x")',
    'execFileSync("git", ["log", "-n", "5", "0123abc..HEAD"])',
  ]) assert.equal(scanHistoryReads(f, code).length, 1, code);
});

test("comments, unrelated calls and non-revision git arguments are not refused", () => {
  const f = "patches/a-test.ts";
  for (const code of [
    "// git show abc1234 used to run here",
    " * git cat-file -p abcd1234",
    'render("show", "deadbeef")',
    'git("show", "HEAD:x")',
    'git("log", "--oneline", "-n", "5")',
    'execFileSync("git", ["cat-file", "blob", release.blob])',
    'console.log("see git show abc1234")',
    'execSync("git status")',
  ]) assert.deepEqual(scanHistoryReads(f, code), [], code);
});

test("a mirror-safe marker counts only on the line where the call starts or the line above", () => {
  const f = "patches/a-test.ts";
  assert.deepEqual(scanHistoryReads(f, '// mirror-safe: returns undefined without the object\nexecFileSync("git", [\n "show",\n "abcd1234",\n]);'), []);
  assert.deepEqual(scanHistoryReads(f, 'execFileSync("git", [ // mirror-safe: caller prints SKIP\n "show",\n "abcd1234",\n]);'), []);
  // not on a trailing argument line, not below, not two lines above
  assert.equal(scanHistoryReads(f, 'execFileSync("git", [\n "show",\n "abcd1234", // mirror-safe: late\n]);').length, 1);
  assert.equal(scanHistoryReads(f, 'execFileSync("git", [\n "show",\n "abcd1234",\n]);\n// mirror-safe: too late').length, 1);
  assert.equal(scanHistoryReads(f, '// mirror-safe: too early\n\nexecFileSync("git", ["show", "abcd1234"]);').length, 1);
  // the refusal names file:line and how to proceed
  assert.match(scanHistoryReads(f, 'execFileSync("git", ["show", "abcd1234"]);')[0], /^patches\/a-test\.ts:1: .*add `\/\/ mirror-safe: <reason>` above the call; otherwise guard the test/);
});

test("values of git options are not revisions, in both directions", () => {
  const f = "patches/a-test.ts";
  for (const code of [
    'execFileSync("git", ["log", "--grep", "deadbeef"])',
    'execFileSync("git", ["log", "--author", "cafe1234", "--since", "abcd1234"])',
    'execSync("git log --format deadbeef -n 5")',
  ]) assert.deepEqual(scanHistoryReads(f, code), [], code);
  assert.equal(scanHistoryReads(f, 'execFileSync("git", ["log", "--grep", "deadbeef", "abcd1234"])').length, 1);
  assert.equal(scanHistoryReads(f, 'execFileSync("git", ["log", "-n", "5", "deadbeef..HEAD"])').length, 1);
});

test("only an executed git command is examined, not a string that merely contains one", () => {
  const f = "patches/a-test.ts";
  for (const code of [
    'assert.equal(message, "git show deadbeef:x")',
    'throw new Error("run git cat-file -p abcd1234 by hand")',
    'const hint = `git show deadbeef:x`;',
    'render("show", "deadbeef")',
  ]) assert.deepEqual(scanHistoryReads(f, code), [], code);
  for (const code of ['execSync("git show deadbeef:x")', 'execSync(`git cat-file -p abcd1234`)', 'await $`git log abcd1234`']) {
    assert.equal(scanHistoryReads(f, code).length, 1, code);
  }
});

test("a dynamic import of bun:test is refused, also after await; a trailing comment about it is not", () => {
  assert.equal(scanEvalImports("evals/a.test.mjs", 'const { test } = await import("bun:test");').length, 1);
  assert.equal(scanEvalImports("evals/a.test.mjs", 'await import( \'bun:test\' );').length, 1);
  assert.deepEqual(scanEvalImports("evals/a.test.mjs", 'const x = 1; // was await import("bun:test")'), []);
});

test("evals plan: files run, an empty list skips on the mirror and fails on a private checkout", () => {
  assert.deepEqual(evalsPlan(["evals/a.test.mjs"], true), { action: "run", files: ["evals/a.test.mjs"] });
  assert.deepEqual(evalsPlan(["evals/a.test.mjs"], false), { action: "run", files: ["evals/a.test.mjs"] });
  assert.equal(evalsPlan([], false).action, "skip");
  assert.equal(evalsPlan([], true).action, "fail");
});

test("comments, line or block, mentioning an import or a git read never block", () => {
  assert.deepEqual(scanEvalImports("evals/a.test.mjs", '// import("bun:test") was removed\n/* const t = await import("bun:test");\n   import { test } from "bun:test"; */\nimport { test } from "node:test";'), []);
  assert.equal(scanEvalImports("evals/a.test.mjs", '/* old */ import { test } from "bun:test";').length, 1);
  assert.deepEqual(scanHistoryReads("patches/a-test.ts", '/* execSync("git show abcd1234") */\n// execSync("git show abcd1234")'), []);
});
