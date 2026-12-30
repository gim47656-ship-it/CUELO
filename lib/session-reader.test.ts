import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { sessionPathKey } from "./session-path";
import type { AgentMessage, SessionEntry, SessionInfo } from "./types";
import { composeDocumentPrompt } from "./document-attachments";
import { formatLiveTranscriptContent, LIVE_TRANSCRIPT_MESSAGE_TYPE } from "./live-types";
import {
  attachSessionProjectInfo,
  isTrialSessionCwd,
  listAllSessions,
  mergeSessionLists,
  buildSessionContext,
  buildSessionContextWithUsage,
  collectBranchPath,
  collectDisplayEntries,
  getHistoricalContextUsage,
  getSessionEntries,
  cacheSessionPath,
  invalidateSessionListCache,
  invalidateSessionPathCache,
  readFirstUserMessage,
  readSessionHeader,
  readSessionActivity,
  resolveSessionIdByPath,
  resolveSessionPath,
} from "./session-reader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent";
import { invalidateProjectCache, resolveProject } from "./worktree";
import { isResultToCheck, markSessionOpened, parseResultReviewState, serializeResultReviewState } from "./result-review";
import { buildTranscriptRenderPlan, partitionTranscriptPlan } from "./transcript-plan";

test("first prompt survives split role markers and UTF-8, but requires a complete line within 1 MiB", () => {
  const dir = mkdtempSync(join(tmpdir(), "cuelo-prompt-"));
  const path = join(dir, "session.jsonl");
  try {
    const row = JSON.stringify({ type: "message", message: { role: "user", content: "한글" } }) + "\n";
    for (const split of [row.indexOf('"role"') + 3, row.indexOf("한") + 1]) {
      const prefix = '{"role":"user",\n'.padEnd(65536 - split);
      writeFileSync(path, prefix + row);
      assert.equal(readFirstUserMessage(path), "한글");
    }
    const limit = " ".repeat(1024 * 1024 - Buffer.byteLength(row));
    writeFileSync(path, limit + row);
    assert.equal(readFirstUserMessage(path), "한글");
    writeFileSync(path, " " + limit + row);
    assert.equal(readFirstUserMessage(path), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

type BuildContextArgs = Parameters<typeof buildSessionContext> extends [unknown, ...infer Rest] ? Rest : never;
/**
 * An entry fixture as the SDK writes it to the session file. `type`, `id`, `parentId` and the message role are checked
 * against the real types; the remaining payload fields keep the SDK's on-disk shape (image `data`/`mimeType`, tool
 * call `id`/`name`/`arguments`, `attribution`, `providerPayload`), which differs from CUELO's own entry types.
 */
interface EntryFixture {
  type: SessionEntry["type"];
  id: string;
  parentId: string | null;
  timestamp?: string;
  message?: { role: AgentMessage["role"]; [field: string]: unknown };
  [field: string]: unknown;
}
/** The projection never reads the SDK fields the fixtures leave out (usage, api, stopReason), so the cast lives here once. */
const contextOf = (entries: readonly (EntryFixture | SessionEntry)[], ...rest: BuildContextArgs) => buildSessionContext(entries as unknown as Parameters<typeof buildSessionContext>[0], ...rest);

interface ProbeBlock {
  type?: string;
  text: string;
  thinking?: string;
  thinkingSignature: string;
  toolCallId?: string;
  toolName?: string;
  toolImage?: unknown;
  input: { tasks: { name: string; agent: string; task: string }[] };
}
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** Throws when the value is missing, so a missing lookup fails the test as direct access did. */
function must<T>(value: T | null | undefined, label = "value"): T {
  assert.ok(value !== null && value !== undefined, `${label} must exist`);
  return value;
}

/** The projected messages are probed for fields that exist only on some message kinds, so they are read through this loose view. */
interface MessageView {
  role: string;
  customType?: string;
  toolName?: string;
  model?: string;
  provider?: string;
  liveSpeaker?: unknown;
  providerPayload: { encrypted: string };
  trackerTodos?: { tasks: { status: string }[] }[][];
  details: { statusEvents: { detail: string }[] };
  content: ProbeBlock[];
}
const view = (message: unknown) => message as MessageView;
type ListingRow = Awaited<ReturnType<typeof SessionManager.listAll>>[number];
/** The listing fixtures carry only the row fields the listing reads; the one cast to the full row type lives here. */
type ListedRow = Pick<ListingRow, "path" | "id" | "cwd" | "created" | "modified" | "messageCount" | "firstMessage"> & Partial<Pick<ListingRow, "title" | "size">>;
const stubListAll = (rows: () => ListedRow[] | Promise<ListedRow[]>) => {
  SessionManager.listAll = async () => (await rows()) as ListingRow[];
};
const attachProjectInfo = (rows: readonly Pick<SessionInfo, "cwd">[]) => attachSessionProjectInfo(rows as SessionInfo[]);
/** isResultToCheck reads only these session fields. */
const resultCandidate = (value: Pick<SessionInfo, "id" | "modified" | "conversationModified">) => value as SessionInfo;
/** The `message` of a stored entry fixture. */
const storedMessage = (entry: unknown) => (entry as { message: unknown }).message;

function resetSessionListState() {
  globalThis.__cueloSessionCatalog = undefined;
}

function userEntry(id: string, parentId: string | null, content: string | { type: string; [field: string]: unknown }[], timestamp = "2026-01-01T00:00:00.000Z"): EntryFixture {
  return {
    type: "message",
    id,
    parentId,
    timestamp,
    message: {
      role: "user",
      content,
    },
  };
}

function assistantEntry(id: string, parentId: string | null, text: string, timestamp = "2026-01-01T00:00:00.000Z"): EntryFixture {
  return {
    type: "message",
    id,
    parentId,
    timestamp,
    message: {
      role: "assistant",
      provider: "test",
      model: "test-model",
      content: [{ type: "text", text }],
    },
  };
}

test("sessions whose cwd is a test_session workspace are flagged as trial runs", () => {
  assert.equal(isTrialSessionCwd("/home/user/.omp/agent/test-sessions/01/ws/trial-ab/cases/o1", "/home/user/.omp/agent"), true);
  assert.equal(isTrialSessionCwd("/home/user/.omp/agent/test-sessions", "/home/user/.omp/agent"), true);
  assert.equal(isTrialSessionCwd("/home/user/.omp/agent/test-sessions-archive/x", "/home/user/.omp/agent"), false);
  assert.equal(isTrialSessionCwd("/home/user/src/app", "/home/user/.omp/agent"), false);
  assert.equal(isTrialSessionCwd("", "/home/user/.omp/agent"), false);
});

test("branch identity survives duplicate IDs, cycles and missing retained ancestors", () => {
  const entries = [
    { id: "한글", parentId: null, type: "message" },
    { id: "loop", parentId: "한글", type: "message" },
    { id: "한글", parentId: "loop", type: "message" },
    { id: "summary", parentId: "한글", type: "compaction", firstKeptEntryId: "other" },
    { id: "other", parentId: "summary", type: "message" },
  ];
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const branch = collectBranchPath(entries, byId, "missing");
  assert.deepEqual(branch, entries.slice(1));
  assert.equal(branch[1], entries[2]);
  assert.deepEqual(collectDisplayEntries(branch), { hidden: entries.slice(1, 3), displayed: entries.slice(3) });
  assert.deepEqual(collectBranchPath(entries, byId, "loop"), [entries[2], entries[1]]);
  assert.deepEqual(collectBranchPath(entries, byId, null), []);
});

// omp renders the compaction summary at the chronological point it fired —
// after the kept messages, before the post-compaction turns — so the browser
// transcript matches what the TUI shows.
test("renders the SDK compaction-aware context with aligned entry IDs", () => {
  const entries: EntryFixture[] = [
    userEntry("u1", null, "old user request"),
    assistantEntry("a1", "u1", "old assistant answer"),
    userEntry("u2", "a1", "kept user request"),
    {
      type: "compaction",
      id: "cmp",
      parentId: "u2",
      timestamp: "2026-01-01T00:00:03.000Z",
      summary: "old exchange summary",
      firstKeptEntryId: "u2",
      tokensBefore: 123,
    },
    userEntry("u3", "cmp", "after compaction"),
  ];

  const context = contextOf(entries);

  assert.deepEqual(context.entryIds, ["u2", "cmp", "u3"]);
  assert.deepEqual(
    context.messages.map((message) => [message.role, view(message).customType, view(message).content]),
    [
      ["user", undefined, "kept user request"],
      ["custom", "compaction", "old exchange summary"],
      ["user", undefined, "after compaction"],
    ],
  );
});

test("projects persisted live voice turns into attributed conversation messages", () => {
  const entries: EntryFixture[] = [
    {
      type: "custom_message",
      id: "voice-user",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      customType: LIVE_TRANSCRIPT_MESSAGE_TYPE,
      content: formatLiveTranscriptContent("user", "회의 일정 확인해 줘"),
      display: true,
      details: { role: "user" },
      attribution: "user",
    },
    {
      type: "custom_message",
      id: "voice-assistant",
      parentId: "voice-user",
      timestamp: "2026-01-01T00:00:01.000Z",
      customType: LIVE_TRANSCRIPT_MESSAGE_TYPE,
      content: formatLiveTranscriptContent("assistant", "내일 오전 일정부터 볼게요."),
      display: true,
      details: { role: "assistant" },
      attribution: "agent",
    },
  ];

  const context = contextOf(entries);

  assert.deepEqual(context.entryIds, ["voice-user", "voice-assistant"]);
  assert.deepEqual(context.messages[0], {
    role: "user",
    content: "회의 일정 확인해 줘",
    timestamp: Date.parse("2026-01-01T00:00:00.000Z"),
  });
  assert.deepEqual(context.messages[1], {
    role: "assistant",
    content: [{ type: "text", text: "내일 오전 일정부터 볼게요." }],
    model: "Codex Live",
    provider: "openai-codex",
    stopReason: "stop",
    timestamp: Date.parse("2026-01-01T00:00:01.000Z"),
  });
});

test("live voice replies keep Codex as the generator but name the character that actually spoke", () => {
  const voiceEntry = (id: string, details: JsonValue): EntryFixture => ({
    type: "custom_message",
    id,
    parentId: null,
    timestamp: "2026-01-01T00:00:01.000Z",
    customType: LIVE_TRANSCRIPT_MESSAGE_TYPE,
    content: formatLiveTranscriptContent("assistant", "응, 듣고 있어."),
    display: true,
    details,
    attribution: "agent",
  });
  const [rin, native, malformed] = [
    voiceEntry("rin", { role: "assistant", speaker: { alias: "RIN(린)", mode: "character" } }),
    voiceEntry("native", { role: "assistant", speaker: { alias: "MIO(미오)", mode: "native" } }),
    voiceEntry("bad", { role: "assistant", speaker: { alias: "", mode: "character" } }),
  ].map((entry) => contextOf([entry]).messages[0]);

  assert.equal(view(rin).provider, "openai-codex");
  assert.equal(view(rin).model, "Codex Live");
  assert.deepEqual(view(rin).liveSpeaker, { alias: "RIN(린)", mode: "character" });
  assert.deepEqual(view(native).liveSpeaker, { alias: "MIO(미오)", mode: "native" });
  assert.equal("liveSpeaker" in malformed, false, "깨진 화자는 지어내지 않고 비운다");
});

test("uses only the latest compaction on the active path", () => {
  const entries: EntryFixture[] = [
    userEntry("u1", null, "old request"),
    assistantEntry("a1", "u1", "old answer"),
    userEntry("u2", "a1", "first kept request"),
    {
      type: "compaction",
      id: "cmp1",
      parentId: "u2",
      timestamp: "2026-01-01T00:00:03.000Z",
      summary: "first summary",
      firstKeptEntryId: "u2",
      tokensBefore: 100,
    },
    assistantEntry("a2", "cmp1", "second kept answer"),
    userEntry("u3", "a2", "second kept request"),
    {
      type: "compaction",
      id: "cmp2",
      parentId: "u3",
      timestamp: "2026-01-01T00:00:06.000Z",
      summary: "latest summary",
      firstKeptEntryId: "a2",
      tokensBefore: 200,
    },
    assistantEntry("a3", "cmp2", "latest answer"),
  ];

  const context = contextOf(entries);

  assert.deepEqual(context.entryIds, ["a2", "u3", "cmp2", "a3"]);
  assert.equal(context.messages[2].role, "custom");
  assert.equal(context.messages[2].content, "latest summary");
  assert.equal(context.messages.length, context.entryIds.length);
});

test("uses the selected leaf's path before a later compaction", () => {
  const entries: EntryFixture[] = [
    userEntry("u1", null, "root request"),
    assistantEntry("a1", "u1", "root answer"),
    userEntry("u2", "a1", "main branch"),
    {
      type: "compaction",
      id: "cmp",
      parentId: "u2",
      timestamp: "2026-01-01T00:00:03.000Z",
      summary: "main branch summary",
      firstKeptEntryId: "u2",
      tokensBefore: 100,
    },
    userEntry("alt", "a1", "alternate branch"),
  ];

  const context = contextOf(entries, "alt");

  assert.deepEqual(context.entryIds, ["u1", "a1", "alt"]);
  assert.equal(context.messages.some((message) => message.role === "custom"), false);
});

test("returns an empty context for a null leaf", () => {
  const context = contextOf([
    userEntry("u1", null, "not active"),
  ], null);

  assert.deepEqual(context.messages, []);
  assert.deepEqual(context.entryIds, []);
});

test("reports the fallback model a session switched to, and the default one otherwise", () => {
  const change = (id: string, parentId: string, model: string, role?: string): EntryFixture => ({ type: "model_change", id, parentId, timestamp: "2026-01-01T00:00:00.000Z", model, ...(role ? { role } : {}) });
  const entries: EntryFixture[] = [userEntry("u1", null, "hello"), change("m1", "u1", "anthropic/main-model")];

  assert.deepEqual(contextOf(entries).model, { provider: "anthropic", modelId: "main-model" });
  assert.deepEqual(
    contextOf([...entries, change("m2", "m1", "openai/backup-model", "fallback")]).model,
    { provider: "openai", modelId: "backup-model" },
  );
});

test("one context build yields the same display context and usage as the separate readers", async () => {
  const saved = globalThis.__ompRuntimePromise;
  globalThis.__ompRuntimePromise = Promise.resolve({ modelRegistry: {
    find: () => ({ api: "openai-completions", provider: "anthropic", id: "main-model", contextWindow: 1000, input: ["text"], reasoning: false, maxTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }),
  } } as never);
  try {
    const anchor = assistantEntry("a1", "m1", "answer");
    (anchor.message as Record<string, unknown>).stopReason = "stop";
    (anchor.message as Record<string, unknown>).usage = { input: 90, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 100 };
    (anchor.message as Record<string, unknown>).contextSnapshot = { promptTokens: 120 };
    const entries = [
      userEntry("u1", null, "hello"),
      { type: "thinking_level_change", id: "t1", parentId: "u1", timestamp: "2026-01-01T00:00:00.000Z", thinkingLevel: "high" },
      { type: "model_change", id: "m1", parentId: "t1", timestamp: "2026-01-01T00:00:00.000Z", model: "anthropic/main-model" },
      anchor,
      userEntry("u2", "a1", "a pending follow-up after the anchored response"),
    ] as unknown as SessionEntry[];
    const options = { deferThinking: true, omitBashTrace: true, cwd: "/repo" };

    const combined = await buildSessionContextWithUsage(entries, "u2", options);
    assert.deepEqual(combined.context, buildSessionContext(entries, "u2", options));
    assert.deepEqual(combined.contextUsage, await getHistoricalContextUsage(entries, "u2"));
    assert.equal(combined.context.thinkingLevel, "high");
    assert.deepEqual(combined.context.model, { provider: "anthropic", modelId: "main-model" });
    assert.equal(combined.context.messages.length, 3);
    // The anchor's recorded prompt plus the follow-up after it.
    assert.equal(combined.contextUsage?.contextWindow, 1000);
    assert.ok((combined.contextUsage?.tokens ?? 0) > 120);

    // An independent context snapshot remains useful when the provider omitted billing tokens.
    const omitted = { input: 90, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 100, tokensMissing: true };
    const message = anchor.message as Record<string, unknown>;
    message.usage = omitted;
    assert.equal((await getHistoricalContextUsage(entries, "a1"))?.tokens, 120);
    delete message.contextSnapshot;
    assert.equal(await getHistoricalContextUsage(entries, "a1"), undefined);
    message.usage = { ...omitted, contextTokens: 75 };
    assert.equal((await getHistoricalContextUsage(entries, "a1"))?.tokens, 75);
  } finally {
    globalThis.__ompRuntimePromise = saved;
  }
});

// 압축이 가린 구간의 작업 기록: 발주·결과·판정·wait·async-result만, 원문 없이, durable todo와 함께.
function hiddenWorkEntries(): EntryFixture[] {
  const toolResult = (id: string, parentId: string, message: { toolCallId: string; toolName: string; details: JsonValue }): EntryFixture => ({ type: "message", id, parentId, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "toolResult", content: [{ type: "text", text: "본문 ".repeat(50) }], ...message } });
  return [
    userEntry("u1", null, "긴 요청 원문"),
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: {
        role: "assistant",
        provider: "test",
        model: "test-model",
        content: [
          { type: "text", text: "맡기겠습니다" },
          { type: "toolCall", id: "t1", name: "task", arguments: { tasks: [{ name: "Fixer", agent: "maker", task: "TASK_GUARD:\nWORK_CLASS: feature\nTASK_TITLE: 고치기\n\n긴 브리프 원문" }] } },
          { type: "toolCall", id: "todo1", name: "todo", arguments: { op: "replace" } },
        ],
      },
    },
    toolResult("r1", "a1", { toolCallId: "t1", toolName: "task", details: { progress: [{ index: 0, id: "Fixer", agent: "maker", status: "pending", task: "Complete assignment thoroughly:\n\nTASK_TITLE: 고치기\n\n긴 브리프 원문" }] } }),
    toolResult("r2", "r1", { toolCallId: "todo1", toolName: "todo", details: { op: "replace", phases: [{ name: "P", tasks: [{ content: "할 일", status: "in_progress" }] }] } }),
    toolResult("r3", "r2", { toolCallId: "w1", toolName: "wait", details: { jobs: [{ type: "task", id: "Fixer", status: "completed" }, { type: "bash", id: "b", status: "completed" }] } }),
    toolResult("r4", "r3", { toolCallId: "v1", toolName: "routing_verdict", details: { ok: true, record: { assignmentId: "s#t1#0", verdict: "rework", attempt: 1, reason: "경계 보완", evidence: ["x"] } } }),
    { type: "custom", id: "edit", parentId: "r4", timestamp: "2026-01-01T00:00:02.000Z", customType: "user_todo_edit", data: { phases: [{ name: "P", tasks: [{ content: "할 일", status: "completed" }] }] } },
    { type: "custom_message", id: "n1", parentId: "edit", timestamp: "2026-01-01T00:00:02.000Z", customType: "async-result", display: true, content: '<system-notice>\n<task-result id="Fixer" agent="maker" status="completed" duration="1m">긴 결과</task-result>' },
    userEntry("u2", "n1", "다음"),
    userEntry("u3", "u2", "또 다음"),
    assistantEntry("a2", "u3", "kept answer"),
    { type: "compaction", id: "cmp", parentId: "a2", timestamp: "2026-01-01T00:00:03.000Z", summary: "요약", firstKeptEntryId: "a2", tokensBefore: 10 },
    assistantEntry("a3", "cmp", "after"),
  ];
}

test("carries only the hidden history's dispatch records, reduced, and its last durable todo", () => {
  const context = contextOf(hiddenWorkEntries());

  assert.deepEqual(context.entryIds, ["a2", "cmp", "a3"]);
  const work = context.compactedWork;
  assert.ok(work);
  assert.deepEqual(work.messages.map((message) => [message.role, view(message).toolName ?? view(message).customType]), [
    ["user", undefined],
    ["assistant", undefined],
    ["toolResult", "task"],
    ["toolResult", "wait"],
    ["toolResult", "routing_verdict"],
    ["custom", "async-result"],
    ["user", undefined],
  ]);
  const compactedTask = view(work.messages[1]).content[0];
  assert.equal(compactedTask.toolCallId, "t1");
  assert.equal(compactedTask.toolName, "task");
  assert.equal(compactedTask.input.tasks[0].name, "Fixer");
  assert.equal(compactedTask.input.tasks[0].agent, "maker");
  assert.match(compactedTask.input.tasks[0].task, /^TASK_TITLE: 고치기$/m);
  assert.match(compactedTask.input.tasks[0].task, /^WORK_CLASS: feature$/m);
  assert.deepEqual(view(work.messages[2]).details, { progress: [{ index: 0, id: "Fixer", agent: "maker", task: "TASK_TITLE: 고치기" }] });
  assert.deepEqual(view(work.messages[3]).details, { jobs: [{ type: "task", id: "Fixer", status: "completed" }] });
  assert.deepEqual(view(work.messages[4]).details, { record: { verdict: "rework", assignmentId: "s#t1#0", attempt: 1, reason: "경계 보완" } });
  assert.equal(view(work.messages[5]).content, '<task-result id="Fixer" agent="maker" status="completed" duration="1m">');
  const text = JSON.stringify(work);
  for (const body of ["긴 요청 원문", "긴 브리프 원문", "본문", "긴 결과", "맡기겠습니다"]) assert.equal(text.includes(body), false, body);
  // 마지막 durable todo는 tool 결과보다 뒤의 user_todo_edit — omp tracker의 재수화 규칙과 같다.
  assert.deepEqual(work.todoPhases, [{ name: "P", tasks: [{ content: "할 일", status: "completed" }] }]);
});

test("tracker todo records on the shown branch ride on the message before them, without adding transcript rows", () => {
  const list = (status: string) => ({ phases: [{ name: "P", tasks: [{ content: "할 일", status }] }] });
  const record = (id: string, parentId: string, data: JsonValue): EntryFixture => ({ type: "custom", id, parentId, timestamp: "2026-01-01T00:00:02.000Z", customType: "user_todo_edit", data });
  const entries: EntryFixture[] = [
    userEntry("u1", null, "요청"),
    record("before-call", "u1", list("pending")),
    assistantEntry("a1", "before-call", "eval 실행"),
    record("bridged-1", "a1", list("in_progress")),
    record("bridged-2", "bridged-1", list("completed")),
    record("broken", "bridged-2", { phases: "not a list" }),
    { type: "custom", id: "other", parentId: "broken", timestamp: "2026-01-01T00:00:02.000Z", customType: "todo_hud_state", data: { visibility: "dismissed" } },
    assistantEntry("a2", "other", "끝"),
    // Another branch from u1: its record never reaches this view.
    record("side", "u1", list("abandoned")),
  ];
  const context = contextOf(entries, "a2");
  assert.deepEqual(context.entryIds, ["u1", "a1", "a2"]);
  assert.deepEqual(context.messages.map((message) => view(message).trackerTodos?.map((phases) => phases[0].tasks[0].status) ?? null), [
    ["pending"], ["in_progress", "completed"], null,
  ]);
  assert.equal(view(storedMessage(entries[2])).trackerTodos, undefined, "the stored entry is not rewritten");
  const side = contextOf(entries, "side");
  assert.deepEqual(side.messages.map((message) => view(message).trackerTodos?.map((phases) => phases[0].tasks[0].status) ?? null), [["abandoned"]]);
});

test("hidden history without dispatch or todo records carries nothing", () => {
  const context = contextOf([
    userEntry("u1", null, "old request"),
    assistantEntry("a1", "u1", "old answer"),
    userEntry("u2", "a1", "kept"),
    { type: "compaction", id: "cmp", parentId: "u2", timestamp: "2026-01-01T00:00:03.000Z", summary: "s", firstKeptEntryId: "u2", tokensBefore: 1 },
  ]);
  assert.equal(context.compactedWork, null);
});

test("a reload from the session file restores the same hidden work", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cuelo-compacted-work-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = join(dir, "session.jsonl");
  const entries = hiddenWorkEntries();
  writeFileSync(filePath, [
    { type: "session", version: 3, id: "compacted", timestamp: "2026-01-01T00:00:00.000Z", cwd: "" },
    ...entries,
  ].map((line) => JSON.stringify(line)).join("\n") + "\n");

  const reloaded = contextOf(await getSessionEntries(filePath));
  assert.deepEqual(reloaded.compactedWork, contextOf(entries).compactedWork);
  assert.deepEqual(reloaded.entryIds, ["a2", "cmp", "a3"]);
});

test("defers historical thinking without changing live-session content", () => {
  const entries: EntryFixture[] = [
    userEntry("u1", null, "start"),
    {
      ...assistantEntry("a1", "u1", "answer"),
      message: {
        role: "assistant",
        provider: "test",
        model: "test-model",
        content: [
          { type: "thinking", thinking: "large reasoning" },
          { type: "text", text: "answer" },
        ],
      },
    },
  ];

  const deferred = contextOf(entries, undefined, { deferThinking: true });
  assert.deepEqual(view(deferred.messages[1]).content[0], {
    type: "thinking",
    thinking: "",
    deferred: true,
  });

  const full = contextOf(entries);
  assert.equal(view(full.messages[1]).content[0].thinking, "large reasoning");
});

test("caps oversized strings a live session still holds, keeping image payloads", () => {
  const huge = "x".repeat(2_000_000);
  const image = { type: "image", mimeType: "image/png", data: "A".repeat(1_000_000) };
  const entries: EntryFixture[] = [
    userEntry("u1", null, "start"),
    {
      type: "message",
      id: "t1",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:00.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "eval",
        content: [{ type: "text", text: "ok" }, image],
        details: { statusEvents: [{ op: "browser", detail: huge }] },
      },
    },
  ];

  const result = contextOf(entries).messages[1];
  const detail = view(result).details.statusEvents[0].detail;
  assert.equal(detail.length, 500_000);
  assert.ok(detail.endsWith("[Session persistence truncated large content]"));
  assert.equal(view(result).content[1], image);
  assert.equal(view(storedMessage(entries[1])).details.statusEvents[0].detail, huge);
  assert.equal(contextOf(entries).messages[0], entries[0].message);
});

