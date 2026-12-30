import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

async function loadSubject() {
  return import("./git-status.ts");
}

test("parses null-delimited Git status entries including renames", async () => {
  const { parseGitPorcelainV1 } = await loadSubject();
  const entries = parseGitPorcelainV1([
    " M components/App.tsx",
    "?? notes.txt",
    "R  src/new-name.ts",
    "src/old-name.ts",
    "",
  ].join("\0"));

  assert.deepEqual(entries, [
    {
      path: "components/App.tsx",
      indexStatus: " ",
      worktreeStatus: "M",
    },
    {
      path: "notes.txt",
      indexStatus: "?",
      worktreeStatus: "?",
    },
    {
      path: "src/new-name.ts",
      originalPath: "src/old-name.ts",
      indexStatus: "R",
      worktreeStatus: " ",
    },
  ]);
});

test("classifies Git status for explorer badges", async () => {
  const { classifyGitStatus } = await loadSubject();
  const classify = (pair) => classifyGitStatus({
    path: "file.ts",
    indexStatus: pair[0],
    worktreeStatus: pair[1],
  });

  assert.deepEqual(classify(" M"), { status: "modified", code: "M" });
  assert.deepEqual(classify("??"), { status: "untracked", code: "U" });
  assert.deepEqual(classify("A "), { status: "added", code: "A" });
  assert.deepEqual(classify("R "), { status: "renamed", code: "R" });
  assert.deepEqual(classify("UU"), { status: "conflict", code: "C" });
  assert.deepEqual(classify(" D"), { status: "deleted", code: "D" });
});

function writableDriveBase() {
  if (process.platform !== "linux" || !process.env.WSL_DISTRO_NAME) return undefined;
  if (spawnSync("which", ["git.exe"]).status !== 0) return undefined;
  for (const base of ["/mnt/c/Users/Public", "/mnt/d", "/mnt/e", "/mnt/f"]) {
    try {
      rmSync(mkdtempSync(path.join(base, "cuelo-git-changes-probe-")), { recursive: true });
      return base;
    } catch {
      // 다음 drive를 본다.
    }
  }
  return undefined;
}

const driveBase = writableDriveBase();

function createChangedRepository(base, extraPaths = []) {
  // Windows tmpdir() can carry an 8.3 short name (RUNNER~1); git reports the long one.
  const root = realpathSync.native(mkdtempSync(path.join(base, "cuelo-git-changes-")));
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  mkdirSync(path.join(root, "a"));
  mkdirSync(path.join(root, "b"));
  writeFileSync(path.join(root, "a", "x.txt"), "x\n");
  writeFileSync(path.join(root, "b", "y.txt"), "y\n");
  for (const name of extraPaths) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), `original ${name}\n`);
  }
  git("init", "--quiet");
  git("add", "--", ".");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "init");
  writeFileSync(path.join(root, "a", "x.txt"), "x\nchanged\n");
  writeFileSync(path.join(root, "a", "한글.txt"), "new\n");
  writeFileSync(path.join(root, "b", "y.txt"), "y\nchanged\n");
  writeFileSync(path.join(root, "root.txt"), "root\n");
  return root;
}

