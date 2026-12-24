import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { ExtensionUiRequest } from "@/lib/types";
import { installDom, settle, pressKey, typeInto } from "@/lib/test-dom";

const dom = installDom();
after(() => dom.restore());
const { createRoot } = await import("react-dom/client");
const { I18nProvider } = await import("@/hooks/useI18n");
const { ExtensionDialog } = await import("./ExtensionDialog");

type Request = Extract<ExtensionUiRequest, { method: "input" | "confirm" | "select" }>;
type Response = Parameters<Parameters<typeof ExtensionDialog>[0]["onRespond"]>[1];

async function mount(request: Request) {
  const opener = document.body.appendChild(document.createElement("button"));
  const elsewhere = document.body.appendChild(document.createElement("textarea"));
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const responses: Response[] = [];
  opener.focus();
  const render = (current: Request | null) => settle(() => root.render(
    <I18nProvider>{current && <ExtensionDialog request={current} onRespond={(_, response) => { responses.push(response); }} />}</I18nProvider>,
  ));
  await render(request);
  const surface = container.querySelector<HTMLElement>('[role="dialog"]');
  assert.ok(surface);
  return {
    opener, elsewhere, surface, responses,
    close: () => render(null),
    cleanup: async () => {
      await settle(() => root.unmount());
      document.body.replaceChildren();
    },
  };
}

test("an input request takes focus, answers typed text on Enter and gives focus back to the opener", async () => {
  const view = await mount({ type: "extension_ui_request", id: "input-1", method: "input", title: "Branch name" });
  try {
    const input = view.surface.querySelector("input");
    assert.ok(input);
    assert.equal(document.activeElement, input);
    await settle(() => typeInto(input, "feature/mount"));
    assert.equal(input.value, "feature/mount");
    await settle(() => pressKey(input, "Enter"));
    assert.deepEqual(view.responses, [{ value: "feature/mount" }]);
    await view.close();
    assert.equal(document.activeElement, view.opener);
  } finally {
    await view.cleanup();
  }
});

test("a confirm request cancels on Escape from inside the surface and confirms on click", async () => {
  const view = await mount({ type: "extension_ui_request", id: "confirm-1", method: "confirm", title: "Delete", message: "Delete the file?" });
  try {
    const [cancel, confirm] = view.surface.querySelectorAll("button");
    assert.equal(document.activeElement, cancel);
    await settle(() => pressKey(cancel, "Escape"));
    assert.deepEqual(view.responses, [{ cancelled: true }]);
    await settle(() => confirm.click());
    assert.deepEqual(view.responses, [{ cancelled: true }, { confirmed: true }]);
  } finally {
    await view.cleanup();
  }
});

test("a select request shows option descriptions and answers with the label alone", async () => {
  const view = await mount({
    type: "extension_ui_request", id: "select-1", method: "select", title: "Allow text tool calls?",
    options: ["Keep off", "Enable"], optionDetails: [{ description: "Refuse such calls." }, {}],
  });
  try {
    const [keepOff, enable] = view.surface.querySelectorAll("button");
    assert.match(keepOff.textContent, /Keep off.*Refuse such calls\./);
    assert.equal(enable.textContent, "Enable");
    await settle(() => keepOff.click());
    assert.deepEqual(view.responses, [{ value: "Keep off" }]);
  } finally {
    await view.cleanup();
  }
});

test("a question of several paragraphs shows whole, with only its first paragraph as the heading", async () => {
  for (const gap of ["\n\n", "\r\n\r\n"]) {
    const title = `Enable it?${gap}The model wrote this call.`;
    const view = await mount({ type: "extension_ui_request", id: "select-2", method: "select", title, options: ["Keep off", "Enable"] });
    try {
      const shown = view.surface.querySelector<HTMLElement>("#extension-request-select-2");
      assert.ok(shown);
      assert.equal(shown.textContent, title);
      const detail = shown.querySelector("span");
      assert.equal(detail?.style.fontWeight, "400");
      assert.equal(detail?.textContent, `${gap}The model wrote this call.`);
    } finally {
      await view.cleanup();
    }
  }
});

test("the non-modal surface leaves focus where the user moved it when it closes", async () => {
  const view = await mount({ type: "extension_ui_request", id: "input-2", method: "input", title: "Name" });
  try {
    view.elsewhere.focus();
    await view.close();
    assert.equal(document.activeElement, view.elsewhere);
  } finally {
    await view.cleanup();
  }
});