test("does not defer empty historical thinking blocks", () => {
  const entries: EntryFixture[] = [
    userEntry("u1", null, "start"),
    {
      ...assistantEntry("a1", "u1", "answer"),
      message: {
        role: "assistant",
        provider: "test",
        model: "test-model",
        content: [
          { type: "thinking", thinking: "" },
          { type: "text", text: "answer" },
        ],
      },
    },
  ];

  const context = contextOf(entries, undefined, { deferThinking: true });
  assert.deepEqual(view(context.messages[1]).content[0], { type: "thinking", thinking: "" });
});

test("drops opaque provider replay data from UI messages but keeps it in the entries", () => {
  const message: NonNullable<EntryFixture["message"]> = {
    role: "assistant",
    provider: "test",
    model: "test-model",
    get providerPayload() { return { encrypted: "c".repeat(1000) }; },
    get inputTransformations() { throw new Error("unavailable replay transformations"); },
    content: [
      { type: "thinking", thinking: "", thinkingSignature: "s".repeat(1000) },
      { type: "text", text: "answer", textSignature: "t".repeat(100) },
    ],
  };
  const entries: EntryFixture[] = [userEntry("u1", null, "start"), { ...assistantEntry("a1", "u1", "answer"), message }];

  const shown = contextOf(entries, undefined, { deferThinking: true }).messages[1];
  assert.equal("providerPayload" in shown, false);
  assert.equal("inputTransformations" in shown, false);
  assert.deepEqual(view(shown).content, [{ type: "thinking", thinking: "" }, { type: "text", text: "answer" }]);
  assert.equal(view(shown).model, "test-model");
  assert.equal(view(storedMessage(entries[1])).content[0].thinkingSignature.length, 1000);
  assert.equal(view(storedMessage(entries[1])).providerPayload.encrypted.length, 1000);
});

