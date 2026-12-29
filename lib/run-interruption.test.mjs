import assert from "node:assert/strict";
import test from "node:test";

const { isRunInterrupted } = await import("./run-interruption.ts");

const user = (text) => ({ role: "user", content: text });
const assistant = (content, stopReason) => ({ role: "assistant", content, model: "m", provider: "p", ...(stopReason ? { stopReason } : {}) });
const call = (id) => ({ type: "toolCall", toolCallId: id, toolName: "bash", input: {} });
const result = (id) => ({ role: "toolResult", toolCallId: id, content: [{ type: "text", text: "ok" }] });
const notice = { role: "custom", customType: "autolearn-saved", content: "saved", display: true };
const shell = { role: "bashExecution", command: "ls", output: "" };

test("a finished turn is not interrupted, even with notices and a user shell command after it", () => {
  assert.equal(isRunInterrupted([user("q"), assistant([call("a")], "toolUse"), result("a"), assistant([{ type: "text", text: "done" }], "stop"), notice, shell]), false);
  assert.equal(isRunInterrupted([user("q"), assistant([], "error")]), false);
  assert.equal(isRunInterrupted([]), false);
});

test("a run the user stopped is not interrupted", () => {
  assert.equal(isRunInterrupted([user("q"), assistant([call("a")], "aborted")]), false);
});

test("a failed turn (error or length) is finished even when it still carries a tool call, while a toolUse cut-off stays interrupted", () => {
  assert.equal(isRunInterrupted([user("q"), assistant([call("a")], "error")]), false);
  assert.equal(isRunInterrupted([user("q"), assistant([call("a")], "length")]), false);
  assert.equal(isRunInterrupted([user("q"), assistant([call("a")], "toolUse")]), true);
});

test("placeholder results after an aborted or failed answer do not invite a rerun", () => {
  for (const reason of ["aborted", "error", "length"]) {
    const end = assistant([call("a"), call("b")], reason);
    assert.equal(isRunInterrupted([user("q"), end, result("a"), notice, result("b")]), false, reason);
  }
  assert.equal(isRunInterrupted([result("a"), notice]), true, "no earlier answer in view");
});

test("an answer that ran its own tools is finished although their results are stored after it", () => {
  const text = { type: "text", text: "done" };
  assert.equal(isRunInterrupted([user("q"), assistant([call("a"), text], "stop"), result("a")]), false);
  const sdkCall = { type: "toolCall", id: "a", name: "bash", arguments: {} };
  assert.equal(isRunInterrupted([user("q"), assistant([sdkCall, text], "stop"), result("a")]), false, "SDK message shape");
  assert.equal(isRunInterrupted([user("q"), assistant([text, call("a")], "stop"), result("a")]), true, "the result was never answered");
  assert.equal(isRunInterrupted([user("q"), assistant([text], "stop"), result("a")]), true, "a result of another call");
  assert.equal(isRunInterrupted([user("q"), assistant([call("a"), text], "stop"), result("a"), result("b")]), true, "one result of another call");
});

test("a transcript cut off mid-run is interrupted", () => {
  assert.equal(isRunInterrupted([user("q"), assistant([{ type: "text", text: "a" }], "stop"), user("next")]), true, "prompt without a reply");
  assert.equal(isRunInterrupted([user("q"), assistant([call("a")], "toolUse")]), true, "tool call without a result");
  assert.equal(isRunInterrupted([user("q"), assistant([call("a")], "toolUse"), result("a"), notice]), true, "result never answered");
  assert.equal(isRunInterrupted([user("q"), assistant([{ type: "text", text: "partial" }])]), true, "no stop reason");
});
