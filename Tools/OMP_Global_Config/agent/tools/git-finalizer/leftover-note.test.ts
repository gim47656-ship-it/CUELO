import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { leftoverNote } from "./leftover-note";

const root = mkdtempSync(join(tmpdir(), "cuelo-leftover-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const git = (cwd: string, ...args: string[]) => {
  const out = Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd });
  if (out.exitCode) throw new Error(out.stderr.toString());
  return out.stdout.toString().trim();
};

test("names other worktrees that still hold the published content uncommitted, and changes nothing in them", async () => {
  const main = join(root, "main"), source = join(root, "source"), other = join(root, "other"), publisher = join(root, "publisher");
  git(root, "init", "-q", "-b", "main", main);
  writeFileSync(join(main, "a.txt"), "old\n");
  writeFileSync(join(main, "gone.txt"), "old\n");
  git(main, "add", ".");
  git(main, "commit", "-qm", "base");
  for (const tree of [source, other, publisher]) git(main, "worktree", "add", "-q", "-b", `wt/${tree.split("/").at(-1)}`, tree);

  // `source` holds the work the publisher copied, plus one change that was never published.
  for (const tree of [source, publisher]) {
    writeFileSync(join(tree, "a.txt"), "new\n");
    writeFileSync(join(tree, "b.txt"), "added\n");
    rmSync(join(tree, "gone.txt"));
  }
  writeFileSync(join(source, "draft.txt"), "mine\n");
  // `other` changed the same file differently, so nothing of it is published.
  writeFileSync(join(other, "a.txt"), "different\n");
  git(publisher, "add", "-A");
  git(publisher, "commit", "-qm", "publish");
  const files = ["a.txt", "b.txt", "gone.txt"];

  const note = await leftoverNote(publisher, git(publisher, "rev-parse", "HEAD"), files);
  expect(note).toContain(`- ${source}: 게시한 내용과 같은 파일 3개`);
  expect(note).toContain("그 밖의 변경 1개");
  expect(note).not.toContain(other);
  expect(note).not.toContain(publisher);
  expect(existsSync(join(source, "b.txt"))).toBe(true);
  expect(readFileSync(join(source, "a.txt"), "utf8")).toBe("new\n");
  // A published file at the end of a long list still counts; one staged with other content does not.
  const many = [...Array.from({ length: 500 }, (_, i) => `x${i}.txt`), "b.txt"];
  expect(await leftoverNote(publisher, "HEAD", many)).toContain("같은 파일 1개(b.txt)");
  writeFileSync(join(source, "a.txt"), "staged\n");
  git(source, "add", "a.txt");
  writeFileSync(join(source, "a.txt"), "new\n");
  expect(await leftoverNote(publisher, "HEAD", ["a.txt"])).toBeUndefined();

  // Nothing left, or nothing readable: no note.
  git(source, "stash", "-qu");
  expect(await leftoverNote(publisher, "HEAD", files)).toBeUndefined();
  expect(await leftoverNote(join(root, "missing"), "HEAD", files)).toBeUndefined();
});