test("the current request survives an unreadable tool body in a previous compacted request", () => {
  const check = {
    ...assistantEntry("check", "current", ""),
    message: { role: "assistant" as const, provider: "test", model: "test",
      content: [{ type: "toolCall", id: "run", name: "bash", arguments: { command: "bun test" } }] },
  };
  const entries: EntryFixture[] = [
    userEntry("old", null, "old request"),
    { type: "message", id: "prior", parentId: "old", message: {
      role: "toolResult", toolCallId: "read-file", toolName: "read",
      get content() { throw new Error("old output unavailable"); },
      get details() { throw new Error("old details unavailable"); },
    } },
    userEntry("current", "prior", "check it"),
    check,
    { type: "message", id: "result", parentId: "check", message: {
      role: "toolResult", toolCallId: "run", toolName: "bash", content: [], details: { exitCode: 1 },
    } },
    assistantEntry("reply", "result", "failed"),
    { type: "compaction", id: "cmp", parentId: "reply", summary: "summary", firstKeptEntryId: "reply", tokensBefore: 10 },
  ];
  const context = contextOf(entries);
  assert.equal(context.compactedWork?.openRequest?.summary.checks[0]?.state, "failed");
  assert.deepEqual(context.entryIds, ["reply", "cmp"]);
  assert.throws(() => contextOf(entries, "prior"), /old output unavailable/);
});

