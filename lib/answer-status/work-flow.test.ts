import assert from "node:assert/strict";
import test from "node:test";
import { deriveWorkFlow, readCheckRun, readCiSuccessHeads, type CommandStep, type CommitStep, type JobNotice, type ReviewStep, type WorkFlow, type WorkStage, type WorkStep } from "./work-flow";
import type { ToolCallContent, ToolResultMessage } from "../types";

const must = <T,>(value: T | null | undefined, what = "value"): T => {
  if (value === null || value === undefined) throw new Error(`${what} is missing`);
  return value;
};


const call = (toolCallId: string, toolName: string, input: Record<string, unknown>): ToolCallContent => ({ type: "toolCall", toolCallId, toolName, input });
const result = (toolCallId: string, toolName: string, details?: unknown, isError = false, text = "ok"): ToolResultMessage => ({
  role: "toolResult", toolCallId, toolName, isError, details, content: [{ type: "text", text }],
});
const bash = (toolCallId: string, command: string) => call(toolCallId, "bash", { command });
const exited = (toolCallId: string, exitCode: number) => result(toolCallId, "bash", { exitCode }, exitCode !== 0, `Command exited with code ${exitCode}`);
const DEPLOY = "systemd-run --user --unit=cuelo-update-$(date +%s) --collect bash ~/cuelo-run/Tools/CUELO_Setup/linux/update.sh abc1234";

/** 블록과 결과 목록으로 흐름을 만든다. 결과 자리의 null은 결과가 아직 없다는 뜻이다. */
type FlowEntry = [ToolCallContent, ToolResultMessage | null | undefined];
function flowOf(entries: FlowEntry[], live = false, notices: JobNotice[] = []) {
  const blocks = entries.map(([block]) => block);
  const results = new Map(entries.flatMap(([block, value]): [string, ToolResultMessage][] => (value ? [[block.toolCallId, value]] : [])));
  return deriveWorkFlow(blocks, results, live, [], undefined, notices);
}

/** The one view of `stage`; the throw keeps a missing stage a test failure rather than a type hole. */
const viewOf = (flow: WorkFlow, stage: WorkStage) => {
  const view = flow.stages.find((candidate) => candidate.stage === stage);
  if (!view) throw new Error(`no stage view ${stage}`);
  return view;
};
const stepAt = (steps: readonly WorkStep[], index: number): WorkStep => {
  const step = steps[index];
  if (!step) throw new Error(`no step at ${index}`);
  return step;
};
const commandAt = (steps: readonly WorkStep[], index: number): CommandStep => {
  const step = stepAt(steps, index);
  if (!("command" in step)) throw new Error(`step ${index} is not a command step`);
  return step;
};
const reviewAt = (steps: readonly WorkStep[], index: number): ReviewStep => {
  const step = stepAt(steps, index);
  if (step.stage !== "review") throw new Error(`step ${index} is not a review step`);
  return step;
};
const commitStep = (flow: WorkFlow): CommitStep => {
  const step = flow.steps.find((candidate): candidate is CommitStep => candidate.stage === "commit");
  if (!step) throw new Error("no commit step");
  return step;
};
const stageStatuses = (flow: WorkFlow) => Object.fromEntries(flow.stages.map((view) => [view.stage, view.status]));

/** 진행 중인 턴의 흐름. `next`는 진행 중인 턴에만 있으므로, 같은 기록이 끝난 턴이면 다음 차례가 없다는 것도 함께 확인한다. */
function liveFlowOf(entries: FlowEntry[]) {
  assert.equal(flowOf(entries).next, null, "a finished turn has no next stage");
  return flowOf(entries, true);
}

test("a check passes only when its own exit status reaches the shell's exit status", () => {
  const cases: [string, number, string][] = [
    ["bun run typecheck", 0, "passed"],
    ["cd /repo && bun run lint && bun run test", 0, "passed"],
    ["bun test -t \"a | b; c || d\"", 0, "passed"],
    ["bash -lc 'cd /repo && bun test'", 0, "passed"],
    ["set -o pipefail; bun run typecheck 2>&1 | tail -5", 0, "passed"],
    ["bun test; exit $?", 0, "passed"],
    ["bun run typecheck 2>&1 | tail -5", 0, "unverified"],
    ["bun test; echo done", 0, "unverified"],
    ["bun run lint || true", 0, "unverified"],
    ["! bun test", 0, "unverified"],
    ["bun run build > /tmp/build.log 2>&1 &", 0, "unverified"],
    ["bash -lc 'bun test | tail -3'", 0, "unverified"],
    ["if bun test; then echo ok; fi", 0, "unverified"],
    ["bun run typecheck | tail -5", 1, "failed"],
    ["bun run typecheck", 2, "failed"],
  ];
  for (const [command, exitCode, state] of cases) {
    const check = readCheckRun(bash("c", command), exited("c", exitCode));
    assert.equal(check?.state, state, command);
    assert.equal(must(check).exitCode, exitCode, command);
  }
});

test("quoted literal punctuation does not hide a carried exit; substitution and grouping stay conservative", () => {
  const cases: [string, string][] = [
    ["bun test --test-name-pattern \"simple (case)\"", "passed"],
    ["bun test -t 'handles {braces} and !bang'", "passed"],
    ["bun test -t \"a!b\"", "passed"],
    ["bun test # (all cases)", "passed"],
    ["bun test <<'EOF'\n$(date)\nEOF", "passed"],
    ["bun test -t \"$(cat name)\"", "unverified"],
    ["bun test -t `cat name`", "unverified"],
    ["(bun test)", "unverified"],
    ["{ bun test; }", "unverified"],
    ["bun test {a,b}.test.ts", "unverified"],
    ["bun test <(echo x)", "unverified"],
    ["bun test <<EOF\n$(date)\nEOF", "unverified"],
    ["bun test -t \"${NAME}\"", "unverified"],
  ];
  for (const [command, state] of cases) assert.equal(readCheckRun(bash("c", command), exited("c", 0))?.state, state, command);
  // An echoed status after a quoted pattern is the check's own exit code.
  const echoed = (code: number) => readCheckRun(bash("c", "bun test -t \"simple (case)\"; echo \"exit=$?\""), result("c", "bash", { exitCode: 0 }, false, `1 fail\nexit=${code}`));
  assert.equal(must(echoed(1)).state, "failed");
  assert.equal(must(echoed(0)).state, "passed");
  // An expanding here-document belongs to the check command, so an echoed status after it does not prove the check.
  assert.equal(must(readCheckRun(bash("h", "bun test <<EOF\n$(printf x)\nEOF\necho \"exit=$?\""), result("h", "bash", { exitCode: 0 }, false, "exit=0"))).state, "unverified");
  assert.equal(must(readCheckRun(bash("h", "<<EOF bun test\n$(printf x)\nEOF\necho \"exit=$?\""), result("h", "bash", { exitCode: 0 }, false, "exit=0"))).state, "unverified");
  // A quoted delimiter keeps the body literal; an unrelated command's substitution does not hide this check's echoed status.
  assert.equal(must(readCheckRun(bash("h", "bun test <<'EOF'\n$(printf x)\nEOF\necho \"exit=$?\""), result("h", "bash", { exitCode: 0 }, false, "exit=0"))).state, "passed");
  assert.equal(must(readCheckRun(bash("h", "cat <<EOF\n$(printf x)\nEOF\nbun test; echo \"exit=$?\""), result("h", "bash", { exitCode: 0 }, false, "x\nexit=0"))).state, "passed");
  // A redirection-only heredoc ends at the separator; the next command does not inherit its body.
  for (const separator of [";", "&&", "|", "&"]) {
    assert.equal(must(readCheckRun(bash("h", `<<EOF ${separator} bun test\n$(printf x)\nEOF\necho "exit=$?"`), result("h", "bash", { exitCode: 0 }, false, "exit=0"))).state, "passed", separator);
  }
  assert.equal(must(readCheckRun(bash("h", "<<EOF; bun test\n$(printf x)\nEOF\necho \"exit=$?\""), result("h", "bash", { exitCode: 0 }, false, "exit=0"))).state, "passed");
});

test("an unknown check names the fact that kept it unknown", () => {
  const reasonOf = (command: string, recorded?: ToolResultMessage) => must(readCheckRun(bash("c", command), recorded)).reason;
  assert.equal(reasonOf("bun test", exited("c", 0)), undefined, "a pass needs no reason");
  assert.equal(reasonOf("bun test", exited("c", 1)), undefined, "a failure needs no reason");
  assert.equal(reasonOf("bun test | tail -5", exited("c", 0)), "masked");
  assert.equal(reasonOf("bun test -t \"$(cat name)\"", exited("c", 0)), "syntax");
  assert.equal(reasonOf("bun run test --if-present", exited("c", 0)), "optional");
  assert.equal(reasonOf("bun test && gh run watch 1 --exit-status", exited("c", 1)), "compound");
  assert.equal(reasonOf("bun test", result("c", "bash", { async: true }, false, "Backgrounded as job bg_3")), "noExit");
  assert.equal(reasonOf("bun test", undefined), "noResult");
  const cut = result("c", "bash", { __interrupted: true, source: "interrupt_skipped", execution: "started" }, true, "Skipped");
  assert.equal(reasonOf("bun test", cut), "interrupted");
  // The step keeps the reason in a finished turn; a live call without a result is still running, with no reason yet.
  assert.equal(commandAt(flowOf([[bash("t", "bun test | tail -5"), exited("t", 0)]]).steps, 0).reason, "masked");
  assert.equal(commandAt(flowOf([[bash("t", "bun test"), null]]).steps, 0).reason, "noResult");
  const live = commandAt(flowOf([[bash("t", "bun test"), null]], true).steps, 0);
  assert.deepEqual([live.outcome, live.reason], ["running", undefined]);
});

test("a check without a recorded exit code is unobserved, or failed when the call errored", () => {
  assert.equal(must(readCheckRun(bash("c", "bun run build"), result("c", "bash", { async: true }, false, "Backgrounded as job bg_3"))).state, "unobserved");
  assert.equal(must(readCheckRun(bash("c", "bun run build"), undefined)).state, "unobserved");
  assert.equal(must(readCheckRun(bash("c", "bun run lint"), result("c", "bash", undefined, true, "spawn failed"))).state, "failed");
});

test("check labels come from the command words, not from paths", () => {
  const labels = (command: string) => must(readCheckRun(bash("c", command), exited("c", 0))).labels;
  assert.deepEqual(labels("bun run typecheck && bunx eslint components && bun test lib/check-state.test.mjs"), ["typecheck", "lint", "test"]);
  assert.deepEqual(labels("npm run build:prod"), ["build"]);
  assert.deepEqual(labels("node --test lib/a.test.mjs"), ["test"]);
  assert.deepEqual(labels("bash -c 'npx tsc --noEmit'"), ["typecheck"]);
  // `test -s` is the shell's condition command, not a test run.
  assert.deepEqual(labels("test -s out.log && bun run lint"), ["lint"]);
  assert.equal(readCheckRun(bash("c", "test -s out.log"), exited("c", 0)), null);
});

test("Python unittest and actionlint keep their own labels and exit evidence in the work summary", () => {
  const unit = "python3 -B -m unittest discover -s .github/scripts -p test_release.py -v";
  const lint = "/tmp/build-tools/actionlint .github/workflows/release.yml";
  const flow = flowOf([[bash("py", unit), exited("py", 0)], [bash("yaml", lint), exited("yaml", 1)]]);
  const checks = viewOf(flow, "check");
  assert.equal(checks.status, "failed");
  assert.deepEqual(checks.steps.map(step => [step.stage === "check" && step.labels, step.outcome]),
    [[["test"], "passed"], [["lint"], "failed"]]);
  const read = (cmd: string) => readCheckRun(bash("c", cmd), exited("c", 0));
  assert.deepEqual(read("env PYTHONPATH=. python -I -m unittest lint")?.labels, ["test"]);
  assert.deepEqual(read("python3 -m unittest && actionlint")?.labels, ["test", "lint"]);
  assert.equal(read(`${unit} | tail -2`)?.state, "unverified");
  assert.equal(read(`${lint} || true`)?.state, "unverified");
  for (const cmd of [
    "python3 -m unittest discover -h", "python3 -V -m unittest", "python3 -c pass -m unittest",
    "python3 script.py -m unittest", "python3 -m unittest.mock", "python3 -W -m unittest",
    "rg actionlint release.yml", "command -v actionlint", "actionlint --help", "actionlint -version",
    "actionlint -init-config", "actionlint --version=true", "echo python3 -m unittest",
  ]) assert.equal(read(cmd), null, cmd);
});

test("CI and deploy commands are their own stages and never count as checks", () => {
  const watch = "gh run watch 39264328918 -R owner/repo --exit-status >/dev/null 2>&1; ec=$?; gh run view 39264328918 -R owner/repo --json status,conclusion -q '.status+\" \"+.conclusion'; exit $ec";
  for (const command of [watch, "gh run list --workflow \"Verify build\" --limit 3", DEPLOY]) {
    assert.equal(readCheckRun(bash("c", command), exited("c", 0)), null, command);
  }
  const flow = flowOf([
    [bash("ci", watch), exited("ci", 0)],
    [bash("list", "gh run list --workflow ci --limit 1"), exited("list", 0)],
    [bash("deploy", DEPLOY), exited("deploy", 0)],
    [bash("read", "grep -n READY ~/cuelo-run/Tools/CUELO_Setup/wsl/update.sh"), exited("read", 0)],
  ]);
  assert.deepEqual(flow.steps.map((step) => [step.toolCallId, step.stage, step.outcome]), [
    ["ci", "ci", "unverified"], // Named exit captures are outside the conservative proof subset.
    ["list", "ci", "unverified"],
    // systemd-run hands the deploy to a unit and returns at once: its exit code says nothing about the deploy.
    ["deploy", "deploy", "unverified"],
  ]);
  const waited = flowOf([[bash("deploy", "systemd-run --user --wait bash ~/cuelo-run/Tools/CUELO_Setup/wsl/update.sh abc"), exited("deploy", 0)]]);
  assert.equal(stepAt(waited.steps, 0).outcome, "passed");
  const dynamic = flowOf([[bash("deploy", DEPLOY.replace("--collect", "--collect --wait")), exited("deploy", 0)]]);
  assert.equal(stepAt(dynamic.steps, 0).outcome, "unverified", "substitution stays outside the proof subset, even with --wait");
});

test("a full turn walks every stage once and leaves no next stage", () => {
  const flow = flowOf([
    [call("r", "read", { path: "a.ts" }), result("r", "read")],
    [call("w", "edit", { path: "a.ts" }), result("w", "edit")],
    [bash("t", "bun run typecheck"), exited("t", 0)],
    [call("cr", "cross_review", { action: "resolve" }), result("cr", "cross_review", { pass: true, open: [] })],
    [call("g", "git_finalize", { files: ["a.ts"] }), result("g", "git_finalize", { ok: true, commitSha: "0123456789abcdef" })],
    [bash("ci", "gh run watch 1 --exit-status"), exited("ci", 0)],
    [bash("d", DEPLOY), exited("d", 0)],
  ]);
  assert.deepEqual(stageStatuses(flow), {
    investigate: "done", edit: "done", check: "passed", review: "passed", commit: "done", ci: "passed", deploy: "unverified",
  });
  assert.equal(commitStep(flow).commit, "0123456789abcdef");
  assert.equal(flow.attempt, 1);
  assert.deepEqual(flow.loops, []);
  assert.equal(flow.current, "deploy");
  assert.equal(flow.reached, "deploy");
  assert.equal(flow.next, null);
});

