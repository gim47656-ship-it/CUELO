import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createHanseEfficiencyClient } from "@/lib/hanse-efficiency-client";
import { installDom, pressKey, settle, typeInto } from "@/lib/test-dom";

const dom = installDom();
after(() => dom.restore());
const { createRoot } = await import("react-dom/client");
const { I18nProvider } = await import("@/hooks/useI18n");
const { EfficiencyPanel } = await import("./EfficiencyPanel");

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