test("session switch projection omits only bash trace and leaves the full history intact", () => {
  const details = { trace: { seq: 2 }, exitCode: 0 };
  const content = [{ type: "text", text: "ok" }];
  const entries: EntryFixture[] = ["bash", "other"].map((toolName, i) => ({
    type: "message", id: String(i), parentId: i ? "0" : null,
    message: { role: "toolResult", toolCallId: `call-${i}`, toolName, content, details },
  }));
  const slim = contextOf(entries, "1", { omitBashTrace: true });
  assert.deepEqual(slim.messages, [
    { ...entries[0].message, details: { exitCode: 0 } }, entries[1].message,
  ]);
  assert.deepEqual(view(contextOf(entries, "1").messages[0]).details, { trace: { seq: 2 }, exitCode: 0 });
});

test("the brief projection shortens only older tool output and keeps every message in place", () => {
  const long = "가".repeat(5_000);
  const entries: EntryFixture[] = [userEntry("u", null, long)];
  for (let i = 0; i < 30; i++) {
    entries.push(
      { type: "message", id: `a${i}`, parentId: i ? `r${i - 1}` : "u", message: { role: "assistant", provider: "p", model: "m", content: [{ type: "text", text: long }, { type: "toolCall", id: `c${i}`, name: "bash", arguments: { command: long } }] } },
      { type: "message", id: `r${i}`, parentId: `a${i}`, message: { role: "toolResult", toolCallId: `c${i}`, toolName: "bash", content: [{ type: "text", text: long }], details: { exitCode: 0, note: long } } },
    );
  }
  const full = contextOf(entries, "r29");
  const brief = contextOf(entries, "r29", { brief: true });
  assert.equal(brief.brief, true);
  assert.equal("brief" in full, false);
  assert.deepEqual(brief.entryIds, full.entryIds);
  assert.deepEqual(brief.messages.slice(-40), full.messages.slice(-40));
  assert.deepEqual(brief.messages[0], full.messages[0]);
  const cut = `${"가".repeat(199)}…`;
  assert.deepEqual(view(brief.messages[1]).content, [{ type: "text", text: long }, { ...view(full.messages[1]).content[1], input: { command: cut } }]);
  assert.deepEqual(brief.messages[2], { ...full.messages[2], content: [{ type: "text", text: cut }], details: { exitCode: 0, note: cut } });
  // Nothing to shorten: the response already is the full transcript.
  assert.equal("brief" in contextOf(entries.slice(0, 39), "r18", { brief: true }), false);
});

test("defers only base64 images from historical tool results", () => {
  const userImage = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "QUJDRA==" },
  };
  const toolImage = {
    type: "image",
    source: { type: "base64", media_type: "image/jpeg", data: "QUJDRA==" },
  };
  const toolUrlImage = {
    type: "image",
    source: { type: "url", url: "https://example.com/result.png" },
  };
  const flatToolImage = {
    type: "image",
    data: "QUJDRA==",
    mimeType: "image/png",
  };
  const entries: EntryFixture[] = [
    userEntry("u1", null, [{ type: "text", text: "inspect this" }, userImage]),
    assistantEntry("a1", "u1", "reading"),
    {
      type: "message",
      id: "tr1",
      parentId: "a1",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call1",
        content: [
          { type: "text", text: "Read image file" },
          toolImage,
          flatToolImage,
          toolUrlImage,
        ],
      },
    },
  ];

  const deferred = contextOf(entries, undefined, { deferToolResultImages: true });
  assert.deepEqual(view(deferred.messages[0]).content[1], userImage);
  assert.deepEqual(view(deferred.messages[2]).content[0], { type: "text", text: "Read image file" });
  assert.deepEqual(view(deferred.messages[2]).content[1], toolUrlImage);
  assert.match(view(deferred.messages[2]).content[2].text, /2 tool result images omitted.*image\/jpeg, image\/png.*~8 bytes/);

  const full = contextOf(entries);
  assert.deepEqual(view(full.messages[2]).content[1], toolImage);
  assert.deepEqual(view(full.messages[2]).content[2], flatToolImage);
  assert.deepEqual(view(full.messages[2]).content[3], toolUrlImage);
});

