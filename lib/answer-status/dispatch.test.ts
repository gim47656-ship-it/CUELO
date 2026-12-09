import assert from "node:assert/strict";
import test from "node:test";
import { buildDispatchLedger, findExactLiveSnapshot, listMakerAttempts, placeCompactedDispatch, placeDispatchCards, presentMaker, readDispatchMembers, readWorkClass, reduceDispatchRecord, withCompactedWork } from "./dispatch";
import { makerGraphTimings, buildFlowGraph } from "./flow-graph";
import { buildSessionContext } from "../session-reader";
import { buildTranscriptRenderPlan, partitionTranscriptPlan, type ConversationRenderItem } from "../transcript-plan";
import type { AgentMessage, AssistantContentBlock, AssistantMessage, CompactionEntry, CustomMessage, SessionEntry, SessionMessageEntry, SubagentProgress, SubagentSnapshot, SubagentStatus, TextContent, ToolCallContent, ToolResultMessage, UserMessage } from "../types";

const must = <T,>(value: T | null | undefined, what = "value"): T => {
  if (value === null || value === undefined) throw new Error(`${what} is missing`);
  return value;
};


// 기록 모양은 실제 Main 세션(01a0e57e…)의 task·wait·routing_verdict 결과와 async-result 통지를 따른다.
const SID = "01a0e57e-ea29-75ac-ad41-0197568b22ee";
const assignment = (title: string) => [
  "TASK_GUARD:",
  "WORK_CLASS: feature",
  "PRIMARY_DELIVERABLE: 산출물",
  "OWNED_PATHS: lib/",
  `TASK_TITLE: ${title}`,
].join("\n");

type MinimalItem = Pick<ConversationRenderItem, "kind" | "idx"> & { anchorIdx?: number; runIndex?: number; blocks?: unknown[]; precedingBlocks?: unknown[] };
type TaskCall = ToolCallContent & { input: { tasks: Record<string, unknown>[] } };
type SpawnResult = ToolResultMessage & { details: { progress: { index: number; id: string; agent: string; status: string; task: string }[] } };
const user = (text: string): UserMessage => ({ role: "user", content: text });
const assistant = (...content: AssistantContentBlock[]): AssistantMessage => ({ role: "assistant", content, model: "m", provider: "p" });
const text = (value: string): TextContent => ({ type: "text", text: value });
const toolResultsOf = (messages: readonly AgentMessage[]) => new Map(messages.filter((m): m is ToolResultMessage => m.role === "toolResult").map((m) => [m.toolCallId, m]));
const findCall = (messages: readonly AgentMessage[], callId: string): ToolCallContent => {
  const found = messages.flatMap((m) => (m.role === "assistant" ? m.content : [])).find((b): b is ToolCallContent => b.type === "toolCall" && b.toolCallId === callId);
  if (!found) throw new Error(`no tool call ${callId}`);
  return found;
};
const reducedAssistant = (message: AgentMessage): AssistantMessage => {
  const reduced = reduceDispatchRecord(message);
  if (reduced?.role !== "assistant") throw new Error("expected a reduced assistant record");
  return reduced;
};
const taskCall = (toolCallId: string, names: string[]): TaskCall => ({
  type: "toolCall",
  toolCallId,
  toolName: "task",
  input: { tasks: names.map((name) => ({ name, agent: "maker", task: assignment(`${name} 작업`) })) },
});
const spawnResult = (toolCallId: string, names: string[]): SpawnResult => ({
  role: "toolResult",
  toolCallId,
  toolName: "task",
  content: [{ type: "text", text: "Spawned" }],
  details: { progress: names.map((id: string, index: number) => ({ index, id, agent: "maker", status: "pending", task: `Complete assignment thoroughly:\n\n${assignment(`${id} 작업`)}` })) },
});
const verdictResult = (toolCallId: string, index: number, verdict: string, attempt: number, reason: string): ToolResultMessage => ({
  role: "toolResult",
  toolCallId: `v-${toolCallId}-${attempt}-${verdict}`,
  toolName: "routing_verdict",
  content: [{ type: "text", text: "{}" }],
  details: { ok: true, record: { type: "verdict", assignmentId: `${SID}#${toolCallId}#${index}`, attempt, verdict, reason } },
});
interface WaitJob { id: string; type: string; status: string; agentUrlId?: string; durationMs?: number }
const waitResult = (jobs: WaitJob[]): ToolResultMessage => ({ role: "toolResult", toolCallId: `w-${Math.random()}`, toolName: "wait", content: [], details: { op: "wait", jobs } });

