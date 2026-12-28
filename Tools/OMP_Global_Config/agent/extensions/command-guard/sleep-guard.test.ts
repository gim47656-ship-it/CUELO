import { afterAll, expect, mock, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { matchIdleSleep } from "./sleep-guard";

// Same loader boundary as runtime-guard.test.ts: register the Bun mock before loading index.ts.
mock.module("@oh-my-pi/pi-coding-agent", () => ({
  isToolCallEventType: (toolName: string, event: { toolName?: string }) => event.toolName === toolName,
}));
const { createCommandGuard } = await import("./index");

const realAgentDir = process.env.PI_CODING_AGENT_DIR;
const scratch = await mkdtemp(join(tmpdir(), "sleep-guard-"));
process.env.PI_CODING_AGENT_DIR = scratch;
await writeFile(join(scratch, "config.yml"), "", "utf8");
afterAll(async () => {
  if (realAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = realAgentDir;
  await rm(scratch, { recursive: true, force: true });
});

const jobs = [{ id: "uptime-6" }];

test("a lone sleep is refused while a job runs, with the way each agent can wait", () => {
  for (const command of ["sleep 59", "set +e; sleep 45", "set +e; set +e; sleep 1m", "sleep 120; true", " sleep 10\n"]) {
    expect(matchIdleSleep({ command }, jobs, "sub")).toContain("End this turn");
  }
  const main = matchIdleSleep({ command: "sleep 59" }, jobs, "main");
  expect(main).toContain("Call `wait`");
  expect(main).toContain("uptime-6");
});

test("sleeps with nothing running, short settles, services and sleeps inside other work stay", () => {
  expect(matchIdleSleep({ command: "sleep 59" }, [], "sub")).toBeUndefined();
  for (const command of ["sleep 2", "sleep 5; curl -s localhost:1", "until test -f x; do sleep 10; done", "pkill x; sleep 30", "echo sleep 59", "sleep\n10"]) {
    expect(matchIdleSleep({ command }, jobs, "sub")).toBeUndefined();
  }
  expect(matchIdleSleep({ command: "sleep 600", name: "holder" }, jobs, "sub")).toBeUndefined();
});

test("the registered handler reads the session's running jobs", async () => {
  type Handler = (event: unknown, ctx: unknown) => unknown;
  const handlers: Handler[] = [];
  createCommandGuard({
    ownershipOutsideLog: join(scratch, "outside.jsonl"),
    buildReservationStore: { reserve: () => undefined, release: () => {} },
  })({ on: (name: string, handler: Handler) => { if (name === "tool_call") handlers.push(handler); }, sendMessage() {} } as never);
  const call = async (running: { id: string }[]) => {
    const ctx = { cwd: process.cwd(), agent: { kind: "sub", name: "maker" }, sessionManager: { getSessionId: () => "sleep-guard" }, getAsyncJobSnapshot: () => ({ running }) };
    for (const handler of handlers) {
      const result = await handler({ toolName: "bash", toolCallId: `s${running.length}`, input: { command: "sleep 59" } }, ctx);
      if (result !== undefined) return result as { block?: boolean; reason?: string };
    }
  };
  expect(await call(jobs)).toMatchObject({ block: true, reason: expect.stringContaining("[SleepGuard]") });
  expect(await call([])).toBeUndefined();
});