test("preserves hidden custom messages so the UI can render them collapsed", () => {
  const entries: EntryFixture[] = [
    userEntry("u1", null, "start"),
    {
      type: "custom_message",
      id: "c1",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:01.000Z",
      customType: "extension_debug",
      content: "hidden extension payload",
      display: false,
      details: { source: "test" },
    },
    assistantEntry("a1", "c1", "done"),
  ];

  const context = contextOf(entries);

  assert.deepEqual(context.entryIds, ["u1", "c1", "a1"]);
  assert.equal(context.messages[1].role, "custom");
  assert.equal(context.messages[1].customType, "extension_debug");
  assert.equal(context.messages[1].display, false);
  assert.equal(context.messages[1].content, "hidden extension payload");
});

test("preserves valid epoch timestamps on synthetic UI messages", () => {
  const entries: EntryFixture[] = [
    userEntry("u1", null, "start"),
    {
      type: "compaction",
      id: "cmp",
      parentId: "u1",
      timestamp: "1970-01-01T00:00:00.000Z",
      summary: "epoch summary",
      firstKeptEntryId: "u1",
      tokensBefore: 10,
    },
  ];

  const context = contextOf(entries);

  assert.deepEqual(context.entryIds, ["u1", "cmp"]);
  assert.equal(context.messages[1].role, "custom");
  assert.equal(context.messages[1].customType, "compaction");
  assert.equal(context.messages[1].timestamp, 0);
});