function session() {
  const messages: AgentMessage[] = [
    user("메모리 동기화 고쳐"),
    assistant(text("메이커에게 맡깁니다."), taskCall("toolu_A", ["MemorySync"])),
    spawnResult("toolu_A", ["MemorySync"]),
    waitResult([{ id: "MemorySync", type: "task", status: "running" }]),
    waitResult([{ id: "MemorySync", type: "task", status: "completed" }]),
    verdictResult("toolu_A", 0, "rework", 1, "경계 보완"),
    verdictResult("toolu_A", 0, "accepted", 2, "회귀 확인"),
    assistant(text("수용했습니다.")),
    user("배포 경로도"),
    assistant(taskCall("toolu_REJECTED", ["DeployFix"])),
    { role: "toolResult", toolCallId: "toolu_REJECTED", toolName: "task", isError: true, content: [{ type: "text", text: "[SideQuestGuard] 거절" }] },
    assistant(taskCall("toolu_B", ["DeployFix", "DocsFix"])),
    spawnResult("toolu_B", ["DeployFix", "DocsFix"]),
    { role: "custom", customType: "async-result", display: true, content: '<system-notice>\n<task-result id="DocsFix" agent="maker" status="failed" duration="1m">' },
    assistant(text("둘 다 발주했습니다.")),
  ];
  const toolResults = toolResultsOf(messages);
  return { messages, toolResults };
}

function makers(callId: string, subagents: SubagentSnapshot[] = []) {
  const { messages, toolResults } = session();
  const ledger = buildDispatchLedger(messages, toolResults);
  const call = findCall(messages, callId);
  return (must(readDispatchMembers(call, toolResults.get(callId)))).map((member) => presentMaker(member, subagents, ledger));
}

test("the latest routing_verdict for the assignment is Main's verdict, separate from the run state", () => {
  const [maker] = makers("toolu_A");
  assert.ok(maker);
  assert.equal(maker.title, "MemorySync 작업");
  assert.equal(maker.run, "completed");
  assert.equal(maker.runSource, "record");
  assert.deepEqual([must(must(maker).verdict).verdict, must(must(maker).verdict).attempt, must(must(maker).verdict).reason], ["accepted", 2, "회귀 확인"]);
});

test("a finished Maker with no recorded verdict stays unreviewed, never accepted", () => {
  const [deploy, docs] = makers("toolu_B");
  assert.equal(deploy.verdict, null);
  assert.equal(deploy.run, "unobserved");
  assert.equal(docs.run, "failed");
  assert.equal(docs.verdict, null);
});

test("a rejected task call spawned nobody and has no Maker rows", () => {
  const { toolResults } = session();
  assert.equal(readDispatchMembers(taskCall("toolu_REJECTED", ["DeployFix"]), toolResults.get("toolu_REJECTED")), null);
});

test("a live snapshot of this dispatch wins and exposes its current step and model", () => {
  const [deploy] = makers("toolu_B", [{
    id: "DeployFix",
    index: 0,
    agent: "maker",
    agentSource: "user",
    status: "running",
    parentToolCallId: "toolu_B",
    lastUpdate: 1,
    assignment: assignment("배포 경로 수정"),
    // Partial progress: only the fields the Maker stage line reads.
    progress: partialProgress({ lastIntent: "Reading deploy script", currentTool: "read", resolvedModel: "anthropic/claude-opus-5-5" }),
  }, {
    // 같은 이름의 다른 발주 스냅샷은 이 행에 섞이지 않는다.
    id: "DocsFix", index: 1, agent: "maker", agentSource: "user", status: "completed", parentToolCallId: "toolu_OTHER", lastUpdate: 1,
  }]);
  assert.equal(deploy.title, "배포 경로 수정");
  assert.equal(deploy.run, "running");
  assert.equal(deploy.runSource, "live");
  assert.equal(deploy.stage, "Reading deploy script · read");
  assert.equal(must(deploy.model).modelShort, "claude-opus-5-5");
  const docs = makers("toolu_B", [{ id: "DocsFix", index: 1, agent: "maker", agentSource: "user", status: "completed", parentToolCallId: "toolu_OTHER", lastUpdate: 1 }])[1];
  assert.equal(docs.run, "failed");
});

test("a dispatch without its spawn result yet is shown as dispatching", () => {
  const ledger = buildDispatchLedger([], new Map());
  const [member] = must(readDispatchMembers(taskCall("toolu_PENDING", ["Later"]), undefined));
  assert.ok(member);
  assert.equal(presentMaker(member, [], ledger).run, "dispatching");
});

