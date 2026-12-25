import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { DELETE } from "@/app/api/live/call/[callId]/route";
import { GET } from "@/app/api/live/events/route";
import { interpreterCall, startSessionlessCall, subscribeInterpreterCall } from "@/lib/translator-live";
import { POST } from "./route";

/** Real routes, call registry and sideband decoding; only Codex's HTTP and WebSocket ends are fake. */
const HOST = { host: "127.0.0.1:31879" };
const ORIGIN = `http://${HOST.host}`;
let calls = 0;
const sockets: FakeSideband[] = [];
let onConnected: () => void = () => {};

class FakeSideband {
  static OPEN = 1;
  static CONNECTING = 0;
  readyState = 0;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: (event: { code: number; reason: string }) => void;
  constructor() {
    sockets.push(this);
    queueMicrotask(() => { this.readyState = 1; this.onopen?.(); onConnected(); });
  }
  send() {}
  close() { this.readyState = 3; }
  said(id: string, transcript: string) {
    this.onmessage?.({ data: JSON.stringify({ type: "turn.done", turn: { id, role: "assistant", transcript } }) });
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({ code: 1000, reason: "expired" });
  }
}

const slots = ["fetch", "WebSocket", "__ompRuntimePromise"] as const;
let saved: (PropertyDescriptor | undefined)[] = [];

beforeEach(() => {
  saved = slots.map((slot) => Object.getOwnPropertyDescriptor(globalThis, slot));
  const fakes = [
    async () => new Response("answer-sdp", { status: 201, headers: { location: `/v1/live/rtc_replay${++calls}` } }),
    FakeSideband,
    Promise.resolve({ settings: Settings.isolated(), authStorage: { oauth: { access: async () => ({ accessToken: "token", accountId: "account" }) } } }),
  ];
  slots.forEach((slot, index) => Object.defineProperty(globalThis, slot, { value: fakes[index], configurable: true, writable: true }));
});
afterEach(() => {
  jest.useRealTimers();
  onConnected = () => {};
  slots.forEach((slot, index) => {
    const before = saved[index];
    if (before) Object.defineProperty(globalThis, slot, before);
    else Reflect.deleteProperty(globalThis, slot);
  });
});

const post = (signal?: AbortSignal) => POST(new Request(`${ORIGIN}/api/live/interpret`, {
  method: "POST", signal, headers: { ...HOST, "Content-Type": "application/json" }, body: JSON.stringify({ sdp: "v=0", mine: "ko", theirs: "vi" }),
}));
async function open(): Promise<string> {
  const response = await post();
  expect(response.status).toBe(200);
  return (await response.json() as { callId: string }).callId;
}
const events = (callId: string, lastId?: string) =>
  GET(new Request(`${ORIGIN}/api/live/events?callId=${callId}`, { headers: { ...HOST, ...(lastId ? { "Last-Event-ID": lastId } : {}) } }));
const hangUp = (callId: string) =>
  DELETE(new Request(`${ORIGIN}/api/live/call/${callId}`, { method: "DELETE", headers: HOST }), { params: Promise.resolve({ callId }) });
const caption = (id: number, text: string) => `id: ${id}\ndata: {"type":"transcript","role":"assistant","text":"${text}","final":true}\n\n`;
const state = (value: string) => `data: {"type":"state","state":"${value}"}\n\n`;
const NOT_FOUND = 'data: {"type":"error","message":"not-found"}\n\n';

/** Read `count` frames, then lose the connection. */
async function readThenDrop(callId: string, count: number, during: () => void = () => {}, lastId?: string): Promise<string> {
  const reader = events(callId, lastId).body!.getReader();
  during();
  let text = "";
  for (let index = 0; index < count; index += 1) text += new TextDecoder().decode((await reader.read()).value);
  await reader.cancel();
  return text;
}

test("the last utterance reaches a reader that was away when Codex ended the call", async () => {
  const callId = await open();
  expect(await readThenDrop(callId, 3, () => sockets.at(-1)!.said("t1", "Xin chào."))).toBe(state("connecting") + state("live") + caption(1, "Xin chào."));
  sockets.at(-1)!.said("t2", "Ba tô nhé.");
  sockets.at(-1)!.drop();
  expect(interpreterCall(callId)).toBeUndefined();

  expect(await events(callId, "1").text()).toBe(caption(2, "Ba tô nhé.") + NOT_FOUND);
  // The same reader may lose that answer too; with its id it can ask again, and an up-to-date one gets nothing twice.
  expect(await events(callId, "1").text()).toBe(caption(2, "Ba tô nhé.") + NOT_FOUND);
  expect(await events(callId, "2").text()).toBe(NOT_FOUND);
  expect(await events(callId).text()).toBe(NOT_FOUND);
});

