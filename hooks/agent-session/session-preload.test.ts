import { afterEach, expect, test } from "bun:test";
import { fetchTranscript, forgetSession, preloadSession, primeSession, rememberSession } from "./session-preload";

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
  expect(paths).toContain(`/api/sessions/${ids[0]}?deferThinking=1&deferMedia=1&omitBashTrace=1&brief=1`);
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

test("a recent transcript is confirmed by its tag instead of downloaded, and a changed or forgotten one is read again", async () => {
  let version = 1;
  const sent: (string | null)[] = [];
  globalThis.fetch = (async (_input, init) => {
    const asked = new Headers(init?.headers).get("if-none-match");
    const etag = `W/"${version}"`;
    sent.push(asked);
    if (asked === etag) return new Response(null, { status: 304 });
    return Response.json({ sessionId: ids[0], leafId: `v${version}`, context: { messages: [] } }, { headers: { etag } });
  }) as typeof fetch;
  const first = (await fetchTranscript(ids[0]))!;
  rememberSession(first);
  expect(await fetchTranscript(ids[0])).toBe(first);
  version = 2;
  const changed = (await fetchTranscript(ids[0]))!;
  expect(changed.leafId).toBe("v2");
  rememberSession(changed);
  forgetSession(ids[0]);
  expect((await fetchTranscript(ids[0]))!.leafId).toBe("v2");
  expect(sent).toEqual([null, 'W/"1"', 'W/"1"', null]);
  globalThis.fetch = (async () => new Response(null, { status: 404 })) as unknown as typeof fetch;
  expect(await fetchTranscript(ids[0])).toBeNull();
});

test("a brief transcript is shown at once but still has to be replaced by the full one", async () => {
  globalThis.fetch = (async input => Response.json(String(input).endsWith("/state")
    ? { running: false } : { sessionId: ids[0], context: { messages: [], brief: true } })) as typeof fetch;
  expect((await preloadSession(ids[0])).preload?.stale).toBe(true);
});

test("the primed start session is read once, with fresh state, and never reused for a later open", async () => {
  const paths: string[] = [];
  globalThis.fetch = (async input => {
    const url = String(input);
    paths.push(url);
    return Response.json(url.endsWith("/state") ? { running: true } : { sessionId: url.split("/").at(-1)?.split("?")[0], context: { messages: [] } });
  }) as typeof fetch;
  const transcripts = (id: string) => paths.filter(path => path.includes(`${id}?`)).length;
  primeSession(ids[0]);
  expect(paths.some(path => path.endsWith("/state"))).toBe(false);
  const seed = await preloadSession(ids[0]);
  expect(await seed.preload?.state).toEqual({ running: true });
  expect(transcripts(ids[0])).toBe(1);
  await preloadSession(ids[0]);
  expect(transcripts(ids[0])).toBe(2);
  primeSession(ids[1]);
  await preloadSession(ids[2]);
  await preloadSession(ids[1]);
  expect(transcripts(ids[1])).toBe(2);
});

test("a failed primed read rejects its open so the full load can retry", async () => {
  globalThis.fetch = (async () => new Response(null, { status: 500 })) as unknown as typeof fetch;
  primeSession(ids[0]);
  await expect(Promise.resolve(preloadSession(ids[0]))).rejects.toThrow("HTTP 500");
});

test("a mismatched transcript never becomes a seed, including when state fails first", async () => {
  globalThis.fetch = (async input => String(input).endsWith("/state")
    ? Promise.reject(new Error("offline")) : Response.json({ sessionId: "wrong" })) as typeof fetch;
  await expect(Promise.resolve(preloadSession(ids[0], new AbortController().signal))).rejects.toThrow("wrong session");
});
