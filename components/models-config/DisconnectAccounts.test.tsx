import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { installDom, settle } from "@/lib/test-dom";

const dom = installDom();
after(() => dom.restore());
const { createRoot } = await import("react-dom/client");
const { I18nProvider } = await import("@/hooks/useI18n");
const { OAuthDetail } = await import("./OAuthLoginSection");

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  document.body.replaceChildren();
});

async function open(respond: (call: string) => Response) {
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = `${init?.method ?? "GET"} ${String(input)}`;
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  let refreshed = 0;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const show = (id: string) => settle(() => root.render(
    <I18nProvider><OAuthDetail provider={{ id, name: id, usesCallbackServer: true, loggedIn: true }} onRefresh={() => { refreshed += 1; }} /></I18nProvider>,
  ));
  await show("anthropic");
  const press = async (name: string) => {
    const button = [...document.querySelectorAll("button")].find((item) => (item.getAttribute("aria-label") ?? item.textContent?.trim()) === name);
    assert.ok(button, `button ${name}`);
    await settle(() => button.click());
  };
  await press("Disconnect");
  return { calls, press, show, refreshed: () => refreshed, close: () => settle(() => root.unmount()) };
}
const two = () => Response.json({ accounts: [{ credentialId: 3, label: "a@example.test" }, { credentialId: 7, label: "b@example.test" }] });

test("Disconnect asks which account and signs out only that one", async () => {
  const view = await open((call) => (call.startsWith("GET") ? two() : Response.json({ ok: true })));
  assert.deepEqual(view.calls, ["GET /api/auth/accounts/anthropic"]);
  await view.press("Disconnect b@example.test");
  assert.deepEqual(view.calls.slice(1), ["DELETE /api/auth/accounts/anthropic/7"]);
  assert.equal(view.refreshed(), 1);
  assert.match(document.body.textContent ?? "", /Disconnected b@example\.test\./);
  await view.close();
});

test("a failed sign-out is shown, not reported as done", async () => {
  const view = await open((call) => (call.startsWith("GET") ? two() : Response.json({ error: "Account not found" }, { status: 404 })));
  await view.press("Disconnect a@example.test");
  assert.equal(document.querySelector('[role="alert"]')?.textContent, "Account not found");
  assert.equal(view.refreshed(), 0);
  await view.press("Cancel");
  assert.equal(document.querySelector('[role="group"]'), null);
  await view.close();
});

test("an answer that does not confirm the sign-out is not reported as done", async () => {
  for (const answer of [() => new Response("<html>error</html>"), () => Response.json({}), () => Response.json({ ok: false })]) {
    const view = await open((call) => (call.startsWith("GET") ? two() : answer()));
    await view.press("Disconnect a@example.test");
    assert.ok(document.querySelector('[role="alert"]')?.textContent);
    assert.equal(view.refreshed(), 0);
    await view.close();
  }
});

test("another provider never inherits the open account list", async () => {
  const view = await open((call) => (call.startsWith("GET") ? two() : Response.json({ ok: true })));
  await view.show("openai-codex");
  assert.doesNotMatch(document.body.textContent ?? "", /a@example\.test|Disconnect all/);
  assert.deepEqual(view.calls, ["GET /api/auth/accounts/anthropic"]);
  await view.close();
});
