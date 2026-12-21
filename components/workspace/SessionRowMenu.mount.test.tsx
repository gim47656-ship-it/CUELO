import assert from "node:assert/strict";
import { after, test } from "node:test";
import { installDom, settle, pressKey } from "@/lib/test-dom";

const dom = installDom();
after(() => dom.restore());
const { createRoot } = await import("react-dom/client");
const { SessionRowMenu } = await import("./SessionRowMenu");

async function mount() {
  const outside = document.body.appendChild(document.createElement("button"));
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const events: string[] = [];
  const items = ["open", "split", "delete"].map((id) => ({
    id,
    label: id,
    disabledReason: id === "split" ? "No second pane" : null,
    onSelect: () => events.push(`select:${id}`),
  }));
  await settle(() => root.render(<SessionRowMenu label="Session" x={40} y={40} items={items} onClose={() => events.push("close")} />));
  const menu = document.querySelector<HTMLElement>('[role="menu"]');
  assert.ok(menu);
  const button = (id: string) => [...menu.querySelectorAll("button")].find((item) => item.textContent === id)!;
  return {
    outside, menu, events, button,
    cleanup: async () => {
      await settle(() => root.unmount());
      document.body.replaceChildren();
    },
  };
}

test("arrow keys move focus over the enabled items and wrap; a disabled item does nothing", async () => {
  const view = await mount();
  try {
    assert.equal(document.activeElement, view.button("open"));
    await settle(() => pressKey(view.menu, "ArrowDown"));
    assert.equal(document.activeElement, view.button("delete"));
    await settle(() => pressKey(view.menu, "ArrowDown"));
    assert.equal(document.activeElement, view.button("open"));
    await settle(() => pressKey(view.menu, "ArrowUp"));
    assert.equal(document.activeElement, view.button("delete"));
    await settle(() => view.button("split").click());
    assert.deepEqual(view.events, []);
    await settle(() => view.button("delete").click());
    assert.deepEqual(view.events, ["close", "select:delete"]);
  } finally {
    await view.cleanup();
  }
});

test("Escape, Tab and a press outside close the menu; a press inside does not", async () => {
  const view = await mount();
  try {
    const press = (target: Element) => target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    await settle(() => press(view.button("open")));
    assert.deepEqual(view.events, []);
    await settle(() => press(view.outside));
    await settle(() => pressKey(view.button("open"), "Escape"));
    await settle(() => pressKey(view.button("open"), "Tab"));
    assert.deepEqual(view.events, ["close", "close", "close"]);
  } finally {
    await view.cleanup();
  }
});
