import assert from "node:assert/strict";
import test from "node:test";
import { deriveWorkFlow, readCheckRun, readCiSuccessHeads } from "../answer-status/work-flow";
import { summarizeRequest } from "../answer-status/turn-summary";
import type { ToolCallContent, ToolResultMessage } from "../types";

const call = (command: string): ToolCallContent => ({ type: "toolCall", toolCallId: "c", toolName: "bash", input: { command } });
const result = (text: string): ToolResultMessage => ({
  role: "toolResult", toolCallId: "c", toolName: "bash", details: { exitCode: 0 }, content: [{ type: "text", text }],
});

test("deep shell nesting cannot turn an uncertain command into a successful check", () => {
  const n = 12000;
  const command = `bun test ${'"$('.repeat(n)}x${')"'.repeat(n)}`;
  assert.equal(readCheckRun(call(command), result(""))?.reason, "syntax");
  const heredoc = `bun test <<'EOF'\n${"한글 && gh run watch 1 --exit-status\n".repeat(4000)}EOF\necho '종료='$?`;
  const flow = deriveWorkFlow([call(heredoc)], new Map([["c", result("종료=1")]]));
  assert.deepEqual(flow.steps.map(({ stage, outcome }) => [stage, outcome]), [["check", "failed"]]);
});

test("echo evidence compares exact code units, including unmatched surrogates", () => {
  const check = call('bun test; echo "\ud800=$?"');
  assert.equal(readCheckRun(check, result("\ufffd=0"))?.state, "unverified");
  assert.equal(readCheckRun(check, result("\ud800=0"))?.state, "passed");
  assert.equal(readCheckRun(check, result("\ud800=0\n\ud800=1"))?.state, "unverified");
});

test("truncated or malformed result content is not an exit witness", () => {
  const malformed = { ...result(""), details: {}, content: [null, { type: "text", text: "Command exited with code 0" }] };
  // @ts-expect-error malformed persisted SDK record
  assert.equal(readCheckRun(call("bun test"), malformed)?.state, "unobserved");
  const output = "exit=0\n" + "x".repeat(2 ** 22) + "\nexit=1";
  assert.equal(readCheckRun(call('bun test; echo "exit=$?"'), result(output))?.state, "unverified");
  assert.equal(readCheckRun(call("bun test"), result(""))?.state, "passed");
});

test("a reentrant SDK read does not corrupt the outer request or alias its summary", () => {
  const block = call("bun run lint && gh run watch 123 --exit-status");
  const recorded = result("");
  Object.defineProperty(recorded, "details", { get() {
    assert.equal(readCheckRun(call("bun run smoke"), result(""))?.labels[0], "smoke");
    return { exitCode: 1 };
  } });
  const summary = summarizeRequest([{ role: "user", content: "case" },
    { role: "assistant", content: [block], provider: "p", model: "m" }], new Map([["c", recorded]]), 1, 2);
  const step = summary.flow.steps[0];
  assert.equal(step.stage, "check");
  assert.equal(step.outcome, "unverified");
  summary.checks[0].labels.length = 0;
  if (summary.checks[0].compound) summary.checks[0].compound.stages.length = 0;
  assert.deepEqual(step.labels, ["lint"]);
  assert.deepEqual(step.compound?.stages, ["check", "ci"]);
});

test("GitHub snapshots preserve Unicode and NUL in old branch fields", () => {
  const branch = "검사/\ud800\0\ue000\ue802";
  const row = { headBranch: branch, headSha: "A".repeat(40), status: "completed", conclusion: "success" };
  const block = call("gh run list -R Owner/Project --workflow CI --json headSha,status,conclusion,headBranch");
  assert.deepEqual(readCiSuccessHeads(block, result(JSON.stringify(row))), [
    { repo: "owner/project", sha: "a".repeat(40), branch, workflow: "ci" },
  ]);
});

test("a later run does not replace a pending first match, and partial trails cannot certify a watch", () => {
  const sha = "a".repeat(40);
  const commit = { ...call(""), toolName: "git_finalize", toolCallId: "commit", input: { files: ["a.ts"] } };
  const query = call("gh run list --workflow CI --json headSha,status,conclusion");
  const launch = { ...result(""), toolName: "git_finalize", toolCallId: "commit", details: { ok: true, commitSha: sha } };
  const run = { headSha: sha, databaseId: 42, status: "completed", conclusion: "success" };
  const entries = new Map([["commit", launch], ["c", result(JSON.stringify([{ ...run, status: "queued" }, run]))]]);
  const flow = deriveWorkFlow([commit, query], entries);
  assert.equal(flow.steps.at(-1)?.outcome, "unverified");
  const watch = { ...call("gh run watch 42 --exit-status"), toolCallId: "watch" };
  entries.set("watch", { ...result(""), toolCallId: "watch" });
  entries.set("c", result(JSON.stringify({ ...run, displayTitle: "x".repeat(6 * 1024 * 1024) })));
  assert.equal(deriveWorkFlow([commit, watch, query], entries).steps[1].outcome, "unverified");
  entries.set("c", result(JSON.stringify(run)));
  assert.equal(deriveWorkFlow([commit, watch, query], entries).steps[1].outcome, "passed");
});
