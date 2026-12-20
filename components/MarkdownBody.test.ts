import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MarkdownBody } from "./MarkdownBody";
import { normalizeDisplayMath } from "../lib/markdown";
import { resolveLocalFileLink } from "../lib/file-links";


function renderMarkdown(markdown: string) {
  return renderToStaticMarkup(
    // eslint-disable-next-line react/no-children-prop -- MarkdownBodyProps requires children, so the typed createElement overload only accepts it in props
    React.createElement(MarkdownBody, {
      cwd: "/home/me/project",
      onOpenFile() {},
      children: markdown,
    }),
  );
}

test("opens non-file markdown links in a safe new tab", () => {
  const html = renderMarkdown("[docs](https://example.com/docs)");

  assert.match(
    html,
    /<a (?=[^>]*href="https:\/\/example\.com\/docs")(?=[^>]*target="_blank")(?=[^>]*rel="noopener noreferrer")[^>]*>docs<\/a>/,
  );
  assert.doesNotMatch(html, /\snode=/);
});

test("keeps local file markdown links in the app", () => {
  const html = renderMarkdown("[file](components/MarkdownBody.tsx)");

  assert.match(html, /<a href="components\/MarkdownBody\.tsx">file<\/a>/);
  assert.doesNotMatch(html, /target=|rel=|\snode=/);
});

test("keeps bare numeric file links actionable through the Markdown sanitizers", () => {
  const html = renderMarkdown("[range](file.ts:10-25) [line](file.ts:10:5) [hash](file.ts#L10-L25)");

  assert.match(html, /<a href="\.\/file\.ts:10-25">range<\/a>/);
  assert.match(html, /<a href="\.\/file\.ts:10:5">line<\/a>/);
  assert.match(html, /<a href="file\.ts#L10-L25">hash<\/a>/);
  assert.doesNotMatch(html, /target=/);
});

test("does not change Markdown handling for other URL schemes", () => {
  const html = renderMarkdown("[blocked](javascript:123) [unknown](scheme:123) [mail](mailto:user@example.com) [web](https://example.com/file.ts:10-25)");

  assert.match(html, /<a target="_blank" rel="noopener noreferrer">blocked<\/a>/);
  assert.match(html, /<a target="_blank" rel="noopener noreferrer">unknown<\/a>/);
  assert.match(html, /<a href="mailto:user@example\.com" target="_blank"/);
  assert.match(html, /<a href="https:\/\/example\.com\/file\.ts:10-25" target="_blank"/);
});

test("keeps local video and file URL links in the app with their source locations", () => {
  const cases = [
    ["file:///home/me/project/out.mp4", { filePath: "/home/me/project/out.mp4" }],
    ["./out.mp4", { filePath: "/home/me/project/out.mp4" }],
    ["/home/me/project/out.mp4", { filePath: "/home/me/project/out.mp4" }],
    ["file:///home/me/project/file.ts#L10", { filePath: "/home/me/project/file.ts", lines: { startLine: 10, endLine: 10 } }],
    ["file:///home/me/project/file.ts:10", { filePath: "/home/me/project/file.ts", lines: { startLine: 10, endLine: 10 } }],
    ["file:///C:/Users/me/out.mp4#L10-L12", { filePath: "C:/Users/me/out.mp4", lines: { startLine: 10, endLine: 12 } }],
    ["file://server/share/out.mp4:10", { filePath: "//server/share/out.mp4", lines: { startLine: 10, endLine: 10 } }],
  ] as const;

  for (const [href, expected] of cases) {
    const html = renderMarkdown(`[개선 영상 바로 열기](${href})`);
    const rendered = /<a href="([^"]*)">개선 영상 바로 열기<\/a>/.exec(html)?.[1];
    assert.equal(rendered?.replaceAll("&amp;", "&"), href, html);
    // The click handler opens exactly what the resolver returns for the rendered href.
    assert.deepEqual(resolveLocalFileLink(rendered, "/home/me/project"), expected, href);
  }
});

