// Contract of the subagent archive service the web server's /api/sidecars/subagent/* route calls
// in-process. The records tests write fixture JSONL into a temp agent dir and read it through the
// service in a child process, because the service fixes its agent dir from PI_CODING_AGENT_DIR at load.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { handleSubagentRequest } = await import("./subagent-archive-service.mjs");
const SERVICE = join(import.meta.dirname, "subagent-archive-service.mjs");

test("validation runs before any disk read, and nothing answers outside the archive routes", async () => {
  const health = await handleSubagentRequest({ method: "GET", url: new URL("http://127.0.0.1/health") });
  assert.equal(health.status, 404);

  const badSession = await handleSubagentRequest({ method: "GET", url: new URL("http://127.0.0.1/archive?session=../x") });
  assert.equal(badSession.status, 400);
  const badName = await handleSubagentRequest({
    method: "GET", url: new URL("http://127.0.0.1/transcript?session=11111111-2222-4333-8444-555555555555&name=../x"),
  });
  assert.equal(badName.status, 400);
  assert.equal(badName.headers["Cache-Control"], "no-store");
});

const SESSION_ID = "11111111-2222-4333-8444-555555555555";

function jsonl(records) {
  return records.map((record) => JSON.stringify(record)).join("\n") + "\n";
}