test("reads only a bounded session header, including headers larger than 4 KiB", () => {
  const dir = mkdtempSync(join(tmpdir(), "cuelo-header-"));
  const filePath = join(dir, "session.jsonl");
  const parentSession = `/tmp/${"p".repeat(5_000)}.jsonl`;
  writeFileSync(filePath, `${JSON.stringify({
    type: "session",
    version: 3,
    id: "session",
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: dir,
    parentSession,
  })}\n${JSON.stringify(userEntry("u1", null, "message"))}\n`);

  try {
    assert.equal(readSessionHeader(filePath)?.parentSession, parentSession);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reads the session header after the leading title slot", () => {
  const dir = mkdtempSync(join(tmpdir(), "cuelo-header-title-"));
  const filePath = join(dir, "session.jsonl");
  const parentSession = join(dir, "parent.jsonl");
  writeFileSync(filePath, `${JSON.stringify({ type: "title", v: 1, title: "t", source: "auto", pad: " ".repeat(100) })}\n${JSON.stringify({
    type: "session",
    version: 3,
    id: "session",
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: dir,
    parentSession,
  })}\n${JSON.stringify(userEntry("u1", null, "message"))}\n`);

  try {
    assert.equal(readSessionHeader(filePath)?.parentSession, parentSession);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("returns null for malformed or unbounded session headers", () => {
  const dir = mkdtempSync(join(tmpdir(), "cuelo-header-invalid-"));
  const malformedPath = join(dir, "malformed.jsonl");
  const oversizedPath = join(dir, "oversized.jsonl");
  const nullPath = join(dir, "null.jsonl");
  writeFileSync(malformedPath, "{not-json}\n");
  writeFileSync(oversizedPath, "x".repeat(64 * 1024));
  writeFileSync(nullPath, "null\n");

  try {
    assert.equal(readSessionHeader(malformedPath), null);
    assert.equal(readSessionHeader(oversizedPath), null);
    assert.equal(readSessionHeader(nullPath), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("keeps forward and reverse session path caches in sync", async () => {
  const sessionId = "cache-test-session";
  const filePath = join(tmpdir(), "cuelo-cache-test", "..", "cache-test", "session.jsonl");

  cacheSessionPath(sessionId, filePath);
  try {
    assert.equal(
      await resolveSessionIdByPath(filePath),
      sessionId,
    );
  } finally {
    invalidateSessionPathCache(sessionId);
  }

  assert.equal(globalThis.__ompSessionPathCache?.has(sessionId), false);
  assert.equal(globalThis.__ompPathToSessionIdCache?.has(sessionPathKey(filePath)), false);
});

test("a path transferred while an existence check is pending cannot be used by its former owner", async t => {
  const root = mkdtempSync(join(tmpdir(), "cuelo-transfer-"));
  const file = join(root, "held.jsonl");
  const first = "before-transfer", second = "after-transfer";
  writeFileSync(file, JSON.stringify({ type: "session", id: second }) + "\n");
  t.after(() => {
    invalidateSessionPathCache(first);
    invalidateSessionPathCache(second);
    rmSync(root, { recursive: true, force: true });
  });
  cacheSessionPath(first, file);
  const lookup = resolveSessionPath(first);
  // Wait for the wasm-bindgen future to enter the asynchronous access call.
  await Promise.resolve();
  cacheSessionPath(second, file);
  assert.equal(await lookup, null);
  assert.equal(await resolveSessionPath(second), file);
  assert.equal(await resolveSessionIdByPath(file), second);
});

test("a pending lookup follows a new path registered for the same session", async t => {
  const root = mkdtempSync(join(tmpdir(), "cuelo-move-"));
  const id = "same-session-moved";
  const file = join(root, "present.jsonl");
  writeFileSync(file, JSON.stringify({type: "session", id}) + "\n");
  t.after(() => {
    invalidateSessionPathCache(id);
    rmSync(root, {recursive: true, force: true});
  });
  for (const present of [false, true]) {
    const old = join(root, "old.jsonl");
    if (present) writeFileSync(old, JSON.stringify({type: "session", id}) + "\n");
    cacheSessionPath(id, old);
    const pending = resolveSessionPath(id);
    await Promise.resolve();
    cacheSessionPath(id, file);
    assert.equal(await pending, file);
    assert.equal(await resolveSessionIdByPath(file), id);
  }
});

test("drops cached paths for transient sessions that were never persisted", async (t) => {
  const sessionId = "transient-cache-test-session";
  const dir = mkdtempSync(join(tmpdir(), "cuelo-transient-session-"));
  const filePath = join(dir, "session.jsonl");
  const originalListAll = SessionManager.listAll;
  stubListAll(() => []);
  resetSessionListState();
  cacheSessionPath(sessionId, filePath);
  t.after(() => {
    SessionManager.listAll = originalListAll;
    invalidateSessionPathCache(sessionId);
    resetSessionListState();
    rmSync(dir, { recursive: true, force: true });
  });

  assert.equal(await resolveSessionPath(sessionId), null);
  assert.equal(globalThis.__ompSessionPathCache?.has(sessionId), false);
});

test("forced session listing bypasses the fresh server cache", async (t) => {
  const originalListAll = SessionManager.listAll;
  let scans = 0;
  stubListAll(() => {
    scans += 1;
    return [];
  });
  resetSessionListState();
  t.after(() => {
    SessionManager.listAll = originalListAll;
    resetSessionListState();
  });

  await listAllSessions({ force: true });
  await listAllSessions();
  assert.equal(scans, 1);

  await listAllSessions({ force: true });
  assert.equal(scans, 2);
});

test("hides extracted document text from persisted session listings", async (t) => {
  const originalListAll = SessionManager.listAll;
  const firstMessage = composeDocumentPrompt("Review the attachment", [{
    name: "manual.pdf",
    mimeType: "application/pdf",
    size: 42,
    text: "private extracted body",
  }]);
  stubListAll(() => [{
    path: "V:/sessions/document.jsonl",
    id: "document-session",
    cwd: "",
    title: undefined,
    created: new Date("2026-01-01T00:00:00.000Z"),
    modified: new Date("2026-01-01T00:00:01.000Z"),
    messageCount: 1,
    firstMessage,
  }]);
  resetSessionListState();
  t.after(() => {
    SessionManager.listAll = originalListAll;
    resetSessionListState();
  });

  const sessions = await listAllSessions({ force: true });
  assert.equal(sessions[0].firstMessage, "Review the attachment");
});

// 2026-09-28: opening an old session in the browser started an AgentSession whose idle
// dispose appended `session_exit`. The mtime moved to today, so 9/23 sessions were listed
// under "today" although nothing was said in them. 2026-12-25: the same dispose also appended
// `prompt-prefix-snapshot` before the exit, so every session rose again 10 minutes after its last answer.
test("records written after the conversation ended do not move a session's listed activity time", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cuelo-session-activity-"));
  const header = { type: "session", version: 3, id: "x", timestamp: "2026-09-23T00:00:00.000Z", cwd: "" };
  const exit = (at: string) => ({ type: "custom", customType: "session_exit", timestamp: at, data: { reason: "dispose" } });
  const write = (name: string, entries: readonly { type: string; [field: string]: unknown }[]) => {
    const filePath = join(dir, name);
    writeFileSync(filePath, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    return filePath;
  };
  const disposedOnly = write("disposed.jsonl", [
    header,
    userEntry("u1", null, "old question", "2026-09-23T04:52:00.000Z"),
    exit("2026-09-28T02:48:43.000Z"),
    exit("2026-09-28T06:47:16.000Z"),
  ]);
  // A large tool result in front of the exit lines needs the backward walk past one chunk.
  const largeBeforeExit = write("large.jsonl", [
    header,
    assistantEntry("a1", null, "x".repeat(200_000), "2026-09-23T02:17:00.000Z"),
    exit("2026-09-28T01:56:04.000Z"),
  ]);
  const active = write("active.jsonl", [
    header,
    userEntry("u1", null, "new question", "2026-09-28T05:00:00.000Z"),
  ]);
  const at = (time: string) => `2026-09-28T${time}.000Z`;
  const custom = (customType: string, time: string) => ({ type: "custom", customType, timestamp: at(time), data: {} });
  const answered = [header, userEntry("u1", null, "q", at("05:00:00")), assistantEntry("a1", "u1", "done", at("05:10:00"))];
  const closedIdle = write("closed-idle.jsonl", [...answered,
    custom("prompt-prefix-snapshot", "05:20:07"), custom("session_exit", "05:20:08")]);
  const learned = write("learned.jsonl", [...answered,
    { type: "custom_message", customType: "autolearn-saved", content: "saved", display: true, timestamp: at("05:12:00") },
    { type: "model_usage", timestamp: at("05:12:01") },
    { type: "message", id: "d1", parentId: "a1", timestamp: at("05:13:00"), message: { role: "developer", content: "reminder" } },
    custom("prompt-prefix-snapshot", "05:20:07"), custom("session_exit", "05:20:08"), custom("prompt-prefix-snapshot", "06:30:00")]);
  const working = write("working.jsonl", [...answered, userEntry("u2", "a1", "more", at("05:30:00")),
    { type: "message", id: "t1", parentId: "u2", timestamp: at("05:40:00"), message: { role: "toolResult", toolCallId: "t", content: [] } }]);
  const spoken = write("spoken.jsonl", [...answered,
    { type: "custom_message", customType: LIVE_TRANSCRIPT_MESSAGE_TYPE, content: "voice", display: true, timestamp: at("05:50:00") }]);
  const fork = write("fork.jsonl", answered);
  const mtime = new Date("2026-09-28T07:00:00.000Z");
  const originalListAll = SessionManager.listAll;
  stubListAll(() => [disposedOnly, largeBeforeExit, active, closedIdle, learned, working, spoken, fork, join(dir, "missing.jsonl")].map((path, index) => ({
    path, id: `activity-${index}`, cwd: "", created: new Date(path === fork ? at("06:00:00") : "2026-09-23T00:00:00.000Z"),
    modified: mtime, size: index, messageCount: 1, firstMessage: "q",
  })));
  resetSessionListState();
  t.after(() => {
    SessionManager.listAll = originalListAll;
    resetSessionListState();
    rmSync(dir, { recursive: true, force: true });
  });

  const sessions = await listAllSessions({ force: true });
  const listed = new Map(sessions.map((session) => [session.id, session.modified]));
  assert.deepEqual([...listed.keys()].sort().map((id) => listed.get(id)), [
    "2026-09-23T04:52:00.000Z",
    "2026-09-23T02:17:00.000Z",
    at("05:00:00"),
    at("05:10:00"),
    at("05:10:00"),
    at("05:40:00"),
    at("05:50:00"),
    at("06:00:00"), // a fork copies old entries but is itself new
    mtime.toISOString(), // unreadable file: the listing's own time
  ]);
  assert.deepEqual(mergeSessionLists(sessions, []).map((session) => session.id),
    [8, 7, 6, 5, 3, 4, 2, 0, 1].map((index) => `activity-${index}`));
});

for (const shape of ["eval-after-exit", "prefix-before-exit"]) {
  test(`checked results survive reload, restart and revival with ${shape} metadata`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "cuelo-reviewed-result-"));
    const path = join(dir, "result.jsonl");
    const created = "2026-11-17T00:24:52.615Z";
    const answered = "2026-11-17T00:31:34.354Z";
    const checkedAt = Date.parse("2026-11-17T00:32:00.000Z");
    const metadataAt = "2026-11-17T00:45:40.552Z";
    const header = { type: "session", version: 3, id: "reviewed", timestamp: created, cwd: "" };
    writeFileSync(path, [
      header,
      userEntry("u1", null, "sanitized question", created),
      assistantEntry("a1", "u1", "sanitized result", answered),
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    utimesSync(path, new Date(answered), new Date(answered));
    const originalListAll = SessionManager.listAll;
    stubListAll(() => [{
      path, id: "reviewed", cwd: "", created: new Date(created),
      modified: statSync(path).mtime, size: statSync(path).size,
      messageCount: 2, firstMessage: "sanitized question",
    }]);
    resetSessionListState();
    t.after(() => {
      SessionManager.listAll = originalListAll;
      resetSessionListState();
      rmSync(dir, { recursive: true, force: true });
    });
    const [initial] = await listAllSessions({ force: true });
    const checked = markSessionOpened(parseResultReviewState(null, Date.parse(created)), initial, checkedAt);
    const stored = serializeResultReviewState(checked);
    const exit = { type: "custom", customType: "session_exit", timestamp: metadataAt };
    const metadata = shape === "eval-after-exit"
      ? [exit, { type: "custom_message", customType: "eval-state-context", content: "internal", display: false, timestamp: metadataAt }]
      : [{ type: "custom", customType: "prompt-prefix-snapshot", data: {}, timestamp: metadataAt }, exit];
    appendFileSync(path, metadata.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    utimesSync(path, new Date(metadataAt), new Date(metadataAt));

    for (const lifecycle of ["page reload", "server restart", "session revival"]) {
      if (lifecycle !== "page reload") {
        resetSessionListState();
        globalThis.__ompSessionActivityCache = undefined;
      }
      const persisted = await listAllSessions({ force: true });
      const rows = lifecycle === "session revival"
        ? mergeSessionLists(persisted, [{ ...initial, modified: metadataAt }])
        : persisted;
      const restored = parseResultReviewState(stored, Date.parse(metadataAt));
      assert.equal(rows.length, 1, `${lifecycle}: disk and revived RPC identity must be one conversation`);
      assert.equal(isResultToCheck(rows[0], new Set(), restored), false, `${lifecycle}: no duplicate delivery of the same result`);
      assert.equal(rows[0].conversationModified, answered);
      assert.equal(rows[0].modified, answered, `${lifecycle}: metadata does not reorder the list`);
    }
    const nextAnswer = "2026-11-17T00:50:00.000Z";
    appendFileSync(path, JSON.stringify(assistantEntry("a2", "a1", "a genuinely new result", nextAnswer)) + "\n");
    utimesSync(path, new Date(nextAnswer), new Date(nextAnswer));
    const [updated] = await listAllSessions({ force: true });
    assert.equal(isResultToCheck(updated, new Set(), parseResultReviewState(stored, Date.parse(nextAnswer))), true);
  });
}

// 2026-09-29: the SDK lists a session from its first 4 KB only. A title slot, memory recall and
// the xd:// device notice pushed the first prompt past that window, so the sidebar showed
// "(no messages)" and auto-naming refused the session as empty.
test("recovers the first prompt that sits past the SDK's 4 KB listing window", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cuelo-session-first-"));
  const filePath = join(dir, "late-prompt.jsonl");
  writeFileSync(filePath, [
    { type: "session", version: 3, id: "late", timestamp: "2026-09-29T00:00:00.000Z", cwd: "" },
    { type: "custom_message", customType: "xdev-mount-notice", content: "x".repeat(9_000) },
    userEntry("u1", null, "배포 최신버전 맞춰줘", "2026-09-29T00:00:01.000Z"),
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  const originalListAll = SessionManager.listAll;
  stubListAll(() => [{
    path: filePath, id: "late", cwd: "", created: new Date("2026-09-29T00:00:00.000Z"),
    modified: new Date("2026-09-29T00:00:02.000Z"), size: 9_500, messageCount: 0, firstMessage: "(no messages)",
  }]);
  resetSessionListState();
  t.after(() => {
    SessionManager.listAll = originalListAll;
    resetSessionListState();
    rmSync(dir, { recursive: true, force: true });
  });

  const [session] = await listAllSessions({ force: true });
  assert.equal(session.firstMessage, "배포 최신버전 맞춰줘");
  assert.equal(session.messageCount, 1);
});

test("a scan invalidated in flight retries before returning to its caller", async (t) => {
  const originalListAll = SessionManager.listAll;
  let scans = 0;
  let releaseFirstScan!: () => void;
  let markFirstScanStarted!: () => void;
  const firstScanStarted = new Promise<void>((resolve) => {
    markFirstScanStarted = resolve;
  });
  const firstScanGate = new Promise<void>((resolve) => {
    releaseFirstScan = resolve;
  });
  stubListAll(async () => {
    scans += 1;
    if (scans === 1) {
      markFirstScanStarted();
      await firstScanGate;
    }
    return [];
  });
  resetSessionListState();
  t.after(() => {
    SessionManager.listAll = originalListAll;
    resetSessionListState();
  });

  const listing = listAllSessions({ force: true });
  await firstScanStarted;
  invalidateSessionListCache();
  releaseFirstScan();
  await listing;

  assert.equal(scans, 2);
});

test("disk sessions replace runtime snapshots with the same id", () => {
  const base = {
    path: "/tmp/session.jsonl",
    id: "same-id",
    cwd: "/tmp",
    created: "2026-01-01T00:00:00.000Z",
    modified: "2026-01-01T00:00:01.000Z",
    messageCount: 2,
    firstMessage: "persisted",
  };
  const persisted = { ...base };
  const runtime = {
    ...base,
    path: "/tmp/not-written-yet.jsonl",
    modified: "2026-01-01T00:00:02.000Z",
    firstMessage: "runtime",
    transient: true,
  };
  const runtimeOnly = {
    ...runtime,
    id: "runtime-only",
    modified: "2026-01-01T00:00:03.000Z",
  };

  const merged = mergeSessionLists([persisted], [runtime, runtimeOnly]);

  assert.deepEqual(merged.map((session) => session.id), ["runtime-only", "same-id"]);
  assert.equal(merged[1], persisted);
  assert.equal(merged[1].transient, undefined);
});

test("session grouping keeps linked worktrees together, including a nested dir the worktree config declares as its work tree", { skip: process.platform === "win32" }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cuelo-session-project-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "protocol.file.allow=always", ...args], { cwd, stdio: "pipe" });
  const repo = join(root, "repo");
  const linked = join(root, "linked");
  const nested = join(repo, "sub", "deep");
  const plainNonGit = join(root, "plain-dir");
  const submoduleSource = join(root, "sub-source");
  for (const dir of [repo, submoduleSource]) {
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "a"), "a");
    git(dir, "add", "a");
    git(dir, "commit", "-qm", "init");
  }
  mkdirSync(nested, { recursive: true });
  mkdirSync(plainNonGit);
  git(repo, "worktree", "add", "-q", linked, "-b", "feature");
  git(repo, "submodule", "add", "-q", submoduleSource, "modsub");
  // A linked worktree whose own config makes a nested directory the work tree: git then reports that
  // directory as a worktree top level although it holds no `.git` of its own.
  const declaring = join(root, "declaring");
  const declared = join(declaring, "inner");
  git(repo, "worktree", "add", "-q", declaring, "-b", "declaring");
  mkdirSync(declared);
  git(repo, "config", "extensions.worktreeConfig", "true");
  git(declaring, "config", "--worktree", "core.worktree", declared);

  invalidateProjectCache();
  const rows = [repo, nested, plainNonGit, linked, join(repo, "modsub"), declared, join(root, "gone")].map((cwd) => ({ cwd }));
  const grouped = await attachProjectInfo(rows);
  const byCwd = new Map(grouped.map((row) => [row.cwd, row]));

  for (const cwd of [repo, nested, plainNonGit, join(repo, "modsub"), join(root, "gone")]) {
    assert.equal(must(byCwd.get(cwd)).projectRoot, cwd, cwd);
    assert.equal(must(byCwd.get(cwd)).worktreeBranch, undefined, cwd);
  }
  assert.equal(must(byCwd.get(linked)).projectRoot, repo);
  assert.equal(must(byCwd.get(linked)).worktreeBranch, "feature");
  assert.equal(must(byCwd.get(declared)).projectRoot, repo);
  assert.equal(must(byCwd.get(declared)).worktreeBranch, "declaring");

  // The metadata proof a session list records must not stand in for the full lookup the worktree UI reads...
  const full = await resolveProject(repo);
  assert.equal(full.branch, "main");
  assert.equal(full.isTopLevel, true);
  assert.equal((await resolveProject(nested)).isTopLevel, false);

  // ...and it expires with the same invalidation: a directory that becomes a linked worktree is regrouped.
  const late = join(root, "late");
  mkdirSync(late);
  assert.equal((await attachProjectInfo([{ cwd: late }]))[0].projectRoot, late);
  git(repo, "worktree", "add", "-q", late, "-b", "late");
  assert.equal((await attachProjectInfo([{ cwd: late }]))[0].projectRoot, late, "within the cache lifetime");
  invalidateProjectCache();
  const regrouped = (await attachProjectInfo([{ cwd: late }]))[0];
  assert.equal(regrouped.projectRoot, repo);
  assert.equal(regrouped.worktreeBranch, "late");
});

test("session grouping files a worktree subdirectory, live or removed, under the same main-repo subdirectory", { skip: process.platform === "win32" }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cuelo-session-project-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "pipe" });
  const repo = join(root, "repo");
  mkdirSync(join(repo, "sub", "deep"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "sub", "deep", "a"), "a");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  const live = join(`${repo}-worktrees`, "wt-s-20261118-aaaaaaaa");
  git(repo, "worktree", "add", "-q", live, "-b", "wt/s-20261118-aaaaaaaa");
  const removed = join(`${repo}-worktrees`, "wt-s-20261118-bbbbbbbb");

  invalidateProjectCache();
  const rows = [join(live, "sub", "deep"), join(removed, "sub", "deep"), removed].map((cwd) => ({ cwd }));
  const [liveSub, removedSub, removedTop] = await attachProjectInfo(rows);
  assert.equal(liveSub.projectRoot, join(repo, "sub", "deep"));
  assert.equal(liveSub.worktreeBranch, "wt/s-20261118-aaaaaaaa");
  assert.equal(removedSub.projectRoot, join(repo, "sub", "deep"));
  assert.equal(removedSub.worktreeBranch, "wt-s-20261118-bbbbbbbb");
  assert.equal(removedTop.projectRoot, repo);
  assert.equal((await resolveProject(join(live, "sub", "deep"))).isTopLevel, false);
  // A child name that merely starts with ".." is inside the worktree.
  mkdirSync(join(live, "..cache"));
  assert.equal((await resolveProject(join(live, "..cache"))).projectRoot, join(repo, "..cache"));
  // A nested "-worktrees" folder inside a removed worktree does not hide the outer boundary.
  assert.equal((await resolveProject(join(removed, "assets-worktrees", "x"))).projectRoot, join(repo, "assets-worktrees", "x"));
});

test("session grouping does not trust an incomplete nested .git directory that git itself ignores", { skip: process.platform === "win32" }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cuelo-session-project-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "pipe" });
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a"), "a");
  git(repo, "add", "a");
  git(repo, "commit", "-qm", "init");
  const outer = join(root, "outer");
  git(repo, "worktree", "add", "-q", outer, "-b", "outer");
  // The worktree config names a nested directory as the work tree. That directory holds a `.git` with a HEAD
  // but no objects or refs: git does not accept it as a repository and keeps discovering the outer worktree.
  const nested = join(outer, "inner");
  mkdirSync(join(nested, ".git"), { recursive: true });
  writeFileSync(join(nested, ".git", "HEAD"), "ref: refs/heads/main\n");
  git(repo, "config", "extensions.worktreeConfig", "true");
  git(outer, "config", "--worktree", "core.worktree", nested);

  invalidateProjectCache();
  const truth = await resolveProject(nested);
  assert.equal(truth.isWorktree, true, "git groups the nested directory with the outer linked worktree");
  invalidateProjectCache();
  const grouped = (await attachProjectInfo([{ cwd: nested }]))[0];
  assert.equal(grouped.projectRoot, repo);
  assert.equal(grouped.worktreeBranch, "outer");
});

