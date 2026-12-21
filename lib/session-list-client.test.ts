import { afterEach, expect, test } from "bun:test";
import { createSessionListClient, initialSessionList } from "./session-list-client";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const rows = (...ids: string[]) => ids.map(id => ({
  id, path: "", cwd: "/project", created: "", modified: "2026-12-10T00:00:00.000Z", messageCount: 0, firstMessage: "",
}));
function setup() {
  let state = initialSessionList;
  const requests: { path: string; answer: (response: Response) => void; signal?: AbortSignal | null }[] = [];
  globalThis.fetch = ((url, init) => new Promise<Response>(answer => {
    requests.push({ path: String(url), answer, signal: init?.signal });
  })) as typeof fetch;
  const client = createSessionListClient(next => { state = next; });
  client.select("0:", 0, false);
  return { client, requests, snapshot: () => state };
}
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

test("preview, duplicate mount and URL restore share one full download", async () => {
  const { client, requests, snapshot } = setup();
  client.select("0:", 0, false);
  requests[0].answer(Response.json({ sessions: rows("recent"), partial: true }));
  await settle();
  expect(snapshot()).toMatchObject({ sessions: rows("recent"), complete: false, pending: true });
  client.select("0:recent", 0, true);
  const waiting = client.currentSessions();
  requests[1].answer(Response.json({ sessions: rows("recent", "older") }));
  expect(await waiting).toEqual(rows("recent", "older"));
  expect(snapshot()).toMatchObject({ key: "0:recent", complete: true, pending: false });
  expect(requests.map(r => r.path)).toEqual(["/api/sessions?recent=1", "/api/sessions"]);
  expect(requests.every(r => r.signal instanceof AbortSignal)).toBe(true);
});

test("selection reuses a complete preview; forced refresh supersedes pending reads", async () => {
  const { client, requests, snapshot } = setup();
  requests[0].answer(Response.json({ sessions: rows("a") }));
  await client.currentSessions();
  client.select("0:a", 0, true);
  expect(requests).toHaveLength(1);
  client.select("0:b", 0, false);
  client.select("0:a", 0, false);
  expect(requests).toHaveLength(1);
  expect(await client.currentSessions()).toEqual(rows("a"));
  void client.refresh();
  void client.refresh();
  client.select("1:a", 1, false);
  expect(requests[3].path).toBe("/api/sessions?force=1");
  requests[3].answer(Response.json({ sessions: rows("fresh") }));
  await client.currentSessions();
  requests[1].answer(Response.json({ sessions: rows("stale") }));
  requests[2].answer(new Response(null, { status: 500 }));
  await settle();
  expect(snapshot()).toMatchObject({ key: "1:a", complete: true, sessions: rows("fresh"), error: null });
});

test("failed preview falls back to full, failed full never settles, manual refresh recovers", async () => {
  const { client, requests, snapshot } = setup();
  requests[0].answer(new Response(null, { status: 503 }));
  await settle();
  requests[1].answer(Response.json({ sessions: rows("bad"), partial: true }));
  expect(await client.currentSessions()).toBeNull();
  expect(snapshot()).toMatchObject({ complete: false, pending: false, error: "Error: Invalid session census" });
  const retry = client.refresh(true);
  requests[2].answer(Response.json({ sessions: [] }));
  await retry;
  expect(snapshot()).toMatchObject({ complete: true, pending: false, error: null });
});

test("manual refresh during a preview discards it without starting a stale full request", async () => {
  const { client, requests, snapshot } = setup();
  const refresh = client.refresh(true);
  requests[1].answer(Response.json({ sessions: rows("fresh") }));
  await refresh;
  requests[0].answer(Response.json({ sessions: rows("stale"), partial: true }));
  await settle();
  expect(requests).toHaveLength(2);
  expect(snapshot().sessions).toEqual(rows("fresh"));
});