// 정상 종료 자식: user → irc 수신 → assistant(text + yield) → session_exit.
const COMPLETED_CHILD = jsonl([
  { type: "model_change", model: "openai/gpt-5", resolvedModelIsFallback: false, timestamp: "2026-09-20T09:00:00.000Z" },
  { type: "thinking_level_change", thinkingLevel: "medium", configured: null, timestamp: "2026-09-20T09:00:00.100Z" },
  { type: "message", timestamp: "2026-09-20T09:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "인사해줘" }] } },
  {
    type: "custom_message",
    customType: "irc:incoming",
    content: "<irc>…</irc>",
    details: { id: "abc123", from: "Main", message: "추석 인사 부탁" },
    timestamp: "2026-09-20T09:00:02.000Z",
  },
  {
    type: "message",
    timestamp: "2026-09-20T09:00:03.000Z",
    message: {
      role: "assistant",
      provider: "openai",
      model: "gpt-5",
      credentialId: 3,
      stopReason: "toolUse",
      content: [
        { type: "thinking", thinking: "생각 중" },
        { type: "text", text: "추석 잘 보내" },
        { type: "toolCall", id: "call_y1", name: "yield", arguments: { data: "추석 잘 보내" } },
      ],
    },
  },
  { type: "custom", customType: "session_exit", data: { reason: "dispose", kind: "normal" }, timestamp: "2026-09-20T09:00:04.000Z" },
]);

// 실패 자식: 마지막 assistant가 stopReason error + errorMessage.
const FAILED_CHILD = jsonl([
  { type: "message", timestamp: "2026-09-20T09:10:00.000Z", message: { role: "user", content: [{ type: "text", text: "실패할 작업" }] } },
  {
    type: "message",
    timestamp: "2026-09-20T09:10:01.000Z",
    message: {
      role: "assistant",
      provider: "anthropic",
      model: "claude-opus-5",
      credentialId: 9,
      stopReason: "error",
      errorMessage: "지정 OAuth 계정이 현재 사용할 수 없습니다.",
      content: [{ type: "text", text: "" }],
    },
  },
]);

// 재개 뒤 중단된 자식: 첫 실행은 정상 exit, 새 user 입력 뒤에는 종료 기록이 없다.
// 옛 session_exit 때문에 completed로 둥글리면 안 된다.
const RESUMED_THEN_ABORTED = jsonl([
  { type: "message", timestamp: "2026-09-20T09:20:00.000Z", message: { role: "user", content: [{ type: "text", text: "첫 작업" }] } },
  {
    type: "message",
    timestamp: "2026-09-20T09:20:01.000Z",
    message: { role: "assistant", provider: "openai", model: "gpt-5", stopReason: "toolUse", content: [{ type: "toolCall", id: "c1", name: "yield", arguments: { data: "첫 답" } }] },
  },
  { type: "custom", customType: "session_exit", data: { reason: "dispose", kind: "normal" }, timestamp: "2026-09-20T09:20:02.000Z" },
  { type: "message", timestamp: "2026-09-20T09:30:00.000Z", message: { role: "user", content: [{ type: "text", text: "이어서" }] } },
  {
    type: "message",
    timestamp: "2026-09-20T09:30:01.000Z",
    message: { role: "assistant", provider: "openai", model: "gpt-5", stopReason: "toolUse", content: [{ type: "toolCall", id: "c2", name: "read", arguments: {} }] },
  },
]);

// 실패한 yield(isError)는 성공 근거가 아니다.
const FAILED_YIELD = jsonl([
  { type: "message", timestamp: "2026-09-20T09:40:00.000Z", message: { role: "user", content: [{ type: "text", text: "작업" }] } },
  {
    type: "message",
    timestamp: "2026-09-20T09:40:01.000Z",
    message: { role: "assistant", provider: "openai", model: "gpt-5", stopReason: "toolUse", content: [{ type: "toolCall", id: "c3", name: "yield", arguments: { data: "x" } }] },
  },
  {
    type: "message",
    timestamp: "2026-09-20T09:40:02.000Z",
    message: { role: "toolResult", toolCallId: "c3", toolName: "yield", isError: true, content: [{ type: "text", text: "yield rejected" }] },
  },
]);

// 최초 assignment의 명시 제목은 follow-up IRC와 별개로 보존한다.
const TITLED_CHILD = jsonl([
  {
    type: "message",
    timestamp: "2026-09-20T09:50:00.000Z",
    message: {
      role: "user",
      content: [{
        type: "text",
        text: "TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: 카드가 실제 담당업무를 표시한다\nOWNED_PATHS: src/\nTASK_TITLE: 서브카드 실제 담당업무 표시\nTODO_TASKS: [\"stable title 구현\", \"focused 검증\"]",
      }],
    },
  },
  {
    type: "custom_message",
    customType: "irc:incoming",
    details: { id: "followup", from: "Main", message: "검증만 이어서 실행해줘" },
    timestamp: "2026-09-20T09:50:01.000Z",
  },
]);

// One GET through the service with its agent dir set to `agentDir`.
function get(agentDir, target) {
  const script = `const { handleSubagentRequest } = await import(${JSON.stringify(SERVICE)});
const result = await handleSubagentRequest({ method: "GET", url: new URL(${JSON.stringify(target)}, "http://127.0.0.1") });
process.stdout.write(JSON.stringify(result));`;
  const child = spawnSync(process.execPath, ["-e", script], {
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, encoding: "utf8",
  });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  return { status: result.status, body: JSON.parse(result.body) };
}

function makeAgentDir(t, children) {
  const root = mkdtempSync(join(tmpdir(), "omp-subagent-"));
  const sessionDir = join(root, "sessions", "ws", `2026-09-20T09-00-00-000Z_${SESSION_ID}`);
  mkdirSync(sessionDir, { recursive: true });
  for (const [name, content] of Object.entries(children)) {
    writeFileSync(join(sessionDir, `${name}.jsonl`), content);
  }
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return root;
}

test("archive 목록이 종료 상태를 기록에서 복원한다", async (t) => {
  const root = makeAgentDir(t, {
    DoneChild: COMPLETED_CHILD,
    FailedChild: FAILED_CHILD,
    ResumedChild: RESUMED_THEN_ABORTED,
    FailedYield: FAILED_YIELD,
    TitledChild: TITLED_CHILD,
    EnglishChild: TITLED_CHILD.replace("서브카드 실제 담당업무 표시", "Implement revised model audit P0 through P3"),
  });
  const { status, body } = get(root, `/archive?session=${SESSION_ID}`);
  assert.equal(status, 200);
  const byName = new Map(body.subagents.map((record) => [record.name, record]));

  const done = byName.get("DoneChild");
  assert.equal(done.status, "completed");
  assert.equal(done.model, "openai/gpt-5");
  assert.equal(done.thinkingLevel, "medium");
  assert.equal(done.firstTask, "인사해줘");

  const failed = byName.get("FailedChild");
  assert.equal(failed.status, "failed");
  assert.equal(failed.stopReason, "error");
  assert.equal(failed.errorMessage, "지정 OAuth 계정이 현재 사용할 수 없습니다.");

  // 재개 뒤 종료 기록이 없으면 옛 session_exit로 completed를 만들지 않는다.
  assert.equal(byName.get("ResumedChild").status, null);
  // isError인 yield는 성공 근거가 아니다.
  assert.equal(byName.get("FailedYield").status, null);
  assert.equal(byName.get("TitledChild").taskTitle, "서브카드 실제 담당업무 표시");
  assert.equal(byName.get("EnglishChild").taskTitle, "Implement revised model audit P0 through P3");
});

test("transcript가 assistant 본문과 irc 수신 경계를 실어 보낸다", async (t) => {
  const root = makeAgentDir(t, { DoneChild: COMPLETED_CHILD });
  const { status, body } = get(root, `/transcript?session=${SESSION_ID}&name=DoneChild`);
  assert.equal(status, 200);

  const irc = body.entries.find((entry) => entry.irc);
  assert.ok(irc, "irc:incoming entry missing");
  assert.equal(irc.irc.from, "Main");
  assert.equal(irc.irc.message, "추석 인사 부탁");
  assert.equal(irc.irc.truncated, undefined);

  const assistant = body.entries.find((entry) => entry.message?.role === "assistant");
  assert.ok(assistant, "assistant message entry missing");
  // thinking은 빠지고 text와 yield 호출만 남는다.
  assert.deepEqual(
    assistant.message.content.map((part) => part.type),
    ["text", "toolCall"],
  );
  assert.equal(assistant.message.content[0].text, "추석 잘 보내");
  const yieldCall = assistant.message.content[1];
  assert.equal(yieldCall.toolName, "yield");
  assert.equal(yieldCall.input.data, "추석 잘 보내");
  assert.equal(assistant.message.provider, "openai");
  assert.equal(assistant.message.credentialId, 3);
});
