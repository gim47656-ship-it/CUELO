import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { I18nProvider } from "@/hooks/useI18n";
import Home from "@/app/page";
import type { SessionData } from "@/hooks/useAgentSession";
import type { AgentMessage, SessionInfo } from "@/lib/types";
import { SafeMarkdownBody } from "./message-view/shared";
import { MarkdownBody } from "./MarkdownBody";
import { AppShell } from "./AppShell";
import { ChatWindow } from "./ChatWindow";
import { RunStatusBar } from "./chat-window/RunStatusBar";

function seed(id: string): { session: SessionInfo; initialSessionData: SessionData } {
  const messages: AgentMessage[] = [];
  for (let i = 0; i < 24; ++i) {
    messages.push({ role: "user", content: `Question ${id}-${i}`, timestamp: i * 1000 });
    messages.push({ role: "assistant", provider: "local", model: "test", timestamp: i * 1000 + 900,
      content: [{ type: "text", text: `**Answer ${id}-${i}**` }] });
  }
  const entryIds = messages.map((_, i) => `${id}-${i}`);
  const session = { id, path: `/test/${id}`, cwd: "/test", created: "", modified: "", messageCount: messages.length, firstMessage: "Question" };
  return {
    session,
    initialSessionData: {
      sessionId: id, filePath: session.path, totalActiveMs: 0, tree: [], leafId: entryIds.at(-1)!,
      context: { messages, entryIds, thinkingLevel: "auto", model: null },
    },
  };
}

test("fresh page starts Studio without a second workspace or composer", () => {
  const html = renderToStaticMarkup(
    <SearchParamsContext.Provider value={new URLSearchParams()}>
      <Home />
    </SearchParamsContext.Provider>,
  );
  expect(html).toContain('rel="modulepreload" href="/studio/studio.js" crossorigin="anonymous"');
  expect(html).toContain('rel="preload" href="/studio/studio_bg.wasm" as="fetch" type="application/wasm" crossorigin="anonymous"');
  expect(html).toContain('class="studio-island"');
  expect(html).not.toContain('class="workspace-shell"');
  expect(html).not.toContain("<textarea");
  expect(html).toContain("Open workspace");
});

test("shell paints the navigator and header before the client geometry is known", () => {
  const html = renderToStaticMarkup(
    <SearchParamsContext.Provider value={new URLSearchParams()}>
      <I18nProvider><AppShell entry="workspace" /></I18nProvider>
    </SearchParamsContext.Provider>,
  );
  expect(html).toContain('class="workspace-shell"');
  expect(html).toContain('id="session-sidebar"');
  expect(html).toContain('class="workspace-header-seam"');
  expect(html).toContain('id="workspace-transcript"');
  expect(html).not.toContain('class="workspace-command-layer"');
});

test("a replacement keeps the history, question markers and input; warmed views never reuse another session's data", () => {
  const render = (id: string, replace = false) => renderToStaticMarkup(
    <I18nProvider><ChatWindow {...seed(id)} newSessionCwd={null}
      transcriptReplacement={replace ? <aside>Inspector</aside> : null} /></I18nProvider>,
  );
  const first = render("alpha");
  expect(first).not.toContain("Question alpha-0");
  expect(first).toContain("Question alpha-23");
  expect(first).toContain("<strong>Answer alpha-23</strong>");
  expect(first).toContain('data-chat-question=""');
  const next = render("beta", true);
  expect(next).toContain("<aside>Inspector</aside>");
  expect(next).toContain("Question beta-23");
  expect(next).toContain('class="chat-composer-textarea"');
  expect(next).not.toContain("alpha-23");
});

test("a split-pane status line is read-only; the primary pane offers the work log", () => {
  const props = { activity: { kind: "subagents" as const, count: 2 }, stage: "check", startedAt: null, counts: { files: 3, toolCalls: 4 } };
  const idle = renderToStaticMarkup(<I18nProvider><RunStatusBar {...props} /></I18nProvider>);
  const active = renderToStaticMarkup(<I18nProvider><RunStatusBar {...props} onOpen={() => { throw Error("render must not open the log"); }} /></I18nProvider>);
  expect(idle).toContain('<div class="run-status-bar"');
  expect(active).toMatch(/<button[^>]*class="run-status-bar"/);
  expect(active).toContain('class="run-status-stage">check');
  const failed = renderToStaticMarkup(<I18nProvider><RunStatusBar {...props} activity={{ kind: "failed" }} /></I18nProvider>);
  expect(failed).toContain("Answer failed");
});

test("native prose and the full Markdown adapter agree; markup, math, links and complex syntax keep the sanitizer", () => {
  for (const text of ["안녕하세요. Hello.", "**Hello** 세계 *next*", "a **한국어** b **中文** c", "기록 🙂 끝", "1. item",
    "www.example.org", "WWW.example.org", "a * b", "  indented", "<img src=x onerror=bad()>", "a **b**.",
    "# Heading", "[doc](javascript:alert(1))", "line\nnext", "a &amp; b", "**a** **b**", "a \u0000 b", "a $x$ b",
    "***strong***", "a **b *x* c**", "a **b** c".repeat(80), "x".repeat(4097)]) {
    const expected = renderToStaticMarkup(<MarkdownBody className="message">{text}</MarkdownBody>);
    const actual = renderToStaticMarkup(<I18nProvider><SafeMarkdownBody className="message">{text}</SafeMarkdownBody></I18nProvider>);
    expect(actual).toBe(expected);
  }
});