test("editing again after an unresolved failure starts the next attempt and records where it came back from", () => {
  const entries: FlowEntry[] = [
    [call("r", "grep", { pattern: "x" }), result("r", "grep")],
    [call("w1", "write", { path: "a.ts" }), result("w1", "write")],
    [bash("t1", "bun test"), exited("t1", 1)],
    [call("r2", "read", { path: "a.ts" }), result("r2", "read")],
    [call("w2", "edit", { path: "a.ts" }), result("w2", "edit")],
    [call("w3", "edit", { path: "b.ts" }), result("w3", "edit")],
    [bash("t2", "bun test"), exited("t2", 0)],
    [call("cr", "cross_review", { action: "review" }), result("cr", "cross_review", { findings: [{ id: "F1" }, { id: "F2" }] })],
    [call("w4", "edit", { path: "c.ts" }), result("w4", "edit")],
  ];
  const flow = flowOf(entries, true);
  assert.equal(flow.attempt, 3);
  assert.deepEqual(flow.loops, [{ from: "check", attempt: 1 }, { from: "review", attempt: 2 }]);
  const check = viewOf(flow, "check");
  assert.deepEqual(check.steps.map((step) => step.toolCallId), []);
  assert.deepEqual(check.earlier.map((step) => [step.toolCallId, step.attempt, step.outcome]), [["t1", 1, "failed"], ["t2", 2, "passed"]]);
  const review = viewOf(flow, "review");
  assert.deepEqual(review.earlier.map((step) => [step.stage === "review" ? step.findings : undefined, step.outcome]), [[2, "failed"]]);
  // 조사는 회차를 나누지 않는다.
  assert.deepEqual(must(flow.stages[0]).steps.map((step) => step.toolCallId), ["r", "r2"]);
  assert.deepEqual(stageStatuses(flow), {
    investigate: "done", edit: "done", check: "waiting", review: "waiting", commit: "waiting", ci: "waiting", deploy: "waiting",
  });
  assert.deepEqual(flow.next, { stage: "check", returning: false });
  // The same record once the turn ended: the same attempts and loops, nothing waiting and nothing next.
  const finished = flowOf(entries);
  assert.equal(finished.attempt, 3);
  assert.deepEqual(finished.loops, flow.loops);
  assert.deepEqual(stageStatuses(finished), {
    investigate: "done", edit: "done", check: "skipped", review: "skipped", commit: "skipped", ci: "notNeeded", deploy: "notNeeded",
  });
  assert.equal(finished.next, null);
});

test("the next stage points back to edit while a failure stands, and moves on once it is resolved", () => {
  const failedCheck = liveFlowOf([
    [call("w", "edit", { path: "a.ts" }), result("w", "edit")],
    [bash("t", "bun run lint"), exited("t", 1)],
  ]);
  assert.deepEqual(failedCheck.next, { stage: "edit", returning: true });
  assert.deepEqual(failedCheck.loops, []);
  assert.equal(failedCheck.reached, "edit");

  const rerunPassed = liveFlowOf([
    [call("w", "edit", { path: "a.ts" }), result("w", "edit")],
    [bash("t1", "bun run lint"), exited("t1", 1)],
    [bash("t2", "bun run lint"), exited("t2", 0)],
    [call("w2", "edit", { path: "b.ts" }), result("w2", "edit")],
  ]);
  assert.equal(rerunPassed.attempt, 1, "a failure fixed by a rerun is not a loop");
  // The passing rerun came before the later edit, so it no longer covers the code: check again next.
  assert.equal(viewOf(rerunPassed, "check").status, "stale");
  assert.deepEqual(rerunPassed.next, { stage: "check", returning: false });

  const unresolved = liveFlowOf([
    [call("w", "edit", { path: "a.ts" }), result("w", "edit")],
    [bash("t", "bun test"), exited("t", 0)],
    [call("cr", "cross_review", { action: "resolve" }), result("cr", "cross_review", { pass: false, open: [{ id: "F1" }] })],
  ]);
  assert.deepEqual(unresolved.next, { stage: "edit", returning: true });
  assert.equal(reviewAt(viewOf(unresolved, "review").steps, 0).findings, 1);

  const failedCommit = liveFlowOf([
    [call("w", "edit", { path: "a.ts" }), result("w", "edit")],
    [bash("t", "bun test"), exited("t", 0)],
    [call("cr", "cross_review", { action: "resolve" }), result("cr", "cross_review", { pass: true, open: [] })],
    [call("g", "git_finalize", { files: [] }), result("g", "git_finalize", undefined, true, "git_finalize failed at fetch")],
  ]);
  assert.deepEqual(failedCommit.next, { stage: "commit", returning: false });
  const onlyFailedCommit = liveFlowOf([[call("g", "git_finalize", { files: [] }), result("g", "git_finalize", undefined, true)]]);
  assert.deepEqual(onlyFailedCommit.next, { stage: "commit", returning: false });

  const onlyInvestigated = liveFlowOf([[call("r", "read", { path: "a.ts" }), result("r", "read")]]);
  assert.deepEqual(onlyInvestigated.next, { stage: "edit", returning: false });

  for (const live of [true, false]) {
    const empty = flowOf([[call("todo", "todo", {}), result("todo", "todo")]], live);
    assert.equal(empty.next, null);
    assert.equal(empty.current, null);
    assert.ok(empty.stages.every((view) => view.status === "waiting"));
  }
});

test("refused checks and publication are not execution, failure, or a new attempt", () => {
  const refusal = { refused: { by: "lock" }, ok: false };
  const flow = flowOf([
    edited("before"),
    [bash("check", 'bun test; echo "exit=$?"'), result("check", "bash", refusal, false, "[refused by lock] Not executed.\nexit=0")],
    ...["git_finalize", "git_integrate"].flatMap((name): FlowEntry[] => [
      [call(name, name, { action: "start" }), result(name, name, refusal)],
      [call(`${name}-failed`, name, { action: "start" }), result(`${name}-failed`, name, {}, true, "git push failed")],
    ]),
    edited("after"),
  ]);
  assert.deepEqual(flow.steps.filter((step) => step.stage === "check" || step.stage === "commit")
    .map((step) => [step.toolCallId, step.outcome, "refused" in step ? step.refused : undefined, "commit" in step ? step.commit : undefined]), [
    ["check", "unverified", true, undefined],
    ["git_finalize", "unverified", true, null],
    ["git_finalize-failed", "failed", undefined, null],
    ["git_integrate", "unverified", true, null],
    ["git_integrate-failed", "failed", undefined, null],
  ]);
  assert.equal(flow.attempt, 1);
  assert.deepEqual(flow.loops, []);
  assert.equal(flowOf([[bash("check", "bun test"), result("check", "bash", refusal)]]).reached, null);
});

test("genuinely failed investigate calls keep their historical completed-attempt behavior", () => {
  const flow = flowOf([
    [call("failed", "read", { path: "missing" }), result("failed", "read", {}, true, "ENOENT")],
    [call("refused", "read", { path: "denied" }), result("refused", "read", { refused: { by: "guard" } })],
  ]);
  assert.deepEqual(flow.steps.map(({ outcome }) => outcome), ["done", "unobserved"]);
});

test("calls without a result are running in a live turn and unobserved in a finished one", () => {
  const entries: FlowEntry[] = [
    [call("w", "edit", { path: "a.ts" }), result("w", "edit")],
    [bash("t", "bun test"), null],
  ];
  const live = flowOf(entries, true);
  assert.equal(live.current, "check");
  assert.equal(viewOf(live, "check").status, "running");
  assert.equal(viewOf(flowOf(entries), "check").status, "unobserved");
});

test("only calls that change files count as edits", () => {
  const flow = flowOf([
    [call("msg", "write", { path: "agent://Main", content: "hi" }), result("msg", "write")],
    [call("bad", "edit", { path: "a.ts" }), result("bad", "edit", undefined, true)],
    [call("rename", "lsp", { action: "rename", file: "a.ts" }), result("rename", "lsp")],
    [call("look", "lsp", { action: "references", file: "a.ts" }), result("look", "lsp")],
  ]);
  assert.deepEqual(flow.steps.map((step) => [step.toolCallId, step.stage]), [["rename", "edit"], ["look", "investigate"]]);
});

test("R1-OAI-1: disabled or scoped pipefail cannot prove a pipeline passed", () => {
  for (const command of [
    "set +o pipefail; bun test | cat",
    "set -o pipefail; set +o pipefail; bun test | cat",
    "set -o pipefail; true && set +o pipefail; bun test | cat",
    "set -o pipefail; set +o pipefail && bun test | cat",
    "set -o pipefail; set +o pipefail >/dev/null; bun test | cat",
    "(set -o pipefail); bun test | cat",
    "{ set -o pipefail; }; bun test | cat",
  ]) assert.equal(readCheckRun(bash("c", command), exited("c", 0))?.state, "unverified", command);
  for (const setting of ["set -o pipefail", "set -euo pipefail"]) {
    const command = `${setting}; bun test | cat`;
    assert.equal(readCheckRun(bash("c", command), exited("c", 0))?.state, "passed", command);
  }
});

test("R1-OAI-2: named exit captures are not evidence that the check status survived", () => {
  for (const command of [
    "bun test; ec=$?; ec=0; exit $ec",
    "bun test; ec=$?; echo done; exit $ec",
    "bun test; ec=$?; exit 0; exit $ec",
  ]) assert.equal(readCheckRun(bash("c", command), exited("c", 0))?.state, "unverified", command);
});

test("R1-OAI-3: substitutions inside another program cannot prove checks passed", () => {
  for (const command of [
    "printf '%s' \"$(bun test)\"",
    "echo `bun test`",
    "echo \"$(bun test)\" && echo done",
  ]) assert.notEqual(readCheckRun(bash("c", command), exited("c", 0))?.state, "passed", command);
});

test("R1-OAI-4: group negation is never flattened into a passing check", () => {
  for (const command of [
    "! (echo before; bun test)",
    "! { echo before; bun test; }",
    "( ! bun test )",
    "! bash -c 'echo before; bun test'",
  ]) assert.equal(readCheckRun(bash("c", command), exited("c", 0))?.state, "unverified", command);
});

test("R1-OAI-5: CI and deploy classification requires an executed program", () => {
  const flow = flowOf([
    [bash("quoted-ci", "printf '%s' 'gh run watch 1 --exit-status'"), exited("quoted-ci", 0)],
    [bash("quoted-shell", "printf '%s' bash -c '~/cuelo-run/Tools/CUELO_Setup/wsl/update.sh abc'"), exited("quoted-shell", 0)],
    [bash("check-name", "bun test -t 'gh run watch'"), exited("check-name", 0)],
    [bash("real-ci", "bash -c 'gh run watch 1 --exit-status'"), exited("real-ci", 0)],
    [bash("real-deploy", "bash ~/cuelo-run/Tools/CUELO_Setup/wsl/update.sh abc"), exited("real-deploy", 0)],
  ]);
  assert.deepEqual(flow.steps.map(({ toolCallId, stage }) => [toolCallId, stage]), [
    ["check-name", "check"], ["real-ci", "ci"], ["real-deploy", "deploy"],
  ]);
});

test("R1-OAI-6: only a completed successful edit starts another attempt", () => {
  for (const live of [true, false]) {
    const entries: FlowEntry[] = [
      [bash("failed", "bun test"), exited("failed", 1)],
      [call("pending", "edit", { path: "a.ts" }), null],
    ];
    const pending = flowOf(entries, live);
    assert.equal(pending.attempt, 1);
    assert.deepEqual(pending.loops, []);
    assert.deepEqual(pending.next, live ? { stage: "edit", returning: true } : null);
    const completed = flowOf([...entries, [call("done", "edit", { path: "a.ts" }), result("done", "edit")]], live);
    assert.equal(completed.attempt, 2);
    assert.deepEqual(completed.loops, [{ from: "check", attempt: 1 }]);
  }
});

test("R1-OAI-7: a rerun without a verdict does not erase a recorded failure", () => {
  for (const live of [true, false]) {
    const entries: FlowEntry[] = [
      [bash("failed", "bun test"), exited("failed", 1)],
      [bash("pending", "bun test"), null],
    ];
    assert.deepEqual(flowOf(entries, live).next, live ? { stage: "edit", returning: true } : null);
    assert.equal(viewOf(flowOf(entries, live), "check").status, "failed");
    const edited = flowOf([...entries, [call("w", "edit", { path: "a.ts" }), result("w", "edit")]], live);
    assert.equal(edited.attempt, 2);
    const passed = flowOf([...entries, [bash("passed", "bun test"), exited("passed", 0)]], live);
    assert.deepEqual(passed.next, live ? { stage: "review", returning: false } : null);
  }
});

test("R1-OAI-8: malformed tool inputs are omitted without losing valid history", () => {
  // Deliberately malformed history: null blocks, a call with no id, and inputs that are not objects.
  const blocks: unknown[] = [null, { type: "toolCall" }];
  for (const name of ["cross_review", "lsp", "edit", "bash"]) {
    for (const input of [null, undefined, [], "bad"]) blocks.push(call(`${name}-${blocks.length}`, name, input as unknown as Record<string, unknown>));
  }
  blocks.push(bash("valid", "bun test"));
  const flow = deriveWorkFlow(blocks as ToolCallContent[], new Map([["valid", exited("valid", 0)]]));
  assert.deepEqual(flow.steps.map(({ toolCallId, outcome }) => [toolCallId, outcome]), [["valid", "passed"]]);
});

test("R2-OAI-1: a wrapped pipefail disable also drops the earlier enable", () => {
  for (const command of [
    "set -o pipefail; command set +o pipefail; bun test | cat",
    "set -o pipefail; builtin set +o pipefail; bun test | cat",
    "set -o pipefail; eval 'set +o pipefail'; bun test | cat",
  ]) assert.equal(readCheckRun(bash("c", command), exited("c", 0))?.state, "unverified", command);
});

test("R2-OAI-2: only an executed check program makes a check, never quoted text or search arguments", () => {
  for (const command of ["printf '%s' 'bun test'", "git log --grep=test", "echo bun run lint", "grep -rn typecheck package.json"]) {
    assert.equal(readCheckRun(bash("c", command), exited("c", 0)), null, command);
  }
  for (const command of ["bun test ./x", "bunx tsc --noEmit", "python3 -m pytest -q", "npm run lint"]) {
    assert.equal(readCheckRun(bash("c", command), exited("c", 0))?.state, "passed", command);
  }
});

test("R2-OAI-3: shell options that take a value do not hide the -c script", () => {
  const flow = flowOf([
    [bash("ci", "bash -o errexit -c 'gh run watch 1 --exit-status'"), exited("ci", 0)],
    [bash("check", "bash +O extglob -lc 'bun run typecheck'"), exited("check", 0)],
  ]);
  assert.deepEqual(flow.steps.map(({ toolCallId, stage, outcome }) => [toolCallId, stage, outcome]), [
    ["ci", "ci", "passed"], ["check", "check", "passed"],
  ]);
});

test("R2-OAI-4: null helper arguments and unconvertible inputs never throw", () => {
  assert.equal(readCheckRun(null, undefined), null);
  assert.equal(readCheckRun(undefined, undefined), null);
  const malformedHistories: unknown[] = [null, undefined, {}, 42];
  for (const blocks of malformedHistories) assert.deepEqual(deriveWorkFlow(blocks as ToolCallContent[], new Map()).steps, [], String(blocks));
  // @ts-expect-error deliberately null results map: the reader must tolerate it
  const flow = deriveWorkFlow([call("weird", "lsp", { action: { toString: null } }), bash("valid", "bun test")], null);
  assert.deepEqual(flow.steps.map(({ toolCallId, stage, outcome }) => [toolCallId, stage, outcome]), [
    ["weird", "investigate", "done"], ["valid", "check", "unobserved"],
  ]);
});

test("xr2 R1-ANT-1, R1-OAI-1/2/3/4/5: only an allow-listed shape beside a check can be 통과", () => {
  for (const command of [
    "trap 'exit 0' EXIT; bun test",
    "trap 'exit 0' ERR; bun test",
    "exit 0 && bun test",
    "printf data | bun test",
    "bun test && echo ok",
  ]) assert.equal(readCheckRun(bash("c", command), exited("c", 0))?.state, "unverified", command);
  for (const command of ["command -v pytest", "bash -n -c 'bun test'", "python3 -c \"'bun test'\"", "node -e 'test()'"]) {
    assert.equal(readCheckRun(bash("c", command), exited("c", 0)), null, command);
  }
  assert.equal(readCheckRun(bash("c", "sudo -b pytest"), exited("c", 0))?.state, "unverified");
  for (const command of ["cd /repo && bun run lint && bun run test", "set -euo pipefail; bun test 2>&1 | tail -5", "bun test; exit $?"]) {
    assert.equal(readCheckRun(bash("c", command), exited("c", 0))?.state, "passed", command);
  }
});