test("still strips dangerous link schemes when file URLs are allowed", () => {
  const html = renderMarkdown([
    "[js](javascript:alert(1)) [data](data:text/html,x) [vb](vbscript:msgbox) [upper](FILE:///etc/passwd)",
    '<a href="javascript:alert(1)">rawjs</a> <a href="data:text/html,x">rawdata</a> <a href="vbscript:x">rawvb</a>',
    "[bad](file://[x/y)",
  ].join("\n\n"));

  for (const label of ["js", "data", "vb", "upper", "rawjs", "rawdata", "rawvb", "bad"]) {
    assert.match(html, new RegExp(`<a target="_blank" rel="noopener noreferrer">${label}</a>`), label);
  }
  assert.doesNotMatch(html, /javascript:|data:|vbscript:|file:/i);
});

test("does not keep file URL links when no file opener is attached", () => {
  const html = renderToStaticMarkup(
    // eslint-disable-next-line react/no-children-prop -- MarkdownBodyProps requires children, so the typed createElement overload only accepts it in props
    React.createElement(MarkdownBody, {
      cwd: "/home/me/project",
      children: "[video](file:///home/me/project/out.mp4) [js](javascript:alert(1)) [rel](./out.mp4)",
    }),
  );

  assert.match(html, /<a target="_blank" rel="noopener noreferrer">video<\/a>/);
  assert.match(html, /<a target="_blank" rel="noopener noreferrer">js<\/a>/);
  assert.match(html, /<a href="\.\/out\.mp4" target="_blank" rel="noopener noreferrer">rel<\/a>/);
  assert.doesNotMatch(html, /file:|javascript:/);
});

test("keeps single-tilde CJK numeric ranges literal instead of striking them", () => {
  const html = renderMarkdown("5~7U 保证金 × 100~200倍杠杆");

  assert.doesNotMatch(html, /<del>/);
  assert.match(html, /5~7U/);
  assert.match(html, /100~200倍/);
});

test("still renders double-tilde strikethrough", () => {
  const html = renderMarkdown("~~gone~~");

  assert.match(html, /<del>gone<\/del>/);
});

test("renders LaTeX parenthesis delimiters as inline math", () => {
  const html = renderMarkdown(String.raw`射线为 \(r_c = K^{-1}p\)。`);

  assert.match(html, /class="katex"/);
  assert.match(html, /r_c/);
});

test("renders paired LaTeX bracket delimiters as display math", () => {
  const html = renderMarkdown(String.raw`\[
P(\lambda)=o_b+\lambda r_b
\]`);
  const oneLineHtml = renderMarkdown(String.raw`\[P(\lambda)=o_b+\lambda r_b\]`);

  assert.match(html, /class="katex-display"/);
  assert.match(html, /lambda/);
  assert.match(oneLineHtml, /class="katex-display"/);
});

test("leaves an unmatched LaTeX bracket delimiter unchanged", () => {
  const markdown = String.raw`before
\[
x + y
after`;

  assert.equal(normalizeDisplayMath(markdown), markdown);
});

test("does not normalize LaTeX delimiters inside Markdown code", () => {
  const markdown = "    \\(indented\\)\n\n`code\n\\(inline\\)`\n\n```text\n\\[\nfenced\n\\]\n```";

  assert.equal(normalizeDisplayMath(markdown), markdown);
});

test("does not normalize LaTeX delimiters inside raw HTML code", () => {
  const markdown = "<code>\\(inline\\)</code>\n\n<pre>\n\\(block\\)\n</pre>";

  assert.equal(normalizeDisplayMath(markdown), markdown);
});

test("does not normalize escaped delimiters or link destinations", () => {
  const escaped = String.raw`Literal: \\(x+y\\).`;
  const link = String.raw`[docs](https://example.com/\(manual\))`;

  assert.equal(normalizeDisplayMath(escaped), escaped);
  assert.equal(normalizeDisplayMath(link), link);
});
