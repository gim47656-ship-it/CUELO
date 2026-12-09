import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "bun:test";
import tree from "./core-fork-tree.js";

const { packageDigests, treeDigest, verifyTrees } = tree;
const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "core-fork-tree.js");
const applyNotices = join(here, "..", "Tools", "OMP_Global_Config", "patches", "apply-notices.mjs");
const names = ["pi-ai", "pi-coding-agent"];
const notice = "src/prompts/system/workflow-notice.md";
const scratch = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Two small packages shaped like an unpacked build; `order` only changes the order files are written in. */
function packages(order = 1) {
  const root = mkdtempSync(join(tmpdir(), "cuelo-core-fork-tree-"));
  scratch.push(root);
  const files = [
    ["pi-ai/package.json", '{"name":"@oh-my-pi/pi-ai"}'],
    ["pi-ai/src/index.ts", "export const a = 1;\n"],
    ["pi-ai/src/auth/store.ts", "export const b = 2;\n"],
    [`pi-ai/${notice}`, "same path as a prepared file, in a package that has none\n"],
    ["pi-coding-agent/package.json", '{"name":"@oh-my-pi/pi-coding-agent"}'],
    ["pi-coding-agent/src/sdk.ts", "export const c = 3;\n"],
    ["pi-coding-agent/src/prompts/system/ultrathink-notice.md", "<system-notice>u</system-notice>\n"],
    ["pi-coding-agent/src/prompts/system/orchestrate-notice.md", "<system-notice>o</system-notice>\n"],
    [`pi-coding-agent/${notice}`, "<system-notice>w</system-notice>\n"],
  ];
  for (const [file, text] of order === 1 ? files : files.toReversed()) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  symlinkSync("index.ts", join(root, "pi-ai/src/main.ts"));
  return root;
}

test("an installed copy of the same build matches, whatever the installer added around it", () => {
  const expected = packageDigests(packages(1), names);
  const installed = packages(2);
  mkdirSync(join(installed, "pi-ai/node_modules/dep"), { recursive: true });
  writeFileSync(join(installed, "pi-ai/node_modules/dep/index.js"), "nested dependency");
  writeFileSync(join(installed, "pi-ai/.bun-tag"), "sha512-abc");
  assert.deepEqual(verifyTrees(installed, expected), []);
  assert.equal(expected["pi-ai"].files, 5);
});

test("each kind of damage to an installed package is reported for that package only", () => {
  const expected = packageDigests(packages(), names);
  const damage = {
    "a changed file": (root) => writeFileSync(join(root, "pi-ai/src/index.ts"), "export const a = 1;\n// extra\n"),
    "a deleted file": (root) => rmSync(join(root, "pi-ai/src/auth/store.ts")),
    "an added file": (root) => writeFileSync(join(root, "pi-ai/src/added.ts"), ""),
    "a moved file": (root) => renameSync(join(root, "pi-ai/src/auth/store.ts"), join(root, "pi-ai/src/store.ts")),
    "a link pointing elsewhere": (root) => {
      rmSync(join(root, "pi-ai/src/main.ts"));
      symlinkSync("auth/store.ts", join(root, "pi-ai/src/main.ts"));
    },
    "a node_modules folder below the top level": (root) => {
      mkdirSync(join(root, "pi-ai/src/node_modules"));
      writeFileSync(join(root, "pi-ai/src/node_modules/x.js"), "");
    },
    "a .bun-tag below the top level": (root) => writeFileSync(join(root, "pi-ai/src/.bun-tag"), ""),
    "a top-level folder named .bun-tag": (root) => {
      mkdirSync(join(root, "pi-ai/.bun-tag"));
      writeFileSync(join(root, "pi-ai/.bun-tag/extra.js"), "");
    },
    "a top-level file named node_modules": (root) => writeFileSync(join(root, "pi-ai/node_modules"), ""),
    "a file at a prepared path of another package": (root) => writeFileSync(join(root, `pi-ai/${notice}`), "changed\n"),
  };
  for (const [what, apply] of Object.entries(damage)) {
    const installed = packages();
    apply(installed);
    const problems = verifyTrees(installed, expected);
    assert.equal(problems.length, 1, what);
    assert.match(problems[0], /^pi-ai: installed files differ from the declared build/, what);
  }
});