test("xr2 R1-ANT-2, R1-OAI-6, R1-ANT-6: syntax checks, literal text and the test builtin make no stage", () => {
  const flow = flowOf([
    [bash("syntax", "bash -n ~/cuelo-run/Tools/CUELO_Setup/wsl/update.sh"), exited("syntax", 0)],
    [bash("literal", "printf '%s' '$(bun test)'"), exited("literal", 0)],
    [bash("builtin", "test -s out.log"), exited("builtin", 0)],
  ]);
  assert.deepEqual(flow.steps, []);
});

test("xr2 R1-ANT-3: gh run view --exit-status is not a CI verdict", () => {
  const flow = flowOf([[bash("view", "gh run view 1 --exit-status"), exited("view", 0)]]);
  assert.deepEqual(flow.steps.map(({ stage, outcome }) => [stage, outcome]), [["ci", "unverified"]]);
});

test("xr2 R1-ANT-4, R1-OAI-7: a CI failure stands until a settled CI result", () => {
  for (const live of [true, false]) {
    const failed: FlowEntry = [bash("watch", "gh run watch 1 --exit-status"), exited("watch", 1)];
    const laters: FlowEntry[] = [[bash("again", "gh run watch 1 --exit-status"), null], [bash("list", "gh run list --limit 3"), exited("list", 0)]];
    for (const later of laters) {
      const flow = flowOf([failed, later], live);
      assert.equal(viewOf(flow, "ci").status, "failed", String(later[0].input.command));
      assert.deepEqual(flow.next, live ? { stage: "edit", returning: true } : null, String(later[0].input.command));
    }
    const passed = flowOf([failed, [bash("ok", "gh run watch 1 --exit-status"), exited("ok", 0)]], live);
    assert.equal(viewOf(passed, "ci").status, "passed");
  }
});

test("xr2 R1-OAI-9: a task dispatch result does not start another attempt", () => {
  for (const live of [true, false]) {
    const flow = flowOf([
      [bash("t", "bun test"), exited("t", 1)],
      [call("d", "task", { tasks: [] }), result("d", "task")],
    ], live);
    assert.equal(flow.attempt, 1);
    assert.deepEqual(flow.loops, []);
    assert.deepEqual(flow.next, live ? { stage: "edit", returning: true } : null);
  }
});

test("xr2 R2-ANT-1/2/3/5, R2-OAI-1/2/3/4/5: no-exec modes, queries, inline code and plain pipes are never 통과", () => {
  for (const command of [
    "set -n; bun test",
    "set -en; bun test",
    "bash -c 'set -n; bun test'",
    "bash -o pipefail -n -c 'bun test'",
    "bash -O extglob -n -c 'bun test'",
    "node -pe \"require('./package.json').scripts.test\"",
    "python3 -Ic \"import pytest\"",
    "python3 -cpass pytest",
    "command -p -v pytest",
    "sudo -l pytest",
    "cd . | bun test",
  ]) assert.notEqual(readCheckRun(bash("c", command), exited("c", 0))?.state, "passed", command);
});

test("xr2 R2-ANT-4, R2-OAI-6: a different running check never hides a recorded check failure", () => {
  const flow = flowOf([[bash("t", "bun test"), exited("t", 1)], [bash("l", "bun run lint"), null]], true);
  assert.equal(viewOf(flow, "check").status, "failed");
});

test("xr2 R2-ANT-6: a deploy failure stands until a settled deploy result", () => {
  const waited = "systemd-run --user --wait bash ~/cuelo-run/Tools/CUELO_Setup/wsl/update.sh abc";
  const failed: FlowEntry = [bash("d", waited), exited("d", 1)];
  const alone = flowOf([failed], true);
  const laters: FlowEntry[] = [[bash("d2", waited), null], [bash("d3", `${waited}; echo x`), exited("d3", 0)]];
  for (const later of laters) {
    const flow = flowOf([failed, later], true);
    assert.equal(viewOf(flow, "deploy").status, "failed", String(later[0].input.command));
    assert.deepEqual(flow.next, alone.next, String(later[0].input.command));
  }
});

test("#40: help output, optional scripts and node --test are judged by what actually ran", () => {
  const state = (command: string, exitCode: number) => readCheckRun(bash("c", command), exited("c", exitCode))?.state ?? null;
  // Help and version output run no check at all.
  assert.equal(state("npm test --help", 0), null);
  assert.equal(state("bunx vitest --version", 0), null);
  // `--if-present` exits 0 without running anything when the script is missing.
  assert.equal(state("npm run --if-present lint", 0), "unverified");
  assert.equal(state("npm run --if-present lint", 1), "failed");
  // `node --test` runs tests whatever the file is called, and with no file it discovers them.
  assert.equal(state("node --test", 1), "failed");
  assert.equal(state("node --test", 0), "passed");
  assert.equal(state("node --test failing.spec.mjs", 1), "failed");
  assert.equal(state("node --import tsx --test lib/a.ts", 0), "passed");
  assert.deepEqual(must(readCheckRun(bash("c", "node --test failing.spec.mjs"), exited("c", 1))).labels, ["test"]);
  // A `--test` after the script is the script's own argument.
  assert.equal(state("node scripts/run.mjs --test", 0), null);
  // Any value-taking node option before `--test` is skipped; `--` ends node's options, so a later `--test` is the script.
  assert.equal(state("node --title worker --test", 1), "failed");
  assert.equal(state("node --report-dir reports --test", 1), "failed");
  assert.equal(state("node -- --test", 0), null);
  // Controls keep their verdicts.
  assert.equal(state("npm test", 1), "failed");
  assert.equal(state("npm test", 0), "passed");
});

test("#41: an unusable review is never done and never clears an earlier review failure", () => {
  const edit: FlowEntry = [call("w", "edit", { path: "a.ts" }), result("w", "edit")];
  const review = (id: string, details: unknown): FlowEntry => [call(id, "cross_review", { action: "review", files: ["a.ts"] }), result(id, "cross_review", details)];
  const unusable = {
    error: { passable: false, reviewers: [{ status: "error" }], findings: [] },
    unparsable: { passable: false, reviewers: [{ status: "unparsable" }], findings: [] },
    mixed: { passable: false, reviewers: [{ status: "ok" }, { status: "error" }], findings: [] },
  };
  for (const [kind, details] of Object.entries(unusable)) {
    const aloneEntries: FlowEntry[] = [edit, review("r", details)];
    const alone = flowOf(aloneEntries);
    const step = alone.steps.find((candidate): candidate is ReviewStep => candidate.stage === "review");
    assert.equal(must(step).outcome, "unverified", kind);
    assert.equal(must(step).unusable, true, kind);
    assert.equal(viewOf(alone, "review").status, "unverified", kind);
    assert.deepEqual(flowOf(aloneEntries, true).next, { stage: "review", returning: false }, kind);
    assert.equal(alone.next, null, kind);

    const resolvedEntries: FlowEntry[] = [
      edit,
      review("r1", details),
      [call("res", "cross_review", { action: "resolve", reviewId: "x" }), result("res", "cross_review", { pass: false, open: [], unusable: "never pass" })],
      review("r2", details),
    ];
    const afterFailedResolve = flowOf(resolvedEntries);
    assert.equal(viewOf(afterFailedResolve, "review").status, "failed", kind);
    assert.deepEqual(flowOf(resolvedEntries, true).next, { stage: "edit", returning: true }, kind);
    assert.equal(afterFailedResolve.next, null, kind);
  }
  const validEntries: FlowEntry[] = [edit, review("r", { passable: true, reviewers: [{ status: "ok" }], findings: [] })];
  const valid = flowOf(validEntries);
  assert.equal(viewOf(valid, "review").status, "done");
  assert.deepEqual(flowOf(validEntries, true).next, { stage: "commit", returning: false });
  assert.equal(valid.next, null);
  // Records written before reviewers/passable existed keep reading as a clean review.
  assert.equal(viewOf(flowOf([edit, review("r", { findings: [] })]), "review").status, "done");
  const withFindings = flowOf([edit, review("r", { passable: false, reviewers: [{ status: "ok" }, { status: "error" }], findings: [{ id: "F1" }] })]);
  assert.equal(viewOf(withFindings, "review").status, "failed");
});

test("stages a later stage passed over are skipped, and a docs-only commit needs no deploy", () => {
  const commit = (files: string[]): FlowEntry => [call("g", "git_finalize", { files }), result("g", "git_finalize", { ok: true, commitSha: "1c056bf1af54" })];
  const read: FlowEntry = [call("r", "read", { path: "HANDOFF.md" }), result("r", "read")];
  const edit: FlowEntry = [call("w", "edit", { path: "HANDOFF.md" }), result("w", "edit")];
  const ci: FlowEntry = [bash("ci", "gh run list --workflow CI -L 1"), exited("ci", 0)];

  const docs = flowOf([read, edit, commit(["Tools/CUELO_Setup/HANDOFF.md", "doc/history/2026/10/19-x/main.md"]), ci]);
  assert.deepEqual(stageStatuses(docs), {
    investigate: "done", edit: "done", check: "skipped", review: "skipped", commit: "done", ci: "unverified", deploy: "notNeeded",
  });
  assert.equal(docs.next, null);

  // While the turn runs, CI after a docs-only commit is still next; once it ended, a CI it never entered is not needed.
  const docsBeforeCi = [read, edit, commit(["README.md"])];
  const runningDocs = flowOf(docsBeforeCi, true);
  assert.equal(stageOf(runningDocs, "ci").status, "waiting");
  assert.equal(stageOf(runningDocs, "deploy").status, "notNeeded");
  assert.deepEqual(runningDocs.next, { stage: "ci", returning: false });
  assert.deepEqual([stageOf(flowOf(docsBeforeCi), "ci").status, stageOf(flowOf(docsBeforeCi), "deploy").status], ["notNeeded", "notNeeded"]);
  assert.equal(flowOf(docsBeforeCi).next, null);

  const code = [read, edit, commit(["HANDOFF.md", "lib/a.ts"]), ci];
  assert.equal(stageOf(flowOf(code, true), "deploy").status, "waiting");
  assert.deepEqual(flowOf(code, true).next, { stage: "deploy", returning: false });
  // A code commit that was never deployed skipped the deploy; it is not "not needed".
  assert.equal(stageOf(flowOf(code), "deploy").status, "skipped");
  assert.equal(flowOf(code).next, null);

  // A failed docs-only commit leaves the deploy waiting while the turn runs; a finished turn without any commit has nothing to deploy.
  const failed: FlowEntry[] = [edit, [call("g", "git_finalize", { files: ["README.md"] }), result("g", "git_finalize", undefined, true)]];
  assert.equal(stageOf(flowOf(failed, true), "deploy").status, "waiting");
  assert.equal(stageOf(flowOf(failed), "deploy").status, "notNeeded");
});

const stageOf = (flow: WorkFlow, name: WorkStage) => viewOf(flow, name);
const publicHeadSha = (flow: WorkFlow) => (flow.publication?.kind === "publicHeadUnchanged" ? flow.publication.sha : undefined);
const edited = (id: string, path = "a.ts"): FlowEntry => [call(id, "edit", { path }), result(id, "edit")];

test("an edit after a passing check, review or commit leaves those results as before-edit, not current", () => {
  // write → bun test exit 0 → write: the pass is a fact about the earlier code only.
  const baseline = liveFlowOf([[call("w1", "write", { path: "a.ts" }), result("w1", "write")], [bash("t", "bun test"), exited("t", 0)], [call("w2", "write", { path: "a.ts" }), result("w2", "write")]]);
  assert.equal(stageOf(baseline, "check").status, "stale");
  assert.equal(must(stepOf(baseline, "t")).outcome, "passed", "the observed result itself is kept");
  assert.deepEqual(baseline.next, { stage: "check", returning: false });
  assert.equal(baseline.reached, "edit");

  // A documentation edit is a modification too.
  const docs = flowOf([edited("w1"), [bash("t", "bun test"), exited("t", 0)], edited("w2", "HANDOFF.md")]);
  assert.equal(stageOf(docs, "check").status, "stale");

  // A commit before the last edit does not carry the flow forward to CI.
  const committed = liveFlowOf([
    edited("w1"), [bash("t", "bun test"), exited("t", 0)],
    [call("cr", "cross_review", { action: "resolve" }), result("cr", "cross_review", { pass: true, open: [] })],
    [call("g", "git_finalize", { files: ["a.ts"] }), result("g", "git_finalize", { ok: true, commitSha: "0123456789abcdef0123456789abcdef01234567" })],
    edited("w2"),
  ]);
  assert.deepEqual((["check", "review", "commit"] as const).map((stage) => stageOf(committed, stage).status), ["stale", "stale", "stale"]);
  assert.deepEqual(committed.next, { stage: "check", returning: false });

  // Re-running after the edit makes the check current again; only the rerun counts.
  const rerun = liveFlowOf([edited("w1"), [bash("t1", "bun test"), exited("t1", 0)], edited("w2"), [bash("t2", "bun test"), exited("t2", 0)]]);
  assert.equal(stageOf(rerun, "check").status, "passed");
  assert.deepEqual(rerun.next, { stage: "review", returning: false });
  // A delegated task is not a direct edit and invalidates nothing by itself.
  const dispatched = flowOf([edited("w1"), [bash("t", "bun test"), exited("t", 0)], [call("k", "task", { tasks: [] }), result("k", "task")]]);
  assert.equal(stageOf(dispatched, "check").status, "passed");
});

test("a command spanning check and CI or deploy never turns its exit code into a per-stage verdict", () => {
  const both = (exitCode: number) => liveFlowOf([edited("w"), [bash("c", "bun test && gh run watch 1 --exit-status"), exited("c", exitCode)]]);
  const failed = both(1);
  const steps = failed.steps.filter((step) => step.toolCallId === "c");
  assert.deepEqual(steps.map(({ stage, outcome }) => [stage, outcome]), [["check", "unverified"], ["ci", "unverified"]]);
  assert.ok(steps.every((step) => "command" in step && step.compound?.failed === true && step.exitCode === 1));
  // The failure is not blamed on either stage: no return to edit, and neither stage counts as passed.
  assert.deepEqual(failed.loops, []);
  assert.deepEqual(failed.next, { stage: "check", returning: false });
  assert.equal(failed.reached, "edit");
  const run = readCheckRun(bash("c", "bun test && gh run watch 1 --exit-status"), exited("c", 1));
  assert.equal(must(run).state, "unverified");
  assert.deepEqual(must(run).compound, { stages: ["check", "ci"], failed: true });
  // Exit 0 keeps the existing proof subset: the other stage's command masks each verdict.
  assert.deepEqual(both(0).steps.filter((step) => step.toolCallId === "c").map(({ outcome }) => outcome), ["unverified", "unverified"]);
  // A single-stage command still fails its own stage.
  assert.equal(must(readCheckRun(bash("c", "bun run typecheck && bun test"), exited("c", 1))).state, "failed");
  assert.equal(must(readCheckRun(bash("c", "bun run typecheck && bun test"), exited("c", 1))).compound, undefined);
});

const SHA_C = "d60687c4f2701afa8bf4ca2fc165633c816acf3f";
const SHA_PUBLIC = "1d801956d79d8f3cf1efaf8f20cae912418440c9";
const out = (toolCallId: string, text: string) => result(toolCallId, "bash", { exitCode: 0 }, false, `${text}\n\n\nWall time: 1.51 seconds\n\nCommand exited with code 0`);
/**
 * 사무실 기록(d60687c)의 호출 모양을 따른다: 커밋, 게시 실행 찾기·대기, 공개 main 조회. 앞선 공개 CI 조회는 워크플로와 브랜치가
 * 밝혀진 모양(`--workflow CI --branch main`)이다. 그 기록의 실제 조회(`gh run view <id> --json status,conclusion,headSha,url`)는
 * 워크플로·브랜치가 없어 CI 성공의 증거가 아니다(아래 officeShape). 커밋 파일에는 실행 파일을 하나 넣는다 — 문서만 바꾼 커밋이면
 * 끝난 턴의 CI가 게시 증거 없이도 필요 없음이 되어, 게시 증거만의 판정을 볼 수 없다.
 */
