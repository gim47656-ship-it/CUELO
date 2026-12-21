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

test("request body rejections from the agent routes are definitive only with accepted:false", () => {
  for (const [status, code] of [[413, "request_too_large"], [400, "invalid_json"], [400, "invalid_request"]] as const) {
    assert.equal(isPromptRejectedError(new AgentCommandError("rejected body", status, code, false)), true, code);
    assert.equal(isPromptRejectedError(new AgentCommandError("rejected body", status, code)), false, `${code} without accepted`);
    assert.equal(isPromptRejectedError(new AgentCommandError("rejected body", status, code, true)), false, `${code} accepted`);
  }
  assert.equal(isPromptRejectedError(new AgentCommandError("Request body must be valid JSON", 400)), false);
});

test("rejections produced by the real agent route reach the caller as definitive", async (t) => {
  const { POST } = await import("../app/api/agent/[id]/route");
  const { MAX_AGENT_REQUEST_BYTES } = await import("./agent-request");
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = (async (input: string, init: RequestInit) => POST(
    new Request(`http://127.0.0.1:30141${input}`, { ...init, headers: { ...init.headers as Record<string, string>, host: "127.0.0.1:30141" } }),
    { params: Promise.resolve({ id: "session-id" }) },
  )) as unknown as typeof fetch;

  const cases = [
    [{ type: "prompt", message: "a".repeat(MAX_AGENT_REQUEST_BYTES) }, 413, "request_too_large"],
    [{ message: "no type" }, 400, "invalid_request"],
  ] as const;
  for (const [command, status, code] of cases) {
    await assert.rejects(sendAgentCommand("session-id", command), (error: unknown) => {
      assert.equal(error instanceof AgentCommandError, true);
      assert.deepEqual([(error as AgentCommandError).status, (error as AgentCommandError).code], [status, code]);
      assert.equal(isPromptRejectedError(error), true);
      return true;
    });
  }
});
