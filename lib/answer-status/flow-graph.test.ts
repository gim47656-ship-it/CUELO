import assert from "node:assert/strict";
import test from "node:test";
import { buildFlowGraph, replayBeats } from "./flow-graph";
import { buildDispatchLedger, readDispatchMembers, presentMaker, type MakerPresentation, type MakerRunState } from "./dispatch";
import type { StageStatus, StageView, WorkStage, WorkStep } from "./work-flow";
import type { AgentMessage, AssistantMessage, ToolCallContent, ToolResultMessage } from "../types";


const maker = (key: string, toolCallId: string, run: MakerRunState = "completed", runSource: MakerPresentation["runSource"] = "record"): MakerPresentation => ({
  member: { key, toolCallId, index: 0, agentId: key, agent: "maker", task: "", workClass: null, spawned: true },
  title: key, explicitTitle: false, stage: null, model: null, run, runSource, verdict: null, priorVerdict: null, runTitle: null,
});
const span = { startedAt: 0, endedAt: 100 };
const concurrency = (graph: ReturnType<typeof buildFlowGraph>) => graph.makers.map((entry) => [entry.maker.member.key, entry.concurrency]);

test("spawn timestamps and durations cannot prove concurrent execution when Makers queue", () => {
  const queued = buildFlowGraph([maker("A", "t1"), maker("B", "t1")], [{ startedAt: 0, durationMs: 40 }, { startedAt: 0, durationMs: 30 }], span, []);
  assert.deepEqual(concurrency(queued), [["A", "unknown"], ["B", "unknown"]]);
  assert.equal(queued.parallel, "batch");
});

test("a simultaneous running observation remains parallel evidence after both Makers finish", () => {
  const call: ToolCallContent = { type: "toolCall", toolCallId: "t1", toolName: "task", input: { tasks: [{ name: "A" }, { name: "B" }] } };
  const spawn: ToolResultMessage = { role: "toolResult", toolCallId: "t1", toolName: "task", timestamp: 0, content: [], details: { progress: [{ index: 0, id: "A" }, { index: 1, id: "B" }] } };
  const running: ToolResultMessage = { role: "toolResult", toolCallId: "w1", toolName: "wait", content: [], details: { jobs: ["A", "B"].map((id) => ({ id, type: "task", status: "running" })) } };
  const done: ToolResultMessage = { role: "toolResult", toolCallId: "w2", toolName: "wait", content: [], details: { jobs: ["A", "B"].map((id) => ({ id, type: "task", status: "completed", durationMs: 40 })) } };
  const results = new Map([spawn, running, done].map((result) => [result.toolCallId, result]));
  // Only role and content are read by the ledger; model and provider are not.
  const dispatch: Pick<AssistantMessage, "role" | "content"> = { role: "assistant", content: [call] };
  const ledger = buildDispatchLedger([dispatch as AgentMessage, spawn, running, done], results);
  const members = readDispatchMembers(call, spawn);
  assert.ok(members);
  const presentations = members.map((member) => presentMaker(member, [], ledger));
  const graph = buildFlowGraph(presentations, members.map((member) => ({ startedAt: ledger.spawnedAt.get(member.key) as number | null, durationMs: ledger.durations.get(member.key) as number | null })), span, []);
  assert.equal(graph.parallel, "observed");
  assert.deepEqual(graph.makers.map((entry) => entry.concurrency), ["overlapped", "overlapped"]);
  assert.deepEqual(graph.makers.map((entry) => entry.liveRunning), [false, false]);
});

test("only simultaneous live snapshots animate parallel branches", () => {

  // Two live snapshots running right now are running at the same time, whatever the record says.
  const live = buildFlowGraph([maker("A", "t1", "running", "live"), maker("B", "t2", "running", "live")], [{ startedAt: null, durationMs: null }, { startedAt: null, durationMs: null }], span, []);
  assert.deepEqual(concurrency(live), [["A", "overlapped"], ["B", "overlapped"]]);
  assert.deepEqual(live.makers.map((entry) => entry.liveRunning), [true, true]);
  // A record that says running is not a live observation.
  const recorded = buildFlowGraph([maker("A", "t1", "running", "record"), maker("B", "t2", "running", "record")], [{ startedAt: null, durationMs: null }, { startedAt: null, durationMs: null }], span, []);
  assert.deepEqual(recorded.makers.map((entry) => entry.liveRunning), [false, false]);
  assert.equal(recorded.parallel, "none");
});

test("changed documents and other changed files become separate output nodes", () => {
  const graph = buildFlowGraph([], [], span, [{ filePath: "/r/lib/a.ts" }, { filePath: "/r/HANDOFF.md" }, { filePath: "/r/doc/notes.txt" }, { filePath: "/r/data.json" }]);
  assert.deepEqual(graph.files.map((file) => file.filePath), ["/r/lib/a.ts", "/r/data.json"]);
  assert.deepEqual(graph.docs.map((file) => file.filePath), ["/r/HANDOFF.md", "/r/doc/notes.txt"]);
});

// The earlier-attempt step is a bare placeholder: replayBeats only checks that the list is non-empty.
const stageViews = (statuses: Partial<Record<WorkStage, StageStatus>>, earlier: Partial<Record<WorkStage, boolean>> = {}): StageView[] => Object.entries(statuses).map(([stage, status]) => ({
  stage: stage as WorkStage, status, steps: [], earlier: earlier[stage as WorkStage] ? [{} as unknown as WorkStep] : [],
}));

test("replay lights only stages the request actually reached, with the Maker branch after the first edit", () => {
  const stages = stageViews({ investigate: "passed", edit: "done", check: "passed", review: "skipped", commit: "done", ci: "notNeeded", deploy: "waiting" });
  assert.deepEqual(replayBeats(stages, [], true, true), ["investigate", "edit", "branch", "check", "commit", "outputs"]);
  assert.deepEqual(replayBeats(stages, [], false, false), ["investigate", "edit", "check", "commit"]);
});

test("replay walks the earlier attempt up to the failing stage, draws the return, then replays the current attempt from edit", () => {
  // Review findings sent the work back; check ran in both attempts, review passed on the second.
  const stages = stageViews(
    { investigate: "passed", edit: "done", check: "passed", review: "passed", commit: "done", ci: "passed", deploy: "waiting" },
    { edit: true, check: true, review: true },
  );
  assert.deepEqual(
    replayBeats(stages, [{ from: "review", attempt: 1 }], true, true),
    ["investigate", "edit", "branch", "check", "review", "return", "edit", "check", "review", "commit", "ci", "outputs"],
  );
});

test("a branch without a Main edit sits before the stage it merges into", () => {
  const stages = stageViews({ investigate: "passed", edit: "waiting", check: "passed", review: "waiting", commit: "waiting", ci: "waiting", deploy: "waiting" });
  assert.deepEqual(replayBeats(stages, [], true, false), ["investigate", "branch", "check"]);
});