const priorCi = (sha = SHA_PUBLIC): FlowEntry => [
  bash("prior", "gh run list -R owner/CUELO --workflow CI --branch main --limit 1 --json databaseId,status,conclusion,headSha,url"),
  out("prior", `[{"conclusion":"success","databaseId":39331357582,"headSha":"${sha}","status":"completed","url":"https://github.com/owner/CUELO/actions/runs/39331357582"}]`),
];
const commitC: FlowEntry = [call("g", "git_finalize", { files: ["Tools/CUELO_Setup/HANDOFF.md", "Tools/CUELO_Setup/wsl/update.sh"] }), result("g", "git_finalize", { ok: true, commitSha: SHA_C })];
const listPublish = (workflow = "Publish public mirror", sha = SHA_C): FlowEntry => [
  bash("list", `gh run list -R owner/CUELO-private --workflow '${workflow}' --commit ${sha} --limit 1 --json databaseId,status,conclusion,headSha,url`),
  out("list", `[{"conclusion":"","databaseId":39347594788,"headSha":"${sha}","status":"in_progress","url":"https://github.com/owner/CUELO-private/actions/runs/39347594788"}]`),
];
const watchPublish = (id = "39347594788"): FlowEntry => [bash("watch", `gh run watch ${id} -R owner/CUELO-private --exit-status`), out("watch", "✓ main Publish public mirror · 39347594788")];
const publicHead = (sha = SHA_PUBLIC, repo = "owner/CUELO", id = "head", ref = "main"): FlowEntry => [bash(id, `gh api repos/${repo}/commits/${ref} --jq .sha`), out(id, sha)];

test("CI is not needed only when the commit's own publish run succeeded and the public head stayed at a CI-passed commit", () => {
  const [priorBlock, priorResult] = priorCi();
  const prior = readCiSuccessHeads(priorBlock, must(priorResult));
  assert.deepEqual(prior, [{ repo: "owner/cuelo", sha: SHA_PUBLIC, branch: "main", workflow: "ci" }]);
  // Keeps the key of a call whose result is explicitly undefined (the "ci-running" case); the real parameter type refuses that entry, hence the one cast.
  const withHeads = (entries: FlowEntry[], priorHeads = prior, live = false) => deriveWorkFlow(entries.map(([block]) => block), new Map(entries.map(([block, value]) => [block.toolCallId, value])) as Map<string, ToolResultMessage>, live, priorHeads);
  const chain: FlowEntry[] = [commitC, listPublish(), watchPublish(), publicHead()];
  const published = withHeads(chain);
  assert.deepEqual(published.publication, { kind: "publicHeadUnchanged", repo: "owner/cuelo", ref: "main", sha: SHA_PUBLIC, runId: "39347594788" });
  assert.equal(stageOf(published, "ci").status, "notNeeded");
  assert.deepEqual(withHeads(chain, prior, true).next, { stage: "deploy", returning: false }, "a non-doc private file still leaves deploy open");
  assert.equal(stageOf(published, "deploy").status, "skipped", "a finished turn skipped that deploy; it was not unneeded");
  // The same CI observation earlier in the same turn counts too.
  assert.equal(publicHeadSha(flowOf([priorCi(), ...chain])), SHA_PUBLIC);
  // A HANDOFF-only commit (0ee16b7 shape) has nothing next once CI is not needed.
  const handoffOnly: FlowEntry[] = [[call("g", "git_finalize", { files: ["HANDOFF.md"] }), result("g", "git_finalize", { ok: true, commitSha: SHA_C })], listPublish(), watchPublish(), publicHead()];
  assert.equal(withHeads(handoffOnly, prior, true).next, null);
  assert.equal(stageOf(withHeads(handoffOnly), "deploy").status, "notNeeded");
  for (const indent of [undefined, 2]) {
    const jsonHead: FlowEntry = [bash("json", "gh api repos/owner/CUELO/commits/main"), out("json", JSON.stringify({ sha: SHA_PUBLIC }, null, indent))];
    assert.equal(publicHeadSha(withHeads([commitC, listPublish(), watchPublish(), jsonHead])), SHA_PUBLIC);
  }

  // Unknown workflow or branch is not evidence of a successful CI: the office record's own query shape.
  const officeShape = readCiSuccessHeads(
    bash("o", "git -C /repo/run rev-parse HEAD && gh run view 39331357582 -R owner/CUELO --json status,conclusion,displayTitle,headSha,url"),
    out("o", `6ac4120df38aaff9bda75b2c58ffc0f33430d6b1\n{"conclusion":"success","displayTitle":"fix","headSha":"${SHA_PUBLIC}","status":"completed","url":"https://github.com/owner/CUELO/actions/runs/39331357582"}`),
  );
  assert.deepEqual(officeShape, []);
  const otherBranch = readCiSuccessHeads(...[
    bash("b", "gh run list -R owner/CUELO --workflow CI --branch dev --json headSha,status,conclusion,url"),
    out("b", `[{"headSha":"${SHA_PUBLIC}","status":"completed","conclusion":"success","url":"https://github.com/owner/CUELO/actions/runs/1"}]`),
  ]);
  const cases: Record<string, WorkFlow> = {
    "no prior successful CI for that head": withHeads(chain, []),
    "prior CI with unknown workflow and branch": withHeads(chain, officeShape),
    "prior CI on another branch": withHeads(chain, otherBranch),
    "watch of a run not tied to the commit": withHeads([commitC, listPublish(), watchPublish("123"), publicHead()]),
    "another workflow's run": withHeads([commitC, listPublish("CI"), watchPublish(), publicHead()]),
    "the run published another commit": withHeads([commitC, listPublish(undefined, "aaaaaaa4f2701afa8bf4ca2fc165633c816acf3f"), watchPublish(), publicHead()]),
    "public head moved": withHeads([commitC, listPublish(), watchPublish(), publicHead("bbbbbbb6d79d8f3cf1efaf8f20cae912418440c9")], prior, true),
    "public head matched, then a later read moved": withHeads([commitC, listPublish(), watchPublish(), publicHead(), publicHead("bbbbbbb6d79d8f3cf1efaf8f20cae912418440c9", "owner/CUELO", "head2")]),
    "public head matched, then JSON response moved": withHeads([commitC, listPublish(), watchPublish(), publicHead(), [bash("head-json", "gh api repos/owner/CUELO/commits/main"), out("head-json", JSON.stringify({ sha: "bbbbbbb6d79d8f3cf1efaf8f20cae912418440c9" }))]]),
    "latest head cannot be decoded": withHeads([commitC, listPublish(), watchPublish(), publicHead(), [bash("head-unknown", "gh api repos/owner/CUELO/commits/main --jq '.sha[:7]'"), out("head-unknown", SHA_PUBLIC.slice(0, 7))]]),
    "latest head query failed": withHeads([commitC, listPublish(), watchPublish(), publicHead(), [bash("head-failed", "gh api repos/owner/CUELO/commits/main --jq .sha"), exited("head-failed", 1)]]),
    "latest head uses a pipeline": withHeads([commitC, listPublish(), watchPublish(), publicHead(), [bash("head-pipe", "gh api repos/owner/CUELO/commits/main | jq -r .sha"), out("head-pipe", "b".repeat(40))]]),
    "head read before the publish finished": withHeads([commitC, listPublish(), publicHead(), watchPublish()]),
    "head of a different repository": withHeads([commitC, listPublish(), watchPublish(), publicHead(SHA_PUBLIC, "owner/other")]),
    "head of another ref": withHeads([commitC, listPublish(), watchPublish(), publicHead(SHA_PUBLIC, "owner/CUELO", "head", "dev")]),
    "publish watched before the commit": withHeads([listPublish(), watchPublish(), commitC, publicHead()]),
    "no publication observed at all": withHeads([commitC]),
  };
  for (const [name, caseFlow] of Object.entries(cases)) {
    assert.equal(caseFlow.publication, null, name);
    assert.notEqual(stageOf(caseFlow, "ci").status, "notNeeded", name);
  }
  assert.deepEqual(withHeads([commitC], prior, true).next, { stage: "ci", returning: false });
  assert.equal(stageOf(cases["no publication observed at all"], "ci").status, "skipped", "a finished turn skipped that CI; it was not unneeded");
  // A failed publish watch proves nothing.
  const failedWatch = withHeads([commitC, listPublish(), [bash("watch", "gh run watch 39347594788 --exit-status"), exited("watch", 1)], publicHead()]);
  assert.equal(failedWatch.publication, null);
  assert.equal(stageOf(cases["public head moved"], "ci").status, "waiting", "a known publish workflow is not a CI pass");
  const watched: [string, ToolResultMessage | undefined][] = [["ci-failed", exited("ci-failed", 1)], ["ci-running", undefined]];
  for (const [id, value] of watched) {
    const pending = withHeads([...chain, [bash(id, "gh run watch 50000000000 --exit-status"), value]]);
    assert.notEqual(stageOf(pending, "ci").status, "notNeeded", "publication must not hide an actual CI outcome");
    assert.equal(pending.publication, null, "CI failure or missing result must not expose a not-needed detail note");
  }
  assert.equal(withHeads([...chain, edited("w")]).publication, null);
  // A known non-CI workflow does not prove the head's CI.
  const release = readCiSuccessHeads(bash("r", "gh run list -R owner/CUELO --branch main --json headSha,status,conclusion,workflowName,url"), out("r", `[{"headSha":"${SHA_PUBLIC}","status":"completed","conclusion":"success","workflowName":"Release","url":"https://github.com/owner/CUELO/actions/runs/1"}]`));
  assert.deepEqual(release, []);
});

test("a publish watch followed by a CI watch keeps the combined failure on CI", () => {
  const command = "gh run watch 39347594788 -R owner/CUELO-private --exit-status && gh run watch 50000000000 -R owner/CUELO --exit-status";
  const entries: FlowEntry[] = [commitC, listPublish(), [bash("two-watches", command), exited("two-watches", 1)]];
  assert.equal(stageOf(flowOf(entries), "ci").status, "failed");
  assert.equal(stageOf(flowOf(entries, true), "ci").status, "failed");
  assert.deepEqual(liveFlowOf(entries).next, { stage: "edit", returning: true });
});

test("a documentation edit after the old public CI does not require a new CI for an unchanged publication", () => {
  const flow = flowOf([
    priorCi(),
    [bash("old-watch", "gh run watch 39331357582 -R owner/CUELO --exit-status"), exited("old-watch", 0)],
    [call("doc-edit", "write", { path: "HANDOFF.md", content: "updated" }), result("doc-edit", "write", {})],
    commitC, listPublish(), watchPublish(), publicHead(),
  ]);
  assert.equal(stageOf(flow, "ci").status, "notNeeded");
  assert.equal(publicHeadSha(flow), SHA_PUBLIC);
});

test("a finished turn closes every stage it never entered and names nothing next; a live one keeps going", () => {
  // The office HTML turn: read and edit only, no git.
  const htmlOnly: FlowEntry[] = [
    [call("r", "read", { path: "schedule.html" }), result("r", "read")],
    [call("w", "edit", { path: "schedule.html" }), result("w", "edit")],
  ];
  const finished = flowOf(htmlOnly);
  assert.deepEqual(stageStatuses(finished), {
    investigate: "done", edit: "done", check: "skipped", review: "skipped", commit: "skipped", ci: "notNeeded", deploy: "notNeeded",
  });
  assert.equal(finished.next, null);
  const live = flowOf(htmlOnly, true);
  assert.deepEqual(stageStatuses(live), {
    investigate: "done", edit: "done", check: "waiting", review: "waiting", commit: "waiting", ci: "waiting", deploy: "waiting",
  });
  assert.deepEqual(live.next, { stage: "check", returning: false });

  // A code commit that never reached CI or deploy skipped them; nothing says they are not needed.
  const code = flowOf([...htmlOnly, [call("g", "git_finalize", { files: ["lib/a.ts"] }), result("g", "git_finalize", { ok: true, commitSha: SHA_C })]]);
  assert.deepEqual([stageOf(code, "ci").status, stageOf(code, "deploy").status], ["skipped", "skipped"]);
  assert.equal(code.next, null);
  // A failed commit is no commit: there is nothing to run CI on or deploy.
  const failedCommit = flowOf([...htmlOnly, [call("g", "git_finalize", { files: ["lib/a.ts"] }), result("g", "git_finalize", undefined, true)]]);
  assert.deepEqual([stageOf(failedCommit, "commit").status, stageOf(failedCommit, "ci").status, stageOf(failedCommit, "deploy").status], ["failed", "notNeeded", "notNeeded"]);
  assert.equal(failedCommit.next, null);

  // An unresolved failure stays a failure, with its loop, but the finished turn names no next stage.
  const unresolved = flowOf([
    [call("w1", "edit", { path: "a.ts" }), result("w1", "edit")],
    [bash("t1", "bun test"), exited("t1", 1)],
    [call("w2", "edit", { path: "a.ts" }), result("w2", "edit")],
    [bash("t2", "bun test"), exited("t2", 1)],
  ]);
  assert.deepEqual(stageStatuses(unresolved), {
    investigate: "skipped", edit: "done", check: "failed", review: "skipped", commit: "skipped", ci: "notNeeded", deploy: "notNeeded",
  });
  assert.deepEqual(unresolved.loops, [{ from: "check", attempt: 1 }]);
  assert.equal(unresolved.next, null);
});

test("a commit is documentation-only when every file has a doc extension or sits under a doc or docs directory", () => {
  const committed = (files: string[]) => flowOf([
    [call("w", "edit", { path: "a" }), result("w", "edit")],
    [call("g", "git_finalize", { files }), result("g", "git_finalize", { ok: true, commitSha: SHA_C })],
  ], true);
  for (const files of [
    ["HANDOFF.md", "Tools/CUELO_Setup/HANDOFF.md", "doc/history/2026/10/20-x/main.md", "doc/history/2026/10/20-x/evidence/main/release.json"],
    ["docs/api/schema.json"],
    ["packages/web/docs/diagram.svg"],
  ]) {
    assert.equal(commitStep(committed(files)).docsOnly, true, files.join(","));
    assert.equal(stageOf(committed(files), "deploy").status, "notNeeded", files.join(","));
  }
  for (const files of [["lib/doc.ts"], ["documentation/a.json"], ["HANDOFF.md", "lib/a.ts"]]) {
    assert.equal(commitStep(committed(files)).docsOnly, false, files.join(","));
    assert.equal(stageOf(committed(files), "deploy").status, "waiting", files.join(","));
  }
});

const NOTHING_TO_PUBLISH = "Public tree already matches; nothing to publish";
/** The 4c570d7 record's shapes: (a) a combined run listing, (b) the mirror run found by commit, watched, and its log grepped. */
const listRuns: FlowEntry = [
  bash("runs", `bun sync-checkout.ts --revision ${SHA_C}; git status --short; sleep 10; gh run list --commit ${SHA_C} --json workflowName,status,conclusion --jq '.[] | "\\(.workflowName) \\(.status) \\(.conclusion)"'`),
  out("runs", "Publish CUELO web release completed skipped\nPublish public mirror in_progress \nCI completed skipped"),
];
const mirrorLog = (id = "mirror", { sha = SHA_C, workflow = "Publish public mirror", viewed = "\"$id\"", filter = `grep -o "${NOTHING_TO_PUBLISH}" | head -n 1`, before = "", text = `mirror 39386271706 exit 0\n${NOTHING_TO_PUBLISH}` } = {}): FlowEntry => [
  bash(id, `${before}id=$(gh run list --commit ${sha} --workflow "${workflow}" --json databaseId --jq '.[0].databaseId'); [ -n "$id" ] || exit 9; gh run watch "$id" --exit-status --interval 10 >/dev/null; echo "mirror $id exit $?"; gh run view ${viewed} --log 2>/dev/null | ${filter}`),
  out(id, text),
];