test("session grouping checks a bare-style HEAD at every ancestor even when an empty .git directory sits beside it", { skip: process.platform === "win32" }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cuelo-session-project-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "pipe" });
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a"), "a");
  git(repo, "add", "a");
  git(repo, "commit", "-qm", "init");
  const linked = join(root, "linked");
  git(repo, "worktree", "add", "-q", linked, "-b", "linked");
  // A cwd inside the linked worktree's administrative git dir. Empty `.git` directories there make git skip
  // them while the same directories still hold the HEAD (and commondir) git accepts as a git dir.
  const adminDir = join(repo, ".git", "worktrees", "linked");
  const nested = join(adminDir, "inner");
  mkdirSync(join(nested, ".git"), { recursive: true });
  mkdirSync(join(adminDir, ".git"));
  mkdirSync(join(repo, ".git", ".git"));
  git(repo, "config", "extensions.worktreeConfig", "true");
  writeFileSync(join(adminDir, "config.worktree"), `[core]\n\tworktree = ${nested}\n`);

  invalidateProjectCache();
  const truth = await resolveProject(nested);
  invalidateProjectCache();
  const grouped = (await attachProjectInfo([{ cwd: nested }]))[0];
  assert.equal(grouped.projectRoot, truth.projectRoot);
  assert.equal(grouped.worktreeBranch, truth.isWorktree && truth.branch ? truth.branch : undefined);
  assert.equal(truth.isWorktree, true, JSON.stringify(truth));
});

