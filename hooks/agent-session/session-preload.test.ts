import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { fetchTranscript, forgetSession, preloadSession, primeSession, rememberSession, type SessionSeed } from "./session-preload";

const original = globalThis.fetch;
const ids = Array.from({ length: 7 }, (_, i) => `fixture-${i}`);
afterEach(() => {
  globalThis.fetch = original;
  ids.forEach(forgetSession);
});

test("cold reads overlap; recent displays are synchronous, not reused state; invalidation refetches", async () => {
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
  expect((await open(ids[0])).preload?.stale).toBe(true);
  forgetSession(ids[0]);
  expect((await open(ids[0])).preload?.stale).toBe(false);
});

describe("what stays within the budget", () => {
  const MiB = 1024 * 1024;
  const opened = new Set<string>();
  let random: ReturnType<typeof spyOn>;
  beforeEach(() => {
    let seed = 1;
    random = spyOn(Math, "random").mockImplementation(() => (seed = (seed * 48271) % 2147483647) / 2147483647);
    globalThis.fetch = (async () => Response.json({ running: false })) as unknown as typeof fetch;
  });
  afterEach(() => {
    random.mockRestore();
    opened.forEach(forgetSession);
    opened.clear();
  });
  const visit = (id: string, chars?: number) => {
    opened.add(id);
    rememberSession({ sessionId: id, chars, context: { messages: [] } } as unknown as SessionSeed);
  };
  const isKept = (id: string) => {
    const seed = preloadSession(id);
    if (seed instanceof Promise) seed.catch(() => {});
    return !(seed instanceof Promise);
  };
  const names = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${i}`);
  /** Visits every id in order, `rounds` times, and counts the ones that had to be downloaded. */
  const cycle = (group: string[], rounds: number, chars: number) => {
    let misses = 0;
    for (let round = 0; round < rounds; round++) for (const id of group) {
      if (!isKept(id)) misses++;
      visit(id, chars);
    }
    return misses;
  };

  test("everything that fits is kept, and one conversation too many does not empty the cache", () => {
    const six = names("large", 6);
    cycle(six, 1, 5 * MiB);
    expect(cycle(six, 3, 5 * MiB)).toBe(0);
    const seven = names("large", 7);
    cycle(seven, 1, 5 * MiB);
    expect(cycle(seven, 20, 5 * MiB)).toBeLessThan(0.6 * 140);
  });

  test("a new group of work replaces the old one", () => {
    cycle(names("old", 6), 5, 5 * MiB);
    const next = names("new", 5);
    cycle(next, 3, 5 * MiB);
    expect(cycle(next, 2, 5 * MiB)).toBe(0);
  });

  test("tiny and unmeasured transcripts are bounded, and an oversized one stays only as the newest", () => {
    const tiny = names("tiny", 200);
    tiny.forEach((id, index) => visit(id, index % 2 ? 1 : undefined));
    expect(isKept(tiny[199])).toBe(true);
    expect(tiny.filter(isKept).length).toBe(128);
    visit("unmeasured");
    rememberSession({ sessionId: "unmeasured", context: { messages: ["x".repeat(40 * MiB)] } } as unknown as SessionSeed);
    expect(isKept("unmeasured")).toBe(true);
    expect(tiny.some(isKept)).toBe(false);
    visit("after", MiB);
    expect(isKept("unmeasured")).toBe(false);
    expect(isKept("after")).toBe(true);
  });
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