test("step one owns card metadata while a mixed batch keeps the entire brief", () => {
  const first = assignment("첫 단계 업무");
  const later = assignment("잘못된 후기 제목").replace("feature", "diagnostic");
  const call = taskCall("toolu_STEPS", ["Stepped", "Legacy", "NoTitle"]);
  call.input.tasks[0] = { name: "Stepped", steps: [first, later] };
  call.input.tasks[2] = { name: "NoTitle", steps: ["Inspect.", later] };
  const result = spawnResult(call.toolCallId, ["Stepped", "Legacy", "NoTitle"]);
  const live = [liveRun("Stepped", call.toolCallId), liveRun("NoTitle", call.toolCallId)].map((row) => ({ ...row, assignment: `${first}\n\n${later}` }));
  const ledger = buildDispatchLedger([], new Map());
  const [member, legacy, noTitle] = must(readDispatchMembers(call, result));
  assert.ok(member && legacy && noTitle);
  assert.equal(member.task, `${first}\n\n${later}`);
  assert.equal(member.workClass, "feature");
  assert.equal(presentMaker(member, live, ledger).title, "첫 단계 업무");
  assert.equal(presentMaker(legacy, live, ledger).title, "Legacy 작업");
  assert.equal(noTitle.workClass, null);
  assert.equal(presentMaker(noTitle, live, ledger).explicitTitle, false);
  const [compacted] = reducedAssistant(assistant(call)).content;
  assert.ok(compacted?.type === "toolCall");
  const [restored, , restoredNoTitle] = must(readDispatchMembers(compacted, result));
  assert.ok(restored && restoredNoTitle);
  assert.equal(presentMaker(restored, live, ledger).title, "첫 단계 업무");
  assert.equal(presentMaker(restoredNoTitle, live, ledger).explicitTitle, false);
});

test("a partial spawn receipt does not borrow another Maker's index", () => {
  const call = taskCall("toolu_PARTIAL", ["Alpha", "Beta"]);
  call.input.tasks[0] = { name: "Alpha", steps: [assignment("알파 작업"), "Verify."] };
  const result = spawnResult(call.toolCallId, ["Alpha", "Beta"]);
  result.details.progress.shift();
  const [beta] = result.details.progress;
  assert.ok(beta);
  beta.id = "Beta-2";
  const members = readDispatchMembers(call, result);
  assert.deepEqual(must(members).map((member) => [member.index, member.agentId]), [[0, "Alpha"], [1, "Beta-2"]]);
});

test("flat stepped drafts show metadata without creating legacy-flat draft cards", () => {
  const call = { ...taskCall("toolu_FLAT", []), input: { name: "Single", steps: [assignment("단일 작업")] } };
  assert.equal(must(must(readDispatchMembers(call, undefined))[0]).stepTitle, "단일 작업");
  assert.deepEqual(readDispatchMembers({ ...call, input: { name: "Single", task: assignment("단일 작업") } }, undefined), []);
  // `input: undefined` is a deliberately malformed (argument-less) call record.
  const malformed = { ...call, input: undefined } as unknown as ToolCallContent;
  const reducedMalformed = reducedAssistant(assistant(malformed)).content[0];
  assert.ok(reducedMalformed?.type === "toolCall");
  assert.deepEqual(reducedMalformed.input.tasks, []);
});

test("the ledger keeps each Maker's spawn time and its first finished duration, never a running elapsed time", () => {
  const messages: AgentMessage[] = [
    user("셋 다 맡겨"),
    assistant(taskCall("toolu_T", ["Alpha", "Beta", "Gamma"])),
    { ...spawnResult("toolu_T", ["Alpha", "Beta", "Gamma"]), timestamp: 1_000 },
    waitResult([{ id: "Alpha", type: "task", status: "running", durationMs: 500 }]),
    waitResult([{ id: "Alpha", type: "task", status: "completed", durationMs: 4_000 }]),
    {
      role: "custom",
      customType: "async-result",
      display: true,
      content: '<system-notice>\n<task-result id="Beta" agent="maker" status="failed" duration="2.5s">',
      details: { jobs: [{ jobId: "Beta", type: "task", label: "Beta", durationMs: 2_500, status: "failed" }] },
    },
    // 첫 끝 기록에 소요가 없으면 뒤 끝 기록으로 채우지 않는다(미관측으로 남긴다).
    waitResult([{ id: "Gamma", type: "task", status: "completed" }]),
    waitResult([{ id: "Gamma", type: "task", status: "completed", durationMs: 7_000 }]),
    // 같은 id로 다시 보고된 끝 기록(재개한 실행 등)은 spawn에서 시작한 첫 실행의 소요를 바꾸지 않는다.
    waitResult([{ id: "Alpha", type: "task", status: "completed", durationMs: 9_999 }]),
  ];
  const toolResults = toolResultsOf(messages);
  const ledger = buildDispatchLedger(messages, toolResults);
  assert.deepEqual([...ledger.spawnedAt], [["toolu_T#0", 1_000], ["toolu_T#1", 1_000], ["toolu_T#2", 1_000]]);
  assert.deepEqual([...ledger.durations], [["toolu_T#0", 4_000], ["toolu_T#1", 2_500]]);
});

