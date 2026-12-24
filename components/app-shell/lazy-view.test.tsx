import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ReactNode } from "react";
import { I18nProvider } from "@/hooks/useI18n";
import { installDom, settle, type MountedDom } from "@/lib/test-dom";
import { lazyView, OnceVisited } from "./lazy-view";

let dom: MountedDom;
let createRoot: typeof import("react-dom/client").createRoot;
beforeAll(async () => {
  dom = installDom();
  ({ createRoot } = await import("react-dom/client"));
});
afterAll(() => dom.restore());

async function render(node: ReactNode) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await settle(() => root.render(node));
  return { host, rerender: (next: ReactNode) => settle(() => root.render(next)), unmount: () => settle(() => root.unmount()) };
}

/** Production React holds a revealed Suspense boundary back for a moment, so the content is awaited, not assumed. */
async function appears<T extends Element>(host: HTMLElement, selector: string): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const found = host.querySelector<T>(selector);
    if (found) return found;
    await settle(() => new Promise((done) => setTimeout(done, 20)));
  }
  throw new Error(`${selector} did not appear`);
}

function LabelledInput({ label }: { label: string }) {
  return <input aria-label={label} />;
}

test("a view is fetched on the first visit only and keeps its state while hidden", async () => {
  let loads = 0;
  const View = lazyView<{ label: string }>(async () => {
    loads += 1;
    return LabelledInput;
  });
  const deck = (active: boolean) => <OnceVisited active={active}><View label="memo" /></OnceVisited>;
  const view = await render(deck(false));
  expect(loads).toBe(0);
  await view.rerender(deck(true));
  const input = await appears<HTMLInputElement>(view.host, "input");
  input.value = "typed";
  await view.rerender(deck(false));
  expect(view.host.querySelector("input")?.value).toBe("typed");
  expect(loads).toBe(1);
  await view.unmount();
});

test("a missing chunk shows a reload notice instead of breaking the page around it", async () => {
  const View = lazyView<object>(() => Promise.reject(new Error("ChunkLoadError")));
  const view = await render(<I18nProvider><main><p>chat</p><View /></main></I18nProvider>);
  expect(view.host.querySelector("p")?.textContent).toBe("chat");
  await appears(view.host, '[role="alert"] button');
  await view.unmount();
});
