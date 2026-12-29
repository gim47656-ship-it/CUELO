import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createHanseEfficiencyClient } from "@/lib/hanse-efficiency-client";
import { installDom, pressKey, settle, typeInto } from "@/lib/test-dom";

const dom = installDom();
after(() => dom.restore());
const { createRoot } = await import("react-dom/client");
const { I18nProvider } = await import("@/hooks/useI18n");
const { EfficiencyPanel } = await import("./EfficiencyPanel");
const { RunTurnView } = await import("./RunTurnView");

test("folder selection, clearing and refresh keep scope and ignore a late reply from the old folder", async () => {
  const requests: { query: URLSearchParams; signal: AbortSignal; reply: (folders: string[]) => void }[] = [];
  const client = createHanseEfficiencyClient((input, init) => {
    const query = new URL(String(input), location.href).searchParams;
    const signal = init?.signal;
    assert.ok(signal);
    return new Promise(resolve => requests.push({
      query, signal,
      reply: folders => resolve(Response.json({
        folders, folder: query.get("folder"), scope: query.get("scope"), configs: [], runCount: 0,
        sessionCount: 0, excludedRunCount: 0, groupBy: "config", harness: null, harnesses: [], unmeasured: [],
      })),
    }));
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await settle(() => root.render(
      <I18nProvider>
        <EfficiencyPanel client={client} open sessionId="s" activeTab="lab"
          onTabChange={() => assert.fail("filtering changed the active tab")} />
      </I18nProvider>,
    ));
    const input = host.querySelector<HTMLInputElement>(".efficiency-folder-input");
    const folder = host.querySelector<HTMLSelectElement>(".efficiency-folder-select");
    const scope = host.querySelector<HTMLButtonElement>(".efficiency-folderbar button");
    const refresh = host.querySelector<HTMLButtonElement>("header button");
    assert.ok(input && folder && scope && refresh);
    await settle(() => requests[0].reply(["/A"]));
    await settle(() => scope.click());
    assert.equal(requests[1].query.get("scope"), "attributed");
    await settle(() => requests[1].reply(["/A"]));
    await settle(() => typeInto(input, "/A"));
    await settle(() => pressKey(input, "Enter", { isComposing: true }));
    assert.equal(requests.length, 2);
    await settle(() => pressKey(input, "Enter"));
    assert.equal(folder.value, "/A");
    await settle(() => requests[2].reply(["/A"]));
    await settle(() => refresh.click());
    const older = requests[3];
    assert.equal(older.query.get("folder"), "/A");
    assert.equal(older.query.get("scope"), "attributed");
    await settle(() => {
      folder.value = "";
      folder.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const current = requests[4];
    assert.ok(older.signal.aborted && !current.signal.aborted);
    assert.equal(current.query.get("folder"), null);
    assert.equal(current.query.get("scope"), "attributed");
    await settle(() => current.reply(["/A", "/B"]));
    await settle(() => older.reply(["/A"]));
    assert.equal(folder.value, "");
    assert.equal(input.value, "");
    assert.deepEqual(Array.from(folder.options, option => option.value), ["", "/A", "/B"]);
    await settle(() => refresh.click());
    assert.equal(requests[5].query.get("folder"), null);
    assert.equal(requests[5].query.get("scope"), "attributed");
    await settle(() => requests[5].reply([]));
  } finally {
    await settle(() => root.unmount());
    host.remove();
  }
});

test("a failed transcript can be retried with the same role and filter; a late reply cannot replace it", async () => {
  const requests: { query: URLSearchParams; signal: AbortSignal; respond: (response: Response) => void }[] = [];
  const original = globalThis.fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const render = () => settle(() => root.render(
    <I18nProvider><RunTurnView detail={{ runId: "s:u", roles: [] }} /></I18nProvider>,
  ));
  const click = (selector: string) => settle(() => {
    const button = host.querySelector<HTMLButtonElement>(selector);
    assert.ok(button, selector);
    button.click();
  });
  const page = (role: string, model: string) => Response.json({
    role, roles: ["main", "worker"], total: 1, trailing: [],
    counts: { turns: 1, bySource: {}, injections: 1, toolCalls: 0, toolFailures: 0 },
    turns: [{ entryId: model, index: 1, model, toolsAdded: [], toolsRemoved: [], before: [], toolCalls: [] }],
  });
  try {
    globalThis.fetch = Object.assign((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input), location.href);
      if (url.pathname.endsWith("/prelude")) return Promise.resolve(Response.json({ recorded: { digests: [] } }));
      const signal = init?.signal;
      assert.ok(signal);
      return new Promise(respond => requests.push({ query: url.searchParams, signal, respond }));
    }, original);
    await render();
    assert.equal(requests.length, 0);
    await click("[aria-expanded=false]");
    await settle(() => requests[0].respond(page("main", "parent")));
    const select = host.querySelector<HTMLSelectElement>(".run-saw-role select");
    assert.ok(select);
    await settle(() => {
      select.value = "worker";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(".run-saw-controls [aria-pressed]");
    assert.ok(requests[1].signal.aborted);
    await settle(() => requests[2].respond(Response.json({ error: "read failed" }, { status: 503 })));
    assert.equal(host.querySelector(".run-saw-role select"), select);
    assert.equal(select.value, "worker");
    assert.equal(host.querySelector(".run-saw-turn"), null);
    await click("[role=alert] button");
    assert.equal(requests[3].query.get("role"), "worker");
    assert.equal(requests[3].query.get("injectedOnly"), "1");
    await settle(() => requests[3].respond(page("worker", "current")));
    await settle(() => requests[1].respond(page("worker", "late")));
    const meta = () => host.querySelector(".run-saw-turn-meta")?.textContent;
    assert.match(meta() ?? "", /current/);
    await render();
    assert.match(meta() ?? "", /current/);
    assert.equal(requests[4].query.get("injectedOnly"), "1");
    await settle(() => requests[4].respond(page("worker", "refreshed")));
    assert.match(meta() ?? "", /refreshed/);
    await click(".run-saw-controls [aria-expanded=true]");
    await render();
    assert.equal(requests.length, 5);
    assert.equal(host.querySelector(".run-saw-turn"), null);
  } finally {
    globalThis.fetch = original;
    await settle(() => root.unmount());
    host.remove();
  }
});
