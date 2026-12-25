import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { installDom, settle, typeInto } from "@/lib/test-dom";

const dom = installDom();
// The shared test DOM has no FileReader; this one does the single read the composer makes.
const nativeReader = globalThis.FileReader;
globalThis.FileReader = class {
  result = "";
  onload?: () => void;
  readAsDataURL(file: File) {
    void file.arrayBuffer().then((bytes) => {
      this.result = `data:${file.type};base64,${Buffer.from(bytes).toString("base64")}`;
      this.onload?.();
    });
  }
} as unknown as typeof FileReader;
after(async () => {
  globalThis.FileReader = nativeReader;
  await dom.restore();
});

const { createRoot } = await import("react-dom/client");
const { I18nProvider } = await import("@/hooks/useI18n");
const { ChatInput } = await import("./ChatInput");
const { CompanyModeSettings } = await import("./CompanyModeSettings");

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  document.body.replaceChildren();
});

/** A company-mode server: keeps the settings and records what was asked of it. */
function server(enabled: boolean, image: () => Promise<Response> = async () => new Response("{}", { status: 500 })) {
  const state = { enabled, words: [] as string[] };
  const calls: string[] = [];
  const patches: unknown[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url === "/api/company-mode/image") return image();
    if (url !== "/api/company-mode") return new Response("{}", { status: 404 });
    if (init?.method === "PATCH") {
      const patch = JSON.parse(String(init.body));
      patches.push(patch);
      Object.assign(state, patch);
    }
    return Response.json(state);
  }) as typeof fetch;
  return { state, calls, patches, imageCalls: () => calls.filter((call) => call.endsWith("/image")).length };
}

async function mount(children: React.ReactNode) {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await settle(() => root.render(<I18nProvider>{children}</I18nProvider>));
  return () => settle(() => root.unmount());
}

const unexpected = () => { throw new Error("unexpected action"); };
const composer = (onSend: (message: string, images?: { data: string }[]) => void = unexpected) => (
  <ChatInput onSend={onSend} onAbort={unexpected} isStreaming={false} modelList={[]} modelNames={{}} />
);
const indicator = () => document.querySelector('.composer-action-bar [role="img"]');
const sendButton = () => document.querySelector<HTMLButtonElement>(".chat-composer-send")!;
const thumbnails = () => [...document.querySelectorAll<HTMLImageElement>('[role="listitem"] img')];
const waitFor = async (done: () => boolean) => {
  for (let i = 0; i < 100 && !done(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    await settle(() => {});
  }
  assert.ok(done());
};

async function attach(name = "drawing.png") {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  const file = new File(["original"], name, { type: "image/png" });
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await settle(() => input.dispatchEvent(new Event("change", { bubbles: true })));
}

// First in the file: nothing has read the setting yet.
test("an image stays out while the setting cannot be read", async () => {
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response("{}", { status: 503 });
  }) as typeof fetch;
  const unmount = await mount(composer());
  await attach();
  await waitFor(() => /company mode setting|회사 모드 설정/.test(document.body.textContent!));
  await attach("second.png");
  assert.equal(thumbnails().length, 0);
  assert.deepEqual(calls.filter((url) => url.startsWith("/api/company-mode")), ["/api/company-mode"]);
  await unmount();
});

test("the switch and the word list save through the API and the composer indicator follows", async () => {
  const api = server(false);
  const unmount = await mount(<><CompanyModeSettings />{composer()}</>);
  const toggle = document.querySelector<HTMLButtonElement>('[role="switch"]')!;
  assert.equal(indicator(), null);
  await settle(() => toggle.click());
  assert.deepEqual(api.patches, [{ enabled: true }]);
  assert.equal(toggle.getAttribute("aria-checked"), "true");
  assert.ok(indicator()?.getAttribute("aria-label"));

  const words = document.querySelector<HTMLTextAreaElement>("textarea[aria-describedby]")!;
  words.focus();
  await settle(() => typeInto(words, "가온정밀\n\nGAON PRECISION\n"));
  await settle(() => words.blur());
  assert.deepEqual(api.patches[1], { words: ["가온정밀", "GAON PRECISION"] });
  assert.equal(words.value, "가온정밀\nGAON PRECISION");

  words.focus();
  await settle(() => typeInto(words, "가"));
  await settle(() => words.blur());
  assert.equal(api.patches.length, 2);
  assert.ok(document.querySelector('[role="alert"]'));

  // Closing without a blur still keeps what was typed.
  await settle(() => typeInto(words, "가온정밀"));
  await unmount();
  assert.deepEqual(api.patches[2], { words: ["가온정밀"] });
});

test("a change made elsewhere appears on the next window focus", async () => {
  const api = server(true);
  const unmount = await mount(composer());
  assert.ok(indicator());
  api.state.enabled = false;
  await settle(() => window.dispatchEvent(new Event("focus")));
  assert.equal(indicator(), null);
  await unmount();
});

test("company mode off leaves an attached image unchanged and asks nothing per image", async () => {
  const api = server(false);
  const unmount = await mount(composer());
  await attach();
  await waitFor(() => thumbnails().length === 1);
  assert.match(thumbnails()[0].src, /^blob:/);
  assert.equal(api.imageCalls(), 0);
  await unmount();
});

