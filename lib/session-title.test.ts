import assert from "node:assert/strict";
import test from "node:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";

import { findFirstUserMessage, findFirstTitleSource, truncateTitle } from "./session-title";
import { composeDocumentPrompt } from "./document-attachments";

type MessageOf<R extends AgentMessage["role"]> = Extract<AgentMessage, { role: R }>;
/** The fields the fixtures set, taken from the real message types; the title helpers read nothing else. */
type TitleFixture =
  | Pick<MessageOf<"user">, "role" | "content">
  | Pick<MessageOf<"assistant">, "role" | "content">
  | Pick<MessageOf<"compactionSummary">, "role" | "summary">;
/** Required message fields the title helpers never read (timestamps, usage, model) are absent from the fixtures. */
const messagesOf = (items: readonly TitleFixture[]) => items as unknown as AgentMessage[];

test("finds the first user message with usable text", () => {
  const messages: TitleFixture[] = [
    { role: "assistant", content: [{ type: "text", text: "hi" }] },
    { role: "user", content: [{ type: "image", data: "…", mimeType: "image/png" }] },
    { role: "user", content: [{ type: "text", text: "  Fix the SSE reconnect  " }] },
    { role: "user", content: "later" },
  ];
  assert.equal(findFirstUserMessage(messagesOf(messages)), "Fix the SSE reconnect");
});

test("accepts plain string content", () => {
  assert.equal(findFirstUserMessage(messagesOf([{ role: "user", content: "Ship the release" }])), "Ship the release");
});

test("hides extracted document context from session titles and previews", () => {
  const prompt = composeDocumentPrompt("Review the attachment", [{
    name: "manual.pdf",
    mimeType: "application/pdf",
    size: 42,
    text: "private extracted body",
  }]);
  assert.equal(findFirstUserMessage(messagesOf([{ role: "user", content: prompt }])), "Review the attachment");
  assert.equal(findFirstUserMessage(messagesOf([{ role: "user", content: [{ type: "text", text: prompt }] }])), "Review the attachment");
});

test("returns undefined when no user turn carries text", () => {
  assert.equal(findFirstUserMessage(messagesOf([{ role: "assistant", content: [{ type: "text", text: "hi" }] }])), undefined);
});

test("collapses whitespace and caps the title length", () => {
  assert.equal(truncateTitle("  Improve   worktree\ngrouping "), "Improve worktree grouping");
  assert.equal(Array.from(truncateTitle("x".repeat(200))).length, 80);
});

test("falls back to the compaction summary after compaction removed all user messages", () => {
  const messages: TitleFixture[] = [
    { role: "compactionSummary", summary: "  The session migrated worktrees and rebuilt the sidebar.  " },
  ];
  assert.equal(findFirstTitleSource(messagesOf(messages)), "  The session migrated worktrees and rebuilt the sidebar.  ");
});

test("prefers a real user turn over the compaction summary", () => {
  const messages: TitleFixture[] = [
    { role: "compactionSummary", summary: "stale summary" },
    { role: "user", content: "Fix the SSE reconnect" },
  ];
  assert.equal(findFirstTitleSource(messagesOf(messages)), "Fix the SSE reconnect");
});

test("returns undefined when nothing can name the session", () => {
  assert.equal(findFirstTitleSource(messagesOf([{ role: "assistant", content: [{ type: "text", text: "hi" }] }])), undefined);
  assert.equal(findFirstTitleSource(messagesOf([{ role: "compactionSummary", summary: "" }])), undefined);
});
