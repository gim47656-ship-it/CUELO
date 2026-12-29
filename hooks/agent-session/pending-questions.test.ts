import { afterEach, beforeEach, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SessionRun } from "@/lib/native/workbench";
import type { AgentEvent, ExtensionUiDialogRequest, InboxForm } from "./types";
import type { SessionStateApi } from "./useSessionState";
import type { SessionLoadingApi } from "./useSessionLoading";
import { useSessionOverlays } from "./useSessionOverlays";
import { useSessionTransport } from "./useSessionTransport";
import { useSessionStream } from "./useSessionStream";

const originalFetch = globalThis.fetch;
const originalSetTimeout = globalThis.setTimeout;
let timers: (() => void)[] = [];
let polls: ((body: unknown) => Promise<void>)[] = [];
const settle = () => new Promise<void>((resolve) => originalSetTimeout(resolve, 0));

beforeEach(() => {
  timers = [];
  polls = [];
  globalThis.setTimeout = ((callback: () => void) => { timers.push(callback); return 0; }) as unknown as typeof setTimeout;
  globalThis.fetch = (() => {
    const { promise, resolve } = Promise.withResolvers<Response>();
    polls.push(async (body) => { resolve(Response.json(body)); await settle(); });
    return promise;
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.setTimeout = originalSetTimeout;
});

/** The real overlay, transport and stream hooks over the cells the questions live in. */
function openChat() {
  const view = { dialog: null as ExtensionUiDialogRequest | null, inbox: [] as InboxForm[], streamClosed: false };
  const refs: Record<string, { current: unknown }> = {
    sessionIdRef: { current: "a" }, todoSeqRef: { current: 0 }, questionSeqRef: { current: 0 },
    eventStreamGraceGenerationRef: { current: 0 }, eventStreamGraceActiveRef: { current: false },
    eventSourceRef: { current: { close: () => { view.streamClosed = true; } } },
  };
  const cells: Record<string, unknown> = {
    opts: {}, run: new SessionRun(), agentRunning: false, isCompacting: false,
    setExtensionDialog: (next: ExtensionUiDialogRequest | null) => { view.dialog = next; },
    setInboxQuestions: (next: (now: InboxForm[]) => InboxForm[]) => { view.inbox = next(view.inbox); },
  };
  const base = new Proxy(cells, {
    get: (target, key: string) => key in target ? target[key]
      : key.endsWith("Ref") ? (refs[key] ??= { current: null })
      : () => {},
  }) as unknown as SessionStateApi & SessionLoadingApi;
  let scheduleClose!: (sid: string) => void;
  renderToStaticMarkup(createElement(() => {
    Object.assign(cells, useSessionOverlays(base));
    const transport = useSessionTransport(base as Parameters<typeof useSessionTransport>[0]);
    Object.assign(cells, transport);
    useSessionStream(base as Parameters<typeof useSessionStream>[0]);
    scheduleClose = transport.scheduleEventStreamClose;
    return null;
  }));
  return {
    view,
    send: (event: unknown) => (refs.handleAgentEventRef.current as (event: AgentEvent) => void)(event as AgentEvent),
    /** Ends the run and lets the idle check ask the server. */
    idleCheck: () => { scheduleClose("a"); timers.shift()!(); },
    shown: () => [view.dialog?.id ?? null, view.inbox.map(({ id }) => id)],
  };
}
const dialog = (id: string) => ({ type: "extension_ui_request", id, method: "ask", questions: [] });
const inbox = (id: string) => ({ type: "extension_ui_request", id, method: "form", background: true, form: { fields: [], sections: [] } });
const idle = (...pendingExtensionUiIds: string[]) => ({ running: true, state: { pendingExtensionUiIds } });

test("a reconnect and the idle check drop the same questions closed while away", async () => {
  const live = openChat();
  for (const event of [dialog("d"), inbox("gone"), inbox("kept")]) live.send(event);
  live.send({ type: "connected", pendingExtensionUiIds: ["kept"] });
  expect(live.shown()).toEqual([null, ["kept"]]);

  const cold = openChat();
  for (const event of [dialog("d"), inbox("gone"), inbox("kept")]) cold.send(event);
  cold.idleCheck();
  await polls[0](idle("kept"));
  expect(cold.shown()).toEqual([null, ["kept"]]);
  expect(cold.view.streamClosed).toBe(false);

  timers.shift()!();
  await polls[1]({ running: false });
  expect(cold.shown()).toEqual([null, []]);
  expect(cold.view.streamClosed).toBe(true);
});

test("a question that arrives during the idle check survives its older answer and keeps the stream", async () => {
  const arrivals: [unknown, (string | string[] | null)[]][] = [[inbox("new"), [null, ["new"]]], [dialog("new"), ["new", []]]];
  for (const [event, shown] of arrivals) {
    timers = [];
    polls = [];
    const chat = openChat();
    chat.idleCheck();
    chat.send(event);
    await polls[0](idle());
    expect(chat.shown()).toEqual(shown);
    expect(chat.view.streamClosed).toBe(false);
    // The next check is asked after the question and may close it.
    timers.shift()!();
    await polls[1](idle());
    expect(chat.shown()).toEqual([null, []]);
    expect(chat.view.streamClosed).toBe(true);
  }
});
