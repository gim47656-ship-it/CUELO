import assert from "node:assert/strict";
import test from "node:test";

import { selectCurrentTodo, readTrackerPhases, unmetTodoDependencies, summarizeTodo, type TodoPhase } from "./todo-state";

type SelectArgs = Parameters<typeof selectCurrentTodo>;
/** The transcript fields the todo readers use; the fixtures omit timestamps and other SDK message fields they never read. */
interface TodoMessage {
  role: "assistant" | "toolResult" | "user";
  content: { type: string; text?: string; toolCallId?: string; toolName?: string; input?: unknown }[];
  toolCallId?: string;
  toolName?: string;
  details?: { op: string; phases: TodoPhase[] };
  trackerTodos?: TodoPhase[][];
}
const current = (
  messages: readonly TodoMessage[],
  toolResults?: ReadonlyMap<string, TodoMessage>,
  ...rest: SelectArgs extends [unknown, unknown, ...infer Rest] ? Rest : never
) => selectCurrentTodo(messages as unknown as SelectArgs[0], toolResults as unknown as SelectArgs[1], ...rest);
const at = <T>(list: readonly T[], index: number): T => {
  const value = list[index];
  assert.ok(value !== undefined, `index ${index} must exist`);
  return value;
};

// A transcript whose newest todo record reports 12 of 38 done, paired call + result.
function transcriptWithTodoRecord(phases: TodoPhase[]) {
  const callId = "call_todo_1";
  const messages: TodoMessage[] = [
    {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: callId, toolName: "todo", input: { op: "view" } }],
    },
    { role: "toolResult", toolCallId: callId, toolName: "todo", content: [], details: { op: "view", phases } },
  ];
  return { messages, toolResults: new Map([[callId, at(messages, 1)]]) };
}

// The list the strip renders is (phase name, task content, task status) - not the presence of
// optional keys such as `blocker`, which a reader may carry as an explicit undefined.
const shown = (phases: readonly TodoPhase[] | null | undefined) =>
  (phases ?? []).map((phase) => ({
    name: phase.name,
    tasks: phase.tasks.map((task) => ({ content: task.content, status: task.status })),
  }));

const recorded: TodoPhase[] = [
  { name: "조사", tasks: [{ content: "확인", status: "completed" }, { content: "적용", status: "pending" }] },
];

test("the tracker's list wins over the transcript's older record", () => {
  const reported: TodoPhase[] = [
    { name: "조사", tasks: [{ content: "확인", status: "completed" }, { content: "적용", status: "completed" }] },
  ];
  const { messages, toolResults } = transcriptWithTodoRecord(recorded);

  assert.deepEqual(shown(current(messages, toolResults, reported)), shown(reported));
});

test("an emptied tracker clears the strip instead of replaying the last record", () => {
  const { messages, toolResults } = transcriptWithTodoRecord(recorded);

  assert.deepEqual(shown(current(messages, toolResults, [])), []);
});

test("without a tracker report the transcript's own record is still the list", () => {
  const { messages, toolResults } = transcriptWithTodoRecord(recorded);

  assert.deepEqual(shown(current(messages, toolResults)), shown(recorded));
  assert.deepEqual(shown(current(messages, toolResults, null)), shown(recorded));
});

test("the list the compaction hid answers only when neither the tracker nor a shown record does", () => {
  const hidden: TodoPhase[] = [{ name: "압축 전", tasks: [{ content: "가려진 할 일", status: "in_progress" }] }];
  const { messages, toolResults } = transcriptWithTodoRecord(recorded);

  assert.deepEqual(shown(current([], new Map(), null, hidden)), shown(hidden));
  assert.deepEqual(shown(current(messages, toolResults, null, hidden)), shown(recorded));
  // An emptied tracker is still the answer; the older hidden list must not come back.
  assert.deepEqual(shown(current([], new Map(), [], hidden)), []);
});

test("persisted tracker records update the current strip without a live runtime report", () => {
  const done: TodoPhase[] = [{ name: "조사", tasks: [{ content: "확인", status: "completed" }, { content: "적용", status: "completed" }] }];
  const { messages, toolResults } = transcriptWithTodoRecord(recorded);
  const answer: TodoMessage = { role: "assistant", content: [{ type: "text", text: "done" }], trackerTodos: [done] };
  assert.deepEqual(shown(current([answer], new Map(), null, recorded)), shown(done), "tracker survives a hidden native todo call");
  assert.deepEqual(shown(current([...messages, answer], toolResults)), shown(done), "tracker supersedes an older visible result");
  assert.deepEqual(current([{ ...answer, trackerTodos: [done, []] }], new Map(), null, recorded), [], "an explicit clear stays empty");
  // Deliberately malformed: a task whose content is a number must be ignored by the reader.
  const malformed: TodoMessage = { ...answer, trackerTodos: [[{ name: "bad", tasks: [{ content: 3, status: "completed" }] }]] as unknown as TodoPhase[][] };
  assert.deepEqual(shown(current([...messages, malformed], toolResults)), shown(recorded));
  assert.deepEqual(shown(current([answer], new Map(), recorded)), shown(recorded), "live tracker remains authoritative");
});

test("dependency waits survive transcript and tracker reload, release only on completion, and return on rework", () => {
  const phases: TodoPhase[] = [{ name: "Plan", tasks: [
    { content: "A", status: "blocked" },
    { content: "B", status: "pending", dependsOn: ["A"] },
    { content: "C", status: "pending" },
  ] }];
  const { messages, toolResults } = transcriptWithTodoRecord(phases);
  for (const snapshot of [current(messages, toolResults), readTrackerPhases(JSON.parse(JSON.stringify(phases)))]) {
    assert.ok(snapshot, "the snapshot must be readable");
    const tasks = at(snapshot, 0).tasks;
    assert.deepEqual(unmetTodoDependencies(at(tasks, 1), snapshot), ["A"]);
    assert.deepEqual(unmetTodoDependencies(at(tasks, 2), snapshot), []);
    assert.equal(summarizeTodo(snapshot).activeTask?.content, "C");
    at(tasks, 0).status = "completed";
    assert.deepEqual(unmetTodoDependencies(at(tasks, 1), snapshot), []);
    assert.equal(summarizeTodo(snapshot).activeTask?.content, "B");
    at(tasks, 0).status = "pending";
    assert.deepEqual(unmetTodoDependencies(at(tasks, 1), snapshot), ["A"]);
    at(tasks, 0).status = "abandoned";
    assert.deepEqual(unmetTodoDependencies(at(tasks, 1), snapshot), ["A"]);
    const dependent = at(tasks, 1);
    tasks.shift();
    assert.deepEqual(unmetTodoDependencies(dependent, snapshot), ["A"], "removal is not completion");
  }
});
