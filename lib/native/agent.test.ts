import { expect, test } from "bun:test";
import { SessionRegistry } from "./agent";
import { getRegistry, getLocks, getNewSessionRequests } from "../rpc/registry";
import { createSseStream } from "../rpc/sse";
import { createMessageUpdateCoalescer } from "../rpc/events";
import { undeliveredQueue } from "../rpc/drain";

test("opaque SDK references survive index growth and exact UTF-16 key replacement", () => {
  const sessions = new SessionRegistry<object>();
  const keys = ["", "__proto__", "\ud801", "\ud802", "\ufffd", "🜁", "한글\0문자"];
  const values = keys.map(() => ({}));
  keys.forEach((key, index) => sessions.set(key, values[index]));
  for (let i = 0; i < 1024; i++) sessions.set(String(i), {});
  keys.forEach((key, index) => expect(sessions.get(key)).toBe(values[index]));
  const last = keys.at(-1)!;
  const replacement = {};
  sessions.set(last, replacement);
  expect(sessions.get(last)).toBe(replacement);
  expect([...sessions.keys()].slice(0, keys.length)).toEqual(keys);
  expect(sessions.delete(last)).toBe(true);
  expect(sessions.get(last)).toBeUndefined();
  sessions.set(last, replacement);
  expect([...sessions.values()].at(-1)).toBe(replacement);
  sessions.clear();
  expect(sessions.has(last)).toBe(false);
  expect(sessions.size).toBe(0);
});

test("route bundles join the process registry and start promises, not bundle-local numeric slots", async () => {
  const path = `${import.meta.dir}/../rpc/registry.ts`;
  const second = await import(`${path}?rpc-test-bundle`);
  expect(second.getRegistry()).toBe(getRegistry());
  expect(second.getLocks()).toBe(getLocks());
  expect(second.getNewSessionRequests()).toBe(getNewSessionRequests());
});

test("a cancelled stream cannot deliver through its successor even after async start resumes", async () => {
  const resume = Promise.withResolvers<void>();
  const late = Promise.withResolvers<boolean>();
  const first = createSseStream(undefined, { async start(writer) {
    await resume.promise;
    late.resolve(writer.send({ stale: true }));
    writer.end();
  } });
  await first.cancel();
  const next = createSseStream(undefined, { async start(writer) {
    resume.resolve();
    expect(await late.promise).toBe(false);
    expect(writer.send({ current: true })).toBe(true);
    writer.end();
  } });
  expect(await new Response(next).text()).toBe('data: {"current":true}\n\n');
});

test("tool order is local to each subscription and closing during a flush discards its remainder", () => {
  const delivered: string[] = [];
  const first = createMessageUpdateCoalescer(e => { delivered.push(String(e.text)); first.close(); });
  const second = createMessageUpdateCoalescer(e => delivered.push(String(e.text)));
  for (const [toolCallId, text] of [["a", "old"], ["b", "second"], ["a", "new"]]) {
    first.push({ type: "tool_execution_update", toolCallId, text });
    second.push({ type: "tool_execution_update", toolCallId, text: `other ${text}` });
  }
  first.flush();
  second.flush();
  second.close();
  expect(delivered).toEqual(["second", "other second", "other new"]);
});

test("a delivered submission consumes only one recovery slot, never a different steering lane", () => {
  const user = { role: "user" as const, timestamp: 17, content: "same text" };
  const steer = { ...user, steering: true };
  const pending = { steering: [steer, { ...steer }], followUp: [user] };
  expect(undeliveredQueue(pending, [steer])).toEqual({ steering: [steer], followUp: [user] });
  expect(undeliveredQueue(pending, [user, steer, steer])).toEqual({});
  expect(undeliveredQueue(pending, [{ ...user, timestamp: 18 }])).toEqual(pending);
});
