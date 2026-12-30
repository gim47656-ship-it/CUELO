import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AgentMessage } from "@/lib/types";
import { forgetSession, preloadSession, type SessionSeed } from "./session-preload";
import { mergeSessionSnapshotEvent } from "./session-snapshot";
import type { SessionStateApi } from "./useSessionState";
import { useSessionLoading, type SessionLoadingApi } from "./useSessionLoading";

const originalFetch = globalThis.fetch;
let reads: { url: string; answer: (messages: AgentMessage[] | null, brief?: boolean) => Promise<void> }[] = [];
const node = (id: string, children: unknown[] = []) => ({ entry: { id }, children });
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  reads = [];
  globalThis.fetch = ((input: URL | RequestInfo) => {
    const url = String(input);
    if (url.endsWith("/state")) return Promise.resolve(Response.json({ running: false }));
    if (url.includes("/context?")) {
      const { promise, resolve } = Promise.withResolvers<Response>();
      reads.push({ url, answer: async (messages) => {
        resolve(messages ? Response.json({ context: { messages, entryIds: messages.map((_, index) => `other-${index + 1}`) } }) : new Response(null, { status: 500 }));
        await settle();
      } });
      return promise;
    }
    const id = /sessions\/([^?]+)/.exec(url)![1];
    const { promise, resolve } = Promise.withResolvers<Response>();
    reads.push({
      url,
      answer: async (messages, brief) => {
        resolve(messages === null ? new Response(null, { status: 404 }) : Response.json({
          sessionId: id, leafId: `${id}-${messages.length}`,
          // As the server sends it: a straight chain folds into its last entry.
          tree: [{ ...node(`${id}-1`), children: [{ ...node(`${id}-${messages.length}`), compressedEntryIds: messages.map((_, index) => `${id}-${index + 1}`) }] }],
          context: { messages, entryIds: messages.map((_, index) => `${id}-${index + 1}`), ...(brief ? { brief } : {}) },
        }));
        await settle();
      },
    });
    return promise;
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  forgetSession("a");
  forgetSession("b");
});

/** The loader over the few cells it reads; every other setter is irrelevant to what the transcript shows. */
function openView(id: string, shown: AgentMessage[] = []) {
  const refs: Record<string, { current: unknown }> = {
    sessionIdRef: { current: id }, sessionGenRef: { current: 1 }, messagesRef: { current: shown },
    localCommandOutputsRef: { current: { sessionId: id, outputs: [], seq: 0 } },
    entryIdsRef: { current: shown.map((_, index) => `${id}-${index + 1}`) }, contextGenRef: { current: 0 },
    sessionSnapshotEntryIdRef: { current: shown.length ? `${id}-${shown.length}` : null },
  };
  const view = { error: null as string | null, leaf: null as string | null };
  const cells: Record<string, unknown> = {
    opts: {}, isNew: false, newSessionCwd: null, toolPreset: "default",
    updateMessages: (next: AgentMessage[] | ((now: AgentMessage[]) => AgentMessage[])) => {
      forgetSession(refs.sessionIdRef.current as string);
      refs.messagesRef.current = typeof next === "function" ? next(refs.messagesRef.current as AgentMessage[]) : next;
    },
    updateEntryIds: (next: string[]) => { refs.entryIdsRef.current = next; },
    setActiveLeafId: (next: string | null) => { view.leaf = next; },
    setError: (next: string | null) => { view.error = next; },
  };
  const ctx = new Proxy(cells, {
    get: (target, key: string) => key in target ? target[key]
      : key.endsWith("Ref") ? (refs[key] ??= { current: null })
      : () => {},
  }) as unknown as SessionStateApi;
  let api!: SessionLoadingApi;
  renderToStaticMarkup(createElement(() => {
    api = useSessionLoading(ctx);
    return null;
  }));
  return {
    api, view,
    messages: () => refs.messagesRef.current as AgentMessage[],
    append: (message: AgentMessage) => ctx.updateMessages((now) => [...now, message]),
    entryIds: () => refs.entryIdsRef.current as string[],
    snapshotEntry: () => refs.sessionSnapshotEntryIdRef.current,
    /** What useSessionStream does with a `session_snapshot` event. */
    snapshot: (messages: AgentMessage[]) => {
      const merged = mergeSessionSnapshotEvent({
        type: "session_snapshot", sessionId: id, entryId: `${id}-${messages.length}`,
        context: { messages, entryIds: messages.map((_, index) => `${id}-${index + 1}`) },
      }, id, refs.sessionSnapshotEntryIdRef.current as string | null, refs.messagesRef.current as AgentMessage[], refs.entryIdsRef.current as string[])!;
      refs.sessionSnapshotEntryIdRef.current = merged.entryId;
      ctx.updateMessages(merged.messages);
      ctx.updateEntryIds(merged.entryIds);
    },
    leaveFor: (next: string) => {
      refs.sessionIdRef.current = next;
      refs.sessionGenRef.current = (refs.sessionGenRef.current as number) + 1;
    },
  };
}