test("revived Maker clocks run from the first spawn and sum distinct completed jobs", () => {
  const call = taskCall("revive", ["Alpha"]);
  const spawn: SpawnResult = { ...spawnResult("revive", ["Alpha"]), timestamp: 1000 };
  const first = waitResult([{ id:"Alpha", type:"task", status:"completed", durationMs:41000 }]);
  const running = waitResult([{ id:"Alpha-2", agentUrlId:"Alpha", type:"task", status:"running", durationMs:3000 }]);
  const result: CustomMessage = { role:"custom", customType:"async-result", display: true, content:'<task-result id="Alpha" status="completed">', details:{ jobs:[{ jobId:"Alpha-2", agentId:"Alpha", type:"task", status:"completed", durationMs:65000 }] } };
  const results = new Map([["revive", spawn]]), member = readDispatchMembers(call, spawn)?.[0];
  assert.ok(member);
  const history: AgentMessage[] = [assistant(call), spawn, first, running];
  const ledger = buildDispatchLedger(history, results);
  const live = presentMaker(member, [{ id:"Alpha", parentToolCallId:"revive", status:"running", agent:"maker", agentSource:"user", index:0, lastUpdate:61000 }], ledger);
  const timing = [{ startedAt:ledger.spawnedAt.get(member.key) as number | null, durationMs:ledger.durations.get(member.key) as number | null }];
  const [row] = buildFlowGraph([live], makerGraphTimings([live], timing, 465000), { startedAt:1000, endedAt:465000 }, []).makers;
  assert.ok(row);
  assert.equal(row.durationMs, 464000);
  assert.equal(must(row.bar).width, 1);
  const waitDone = waitResult([{ id:"Alpha-2", agentUrlId:"Alpha", type:"task", status:"completed", durationMs:65000 }]);
  const completed = buildDispatchLedger([...history, waitDone, result, result].map(reduceDispatchRecord).filter((message): message is AgentMessage => message !== null), results);
  assert.equal(completed.durations.get(member.key), 106000);
});

function ledgerAndMembers(callId: string) {
  const { messages, toolResults } = session();
  const ledger = buildDispatchLedger(messages, toolResults);
  const call = findCall(messages, callId);
  return { ledger, members: must(readDispatchMembers(call, toolResults.get(callId))) };
}

test("a rework chain lists every recorded attempt of the assignment in attempt order", () => {
  const { ledger, members: [memory] } = ledgerAndMembers("toolu_A");
  assert.ok(memory);
  assert.deepEqual(listMakerAttempts(memory, ledger), [
    { attempt: 1, verdict: "rework", reason: "경계 보완" },
    { attempt: 2, verdict: "accepted", reason: "회귀 확인" },
  ]);
});

test("a single judged attempt is one row, and an unjudged Maker has no invented attempt", () => {
  const { messages, toolResults } = session();
  const accepted = verdictResult("toolu_B", 0, "accepted", 1, "배포 확인");
  messages.push(accepted);
  toolResults.set(accepted.toolCallId, accepted);
  const ledger = buildDispatchLedger(messages, toolResults);
  const call = findCall(messages, "toolu_B");
  const [deploy, docs] = must(readDispatchMembers(call, toolResults.get("toolu_B")));
  assert.ok(deploy && docs);
  assert.deepEqual(listMakerAttempts(deploy, ledger), [{ attempt: 1, verdict: "accepted", reason: "배포 확인" }]);
  assert.deepEqual(listMakerAttempts(docs, ledger), []);
});

test("a re-recorded verdict for the same attempt replaces it instead of adding a row", () => {
  const { messages, toolResults } = session();
  const held = verdictResult("toolu_A", 0, "held", 2, "재확인 보류");
  messages.push(held);
  toolResults.set(held.toolCallId, held);
  const ledger = buildDispatchLedger(messages, toolResults);
  const [memory] = ledgerAndMembers("toolu_A").members;
  assert.ok(memory);
  assert.deepEqual(listMakerAttempts(memory, ledger).map((entry) => [entry.attempt, entry.verdict]), [[1, "rework"], [2, "held"]]);
});

test("the detail link follows only the snapshot this task call spawned, never the same name elsewhere", () => {
  const { members: [deploy] } = ledgerAndMembers("toolu_B");
  assert.ok(deploy);
  const own: SubagentSnapshot = { id: "DeployFix", index: 0, agent: "maker", agentSource: "user", status: "completed", parentToolCallId: "toolu_B", lastUpdate: 1 };
  const other: SubagentSnapshot = { ...own, parentToolCallId: "toolu_LATER" };
  const unlinked: SubagentSnapshot = { ...own, parentToolCallId: undefined };
  assert.equal(findExactLiveSnapshot(deploy, [other, own]), own);
  assert.equal(findExactLiveSnapshot(deploy, [other]), undefined);
  assert.equal(findExactLiveSnapshot(deploy, [unlinked]), undefined);
});