test("a mirror run whose log says the public tree already matches makes CI not needed for that commit", () => {
  const recorded = flowOf([commitC, listRuns, mirrorLog()]);
  assert.deepEqual(recorded.publication, { kind: "nothingToPublish", commit: SHA_C });
  assert.equal(stageOf(recorded, "ci").status, "notNeeded");
  // A-CI-DETAIL-UNVERIFIED: the run listing for the commit and the mirror-log read only looked at the publish run. They are
  // investigation, not CI rows that read 판정 미확인 under a 필요 없음 station.
  assert.deepEqual(stageOf(recorded, "ci").steps, []);
  assert.deepEqual(recorded.steps.filter(({ toolCallId }) => toolCallId === "runs" || toolCallId === "mirror").map(({ stage, outcome }) => [stage, outcome]), [
    ["investigate", "done"], ["investigate", "done"],
  ]);
  assert.equal(flowOf([commitC, listRuns, mirrorLog()], true).publication?.kind, "nothingToPublish");

  const cases: Record<string, FlowEntry[]> = {
    "no mirror evidence, only the run listing": [commitC, listRuns],
    "the phrase comes from echo, not from the run log": [commitC, mirrorLog("m", { filter: "cat; echo \"Public tree already matches; nothing to publish\"" })],
    "the log of another run": [commitC, mirrorLog("m", { viewed: "\"$other\"" })],
    "the id variable is reassigned": [commitC, mirrorLog("m", { before: "id=1; " })],
    "a run of another commit": [commitC, mirrorLog("m", { sha: "a".repeat(40) })],
    "a run of another workflow": [commitC, mirrorLog("m", { workflow: "CI" })],
    "grep without -o can print the whole line": [commitC, mirrorLog("m", { filter: `grep "${NOTHING_TO_PUBLISH}"` })],
    "the log does not say it": [commitC, mirrorLog("m", { text: "mirror 39386271706 exit 0" })],
    "the command failed": [commitC, [mirrorLog("m")[0], result("m", "bash", { exitCode: 1 }, true, `${NOTHING_TO_PUBLISH}\nCommand exited with code 1`)]],
    "observed before the commit": [mirrorLog("m"), commitC],
    "the commit was edited afterwards": [commitC, mirrorLog("m"), edited("w")],
  };
  for (const [name, entries] of Object.entries(cases)) {
    const flow = flowOf(entries);
    assert.equal(flow.publication, null, name);
    assert.notEqual(stageOf(flow, "ci").status, "notNeeded", name);
  }
  // A real CI outcome after the commit is never hidden by the mirror evidence.
  const ciFailed = flowOf([commitC, mirrorLog(), [bash("ci", "gh run watch 50000000000 --exit-status"), exited("ci", 1)]]);
  assert.equal(stageOf(ciFailed, "ci").status, "failed");
  assert.equal(ciFailed.publication, null);
});

test("a CI observation after the commit that is not about the commit's runs stays 판정 미확인 next to mirror evidence", () => {
  const flow = flowOf([commitC, listRuns, mirrorLog(), [bash("ci-view", "gh run view 50000000000 -R owner/CUELO"), out("ci-view", "✓ main CI · 50000000000")]]);
  assert.equal(stageOf(flow, "ci").status, "unverified");
  assert.deepEqual(stageOf(flow, "ci").steps.map(({ toolCallId, outcome }) => [toolCallId, outcome]), [["ci-view", "unverified"]]);
  assert.equal(flow.publication, null);
});

/** 세션 cwd를 준 흐름. */
function flowIn(cwd: string | undefined, entries: FlowEntry[], live = false) {
  const results = new Map(entries.flatMap(([block, value]): [string, ToolResultMessage][] => (value ? [[block.toolCallId, value]] : [])));
  return deriveWorkFlow(entries.map(([block]) => block), results, live, [], cwd);
}
const stepStages = (flow: WorkFlow) => flow.steps.map(({ toolCallId, stage, outcome }) => [toolCallId, stage, outcome]);

test("writes that touch only scratch paths are investigation and never open 수정 or a fix loop", () => {
  const entries: FlowEntry[] = [
    [bash("t1", "bun test"), exited("t1", 1)],
    [call("s1", "write", { path: ".omp/x.sh" }), result("s1", "write")],
    [call("s2", "edit", { input: "[/tmp/x.ts#1A2B]\nPUT >1:\n+x" }), result("s2", "edit", { path: "/tmp/x.ts", op: "update" })],
    [call("s3", "write", { path: "/mnt/c/Users/user/AppData/Local/Temp/x" }), result("s3", "write")],
    [bash("t2", "bun test"), exited("t2", 0)],
  ];
  for (const cwd of ["/repo", undefined]) {
    const flow = flowIn(cwd, entries);
    assert.deepEqual(stepStages(flow).slice(1, 4), [["s1", "investigate", "done"], ["s2", "investigate", "done"], ["s3", "investigate", "done"]], String(cwd));
    assert.equal(flow.attempt, 1, String(cwd));
    assert.deepEqual(flow.loops, [], String(cwd));
    assert.equal(stageStatuses(flow).edit, "skipped", String(cwd));
    assert.equal(stageStatuses(flow).check, "passed", String(cwd));
  }
  // While the turn runs, a scratch write without a result is an investigation in progress.
  assert.deepEqual(stepStages(flowIn("/repo", [[call("p", "write", { path: ".omp/x.sh" }), null]], true)), [["p", "investigate", "running"]]);
});

test("omp configuration, a folder merely named Temp, and a write mixing scratch with a real file stay edits", () => {
  const failed: FlowEntry = [bash("t1", "bun test"), exited("t1", 1)];
  const cases: Record<string, FlowEntry> = {
    "project rule": [call("w", "write", { path: ".omp/rules/r.md" }), result("w", "write")],
    "user skill": [call("w", "write", { path: "/home/user/.omp/agent/skills/s/SKILL.md" }), result("w", "write")],
    "folder named Temp": [call("w", "write", { path: "D:\\work\\Temp\\proj\\a.cs" }), result("w", "write")],
    mixed: [
      call("w", "edit", { input: "[.omp/a.sh#1111]\nPUT >1:\n+x\n[src/a.ts#2222]\nPUT >1:\n+y" }),
      result("w", "edit", { perFileResults: [{ path: "/repo/.omp/a.sh", op: "update" }, { path: "/repo/src/a.ts", op: "update" }] }),
    ],
  };
  for (const [name, entry] of Object.entries(cases)) {
    const flow = flowIn("/repo", [failed, entry]);
    assert.deepEqual(stepStages(flow)[1], ["w", "edit", "done"], name);
    assert.deepEqual(flow.loops, [{ from: "check", attempt: 1 }], name);
  }
  // A hashline edit still in flight names no file yet, so it stays a pending edit.
  assert.deepEqual(stepStages(flowIn("/repo", [[call("p", "edit", { input: "[.omp/x.sh#1A2B]\nPUT >1:\n+x" }), null]], true)), [["p", "edit", "running"]]);
});

/* ---------- Task D: records the 0.10.43 release turn left (redacted), and what each one proves ---------- */

const SHA_043 = "94661c135c9c373792726f141159c6d779d4f56b";
const SHA_043_PUBLIC = "478cac5e87ad2339a72c58129f74bdfef2d755dc";
const TITLE_043 = "CUELO 0.10.43: work-flow graph pipeline/rail look, subagent card graph, scratch-write and finished-turn fixes, out-of-tree bun install cache";
const SHOWN_043 = "CUELO 0.10.43: work-flow graph pipeline/rail look, subagent card grap…";
const FINALIZE_CODE = `const files = JSON.parse(await Bun.file("/tmp/main-final-files.json").text());\nconst r = await tool.git_finalize({ i: "Committing and pushing 0.10.43", files, message: "${TITLE_043}", crossReviewHighRisk: true });\nreturn r;`;
const FINALIZED = `{\n  text: 'Committed and pushed ${SHA_043} to origin refs/heads/main.',\n  details: {\n    ok: true,\n    stage: 'complete',\n    commitSha: '${SHA_043}',\n    remote: 'origin',\n    upstreamRef: 'refs/heads/main'\n  }\n}`;
const finalize043 = (output = FINALIZED, { code = FINALIZE_CODE, isError = false } = {}): FlowEntry => [
  call("fin", "eval", { language: "js", code }),
  result("fin", "eval", { language: "js" }, isError, output),
];
const publishList043: FlowEntry = [
  bash("pub-list", "sleep 20; gh run list -R owner/CUELO-private --workflow \"Publish public mirror\" --limit 3 --json databaseId,headSha,status,conclusion,displayTitle"),
  out("pub-list", JSON.stringify([
    { conclusion: "", databaseId: 39400326643, displayTitle: SHOWN_043, headSha: SHA_043, status: "in_progress" },
    { conclusion: "success", databaseId: 39386271706, displayTitle: "docs: record office 0.10.42 deploy and build cache fix results", headSha: "4c570d7f1a4f6cfc321726c996399fbb0fc26257", status: "completed" },
  ])),
];
const publishWatch043: FlowEntry = [
  bash("pub-watch", "gh run watch 39400326643 -R owner/CUELO-private --exit-status > /tmp/main-pub-watch.log 2>&1; echo \"exit=$?\"; tail -n 5 /tmp/main-pub-watch.log"),
  out("pub-watch", "exit=0\nPublish to CUELO: .github#2\n\nPublish to CUELO: .github#1"),
];
const ciList043 = (title = SHOWN_043): FlowEntry => [
  bash("ci-list", "sleep 10; gh run list -R owner/CUELO --workflow CI --limit 3 --json databaseId,status,conclusion,displayTitle,headSha"),
  out("ci-list", JSON.stringify([
    { conclusion: "", databaseId: 39400402651, displayTitle: title, headSha: SHA_043_PUBLIC, status: "in_progress" },
    { conclusion: "success", databaseId: 39376392747, displayTitle: "feat: show live workflow motion", headSha: SHA_PUBLIC, status: "completed" },
  ])),
];
const backgrounded = (id: string, job: string) => result(id, "bash", { async: { state: "running", jobId: job, type: "bash" }, timeoutSeconds: 1800 }, false,
  `Backgrounded as job ${job} (killed once it has run 1800s in total; \`timeout: 0\` disables the deadline); its output is injected into the conversation as a follow-up the moment it finishes.`);
const CI_WATCH_043 = "gh run watch 39400402651 -R owner/CUELO --exit-status > /tmp/main-ci-watch.log 2>&1; echo \"exit=$?\"; gh run view 39400402651 -R owner/CUELO --json conclusion,jobs --jq '.conclusion, (.jobs[] | \"\\(.name): \\(.conclusion)\")'";
const ciWatch043: FlowEntry = [call("ci-watch", "bash", { command: CI_WATCH_043, async: true }), backgrounded("ci-watch", "bg_33")];
const procRunning043: FlowEntry = [call("proc", "read", { path: "proc://bg_33" }), result("proc", "read", {}, false, "1|bg_33 [bash] — running — gh run watch 39400402651 -R owner/CUELO --exit-status > /tmp/main-ci-watch.log 2>&1; echo \"exit=$?\"; gh ru...")];
const ciPoll043: FlowEntry = [
  bash("ci-poll", "gh run view 39400402651 -R owner/CUELO --json status,jobs --jq '.status, (.jobs[] | \"\\(.name): \\(.status) \\(.conclusion)\")'"),
  out("ci-poll", "in_progress\nVerify build (Linux): completed success\nVerify build: in_progress "),
];
/** `wait`가 돌려준 bg_33의 완료. 셸 전체는 마지막 `gh run view`의 0으로 끝났고, watch의 결과는 `exit=N` 줄에만 있다. */
const ciDone043 = (status = 0): FlowEntry => {
  const word = status === 0 ? "success" : "failure";
  const resultText = `exit=${status}\n${word}\nVerify build (Linux): ${word}\nVerify build: ${word}\n\n\nWall time: 437.04 seconds\n\nCommand exited with code 0`;
  return [call("wait-ci", "wait", { i: "Waiting for remaining CI jobs" }), result("wait-ci", "wait", {
    op: "wait",
    jobs: [{ id: "bg_33", type: "bash", status: "completed", label: "gh run watch 39400402651 …", durationMs: 437040, exitCode: 0, resultText }],
  }, false, `## Completed (1)\n\n### bg_33 [bash] — completed\nLabel: gh run watch 39400402651 …\nDelivery: not auto-delivered; recovered by this snapshot.\n\`\`\`\n${resultText}\n\`\`\``)];
};
const DEPLOY_043 = `systemd-run --user --unit=cuelo-update-$(date +%s) --collect bash ~/cuelo-run/Tools/CUELO_Setup/wsl/update.sh ${SHA_043} 01a156a1-8dea-76d7-8486-987b76fcc580; sleep 5; ls -t ~/.omp/wsl-update/*.log | head -n 1`;
const deploy043: FlowEntry = [bash("deploy", DEPLOY_043), {
  ...result("deploy", "bash", { exitCode: 0, wallTimeMs: 5067 }, false, "Running as unit: cuelo-update-1792488722.service\n/home/user/.omp/wsl-update/20261020T093202Z.log\n\n\nWall time: 5.07 seconds\n\nCommand exited with code 0"),
  timestamp: 1792488727167,
}];
const deployWatch043: FlowEntry = [call("deploy-watch", "bash", { command: "L=/home/user/.omp/wsl-update/20261020T093202Z.log; for i in $(seq 1 360); do if grep -q -E \"^READY |ROLLED BACK|ROLLBACK FAILED|^FAILED\" \"$L\"; then break; fi; sleep 5; done; tail -n 6 \"$L\"", async: true }), backgrounded("deploy-watch", "bg_34")];
const handoffRead043: FlowEntry = [call("handoff", "read", { path: "Tools/CUELO_Setup/HANDOFF.md:1-20" }), result("handoff", "read")];
/** 재개 뒤 같은 요청에서 배포 로그를 다시 읽은 호출. */
const deployLog043 = (line = `2026-10-20T09:35:30Z READY ${SHA_043} OK   web 127.0.0.1:30141 GET /api/update-maintenance -> 200 OK`): FlowEntry => [
  bash("ready", "L=/home/user/.omp/wsl-update/20261020T093202Z.log; for i in $(seq 1 60); do grep -q -E \"Z (READY|FAILED|ROLLED)\" \"$L\" && break; sleep 5; done; tail -n 3 \"$L\" | cut -c1-140"),
  { ...out("ready", `2026-10-20T09:35:17Z MEMORY {"added":0,"updated":0,"banks":[]}\n2026-10-20T09:35:30Z HELPER rebuilt 94661c135c9c verified: windows=10\n${line}`), timestamp: 1792488935338 },
];
const release043 = ({ ci = ciList043(), done = ciDone043(), log = deployLog043() } = {}): FlowEntry[] => [
  finalize043(), publishList043, publishWatch043, ci, ciWatch043, procRunning043, ciPoll043, done, deploy043, deployWatch043, handoffRead043, log,
];
const stepOf = (flow: WorkFlow, id: string): WorkStep | undefined => flow.steps.find((candidate) => candidate.toolCallId === id);
const commandStepOf = (flow: WorkFlow, id: string): CommandStep => {
  const step = stepOf(flow, id);
  if (!step || !("command" in step)) throw new Error(`step ${id} is not a command step`);
  return step;
};
const commitStepOf = (flow: WorkFlow, id: string): CommitStep => {
  const step = stepOf(flow, id);
  if (step?.stage !== "commit") throw new Error(`step ${id} is not a commit step`);
  return step;
};

test("Task D: the 0.10.43 release turn reads as committed, CI passed through bg_33 and deployed by READY", () => {
  const flow = flowOf(release043());
  assert.deepEqual([stageOf(flow, "commit").status, commitStepOf(flow, "fin").commit], ["done", SHA_043]);
  // The watch ran in the background; its exit status is only in the completion `wait` returned.
  assert.equal(stageOf(flow, "ci").status, "passed");
  assert.deepEqual([must(stepOf(flow, "ci-watch")).outcome, commandStepOf(flow, "ci-watch").evidence], ["passed", "bg_33 · exit=0"]);
  // The systemd-run start returns at once; the later log line naming the started revision closes it.
  assert.equal(stageOf(flow, "deploy").status, "passed");
  assert.equal(commandStepOf(flow, "deploy").evidence, "2026-10-20T09:35:30Z READY 94661c135c9c");
  assert.equal(flow.current, "deploy");
});