const user = (content: string, timestamp: number): AgentMessage => ({ role: "user", content, timestamp });
const reply = (text: string, timestamp: number): AgentMessage => ({
  role: "assistant", content: [{ type: "text", text }], provider: "p", model: "m", stopReason: "stop", timestamp,
});
const result = (text: string): AgentMessage => ({
  role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text }], isError: false, timestamp: 2,
});
const history = [user("go", 1), reply("done", 3)];

test("command discovery shares a pending read but not a failed read, a replaced session or a reload", async () => {
  const chat = openView("a");
  const requests: PromiseWithResolvers<Response>[] = [];
  globalThis.fetch = Object.assign(async () => {
    const request = Promise.withResolvers<Response>();
    requests.push(request);
    return request.promise;
  }, { preconnect: originalFetch.preconnect });
  const success = (name: string) => Response.json({ data: { commands: [{ name, source: "skill" }] } });
  const first = chat.api.loadSlashCommands();
  const same = chat.api.loadSlashCommands();
  expect(requests.length).toBe(1);
  const both = Promise.all([rejects(first, /Invalid command list/), rejects(same, /Invalid command list/)]);
  requests[0].resolve(Response.json({ data: { commands: [null] } }));
  await both;
  const old = chat.api.loadSlashCommands();
  chat.leaveFor("b");
  chat.leaveFor("a");
  const next = chat.api.loadSlashCommands();
  requests[1].resolve(success("old"));
  await rejects(old, /superseded/);
  const reloaded = chat.api.loadSlashCommands("reload");
  requests[3].resolve(success("new"));
  expect(await reloaded).toEqual([{ name: "new", source: "skill" }]);
  requests[2].resolve(success("late"));
  await rejects(next, /superseded/);
});

test("a slow refresh keeps the prompt and answers that arrived while it was downloading", async () => {
  const chat = openView("a", history);
  const refresh = chat.api.loadSession("a");
  // Repeats an earlier prompt, so equal text alone does not mean the answer has it.
  const sent = user("go", 900);
  const live = reply("working", 11);
  chat.append(sent);
  chat.append(live);
  await reads[0].answer(history);
  await refresh;
  expect(chat.messages()).toEqual([...history, sent, live]);
  expect(chat.entryIds()).toEqual(["a-1", "a-2"]);

  const next = chat.api.loadSession("a");
  await reads[1].answer([...history, user("go", 10), live]);
  await next;
  expect(chat.messages()).toEqual([...history, user("go", 10), live]);
  expect(chat.entryIds()).toHaveLength(4);
});

test("a refresh that already holds the newer messages does not show them twice", async () => {
  const chat = openView("a", history);
  const refresh = chat.api.loadSession("a");
  chat.append(user("next", 900));
  chat.append(reply("first", 11));
  chat.append(reply("second", 12));
  const recorded = [...history, user("next", 10), reply("first", 11)];
  await reads[0].answer(recorded);
  await refresh;
  expect(chat.messages()).toEqual([...recorded, reply("second", 12)]);
});

test("the full transcript replaces a brief one even after the reader sent a prompt over it", async () => {
  const opening = preloadSession("a") as Promise<SessionSeed>;
  await reads[0].answer([user("go", 1), result("cut…"), reply("done", 3)], true);
  const seed = await opening;
  const chat = openView("a", seed.context.messages);
  const load = chat.api.loadSession("a", false, true, seed);
  const sent = user("next", 900);
  chat.append(sent);
  await reads[1].answer([user("go", 1), result("whole output"), reply("done", 3)]);
  await load;
  expect(chat.messages()).toEqual([user("go", 1), result("whole output"), reply("done", 3), sent]);
});

test("an open without a preload keeps a prompt sent during either of its two reads", async () => {
  const chat = openView("a");
  const load = chat.api.loadSession("a", true, true);
  const sent = user("next", 900);
  chat.append(sent);
  await reads[0].answer([result("cut…"), reply("done", 3)], true);
  expect(chat.messages()).toEqual([result("cut…"), reply("done", 3), sent]);
  const live = reply("working", 11);
  chat.append(live);
  await reads[1].answer([result("whole output"), reply("done", 3)]);
  await load;
  expect(chat.messages()).toEqual([result("whole output"), reply("done", 3), sent, live]);
});

