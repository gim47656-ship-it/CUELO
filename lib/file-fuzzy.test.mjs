import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  return import("./file-fuzzy.ts");
}

test("builds closed file mentions and quotes paths containing spaces", async () => {
  const { buildAtMentionText } = await loadSubject();

  assert.equal(buildAtMentionText("notes/todo.md", false), "@notes/todo.md ");
  assert.equal(buildAtMentionText("project files/design brief.md", false), "@\"project files/design brief.md\" ");
});

test("builds line-scoped file mentions", async () => {
  const { buildFileLineMentionText } = await loadSubject();

  assert.equal(buildFileLineMentionText("src/app.ts", 12, 12), "@src/app.ts:12 ");
  assert.equal(buildFileLineMentionText("src/app.ts", 18, 12), "@src/app.ts:12-18 ");
  assert.equal(
    buildFileLineMentionText("project files/app.ts", 3, 9),
    "@\"project files/app.ts\":3-9 ",
  );
  assert.equal(buildFileLineMentionText("src/app.ts", 0, 0), "@src/app.ts:1 ");
});

test("file suggestions rank basenames, directory drill-down and subsequences across the whole index", async () => {
  const { buildEntriesFromFiles, filterFileEntries } = await loadSubject();
  const entries = buildEntriesFromFiles(["z/Chat", "Chat/deep/alpha", "ChatPref", "aChat.ts", "ch_a_t.js", "nested/Chat.ts", "path/to/index"]);
  const paths = (query, limit) => filterFileEntries(entries, query, limit).map(row => row.path);
  assert.deepEqual(paths("chat"), ["Chat", "z/Chat", "ChatPref", "nested/Chat.ts", "aChat.ts", "Chat/deep", "Chat/deep/alpha", "ch_a_t.js"]);
  assert.deepEqual(paths("chat/"), ["Chat/deep", "Chat/deep/alpha"]);
  assert.deepEqual(paths("ptoi"), ["path/to/index"]);
  assert.deepEqual(paths("chat", 2), ["Chat", "z/Chat"]);
  assert.deepEqual(paths("chat", 0), []);
});

test("file ranking respects UTF-16, mutable listings, stable ties and cross-project switches", async () => {
  const { buildEntriesFromFiles, filterFileEntries } = await loadSubject();
  const first = buildEntriesFromFiles(["경로/문서.md", "İtem", "x/𐐀", "a.ts", "a.ts"]);
  const second = buildEntriesFromFiles(["문서.md", "x/문서.md"]);
  assert.equal(filterFileEntries(first, "ㄱ").length, 0);
  assert.equal(filterFileEntries(first, "경문")[0].path, "경로/문서.md");
  assert.equal(filterFileEntries(first, "i" + String.fromCharCode(775))[0].path, "İtem");
  assert.equal(filterFileEntries(first, String.fromCharCode(0xd801))[0].path, "x/𐐀");
  assert.equal(filterFileEntries(second, "문서")[0].path, "문서.md");
  const twins = filterFileEntries(first, "a.ts");
  assert.equal(twins[0], first.find(row => row.path === "a.ts"));
  twins[1].isDir = true;
  assert.equal(filterFileEntries(first, "a.ts")[0], twins[1]);
  twins[0].path = "새 경로/a";
  assert.deepEqual(filterFileEntries(first, "a.ts"), [twins[1]]);
  assert.equal(filterFileEntries(first, "새 경로/a")[0], twins[0]);
  assert.deepEqual(filterFileEntries(second.reverse(), "문서", -1).map(e => e.path), ["문서.md"]);
});
