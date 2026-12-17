import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { deleteSession, setSessionArchived } from "./session-actions";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function stub(impl: (url: string, init?: RequestInit) => Promise<Response>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => { calls.push({ url, init }); return impl(url, init); }) as typeof fetch;
  return calls;
}

test("delete succeeds only on a 2xx response", async () => {
  const calls = stub(async () => new Response(null, { status: 204 }));
  assert.deepEqual(await deleteSession("a/b"), { ok: true });
  assert.equal(calls[0].url, "/api/sessions/a%2Fb");
  assert.equal(calls[0].init?.method, "DELETE");
});

test("a non-ok delete is reported as failure", async () => {
  stub(async () => new Response("no", { status: 500 }));
  assert.deepEqual(await deleteSession("x"), { ok: false, error: "HTTP 500" });
});

test("archive and restore send the archived flag and surface failures", async () => {
  const calls = stub(async () => new Response(null, { status: 409 }));
  assert.deepEqual(await setSessionArchived("x", true), { ok: false, error: "HTTP 409" });
  assert.deepEqual(await setSessionArchived("x", false), { ok: false, error: "HTTP 409" });
  assert.equal(calls[0].init?.body, JSON.stringify({ archived: true }));
  assert.equal(calls[1].init?.body, JSON.stringify({ archived: false }));
});

test("a network error is a failure, not an exception", async () => {
  stub(async () => { throw new Error("offline"); });
  assert.deepEqual(await deleteSession("x"), { ok: false, error: "offline" });
});
