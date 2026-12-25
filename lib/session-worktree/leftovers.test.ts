import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { reviewLeftovers } from "./leftovers";

const root = mkdtempSync(join(tmpdir(), "cuelo-leftovers-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const main = join(root, "main");
const target = "refs/remotes/origin/main";
function git(cwd: string, ...args: string[]) {
  const out = Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd });
  if (out.exitCode) throw new Error(out.stderr.toString());
  return out.stdout.toString().trim();
}
const put = (tree: string, path: string, text: string) => {
  mkdirSync(dirname(join(tree, path)), { recursive: true });
  writeFileSync(join(tree, path), text);
};
const publish = () => {
  git(main, "add", "-A");
  git(main, "commit", "-qm", "publish");
  git(main, "update-ref", target, "HEAD");
};

git(root, "init", "-q", "-b", "main", main);
for (const path of ["a.ts", "b.ts", "gone.ts", "run.sh"]) put(main, path, "base\n");
publish();
const tree = (name: string) => {
  const path = join(root, name);
  git(main, "worktree", "add", "-q", "-b", `wt/${name}`, path, "HEAD");
  return path;
};
const landed = tree("landed"), partial = tree("partial"), draft = tree("draft"), committed = tree("committed"), odd = tree("odd");
// 게시본은 두 번 나아간다. 첫 게시 내용을 든 worktree도 이미 반영된 것이다.
put(main, "a.ts", "first\n");
put(main, "새 파일.ts", "added\n");
rmSync(join(main, "gone.ts"));
publish();
put(main, "a.ts", "second\n");
publish();

test("changes whose content was published, now or earlier, make the worktree cleanable", async () => {
  put(landed, "a.ts", "first\n");
  put(landed, "새 파일.ts", "added\n");
  rmSync(join(landed, "gone.ts"));
  expect(await reviewLeftovers(landed, target)).toEqual({ kind: "published", published: 3, unpublished: 0, archive: 0, unmergedCommits: 0, examples: [] });
});

test("one unpublished edit, a mode change or an unmerged commit keeps the worktree unpublished", async () => {
  put(partial, "a.ts", "second\n");
  put(partial, "b.ts", "mine\n");
  expect(await reviewLeftovers(partial, target)).toMatchObject({ kind: "unpublished", published: 1, unpublished: 1, examples: ["b.ts"] });
  git(partial, "checkout", "--", "b.ts");
  chmodSync(join(partial, "run.sh"), 0o755);
  expect(await reviewLeftovers(partial, target)).toMatchObject({ kind: "unpublished", unpublished: 1, examples: ["run.sh"] });
  put(committed, "b.ts", "mine\n");
  git(committed, "commit", "-qam", "own");
  expect(await reviewLeftovers(committed, target)).toMatchObject({ kind: "unpublished", published: 0, unmergedCommits: 1 });
});

test("work that is only staged counts, even when the file itself matches the published content", async () => {
  git(partial, "checkout", "--", ".");
  put(partial, "b.ts", "staged only\n");
  git(partial, "add", "b.ts");
  put(partial, "b.ts", "base\n");
  expect(await reviewLeftovers(partial, target)).toMatchObject({ kind: "unpublished", unpublished: 1, examples: ["b.ts"] });
  git(partial, "reset", "-q", "--hard");
  put(partial, "a.ts", "second\n");
  git(partial, "add", "a.ts");
  expect(await reviewLeftovers(partial, target)).toMatchObject({ kind: "published", published: 1 });
});

test("unpublished mockups and captures ask for safekeeping, and a deleted base file is not published", async () => {
  for (const name of ["A-1440.png", "A-390.png", "index.html"]) put(draft, name, name);
  put(draft, "build.mjs", "script\n");
  expect(await reviewLeftovers(draft, target)).toMatchObject({ kind: "archive", archive: 3, unpublished: 1 });
  rmSync(join(draft, "b.ts"));
  rmSync(join(draft, "run.sh"));
  rmSync(join(draft, "a.ts"));
  expect(await reviewLeftovers(draft, target)).toMatchObject({ kind: "unpublished", unpublished: 4 });
});

test("a file it cannot compare is never called published, and a missing target is an error", async () => {
  symlinkSync("a.ts", join(odd, "새 파일.ts"));
  expect(await reviewLeftovers(odd, target)).toMatchObject({ kind: "unpublished", published: 0, unpublished: 1 });
  const before = readdirSync(odd);
  await expect(reviewLeftovers(odd, "refs/remotes/origin/none")).rejects.toThrow();
  expect(readdirSync(odd)).toEqual(before);
});
