import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MarkdownBody } from "../MarkdownBody";
import { MessageView } from "../MessageView";
import { I18nProvider } from "../../hooks/useI18n";
import { A2uiSessionProvider } from "./A2uiSession";

test("card detection skips non-text objects without serializing attachments", () => {
  const image = { type: "image", toJSON() { throw new Error("not serializable"); } };
  const view = (
    <A2uiSessionProvider
      sessionKey="chat"
      messages={[{ role: "user", content: [image, { type: "text", text: "hello" }] }]}
      onSend={async () => { throw new Error("unexpected send"); }}
    >
      transcript
    </A2uiSessionProvider>
  );
  const html = renderToStaticMarkup(view);
  assert.equal(html, "transcript");
});

const render = (markdown: string) => renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(MarkdownBody, null, markdown)));

const card = '```a2ui\n[{"version":"1.0","createSurface":{"surfaceId":"plan","catalogId":"cuelo"}}]\n```';
const action = '카드 동작: choose (plan)\n\n```a2ui-action\n{"version":"1.0","action":{"name":"choose","surfaceId":"plan","sourceComponentId":"b","timestamp":"t","context":{}}}\n```';

// Panes without a session store (the side chat) and server rendering must show
// the block as ordinary code, without loading the A2UI renderer.
test("an a2ui fence outside a chat session renders as a plain code block", () => {
  const html = render(`before\n\n${card}\n\nafter`);
  assert.match(html, /createSurface/);
  assert.match(html, /before/);
  assert.match(html, /after/);
  assert.doesNotMatch(html, /a2ui-answer/);
});

test("an a2ui-action message outside a chat session stays readable text", () => {
  const html = render(action);
  assert.match(html, /카드 동작: choose/);
  assert.match(html, /sourceComponentId/);
});

test("a user action message outside a chat session is shown as written, not as a chip", () => {
  const html = renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(MessageView, { message: { role: "user", content: action } })));
  assert.doesNotMatch(html, /a2ui-action-chip/);
  assert.match(html, /카드 동작: choose/);
  assert.match(html, /sourceComponentId/);
});
