import assert from "node:assert/strict";
import { after, test } from "node:test";
import React from "react";
import { clearDraft, getDraft } from "@/lib/draft-store";
import { installDom, settle, typeInto } from "@/lib/test-dom";

const dom = installDom();
after(() => dom.restore());

const { createRoot } = await import("react-dom/client");
const { I18nProvider } = await import("@/hooks/useI18n");
const { ChatInput } = await import("../ChatInput");
type ChatInputHandle = import("./useComposerDraft").ChatInputHandle;

async function mount(draftKey: string, ref?: React.Ref<ChatInputHandle>, props: Partial<React.ComponentProps<typeof ChatInput>> = {}) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const show = async (key: string) => {
    await settle(() => root.render(React.createElement(I18nProvider, null,
      React.createElement(ChatInput, { onSend() {}, onAbort() {}, onCompact() {}, isStreaming: false, ...props, draftKey: key, ref }))));
  };
  await show(draftKey);
  return {
    show,
    textarea: () => container.querySelector("textarea")!,
    superModeOn: () => container.querySelector("textarea")!.hasAttribute("aria-describedby"),
    toggles: () => [...container.querySelectorAll<HTMLButtonElement>("button.composer-chip[aria-pressed]")],
    async click(button: HTMLButtonElement) {
      await settle(() => button.click());
    },
    async close() {
      await settle(() => root.unmount());
      container.remove();
    },
  };
}

test("text typed while a new chat gets its id stays in the composer under that id", async () => {
  const provisional = "new:/tmp/promote";
  const view = await mount(provisional);
  try {
    await settle(() => typeInto(view.textarea(), "typed while the first message was pending"));
    await view.show("sid-promote");
    assert.equal(view.textarea().value, "typed while the first message was pending");
    assert.equal(getDraft("sid-promote")?.value, "typed while the first message was pending");
    // The next new chat in the same folder starts empty.
    assert.equal(getDraft(provisional), null);
  } finally {
    await view.close();
    clearDraft(provisional);
    clearDraft("sid-promote");
  }
});

test("switching between conversations keeps each draft to itself", async () => {
  const view = await mount("sid-a");
  try {
    await settle(() => typeInto(view.textarea(), "for A"));
    await view.show("sid-b");
    assert.equal(view.textarea().value, "");
    await settle(() => typeInto(view.textarea(), "for B"));
    await view.show("new:/tmp/other");
    assert.equal(view.textarea().value, "");
    await view.show("sid-a");
    assert.equal(view.textarea().value, "for A");
    assert.equal(getDraft("sid-b")?.value, "for B");
  } finally {
    await view.close();
    clearDraft("sid-a");
    clearDraft("sid-b");
  }
});

test("a returned submission joins newer input of its own chat and leaves other chats alone", async () => {
  const ref = React.createRef<ChatInputHandle>();
  const view = await mount("new:/tmp/returned", ref);
  const document = { name: "notes.txt", mimeType: "text/plain" as const, size: 5, text: "hello" };
  try {
    await settle(() => typeInto(view.textarea(), "newer words"));
    await settle(() => ref.current!.restoreSubmission("unsent words", undefined, [document], "new:/tmp/returned"));
    assert.equal(view.textarea().value, "unsent words\n\nnewer words");
    assert.deepEqual(getDraft("new:/tmp/returned")?.documents.map((item) => item.name), ["notes.txt"]);

    await view.show("sid-open");
    await settle(() => typeInto(view.textarea(), "open chat"));
    await settle(() => ref.current!.restoreSubmission("for the other chat", undefined, undefined, "sid-closed"));
    assert.equal(view.textarea().value, "open chat");
    assert.equal(getDraft("sid-closed")?.value, "for the other chat");
  } finally {
    await view.close();
    for (const key of ["new:/tmp/returned", "sid-open", "sid-closed"]) clearDraft(key);
  }
});

test("super mode chosen for the next message survives the new chat getting its id, the paid option does not", async () => {
  const view = await mount("new:/tmp/super", undefined, { model: { provider: "openai", modelId: "gpt-6.3-astra" } });
  try {
    await view.click(view.toggles().find((button) => button.querySelector("svg"))!);
    const persistent = () => view.toggles().find((button) => button.textContent?.includes("\u221e"))!;
    await view.click(persistent());
    assert.equal(persistent().getAttribute("aria-pressed"), "true");

    await view.show("sid-super");
    assert.equal(view.superModeOn(), true);
    assert.equal(persistent().getAttribute("aria-pressed"), "false");

    await view.show("sid-super-other");
    assert.equal(view.superModeOn(), false);
  } finally {
    await view.close();
    clearDraft("new:/tmp/super");
  }
});

test("a shell command returned to another chat does not appear in the open one", async () => {
  const ref = React.createRef<ChatInputHandle>();
  const view = await mount("sid-shell-open", ref);
  try {
    await settle(() => ref.current!.insertIfEmpty("!ls", "sid-shell-origin"));
    assert.equal(view.textarea().value, "");
    assert.equal(getDraft("sid-shell-origin")?.value, "!ls");
    await settle(() => ref.current!.insertIfEmpty("!pwd", "sid-shell-open"));
    assert.equal(view.textarea().value, "!pwd");
  } finally {
    await view.close();
    clearDraft("sid-shell-open");
    clearDraft("sid-shell-origin");
  }
});