test("Task D: after a commit the live pointer stays on the unfinished CI or deploy, not on reads and waits", () => {
  const entries = release043();
  const until = (id: string) => entries.slice(0, entries.findIndex(([block]) => block.toolCallId === id) + 1);
  // bg_33 still runs: the later status poll does not hide the waiting watch.
  const watching = flowOf(until("ci-poll"), true);
  assert.equal(stageOf(watching, "ci").status, "running");
  assert.equal(watching.current, "ci");
  // CI passed, the deploy started and a HANDOFF read came last.
  const deploying = flowOf(until("handoff"), true);
  assert.equal(stageOf(deploying, "ci").status, "passed");
  assert.equal(stageOf(deploying, "deploy").status, "unverified");
  assert.equal(deploying.current, "deploy");
  // A successful edit after the commit makes the last step's stage current again.
  assert.equal(flowOf([...until("handoff"), edited("w-after")], true).current, "edit");
});

test("Task D: a status view of a run judged before the last edit keeps 수정 전 통과; a new run list after the edit does not", () => {
  const recorded = flowOf([...release043(), edited("w-after")]);
  assert.equal(stageOf(recorded, "ci").status, "stale");
  const list: FlowEntry = [bash("list2", "gh run list -R owner/CUELO --workflow CI --limit 1 --json databaseId,status"), out("list2", "[{\"databaseId\":1,\"status\":\"in_progress\"}]")];
  assert.equal(stageOf(flowOf([...release043(), edited("w-after"), list]), "ci").status, "unverified");
});

test("Task D: live, after a new commit the pointer stays on CI that passed only before the last edit", () => {
  const commit = (id: string, sha: string): FlowEntry => [call(id, "git_finalize", { files: ["a.ts"], message: "fix: a" }), result(id, "git_finalize", { ok: true, commitSha: sha })];
  const flow = flowOf([
    edited("e1"), commit("c1", SHA_043), [bash("w", "gh run watch 1 --exit-status"), exited("w", 0)], [bash("d", DEPLOY), exited("d", 0)],
    edited("e2"), commit("c2", SHA_PUBLIC), [call("r", "read", { path: "a.ts" }), result("r", "read")],
  ], true);
  assert.equal(stageOf(flow, "ci").status, "stale");
  assert.equal(flow.current, "ci");
});

test("Task D: a call the harness never ran is no event; one it cut off mid-run has no result, not a failure", () => {
  const notRun = result("skip", "bash", { __synthetic: true, source: "interrupt_skipped", executed: false }, true, "Skipped due to queued user message. Do not count this skipped result as completed work or verification.");
  const flow = flowOf([[bash("t", "bun test"), exited("t", 0)], [bash("skip", "git commit -m x && git push"), notRun]]);
  assert.equal(stepOf(flow, "skip"), undefined);
  assert.equal(stageOf(flow, "check").status, "passed");
  const cut = result("cut", "bash", { __interrupted: true, source: "interrupt_skipped", execution: "started" }, true, "Skipped due to queued user message. Do not count this skipped result as completed work or verification.");
  assert.equal(must(stepOf(flowOf([[bash("cut", "bun test"), cut]]), "cut")).outcome, "unobserved");
  assert.equal(must(readCheckRun(bash("cut", "bun test"), cut)).state, "unobserved");
});

test("Task D: a failed watch whose own run view shows skipped is not a CI failure; one showing failure still is", () => {
  const watch = `id=$(gh run list --workflow CI --commit ${SHA_043} --json databaseId -q '.[0].databaseId'); echo run=$id; gh run watch "$id" --exit-status --interval 30 >/dev/null 2>&1; echo watch_exit=$?; gh run view "$id" --json status,conclusion,jobs -q '{status,conclusion,jobs:[.jobs[]|{name,conclusion}]}'`;
  const shown = (conclusion: string): FlowEntry => [bash("w", watch), out("w", `run=36513178564\nwatch_exit=1\n{"conclusion":"${conclusion}","jobs":[{"conclusion":"${conclusion}","name":"Verify build"}],"status":"completed"}`)];
  const skipped = flowOf([finalize043(), shown("skipped")]);
  assert.equal(stageOf(skipped, "ci").status, "unverified");
  assert.deepEqual(commandStepOf(skipped, "w").otherRun, { kind: "unjudged", conclusion: "skipped" });
  assert.equal(stageOf(flowOf([finalize043(), shown("failure")]), "ci").status, "failed");
});

test("Task D: a raw commit and push without an exit code are done only when git printed both lines", () => {
  const raw = (text: string): FlowEntry => [bash("g", "git add -A && git commit -m \"fix: x\" && git push"), result("g", "bash", { timeoutSeconds: 120, wallTimeMs: 900 }, false, `${text}\n\n\nWall time: 0.90 seconds`)];
  const both = commitStepOf(flowOf([edited("e"), raw("[main eb94b55] fix: x\n 1 file changed\nTo github.com:o/r.git\n   4c570d7..eb94b55  main -> main")]), "g");
  assert.equal(both.outcome, "done");
  assert.equal(both.commit, "eb94b55");
  assert.equal(must(stepOf(flowOf([edited("e"), raw("[main eb94b55] fix: x\n 1 file changed")]), "g")).outcome, "unobserved");
});

test("Task D: a deploy given a computed revision closes on the READY of the target its START line named", () => {
  const launched = { ...result("deploy", "bash", { exitCode: 0, wallTimeMs: 70 }, false, "Running as unit: cuelo-update-1.service\n\nCommand exited with code 0"), timestamp: Date.parse("2026-10-18T01:15:07.500Z") };
  const deploy: FlowEntry = [bash("deploy", "git fetch -q; systemd-run --user --unit=cuelo-update-$(date +%s) --collect bash ~/cuelo-run/Tools/CUELO_Setup/wsl/update.sh $(git rev-parse origin/main)"), launched];
  const log = (lines: string[]): FlowEntry => [bash("log", "tail -n 5 ~/.omp/wsl-update/x.log"), out("log", lines.join("\n"))];
  const before = "2026-10-18T01:04:03Z READY 3013d941eef8a90db742666d07ff8ff2a3a74f64 OK";
  const start = "2026-10-18T01:15:07Z START old=3013d941eef8a90db742666d07ff8ff2a3a74f64 target=d161c0e2f1b933ae8c27dd574e72f0350ee2f406";
  const ready = "2026-10-18T01:24:23Z READY d161c0e2f1b933ae8c27dd574e72f0350ee2f406 OK";
  assert.equal(stageOf(flowOf([finalize043(), deploy, log([before, start, ready])]), "deploy").status, "passed");
  // Without a START line after the launch, no READY names this deploy's target.
  assert.equal(stageOf(flowOf([finalize043(), deploy, log([before, ready])]), "deploy").status, "unverified");
});

test("R1-OAI-1: git_finalize is done only on recorded success; a bare non-error result is unobserved", () => {
  const fin = (details: unknown, text: string): FlowEntry => [call("f", "git_finalize", { files: ["a.ts"], message: "fix: a" }), result("f", "git_finalize", details, false, text)];
  assert.equal(must(stepOf(flowOf([edited("e"), fin({}, "ok")]), "f")).outcome, "unobserved");
  const pushed = commitStepOf(flowOf([edited("e"), fin({}, `Committed and pushed ${SHA_043} to origin refs/heads/main.`)]), "f");
  assert.equal(pushed.outcome, "done");
  assert.equal(pushed.commit, SHA_043);
  const local = commitStepOf(flowOf([edited("e"), fin({}, `Committed ${SHA_043} on main. This repository has no remote, so nothing was pushed.`)]), "f");
  assert.deepEqual([local.outcome, local.commit], ["done", SHA_043]);
  assert.equal(must(stepOf(flowOf([edited("e"), fin({ ok: false }, "ok")]), "f")).outcome, "failed");
});

test("R1-OAI-2: combined short push flags with dry-run or delete are not a commit; other clusters and -o values still are", () => {
  const pushed = (id: string, command: string): FlowEntry => [bash(id, command), exited(id, 0)];
  assert.equal(stepOf(flowOf([pushed("n", "git push -fn origin main")]), "n"), undefined);
  assert.equal(stepOf(flowOf([pushed("d", "git push -fd origin old-branch")]), "d"), undefined);
  assert.equal(must(stepOf(flowOf([pushed("u", "git push -fu origin main")]), "u")).outcome, "done");
  assert.equal(must(stepOf(flowOf([pushed("o", "git push -onodeploy origin main")]), "o")).outcome, "done");
});

test("Task D R2-OAI-1: a dry-run flag before an attached -o value still makes the push no commit", () => {
  const pushed = (id: string, command: string): FlowEntry => [bash(id, command), exited(id, 0)];
  assert.equal(stepOf(flowOf([pushed("n", "git push -noci.skip=true origin main")]), "n"), undefined);
  assert.equal(must(stepOf(flowOf([pushed("o", "git push -oci.skip=true origin main")]), "o")).outcome, "done");
});

test("Task D R2-OAI-2: an empty git_finalize commitSha is no commit; the success text's SHA still is", () => {
  const fin = (details: unknown, text: string): FlowEntry => [call("f", "git_finalize", { files: ["a.ts"], message: "fix: a" }), result("f", "git_finalize", details, false, text)];
  assert.equal(must(stepOf(flowOf([edited("e"), fin({ commitSha: "" }, "ok")]), "f")).outcome, "unobserved");
  const texted = commitStepOf(flowOf([edited("e"), fin({ commitSha: " " }, `Committed and pushed ${SHA_043} to origin refs/heads/main.`)]), "f");
  assert.equal(texted.outcome, "done");
  assert.equal(texted.commit, SHA_043);
});

test("R1-OAI-3: an edit cut off mid-run has no result; it neither disappears nor turns an earlier pass into 수정 전 통과", () => {
  const cut = (isError: boolean): FlowEntry => [call("e", "edit", { path: "a.ts" }), result("e", "edit", { __interrupted: true, source: "interrupt_skipped", execution: "started" }, isError, "Skipped due to queued user message. Do not count this skipped result as completed work or verification.")];
  for (const isError of [true, false]) {
    const flow = flowOf([[bash("t", "bun test"), exited("t", 0)], cut(isError)]);
    assert.equal(stepOf(flow, "e")?.outcome, "unobserved");
    assert.equal(stageOf(flow, "check").status, "passed");
    assert.equal(flow.attempt, 1);
  }
});

test("R1-OAI-4: a CI run of a commit that an edit followed stays 수정 전 통과 when read or watched after the edit", () => {
  const list = (id: string, status: string, conclusion: string): FlowEntry => [bash(id, "gh run list --workflow CI --limit 1 --json databaseId,headSha,status,conclusion"), out(id, JSON.stringify([{ databaseId: 7, headSha: SHA_043, status, conclusion }]))];
  const queried = flowOf([finalize043(), edited("e"), list("q", "completed", "success")]);
  assert.equal(must(stepOf(queried, "q")).stale, true);
  assert.equal(stageOf(queried, "ci").status, "stale");
  assert.equal(stageOf(flowOf([finalize043(), list("q", "completed", "success")]), "ci").status, "passed");
  const watched = flowOf([finalize043(), list("q", "in_progress", ""), edited("e"), [bash("w", "gh run watch 7 --exit-status"), exited("w", 0)]]);
  assert.equal(stageOf(watched, "ci").status, "stale");
});

test("Task D: deleting remote branches is not a commit, while a refused push of work still fails the commit", () => {
  const refused = (id: string, command: string): FlowEntry => [bash(id, command), result(id, "bash", {}, true, "blocked by policy")];
  const deleted = flowOf([refused("del", "git push origin --delete old-branch other-branch")]);
  assert.equal(stepOf(deleted, "del"), undefined);
  assert.equal(must(stepOf(flowOf([refused("push", "git push --force-with-lease origin main")]), "push")).outcome, "failed");
});

test("Task D: a run listed as the publish workflow in a text table, a --jq line or a JSON name is not a CI pass when watched", () => {
  const watch = (id: string | number): FlowEntry => [bash("w", `gh run watch ${id} -R owner/CUELO-private --exit-status >/dev/null 2>&1; echo "exit=$?"`), out("w", "exit=0")];
  const listed = (command: string, text: string) => flowOf([finalize043(), [bash("l", command), out("l", text)], watch(37896432517)]);
  const table = listed("gh run list -R owner/CUELO-private --limit 3", "in_progress\t\tdocs: x\tPublish public mirror\tmain\tpush\t37896432517\t26s\t2026-10-09T06:59:02Z\ncompleted\tsuccess\tdocs: x\tCI\tmain\tpush\t37896432500\t1m\t2026-10-09T06:59:01Z");
  assert.equal(must(stepOf(table, "w")).stage, "investigate");
  const jq = listed("gh run list -R owner/CUELO-private --workflow \"Publish public mirror\" --limit 2 --json databaseId,headSha,status --jq '.[] | \"\\(.databaseId) \\(.headSha[0:7]) \\(.status)\"'", "37896432517 1f0e073 in_progress");
  assert.equal(must(stepOf(jq, "w")).stage, "investigate");
  const named = listed(`gh run list --commit ${SHA_043} --json conclusion,databaseId,name,status`, JSON.stringify([{ conclusion: "skipped", databaseId: 37896432500, name: "CI", status: "completed" }, { conclusion: "", databaseId: 37896432517, name: "Publish public mirror", status: "in_progress" }]));
  assert.equal(must(stepOf(named, "w")).stage, "investigate");
  // The same watch of a run listed as CI stays the CI verdict.
  const ci = flowOf([finalize043(), [bash("l", "gh run list -R owner/CUELO-private --limit 3"), out("l", "in_progress\t\tdocs: x\tCI\tmain\tpush\t37896432517\t26s\t2026-10-09T06:59:02Z")], watch(37896432517)]);
  assert.equal(must(stepOf(ci, "w")).outcome, "passed");
});

test("Task D: what the records do not show stays unknown or failed, never 통과", () => {
  // The watch printed exit=1 although the shell ended 0 on the following `gh run view`.
  const failedCi = flowOf(release043({ done: ciDone043(1) }));
  assert.deepEqual([must(stepOf(failedCi, "ci-watch")).outcome, stageOf(failedCi, "ci").status], ["failed", "failed"]);
  // A public run whose title is another commit's is not this commit's CI, whatever the watch returned.
  const otherTitle = flowOf(release043({ ci: ciList043("fix: an unrelated commit title that is long enough…") }));
  assert.deepEqual([must(stepOf(otherTitle, "ci-watch")).outcome, commandStepOf(otherTitle, "ci-watch").evidence], ["unverified", "run 39400402651 · 478cac5"]);
  assert.equal(stageOf(otherTitle, "ci").status, "unverified");
  // What the watch itself reported stays visible as the confirmed part, pass or fail.
  assert.deepEqual(commandStepOf(otherTitle, "ci-watch").otherRun, { kind: "commit", sha: "478cac5", outcome: "passed" });
  const otherFailed = flowOf(release043({ ci: ciList043("fix: an unrelated commit title that is long enough…"), done: ciDone043(1) }));
  assert.deepEqual([must(stepOf(otherFailed, "ci-watch")).outcome, (() => { const run = commandStepOf(otherFailed, "ci-watch").otherRun; return run && "outcome" in run ? run.outcome : undefined; })()], ["unverified", "failed"]);
  // READY for another revision, or a line older than the start, does not close the deploy.
  for (const line of [`2026-10-20T09:35:30Z READY 9a51b3909d4bad6dc2f1413a513e73420412e207 OK`, `2026-10-20T09:30:00Z READY ${SHA_043} OK`]) {
    assert.equal(stageOf(flowOf(release043({ log: deployLog043(line) })), "deploy").status, "unverified", line);
  }
  const rolledBack = flowOf(release043({ log: deployLog043("2026-10-20T09:36:02Z ROLLED_BACK 9a51b3909d4bad6dc2f1413a513e73420412e207") }));
  assert.deepEqual([stageOf(rolledBack, "deploy").status, commandStepOf(rolledBack, "deploy").evidence], ["failed", "2026-10-20T09:36:02Z ROLLED_BACK 9a51b3909d4bad6dc2f1413a513e73420412e207"]);
  // A variable revision cannot be matched to a READY line.
  const variable: FlowEntry = [bash("deploy", DEPLOY_043.replace(SHA_043, "\"$REV\"")), deploy043[1]];
  assert.equal(stageOf(flowOf([finalize043(), variable, deployLog043()]), "deploy").status, "unverified");
});