test("cards sit in the answer nearest to the task call within the same turn", () => {
  const { messages } = session();
  // Minimal render items: placement only reads kind, idx and anchorIdx.
  const main: MinimalItem[] = [
    { kind: "message", idx: 0 },
    { kind: "answer", anchorIdx: 0, idx: 1, runIndex: 0, blocks: [], precedingBlocks: [] },
    { kind: "answer", anchorIdx: 0, idx: 7, runIndex: 0, blocks: [], precedingBlocks: [] },
    { kind: "message", idx: 8 },
    { kind: "answer", anchorIdx: 8, idx: 14, runIndex: 0, blocks: [], precedingBlocks: [] },
  ];
  const slots = placeDispatchCards(main as unknown as ConversationRenderItem[], messages);
  // 텍스트와 같은 메시지의 호출 → 그 답변 뒤. 답변보다 먼저 나온 호출(거절 포함) → 그 턴 첫 답변 앞.
  assert.equal(must(slots.get(1)).placement, "after");
  assert.deepEqual(must(slots.get(1)).calls.map((call) => call.toolCallId), ["toolu_A"]);
  assert.equal(slots.has(2), false);
  assert.equal(must(slots.get(4)).placement, "before");
  assert.deepEqual(must(slots.get(4)).calls.map((call) => call.toolCallId), ["toolu_REJECTED", "toolu_B"]);
});
test("a live snapshot without its assignment text keeps the spawn's TASK_TITLE", () => {
  const docs = makers("toolu_B", [{ id: "DocsFix", index: 1, agent: "maker", agentSource: "user", status: "running", parentToolCallId: "toolu_B", lastUpdate: 1 }])[1];
  assert.equal(docs.run, "running");
  assert.equal(docs.title, "DocsFix 작업");
});

// Only the progress fields the Maker rows read are set; the cast covers the required ones they never read.
const partialProgress = (value: Partial<SubagentProgress>) => value as SubagentProgress;
const liveRun = (id: string, parentToolCallId: string, status: SubagentStatus = "running"): SubagentSnapshot => ({ id, index: 0, agent: "maker", agentSource: "user", status, parentToolCallId, lastUpdate: 1 });

// --- 압축 뒤: 저장 기록(JSONL entry) 모양 그대로 세션을 만들고 화면이 쓰는 계산을 그대로 돌린다. ---
let clock = 0;
const at = () => new Date(Date.UTC(2026, 9, 4, 0, 0, clock++)).toISOString();
const entry = (id: string, parentId: string | null, message: AgentMessage): SessionMessageEntry => ({ type: "message", id, parentId, timestamp: at(), message });
const said = (id: string, parentId: string | null, value: string) => entry(id, parentId, { role: "user", content: value });
const answered = (id: string, parentId: string | null, value: string) => entry(id, parentId, assistant(text(value)));
// The stored JSONL spells a tool call as {id, name, arguments}, which is not the ToolCallContent shape the reader normalises it to.
const dispatched = (id: string, parentId: string | null, callId: string, names: string[]) => entry(id, parentId, assistant({
  type: "toolCall",
  id: callId,
  name: "task",
  arguments: { tasks: names.map((name) => ({ name, agent: "maker", task: assignment(`${name} 작업`) })) },
} as unknown as ToolCallContent));
const spawned = (id: string, parentId: string | null, callId: string, names: string[]) => entry(id, parentId, spawnResult(callId, names));
const waited = (id: string, parentId: string | null, jobs: WaitJob[]) => entry(id, parentId, waitResult(jobs));
const judged = (id: string, parentId: string | null, callId: string, verdict: string) => entry(id, parentId, verdictResult(callId, 0, verdict, 1, "검수 완료"));
const compaction = (id: string, parentId: string | null, firstKeptEntryId: string): CompactionEntry => ({ type: "compaction", id, parentId, timestamp: at(), summary: "이전 작업 요약", firstKeptEntryId, tokensBefore: 1000 });

function screen(entries: SessionEntry[], { busy = false, leafId, subagents = [] }: { busy?: boolean; leafId?: string; subagents?: SubagentSnapshot[] } = {}) {
  const context = buildSessionContext(entries, leafId);
  const { main } = partitionTranscriptPlan(context.messages, buildTranscriptRenderPlan(context.messages, { sessionBusy: busy }));
  const compacted = context.compactedWork?.messages ?? [];
  const work = withCompactedWork(compacted, context.messages);
  const toolResults = toolResultsOf(work);
  const slots = placeDispatchCards(main, context.messages, compacted);
  const atCompaction = placeCompactedDispatch(main, context.messages, compacted);
  const ledger = buildDispatchLedger(work, toolResults);
  const cardCalls = [...[...slots.values()].flatMap((slot) => slot.calls), ...(atCompaction?.calls ?? [])].map((call) => call.toolCallId);
  const makersOf = (callId: string) => {
    const call = [...[...slots.values()].flatMap((slot) => slot.calls), ...(atCompaction?.calls ?? [])].find((c) => c.toolCallId === callId);
    if (!call) throw new Error(`no card call ${callId}`);
    return (must(readDispatchMembers(call, toolResults.get(callId)))).map((member) => presentMaker(member, subagents, ledger));
  };
  return {
    context,
    main,
    slots,
    atCompaction,
    cardCalls,
    makersOf,
  };
}

