import { expect, test } from "bun:test";
import { answerOutcome } from "./run-outcome";

const text = { type: "text", text: "done" };
const call = { type: "toolCall", toolCallId: "a", toolName: "bash", input: {} };

test("only an answer that ended the run on its own completes it", () => {
  expect(answerOutcome({ stopReason: "stop", content: [text] })).toBe("completed");
  // Cursor runs its tools inside the answer.
  expect(answerOutcome({ stopReason: "stop", content: [text, call, text] })).toBe("completed");
  expect(answerOutcome({ stopReason: "aborted", errorMessage: "stopped", content: [text] })).toBe("aborted");
  for (const failed of [{ stopReason: "length" }, { stopReason: "error" }, { stopReason: "stop", errorMessage: "broke" }]) {
    expect(answerOutcome({ ...failed, content: [text] })).toBe("failed");
  }
});

test("an answer the run still has to follow up decides nothing", () => {
  expect(answerOutcome({ stopReason: "toolUse", content: [text, call] })).toBe("unknown");
  expect(answerOutcome({ stopReason: "stop", content: [text, call] })).toBe("unknown");
  expect(answerOutcome({ stopReason: "stop", stopDetails: { type: "pause_turn" }, content: [text] })).toBe("unknown");
  expect(answerOutcome({ content: [text] })).toBe("unknown");
});