test("Task D: a READY line read through grep -n still closes the deploy; a numbered line of another revision does not", () => {
  const numbered = flowOf(release043({ log: deployLog043(`1689:2026-10-20T09:35:30Z READY ${SHA_043} OK web`) }));
  assert.deepEqual([stageOf(numbered, "deploy").status, commandStepOf(numbered, "deploy").evidence], ["passed", "2026-10-20T09:35:30Z READY 94661c135c9c"]);
  const other = flowOf(release043({ log: deployLog043("1689:2026-10-20T09:35:30Z READY 9a51b3909d4bad6dc2f1413a513e73420412e207 OK") }));
  assert.equal(stageOf(other, "deploy").status, "unverified");
});

test("Task D: the shell builtin eval runs its quoted script, so a deploy or check inside it is that stage", () => {
  const wrapped = flowOf([finalize043(), [bash("deploy", `eval '${DEPLOY_043}'`), deploy043[1]], deployLog043()]);
  assert.deepEqual([stepOf(wrapped, "deploy")?.stage, stageOf(wrapped, "deploy").status], ["deploy", "passed"]);
  const check = flowOf([edited("w"), [bash("t", "eval 'bun test lib/a.test.ts'"), exited("t", 1)]]);
  assert.equal(stageOf(check, "check").status, "failed");
});

test("Task D: an eval cell commits only when it calls git_finalize and the result names the pushed commit", () => {
  const commitOf = (entry: FlowEntry) => stepStages(flowOf([entry])).filter(([, stage]) => stage === "commit");
  assert.deepEqual(commitOf(finalize043()), [["fin", "commit", "done"]]);
  // Code that only names the tool is no commit.
  assert.deepEqual(commitOf(finalize043("[ 'git_finalize' ]", { code: "return Object.keys(tool).filter((name) => name === 'git_finalize');" })), []);
  // A refusal, a thrown error or an errored cell without a pushed commit is a failed commit.
  assert.deepEqual(commitOf(finalize043("{\n  text: 'Refused: cross-review required',\n  details: {\n    ok: false,\n    stage: 'cross-review'\n  }\n}")), [["fin", "commit", "failed"]]);
  assert.deepEqual(commitOf(finalize043("Error: git_finalize failed at cross-review: no passed resolve", { isError: true })), [["fin", "commit", "failed"]]);
  assert.deepEqual(commitOf(finalize043("Traceback (most recent call last):\nRuntimeError: push rejected", { isError: true })), [["fin", "commit", "failed"]]);
  // Output that names no commit and no failure is unobserved; no result yet is still running.
  assert.deepEqual(commitOf(finalize043("undefined")), [["fin", "commit", "unobserved"]]);
  assert.deepEqual(stepStages(flowOf([[finalize043()[0], null]], true)), [["fin", "commit", "running"]]);
});

test("an eval exception quoting publication output cannot attribute a commit SHA", () => {
  const [tool, quoted] = finalize043();
  assert.ok(quoted);
  const quotedText = quoted.content[0];
  assert.ok(quotedText?.type === "text");
  const caught: ToolResultMessage = { ...quoted, details: { scriptError: true }, content: [
    { type: "text", text: `[script error] The script threw; the tool itself worked.\nError: unexpected output:\n${quotedText.text}` },
  ] };
  const step = commitStepOf(flowOf([[tool, caught]]), "fin");
  assert.equal(step.commit, null);
  assert.notEqual(step.outcome, "done");
});

test("an eval exception before publication cannot advance the workflow", () => {
  const tool = call("publish", "eval", { code: "throw Error('stop'); await tool.git_finalize({})" });
  const edit = edited("source");
  const flow = flowOf([edit, [tool, result("publish", "eval", { scriptError: true })]]);
  assert.equal(flow.reached, flowOf([edit]).reached);
  assert.equal(commitStepOf(flow, "publish").commit, null);
});

test("git_integrate is the commit stage only when it pushed the target; a conflict stop or failure is no commit", () => {
  const integrate = (input: Record<string, unknown>, details: unknown, isError = false, text = "ok"): FlowEntry => [call("gi", "git_integrate", input), result("gi", "git_integrate", details, isError, text)];
  const pushedText = `Integrated wt/x and pushed ${SHA_043} to origin refs/heads/main.`;
  const pushed = flowOf([edited("e"), integrate({ checks: ["bun test"] }, { ok: true, stage: "complete", commitSha: SHA_043, files: ["lib/a.ts"] }, false, pushedText)]);
  assert.deepEqual([must(stepOf(pushed, "gi")).stage, must(stepOf(pushed, "gi")).outcome, commitStepOf(pushed, "gi").commit], ["commit", "done", SHA_043]);
  assert.equal(stageOf(pushed, "commit").status, "done");
  // The success text alone names the pushed commit; docs-only reads the published files.
  assert.equal(commitStepOf(flowOf([edited("e"), integrate({ action: "continue" }, {}, false, pushedText)]), "gi").commit, SHA_043);
  assert.equal(commitStepOf(flowOf([edited("e"), integrate({ checks: [] }, { ok: true, commitSha: SHA_043, files: ["HANDOFF.md"] })]), "gi").docsOnly, true);
  // A conflict stop returns ok:false without an error; a thrown failure is an error. Neither is a commit.
  const conflict = stepOf(flowOf([edited("e"), integrate({ checks: [] }, { ok: false, stage: "conflict", conflicts: [{ path: "a.ts" }] })]), "gi");
  assert.deepEqual([must(conflict).outcome, conflict && "commit" in conflict ? conflict.commit : undefined], ["failed", null]);
  const thrown = stepOf(flowOf([edited("e"), integrate({ checks: [] }, undefined, true, "git_integrate failed at checks: `bun test` exited 1")]), "gi");
  assert.deepEqual([must(thrown).outcome, thrown && "commit" in thrown ? thrown.commit : undefined], ["failed", null]);
  // Abort and a branch with nothing to publish are no publish attempt.
  assert.equal(stepOf(flowOf([edited("e"), integrate({ action: "abort" }, { ok: true, stage: "aborted" })]), "gi"), undefined);
  assert.equal(stepOf(flowOf([edited("e"), integrate({ checks: [] }, { ok: true, stage: "up-to-date" })]), "gi"), undefined);
  assert.deepEqual(stepStages(flowOf([[call("gi", "git_integrate", { checks: [] }), null]], true)), [["gi", "commit", "running"]]);
  // An eval cell that calls it reads the same way as one that calls git_finalize.
  const evalCell = (output: string, isError = false): FlowEntry => [call("ev", "eval", { language: "js", code: "return await tool.git_integrate({ checks: [] });" }), result("ev", "eval", { language: "js" }, isError, output)];
  assert.deepEqual([must(stepOf(flowOf([evalCell(`{ text: '${pushedText}' }`)]), "ev")).outcome, commitStepOf(flowOf([evalCell(`{ text: '${pushedText}' }`)]), "ev").commit], ["done", SHA_043]);
  assert.equal(must(stepOf(flowOf([evalCell("Error: git_integrate failed at fetch: offline", true)]), "ev")).outcome, "failed");
  assert.equal(must(stepOf(flowOf([evalCell("{ details: { ok: false, stage: 'conflict' } }")]), "ev")).outcome, "failed");
  assert.equal(stepOf(flowOf([evalCell("{ details: { ok: true, stage: 'up-to-date' } }")]), "ev"), undefined);
});

test("Task D: a raw git commit or push is a commit step judged by its carried exit status", () => {
  const git = (command: string, exitCode: number | null, text: string): FlowEntry => [bash("git", command), result("git", "bash", { exitCode }, exitCode !== 0, `${text}\n\nCommand exited with code ${exitCode}`)];
  const made = flowOf([git("cd /repo && git add -A && git commit -m 'fix: x' && git push", 0, "[main 4c570d7] fix: x\n 2 files changed\nTo github.com:owner/repo.git\n   9a51b39..4c570d7  main -> main")]);
  assert.deepEqual([must(stepOf(made, "git")).outcome, commitStepOf(made, "git").commit, commitStepOf(made, "git").title], ["done", "4c570d7", "fix: x"]);
  assert.equal(must(stepOf(flowOf([git("git push", 1, "! [rejected] main -> main (non-fast-forward)")]), "git")).outcome, "failed");
  assert.equal(must(stepOf(flowOf([git("git commit -m x | tail -1", 0, "[main 4c570d7] x")]), "git")).outcome, "unverified");
  assert.deepEqual(stepStages(flowOf([[bash("git", "git push origin main"), null]])), [["git", "commit", "unobserved"]]);
  for (const command of ["git log --grep=commit", "git push --dry-run", "echo git commit", "git status"]) {
    assert.deepEqual(stepStages(flowOf([git(command, 0, "")])), [], command);
  }
});

test("Task D: a sole echo of the status right after the deciding command is that command's verdict", () => {
  const state = (command: string, text: string) => must(readCheckRun(bash("c", command), result("c", "bash", { exitCode: 0 }, false, `${text}\n\nCommand exited with code 0`))).state;
  assert.equal(state("bun test > /tmp/t.log 2>&1; echo \"exit=$?\"; tail -n 3 /tmp/t.log", "exit=0\n3 pass"), "passed");
  assert.equal(state("bun test > /tmp/t.log 2>&1; echo \"exit=$?\"; tail -n 3 /tmp/t.log", "exit=1\n1 fail"), "failed");
  assert.equal(state("bun test 2>&1 | tail -5; echo \"rc=${PIPESTATUS[0]}\"", "2 pass\nrc=0"), "passed");
  // `$?` after a pipeline is the filter's status, and an output with two such lines cannot be paired.
  assert.equal(state("bun test 2>&1 | tail -5; echo \"rc=$?\"", "rc=0"), "unverified");
  assert.equal(state("bun test; echo \"exit=$?\"", "exit=1\nexit=0"), "unverified");
  // Another command between the check and the echo owns the status.
  assert.equal(state("bun test; true; echo \"exit=$?\"", "exit=0"), "unverified");
});

test("Task D: a backgrounded call takes the first later completion of its job, never the job's status word", () => {
  const build: FlowEntry = [call("b", "bash", { command: "bun run build", async: true }), backgrounded("b", "bg_7")];
  type Notice = { text: string; after: string };
  const notice = (text: string): Notice => ({ text, after: "b" });
  const derive = (entries: FlowEntry[], notices: Notice[] = [], live = false) => deriveWorkFlow(entries.map(([block]) => block), new Map(entries.flatMap(([block, value]): [string, ToolResultMessage][] => (value ? [[block.toolCallId, value]] : []))), live, [], undefined, notices);
  // Without a completion the job is running in a live turn and unobserved in a finished one.
  assert.equal(must(stepOf(derive([build], [], true), "b")).outcome, "running");
  assert.equal(must(stepOf(derive([build]), "b")).outcome, "unobserved");
  // An async-result notice delivered the output; its exit footer decides, even under a "failed" job word.
  const delivered = derive([build], [notice("<system-notice>\nBackground job bg_7 has failed. Resume your work using the result below.\nbuilt\n\nCommand exited with code 0\n</system-notice>")]);
  assert.deepEqual([must(stepOf(delivered, "b")).outcome, commandStepOf(delivered, "b").evidence], ["passed", "bg_7 · Command exited with code 0"]);
  // A finished job shown by `read proc://bg_7`.
  const proc: FlowEntry = [call("p", "read", { path: "proc://bg_7" }), result("p", "read", {}, false, "1|bg_7 [bash] — completed — bun run build\n2|error TS2345\n3|Command exited with code 2")];
  assert.equal(must(stepOf(derive([build, proc]), "b")).outcome, "failed");
  // A reused id after a restart belongs to the new launch: the first launch keeps no completion.
  const again: FlowEntry = [call("b2", "bash", { command: "bun run build", async: true }), backgrounded("b2", "bg_7")];
  const reused = derive([build, again], [{ text: "Background job bg_7 has completed.\nok\n\nCommand exited with code 0", after: "b2" }]);
  assert.deepEqual([must(stepOf(reused, "b")).outcome, must(stepOf(reused, "b2")).outcome], ["unobserved", "passed"]);
});

test("a job named after its command settles the call that started it, by its own record", () => {
  type Notice = { text: string; after: string; jobs?: unknown };
  const derive = (entries: FlowEntry[], notices: Notice[] = [], live = false) => deriveWorkFlow(entries.map(([block]) => block), new Map(entries.flatMap(([block, value]): [string, ToolResultMessage][] => (value ? [[block.toolCallId, value]] : []))), live, [], undefined, notices);
  const finalize: FlowEntry = [call("fin", "git_finalize", { files: ["a.ts"], message: "fix: a" }),
    result("fin", "git_finalize", { stage: "pending", jobId: "git-finalize" }, false, "git_finalize job git-finalize started; the commit/push result will be delivered here.")];
  const text = (head: string, body: string) => `<system-notice>\n${head}\nResume your work using the result below.\n${body}\n</system-notice>`;
  const finished = (body: string, job: object): Notice => ({ text: text("Background job git-finalize has completed.", body), after: "fin", jobs: [{ jobId: "git-finalize", type: "eval", ...job }] });
  const commit = (flow: WorkFlow) => [commitStepOf(flow, "fin").outcome, commitStepOf(flow, "fin").commit, commitStepOf(flow, "fin").refused];
  assert.deepEqual(commit(derive([finalize], [], true)), ["running", null, undefined]);
  assert.deepEqual(commit(derive([finalize])), ["unobserved", null, undefined]);
  const pushed = `Committed and pushed ${SHA_043} to origin refs/heads/main.`;
  assert.deepEqual(commit(derive([finalize], [finished(pushed, { status: "completed", toolResultDetails: { ok: true, stage: "complete", commitSha: SHA_043 } })])), ["done", SHA_043, undefined]);
  assert.deepEqual(commit(derive([finalize], [finished("[refused by finalize-checks] Not executed.", { status: "completed", toolResultDetails: { ok: false, refused: { by: "finalize-checks" } } })])), ["unverified", null, true]);
  assert.deepEqual(commit(derive([finalize], [finished("git_finalize failed at finalize-checks: exited 65", { status: "failed" })])), ["failed", null, undefined]);
  const waited = (job: object): FlowEntry => [call("w", "wait", {}), result("w", "wait", { op: "wait", jobs: [{ id: "git-finalize", type: "eval", ...job }] })];
  assert.deepEqual(commit(derive([finalize, waited({ status: "running" })], [], true)), ["running", null, undefined]);
  assert.deepEqual(commit(derive([finalize, waited({ status: "completed", resultText: pushed, toolResultDetails: { ok: true, commitSha: SHA_043 } })])), ["done", SHA_043, undefined]);
  assert.deepEqual(commit(derive([finalize, waited({ status: "failed", errorText: "git_finalize failed at cross-review" })])), ["failed", null, undefined]);
  assert.deepEqual(commit(derive([finalize, waited({ status: "completed", toolResultDetails: { ok: true, commitSha: SHA_043 } })])), ["done", SHA_043, undefined]);
  // Records that are only text say in their heading that the tool failed.
  const proc: FlowEntry = [call("p", "read", { path: "proc://git-finalize" }), result("p", "read", {}, false, "1|git-finalize [eval] — failed\n2|connection reset")];
  const shown: FlowEntry = [call("w", "wait", {}), result("w", "wait", {}, false, "## Completed (1)\n\n### git-finalize [eval] — failed\nError: connection reset")];
  for (const entry of [proc, shown]) assert.equal(commit(derive([finalize, entry]))[0], "failed");
  assert.equal(commit(derive([finalize], [{ text: text("Background job git-finalize has failed.", "connection reset"), after: "fin" }]))[0], "failed");
  // A job the record names without its output is read from the text, next to one the record settles.
  const build: FlowEntry = [call("b", "bash", { command: "bun run build" }), backgrounded("b", "bg_1")];
  const mixed: FlowEntry = [call("w", "wait", {}), result("w", "wait", { jobs: [{ id: "git-finalize", status: "completed", toolResultDetails: { ok: true, commitSha: SHA_043 } }, { id: "bg_1", status: "completed" }] }, false,
    "## Completed (2)\n\n### git-finalize [eval] — completed\n\n### bg_1 [bash] — completed\nLabel: build\n```\nbuilt\n\nCommand exited with code 0\n```")];
  const together = derive([finalize, build, mixed]);
  assert.deepEqual([commit(together)[0], must(stepOf(together, "b")).outcome], ["done", "passed"]);

  // One notice for two commands: a heading may span lines, and lines about the length may follow the exit code.
  const check = (id: string, job: string): FlowEntry => [call(id, "bash", { command: `bun test ${id}` }), result(id, "bash", { async: { state: "running", jobId: job, type: "bash" } }, false, `[backgrounded as ${job}, no deadline; result arrives as follow-up; never poll]`)];
  const both = "2 background jobs have completed. Resume your work using the results below.\n\n── Job bun-test (bun test a\necho) ──\n3 pass\n\nCommand exited with code 0\nResult length: 31108 chars; full output at local://2.log\n\n── Job bun-test-2 (bun test b) ──\n1 fail\n\nCommand exited with code 1";
  const flow = derive([check("a", "bun-test"), check("b", "bun-test-2")], [{ text: `<system-notice>\n${both}\n</system-notice>`, after: "b" }]);
  assert.deepEqual([must(stepOf(flow, "a")).outcome, must(stepOf(flow, "b")).outcome], ["passed", "failed"]);
  const single = (body: string) => must(stepOf(derive([check("a", "bun-test")], [{ text: text("Background job bun-test (bun test a) has completed.", body), after: "a" }]), "a")).outcome;
  assert.equal(single("2 pass\n\nCommand exited with code 0"), "passed");
  // An exit code quoted in the middle of the output is not the check's own.
  assert.equal(single("Command exited with code 0\n1 fail\n[output truncated]"), "unobserved");
});