// 턴 중간 자동 압축: 발주·spawn은 가려지고 wait부터 남은 채 Main이 이어서 검수한다.
function midTurnCompaction(): SessionEntry[] {
  return [
    said("u1", null, "메모리 동기화 고쳐"),
    dispatched("a1", "u1", "toolu_A", ["MemorySync"]),
    spawned("r1", "a1", "toolu_A", ["MemorySync"]),
    waited("w1", "r1", [{ id: "MemorySync", type: "task", status: "running" }]),
    waited("w2", "w1", [{ id: "MemorySync", type: "task", status: "completed" }]),
    compaction("cmp", "w2", "w2"),
    answered("a2", "cmp", "결과를 검수하고 있습니다."),
  ];
}

test("after a mid-turn compaction the hidden dispatch keeps its card and run state without the old body", () => {
  const view = screen(midTurnCompaction());
  // 화면 transcript에는 발주 원문도 spawn도 없다 — 가려진 기록만 원장에 이어진다.
  assert.deepEqual(view.context.entryIds, ["w2", "cmp", "a2"]);
  assert.equal(JSON.stringify(view.context.compactedWork).includes("PRIMARY_DELIVERABLE"), false);
  const answerAt = view.main.findIndex((item) => item.kind === "answer");
  assert.deepEqual(must(view.slots.get(answerAt)).calls.map((call) => call.toolCallId), ["toolu_A"]);
  assert.equal(view.atCompaction, null);
  const [maker] = view.makersOf("toolu_A");
  assert.deepEqual([maker.title, maker.run, maker.runSource, maker.verdict], ["MemorySync 작업", "completed", "record", null]);
});

test("a verdict recorded after the compaction updates the hidden dispatch", () => {
  const entries = [...midTurnCompaction(), judged("v1", "a2", "toolu_A", "accepted")];
  const view = screen(entries);
  assert.equal(must(must(view.makersOf("toolu_A")[0]).verdict).verdict, "accepted");
});

test("a hidden dispatch with no recorded run is never shown as running, and a live snapshot still wins", () => {
  const entries = [
    said("u1", null, "배포 고쳐"),
    dispatched("a1", "u1", "toolu_D", ["DeployFix"]),
    spawned("r1", "a1", "toolu_D", ["DeployFix"]),
    answered("a2", "r1", "맡겼습니다."),
    compaction("cmp", "a2", "a2"),
    answered("a3", "cmp", "계속 기다립니다."),
  ];
  const quiet = screen(entries, { busy: true });
  assert.equal(quiet.makersOf("toolu_D")[0].run, "unobserved");
  const live = screen(entries, { busy: true, subagents: [liveRun("DeployFix", "toolu_D")] });
  assert.equal(live.makersOf("toolu_D")[0].run, "running");
});

test("a wholly hidden turn whose kept history starts with a user turn and has no answer yet shows its card at the compaction point", () => {
  const entries = [
    said("u1", null, "메모리 동기화 고쳐"),
    dispatched("a1", "u1", "toolu_A", ["MemorySync"]),
    spawned("r1", "a1", "toolu_A", ["MemorySync"]),
    judged("v1", "r1", "toolu_A", "accepted"),
    answered("a2", "v1", "수용했습니다."),
    said("u2", "a2", "다음 작업"),
    compaction("cmp", "u2", "u2"),
  ];
  const view = screen(entries, { busy: true });
  assert.deepEqual(view.context.entryIds, ["u2", "cmp"]);
  assert.equal(view.slots.size, 0);
  assert.deepEqual(must(view.atCompaction).calls.map((call) => call.toolCallId), ["toolu_A"]);
  // compaction 메시지 뒤 대화 항목이 없으므로 대화 끝에 그린다.
  assert.equal(must(view.atCompaction).position, view.main.length);
  assert.equal(must(must(view.makersOf("toolu_A")[0]).verdict).verdict, "accepted");

  // 압축 뒤 답변이 생기면 카드는 그 답변이 아니라 여전히 compaction 지점(그 답변 앞)에 한 번만 있다.
  const later = screen([...entries, answered("a3", "cmp", "다음 작업을 시작합니다.")]);
  const answerAt = later.main.findIndex((item) => item.kind === "answer");
  assert.equal(must(later.atCompaction).position, answerAt);
  assert.deepEqual(later.cardCalls, ["toolu_A"]);
});

test("a dispatch made after the compaction keeps its card once the turn settles", () => {
  const entries = [
    ...midTurnCompaction(),
    dispatched("a3", "a2", "toolu_B", ["DocsFix"]),
    spawned("r3", "a3", "toolu_B", ["DocsFix"]),
    answered("a4", "r3", "문서도 맡겼습니다."),
  ];
  // 실행 중 꼬리는 마지막 user를, 끝난 턴의 답변은 compaction 요약을 anchor로 든다. 둘 다 카드가 있어야 한다.
  for (const busy of [true, false]) {
    const view = screen(entries, { busy });
    assert.deepEqual(view.cardCalls.sort(), ["toolu_A", "toolu_B"], `busy=${busy}`);
  }
});