test("a reader without Last-Event-ID gets the captions nobody was attached for, once", async () => {
  const callId = await open();
  // Dropped before any caption, so even a browser EventSource has no id to send.
  expect(await readThenDrop(callId, 1)).toBe(state("connecting"));
  sockets.at(-1)!.said("t1", "Xin chào.");
  expect(await readThenDrop(callId, 2)).toBe(state("live") + caption(1, "Xin chào."));
  sockets.at(-1)!.said("t2", "Cảm ơn.");
  const stream = events(callId).text();
  expect((await hangUp(callId)).status).toBe(204);
  expect(await stream).toBe(state("live") + caption(2, "Cảm ơn.") + state("closed"));
  expect(await events(callId).text()).toBe(NOT_FOUND);
});

test("a hang-up discards the captions, also when Codex had already ended the call", async () => {
  const live = await open();
  sockets.at(-1)!.said("t1", "Xin chào.");
  expect((await hangUp(live)).status).toBe(204);
  expect(await events(live, "0").text()).toBe(NOT_FOUND);
  expect(await events(live).text()).toBe(NOT_FOUND);

  const ended = await open();
  sockets.at(-1)!.said("t1", "Xin chào.");
  sockets.at(-1)!.drop();
  expect((await hangUp(ended)).status).toBe(404);
  expect(await events(ended, "0").text()).toBe(NOT_FOUND);
});

test("a call whose caller left while it was opening keeps nothing", async () => {
  const caller = new AbortController();
  onConnected = () => { sockets.at(-1)!.said("t1", "Xin chào."); caller.abort(); };
  expect((await post(caller.signal)).status).toBe(204);
  expect(await events(`rtc_replay${calls}`, "0").text()).toBe(NOT_FOUND);
});

test("a caption counts as received only when it was written to a reader", async () => {
  const callId = await open();
  sockets.at(-1)!.said("t1", "Xin chào.");
  // An id from nowhere gets no captions and must not use them up, whatever that reader hears next.
  const reader = events(callId, "99").body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(state("live"));
  sockets.at(-1)!.said("t2", "Cảm ơn.");
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(caption(2, "Cảm ơn."));
  await reader.cancel();
  // Nor does a stream that is dead by the time it is written to, on replay or live.
  const detach = subscribeInterpreterCall(callId, () => false)!;
  sockets.at(-1)!.said("t3", "Tạm biệt.");
  detach();
  expect(await readThenDrop(callId, 3)).toBe(state("live") + caption(1, "Xin chào.") + caption(3, "Tạm biệt."));
  expect((await hangUp(callId)).status).toBe(204);
});

test("captions of a call closed because its reader stayed away are still there for a minute", async () => {
  jest.useFakeTimers();
  const callId = await open();
  sockets.at(-1)!.said("t1", "Xin chào.");
  jest.advanceTimersByTime(60_000);
  expect(interpreterCall(callId)).toBeUndefined();
  expect(await events(callId).text()).toBe(caption(1, "Xin chào.") + NOT_FOUND);
});

test("captions of an ended call are forgotten after a minute", async () => {
  const callId = await open();
  jest.useFakeTimers();
  sockets.at(-1)!.said("t1", "Xin chào.");
  sockets.at(-1)!.drop();
  jest.advanceTimersByTime(59_000);
  expect(await events(callId, "0").text()).toBe(caption(1, "Xin chào.") + NOT_FOUND);
  jest.advanceTimersByTime(1_000);
  expect(await events(callId, "0").text()).toBe(NOT_FOUND);
});

test("a glasses assistant call never sends an event again, open or ended", async () => {
  const requests: string[] = [];
  const { callId } = await startSessionlessCall("v=0", "assist", {
    delegation: (_call, _itemId, request) => { requests.push(request); }, turn() {}, closed() {},
  });
  sockets.at(-1)!.onmessage?.({ data: JSON.stringify({ type: "delegation.created", item: { type: "delegation", target: "client", id: "d1", content: [{ type: "input_text", text: "call mom" }] } }) });
  sockets.at(-1)!.said("t1", "Calling.");
  expect(await readThenDrop(callId, 1, undefined, "0")).toBe(state("live"));
  const again = events(callId, "0").text();
  sockets.at(-1)!.drop();
  expect(await again).toBe(state("live") + 'data: {"type":"error","message":"expired"}\n\n' + state("closed"));
  expect(await events(callId, "0").text()).toBe(NOT_FOUND);
  expect(requests).toEqual(["call mom"]);
});
