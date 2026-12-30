import assert from "node:assert/strict";
import { test } from "node:test";
import { installDom, settle } from "@/lib/test-dom";

test("a saved interval survives a transient failure, not a lost starting point or refused access", async () => {
  const dom = installDom();
  const previousFetch = globalThis.fetch;
  const { createRoot } = await import("react-dom/client");
  const { I18nProvider } = await import("@/hooks/useI18n");
  const { SessionTokenMeter } = await import("./SessionTokenMeter");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const key = "cuelo:token-mark:current";
  const start = { after: "answer", at: 1000 };
  const last = { after: "answer", at: 2000, counted: 1, missing: 0, input: 11, output: 4, cacheRead: 3, cacheWrite: 0, total: 18 };
  let status = 503;
  globalThis.fetch = Object.assign(async () => new Response(null, { status }), { preconnect: previousFetch.preconnect });
  const reopen = async (id = "current") => {
    await settle(() => root.render(null));
    await settle(() => root.render(<I18nProvider><SessionTokenMeter key={id} sessionId={id} replies={3} /></I18nProvider>));
    return [...host.querySelectorAll("dd")].map(field => field.textContent);
  };
  try {
    for (const invalid of [undefined, { ...last, after: "elsewhere" }, { ...last, total: 17 }, { ...last, at: 999 }]) {
      sessionStorage.setItem(key, JSON.stringify({ ...start, last: invalid }));
      assert.deepEqual(await reopen(), []);
    }
    for (const refusal of [401, 403, 404, 409]) {
      sessionStorage.setItem(key, JSON.stringify({ ...start, last }));
      assert.deepEqual(await reopen(), ["11", "4", "15", "3", "0", "18"]);
      assert.deepEqual(await reopen("other"), []);
      status = refusal;
      assert.deepEqual(await reopen(), []);
      status = 503;
      assert.deepEqual(await reopen(), []);
    }
  } finally {
    globalThis.fetch = previousFetch;
    await settle(() => root.unmount());
    await dom.restore();
  }
});