test("the selected branch reads only its own hidden work", () => {
  const entries = [
    said("u1", null, "시작"),
    dispatched("a1", "u1", "toolu_MAIN", ["MainBranch"]),
    spawned("r1", "a1", "toolu_MAIN", ["MainBranch"]),
    answered("a2", "r1", "본가지"),
    compaction("cmp", "a2", "a2"),
    answered("a3", "cmp", "본가지 계속"),
    dispatched("b1", "u1", "toolu_ALT", ["AltBranch"]),
    spawned("br1", "b1", "toolu_ALT", ["AltBranch"]),
    answered("b2", "br1", "다른 가지"),
    compaction("bcmp", "b2", "b2"),
    answered("b3", "bcmp", "다른 가지 계속"),
  ];
  assert.deepEqual(screen(entries, { leafId: "a3" }).cardCalls, ["toolu_MAIN"]);
  assert.deepEqual(screen(entries, { leafId: "b3" }).cardCalls, ["toolu_ALT"]);
  // 압축 전 지점을 고르면 가려진 것이 없어 기존 그대로 보이는 기록만 쓴다.
  const before = screen(entries, { leafId: "a2" });
  assert.equal(before.context.compactedWork, null);
  assert.deepEqual(before.cardCalls, ["toolu_MAIN"]);
});

test("a Maker's work class comes only from its TASK_GUARD block and survives compaction", () => {
  assert.equal(readWorkClass(assignment("작업")), "feature");
  assert.equal(readWorkClass("Complete assignment thoroughly:\n\nTASK_GUARD:\nWORK_CLASS: diagnostic\nOWNED_PATHS: a/"), "diagnostic");
  // 블록 밖, 다른 필드 값 안, 허용되지 않은 값, 빈 줄로 끊긴 블록은 종류가 아니다.
  assert.equal(readWorkClass("WORK_CLASS: feature\nTASK_TITLE: 고치기"), null);
  assert.equal(readWorkClass("TASK_GUARD:\nPRIMARY_DELIVERABLE: WORK_CLASS: feature\nOWNED_PATHS: a/"), null);
  assert.equal(readWorkClass("TASK_GUARD:\nWORK_CLASS: refactor"), null);
  assert.equal(readWorkClass("TASK_GUARD:\nOWNED_PATHS: a/\n\nWORK_CLASS: feature"), null);

  const call: ToolCallContent = {
    type: "toolCall",
    toolCallId: "toolu_K",
    toolName: "task",
    input: { tasks: [
      { name: "Kind", agent: "maker", task: assignment("종류 있음") },
      { name: "NoKind", agent: "maker", task: "TASK_TITLE: 종류 없음\n본문" },
    ] },
  };
  const spawn: ToolResultMessage = {
    role: "toolResult", toolCallId: "toolu_K", toolName: "task", content: [],
    details: { progress: [{ index: 0, id: "Kind", agent: "maker", task: "TASK_TITLE: 종류 있음" }, { index: 1, id: "NoKind", agent: "maker", task: "TASK_TITLE: 종류 없음" }] },
  };
  assert.deepEqual(must(readDispatchMembers(call, spawn)).map((member) => [member.agentId, member.workClass]), [["Kind", "feature"], ["NoKind", null]]);
  // 압축이 원문을 줄여도 종류와 제목은 남고, 원문에 없던 종류는 생기지 않는다.
  const reducedCall = reducedAssistant(assistant(call)).content[0];
  assert.ok(reducedCall?.type === "toolCall");
  const reducedSpawn = reduceDispatchRecord(spawn);
  assert.ok(reducedSpawn?.role === "toolResult");
  const reduced = must(readDispatchMembers(reducedCall, reducedSpawn));
  assert.deepEqual(reduced.map((member) => [member.agentId, member.workClass]), [["Kind", "feature"], ["NoKind", null]]);
  assert.deepEqual(reduced.map((member) => presentMaker(member, [], buildDispatchLedger([], new Map())).title), ["종류 있음", "종류 없음"]);
  const reducedNoKind = (reducedCall.input as { tasks: { task: string }[] }).tasks[1];
  assert.ok(reducedNoKind);
  assert.doesNotMatch(reducedNoKind.task, /WORK_CLASS/);
});

// 다시 깨운 Maker: 마지막 판정보다 뒤에 시작한 실행이 시각과 함께 관측되면 그 판정은 지난 실행의 판정이다.
// 실행 시작은 Main wait 결과의 running 작업(결과 시각 − 경과)과 실행 중 스냅샷(마지막 보고 시각 − 경과)에서만 읽는다.
type RevivedWait = { at: number; status: string; durationMs?: number } | null;
function revivedSession({ verdictAt = 5_000, wait = { at: 20_000, status: "running", durationMs: 5_000 } }: { verdictAt?: number | null; wait?: RevivedWait } = {}) {
  const messages: AgentMessage[] = [
    user("메모리 동기화 고쳐"),
    assistant(taskCall("toolu_A", ["MemorySync"])),
    { ...spawnResult("toolu_A", ["MemorySync"]), timestamp: 1_000 },
    { ...verdictResult("toolu_A", 0, "accepted", 1, "회귀 확인"), ...(verdictAt === null ? {} : { timestamp: verdictAt }) },
    ...(wait ? [{ ...waitResult([{ id: "MemorySync", type: "task", status: wait.status, durationMs: wait.durationMs }]), timestamp: wait.at }] : []),
  ];
  return { messages, toolResults: toolResultsOf(messages) };
}

