import { afterAll, expect, mock, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setCharacterIntentJudgeResolver } from "../character-voice";
import { matchPtyBash } from "./pty-guard";

// Same loader boundary as runtime-guard.test.ts: register the Bun mock before loading index.ts.
mock.module("@oh-my-pi/pi-coding-agent", () => ({
  isToolCallEventType: (toolName: string, event: { toolName?: string }) => event.toolName === toolName,
}));
const { createCommandGuard } = await import("./index");

const realAgentDir = process.env.PI_CODING_AGENT_DIR;
const scratch = await mkdtemp(join(tmpdir(), "pty-guard-"));
process.env.PI_CODING_AGENT_DIR = scratch;
await writeFile(join(scratch, "config.yml"), "", "utf8");
setCharacterIntentJudgeResolver(async () => { throw new Error("judge unavailable in tests"); });
afterAll(async () => {
  setCharacterIntentJudgeResolver(undefined);
  if (realAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = realAgentDir;
  await rm(scratch, { recursive: true, force: true });
});

test("bash pty is refused unless it starts a named service", () => {
  expect(matchPtyBash({ pty: true })).toContain("[PtyGuard]");
  expect(matchPtyBash({ pty: true, name: " " })).toContain("[PtyGuard]");
  expect(matchPtyBash({ pty: true, name: "dev-server" })).toBeUndefined();
  expect(matchPtyBash({ pty: false })).toBeUndefined();
  expect(matchPtyBash({})).toBeUndefined();
});

test("the registered tool_call handler blocks an unnamed bash pty call before any other bash rule", async () => {
  type Handler = (event: unknown, ctx: unknown) => unknown;
  const handlers: Handler[] = [];
  createCommandGuard({
    ownershipOutsideLog: join(scratch, "outside.jsonl"),
    buildReservationStore: { reserve: () => undefined },
  })({ on: (name: string, handler: Handler) => { if (name === "tool_call") handlers.push(handler); }, sendMessage() {} } as never);
  const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => "pty-guard-session" } };
  const bash = async (input: Record<string, unknown>) => {
    let result: unknown;
    for (const handler of handlers) {
      const candidate = await handler({ toolName: "bash", toolCallId: `pty-${JSON.stringify(input)}`, input }, ctx);
      if (candidate !== undefined) result = candidate;
    }
    return result as { block?: boolean; reason?: string } | undefined;
  };
  expect(await bash({ command: "bun test", pty: true })).toMatchObject({ block: true, reason: expect.stringContaining("[PtyGuard]") });
  // PowerShell syntax would otherwise answer first; the pty instruction must come before it.
  expect(await bash({ command: "$x = 1; echo done", pty: true })).toMatchObject({ block: true, reason: expect.stringContaining("[PtyGuard]") });
  expect(await bash({ command: "bun run dev", pty: true, name: "dev-server" })).toBeUndefined();
  expect(await bash({ command: "bun test" })).toBeUndefined();
});