test("a tracked file's diff cannot include other paths matching its name as a Git pattern", async () => {
  const { getGitFileDiff } = await import("./git-changes.ts");
  const names = ["[id]/route.ts", "i/route.ts"];
  if (process.platform !== "win32") names.push("text*.md", "text-more.md", "page?.ts", "page1.ts", ":note");
  const root = createChangedRepository(tmpdir(), names);
  try {
    for (const name of names) writeFileSync(path.join(root, name), `edited ${name}\n`);
    for (const name of names) {
      const diff = await getGitFileDiff(root, path.join(root, name));
      assert.equal(diff.supported, true, name);
      assert.deepEqual(diff.patch.match(/^\+edited .*$/gm), [`+edited ${name}`]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a single file's diff keeps the status that pairing renames across the session cwd gives it", async () => {
  const { getGitFileDiff, getGitStatus } = await import("./git-changes.ts");
  const names = ["a/[id].ts", "a/i.ts", "a/removed.ts", "a/untracked-again.ts", "a/reused.ts", "a/intent.ts", "b/in.ts"];
  const root = createChangedRepository(tmpdir(), names);
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  const file = (name) => path.join(root, name);
  const lookup = async (name, cwd = root) => {
    const diff = await getGitFileDiff(cwd, file(name));
    return diff.supported ? diff.status : "unsupported";
  };
  try {
    git("mv", "a/[id].ts", "a/[slug].ts");
    writeFileSync(file("a/[slug].ts"), "original a/[id].ts\nedited\n");
    writeFileSync(file("a/i.ts"), "sibling\n");
    rmSync(file("a/removed.ts"));
    git("rm", "--cached", "--quiet", "a/untracked-again.ts");
    writeFileSync(file("a/untracked-again.ts"), "replacement\n");
    git("mv", "a/reused.ts", "a/moved.ts");
    writeFileSync(file("a/reused.ts"), "second life\n");
    fs.renameSync(file("a/intent.ts"), file("a/intended.ts"));
    git("add", "--intent-to-add", "a/intended.ts");
    git("mv", "b/in.ts", "a/in.ts");
    writeFileSync(file("a/in.ts"), "original b/in.ts\nedited\n");

    const previousPath = async (cwd) => (await getGitStatus(cwd)).files.find(row => row.filePath === file("a/in.ts"))?.originalFilePath;
    assert.equal(await previousPath(root), file("b/in.ts"));
    assert.equal(await previousPath(file("a")), undefined);
    const replacement = file("a/untracked-again.ts");
    const deleted = await getGitFileDiff(root, replacement);
    const current = await getGitFileDiff(root, replacement, undefined, "worktree");
    assert.equal(deleted.status, "deleted");
    assert.match(deleted.patch, /^-original a\/untracked-again\.ts$/m);
    assert.equal(current.status, "untracked");
    assert.match(current.patch, /^\+replacement$/m);
    assert.doesNotMatch(current.patch, /^-original/m);

    const renamed = await getGitFileDiff(root, file("a/[slug].ts"));
    assert.equal(renamed.status, "renamed");
    assert.match(renamed.patch, /^rename from a\/\[id\]\.ts$/m);
    assert.match(renamed.patch, /^\+edited$/m);
    assert.deepEqual(
      Object.fromEntries(await Promise.all([
        "a/[id].ts", "a/i.ts", "a/x.txt", "a/removed.ts", "a/untracked-again.ts",
        "a/reused.ts", "a/intent.ts", "a/in.ts", "b/in.ts", "a/한글.txt", "a",
      ].map(async (name) => [name, await lookup(name)]))),
      {
        "a/[id].ts": "unsupported",
        "a/i.ts": "modified",
        "a/x.txt": "modified",
        "a/removed.ts": "deleted",
        "a/untracked-again.ts": "deleted",
        "a/reused.ts": "untracked",
        "a/intent.ts": "unsupported",
        "a/in.ts": "renamed",
        "b/in.ts": "unsupported",
        "a/한글.txt": "untracked",
        "a": "unsupported",
      },
    );
    // cwd 밖에서 옮겨 온 파일은 그 세션의 목록처럼 새 파일이고, 밖의 원본은 저장소 전체로 짝짓는다.
    assert.equal(await lookup("a/in.ts", file("a")), "added");
    assert.equal(await lookup("b/in.ts", file("a")), "unsupported");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const repositoryCases = [
  ["ext4/tmp repository", () => tmpdir()],
  ["WSL drive repository (Windows git)", () => driveBase],
];

for (const [label, base] of repositoryCases) {
  test(`git changes for ${label} scope status to the session cwd and report POSIX paths`, { skip: !base() }, async () => {
    const { getGitStatus, getGitFileDiff } = await import("./git-changes.ts");
    const root = createChangedRepository(base());
    try {
      const subdirectory = await getGitStatus(path.join(root, "a"));
      assert.equal(subdirectory.isGitRepository, true);
      assert.equal(path.resolve(subdirectory.repositoryRoot), root);
      assert.deepEqual(
        subdirectory.files.map((file) => [file.filePath, file.status]).sort(),
        [
          [path.join(root, "a", "x.txt"), "modified"],
          [path.join(root, "a", "한글.txt"), "untracked"],
        ].sort(),
      );
      // x.txt에 한 줄 추가 + 한글.txt 한 줄. b/y.txt와 root.txt는 cwd 밖이라 세지 않는다.
      assert.equal(subdirectory.additions, 2);
      assert.equal(subdirectory.deletions, 0);
      assert.equal("lineStatsIncomplete" in subdirectory, false);

      const whole = await getGitStatus(root);
      assert.deepEqual(
        whole.files.map((file) => path.relative(root, file.filePath)).sort(),
        [path.join("a", "x.txt"), path.join("a", "한글.txt"), path.join("b", "y.txt"), "root.txt"].sort(),
      );

      const diff = await getGitFileDiff(path.join(root, "a"), path.join(root, "a", "x.txt"));
      assert.equal(diff.supported, true);
      assert.match(diff.patch, /\+changed/);
      // cwd 밖 파일의 diff는 예전처럼 저장소 전체 status로 찾는다.
      const outside = await getGitFileDiff(path.join(root, "a"), path.join(root, "b", "y.txt"));
      assert.equal(outside.supported, true);
      assert.match(outside.patch, /\+changed/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("counts added lines of untracked files and skips binary, oversized, linked and unreadable ones", async () => {
  const { getGitStatus } = await import("./git-changes.ts");
  const root = createChangedRepository(tmpdir());
  try {
    execFileSync("git", ["mv", "b/y.txt", "b/renamed.txt"], { cwd: root });
    // 내용이 그대로인 rename은 줄 수에 들어가지 않는다.
    writeFileSync(path.join(root, "b", "renamed.txt"), "y\n");
    const files = {
      "lf.txt": "1\n2\n",
      "no-newline.txt": "1\n2\n3",
      "crlf.txt": "1\r\n2\r\n",
      "empty.txt": "",
      "binary.bin": "1\n\0\n",
      "at-limit.txt": "\n".repeat(256 * 1024),
      "over-limit.txt": "\n".repeat(256 * 1024 + 1),
      "b/x.txt": "same name\n",
    };
    for (const [name, content] of Object.entries(files)) writeFileSync(path.join(root, name), content);
    const posix = process.platform !== "win32";
    if (posix) {
      symlinkSync("lf.txt", path.join(root, "link.txt"));
      writeFileSync(path.join(root, "locked.txt"), "hidden\n", { mode: 0o000 });
    }

    const result = await getGitStatus(root);
    // untracked: lf 2 + no-newline 3 + crlf 2 + at-limit 262144 + b/x 1 + 한글 1 + root 1,
    // tracked: a/x 1. root에서는 locked.txt를 읽을 수 있어 1이 더 붙는다.
    const lockedLines = posix && process.getuid() === 0 ? 1 : 0;
    assert.equal(result.additions, 2 + 3 + 2 + 262144 + 1 + 1 + 1 + 1 + lockedLines);
    assert.equal(result.deletions, 0);
    // over-limit.txt(와 읽지 못한 locked.txt)가 빠진 소계다.
    assert.equal(result.lineStatsIncomplete, true);
    assert.equal(result.files.length, 4 + Object.keys(files).length + (posix ? 2 : 0));
    assert.equal(result.files.find((file) => file.filePath === path.join(root, "b", "renamed.txt")).status, "renamed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("untracked totals follow same-size replacements, loss of access and recovery", async () => {
  const { getGitStatus } = await import("./git-changes.ts");
  const root = createChangedRepository(tmpdir());
  const file = path.join(root, "counts.txt");
  try {
    const base = (await getGitStatus(root)).additions;
    writeFileSync(file, "abcd");
    fs.utimesSync(file, 1700000000, 1700000000);
    assert.equal((await getGitStatus(root)).additions, base + 1);
    const saved = path.join(root, "saving");
    writeFileSync(saved, "a\nb\n");
    fs.utimesSync(saved, 1700000000, 1700000000);
    fs.renameSync(saved, file);
    assert.equal((await getGitStatus(root)).additions, base + 2);
    if (process.platform !== "win32" && process.getuid() !== 0) {
      fs.chmodSync(file, 0);
      const partial = await getGitStatus(root);
      assert.equal(partial.additions, base);
      assert.equal(partial.lineStatsIncomplete, true);
      fs.chmodSync(file, 0o600);
      const restored = await getGitStatus(root);
      assert.equal(restored.additions, base + 2);
      assert.equal(restored.lineStatsIncomplete, undefined);
    }
    writeFileSync(file, "\0\nb\n");
    assert.equal((await getGitStatus(root)).additions, base);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("before the first commit, totals match the added-line patches and empty files have no hunk", async () => {
  const { getGitStatus, getGitFileDiff } = await import("./git-changes.ts");
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "cuelo-git-unborn-")));
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  const file = (name) => path.join(root, name);
  try {
    git("init", "--quiet");
    mkdirSync(file("sub"));
    writeFileSync(file("first.ts"), "1\n2\n");
    writeFileSync(file("gone.ts"), "gone\n");
    writeFileSync(file("emptied.ts"), "emptied\n");
    writeFileSync(file("sub/[id].ts"), "s\n");
    git("add", "--", ".");
    writeFileSync(file("first.ts"), "1\n2\n3\n");
    rmSync(file("gone.ts"));
    writeFileSync(file("emptied.ts"), "");
    writeFileSync(file("other.txt"), "other\n");
    writeFileSync(file("empty.txt"), "");
    writeFileSync(file("newline.txt"), "\n");

    const whole = await getGitStatus(root);
    // first 3 + sub 1 + other 1 + newline 1. 삭제·비운 파일과 빈 파일은 0.
    assert.equal(whole.additions, 6);
    assert.equal(whole.deletions, 0);
    const subdirectory = await getGitStatus(file("sub"));
    assert.equal(subdirectory.additions, 1);

    const first = await getGitFileDiff(root, file("first.ts"));
    assert.deepEqual(first.patch.match(/^\+(?!\+\+).*$/gm), ["+1", "+2", "+3"]);
    for (const name of ["empty.txt", "emptied.ts", "gone.ts"]) {
      assert.deepEqual(await getGitFileDiff(root, file(name)), { supported: false }, name);
    }
    const newline = await getGitFileDiff(root, file("newline.txt"));
    assert.match(newline.patch, /\n@@ -0,0 \+1,1 @@\n\+$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("binary and linked new files do not make the totals partial", async () => {
  const { getGitStatus } = await import("./git-changes.ts");
  const root = createChangedRepository(tmpdir());
  try {
    writeFileSync(path.join(root, "large.bin"), Buffer.alloc(300 * 1024));
    writeFileSync(path.join(root, "small.bin"), "\0");
    if (process.platform !== "win32") symlinkSync("large.bin", path.join(root, "link"));
    const result = await getGitStatus(root);
    assert.equal(result.additions, 4);
    assert.equal("lineStatsIncomplete" in result, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failed numstat or a nested repository marks the totals partial", async () => {
  const { getGitStatus } = await import("./git-changes.ts");
  const root = createChangedRepository(tmpdir());
  const nested = createChangedRepository(root);
  try {
    assert.equal((await getGitStatus(root)).lineStatsIncomplete, true, "nested repository");
    rmSync(nested, { recursive: true, force: true });
    // HEAD의 blob이 없으면 status는 되지만 numstat은 실패한다.
    const blob = execFileSync("git", ["rev-parse", "HEAD:a/x.txt"], { cwd: root }).toString().trim();
    rmSync(path.join(root, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    const result = await getGitStatus(root);
    assert.equal(result.lineStatsIncomplete, true, "numstat");
    assert.equal(result.files.length, 4);
    assert.equal(result.additions, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cancelling stops reading the remaining new files and never reports a result", async () => {
  const { getGitStatus } = await import("./git-changes.ts");
  const root = createChangedRepository(tmpdir());
  try {
    for (let i = 0; i < 40; i++) writeFileSync(path.join(root, `new-${i}.txt`), "n\n");
    const controller = new AbortController();
    const lstat = fs.promises.lstat;
    let inspected = 0;
    fs.promises.lstat = (...args) => {
      if (String(args[0]).endsWith(".txt")) {
        inspected++;
        controller.abort();
      }
      return lstat(...args);
    };
    try {
      await assert.rejects(getGitStatus(root, controller.signal), { name: "AbortError" });
      // 취소 시점에 이미 시작한 파일(동시 읽기 8개) 뒤로는 더 열지 않는다.
      assert.ok(inspected >= 1 && inspected <= 8, String(inspected));
    } finally {
      fs.promises.lstat = lstat;
    }
    await assert.rejects(getGitStatus(root, AbortSignal.abort()), { name: "AbortError" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
