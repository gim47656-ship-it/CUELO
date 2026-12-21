import { afterEach, expect, test } from "bun:test";
import { forgetSession, preloadSession, rememberSession } from "./session-preload";

const original = globalThis.fetch;
const ids = Array.from({ length: 7 }, (_, i) => `fixture-${i}`);
afterEach(() => {
  globalThis.fetch = original;
  ids.forEach(forgetSession);
});

test("cold reads overlap; recent displays are synchronous, not reused state; eviction and invalidation refetch", async () => {
  const paths: string[] = [];
  let stateCalls = 0;
  const pending = Promise.withResolvers<Response>();
  globalThis.fetch = (async input => {
    const url = String(input);
    paths.push(url);
    if (url.endsWith("/state")) return ++stateCalls === 1 ? pending.promise : Response.json({ running: true });
    return Response.json({ sessionId: url.split("/").at(-1)?.split("?")[0], context: { messages: [] } });
  }) as typeof fetch;
  const open = (id: string) => preloadSession(id, new AbortController().signal);
  const cold = await open(ids[0]);
  expect(paths).toContain(`/api/sessions/${ids[0]}/state`);
  expect(paths).toContain(`/api/sessions/${ids[0]}?deferThinking=1&deferMedia=1&omitBashTrace=1`);
  pending.resolve(Response.json({ running: false }));
  expect(await cold.preload?.state).toEqual({ running: false });
  rememberSession(cold);
  for (const id of ids.slice(1, 6)) rememberSession(await open(id));
  const hit = open(ids[0]);
  expect(hit).not.toBeInstanceOf(Promise);
  expect(await (await hit).preload?.state).toEqual({ running: true });
  rememberSession(await open(ids[6]));
  expect((await open(ids[1])).preload?.stale).toBe(false);
  expect((await open(ids[0])).preload?.stale).toBe(true);
  forgetSession(ids[0]);
  expect((await open(ids[0])).preload?.stale).toBe(false);
});

test("a mismatched transcript never becomes a seed, including when state fails first", async () => {
  globalThis.fetch = (async input => String(input).endsWith("/state")
    ? Promise.reject(new Error("offline")) : Response.json({ sessionId: "wrong" })) as typeof fetch;
  await expect(Promise.resolve(preloadSession(ids[0], new AbortController().signal))).rejects.toThrow("wrong session");
});
