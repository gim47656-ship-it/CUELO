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

type InputProps = React.ComponentProps<typeof ChatInput>;

async function mount(
  onSend: (message: string) => void = unexpected,
  onBuiltinCommand?: InputProps["onBuiltinCommand"],
  context?: Pick<InputProps, "cwd" | "slashCommands">,
) {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await settle(() => root.render(
    <I18nProvider>
      <ChatInput {...context} onSend={onSend} onBuiltinCommand={onBuiltinCommand} onAbort={unexpected} isStreaming={false} modelList={[]} modelNames={{}} onCompact={unexpected} onToolPresetChange={unexpected} />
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

test("a failed @ lookup retries on Enter without sending, including after a cancelled read finishes late", async () => {
  const sent: string[] = [];
  const saved = globalThis.fetch;
  const initial = Promise.withResolvers<Response>();
  let calls = 0;
  const view = await mount(text => sent.push(text), undefined, { cwd: "/repo" });
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL) => {
    assert.equal(String(input), "/api/file-index?cwd=%2Frepo");
    if (++calls === 1) return initial.promise;
    if (calls === 2) return Response.json({ files: null, truncated: false });
    return Response.json({ files: ["my file.ts"], truncated: false });
  }, { preconnect: saved.preconnect });
  try {
    const field = document.querySelector<HTMLTextAreaElement>("textarea.chat-composer-textarea")!;
    field.focus();
    await settle(() => typeInto(field, "draft @my"));
    await settle(() => pressKey(field, "Enter"));
    assert.equal(calls, 1);
    await settle(() => pressKey(field, "Escape"));
    await settle(() => typeInto(field, "draft @myf"));
    await settle(() => initial.resolve(Response.json({ files: ["myf-old.ts"], truncated: false })));
    assert.equal(field.value, "draft @myf");
    await settle(() => pressKey(field, "Enter"));
    assert.equal(calls, 3);
    await settle(() => pressKey(field, "Tab"));
    assert.equal(field.value, 'draft @"my file.ts" ');
    assert.deepEqual(sent, []);
  } finally {
    globalThis.fetch = saved;
    await view.cleanup();
  }
});

test("Enter retries a failed prompt list, never sends during lookup and still submits ordinary unmatched text", async () => {
  const sent: string[] = [];
  const view = await mount(text => sent.push(text), undefined, { cwd: "/repo" });
  const saved = globalThis.fetch;
  const first = Promise.withResolvers<Response>();
  let calls = 0;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), "/api/saved-prompts");
    assert.equal(init?.method ?? "GET", "GET");
    if (++calls === 1) return first.promise;
    return Response.json({ prompts: [{ id: "p", title: "review", body: "Check {{project_name}}", createdAt: "a", updatedAt: "b" }] });
  }, { preconnect: saved.preconnect });
  try {
    const field = document.querySelector<HTMLTextAreaElement>("textarea.chat-composer-textarea")!;
    field.focus();
    await settle(() => typeInto(field, "draft //review"));
    await settle(() => pressKey(field, "Enter"));
    await settle(() => first.resolve(Response.json({ prompts: null })));
    assert.equal(calls, 1);
    assert.ok(document.querySelector("#saved-prompt-menu [role=alert] button"));
    await settle(() => pressKey(field, "Enter"));
    assert.equal(field.value, "draft //review");
    assert.equal(calls, 2);
    await settle(() => pressKey(field, "Tab"));
    assert.equal(field.value, "draft Check repo");
    assert.deepEqual(sent, []);
    await settle(() => typeInto(field, "literal //code"));
    await settle(() => pressKey(field, "Enter"));
    assert.deepEqual(sent, ["literal //code"]);
  } finally {
    globalThis.fetch = saved;
    await view.cleanup();
  }
});

test("a suggestion needs activation, not a mouse press, and works without a pointer", async () => {
  const view = await mount();
  try {
    const field = document.querySelector<HTMLTextAreaElement>("textarea.chat-composer-textarea")!;
    field.focus();
    await settle(() => typeInto(field, "/sess"));
    const item = [...document.querySelectorAll("button")].find(button => button.textContent?.startsWith("/session"));
    assert.ok(item);
    await settle(() => item.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 1 })));
    assert.equal(field.value, "/sess");
    await settle(() => item.focus());
    await settle(() => item.click());
    assert.equal(field.value, "/session ");
    assert.equal(document.activeElement, field);
    assert.equal(field.selectionStart, "/session ".length);
  } finally {
    await view.cleanup();
  }
});

test("Tab keeps the skill chosen with the arrow keys when its badge moves it down the list", async () => {
  const saved = globalThis.fetch;
  const badges = Promise.withResolvers<void>();
  const view = await mount(unexpected, undefined, {
    cwd: "/repo",
    slashCommands: ["alpha", "beta", "gamma"].map(name => ({ name: `skill:${name}`, source: "skill" })),
  });
  globalThis.fetch = Object.assign(async () => {
    await badges.promise;
    return Response.json({ dormant: ["beta"] });
  }, { preconnect: saved.preconnect });
  try {
    const field = document.querySelector<HTMLTextAreaElement>("textarea.chat-composer-textarea")!;
    const skills = () => [...document.querySelectorAll("button")].flatMap(button =>
      button.textContent?.match(/^\/skill:\w+/)?.[0] ?? []);
    field.focus();
    await settle(() => typeInto(field, "/skill:"));
    assert.equal(skills()[1], "/skill:beta");
    await settle(() => pressKey(field, "ArrowRight"));
    await settle(() => badges.resolve());
    assert.equal(skills()[1], "/skill:gamma");
    await settle(() => pressKey(field, "Tab"));
    assert.equal(field.value, "/skill:beta ");
    await settle(() => typeInto(field, "/skill:"));
    await settle(() => pressKey(field, "Enter"));
    assert.equal(field.value, "/skill:alpha ");
  } finally {
    globalThis.fetch = saved;
    await view.cleanup();
  }
});

test("a late slash result keeps later edits, even when the user types the same command again", async () => {
  const command = Promise.withResolvers<{ handled: true }>();
  const calls: string[] = [];
  const view = await mount(unexpected, async text => {
    calls.push(text);
    return command.promise;
  });
  try {
    const field = document.querySelector<HTMLTextAreaElement>("textarea.chat-composer-textarea")!;
    await settle(() => typeInto(field, "/session "));
    await settle(() => pressKey(field, "Enter"));
    assert.deepEqual(calls, ["/session"]);
    await settle(() => typeInto(field, "next"));
    await settle(() => typeInto(field, "/session "));
    await settle(() => command.resolve({ handled: true }));
    assert.equal(field.value, "/session ");
    await settle(() => pressKey(field, "Enter"));
    assert.equal(field.value, "");
    assert.deepEqual(calls, ["/session", "/session"]);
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