test("conversation activity uses the same projection and main-lane classification as the transcript", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cuelo-conversation-activity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const oldAt = "2026-11-17T00:00:00.000Z";
  const newAt = "2026-11-17T01:00:00.000Z";
  const custom = (customType: string, content = "new visible result", display = true) => ({
    type: "custom_message", id: "c1", parentId: "a1", timestamp: newAt, customType, content, display,
  });
  interface ActivityEntry {
    type: string; id?: string; parentId?: string | null; timestamp?: string; customType?: string; content?: string; display?: boolean;
    details?: { role: string }; summary?: string; firstKeptEntryId?: string; tokensBefore?: number; message?: EntryFixture["message"];
  }
  const cases: [ActivityEntry, boolean][] = [
    [{ ...custom(LIVE_TRANSCRIPT_MESSAGE_TYPE, formatLiveTranscriptContent("assistant", "voice reply")), details: { role: "assistant" } }, true],
    [custom("command"), true],
    [custom("autolearn-saved"), true],
    [custom("autolearn-saved", "hidden", false), false],
    [custom("eval-state-context", "internal", false), false],
    [{ type: "custom", customType: "prompt-prefix-snapshot", timestamp: newAt }, false],
    [{ type: "model_usage", timestamp: newAt }, false],
    [{ type: "compaction", id: "cmp", parentId: "a1", timestamp: newAt, summary: "internal summary", firstKeptEntryId: "a1", tokensBefore: 42 }, false],
    [{ type: "message", id: "tool", parentId: "a1", timestamp: newAt, message: { role: "toolResult", content: [{ type: "text", text: "tool log" }] } }, false],
    [assistantEntry("a2", "a1", "a large visible result " + "x".repeat(9 * 1024 * 1024), newAt), true],
  ];
  for (const [index, [entry, visible]] of cases.entries()) {
    const path = join(dir, `${index}.jsonl`);
    writeFileSync(path, [
      { type: "session", id: "fixture", timestamp: oldAt, cwd: "" },
      assistantEntry("a1", null, "previous result", oldAt),
      entry,
    ].map((item) => JSON.stringify(item)).join("\n") + "\n");
    assert.equal((await readSessionActivity(path)).conversation, visible ? newAt : oldAt, `entry ${index}`);
  }
});

test("a torn diagnostic line cannot hide an unseen result", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cuelo-torn-result-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "torn.jsonl");
  const created = "2026-11-17T00:00:00.000Z";
  const answered = "2026-11-17T00:02:00.000Z";
  writeFileSync(path, [
    { type: "session", id: "torn", timestamp: created, cwd: "" },
    userEntry("u1", null, "question", created),
    assistantEntry("a1", "u1", "unseen result", answered),
  ].map((entry) => JSON.stringify(entry)).join("\n") + '\n{"type":"custom","customT\n');
  const activity = await readSessionActivity(path);
  assert.equal(activity.conversation, answered);
  const state = markSessionOpened(parseResultReviewState(null, Date.parse(created)), { id: "torn", modified: created }, Date.parse(created) + 60_000);
  assert.equal(isResultToCheck(resultCandidate({ id: "torn", modified: answered, conversationModified: activity.conversation }), new Set(), state), true);
});

test("an image-only tool result advances activity when the real transcript displays its answer", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cuelo-image-result-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "image.jsonl");
  const at = ["2026-11-17T00:00:00.000Z", "2026-11-17T00:01:00.000Z", "2026-11-17T00:02:00.000Z"];
  const entries: EntryFixture[] = [
    userEntry("u1", null, "make an image", at[0]),
    { type: "message", id: "a1", parentId: "u1", timestamp: at[1], message: { role: "assistant", content: [{ type: "toolCall", id: "img", name: "generate_image", arguments: {} }] } },
    { type: "message", id: "t1", parentId: "a1", timestamp: at[2], message: { role: "toolResult", toolCallId: "img", toolName: "generate_image", content: [{ type: "image", data: "AA==", mimeType: "image/png" }], isError: false } },
  ];
  writeFileSync(path, [{ type: "session", id: "image", timestamp: at[0], cwd: "" }, ...entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  const ctx = contextOf(entries);
  assert.equal(partitionTranscriptPlan(ctx.messages, buildTranscriptRenderPlan(ctx.messages)).main.some((item) => item.kind === "answer" && item.blocks.some((block) => (block as { toolImage?: unknown }).toolImage)), true);
  const activity = await readSessionActivity(path);
  assert.equal(activity.conversation, at[2]);
  const state = markSessionOpened(parseResultReviewState(null, Date.parse(at[0])), { id: "image", modified: at[1] }, Date.parse(at[1]));
  assert.equal(isResultToCheck(resultCandidate({ id: "image", modified: at[2], conversationModified: activity.conversation }), new Set(), state), true);
});

test("reading a long tool-only tail yields to the server event loop", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cuelo-async-activity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "long.jsonl");
  const timestamp = "2026-11-17T00:00:00.000Z";
  const tool = JSON.stringify({ type: "message", timestamp, message: { role: "toolResult", toolCallId: "t", content: [{ type: "text", text: "x".repeat(100_000) }] } }) + "\n";
  writeFileSync(path, JSON.stringify(userEntry("u1", null, "question", timestamp)) + "\n" + tool.repeat(200));
  let yielded = false;
  const turn = new Promise<void>((resolve) => setImmediate(() => { yielded = true; resolve(); }));
  const activity = await readSessionActivity(path);
  assert.equal(yielded, true);
  assert.equal(activity.conversation, timestamp);
  await turn;
});

test("hidden-only session activity uses its creation time rather than diagnostic writes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cuelo-hidden-activity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "hidden.jsonl");
  const created = "2026-11-17T00:00:00.000Z";
  writeFileSync(path, [
    { type: "session", id: "hidden", timestamp: created, cwd: "" },
    { type: "custom_message", customType: "eval-state-context", content: "internal", display: false, timestamp: "2026-11-17T01:00:00.000Z" },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  assert.equal((await readSessionActivity(path)).conversation, created);
});
