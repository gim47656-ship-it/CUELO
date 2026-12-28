// `node bin/ci-local.mjs public-scan` in a scratch repository: it must scan the staged blobs with the staged
// .publicignore, and tell a public mirror (no .publicignore in the index) from a private checkout that lost it.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
// A caller's GIT_INDEX_FILE, GIT_DIR or similar would redirect the scratch repository's git calls.
// Global and system config (hooks, signing) are switched off too. Names compare case-insensitively (Windows).
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
};
// Assembled at run time: the published source must not contain a refused string itself.
const BAD = `const p = '${["", "home", "u", "x"].join("/")}';\n`;
// ci-local's status for files that the scan rejects: git_finalize stops the other checks and does not rerun it. A tool error stays 1.
const FOUND = 65;

function repo(files) {
  if (".publicignore" in files) {
    files = { ".publicdeny": "^private-fixture$\n", ...files, ".publicignore": files[".publicignore"] + "/.publicdeny\n" };
  }
  const dir = mkdtempSync(join(tmpdir(), "public-scan-suite-"));
  for (const rel of ["bin/ci-local.mjs", ".github/scripts/public-content-scan.py"]) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    copyFileSync(join(root, rel), join(dir, rel));
  }
  execFileSync("git", ["init", "-q"], { cwd: dir, env });
  const write = (rel, text) => { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), text); };
  for (const [rel, text] of Object.entries(files)) write(rel, text);
  const git = (...args) => execFileSync("git", args, { cwd: dir, env });
  git("add", "-f", "-A", "--", ...Object.keys(files));
  const scan = (extraEnv = {}) => {
    const result = spawnSync(process.execPath, ["bin/ci-local.mjs", "public-scan"], { cwd: dir, env: { ...env, ...extraEnv }, encoding: "utf8" });
    return { code: result.status, out: result.stdout + result.stderr };
  };
  return { dir, write, git, scan, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a staged personal path is refused even when the working copy is clean; staging the fix passes", () => {
  const r = repo({ ".publicignore": "/doc/\n", ".github/workflows/publish-public.yml": "", "lib/a.txt": BAD });
  try {
    r.write("lib/a.txt", "clean\n");
    const refused = r.scan();
    assert.equal(refused.code, FOUND);
    assert.match(refused.out, /lib\/a\.txt:1: user folder in a path/);
    r.git("add", "lib/a.txt");
    assert.equal(r.scan().code, 0);
  } finally { r.done(); }
});