test("CUELO's notice preparation keeps a package matching; a change outside its block does not", () => {
  const expected = packageDigests(packages(), names);
  const installed = packages();
  const sdk = join(installed, "pi-coding-agent");
  const prepare = (...args) => spawnSync(process.execPath, [applyNotices, ...args], {
    encoding: "utf8", env: { ...process.env, OMP_CORE_PATCH_TARGET: sdk },
  });

  const applied = prepare();
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  assert.match(readFileSync(join(sdk, notice), "utf8"), /omp-global-config:notice-begin/);
  assert.deepEqual(verifyTrees(installed, expected), []);
  assert.equal(prepare("--revert").status, 0);
  assert.deepEqual(verifyTrees(installed, expected), []);

  prepare();
  writeFileSync(join(sdk, notice), readFileSync(join(sdk, notice), "utf8").replace("<system-notice>w", "<system-notice>other text"));
  assert.deepEqual(verifyTrees(installed, expected), [
    "pi-coding-agent: installed files differ from the declared build (5 files installed, 5 declared)",
  ]);
});

test("a missing package, a missing prepared file and an undeclared package are each reported", () => {
  const expected = packageDigests(packages(), names);
  const installed = packages();
  rmSync(join(installed, `pi-coding-agent/${notice}`));
  rmSync(join(installed, "pi-ai"), { recursive: true });
  assert.deepEqual(verifyTrees(installed, expected), [
    "pi-ai: cannot read the installed package (ENOENT)",
    "pi-coding-agent: installed files differ from the declared build (4 files installed, 5 declared)",
  ]);

  const complete = packages();
  assert.deepEqual(verifyTrees(complete, {}), ["no package is declared"]);
  assert.deepEqual(verifyTrees(complete, { "pi-ai": expected["pi-ai"] }, names), [
    "pi-coding-agent: no digest is declared for this package",
  ]);
});

test("the digest format is fixed: records are JSON arrays sorted as text, hashed as UTF-8", () => {
  const dir = mkdtempSync(join(tmpdir(), "cuelo-core-fork-tree-"));
  scratch.push(dir);
  mkdirSync(join(dir, "dir"));
  writeFileSync(join(dir, "a.txt"), "hello\n");
  writeFileSync(join(dir, "dir/ö.txt"), "x");
  symlinkSync("a\nb", join(dir, "l"));
  writeFileSync(join(dir, "n.md"), "A\n\n<!-- omp-global-config:notice-begin -->\nB\n<!-- omp-global-config:notice-end -->\n</system-notice>\n");
  // Computed outside this module: sha256 of the four lines
  //   ["F","a.txt",sha256("hello\n")] ["F","dir/ö.txt",sha256("x")] ["L","l","610a62"] ["P","n.md",sha256("A</system-notice>")]
  // joined by a line feed; the link target is the hex of its bytes.
  assert.deepEqual(treeDigest(dir, { prepared: ["n.md"] }), {
    digest: "sha256:db101d18bec10935a0dec24849912f6b51774e5c6a467f57e75154c896706a1f",
    files: 4,
  });
});

test("a link target or a prepared file that differs only in bytes that are not UTF-8 text changes the digest", () => {
  const variant = (fill) => {
    const dir = mkdtempSync(join(tmpdir(), "cuelo-core-fork-tree-"));
    scratch.push(dir);
    fill(dir);
    return treeDigest(dir, { prepared: ["n.md"] }).digest;
  };
  const replacementCharacter = Buffer.from("\ufffd", "utf8");
  const invalidByte = Buffer.from([0xff]);
  assert.notEqual(
    variant((dir) => symlinkSync(invalidByte, join(dir, "l"))),
    variant((dir) => symlinkSync(replacementCharacter, join(dir, "l"))),
  );
  assert.notEqual(
    variant((dir) => writeFileSync(join(dir, "n.md"), invalidByte)),
    variant((dir) => writeFileSync(join(dir, "n.md"), replacementCharacter)),
  );
});

test("the command line writes a list that verify accepts, and exits 1 naming a damaged package", () => {
  const built = packages();
  const list = join(built, "expected.json");
  const digest = spawnSync(process.execPath, [script, "digest", built, ...names], { encoding: "utf8" });
  assert.equal(digest.status, 0, digest.stderr);
  writeFileSync(list, digest.stdout);

  const installed = packages(2);
  const ok = spawnSync(process.execPath, [script, "verify", installed, list], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);

  rmSync(join(installed, "pi-coding-agent/src/sdk.ts"));
  const bad = spawnSync(process.execPath, [script, "verify", installed, list], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /pi-coding-agent: installed files differ/);
  assert.doesNotMatch(bad.stderr, /pi-ai:/);
  assert.equal(spawnSync(process.execPath, [script, "verify", installed], { encoding: "utf8" }).status, 2);
  const partial = spawnSync(process.execPath, [script, "verify", packages(), list, "pi-utils"], { encoding: "utf8" });
  assert.equal(partial.status, 1);
  assert.match(partial.stderr, /pi-utils: no digest is declared/);
});