test("company mode on holds Send until the masked copy replaces the image and flags it for review", async () => {
  let answer!: (response: Response) => void;
  const api = server(true, () => new Promise<Response>((resolve) => { answer = resolve; }));
  const sent: string[] = [];
  const unmount = await mount(composer((_message, images) => { sent.push(...(images ?? []).map((image) => image.data)); }));
  const field = document.querySelector<HTMLTextAreaElement>("textarea.chat-composer-textarea")!;
  await settle(() => typeInto(field, "확인"));
  await attach();
  await waitFor(() => api.imageCalls() === 1);
  assert.equal(sendButton().disabled, true);
  assert.equal(thumbnails().length, 0);

  await settle(() => answer(Response.json({ data: "bWFza2Vk", mimeType: "image/png", masked: 1, review: true })));
  await waitFor(() => thumbnails().length === 1);
  assert.equal(thumbnails()[0].src, "data:image/png;base64,bWFza2Vk");
  assert.match(document.querySelector('[role="listitem"]')!.textContent!, /Please check|확인해 주세요/);
  assert.equal(sendButton().disabled, false);
  await settle(() => sendButton().click());
  assert.deepEqual(sent, ["bWFza2Vk"]);
  await unmount();
});

test("a failed masking call leaves no image and shows the attachment error", async () => {
  const api = server(true);
  const unmount = await mount(composer());
  await attach();
  await waitFor(() => document.body.textContent!.includes("drawing.png"));
  assert.equal(api.imageCalls(), 1);
  assert.equal(thumbnails().length, 0);
  assert.equal(document.querySelector('[aria-busy="true"]'), null);
  await unmount();
});

test("a settings save keeps the other control's failure and the latest word list", async () => {
  const api = server(false);
  const unmount = await mount(<CompanyModeSettings />);
  const toggle = document.querySelector<HTMLButtonElement>('[role="switch"]')!;
  const words = document.querySelector<HTMLTextAreaElement>("textarea")!;
  const type = async (value: string) => {
    words.focus();
    await settle(() => typeInto(words, value));
    await settle(() => words.blur());
  };
  await type("가");
  await settle(() => toggle.click());
  assert.ok(document.querySelector('[role="alert"]'));
  assert.equal(document.querySelector('[role="status"]'), null);

  // A word save still in flight must neither undo the switch nor swallow the next edit.
  const answer = globalThis.fetch;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const stale = String(init?.body).includes("가온정밀") ? { enabled: true, words: ["가온정밀"] } : null;
    const response = await answer(input, init);
    if (!stale) return response;
    await held;
    return Response.json(stale);
  }) as typeof fetch;
  await type("가온정밀");
  await settle(() => toggle.click());
  await type("");
  await settle(() => release());
  await waitFor(() => api.patches.length === 4);
  assert.deepEqual(api.state, { enabled: false, words: [] });
  assert.equal(toggle.getAttribute("aria-checked"), "false");
  assert.equal(words.value, "");
  await unmount();
});

test("a focus during a slow read reads again and holds Send for an added image", async () => {
  const api = server(false);
  const unmount = await mount(composer());
  await settle(() => typeInto(document.querySelector<HTMLTextAreaElement>("textarea.chat-composer-textarea")!, "확인"));
  const answer = globalThis.fetch;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let slow = true;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await answer(input, init);
    if (slow && String(input) === "/api/company-mode") {
      slow = false;
      await held;
    }
    return response;
  }) as typeof fetch;
  await settle(() => window.dispatchEvent(new Event("focus")));
  api.state.enabled = true;
  await settle(() => window.dispatchEvent(new Event("focus")));
  await attach();
  assert.equal(sendButton().disabled, true);
  await settle(() => release());
  await waitFor(() => document.body.textContent!.includes("drawing.png"));
  assert.equal(api.imageCalls(), 1);
  assert.ok(indicator());
  await unmount();
});

test("queued word saves keep their order through a failure and a reopened dialog", async () => {
  const api = server(false);
  const answer = globalThis.fetch;
  let fail: (() => void) | null = null;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method !== "PATCH" || fail) return answer(input, init);
    await new Promise<void>((resolve) => { fail = resolve; });
    return new Response("{}", { status: 503 });
  }) as typeof fetch;
  const type = async (value: string) => {
    const words = document.querySelector<HTMLTextAreaElement>("textarea")!;
    words.focus();
    await settle(() => typeInto(words, value));
    await settle(() => words.blur());
  };
  let unmount = await mount(<CompanyModeSettings />);
  for (const word of ["Beta", "Gamma", "Beta"]) await type(word);
  await settle(() => fail!());
  await type("Alpha");
  await waitFor(() => api.patches.length === 3);
  assert.deepEqual(api.state.words, ["Alpha"]);

  fail = null;
  await type("Gamma");
  await unmount();
  document.body.replaceChildren();
  unmount = await mount(<CompanyModeSettings />);
  // The reopened dialog reads only after the older save has finished.
  assert.equal(document.querySelector("textarea"), null);
  await settle(() => fail!());
  await waitFor(() => document.querySelector("textarea") !== null);
  await type("Delta");
  await waitFor(() => api.state.words[0] === "Delta");
  await unmount();
});
