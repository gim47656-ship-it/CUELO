import assert from "node:assert/strict";
import test from "node:test";
import { AgentCommandError, isPromptRejectedError, sendAgentCommand } from "./agent-client";


test("agent command HTTP rejections are distinguishable from transport failures", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = (async () => new Response(
    JSON.stringify({
      error: "Authentication failed",
      code: "prompt_rejected",
      accepted: false,
    } satisfies { error: string; code: string; accepted: boolean }),
    { status: 500, headers: { "Content-Type": "application/json" } },
  )) as unknown as typeof fetch;

  await assert.rejects(
    sendAgentCommand("session-id", { type: "prompt", message: "hello" }),
    (error: unknown) => {
      assert.equal(error instanceof AgentCommandError, true);
      const rejected = error as AgentCommandError;
      assert.equal(rejected.status, 500);
      assert.equal(rejected.message, "Authentication failed");
      assert.equal(rejected.code, "prompt_rejected");
      assert.equal(rejected.accepted, false);
      assert.equal(isPromptRejectedError(error), true);
      return true;
    },
  );

  const transportError = new TypeError("connection reset");
  globalThis.fetch = (async () => {
    throw transportError;
  }) as unknown as typeof fetch;

  await assert.rejects(
    sendAgentCommand("session-id", { type: "prompt", message: "hello" }),
    (error) => {
      assert.equal(error, transportError);
      assert.equal(error instanceof AgentCommandError, false);
      assert.equal(isPromptRejectedError(error), false);
      return true;
    },
  );
});

test("only an explicit negative prompt acknowledgement is definitive", () => {
  assert.equal(
    isPromptRejectedError(new AgentCommandError("proxy failure", 502)),
    false,
  );
  assert.equal(
    isPromptRejectedError(new AgentCommandError("generic API failure", 500, "internal_error", false)),
    false,
  );
});
