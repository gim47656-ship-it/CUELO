import { expect, test } from "bun:test";

import { readPersistedTodos } from "../lib/task-progress";

const phases = (content: string, status: string) => ({ phases: [{ name: "구현", tasks: [{ content, status }] }] });
const edit = (data: unknown) => ({ type: "custom", customType: "user_todo_edit", data });
const todo = (details: unknown, extra: Record<string, unknown> = {}) => ({
  type: "message", message: { role: "toolResult", toolName: "todo", details, ...extra },
});

test("durable todo는 사용자 편집과 도구 결과 중 마지막 스냅샷이다", () => {
  expect(readPersistedTodos([edit(phases("이전", "pending")), todo(phases("현재", "completed"))])).toEqual([{ content: "현재", status: "completed" }]);
  expect(readPersistedTodos([todo(phases("이전", "pending")), edit(phases("편집", "in_progress"))])).toEqual([{ content: "편집", status: "in_progress" }]);
});

test("실패한 호출, 스냅샷 없는 결과, 다른 기록은 앞 스냅샷을 바꾸지 않는다", () => {
  expect(readPersistedTodos([
    todo(phases("유지", "in_progress")),
    todo(phases("실패", "completed"), { isError: true }),
    todo({ op: "view" }),
    { type: "message", message: { role: "user", content: "계속" } },
    null,
  ])).toEqual([{ content: "유지", status: "in_progress" }]);
  expect(readPersistedTodos(undefined)).toEqual([]);
});