function presentRevived(options?: Parameters<typeof revivedSession>[0], subagents: SubagentSnapshot[] = []) {
  const { messages, toolResults } = revivedSession(options);
  const [member] = must(readDispatchMembers(taskCall("toolu_A", ["MemorySync"]), toolResults.get("toolu_A")));
  assert.ok(member);
  return presentMaker(member, subagents, buildDispatchLedger(messages, toolResults));
}

// Partial progress (duration and wake message only): the fields the revived-run reading uses.
const revivedSnapshot = (status: SubagentStatus, progressTask: string): SubagentSnapshot => ({
  id: "MemorySync",
  index: 0,
  agent: "maker",
  agentSource: "user",
  status,
  parentToolCallId: "toolu_A",
  task: assignment("MemorySync 작업"),
  lastUpdate: 30_000,
  progress: partialProgress({ durationMs: 4_000, task: progressTask }),
});

test("a verdict recorded before a later run of the same Maker is the previous verdict, not the current one", () => {
  const maker = presentRevived();
  assert.equal(maker.verdict, null);
  assert.deepEqual([must(maker.priorVerdict).verdict, must(maker.priorVerdict).attempt, must(maker.priorVerdict).reason], ["accepted", 1, "회귀 확인"]);
  assert.equal(maker.title, "MemorySync 작업");
  assert.equal(maker.runTitle, null);

  // 실행 중 스냅샷의 경과도 그 실행의 시작을 알려 준다. 깨운 메시지에 제 줄 TASK_TITLE이 있으면 그것이 지금 실행의 제목이다.
  const titled = presentRevived({ wait: null }, [revivedSnapshot("running", "후속 요청\nTASK_TITLE: 두 번째 작업\n본문")]);
  assert.deepEqual([titled.verdict, must(titled.priorVerdict).verdict, titled.runTitle, titled.title], [null, "accepted", "두 번째 작업", "MemorySync 작업"]);
  // 산문 안에 섞인 TASK_TITLE은 제목 줄이 아니다 — 지금 실행의 제목은 기록되지 않은 것이다.
  const prose = presentRevived({ wait: null }, [revivedSnapshot("running", "같은 영역의 후속 요청입니다. TASK_TITLE: 두 번째 작업. 기준 리비전은 그대로")]);
  assert.deepEqual([prose.verdict, must(prose.priorVerdict).verdict, prose.runTitle], [null, "accepted", null]);
});

test("a verdict stays current unless a timestamped run start after it is observed", () => {
  const current = (maker: ReturnType<typeof presentRevived>) => [maker.verdict?.verdict ?? null, maker.priorVerdict];
  // 실행이 판정보다 먼저 시작했다: 같은 실행에 내린 판정이다.
  assert.deepEqual(current(presentRevived({ wait: { at: 20_000, status: "running", durationMs: 19_000 } })), ["accepted", null]);
  // 경과 없는 running 기록, 끝난 작업의 소요, 시각 없는 판정은 판정 뒤 실행을 증명하지 못한다.
  assert.deepEqual(current(presentRevived({ wait: { at: 20_000, status: "running" } })), ["accepted", null]);
  assert.deepEqual(current(presentRevived({ wait: { at: 20_000, status: "completed", durationMs: 5_000 } })), ["accepted", null]);
  assert.deepEqual(current(presentRevived({ verdictAt: null })), ["accepted", null]);
  // 끝난 스냅샷의 경과는 마지막 진행 보고 시점 값이라 실행 시작이 아니다.
  assert.deepEqual(current(presentRevived({ wait: null }, [revivedSnapshot("completed", "후속 요청")])), ["accepted", null]);
});

test("the later-run evidence survives compaction", () => {
  const { messages } = revivedSession();
  const reduced = messages.map(reduceDispatchRecord).filter((message): message is AgentMessage => message !== null);
  const toolResults = toolResultsOf(reduced);
  const reducedDispatch = reduced[1];
  assert.ok(reducedDispatch?.role === "assistant");
  const reducedCall = reducedDispatch.content[0];
  assert.ok(reducedCall?.type === "toolCall");
  const [member] = must(readDispatchMembers(reducedCall, toolResults.get("toolu_A")));
  assert.ok(member);
  const maker = presentMaker(member, [], buildDispatchLedger(reduced, toolResults));
  assert.deepEqual([maker.verdict, maker.priorVerdict?.verdict], [null, "accepted"]);
});