test("the staged denylist checks generated public strings without printing a match or a rule", () => {
  const r = repo({
    ".publicignore": "/doc/\n", ".publicdeny": "# comment\n\nfixture[A-Z]{4}\n",
    "lib/bytes.ts": 'export const bytes = "fixtureabcd";\n',
    "doc/notes.md": "fixtureabcd\n", ".gitignore": "/local.txt\n", "local.txt": "fixtureabcd\n",
  });
  try {
    r.write(".publicdeny", "^other$\n");
    r.write("lib/bytes.ts", "clean\n");
    const home = join(r.dir, "test-home");
    mkdirSync(join(home, ".config/git"), { recursive: true });
    writeFileSync(join(home, ".config/git/ignore"), "lib/bytes.ts\n");
    const refused = r.scan({ HOME: home });
    assert.equal(refused.code, FOUND);
    assert.match(refused.out, /\.publicdeny matched "lib\/bytes\.ts"/);
    assert.doesNotMatch(refused.out, /fixture|notes\.md|local\.txt/i);
    r.git("add", "lib/bytes.ts");
    assert.equal(r.scan().code, 0);
    r.write(".publicdeny", "invalid[private\n");
    r.git("add", ".publicdeny");
    const invalid = r.scan();
    assert.equal(invalid.code, 1);
    assert.match(invalid.out, /public-scan tool error/);
    assert.doesNotMatch(invalid.out, /invalid\[private/);
  } finally { r.done(); }
});

test("finalize scans the proposed checkout, including new files, without staging it in the shared index", () => {
  const r = repo({
    ".publicignore": "/doc/\n", ".publicdeny": "fixture[A-Z]{4}\n",
    "lib/bytes.ts": "fixtureabcd\n",
  });
  try {
    const finalize = { OMP_FINALIZE_RUN_ID: "publication-candidate" };
    const index = () => readFileSync(join(r.dir, ".git/index"));
    const staged = index();
    r.write("lib/bytes.ts", "clean\n");
    assert.equal(r.scan(finalize).code, 0);
    assert.deepEqual(index(), staged);
    r.write("lib/new.ts", "fixturexyzq\n");
    r.write(".git/info/exclude", "/lib/new.ts\n");
    const refused = r.scan(finalize);
    assert.equal(refused.code, FOUND);
    assert.match(refused.out, /\.publicdeny matched "lib\/new\.ts"/);
    assert.doesNotMatch(refused.out, /lib\/bytes\.ts/);
    assert.deepEqual(index(), staged);
    r.git("add", "-N", "-f", "lib/new.ts");
    const home = join(r.dir, "test-home");
    r.write("test-home/.config/git/ignore", "lib/new.ts\n");
    const intent = index();
    const excluded = r.scan({ ...finalize, HOME: home, XDG_CONFIG_HOME: "" });
    assert.equal(excluded.code, FOUND);
    assert.match(excluded.out, /\.publicdeny matched "lib\/new\.ts"/);
    assert.deepEqual(index(), intent);
    assert.match(r.scan().out, /\.publicdeny matched "lib\/bytes\.ts"/);
    assert.deepEqual(index(), intent);
  } finally { r.done(); }
});

test("finalize checks changed bytes even if the checkout marks a path assume-unchanged", () => {
  const r = repo({ ".publicignore": "/doc/\n", ".publicdeny": "fixture[A-Z]{4}\n", "lib/bytes.ts": "clean\n" });
  try {
    r.git("update-index", "--assume-unchanged", "lib/bytes.ts");
    r.write("lib/bytes.ts", "fixtureabcd\n");
    const result = r.scan({ OMP_FINALIZE_RUN_ID: "publication-candidate" });
    assert.equal(result.code, FOUND);
    assert.match(result.out, /\.publicdeny matched "lib\/bytes\.ts"/);
    assert.equal(r.scan().code, 0);
  } finally { r.done(); }
});

test("finalize handles file-to-directory and directory-to-symlink replacements", () => {
  const r = repo({
    ".publicignore": "/doc/\n", "lib/foo": BAD, "lib/dir/a.ts": BAD, "lib/target/a.ts": "clean\n",
  });
  try {
    rmSync(join(r.dir, "lib/foo"));
    r.write("lib/foo/index.ts", "clean\n");
    rmSync(join(r.dir, "lib/dir"), { recursive: true });
    symlinkSync("target", join(r.dir, "lib/dir"), "dir");
    const finalize = { OMP_FINALIZE_RUN_ID: "publication-candidate" };
    const clean = r.scan(finalize);
    assert.equal(clean.code, 0, clean.out);
    r.write("lib/foo/index.ts", BAD);
    assert.match(r.scan(finalize).out, /lib\/foo\/index\.ts:1: user folder in a path/);
  } finally { r.done(); }
});

test("finalize retains absent sparse files and skips an uninitialized gitlink directory", () => {
  const r = repo({ ".publicignore": "/doc/\n", "lib/sparse.ts": BAD });
  try {
    r.git("update-index", "--add", "--cacheinfo", "160000,0123456789012345678901234567890123456789,vendor/sub");
    mkdirSync(join(r.dir, "vendor/sub"), { recursive: true });
    r.git("update-index", "--skip-worktree", "lib/sparse.ts");
    rmSync(join(r.dir, "lib/sparse.ts"));
    const finalize = { OMP_FINALIZE_RUN_ID: "publication-candidate" };
    const refused = r.scan(finalize);
    assert.equal(refused.code, FOUND);
    assert.match(refused.out, /lib\/sparse\.ts:1: user folder in a path/);
    r.write(".publicignore", "/.publicdeny\n/lib/sparse.ts\n");
    const clean = r.scan(finalize);
    assert.equal(clean.code, 0, clean.out);
  } finally { r.done(); }
});

test("a personal path under an ignored private folder is not refused", () => {
  const r = repo({ ".publicignore": "/doc/\n", ".github/workflows/publish-public.yml": "", "doc/n.md": BAD });
  try { assert.equal(r.scan().code, 0); } finally { r.done(); }
});

test("the staged .publicignore decides the selection, not the working copy", () => {
  const r = repo({ ".publicignore": "/doc/\n", ".github/workflows/publish-public.yml": "", "lib/leak.txt": BAD });
  try {
    r.write(".publicignore", "/doc/\n/lib/leak.txt\n");
    assert.equal(r.scan().code, FOUND);
    r.write(".publicignore", "/doc/\n");
    r.git("add", ".publicignore");
    r.write(".publicignore", "/doc/\n");
    // reverse: staged ignore hides the file, an unstaged edit would show it
    r.write(".publicignore", "/doc/\n/lib/leak.txt\n");
    r.git("add", ".publicignore");
    r.write(".publicignore", "/doc/\n");
    assert.equal(r.scan().code, 0);
  } finally { r.done(); }
});

test("no .publicignore in the index: a mirror skips, a private checkout that lost it fails, even with the files deleted", () => {
  const mirror = repo({ "lib/a.txt": BAD });
  try {
    const skipped = mirror.scan();
    assert.equal(skipped.code, 0);
    assert.match(skipped.out, /skipped: \.publicignore absent/);
  } finally { mirror.done(); }
  const lost = repo({ ".github/workflows/publish-public.yml": "", "lib/a.txt": BAD });
  try {
    const failed = lost.scan();
    assert.equal(failed.code, 1);
    assert.match(failed.out, /\.publicignore is missing from the index/);
  } finally { lost.done(); }
  // Deleted from the index but still in HEAD: either marker alone proves a private checkout.
  for (const kept of [[".publicignore"], [".github/workflows/publish-public.yml"], [".publicignore", ".github/workflows/publish-public.yml"]]) {
    const files = { ".publicignore": "/doc/\n", ".github/workflows/publish-public.yml": "", "lib/a.txt": "clean\n" };
    const both = repo(Object.fromEntries(Object.entries(files).filter(([name]) => name === "lib/a.txt" || kept.includes(name))));
    try {
      both.git("-c", "user.name=T", "-c", "user.email=t@example.org", "commit", "-qm", "private");
      both.git("rm", "-q", "--", ...kept);
      const failed = both.scan();
      assert.equal(failed.code, 1, `${kept.join(" + ")} deleted from the index but still in HEAD`);
      assert.match(failed.out, /\.publicignore is missing from the index/);
    } finally { both.done(); }
  }
});

test("a tracked path the archive omits (export-ignore) is not scanned and does not break the scan", () => {
  const r = repo({
    ".publicignore": "/doc/\n", ".github/workflows/publish-public.yml": "",
    ".gitattributes": "lib/ignored.txt export-ignore\n", "lib/ignored.txt": BAD, "lib/kept.txt": "clean\n",
  });
  try {
    const clean = r.scan();
    assert.equal(clean.code, 0, clean.out);
    assert.match(clean.out, /1 export-ignored/);
    r.write("lib/kept.txt", BAD);
    r.git("add", "lib/kept.txt");
    const refused = r.scan();
    assert.equal(refused.code, FOUND);
    assert.match(refused.out, /lib\/kept\.txt:1: user folder in a path/);
    assert.doesNotMatch(refused.out, /tool error/);
  } finally { r.done(); }
});

test("odd published file names are all scanned: newline, leading dash, space, non-ASCII", () => {
  const names = ["lib/line\nfeed.txt", "lib/-dash.txt", "lib/with space.txt", "lib/한글-é.txt"];
  const r = repo({ ".publicignore": "/doc/\n", ".github/workflows/publish-public.yml": "", ...Object.fromEntries(names.map((name) => [name, "clean\n"])) });
  try {
    const clean = r.scan();
    assert.equal(clean.code, 0, clean.out);
    assert.match(clean.out, new RegExp(`${names.length + 2} of ${names.length + 2} published files`));
    for (const name of names) {
      r.write(name, BAD);
      r.git("add", "--", name);
      const refused = r.scan();
      assert.equal(refused.code, FOUND, `${JSON.stringify(name)} must be scanned`);
      assert.match(refused.out, /user folder in a path/);
      assert.doesNotMatch(refused.out, /tool error/);
      r.write(name, "clean\n");
      r.git("add", "--", name);
    }
  } finally { r.done(); }
});

test("addresses are found anywhere in a line, and a long base64 line without one does not hold the scan up", { timeout: 60_000 }, () => {
  const at = "@", long = "QUJD".repeat(100_000);
  const r = repo({
    ".publicignore": "/doc/\n", ".github/workflows/publish-public.yml": "", "lib/wasm.ts": `${long}\n`,
    "lib/ok.txt": `git${at}github.com:o/r a${at}example.com node${at}24.0.1 ${at}types/node a${at}example.com${at}corp.io\n`,
  });
  try {
    // Two minutes for four such lines before 2026-12-29.
    const clean = r.scan();
    assert.equal(clean.code, 0, clean.out);
    r.write("lib/wasm.ts", `${long}\n${long};me${at}corp.io;${long}\n`);
    r.write("lib/ok.txt", `xgit${at}github.com\n`);
    r.git("add", "lib");
    const refused = r.scan();
    assert.equal(refused.code, FOUND);
    assert.match(refused.out, /lib\/wasm\.ts:2: e-mail address/);
    assert.match(refused.out, /lib\/ok\.txt:1: e-mail address/);
  } finally { r.done(); }
});

test("a tool failure is reported as a tool error, not a content finding", () => {
  // A non-UTF-8 file name makes the scanner's UTF-8 decoder crash: exit 1 without its findings header.
  const r = repo({ ".publicignore": "/doc/\n", ".github/workflows/publish-public.yml": "", "lib/a.txt": "clean\n" });
  try {
    writeFileSync(Buffer.concat([Buffer.from(join(r.dir, "lib/bad-")), Buffer.from([0xff]), Buffer.from(".txt")]), "clean\n");
    execFileSync("git", ["add", "-A"], { cwd: r.dir, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
    const failed = r.scan();
    assert.equal(failed.code, 1);
    assert.match(failed.out, /public-scan tool error: python3 scan exited 1/);
    assert.doesNotMatch(failed.out, /personal-looking strings found/);
  } finally { r.done(); }
});

test("a tracked file the mirror's git add -A drops because .gitignore ignores it is not scanned", () => {
  const r = repo({
    ".publicignore": "/doc/\n", ".github/workflows/publish-public.yml": "",
    ".gitignore": "ignored.txt\nsub/*.log\n", "ignored.txt": BAD, "sub/a.log": BAD, "lib/kept.txt": "clean\n",
  });
  try {
    const clean = r.scan();
    assert.equal(clean.code, 0, clean.out);
    assert.match(clean.out, /2 gitignored/);
    r.write("lib/kept.txt", BAD);
    r.git("add", "lib/kept.txt");
    assert.equal(r.scan().code, FOUND);
  } finally { r.done(); }
});

test("a staged gitlink (submodule pointer) is skipped, not reported as a missing archive member", () => {
  const r = repo({ ".publicignore": "/doc/\n", ".github/workflows/publish-public.yml": "", "lib/kept.txt": "clean\n" });
  try {
    r.git("update-index", "--add", "--cacheinfo", "160000,0123456789012345678901234567890123456789,vendor/sub");
    const result = r.scan();
    assert.equal(result.code, 0, result.out);
    assert.doesNotMatch(result.out, /tool error/);
    r.write("lib/kept.txt", BAD);
    r.git("add", "lib/kept.txt");
    assert.equal(r.scan().code, FOUND);
  } finally { r.done(); }
});

test("only the extracted tree's own .gitignore files drop a file: user, config and template ignore sources do not", () => {
  const outside = mkdtempSync(join(tmpdir(), "public-scan-ignore-"));
  try {
    mkdirSync(join(outside, "xdg/git"), { recursive: true });
    mkdirSync(join(outside, "template/info"), { recursive: true });
    writeFileSync(join(outside, "xdg/git/ignore"), "lib/leak.txt\n");
    writeFileSync(join(outside, "excludes"), "lib/leak.txt\n");
    writeFileSync(join(outside, "template/info/exclude"), "lib/leak.txt\n");
    const sources = {
      "XDG ignore file": { XDG_CONFIG_HOME: join(outside, "xdg") },
      "core.excludesFile": { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.excludesFile", GIT_CONFIG_VALUE_0: join(outside, "excludes") },
      "template info/exclude": { GIT_TEMPLATE_DIR: join(outside, "template") },
    };
    for (const [label, extra] of Object.entries(sources)) {
      const r = repo({ ".publicignore": "/doc/\n", ".github/workflows/publish-public.yml": "", "lib/leak.txt": BAD });
      try {
        const refused = r.scan(extra);
        assert.equal(refused.code, FOUND, `${label}: ${refused.out}`);
        assert.match(refused.out, /lib\/leak\.txt:1: user folder in a path/, label);
      } finally { r.done(); }
    }
  } finally { rmSync(outside, { recursive: true, force: true }); }
});

test("a nested .gitignore with a negation pattern behaves as git does", () => {
  const r = repo({
    ".publicignore": "/doc/\n", ".github/workflows/publish-public.yml": "",
    "sub/.gitignore": "*.txt\n!keep.txt\n", "sub/drop.txt": BAD, "sub/keep.txt": BAD,
  });
  try {
    const refused = r.scan();
    assert.equal(refused.code, FOUND);
    assert.match(refused.out, /sub\/keep\.txt:1: user folder in a path/);
    assert.doesNotMatch(refused.out, /sub\/drop\.txt/);
    assert.match(refused.out, /1 gitignored/);
  } finally { r.done(); }
});
