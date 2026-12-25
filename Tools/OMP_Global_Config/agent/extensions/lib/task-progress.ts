import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { getLatestTodoPhasesFromEntries } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { didNotSucceed } from "./tool-outcome";

export type TodoStatus = "pending" | "in_progress" | "completed" | "abandoned";

export interface TodoSnapshotItem {
  content: string;
  status: TodoStatus;
}

const TODO_STATUSES: Record<TodoStatus, true> = {
  pending: true,
  in_progress: true,
  completed: true,
  abandoned: true,
};

function isTodoStatus(value: unknown): value is TodoStatus {
  return typeof value === "string" && value in TODO_STATUSES;
}

/** todo tool_result.details.phases가 현재 세션의 단일 정본 스냅샷이다. */
export function readTodoSnapshot(details: unknown): TodoSnapshotItem[] | undefined {
  if (
    !details ||
    typeof details !== "object" ||
    Array.isArray(details) ||
    !("phases" in details) ||
    !Array.isArray(details.phases)
  ) return undefined;
  const candidates: { content: string; status: string }[] = [];
  for (const phase of details.phases) {
    if (!phase || typeof phase !== "object" || Array.isArray(phase) || !("tasks" in phase) || !Array.isArray(phase.tasks)) continue;
    for (const task of phase.tasks) {
      if (
        !task ||
        typeof task !== "object" ||
        Array.isArray(task) ||
        !("content" in task) ||
        !("status" in task) ||
        typeof task.content !== "string" ||
        typeof task.status !== "string"
      ) continue;
      candidates.push({ content: task.content, status: task.status });
    }
  }
  // The core owns persisted-status migration; use its exported reader, not a local compatibility shim.
  const phases = getLatestTodoPhasesFromEntries([{
    type: "custom", customType: "user_todo_edit", data: { phases: [{ name: "Tasks", tasks: candidates }] },
  } as SessionEntry]);
  const items: TodoSnapshotItem[] = [];
  for (const phase of phases) {
    for (const task of phase.tasks) {
      if (isTodoStatus(task.status)) items.push({ content: task.content, status: task.status });
    }
  }
  return items;
}

/** 현재 branch의 durable todo 기록 중 마지막으로 읽히는 스냅샷. 실패한 todo 호출은 세지 않는다. */
export function readPersistedTodos(entries: unknown): TodoSnapshotItem[] {
  if (!Array.isArray(entries)) return [];
  for (const entry of entries.toReversed()) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "custom" && entry.customType === "user_todo_edit") {
      const snapshot = readTodoSnapshot(entry.data);
      if (snapshot) return snapshot;
      continue;
    }
    const message = entry.type === "message" ? entry.message : undefined;
    if (message?.role !== "toolResult" || message.toolName !== "todo") continue;
    if (didNotSucceed({ isError: message.isError === true, details: message.details })) continue;
    const snapshot = readTodoSnapshot(message.details);
    if (snapshot) return snapshot;
  }
  return [];
}
