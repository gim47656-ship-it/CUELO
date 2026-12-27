import assert from "node:assert/strict";
import { after, test } from "node:test";
import { installDom, settle, pressKey, typeInto } from "@/lib/test-dom";

const dom = installDom();
after(() => dom.restore());
const { createRoot } = await import("react-dom/client");
const { I18nProvider } = await import("@/hooks/useI18n");
const { ChatInput } = await import("./ChatInput");

const unexpected = () => {
  throw new Error("unexpected action");
};

async function mount(onSend: (message: string) => void = unexpected) {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await settle(() => root.render(
    <I18nProvider>
      <ChatInput onSend={onSend} onAbort={unexpected} isStreaming={false} modelList={[]} modelNames={{}} onCompact={unexpected} onToolPresetChange={unexpected} />
    </I18nProvider>,
  ));
  return {
    cleanup: async () => {
      await settle(() => root.unmount());
      document.body.replaceChildren();
    },
  };
}

test("run options open on click, keep focus on the toggle, and close on Escape, an outside press and phone to desktop", async () => {
  const view = await mount();
  const menu = () => document.querySelector<HTMLElement>(".composer-run-options")!;
  const toggle = () => menu().parentElement!.querySelector("button")!;
  const click = () => settle(() => toggle().click());
  const expectOpen = (display: string) => {
    assert.equal(toggle().getAttribute("aria-expanded"), String(display !== "none"));
    assert.equal(menu().style.display, display);
  };
  try {
    expectOpen("none");
    await click();
    expectOpen("flex");
    assert.match(menu().textContent ?? "", /Compact/);
    assert.equal(document.activeElement, toggle());
    await click();
    expectOpen("none");
    await click();
    await settle(() => pressKey(document.activeElement!, "Escape"));
    expectOpen("none");
    await click();
    await settle(() => document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expectOpen("none");
    await settle(() => dom.window.happyDOM.setViewport({ width: 390 }));
    await click();
    expectOpen("grid");
    await settle(() => dom.window.happyDOM.setViewport({ width: 1440 }));
    expectOpen("none");
  } finally {
    await view.cleanup();
  }
});

test("Enter sends the typed text and clears the field; Shift+Enter and Enter during IME composition do not send", async () => {
  const sent: string[] = [];
  const view = await mount((message) => {
    sent.push(message);
  });
  try {
    const field = document.querySelector<HTMLTextAreaElement>("textarea.chat-composer-textarea")!;
    field.focus();
    await settle(() => typeInto(field, "안녕"));
    await settle(() => field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
    await settle(() => pressKey(field, "Enter"));
    await settle(() => field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "안녕" })));
    await settle(() => pressKey(field, "Enter"));
    await settle(() => pressKey(field, "Enter", { shiftKey: true }));
    assert.deepEqual(sent, []);
    // An Enter right after compositionend belongs to the IME; a later one is the user's.
    await new Promise((done) => setTimeout(done, 150));
    await settle(() => pressKey(field, "Enter"));
    assert.deepEqual(sent, ["안녕"]);
    assert.equal(field.value, "");
  } finally {
    await view.cleanup();
  }
});

test("phone Return does not interrupt a run; the two actions send separate messages with the chosen timing", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const sent: string[][] = [];
  try {
    await settle(() => dom.window.happyDOM.setViewport({ width: 360 }));
    await settle(() => root.render(
      <I18nProvider>
        <ChatInput onSend={unexpected} onAbort={unexpected} isStreaming
          onSteer={(text) => { sent.push(["now", text]); }} onFollowUp={(text) => { sent.push(["later", text]); }} />
      </I18nProvider>,
    ));
    const field = document.querySelector<HTMLTextAreaElement>("textarea.chat-composer-textarea")!;
    await settle(() => typeInto(field, "첫 줄"));
    await settle(() => pressKey(field, "Enter"));
    assert.deepEqual(sent, []);
    assert.equal(field.value, "첫 줄");
    await settle(() => typeInto(field, "첫 줄\n다음 줄"));
    await settle(() => document.querySelector<HTMLButtonElement>(".composer-stream-action.is-followup")!.click());
    assert.equal(field.value, "");
    await settle(() => typeInto(field, "새 지시"));
    await settle(() => document.querySelector<HTMLButtonElement>(".composer-stream-action.is-warning")!.click());
    assert.deepEqual(sent, [["later", "첫 줄\n다음 줄"], ["now", "새 지시"]]);
  } finally {
    await settle(() => root.unmount());
    document.body.replaceChildren();
    await settle(() => dom.window.happyDOM.setViewport({ width: 1440 }));
  }
});
