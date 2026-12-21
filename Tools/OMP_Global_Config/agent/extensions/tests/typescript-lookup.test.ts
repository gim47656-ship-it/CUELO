import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { typeScriptFrom } from "../lib/cross-review";

// /tmp directly, not tmpdir(): a TMPDIR inside a checkout has a real node_modules/typescript above the "no install" fixture.
const root = mkdtempSync("/tmp/ts-lookup-");
afterAll(() => rmSync(root, { recursive: true, force: true }));

function fakeTypeScript(dir: string, body: string): string {
  const pkg = join(dir, "node_modules", "typescript");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "typescript", main: "index.js" }));
  writeFileSync(join(pkg, "index.js"), body);
  const anchor = join(dir, "src", "deep", "entry.ts");
  mkdirSync(join(dir, "src", "deep"), { recursive: true });
  return anchor;
}

const parserShape = `const fn = () => undefined;
module.exports = { marker: "good", ScriptTarget: { Latest: 99 }, ScriptKind: { TS: 3, TSX: 4, JS: 1, JSX: 2 },
  createSourceFile: fn, createPrinter: fn, getLeadingCommentRanges: fn, getTrailingCommentRanges: fn };`;

test("a location without node_modules finds nothing instead of resolving the bare name elsewhere", () => {
  const bare = join(root, "bare", "extensions", "lib", "cross-review.ts");
  mkdirSync(join(root, "bare", "extensions", "lib"), { recursive: true });
  expect(typeScriptFrom([bare])).toBeNull();
});

test("the nearest copy decides an anchor and a wrong shape moves on to the next anchor", () => {
  const wrong = fakeTypeScript(join(root, "wrong"), "module.exports = { version: '7.1.2' };");
  const good = fakeTypeScript(join(root, "good"), parserShape);
  expect((typeScriptFrom([wrong, good]) as unknown as { marker?: string } | null)?.marker).toBe("good");
  expect(typeScriptFrom([wrong])).toBeNull();
});
