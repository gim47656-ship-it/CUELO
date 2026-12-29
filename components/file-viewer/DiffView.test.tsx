import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nProvider } from "@/hooks/useI18n";
import { DiffView } from "./DiffView";

function renderPatch(patch: string) {
  const html = renderToStaticMarkup(<I18nProvider><DiffView patch={patch} /></I18nProvider>);
  return html.replaceAll("</div>", "\n").replace(/<[^>]+>/g, "").trimEnd().split("\n");
}

test("keeps Git order, whitespace and line numbers across separate hunks", () => {
  const patch = [
    "--- a/notes.md", "+++ b/notes.md",
    "@@ -1,4 +1,5 @@", " first", "--- legacy", "-  old detail",
    "+++ current", "+  new detail", "+\tthird  line  ", " ",
    "@@ -21,2 +22,2 @@ context 20", " context 21", "-old ending",
    "\\ No newline at end of file", "+new ending", "\\ No newline at end of file",
  ];
  expect(renderPatch(patch.join("\r\n"))).toEqual([
    "@@ -1,4 +1,5 @@", "1 first", "2--- legacy", "3-  old detail",
    "2+++ current", "3+  new detail", "4+\tthird  line  ", "5 ",
    "@@ -21,2 +22,2 @@ context 20", "22 context 21", "22-old ending",
    "\\ No newline at end of file", "23+new ending", "\\ No newline at end of file",
  ]);
});

test("numbers one-sided changes on the non-empty side and keeps the empty state", () => {
  expect(renderPatch("@@ -0,0 +1,2 @@\n+one\n+two\n")).toEqual(["@@ -0,0 +1,2 @@", "1+one", "2+two"]);
  expect(renderPatch("@@ -1,2 +0,0 @@\n-one\n-two\n")).toEqual(["@@ -1,2 +0,0 @@", "1-one", "2-two"]);
  expect(renderPatch("@@ -1 +1 @@\n unchanged\n")).toEqual(["No changes"]);
});
