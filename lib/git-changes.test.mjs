import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
    assert.equal(result.files.length, 4 + Object.keys(files).length + (posix ? 2 : 0));
    assert.equal(result.files.find((file) => file.filePath === path.join(root, "b", "renamed.txt")).status, "renamed");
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
