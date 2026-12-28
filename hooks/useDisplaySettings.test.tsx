import assert from "node:assert/strict";
import { after, test } from "node:test";
import { installDom, settle } from "@/lib/test-dom";

const dom = installDom();
const originalFetch = globalThis.fetch;
after(async () => {
  globalThis.fetch = originalFetch;
  await dom.restore();
});
const { createRoot } = await import("react-dom/client");
// A store of its own: other test files in the same process may have loaded the shared one.
const store = `./useDisplaySettings.ts?load=${crypto.randomUUID()}`;
const { refreshDisplaySettings, useSubagentCap, useSyncedDisplaySettings } = await import(store) as typeof import("./useDisplaySettings");

test("the subagent cap comes from the shared display settings, loads without a chat and follows a saved change", async () => {
  const requests: string[] = [];
  let answer: object = { hideThinkingBlock: false, subagentCap: 4 };
  const serve = (async (input: RequestInfo | URL) => {
    requests.push(String(input));
    return Response.json(answer);
  }) as typeof fetch;
  const Cap = () => <output>{String(useSubagentCap())}</output>;
  const Chat = () => { useSyncedDisplaySettings("/work"); return null; };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    // A failed first read leaves the cap unknown until the header mounts again.
    globalThis.fetch = (async () => new Response(null, { status: 500 })) as unknown as typeof fetch;
    await settle(() => root.render(<Cap key="failed" />));
    assert.equal(host.textContent, "null");
    globalThis.fetch = serve;
    await settle(() => root.render(<Cap />));
    assert.equal(host.textContent, "4");
    assert.deepEqual(requests, ["/api/display-settings"]);

    // Another header instance reuses the store. A chat reads its own project's values.
    await settle(() => root.render(<><Cap key="again" /><Chat /></>));
    assert.deepEqual(requests, ["/api/display-settings", "/api/display-settings?cwd=%2Fwork"]);

    answer = { hideThinkingBlock: false, subagentCap: 8 };
    await settle(() => refreshDisplaySettings("/work"));
    assert.equal(host.textContent, "8");
    answer = { hideThinkingBlock: false, subagentCap: null };
    await settle(() => refreshDisplaySettings("/work"));
    assert.equal(host.textContent, "null");
  } finally {
    await settle(() => root.unmount());
    host.remove();
  }
});
