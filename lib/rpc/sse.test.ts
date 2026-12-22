import { mock, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

// Keep process-wide module and controller replacements out of other route tests.
const scenarios = ["live-preabort", "live-cancel", "live-abort", "live-replay", "live-event", "live-heartbeat", "text-write", "text-close", "server-stop"];
const scenario = process.env.SSE_DISCONNECT_CASE;
if (!scenario) {
  for (const name of scenarios) {
    test(`SSE disconnect: ${name}`, () => {
      const result = spawnSync(process.execPath, ["run", import.meta.path], {
        env: { ...process.env, SSE_DISCONNECT_CASE: name }, encoding: "utf8", timeout: 4000,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /CASE OK/);
    });
  }

  async function readFrames(stream: ReadableStream<Uint8Array>) {
    const text = await new Response(stream).text();
    return text.split("\n\n").filter(Boolean).map(frame => JSON.parse(frame.slice("data: ".length)) as { n: number });
  }

  test("SSE backpressure: a stalled reader is bounded, released, and still gets the queued frames in order", async () => {
    const { createSseStream } = await import("@/lib/rpc/sse");
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const released = mock(() => {});
    const pad = "x".repeat(64 * 1024);
    let accepted = 0;
    let closedAfterRefusal = false;
    const stream = createSseStream(undefined, { start(sse) {
      sse.onClose(released);
      while (accepted < 1024 && sse.send({ n: accepted, pad })) accepted++;
      closedAfterRefusal = sse.closed;
    } });
    try {
      const queued = accepted * (pad.length + 30);
      // Above the largest observed session snapshot (about 6 MiB), far below an unbounded queue.
      assert.ok(queued > 7 * 1024 * 1024 && queued < 17 * 1024 * 1024, `queued ${queued}`);
      assert.ok(closedAfterRefusal);
      assert.equal(released.mock.calls.length, 1);
      assert.equal(warn.mock.calls.length, 1);
      assert.deepEqual((await readFrames(stream)).map(frame => frame.n), Array.from({ length: accepted }, (_, n) => n));
    } finally {
      warn.mockRestore();
    }
  });

  test("SSE backpressure: a large snapshot replay with following events stays open and in order", async () => {
    const { createSseStream } = await import("@/lib/rpc/sse");
    const released = mock(() => {});
    let writer: { closed: boolean; end(): void } | undefined;
    const stream = createSseStream(undefined, { start(sse) {
      writer = sse;
      sse.onClose(released);
      assert.ok(sse.send({ n: 0, context: "s".repeat(7 * 1024 * 1024) }));
      for (let n = 1; n <= 200; n++) assert.ok(sse.send({ n }));
    } });
    const frames = readFrames(stream);
    await Bun.sleep(20);
    assert.equal(writer!.closed, false);
    assert.equal(released.mock.calls.length, 0);
    writer!.end();
    assert.deepEqual((await frames).map(frame => frame.n), Array.from({ length: 201 }, (_, n) => n));
    assert.equal(released.mock.calls.length, 1);
  });
} else if (scenario === "server-stop") {
  // `next start` waits for open responses, so a stream left open here holds the restart.
  const { createSseStream } = await import("@/lib/rpc/sse");
  const released = mock(() => {});
  const start = mock((sse: { send(data: unknown): boolean; onClose(fn: () => void): void }) => { sse.onClose(released); sse.send({ n: 1 }); });
  const readers = [createSseStream(undefined, { start }), createSseStream(undefined, { start })].map(stream => stream.getReader());
  for (const reader of readers) assert.equal((await reader.read()).done, false);
  process.kill(process.pid, "SIGTERM");
  for (const reader of readers) assert.equal((await reader.read()).done, true);
  assert.equal(released.mock.calls.length, 2);
  // A tab that reconnects while the server is stopping must not hold it again.
  assert.equal((await createSseStream(undefined, { start }).getReader().read()).done, true);
  assert.equal(start.mock.calls.length, 2);
  console.log("CASE OK");
} else {
  mock.module("@/lib/request-security", () => ({ isApiRequestAllowed: () => true, hasJsonContentType: () => true }));
  const client = new AbortController();
  const fail = () => { throw new TypeError("Controller is already closed"); };
  const proto = ReadableStreamDefaultController.prototype;
  const detach = mock(() => {});
  if (scenario.startsWith("live-")) {
    const listeners: ((event: object) => void)[] = [];
    mock.module("@/lib/live-session", () => ({ subscribeLiveCall: (_id: string, listener: (event: object) => void) => {
      listeners.push(listener);
      listener({ type: "connected" });
      return detach;
    } }));
    mock.module("@/lib/translator-live", () => ({ subscribeInterpreterCall: () => { throw new Error("unexpected fallback"); } }));
    const { GET } = await import("@/app/api/live/events/route");
    const timers = spyOn(globalThis, "setInterval");
    const clear = spyOn(globalThis, "clearInterval");
    if (scenario === "live-preabort") client.abort();
    if (scenario === "live-replay") spyOn(proto, "enqueue").mockImplementationOnce(fail);
    const res = GET(new Request("http://localhost/api/live/events?callId=rtc_1", { signal: client.signal }));
    if (scenario === "live-preabort") {
      assert.equal(res.status, 204);
      assert.equal(listeners.length, 0);
      assert.equal(timers.mock.calls.length, 0);
    } else {
      const reader = res.body!.getReader();
      if (scenario === "live-replay") {
        assert.equal(timers.mock.calls.length, 0);
      } else {
        assert.equal((await reader.read()).done, false);
        assert.equal(timers.mock.calls.length, 1);
        if (scenario === "live-cancel") await reader.cancel();
        else if (scenario === "live-abort") client.abort();
        else {
          spyOn(proto, "enqueue").mockImplementationOnce(fail);
          if (scenario === "live-event") listeners[0]({ type: "changed" });
          else {
            const tick = timers.mock.calls[0][0];
            assert.ok(typeof tick === "function");
            tick();
          }
        }
        assert.deepEqual(clear.mock.calls, [[timers.mock.results[0].value]]);
      }
      assert.equal((await reader.read()).done, true);
      client.abort();
      assert.equal(detach.mock.calls.length, 1);
    }
  } else {
    const aborted = Promise.withResolvers<void>();
    let yielded = 0;
    mock.module("@/lib/interpreter-travel", () => ({
      InterpreterTextError: class extends Error {},
      parseInterpreterTextRequest: (input: object) => input,
      streamInterpreterText: async (_request: object, signal: AbortSignal) => {
        signal.addEventListener("abort", () => aborted.resolve());
        return (async function* () {
          for (let i = 0; i < 2; i++) { yielded++; yield { type: "text", text: "word" }; }
        })();
      },
    }));
    const { POST } = await import("@/app/api/live/interpret/text/route");
    const req = new Request("http://localhost/api/live/interpret/text", { method: "POST", body: "{}" });
    if (scenario === "text-write") spyOn(proto, "enqueue").mockImplementationOnce(fail);
    const close = spyOn(proto, "close").mockImplementationOnce(fail);
    const res = await POST(req);
    assert.equal(res.status, 200);
    await aborted.promise;
    assert.equal(close.mock.calls.length, 1);
    assert.equal(yielded, scenario === "text-write" ? 1 : 2);
    await res.body!.cancel();
  }
  console.log("CASE OK");
}
