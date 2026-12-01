import { expect, test } from "bun:test";
import { createVmOnlyItems } from "../vm-only-items";

test("a cold miss delivers once on the next ready prompt and a warm hit delivers immediately", async () => {
  const cold = Promise.withResolvers<string | undefined>();
  const content = "[VM 사본에만 있는 항목] 한글 (파일).cfg";
  const handlers = new Map<string, (event: { reason?: string }, ctx: unknown) => unknown>();
  const install = createVmOnlyItems((cwd) => cwd === "/warm" ? Promise.resolve(content) : cold.promise, 0);
  install({ on: (name: string, fn: typeof handlers extends Map<string, infer T> ? T : never) => handlers.set(name, fn) } as unknown as Parameters<typeof install>[0]);
  const fire = (name: string, cwd: string, reason?: string) => handlers.get(name)!({ reason }, { cwd, agent: { kind: "main" }, sessionManager: { getSessionId: () => cwd } });
  fire("session_start", "/cold");
  expect(await fire("before_agent_start", "/cold", "prompt")).toBeUndefined();
  cold.resolve(content);
  await new Promise<void>((done) => setImmediate(done));
  expect(await fire("before_agent_start", "/cold", "retry")).toBeUndefined();
  expect(await fire("before_agent_start", "/cold", "prompt")).toEqual({ message: { customType: "vm-only-items", display: false, attribution: "agent", content } });
  expect(await fire("before_agent_start", "/cold", "prompt")).toBeUndefined();
  fire("session_switch", "/warm");
  expect(await fire("before_agent_start", "/warm", "prompt")).toEqual({ message: { customType: "vm-only-items", display: false, attribution: "agent", content } });
  fire("session_switch", "/warm");
  expect(await fire("before_agent_start", "/warm", "prompt")).toBeUndefined();
});
