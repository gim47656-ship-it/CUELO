import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import YAML from "yaml";
import {
  bunPath,
  createProfileConfig,
  checkHealth,
  dropInTreeBunCache,
  portEnv,
  servicePorts,
  SERVICES,
  copyHarness,
  listHarnessFiles,
  harnessEntries,
  harnessRoles,
  parseArgs,
  resolveProfile,
  HARNESS_MANIFEST,
  readHarnessManifest,
  recordHarnessInstall,
  diffHarness,
  writeHarnessManifest,
  updateHarness,
  PROFILE_DEFAULTS,
} from "./install.mjs";

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `cuelo-install-${name}-`));
}

function write(root, relative, text) {
  fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
  fs.writeFileSync(path.join(root, relative), text);
}

test("setup refuses a Bun older than the minimum before it builds anything", { skip: process.platform === "win32" }, () => {
  const dir = tempDir("bun");
  const fake = (version) => {
    const file = path.join(dir, `bun-${version}`);
    fs.writeFileSync(file, `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
    return file;
  };
  const old = fake("1.4.2");
  assert.throws(() => bunPath({ ...process.env, CUELO_BUN: old }), /requires Bun 1\.4\.4 or newer[\s\S]*Current Bun version: 1\.4\.2/);
  const current = fake("1.4.4");
  assert.equal(bunPath({ ...process.env, CUELO_BUN: current }), current);
});

test("source setup prepares the SDK, builds, then only checks it, and a failed check stops before the profile is written", { skip: process.platform === "win32" }, () => {
  const dir = tempDir("source-setup");
  try {
    const repo = import.meta.dirname;
    const log = path.join(dir, "calls.log");
    const tree = path.join(dir, "tree");
    const home = path.join(dir, "home");
    write(tree, "bun.lock", "");
    write(tree, "app/layout.tsx", "");
    fs.copyFileSync(path.join(repo, "install.mjs"), path.join(tree, "install.mjs"));
    const policy = "lib/harness-contracts/retired-providers.mjs";
    write(tree, policy, fs.readFileSync(path.join(repo, policy)));
    fs.mkdirSync(path.join(tree, "bin"));
    fs.copyFileSync(path.join(repo, "bin/runtime.js"), path.join(tree, "bin/runtime.js"));
    write(tree, "bin/prepare-runtime.js", `require("node:fs").appendFileSync(${JSON.stringify(log)}, "prepare " + process.argv.slice(2).join(" ") + "\\n");\nprocess.exit(process.argv[2] === "--check" ? 1 : 0);\n`);
    const bun = path.join(dir, "bun");
    fs.writeFileSync(bun, `#!/bin/sh\nif [ "$1" = --version ]; then echo 1.4.4; else echo "bun $*" >> ${JSON.stringify(log)}; fi\n`, { mode: 0o755 });
    const result = spawnSync("node", [path.join(tree, "install.mjs"), "setup", "--home", home], { encoding: "utf8", env: { ...process.env, CUELO_BUN: bun } });
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n"),
      ["bun install --frozen-lockfile --backend=copyfile", "prepare --source", "bun run build", "prepare --check"]);
    assert.equal(fs.existsSync(home), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the in-tree bun cache is removed, but a cache reached through a link is left alone", () => {
  const tree = tempDir("tree");
  const outside = tempDir("outside");
  try {
    write(tree, "own/.bun/install/cache/pkg/index.js", "stale\n");
    write(tree, "own/.bun/keep.txt", "keep\n");
    dropInTreeBunCache(path.join(tree, "own"));
    assert.equal(fs.existsSync(path.join(tree, "own/.bun/install/cache")), false);
    assert.equal(fs.readFileSync(path.join(tree, "own/.bun/keep.txt"), "utf8"), "keep\n");

    // A user who moved `.bun` (or `install`) out with a link points it at a shared cache.
    write(outside, "install/cache/pkg/index.js", "shared\n");
    for (const [link, target] of [[".bun", outside], [".bun/install", path.join(outside, "install")]]) {
      const home = path.join(tree, `linked-${link.replace(/\W/g, "")}`);
      fs.mkdirSync(path.dirname(path.join(home, link)), { recursive: true });
      fs.symlinkSync(target, path.join(home, link), "junction");
      dropInTreeBunCache(home);
      assert.equal(fs.readFileSync(path.join(outside, "install/cache/pkg/index.js"), "utf8"), "shared\n", link);
    }
  } finally {
    fs.rmSync(tree, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("harness copy adds only the listed public files and keeps every existing profile file", () => {
  const source = tempDir("source");
  const agentDir = tempDir("profile");
  try {
    write(source, "AGENTS.md", "public agents\n");
    write(source, "rules/subagent.md", "public rule\n");
    write(source, "extensions/voice.ts", "export default () => {};\n");
    write(source, "extensions/tests/voice.test.ts", "test\n");
    write(source, "extensions/guard/index.test.ts", "test\n");
    write(source, "config.yml", "personal\n");
    write(source, "models.yml", "personal\n");
    write(source, "skills/private/SKILL.md", "personal\n");
    write(agentDir, "rules/subagent.md", "the user's own edit\n");
    write(agentDir, "config.yml", "the user's config\n");

    const entries = harnessEntries([
      "bin",
      "Tools/OMP_Global_Config/agent/AGENTS.md",
      "Tools/OMP_Global_Config/agent/rules",
      "Tools/OMP_Global_Config/agent/extensions",
      "!Tools/OMP_Global_Config/agent/**/tests",
    ]);
    const report = copyHarness(source, agentDir, entries);

    assert.deepEqual(report.created.map((file) => file.replaceAll("\\", "/")).sort(), ["AGENTS.md", "extensions/voice.ts"]);
    assert.deepEqual(report.kept.map((file) => file.replaceAll("\\", "/")), ["rules/subagent.md"]);
    assert.equal(fs.readFileSync(path.join(agentDir, "rules", "subagent.md"), "utf8"), "the user's own edit\n");
    assert.equal(fs.readFileSync(path.join(agentDir, "config.yml"), "utf8"), "the user's config\n");
    for (const absent of ["models.yml", "skills", path.join("extensions", "tests"), path.join("extensions", "guard")]) {
      assert.equal(fs.existsSync(path.join(agentDir, absent)), false, absent);
    }
  } finally {
    fs.rmSync(source, { recursive: true, force: true });
    fs.rmSync(agentDir, { recursive: true, force: true });
  }
});

function harnessFixture() {
  const source = tempDir("source");
  const agentDir = tempDir("profile");
  write(source, "AGENTS.md", "agents v1\n");
  write(source, "rules/a.md", "rule a v1\n");
  write(source, "rules/b.md", "rule b v1\n");
  write(source, "extensions/x.ts", "x v1\n");
  write(source, "extensions/tests/x.test.ts", "test\n");
  const entries = ["AGENTS.md", "rules", "extensions"];
  const status = () => Object.fromEntries(diffHarness(source, agentDir, entries).files.map((file) => [file.path, file.status]));
  const cleanup = () => {
    fs.rmSync(source, { recursive: true, force: true });
    fs.rmSync(agentDir, { recursive: true, force: true });
  };
  return { source, agentDir, entries, status, cleanup };
}

test("setup records the hash of what it copied and nothing for files that already existed", () => {
  const { source, agentDir, entries, cleanup } = harnessFixture();
  try {
    write(agentDir, "rules/b.md", "the user's own b\n");
    recordHarnessInstall(agentDir, copyHarness(source, agentDir, entries), "1.0.0");
    const manifest = JSON.parse(fs.readFileSync(path.join(agentDir, HARNESS_MANIFEST), "utf8"));
    const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");
    assert.equal(manifest.cuelo, "1.0.0");
    assert.deepEqual(manifest.files, {
      "AGENTS.md": sha("agents v1\n"),
      "extensions/x.ts": sha("x v1\n"),
      "rules/a.md": sha("rule a v1\n"),
      "rules/b.md": null,
    });

    // A second setup keeps the record of a file it still did not write.
    recordHarnessInstall(agentDir, copyHarness(source, agentDir, entries), "1.0.1");
    assert.equal(readHarnessManifest(agentDir).files["rules/a.md"], sha("rule a v1\n"));
    assert.equal(readHarnessManifest(agentDir).files["rules/b.md"], null);
  } finally {
    cleanup();
  }
});

test("harness-diff tells an older unmodified file from a user edit, a missing file and an unrecorded one", () => {
  const { source, agentDir, entries, status, cleanup } = harnessFixture();
  try {
    recordHarnessInstall(agentDir, copyHarness(source, agentDir, entries), "1.0.0");
    assert.deepEqual(Object.values(status()), ["identical", "identical", "identical", "identical"]);

    write(source, "AGENTS.md", "agents v2\n");          // distribution changed, profile untouched
    write(source, "rules/a.md", "rule a v2\n");         // distribution changed and the user edited it
    write(agentDir, "rules/a.md", "my rule a\n");
    write(agentDir, "rules/b.md", "my rule b\n");       // user edited, distribution unchanged
    fs.rmSync(path.join(agentDir, "extensions", "x.ts")); // deleted
    assert.deepEqual(status(), {
      "AGENTS.md": "update-available",
      "extensions/x.ts": "missing",
      "rules/a.md": "user-modified",
      "rules/b.md": "user-modified",
    });

    fs.rmSync(path.join(agentDir, HARNESS_MANIFEST));    // a profile from before the record existed
    assert.deepEqual(status(), {
      "AGENTS.md": "untracked",
      "extensions/x.ts": "missing",
      "rules/a.md": "untracked",
      "rules/b.md": "untracked",
    });
  } finally {
    cleanup();
  }
});

test("harness-update backs up and replaces only unmodified older files, adds missing ones, and never touches the rest or config.yml", () => {
  const { source, agentDir, entries, status, cleanup } = harnessFixture();
  try {
    recordHarnessInstall(agentDir, copyHarness(source, agentDir, entries), "1.0.0");
    write(agentDir, "config.yml", "my config\n");
    write(source, "AGENTS.md", "agents v2\n");
    write(source, "rules/a.md", "rule a v2\n");
    write(agentDir, "rules/a.md", "my rule a\n");
    write(source, "extensions/x.ts", "x v2\n");
    fs.rmSync(path.join(agentDir, "rules", "b.md"));

    const dry = updateHarness(source, agentDir, entries, "2.0.0", { dryRun: true });
    assert.deepEqual([dry.updated, dry.added, dry.skipped["user-modified"], dry.backupDir], [["AGENTS.md", "extensions/x.ts"], ["rules/b.md"], ["rules/a.md"], null]);
    assert.equal(fs.readFileSync(path.join(agentDir, "AGENTS.md"), "utf8"), "agents v1\n");
    assert.equal(fs.existsSync(path.join(agentDir, "rules", "b.md")), false);
    assert.equal(fs.existsSync(path.join(agentDir, ".cuelo-harness-backup")), false);
    assert.equal(readHarnessManifest(agentDir).cuelo, "1.0.0");

    const report = updateHarness(source, agentDir, entries, "2.0.0");
    assert.deepEqual([report.updated, report.added], [["AGENTS.md", "extensions/x.ts"], ["rules/b.md"]]);
    const read = (rel) => fs.readFileSync(path.join(agentDir, rel), "utf8");
    assert.equal(read("AGENTS.md"), "agents v2\n");
    assert.equal(read("extensions/x.ts"), "x v2\n");
    assert.equal(read("rules/b.md"), "rule b v1\n");
    assert.equal(read("rules/a.md"), "my rule a\n");
    assert.equal(read("config.yml"), "my config\n");
    assert.equal(fs.readFileSync(path.join(report.backupDir, "AGENTS.md"), "utf8"), "agents v1\n");
    assert.equal(fs.readFileSync(path.join(report.backupDir, "extensions", "x.ts"), "utf8"), "x v1\n");
    assert.equal(fs.existsSync(path.join(report.backupDir, "rules")), false);
    assert.equal(readHarnessManifest(agentDir).cuelo, "2.0.0");

    // Afterwards the written files are identical and a later distribution change is offered again; the user's file stays theirs.
    assert.deepEqual(status(), { "AGENTS.md": "identical", "extensions/x.ts": "identical", "rules/a.md": "user-modified", "rules/b.md": "identical" });
    write(source, "rules/b.md", "rule b v2\n");
    assert.equal(status()["rules/b.md"], "update-available");
  } finally {
    cleanup();
  }
});

test("harness-update leaves a linked profile file and an unreadable record alone", () => {
  const { source, agentDir, entries, status, cleanup } = harnessFixture();
  const outside = tempDir("outside");
  try {
    recordHarnessInstall(agentDir, copyHarness(source, agentDir, entries), "1.0.0");
    write(source, "AGENTS.md", "agents v2\n");
    write(outside, "agents.md", "linked elsewhere\n");
    fs.rmSync(path.join(agentDir, "AGENTS.md"));
    fs.symlinkSync(path.join(outside, "agents.md"), path.join(agentDir, "AGENTS.md"));
    assert.equal(status()["AGENTS.md"], "untracked");
    updateHarness(source, agentDir, entries, "2.0.0");
    assert.equal(fs.readFileSync(path.join(outside, "agents.md"), "utf8"), "linked elsewhere\n");

    fs.writeFileSync(path.join(agentDir, HARNESS_MANIFEST), "{broken");
    assert.throws(() => updateHarness(source, agentDir, entries, "2.0.0"), /not readable/);
    assert.equal(fs.readFileSync(path.join(agentDir, HARNESS_MANIFEST), "utf8"), "{broken");
  } finally {
    cleanup();
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("a linked folder inside the profile is never written through, even for a tracked or missing file under it", () => {
  const { source, agentDir, entries, status, cleanup } = harnessFixture();
  const outside = tempDir("devrepo");
  try {
    recordHarnessInstall(agentDir, copyHarness(source, agentDir, entries), "1.0.0");
    // The user points extensions/ at a checkout of their own.
    fs.cpSync(path.join(agentDir, "extensions"), path.join(outside, "extensions"), { recursive: true });
    fs.rmSync(path.join(agentDir, "extensions"), { recursive: true });
    fs.symlinkSync(path.join(outside, "extensions"), path.join(agentDir, "extensions"));
    write(source, "extensions/x.ts", "x v2\n");   // tracked, unmodified, newer distribution
    write(source, "extensions/y.ts", "y v1\n");   // missing
    assert.deepEqual([status()["extensions/x.ts"], status()["extensions/y.ts"]], ["untracked", "untracked"]);

    const report = updateHarness(source, agentDir, entries, "2.0.0");
    assert.deepEqual(report.skipped.untracked, ["extensions/x.ts", "extensions/y.ts"]);
    assert.equal(fs.readFileSync(path.join(outside, "extensions", "x.ts"), "utf8"), "x v1\n");
    assert.equal(fs.existsSync(path.join(outside, "extensions", "y.ts")), false);
    assert.equal(fs.existsSync(path.join(agentDir, ".cuelo-harness-backup")), false);
    // The record of the skipped tracked file survives, so it is offered again once the link is gone.
    assert.notEqual(readHarnessManifest(agentDir).files["extensions/x.ts"], null);
  } finally {
    cleanup();
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("a linked backup folder stops the overwrite: nothing is written outside and the file keeps its bytes", () => {
  const { source, agentDir, entries, cleanup } = harnessFixture();
  const outside = tempDir("backups");
  const now = new Date("2026-10-25T00:00:00.000Z");
  const stamp = "2026-10-25T00-00-00-000Z";
  try {
    recordHarnessInstall(agentDir, copyHarness(source, agentDir, entries), "1.0.0");
    write(source, "AGENTS.md", "agents v2\n");
    for (const link of [".cuelo-harness-backup", `.cuelo-harness-backup/${stamp}`]) {
      fs.rmSync(path.join(agentDir, ".cuelo-harness-backup"), { recursive: true, force: true });
      if (link.includes("/")) fs.mkdirSync(path.join(agentDir, ".cuelo-harness-backup"));
      fs.symlinkSync(outside, path.join(agentDir, link));
      const report = updateHarness(source, agentDir, entries, "2.0.0", { now });
      assert.deepEqual([report.updated, report.skipped["backup-unsafe"], report.backupDir], [[], ["AGENTS.md"], null], link);
      assert.equal(fs.readFileSync(path.join(agentDir, "AGENTS.md"), "utf8"), "agents v1\n", link);
      assert.deepEqual(fs.readdirSync(outside), [], link);
    }
  } finally {
    cleanup();
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("setup leaves an unreadable install record byte for byte as it was", () => {
  const { source, agentDir, entries, cleanup } = harnessFixture();
  try {
    write(agentDir, HARNESS_MANIFEST, "{broken");
    const result = recordHarnessInstall(agentDir, copyHarness(source, agentDir, entries), "2.0.0");
    assert.match(result.skipped, /not readable/);
    assert.equal(fs.readFileSync(path.join(agentDir, HARNESS_MANIFEST), "utf8"), "{broken");
    assert.deepEqual(fs.readdirSync(agentDir).filter((name) => name.endsWith(".tmp")), []);
  } finally {
    cleanup();
  }
});

test("harness-update re-checks a file right before it writes: an edit or a new file made after the plan survives", () => {
  const { source, agentDir, entries, cleanup } = harnessFixture();
  const realRead = fs.readFileSync;
  const realCopy = fs.copyFileSync;
  try {
    recordHarnessInstall(agentDir, copyHarness(source, agentDir, entries), "1.0.0");
    write(source, "AGENTS.md", "agents v2\n");
    write(source, "rules/b.md", "rule b v2\n");
    fs.rmSync(path.join(agentDir, "rules", "b.md"));
    const agents = path.join(agentDir, "AGENTS.md");
    const b = path.join(agentDir, "rules", "b.md");

    // The user saves AGENTS.md right after the plan read it, and creates rules/b.md right before the add.
    let planReads = 0;
    fs.readFileSync = (file, ...rest) => {
      const bytes = realRead(file, ...rest);
      if (file === agents && ++planReads === 1) fs.writeFileSync(agents, "my agents\n");
      return bytes;
    };
    fs.copyFileSync = (from, to, ...rest) => {
      if (to === b) fs.writeFileSync(b, "my b\n");
      return realCopy(from, to, ...rest);
    };
    const report = updateHarness(source, agentDir, entries, "2.0.0");
    fs.readFileSync = realRead;
    fs.copyFileSync = realCopy;

    assert.deepEqual([report.updated, report.added], [[], []]);
    assert.deepEqual([report.skipped["user-modified"], report.skipped.untracked], [["AGENTS.md"], ["rules/b.md"]]);
    assert.equal(realRead(agents, "utf8"), "my agents\n");
    assert.equal(realRead(b, "utf8"), "my b\n");
    assert.equal(fs.existsSync(path.join(agentDir, ".cuelo-harness-backup")), false);
  } finally {
    fs.readFileSync = realRead;
    fs.copyFileSync = realCopy;
    cleanup();
  }
});

test("harness-update that fails part-way puts back what it already wrote and keeps the old record", () => {
  const { source, agentDir, entries, status, cleanup } = harnessFixture();
  const realCopy = fs.copyFileSync;
  try {
    recordHarnessInstall(agentDir, copyHarness(source, agentDir, entries), "1.0.0");
    const recordBefore = fs.readFileSync(path.join(agentDir, HARNESS_MANIFEST), "utf8");
    write(source, "AGENTS.md", "agents v2\n");
    write(source, "extensions/x.ts", "x v2\n");
    write(source, "rules/b.md", "rule b v2\n");
    fs.rmSync(path.join(agentDir, "rules", "b.md"));
    const b = path.join(agentDir, "rules", "b.md");
    // The disk fills up while the last file is being added: two overwrites are already done.
    fs.copyFileSync = (from, to, ...rest) => {
      if (to !== b) return realCopy(from, to, ...rest);
      fs.writeFileSync(b, "rule");
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    };
    assert.throws(() => updateHarness(source, agentDir, entries, "2.0.0", { now: new Date("2026-11-05T00:00:00.000Z") }), /ENOSPC/);
    fs.copyFileSync = realCopy;

    const read = (rel) => fs.readFileSync(path.join(agentDir, rel), "utf8");
    assert.deepEqual([read("AGENTS.md"), read("extensions/x.ts"), fs.existsSync(b)], ["agents v1\n", "x v1\n", false]);
    assert.equal(read(HARNESS_MANIFEST), recordBefore);
    // The next run sees the same plan as before the failure and completes it.
    assert.deepEqual(status(), { "AGENTS.md": "update-available", "extensions/x.ts": "update-available", "rules/a.md": "identical", "rules/b.md": "missing" });
    const report = updateHarness(source, agentDir, entries, "2.0.0", { now: new Date("2026-11-05T00:00:01.000Z") });
    assert.deepEqual([report.updated, report.added], [["AGENTS.md", "extensions/x.ts"], ["rules/b.md"]]);
  } finally {
    fs.copyFileSync = realCopy;
    cleanup();
  }
});

test("the rollback of a failed harness-update leaves a file the user saved or linked meanwhile alone", () => {
  const realCopy = fs.copyFileSync;
  // A truncation to the start of the new bytes is still the user's edit, not a cut-short copy.
  const saved = { edit: "my agents\n", truncate: "agents" };
  for (const change of ["edit", "truncate", "link"]) {
    const { source, agentDir, entries, cleanup } = harnessFixture();
    const outside = tempDir("rollback-outside");
    try {
      recordHarnessInstall(agentDir, copyHarness(source, agentDir, entries), "1.0.0");
      write(source, "AGENTS.md", "agents v2\n");
      write(source, "extensions/x.ts", "x v2\n");
      const agents = path.join(agentDir, "AGENTS.md");
      write(outside, "mine.md", "outside data\n");
      // AGENTS.md is already replaced when the user saves it (or swaps in a link), then the next copy fails.
      fs.copyFileSync = (from, to, ...rest) => {
        if (to !== path.join(agentDir, "extensions", "x.ts")) return realCopy(from, to, ...rest);
        if (saved[change] !== undefined) fs.writeFileSync(agents, saved[change]);
        else {
          fs.rmSync(agents);
          fs.symlinkSync(path.join(outside, "mine.md"), agents);
        }
        throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      };
      assert.throws(() => updateHarness(source, agentDir, entries, "2.0.0"), /EIO.*not put back: AGENTS\.md/, change);
      fs.copyFileSync = realCopy;
      assert.equal(fs.readFileSync(path.join(outside, "mine.md"), "utf8"), "outside data\n", change);
      assert.equal(fs.readFileSync(agents, "utf8"), saved[change] ?? "outside data\n", change);
      assert.equal(fs.readFileSync(path.join(agentDir, "extensions", "x.ts"), "utf8"), "x v1\n", change);
    } finally {
      fs.copyFileSync = realCopy;
      cleanup();
      fs.rmSync(outside, { recursive: true, force: true });
    }
  }
});

// A fixture where `extensions/old.ts` was distributed and installed, then dropped from the distribution.
function retiredFixture() {
  const fixture = harnessFixture();
  const { source, agentDir, entries } = fixture;
  write(source, "extensions/old.ts", "old v1\n");
  write(source, "extensions/pre.ts", "dist pre\n");
  write(source, "rules/mod.md", "mod v1\n");
  write(agentDir, "extensions/pre.ts", "my pre\n");
  recordHarnessInstall(agentDir, copyHarness(source, agentDir, entries), "1.0.0");
  for (const rel of ["extensions/old.ts", "extensions/pre.ts", "rules/mod.md"]) fs.rmSync(path.join(source, rel));
  write(agentDir, "rules/mod.md", "my mod\n");
  write(agentDir, "extensions/mine.ts", "mine\n");
  return fixture;
}

test("harness-update backs up and removes a retired file it installed and leaves every other file alone", () => {
  const { source, agentDir, entries, cleanup } = retiredFixture();
  try {
    const exists = (rel) => fs.existsSync(path.join(agentDir, rel));
    const recordBefore = fs.readFileSync(path.join(agentDir, HARNESS_MANIFEST), "utf8");
    assert.deepEqual(diffHarness(source, agentDir, entries).retired.map(({ path: rel, status }) => [rel, status]), [["extensions/old.ts", "retired"], ["rules/mod.md", "user-modified"]]);

    const dry = updateHarness(source, agentDir, entries, "2.0.0", { dryRun: true });
    assert.deepEqual([dry.removed, dry.backupDir, dry.skipped["user-modified"]], [["extensions/old.ts"], null, ["rules/mod.md"]]);
    assert.equal(exists("extensions/old.ts"), true);
    assert.equal(exists(".cuelo-harness-backup"), false);
    assert.equal(fs.readFileSync(path.join(agentDir, HARNESS_MANIFEST), "utf8"), recordBefore);

    const report = updateHarness(source, agentDir, entries, "2.0.0");
    assert.deepEqual([report.removed, report.skipped["user-modified"]], [["extensions/old.ts"], ["rules/mod.md"]]);
    assert.equal(exists("extensions/old.ts"), false);
    assert.equal(fs.readFileSync(path.join(report.backupDir, "extensions", "old.ts"), "utf8"), "old v1\n");
    // Edited, never-recorded (null) and user-made files stay.
    assert.deepEqual(["rules/mod.md", "extensions/pre.ts", "extensions/mine.ts"].map((rel) => fs.readFileSync(path.join(agentDir, rel), "utf8")), ["my mod\n", "my pre\n", "mine\n"]);
    const files = readHarnessManifest(agentDir).files;
    assert.equal("extensions/old.ts" in files, false);
    assert.equal(typeof files["rules/mod.md"], "string");

    // The edited file is reported again, and nothing else is removed on the next run.
    const again = updateHarness(source, agentDir, entries, "2.0.0");
    assert.deepEqual([again.removed, again.skipped["user-modified"], again.backupDir], [[], ["rules/mod.md"], null]);
  } finally {
    cleanup();
  }
});

test("a retired file beside a kept user-modified file stays until that file is updated, so its imports still resolve", () => {
  const { source, agentDir, entries, cleanup } = harnessFixture();
  try {
    write(source, "extensions/guard/index.ts", 'import "./dep";\n');
    write(source, "extensions/guard/dep.ts", "dep v1\n");
    recordHarnessInstall(agentDir, copyHarness(source, agentDir, entries), "1.0.0");
    // The next release drops dep.ts and stops importing it; the user had edited the installed index.ts.
    fs.rmSync(path.join(source, "extensions/guard/dep.ts"));
    write(source, "extensions/guard/index.ts", "// no imports\n");
    write(agentDir, "extensions/guard/index.ts", 'import "./dep"; // mine\n');
    assert.deepEqual(diffHarness(source, agentDir, entries).retired.map(({ path: rel, status }) => [rel, status]), [["extensions/guard/dep.ts", "held"]]);
    const report = updateHarness(source, agentDir, entries, "2.0.0");
    assert.deepEqual([report.removed, report.skipped.held, report.skipped["user-modified"]], [[], ["extensions/guard/dep.ts"], ["extensions/guard/index.ts"]]);
    assert.equal(fs.readFileSync(path.join(agentDir, "extensions/guard/dep.ts"), "utf8"), "dep v1\n");
    assert.equal(typeof readHarnessManifest(agentDir).files["extensions/guard/dep.ts"], "string");
    // Once the user's index.ts matches the distribution again, the retired sibling is removed as usual.
    write(agentDir, "extensions/guard/index.ts", "// no imports\n");
    assert.deepEqual(updateHarness(source, agentDir, entries, "2.0.0").removed, ["extensions/guard/dep.ts"]);
  } finally {
    cleanup();
  }
});

test("an edited file that does not import a retired neighbour does not keep it", () => {
  const { source, agentDir, entries, cleanup } = retiredFixture();
  try {
    write(agentDir, "extensions/x.ts", "export {}; // local edit\n");
    const report = updateHarness(source, agentDir, entries, "2.0.0");
    assert.deepEqual([report.removed, report.skipped.held], [["extensions/old.ts"], []]);
  } finally {
    cleanup();
  }
});

test("a file saved with its old import while the update runs keeps the retired file it imports", () => {
  const { source, agentDir, entries, cleanup } = harnessFixture();
  const realRead = fs.readFileSync;
  try {
    write(source, "extensions/guard/index.ts", 'import { a } from "./dep";\n');
    write(source, "extensions/guard/dep.ts", "dep v1\n");
    recordHarnessInstall(agentDir, copyHarness(source, agentDir, entries), "1.0.0");
    fs.rmSync(path.join(source, "extensions/guard/dep.ts"));
    write(source, "extensions/guard/index.ts", "// no imports\n");
    const index = path.join(agentDir, "extensions/guard/index.ts");
    // diffHarness reads index.ts unmodified (update-available); the user saves an edit before the overwrite re-check.
    let reads = 0;
    fs.readFileSync = (file, ...rest) => {
      if (file === index && ++reads === 2) fs.writeFileSync(index, 'import { a } from "./dep"; // mine\n');
      return realRead(file, ...rest);
    };
    const report = updateHarness(source, agentDir, entries, "2.0.0");
    fs.readFileSync = realRead;
    assert.deepEqual([report.updated, report.skipped["user-modified"], report.removed, report.skipped.held], [[], ["extensions/guard/index.ts"], [], ["extensions/guard/dep.ts"]]);
    assert.equal(fs.readFileSync(path.join(agentDir, "extensions/guard/dep.ts"), "utf8"), "dep v1\n");
  } finally {
    fs.readFileSync = realRead;
    cleanup();
  }
});

test("a held module keeps what it imports, a commented dynamic import counts, and a document example does not", () => {
  const { source, agentDir, entries, cleanup } = harnessFixture();
  try {
    write(source, "extensions/lib/main.ts", 'import { a } from "./adapter";\n');
    write(source, "extensions/lib/adapter.ts", 'export { b } from "../helpers/helper";\n');
    write(source, "extensions/helpers/helper.ts", "export const b = 1;\n");
    write(source, "extensions/lazy.ts", 'await import(/* load on demand */ "./later/dep.js");\n');
    write(source, "extensions/later/dep.js", "export {};\n");
    write(source, "extensions/old.ts", "old\n");
    recordHarnessInstall(agentDir, copyHarness(source, agentDir, entries), "1.0.0");
    for (const rel of ["extensions/lib/adapter.ts", "extensions/helpers/helper.ts", "extensions/later/dep.js", "extensions/old.ts"]) fs.rmSync(path.join(source, rel));
    write(source, "extensions/lib/main.ts", "// no imports\n");
    write(source, "extensions/lazy.ts", "// no imports\n");
    write(agentDir, "extensions/lib/main.ts", 'import { a } from "./adapter"; // mine\n');
    write(agentDir, "extensions/lazy.ts", 'await import(/* load on demand */ "./later/dep.js"); // mine\n');
    write(agentDir, "AGENTS.md", 'Example: import "./extensions/old"\n');
    const status = Object.fromEntries(diffHarness(source, agentDir, entries).retired.map(({ path: rel, status }) => [rel, status]));
    // adapter.ts is imported by the kept main.ts; helper.ts by the held adapter; dep.js through the comment.
    assert.deepEqual(status, { "extensions/helpers/helper.ts": "held", "extensions/later/dep.js": "held", "extensions/lib/adapter.ts": "held", "extensions/old.ts": "retired" });
    const report = updateHarness(source, agentDir, entries, "2.0.0");
    assert.deepEqual(report.removed, ["extensions/old.ts"]);
  } finally {
    cleanup();
  }
});

test("a kept file that is a link or a FIFO is not read, so it holds nothing and the update does not block", { skip: process.platform === "win32" }, () => {
  const { source, agentDir, entries, cleanup } = harnessFixture();
  const outside = tempDir("held-outside");
  try {
    write(source, "extensions/linked.ts", "linked v1\n");
    write(source, "extensions/pipe.ts", "pipe v1\n");
    write(source, "extensions/old.ts", "old\n");
    recordHarnessInstall(agentDir, copyHarness(source, agentDir, entries), "1.0.0");
    fs.rmSync(path.join(source, "extensions/old.ts"));
    // The link's target, outside the profile, would hold old.ts if it were read.
    write(outside, "linked.ts", 'import "./old";\n');
    fs.rmSync(path.join(agentDir, "extensions/linked.ts"));
    fs.symlinkSync(path.join(outside, "linked.ts"), path.join(agentDir, "extensions/linked.ts"));
    fs.rmSync(path.join(agentDir, "extensions/pipe.ts"));
    assert.equal(spawnSync("mkfifo", [path.join(agentDir, "extensions/pipe.ts")]).status, 0);
    assert.deepEqual(diffHarness(source, agentDir, entries).retired.map(({ path: rel, status }) => [rel, status]), [["extensions/old.ts", "retired"]]);
    const report = updateHarness(source, agentDir, entries, "2.0.0");
    assert.deepEqual([report.removed, report.skipped.held, report.skipped.untracked.sort()], [["extensions/old.ts"], [], ["extensions/linked.ts", "extensions/pipe.ts"]]);
  } finally {
    cleanup();
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("a kept file in the shared lib folder holds only what it imports, through a chain, not every retired neighbour", () => {
  const { source, agentDir, entries, cleanup } = harnessFixture();
  try {
    write(source, "extensions/lib/a.ts", "export const a = 1;\n");
    write(source, "extensions/lib/b.ts", 'import { m } from "./mid.js";\n');
    write(source, "extensions/lib/mid.ts", 'export { d as m } from "./deep";\n');
    write(source, "extensions/lib/deep.ts", "export const d = 1;\n");
    write(source, "extensions/lib/unused.ts", "export {};\n");
    recordHarnessInstall(agentDir, copyHarness(source, agentDir, entries), "1.0.0");
    for (const rel of ["extensions/lib/mid.ts", "extensions/lib/deep.ts", "extensions/lib/unused.ts"]) fs.rmSync(path.join(source, rel));
    write(source, "extensions/lib/b.ts", "// no imports\n");
    write(agentDir, "extensions/lib/a.ts", "export const a = 2; // mine\n");
    write(agentDir, "extensions/lib/b.ts", 'import { m } from "./mid.js"; // mine\n');
    const status = Object.fromEntries(diffHarness(source, agentDir, entries).retired.map(({ path: rel, status }) => [rel, status]));
    assert.deepEqual(status, { "extensions/lib/deep.ts": "held", "extensions/lib/mid.ts": "held", "extensions/lib/unused.ts": "retired" });
    const report = updateHarness(source, agentDir, entries, "2.0.0");
    assert.deepEqual([report.removed, report.skipped.held.sort()], [["extensions/lib/unused.ts"], ["extensions/lib/deep.ts", "extensions/lib/mid.ts"]]);
  } finally {
    cleanup();
  }
});

test("a chain from a kept shared helper through an unchanged installed file still holds the retired file at its end", () => {
  const { source, agentDir, entries, cleanup } = harnessFixture();
  try {
    write(source, "extensions/lib/a.ts", 'import "./bridge.js";\n');
    write(source, "extensions/lib/bridge.ts", 'export * from "./deep";\n');
    write(source, "extensions/lib/deep.ts", "export const d = 1;\n");
    write(source, "extensions/lib/live.ts", "export {};\n");
    recordHarnessInstall(agentDir, copyHarness(source, agentDir, entries), "1.0.0");
    for (const rel of ["extensions/lib/deep.ts", "extensions/lib/live.ts"]) fs.rmSync(path.join(source, rel));
    // a.ts is edited (kept), bridge.ts stays as installed; a line comment sits between `import` and its parenthesis.
    write(agentDir, "extensions/lib/a.ts", 'import "./bridge.js";\nconst m = import // lazy\n  ("./live.js");\n');
    const status = Object.fromEntries(diffHarness(source, agentDir, entries).retired.map(({ path: rel, status }) => [rel, status]));
    assert.deepEqual(status, { "extensions/lib/deep.ts": "held", "extensions/lib/live.ts": "held" });
    assert.deepEqual(updateHarness(source, agentDir, entries, "2.0.0").removed, []);
  } finally {
    cleanup();
  }
});

test("every file an import may name holds, a `/*` inside a string hides nothing, and an overlong candidate is no file", () => {
  const { source, agentDir, entries, cleanup } = harnessFixture();
  const long = `${"a".repeat(252)}.js`;
  try {
    write(source, "extensions/lib/k.cjs", "module.exports = 1;\n");
    write(source, "extensions/lib/bridge.jsx", "export {};\n");
    write(source, "extensions/lib/bridge/index.js", "module.exports = {};\n");
    write(source, "extensions/lib/live.cjs", "module.exports = 2;\n");
    write(source, "extensions/lib/unused.js", "export {};\n");
    write(source, "extensions/lib/gone.js", "export {};\n");
    write(source, `extensions/lib/${long}`, "export {};\n");
    recordHarnessInstall(agentDir, copyHarness(source, agentDir, entries), "1.0.0");
    const retired = ["extensions/lib/bridge/index.js", "extensions/lib/live.cjs", "extensions/lib/unused.js", "extensions/lib/gone.js"];
    for (const rel of retired) fs.rmSync(path.join(source, rel));
    // CommonJS loads bridge/index.js here (it adds no .jsx); the `/*` opening a template line is not a comment; a
    // commented-out import is held too, the safe mistake.
    write(agentDir, "extensions/lib/k.cjs", `require("./bridge");\nconst patterns = \`*.tmp\n/*.bak\`;\nrequire('./live.cjs');\n/* note */\n// import("./unused.js");\nrequire("./${long}");\n`);
    const status = Object.fromEntries(diffHarness(source, agentDir, entries).retired.map(({ path: rel, status }) => [rel, status]));
    assert.deepEqual(status, {
      "extensions/lib/bridge/index.js": "held",
      "extensions/lib/live.cjs": "held",
      "extensions/lib/unused.js": "held",
      "extensions/lib/gone.js": "retired",
    });
    assert.deepEqual(updateHarness(source, agentDir, entries, "2.0.0").removed, ["extensions/lib/gone.js"]);
  } finally {
    cleanup();
  }
});

test("a backup folder turned into a link after an earlier backup stops the next backup and keeps that file", { skip: process.platform === "win32" }, () => {
  const { source, agentDir, entries, cleanup } = harnessFixture();
  const outside = tempDir("backup-outside");
  const realOpen = fs.openSync;
  try {
    write(source, "extensions/a/a.ts", "export {};\n");
    write(source, "extensions/b/b.ts", "export {};\n");
    recordHarnessInstall(agentDir, copyHarness(source, agentDir, entries), "1.0.0");
    for (const rel of ["extensions/a/a.ts", "extensions/b/b.ts"]) fs.rmSync(path.join(source, rel));
    // Right after a.ts's backup is created, the folder b.ts's backup still needs becomes a link to a folder outside.
    fs.openSync = (file, ...rest) => {
      const fd = realOpen(file, ...rest);
      if (typeof file === "string" && file.endsWith(path.join("extensions", "a", "a.ts")) && file.includes(".cuelo-harness-backup")) {
        const backupRoot = file.slice(0, file.length - path.join("extensions", "a", "a.ts").length);
        fs.symlinkSync(outside, path.join(backupRoot, "extensions", "b"));
      }
      return fd;
    };
    const report = updateHarness(source, agentDir, entries, "2.0.0");
    fs.openSync = realOpen;
    assert.deepEqual([report.removed, report.skipped["backup-unsafe"]], [["extensions/a/a.ts"], ["extensions/b/b.ts"]]);
    assert.deepEqual(fs.readdirSync(outside), []);
    assert.equal(fs.readFileSync(path.join(agentDir, "extensions/b/b.ts"), "utf8"), "export {};\n");
  } finally {
    fs.openSync = realOpen;
    cleanup();
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("an import names the TypeScript source of an emitted .js or .mjs name, an index file, and survives a line comment", () => {
  const { source, agentDir, entries, cleanup } = harnessFixture();
  try {
    const retired = ["extensions/later/dep.ts", "extensions/later/view.tsx", "extensions/later/mod.mts", "extensions/pkg/index.js", "extensions/old.ts"];
    write(source, "extensions/lazy.ts", "lazy v1\n");
    for (const rel of retired) write(source, rel, "export {};\n");
    recordHarnessInstall(agentDir, copyHarness(source, agentDir, entries), "1.0.0");
    for (const rel of retired) fs.rmSync(path.join(source, rel));
    write(agentDir, "extensions/lazy.ts", [
      "await import(",
      "  // load on demand",
      '  "./later/dep.js");',
      'import "./later/view.js";',
      'import "./later/mod.mjs";',
      'import "./pkg";',
      "",
    ].join("\n"));
    const status = Object.fromEntries(diffHarness(source, agentDir, entries).retired.map(({ path: rel, status }) => [rel, status]));
    assert.deepEqual(status, { "extensions/later/dep.ts": "held", "extensions/later/mod.mts": "held", "extensions/later/view.tsx": "held", "extensions/old.ts": "retired", "extensions/pkg/index.js": "held" });
  } finally {
    cleanup();
  }
});

test("a retired file saved during the update, before or after its backup, keeps the retired file it imports in another folder", () => {
  // Read 2 of a.ts is the re-check before any backup; read 3 is the re-check of every backed-up file before removals.
  for (const editAt of [2, 3]) {
    const { source, agentDir, entries, cleanup } = harnessFixture();
    const realRead = fs.readFileSync;
    try {
      write(source, "extensions/a/a.ts", 'import "../b/b";\n');
      write(source, "extensions/b/b.ts", "export {};\n");
      recordHarnessInstall(agentDir, copyHarness(source, agentDir, entries), "1.0.0");
      for (const rel of ["extensions/a/a.ts", "extensions/b/b.ts"]) fs.rmSync(path.join(source, rel));
      const a = path.join(agentDir, "extensions/a/a.ts");
      let reads = 0;
      fs.readFileSync = (file, ...rest) => {
        if (file === a && ++reads === editAt) fs.writeFileSync(a, 'import "../b/b"; // mine\n');
        return realRead(file, ...rest);
      };
      const report = updateHarness(source, agentDir, entries, "2.0.0");
      fs.readFileSync = realRead;
      assert.deepEqual([report.removed, report.skipped["user-modified"], report.skipped.held], [[], ["extensions/a/a.ts"], ["extensions/b/b.ts"]], `edit at read ${editAt}`);
      assert.equal(fs.readFileSync(path.join(agentDir, "extensions/b/b.ts"), "utf8"), "export {};\n");
      // A kept file leaves no backup of its own behind.
      if (report.backupDir) assert.equal(fs.existsSync(path.join(report.backupDir, "extensions/b/b.ts")), false);
    } finally {
      fs.readFileSync = realRead;
      cleanup();
    }
  }
});

test("a linked file in a module folder keeps the folder's retired files", () => {
  const { source, agentDir, entries, cleanup } = harnessFixture();
  try {
    write(source, "extensions/guard/index.ts", 'import "./dep";\n');
    write(source, "extensions/guard/dep.ts", "dep v1\n");
    recordHarnessInstall(agentDir, copyHarness(source, agentDir, entries), "1.0.0");
    fs.rmSync(path.join(source, "extensions/guard/dep.ts"));
    write(source, "extensions/guard/index.ts", "// no imports\n");
    write(agentDir, "extensions/guard/index.local.ts", 'import "./dep";\n');
    fs.rmSync(path.join(agentDir, "extensions/guard/index.ts"));
    fs.symlinkSync("index.local.ts", path.join(agentDir, "extensions/guard/index.ts"));
    const report = updateHarness(source, agentDir, entries, "2.0.0");
    assert.deepEqual([report.removed, report.skipped.held], [[], ["extensions/guard/dep.ts"]]);
  } finally {
    cleanup();
  }
});

test("a recorded path that is linked or leads outside the profile is never removed", () => {
  const { source, agentDir, entries, cleanup } = retiredFixture();
  const outside = tempDir("retired-outside");
  try {
    write(outside, "victim.txt", "outside\n");
    write(outside, "old.txt", "outside\n");
    const hash = crypto.createHash("sha256").update("outside\n").digest("hex");
    fs.symlinkSync(outside, path.join(agentDir, "link"));
    const escape = `../${path.basename(outside)}/victim.txt`;
    writeHarnessManifest(agentDir, { ...readHarnessManifest(agentDir).files, [escape]: hash, "link/old.txt": hash }, "1.0.0");
    const report = updateHarness(source, agentDir, entries, "2.0.0");
    assert.deepEqual(report.removed, ["extensions/old.ts"]);
    assert.equal(fs.readFileSync(path.join(outside, "victim.txt"), "utf8"), "outside\n");
    assert.equal(fs.readFileSync(path.join(outside, "old.txt"), "utf8"), "outside\n");
    assert.deepEqual(report.skipped.untracked, ["link/old.txt"]);
  } finally {
    cleanup();
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("a failure after a retired file was removed puts it back and keeps the old record", () => {
  const { source, agentDir, entries, cleanup } = retiredFixture();
  const realCopy = fs.copyFileSync;
  try {
    write(source, "AGENTS.md", "agents v2\n");
    fs.chmodSync(path.join(agentDir, "extensions", "old.ts"), 0o750);
    const recordBefore = fs.readFileSync(path.join(agentDir, HARNESS_MANIFEST), "utf8");
    fs.copyFileSync = (from, to, ...rest) => {
      if (to !== path.join(agentDir, "AGENTS.md")) return realCopy(from, to, ...rest);
      throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    };
    assert.throws(() => updateHarness(source, agentDir, entries, "2.0.0"), /EIO/);
    fs.copyFileSync = realCopy;
    const oldFile = path.join(agentDir, "extensions", "old.ts");
    assert.equal(fs.readFileSync(oldFile, "utf8"), "old v1\n");
    assert.equal(fs.statSync(oldFile).mode & 0o777, 0o750);
    assert.equal(fs.readdirSync(path.join(agentDir, ".cuelo-harness-backup")).length, 1);
    assert.equal(fs.readFileSync(path.join(agentDir, HARNESS_MANIFEST), "utf8"), recordBefore);
  } finally {
    fs.copyFileSync = realCopy;
    cleanup();
  }
});

test("a retired file saved while it is being backed up is kept, and its backup keeps the original mode", () => {
  const { source, agentDir, entries, cleanup } = retiredFixture();
  const realOpen = fs.openSync;
  const realClose = fs.closeSync;
  try {
    const oldFile = path.join(agentDir, "extensions", "old.ts");
    fs.chmodSync(oldFile, 0o700);
    let backupFd = null;
    fs.openSync = (file, ...rest) => {
      const fd = realOpen(file, ...rest);
      if (String(file).includes(".cuelo-harness-backup") && String(file).endsWith(path.join("extensions", "old.ts"))) backupFd = fd;
      return fd;
    };
    fs.closeSync = (fd) => {
      realClose(fd);
      // The user saves the file right after its backup is complete.
      if (fd === backupFd) fs.writeFileSync(oldFile, "saved meanwhile\n");
    };
    const report = updateHarness(source, agentDir, entries, "2.0.0");
    fs.openSync = realOpen;
    fs.closeSync = realClose;
    assert.deepEqual([report.removed, report.skipped["user-modified"].includes("extensions/old.ts")], [[], true]);
    assert.equal(fs.readFileSync(oldFile, "utf8"), "saved meanwhile\n");
    assert.equal(typeof readHarnessManifest(agentDir).files["extensions/old.ts"], "string");
    assert.equal(fs.statSync(path.join(report.backupDir, "extensions", "old.ts")).mode & 0o777, 0o700);
  } finally {
    fs.openSync = realOpen;
    fs.closeSync = realClose;
    cleanup();
  }
});

test("a retired file that was recreated before the rollback is not overwritten and is named in the error", () => {
  const { source, agentDir, entries, cleanup } = retiredFixture();
  const realRename = fs.renameSync;
  try {
    // Retired files are removed last, so the failure comes from the record write that follows the removal.
    fs.renameSync = (from, to, ...rest) => {
      if (to !== path.join(agentDir, HARNESS_MANIFEST)) return realRename(from, to, ...rest);
      write(agentDir, "extensions/old.ts", "new work\n");
      throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    };
    assert.throws(() => updateHarness(source, agentDir, entries, "2.0.0"), /EIO.*not put back: extensions\/old\.ts/);
    assert.equal(fs.readFileSync(path.join(agentDir, "extensions", "old.ts"), "utf8"), "new work\n");
  } finally {
    fs.renameSync = realRename;
    cleanup();
  }
});

test("a case-only rename, a drive-qualified record and a linked backup folder never lead to a removal", () => {
  const { source, agentDir, entries, cleanup } = retiredFixture();
  const outside = tempDir("retired-backup-outside");
  try {
    const hash = crypto.createHash("sha256").update("old v1\n").digest("hex");
    write(agentDir, "C:/old.ts", "old v1\n");
    fs.rmSync(path.join(source, "extensions", "x.ts"));
    write(source, "extensions/X.ts", "x v1\n");
    writeHarnessManifest(agentDir, { ...readHarnessManifest(agentDir).files, "C:/old.ts": hash }, "1.0.0");
    // x.ts is still shipped under another spelling: it is not retired, whatever the filesystem's case rules.
    const retired = diffHarness(source, agentDir, entries).retired.map((file) => file.path);
    assert.deepEqual(retired, ["extensions/old.ts", "rules/mod.md"]);

    fs.symlinkSync(outside, path.join(agentDir, ".cuelo-harness-backup"));
    const dry = updateHarness(source, agentDir, entries, "2.0.0", { dryRun: true });
    const live = updateHarness(source, agentDir, entries, "2.0.0");
    assert.deepEqual([dry.removed, live.removed], [[], []]);
    assert.deepEqual([dry.skipped["backup-unsafe"], live.skipped["backup-unsafe"]], [["extensions/old.ts"], ["extensions/old.ts"]]);
    assert.equal(fs.readFileSync(path.join(agentDir, "extensions", "old.ts"), "utf8"), "old v1\n");
    assert.equal(fs.readFileSync(path.join(agentDir, "C:", "old.ts"), "utf8"), "old v1\n");
    assert.equal(fs.readdirSync(outside).length, 0);
  } finally {
    cleanup();
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("a distribution that lists no files removes nothing, and a missing source folder fails before touching the profile", () => {
  const { source, agentDir, entries, cleanup } = retiredFixture();
  try {
    const recordBefore = fs.readFileSync(path.join(agentDir, HARNESS_MANIFEST), "utf8");
    const report = updateHarness(source, agentDir, [], "2.0.0");
    assert.deepEqual([report.removed, report.backupDir], [[], null]);
    assert.match(report.retiredSkipped, /no harness files/);
    assert.equal(fs.existsSync(path.join(agentDir, "extensions", "old.ts")), true);
    assert.equal(readHarnessManifest(agentDir).files["extensions/old.ts"] !== undefined, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, HARNESS_MANIFEST), "utf8")).files["extensions/old.ts"], JSON.parse(recordBefore).files["extensions/old.ts"]);

    fs.rmSync(source, { recursive: true });
    assert.throws(() => updateHarness(source, agentDir, entries, "2.0.0"), /ENOENT/);
    assert.equal(fs.existsSync(path.join(agentDir, "extensions", "old.ts")), true);
  } finally {
    cleanup();
  }
});

test("a setup re-run keeps the record of a file the distribution dropped, so harness-update can still retire it", () => {
  const { source, agentDir, entries, cleanup } = retiredFixture();
  try {
    recordHarnessInstall(agentDir, copyHarness(source, agentDir, entries), "2.0.0");
    assert.equal(typeof readHarnessManifest(agentDir).files["extensions/old.ts"], "string");
    assert.deepEqual(updateHarness(source, agentDir, entries, "2.0.0").removed, ["extensions/old.ts"]);
  } finally {
    cleanup();
  }
});

test("harness-diff and harness-update take --home, --json and (update only) --dry-run", () => {
  assert.deepEqual(
    [parseArgs(["harness-diff", "--json", "--home", "/h"]).json, parseArgs(["harness-update", "--dry-run"]).dryRun, parseArgs(["harness-update"]).dryRun],
    [true, true, false],
  );
  assert.throws(() => parseArgs(["harness-diff", "--dry-run"]), /needs a value|unknown option/);
  assert.throws(() => parseArgs(["setup", "--json"]), /unknown option|needs a value/);
});

test("a new profile accepts explicitly selected review and document tool roles", () => {
  const agentDir = tempDir("tool-roles");
  const selected = {
    implFable: "anthropic/fixture-verifier",
    implHaiku: "anthropic/fixture-light",
    crossReviewOpenAI: "openai/fixture-review",
    crossReviewAnthropic: "anthropic/fixture-review",
    preflightOpenAI: "openai/fixture-plan-advice",
    preflightAnthropic: "anthropic/fixture-plan-advice",
    skim: "fixture/reader",
    draft: "fixture/writer",
    ocr: "fixture/vision",
    interpreter: "fixture/translator",
    judge: "fixture/judge",
  };
  try {
    const args = ["setup", ...Object.entries(selected).flatMap(([role, model]) => ["--role", `${role}=${model}`])];
    const result = createProfileConfig(agentDir, parseArgs(args).roles);
    const config = YAML.parse(fs.readFileSync(result.configPath, "utf8"));
    assert.deepEqual(config.modelRoles, selected);
    assert.deepEqual(result.missing, ["default", "implDeepSeekFlash", "implTerra", "implSol", "implAstra", "implSonnet", "implOpus", "makerHardUiOpus", "makerHardCodeOpus", "makerHardCodeSonnet"]);
  } finally {
    fs.rmSync(agentDir, { recursive: true, force: true });
  }
});

test("the installer and the app read the same harness role list, which names no retired or account key", () => {
  const policy = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "Tools/OMP_Global_Config/agent/rules/harness-policy.json"), "utf8"));
  assert.deepEqual(harnessRoles(), policy.harnessModelRoles);
  for (const name of ["implDeepSeek", "agyAccount"]) assert.equal(harnessRoles().includes(name), false, name);
  assert.throws(() => parseArgs(["setup", "--role", "implDeepSeek=hive/x"]), /--role takes/);
  const roles = parseArgs(["setup", "--role", "implDeepSeekFlash=deepseek/deepseek-v4-flash:high", "--role", "implTerra=openai-codex/gpt-6.1-terra:auto"]).roles;
  assert.equal(roles.implDeepSeekFlash, "deepseek/deepseek-v4-flash:high");
  assert.equal(roles.implTerra, "openai-codex/gpt-6.1-terra:auto");
});

test("a new profile gets the safe defaults and exactly the named model roles; an existing config is never touched", () => {
  const agentDir = tempDir("roles");
  const bare = tempDir("bare");
  try {
    const roles = parseArgs(["setup", "--model", "anthropic/claude-opus-5-5", "--role", "implOpus=anthropic/claude-opus-5-5:high"]).roles;
    const result = createProfileConfig(agentDir, roles);
    assert.equal(result.written, true);
    const config = YAML.parse(fs.readFileSync(result.configPath, "utf8"));
    // --model is the core default only; family-specific Maker slots are never filled from it.
    assert.deepEqual(config.modelRoles, {
      default: "anthropic/claude-opus-5-5",
      implOpus: "anthropic/claude-opus-5-5:high",
    });
    assert.deepEqual(result.missing, harnessRoles().filter((name) => name !== "implOpus"));
    // Nothing that spends provider requests on its own is switched on.
    assert.equal(config.autolearn.autoContinue, false);
    assert.equal(config.mnemopi.autoRetain, false);
    assert.equal(config.task.enableLsp, true, "new Maker profiles must allow their declared LSP tool");
    assert.equal(config.task.structured, true, "Maker yield contract needs structured task results (core default is false)");
    assert.equal(config.task.steps, true, "the shipped rules put TASK_GUARD in steps[0] (core default is false)");
    assert.equal("eager" in config.task, false, "the shipped rules keep ordinary tasks with Main; no delegation prompt");
    assert.deepEqual(config.retry, { fallbackOn: "usage-limit", fallbackRevertPolicy: "never" }, "fallback switches only on usage limits and does not revert (docs/harness.md)");

    // Without models the profile still gets the defaults, and no guessed modelRoles.
    const plain = createProfileConfig(bare, {});
    assert.equal(plain.written, true);
    const plainConfig = YAML.parse(fs.readFileSync(plain.configPath, "utf8"));
    assert.equal(plainConfig.task.enableLsp, true);
    assert.ok(plainConfig.disabledProviders.includes("typesafe"));
    assert.equal("modelRoles" in plainConfig, false);
    assert.deepEqual(plain.missing, ["default", ...harnessRoles()]);

    config.task.enableLsp = false;
    fs.writeFileSync(result.configPath, YAML.stringify(config));
    const before = fs.readFileSync(result.configPath);
    const again = createProfileConfig(agentDir, { implSonnet: "openai-codex/gpt-6-sol:high" });
    assert.equal(again.written, false);
    assert.deepEqual(again.ignored, ["implSonnet"]);
    assert.deepEqual(fs.readFileSync(result.configPath), before, "an existing config.yml is never rewritten");
  } finally {
    fs.rmSync(agentDir, { recursive: true, force: true });
    fs.rmSync(bare, { recursive: true, force: true });
  }
});

test("every new-profile default is a setting the pinned core registers", async () => {
  const core = path.join(import.meta.dirname, "node_modules/@oh-my-pi/pi-coding-agent/src/config/all-settings.ts");
  const ids = new Set((await import(core)).orderedSettings().map((setting) => setting.id));
  const leaves = (value, prefix) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.entries(value).flatMap(([key, inner]) => leaves(inner, prefix ? `${prefix}.${key}` : key))
    : [prefix];
  assert.deepEqual(leaves(PROFILE_DEFAULTS, "").filter((id) => !ids.has(id)), []);
});

test("setup refuses role names and selectors the harness does not route to", () => {
  assert.throws(() => parseArgs(["setup", "--role", "review=openai-codex/gpt-6-sol"]), /--role takes/);
  assert.throws(() => parseArgs(["setup", "--model", "claude-opus-5-5"]), /provider/);
  assert.throws(() => parseArgs(["setup", "--role", "judge=typesafe/jev-1.14.0"]), /no longer offered/);
  assert.throws(() => parseArgs(["setup", "--model", "openrouter/typesafe/jev-1.14"]), /no longer offered/);
  assert.throws(() => parseArgs(["health", "--home", "x"]), /unknown option for health/);
  assert.throws(() => parseArgs(["deploy"]), /unknown command/);
});

test("only start accepts an explicit listener address", () => {
  assert.equal(parseArgs(["start", "--hostname", "0.0.0.0"]).hostname, "0.0.0.0");
  assert.throws(() => parseArgs(["setup", "--hostname", "0.0.0.0"]), /unknown option for setup/);
  assert.throws(() => parseArgs(["health", "--hostname", "0.0.0.0"]), /unknown option for health/);
  assert.throws(() => parseArgs(["start", "--hostname"]), /needs a value/);
});

test("start tells an npm install to use `cuelo`, and a source checkout `node install.mjs`, in its own hints", () => {
  const hint = (layout) => {
    const root = tempDir(`hint-${layout}`);
    fs.copyFileSync(path.join(import.meta.dirname, "install.mjs"), path.join(root, "install.mjs"));
    const policy = "lib/harness-contracts/retired-providers.mjs";
    write(root, policy, fs.readFileSync(path.join(import.meta.dirname, policy)));
    if (layout === "source") {
      write(root, "bun.lock", "");
      write(root, "app/layout.tsx", "");
    }
    const result = spawnSync(process.execPath, [path.join(root, "install.mjs"), "start", "--home", path.join(root, "home")], { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
    assert.equal(result.status, 1);
    return result.stderr;
  };
  assert.match(hint("source"), /`node install\.mjs setup`/);
  const packaged = hint("package");
  assert.doesNotMatch(packaged, /node install\.mjs/);
  assert.match(packaged, /npm install -g cuelo/);
});

test("health sends the password to the web service only", async () => {
  const previous = process.env.CUELO_PASSWORD;
  process.env.CUELO_PASSWORD = "health-test-password";
  const expected = `Basic ${Buffer.from("omp:health-test-password").toString("base64")}`;
  const web = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => new Response(null, { status: req.headers.get("authorization") === expected ? 200 : 401 }) });
  const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => new Response(null, { status: req.headers.has("authorization") ? 400 : 204 }) });
  try {
    const result = await checkHealth([
      { name: "web", port: web.port, method: "GET", path: "/", expect: 200 },
      { name: "other", port: other.port, method: "OPTIONS", path: "/", expect: 204 },
    ]);
    assert.deepEqual(result.map(({ ok, status }) => ({ ok, status })), [{ ok: true, status: 200 }, { ok: true, status: 204 }]);
  } finally {
    if (previous === undefined) delete process.env.CUELO_PASSWORD; else process.env.CUELO_PASSWORD = previous;
    web.stop(true); other.stop(true);
  }
});

test("a locked app is healthy when no password was given, and only for its own login challenge", async () => {
  const previous = process.env.CUELO_PASSWORD;
  delete process.env.CUELO_PASSWORD;
  const serve = (realm) => Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null, { status: 401, headers: realm ? { "WWW-Authenticate": realm } : {} }) });
  const servers = [serve('Basic realm="cuelo", charset="UTF-8"'), serve('Basic realm="router"'), serve(null)];
  servers.push(Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null, { status: 302, headers: { Location: `http://127.0.0.1:${servers[0].port}/` } }) }));
  const check = () => checkHealth(servers.map((server) => ({ name: "web", port: server.port, method: "GET", path: "/", expect: 200 })));
  try {
    assert.deepEqual((await check()).map(({ ok, locked }) => [ok, locked]), [[true, true], [false, false], [false, false], [false, false]]);
    process.env.CUELO_PASSWORD = "a-wrong-password";
    assert.deepEqual((await check()).map(({ ok }) => ok), [false, false, false, false]);
  } finally {
    if (previous === undefined) delete process.env.CUELO_PASSWORD; else process.env.CUELO_PASSWORD = previous;
    for (const server of servers) server.stop(true);
  }
});

test("--home moves every profile variable the SDK and the app read", () => {
  const home = path.resolve("fixture-home");
  const inherited = { PATH: "p", PI_CODING_AGENT_DIR: "elsewhere", CUELO_EXTERNAL_UPDATE_ROOT: "live" };
  const profile = resolveProfile(home, inherited);
  const agentDir = path.join(home, ".omp", "agent");
  assert.equal(profile.agentDir, agentDir);
  assert.deepEqual(profile.env, {
    PATH: "p", PI_CODING_AGENT_DIR: agentDir, HOME: home, USERPROFILE: home,
    CUELO_EXTERNAL_UPDATE_ROOT: path.join(home, ".omp", "external-update"),
  });
  assert.equal(resolveProfile(null, inherited).env.CUELO_EXTERNAL_UPDATE_ROOT, "live");
});

test("the app is the only service: health and start use one port, PORT or the port base", () => {
  assert.deepEqual(SERVICES.map((service) => service.name), ["web"]);
  const ports = (services) => services.map((service) => service.port);
  assert.deepEqual(ports(servicePorts(null, {})), [30141]);
  assert.deepEqual(ports(servicePorts(null, { PORT: "31141" })), [31141]);
  assert.deepEqual(ports(servicePorts(null, { PORT: "http://evil:1" })), [30141]);
  const base = parseArgs(["start", "--port-base", "31141"]).portBase;
  assert.deepEqual(portEnv(servicePorts(base, { PORT: "1" })), { PORT: "31141" });
  assert.equal(parseArgs(["health", "--port-base", "65535"]).portBase, 65535);
  for (const bad of ["65536", "0", "abc", "31141.5", "127.0.0.1:31141"]) {
    assert.throws(() => parseArgs(["start", "--port-base", bad]), /--port-base takes/);
  }
  assert.throws(() => parseArgs(["setup", "--port-base", "31141"]), /unknown option for setup/);
});

test("health reports each service by its own contract and a closed port as a failure", async () => {
  const listening = [
    Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => new Response(null, { status: req.method === "OPTIONS" ? 204 : 405 }) }),
    Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("wrong", { status: 500 }) }),
  ];
  const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const closedPort = closed.port;
  closed.stop(true);
  try {
    const results = await checkHealth([
      { name: "a", port: listening[0].port, method: "OPTIONS", path: "/", expect: 204 },
      { name: "b", port: listening[1].port, method: "GET", path: "/api/update-maintenance", expect: 200 },
      { name: "c", port: closedPort, method: "GET", path: "/api/update-maintenance", expect: 200 },
    ], 1000);
    assert.deepEqual(results.map((result) => [result.name, result.ok, result.status]), [
      ["a", true, 204],
      ["b", false, 500],
      ["c", false, null],
    ]);
  } finally {
    for (const server of listening) server.stop(true);
  }
});

test("the package ships the three slop-gate rubric skills, and a copied profile can load every rubric", async () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8"));
  const sourceDir = path.join(path.dirname(new URL(import.meta.url).pathname), "Tools", "OMP_Global_Config", "agent");
  const entries = harnessEntries(pkg.files);
  const agentDir = tempDir("rubrics");
  try {
    copyHarness(sourceDir, agentDir, entries);
    const { loadRubric } = await import("./Tools/OMP_Global_Config/agent/extensions/slop-gate/review.ts");
    for (const name of ["humanizer", "stop-slop", "kill-ai-slop"]) {
      const installed = path.join(agentDir, "skills");
      const original = path.join(sourceDir, "skills");
      assert.equal(loadRubric(name, installed), loadRubric(name, original), `${name} rubric text`);
      // Every shipped file (references, examples, scripts, license, upstream record) must be a byte-exact copy.
      for (const rel of listHarnessFiles(path.join(original, name), ["."])) {
        assert.deepEqual(fs.readFileSync(path.join(installed, name, rel)), fs.readFileSync(path.join(original, name, rel)), `${name}/${rel}`);
      }
      assert.ok(["LICENSE", "LICENSE.txt"].some((file) => fs.existsSync(path.join(agentDir, "skills", name, file))), `${name} license`);
    }
    assert.equal(fs.existsSync(path.join(agentDir, "skills", "kill-ai-slop", "scripts", "scan.mjs")), true);
    assert.equal(fs.existsSync(path.join(agentDir, "skills", "kill-ai-slop", "scripts", "scan.test.mjs")), false);
    // Besides the rubrics only the Plugin Lab guide the plugin_lab tool points to; no private skill is shipped.
    assert.equal(fs.readdirSync(path.join(agentDir, "skills")).sort().join(), "humanizer,kill-ai-slop,plugin-lab,stop-slop");
  } finally {
    fs.rmSync(agentDir, { recursive: true, force: true });
  }
});