test("Task D: a run list proves the commit's CI only for a linked CI run that has completed", () => {
  const sha = (status: string, conclusion: string, headSha = SHA_C): FlowEntry => [
    bash("ci", `gh run list -R owner/CUELO-private --commit ${SHA_C} --workflow CI --json databaseId,status,conclusion,headSha`),
    out("ci", JSON.stringify([{ databaseId: 1234, status, conclusion, headSha }])),
  ];
  const ciOf = (entry: FlowEntry) => stageOf(flowOf([commitC, entry]), "ci");
  assert.deepEqual([ciOf(sha("completed", "success")).status, commandAt(ciOf(sha("completed", "success")).steps, 0).evidence], ["passed", "run 1234 · completed success"]);
  assert.equal(ciOf(sha("completed", "failure")).status, "failed");
  for (const [status, conclusion] of [["in_progress", ""], ["completed", "skipped"]]) assert.equal(ciOf(sha(status, conclusion)).status, "unverified", conclusion);
  assert.equal(ciOf(sha("completed", "success", SHA_PUBLIC)).status, "unverified", "another commit's run");
});

test("watch-ci needs its own exit, full pushed SHA and job identity, not the parent shell's result", () => {
  const label = `bun Tools/CUELO_Setup/watch-ci.mjs ${SHA_C}`;
  const job = { id: "bun-watch-1", label, observeOnly: true };
  const launch: FlowEntry = [bash("start", `${label} &\nbun stats.mjs`), result("start", "bash", { exitCode: 0, backgroundJobs: [job] })];
  const finish = (overrides = {}): FlowEntry => [call("end", "wait", {}), result("end", "wait", {
    jobs: [{ ...job, type: "bash", status: "completed", resultText: "exit 0", ...overrides }],
  })];
  const ci = (steps: FlowEntry[], live = false) => viewOf(flowOf([commitC, ...steps], live), "ci");
  assert.equal(ci([launch], true).status, "running");
  assert.equal(ci([launch]).status, "unobserved");
  assert.equal(ci([launch, finish(), [bash("status", "gh run list -w release.yml"), out("status", "[]")]]).status, "passed");
  assert.equal(ci([[bash("direct", label), exited("direct", 0)]]).status, "passed");
  for (const changed of [{ label: label.replace(SHA_C, SHA_PUBLIC) }, { id: "other" }, { resultText: "exit 1" }, { status: "failed" }]) {
    assert.notEqual(ci([launch, finish(changed)]).status, "passed");
  }
  for (const command of [label.replace(SHA_C, SHA_PUBLIC), `echo ${label}`, `${label} || true`]) {
    assert.notEqual(ci([[bash("wrong", command), exited("wrong", 0)]]).status, "passed");
  }
  const index = (diff: string): FlowEntry => [call("record", "edit", { path: "doc/README.md" }), result("record", "edit", { diff })];
  const link = "+12|- 12-29 [배포](history/2026/12/29-test/main.md)";
  assert.equal(ci([launch, index(link), finish()]).status, "passed");
  assert.equal(ci([launch, index(`${link}\n+13|changed`), finish()]).status, "stale");
});

test("watch-ci receives automatic completion by job and full command, including after a newer edit", () => {
  const label = `bun Tools/CUELO_Setup/watch-ci.mjs ${SHA_C}`;
  const job = { jobId: "bun-watch-2", type: "bash", status: "completed", label, holdsRun: false };
  const launch = (id: string): FlowEntry => [bash(id, `${label} &`), result(id, "bash", {
    exitCode: 0, backgroundJobs: [{ id: job.jobId, label, observeOnly: true }],
  })];
  const note = (receipt: string, overrides = {}, after = "start"): JobNotice => ({
    after, jobs: [{ ...job, ...overrides }],
    text: `<system-notice>\nBackground job ${job.jobId} (${label}) has completed.\nResume your work using the result below.\n${receipt}\nOutput: local://12.log\n</system-notice>`,
  });
  const run = (notice: JobNotice, before: FlowEntry[] = []) =>
    viewOf(flowOf([commitC, ...before, launch("start")], false, [notice]), "ci");
  const success = note("exit 0\nPASS");
  assert.equal(run(success).status, "passed");
  assert.equal(run(success, [edited("next")]).status, "stale");
  assert.equal(run(note("exit 1", { status: "failed" })).status, "unverified");
  for (const bad of [
    note("one line of output\nexit 0"), { ...success, jobs: undefined },
    note("exit 0", { status: "failed" }), note("exit 0", { holdsRun: true }), note("exit 0", { type: "task" }),
    note("exit 0", { label: label.replace(SHA_C, SHA_PUBLIC) }), note("exit 0", { jobId: "other" }),
    note("exit 0", {}, "g"),
  ]) assert.notEqual(run(bad).status, "passed");
  const mixed = {
    after: "again", jobs: [{ jobId: "first", status: "failed", type: "bash" }, job],
    text: `2 background jobs have completed.\n\n── Job first (other) ──\nexit 1\n\n── Job ${job.jobId} (${label}) ──\nexit 0\nPASS`,
  };
  const reused = flowOf([commitC, launch("start"), launch("again")], false, [note("exit 1", { status: "failed" }), mixed]);
  assert.deepEqual(viewOf(reused, "ci").steps.map(s => s.outcome), ["unverified", "passed"]);
});

test("a cloud handoff needs a fresh matching cutover and the live server's version, not just READY", () => {
  const api = `bun -e 'const api=(p,method)=>fetch(p,{method}); await api(\"updates/apply\"`;
  const start: FlowEntry = [bash("post", `${api},\"POST\")'`), {
    ...out("post", '{\n  state: \"started\",\n  mode: \"cloud\",\n  phase: \"handed-off\",\n  running: true,\n}'),
    timestamp: Date.parse("2026-12-10T03:04:05.120Z"),
  }];
  const log = `10:START 2026-12-10T03:04:05Z trigger=button\n11:PREBUILT v1.2.3\n12:REQUEST ${"b".repeat(32)}\n13:PROFILE_SYNC ${SHA_C} backup before\n14:READY v1.2.3`;
  const job = { mode: "cloud", phase: "done", runningVersion: "1.2.3", target: "1.2.3", updateRunning: false, error: null };
  const readLog = (text: string): FlowEntry => [bash("log", "rg -n pattern /var/log/cuelo-cloud-update/update.log"), out("log", text)];
  const state = (changes = {}): FlowEntry => [bash("api", `${api})'`), out("api", JSON.stringify({ ...job, ...changes }))];
  const deploy = (other: FlowEntry[], live = false) => viewOf(flowOf([commitC, start, ...other], live), "deploy");
  assert.equal(deploy([], true).status, "running");
  assert.equal(deploy([readLog(log)]).status, "unverified");
  const completed = deploy([readLog(log), state()]);
  assert.equal(completed.status, "passed");
  assert.match(commandAt(completed.steps, 0).evidence ?? "", /READY v1\.2\.3/);
  for (const text of [log.replace("05Z", "04Z"), log.replace("button", "timer"), log.replace(SHA_C, SHA_PUBLIC), "READY v1.2.3"]) {
    assert.equal(deploy([readLog(text), state()]).status, "unverified");
  }
  for (const changes of [{ runningVersion: "1.2.2" }, { target: "1.2.4" }, { phase: "failed" }, { error: "failed" }, { updateRunning: true }]) {
    assert.equal(deploy([readLog(log), state(changes)]).status, "unverified");
  }
  assert.equal(deploy([readLog(`${log}\n15:ROLLED_BACK ${SHA_PUBLIC}`), state()]).status, "failed");
});

test("a work-record-only edit leaves the commit's CI current, but not the checks run before it, and other documents count as changes", () => {
  const ci: FlowEntry = [
    bash("ci", `gh run list -R owner/CUELO-private --commit ${SHA_C} --workflow CI --json databaseId,status,conclusion,headSha`),
    out("ci", JSON.stringify([{ databaseId: 1234, status: "completed", conclusion: "success", headSha: SHA_C }])),
  ];
  const flow = (after: FlowEntry[]) => flowIn("/repo", [edited("w"), [bash("t", "bun test"), exited("t", 0)], commitC, ci, ...after]);
  const records = flow([edited("d", "/repo/doc/history/2026/10/22-x/main.md"), edited("h", "Tools/CUELO_Setup/HANDOFF.md")]);
  assert.deepEqual((["check", "commit", "ci"] as const).map((stage) => stageOf(records, stage).status), ["stale", "done", "passed"]);
  for (const [cwd, path] of [
    ["D:\\repo", "D:\\repo\\doc\\history\\main.md"],
    ["D:\\repo", "doc\\history\\main.md"],
    [undefined, "doc\\history\\main.md"],
    ["\\\\host\\share\\repo", "\\\\host\\share\\repo\\doc\\history\\main.md"],
  ]) {
    const windowsRecords = flowIn(cwd, [edited("w"), commitC, ci, edited("record", path)]);
    assert.equal(stageOf(windowsRecords, "ci").status, "passed", `work record ${cwd ?? "no cwd"}: ${path}`);
  }
  // Runtime markdown (agent rules, prompts, skills), other docs, code, a deletion beside a record, or unknown paths change what CI built.
  const deleted: FlowEntry = [call("x", "edit", { input: "*** patch" }), result("x", "edit", { perFileResults: [{ path: "doc/history/x/main.md" }, { path: "src/a.ts", op: "delete" }] })];
  const unknown: FlowEntry = [call("u", "edit", { input: "*** patch" }), result("u", "edit", {})];
  const changes = [
    [edited("r", "Tools/OMP_Global_Config/agent/AGENTS.md")], [edited("s", ".claude/skills/x/SKILL.md")], [edited("m", "README.md")],
    [edited("c", "src/a.ts")], [deleted], [unknown], [edited("up", "/repo/doc/history/../../src/app.ts")],
  ];
  for (const after of changes) assert.equal(stageOf(flow(after), "ci").status, "stale", after[0][0].toolCallId);
  for (const [cwd, path] of [
    ["/repo", "src/doc/history/parser.ts"],
    ["/srv/doc/history/repo", "/srv/doc/history/repo/src/a.ts"],
    ["C:/doc/history/repo", "C:\\doc\\history\\repo\\src\\a.ts"],
    [undefined, "\\doc\\history\\main.md"],
  ]) {
    const changed = flowIn(cwd, [edited("w"), commitC, ci, edited("source", path)]);
    assert.equal(stageOf(changed, "ci").status, "stale", `source path ${path}`);
  }
});

test("Task D: only a status query keeps an earlier CI verdict; an unanswered watch of another run does not", () => {
  const watch = (id: string, run: string | number, exitCode: number | null): FlowEntry => [bash(id, `gh run watch ${run} -R owner/CUELO --exit-status`), exitCode === null ? null : exited(id, exitCode)];
  const view: FlowEntry = [bash("view", "gh run view 77 -R owner/CUELO --json status,jobs"), out("view", "in_progress")];
  assert.equal(stageOf(flowOf([edited("w"), watch("ci1", 77, 0), view]), "ci").status, "passed");
  // The second watch never reported: its run's result is unknown, so the stage is not 통과.
  assert.equal(stageOf(flowOf([edited("w"), watch("ci1", 77, 0), watch("ci2", 78, null)]), "ci").status, "unobserved");
});

test("Task D: watching the run a publish-workflow lookup returned is the publish observation, not CI", () => {
  const lookup = "id=$(gh run list -R owner/CUELO-private --workflow \"Publish public mirror\" --limit 1 --json databaseId --jq '.[0].databaseId'); gh run watch \"$id\" -R owner/CUELO-private --exit-status > /dev/null; echo \"publish exit=$?\"";
  const flow = flowOf([commitC, [bash("pub", lookup), out("pub", "publish exit=0")]]);
  assert.deepEqual(stepStages(flow), [["g", "commit", "done"], ["pub", "investigate", "done"]]);
  // The same variable reassigned to a CI lookup is CI again.
  const reassigned = `${lookup}; id=$(gh run list -R owner/CUELO --workflow CI --limit 1 --json databaseId --jq '.[0].databaseId'); gh run watch "$id" -R owner/CUELO --exit-status`;
  assert.equal(must(stepOf(flowOf([commitC, [bash("both", reassigned), out("both", "publish exit=0")]]), "both")).stage, "ci");
  // A CI list in the same command keeps it a CI row, but the publish watch's exit status is not the commit's CI verdict.
  const mixed = `${lookup}; gh run list -R owner/CUELO --workflow CI --limit 1 --json databaseId,status --jq '.[0].databaseId'`;
  const mixedFlow = flowOf([commitC, [bash("mix", mixed), out("mix", "publish exit=0\n39400402651")]]);
  assert.deepEqual([must(stepOf(mixedFlow, "mix")).stage, must(stepOf(mixedFlow, "mix")).outcome, commandStepOf(mixedFlow, "mix").otherRun], ["ci", "unverified", { kind: "publish", outcome: "passed" }]);
});

test("Task D: a run list filtered by --commit records that commit's runs even without headSha in its JSON", () => {
  const list: FlowEntry = [bash("runs", `gh run list --commit ${SHA_C} --json name,status,conclusion,databaseId,workflowName`),
    out("runs", `[{"conclusion":"","databaseId":61,"name":"Publish public mirror","status":"in_progress","workflowName":"Publish public mirror"}]`)];
  const flow = flowOf([commitC, list, [bash("pub", "gh run watch 61 --exit-status --interval 10"), exited("pub", 0)]]);
  // The watched run is the commit's publish run, so its exit 0 is not the commit's CI passing.
  assert.equal(must(stepOf(flow, "pub")).stage, "investigate");
  assert.notEqual(stageOf(flow, "ci").status, "passed");
});