test("a refresh asked for before a branch switch does not take the view back", async () => {
  for (const stale of [true, false]) {
    reads = [];
    const chat = openView("a", history);
    const seed = { sessionId: "a", tree: [], leafId: "a-2", context: { messages: history, entryIds: ["a-1", "a-2"], brief: true },
      preload: { state: Promise.resolve(null), stale } } as unknown as SessionSeed;
    const load = chat.api.loadSession("a", false, stale, stale ? seed : null);
    const branch = chat.api.loadContext("a", "other-1");
    await reads[1].answer([user("other branch", 5)]);
    await branch;
    await reads[0].answer([...history, reply("newer", 9)]);
    await load;
    expect(chat.messages()).toEqual([user("other branch", 5)]);
    expect([chat.entryIds(), chat.snapshotEntry(), chat.view.leaf]).toEqual([["other-1"], "other-1", "other-1"]);
  }
});

test("a refresh that lands while a branch is still being read leaves rows and leaf agreeing either way", async () => {
  for (const answered of [true, false]) {
    reads = [];
    const chat = openView("a", history);
    const load = chat.api.loadSession("a");
    const branch = chat.api.loadContext("a", "other-1");
    await reads[0].answer(history);
    await load;
    expect(chat.view.leaf).toBe("a-2");
    const failed = answered ? null : spyOn(console, "error").mockImplementation(() => {});
    await reads[1].answer(answered ? [user("other branch", 5)] : null);
    await branch;
    failed?.mockRestore();
    expect(chat.messages()).toEqual(answered ? [user("other branch", 5)] : history);
    expect(chat.view.leaf).toBe(answered ? "other-1" : "a-2");
  }
});

test("a refresh read before a newer snapshot is asked for again instead of replacing it", async () => {
  const chat = openView("a", history);
  const load = chat.api.loadSession("a");
  const newer = [...history, user("next", 10), reply("from the snapshot", 11)];
  chat.snapshot(newer);
  const live = reply("live", 12);
  chat.append(live);
  await reads[0].answer(history);
  expect(chat.messages()).toEqual([...newer, live]);
  expect([chat.entryIds().length, chat.snapshotEntry()]).toEqual([4, "a-4"]);
  await reads[1].answer([...newer, live, reply("last", 13)]);
  await load;
  expect(chat.messages()).toEqual([...newer, live, reply("last", 13)]);
  expect([chat.entryIds().length, chat.snapshotEntry(), chat.view.leaf]).toEqual([6, "a-6", "a-6"]);
  expect(reads).toHaveLength(2);
});

test("a refresh read after the snapshot that overtook it is shown at once, above the live tail", async () => {
  const chat = openView("a", history);
  const load = chat.api.loadSession("a");
  const newer = [...history, user("next", 10)];
  chat.snapshot(newer);
  chat.append(reply("one", 11));
  chat.append(reply("two", 12));
  await reads[0].answer([...newer, reply("one", 11)]);
  await load;
  expect(chat.messages()).toEqual([...newer, reply("one", 11), reply("two", 12)]);
  expect([chat.entryIds().length, chat.snapshotEntry()]).toEqual([4, "a-4"]);
  expect(reads).toHaveLength(1);
});

test("a snapshot during the brief read is not covered by it, and the full transcript still lands", async () => {
  const chat = openView("a");
  const load = chat.api.loadSession("a", true, true);
  const newer = [...history, reply("newer", 9)];
  chat.snapshot(newer);
  await reads[0].answer(history, true);
  expect(chat.messages()).toEqual(newer);
  await reads[1].answer([...newer, reply("last", 13)]);
  await load;
  expect(chat.messages()).toEqual([...newer, reply("last", 13)]);
});

test("a late answer of the session that was left changes nothing, and the selected one opens", async () => {
  const chat = openView("a", history);
  const late = chat.api.loadSession("a", false, true);
  chat.leaveFor("b");
  const opened = chat.api.loadSession("b", true, true);
  await reads[1].answer([user("b", 1)]);
  await opened;
  await reads[0].answer([...history, reply("late", 9)]);
  await late;
  expect(chat.messages()).toEqual([user("b", 1)]);
  expect(chat.entryIds()).toEqual(["b-1"]);
  expect(reads).toHaveLength(2);
});
