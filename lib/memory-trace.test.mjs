import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  return import("./memory-trace.ts");
}

const CWD = "/work/proj";
let clock = Date.parse("2026-11-06T00:00:00.000Z");
const at = () => new Date((clock += 1000)).toISOString();
const line = (value) => JSON.stringify(value);

const header = () => line({ type: "session", id: "s1", timestamp: at(), cwd: CWD });
const user = (id, text, extra = {}) => line({ type: "message", id, timestamp: at(), message: { role: "user", content: [{ type: "text", text }], attribution: "user", ...extra } });
const developer = (id, text) => line({ type: "message", id, timestamp: at(), message: { role: "developer", content: [{ type: "text", text }], attribution: "agent" } });
const assistant = (id, calls) => line({
  type: "message",
  id,
  timestamp: at(),
  message: { role: "assistant", content: calls.map(([callId, name, args]) => ({ type: "toolCall", id: callId, name, arguments: args })) },
});
const toolResult = (id, callId, text, extra = {}) => line({ type: "message", id, timestamp: at(), message: { role: "toolResult", toolCallId: callId, content: [{ type: "text", text }], ...extra } });
const toolError = (id, callId, text, extra = {}) => toolResult(id, callId, text, { isError: true, ...extra });
const memoryRecall = (id, memories) => line({ type: "custom", customType: "memory_recall", id, timestamp: at(), data: { version: 1, scope: "x", text: "", memories } });
const mnemopiRecall = (id, ids) => line({ type: "custom", customType: "mnemopi-recall", id, timestamp: at(), data: { ids } });
const customMessage = (id, customType, content) => line({ type: "custom_message", customType, id, timestamp: at(), content, display: false });

const A = "aaaaaaaaaaaaaaa1";
const B = "bbbbbbbbbbbbbbb2";
const C = "ccccccccccccccc3";
const D = "ddddddddddddddd4";

const JEV = [
  "[JevRuntime:memory-application] 이번 요청 전에 전달된 기억을 JEV가 대조했다.",
  `- 관련되나 조건 불충족·예외(적용하지 않는다면 그 이유를 판단에 남긴다): ${A}, ${B}`,
  `- 적용(그대로 따른다): ${C}`,
  "판정 불명 1개, 무관 5개.",
].join("\n");

const DOCMAP = [
  "[문서 지도 후보] 아래는 질문과 맞을 수 있는 작업 기록 후보다.",
  "1. doc/history/2026/11/06-x/main.md (STATUS: partial)",
  "   지도: 11-06 실험 기록",
  "   SCOPE: 실험 플러그인",
  "   구간: ## 머리말 (L1-75)",
  "2. doc/history/2026/10/01-y/main.md (STATUS: accepted)",
  "   지도: 10-01 다른 기록",
].join("\n");

const EDIT_LESSONS = [
  "[edit-lessons] /work/proj/lib/plc.ts에 묶인 기억 1건. 단서일 뿐이다.",
  `- PLC 재연결은 선형 백오프로 한다. (id: ${D}, 2026-11-01)`,
].join("\n");

// 공개 미러의 비밀 패턴 검사에 걸리지 않도록 가짜 키는 실행 중에 이어 붙인다.
const FAKE_KEY = ["sk", "ant", "api03", "A".repeat(44)].join("-");

function fixture() {
  return [
    header(),
    // 요청 1: 회상이 사용자 메시지보다 먼저 기록된다.
    mnemopiRecall("r1", [A, B, C]),
    memoryRecall("r2", [{ id: A, text: "기억 A 글" }, { id: B, text: `기억 B 글 token=${FAKE_KEY}` }, { id: C, text: "기억 C 글" }]),
    user("u1", "첫 요청"),
    customMessage("d1", "docmap-route", DOCMAP),
    customMessage("j1", "jev-runtime-advisory", JEV),
    assistant("a1", [
      ["c1", "read", { path: "doc/history/2026/11/06-x/main.md:1-75" }],
      ["c2", "read", { path: `${CWD}/HANDOFF.md:15:raw` }],
      ["c3", "read", { path: "lib/plc.ts" }],
      ["c4", "write", { path: "xd://recall", content: JSON.stringify({ query: "재연결 결정" }) }],
      ["c5", "read", { path: `memory://${D}` }],
    ]),
    toolResult("t3", "c3", "irrelevant"),
    toolResult("t1", "c1", "# 머리말"),
    toolResult("t2", "c2", "# HANDOFF"),
    toolResult("t4", "c4", `Found 1 relevant memories:\n\n- [coding-agent-learn] 재연결 결정 기록\n두 줄째 (id: ${D}) c:0.8`),
    developer("e1", EDIT_LESSONS),
    // 진행 중 요청에서 assistant 뒤에 기록된 회상은 다음 요청이 아니라 이 요청의 것이다.
    mnemopiRecall("r3", [D]),
    assistant("a2", [["c6", "learn", { memory: "새 교훈 본문", context: "x" }]]),
    toolResult("t6", "c6", `Lesson stored (id: ${A}).`),
    customMessage("s1", "autolearn-saved", "[교훈 자동 저장] 1건\n- 교훈: 자동 저장된 교훈"),
    // synthetic·agent 사용자 메시지는 요청 경계가 아니다.
    user("u-syn", "synthetic", { synthetic: true }),
    user("u-agent", "agent attributed", { attribution: "agent" }),
    // 요청 2: 회상이 먼저 오고 다른 기록이 끼어도 사용자 메시지에 붙는다.
    mnemopiRecall("r4", [B]),
    line({ type: "thinking_level_change", id: "tl", timestamp: at() }),
    user("u2", "두 번째 요청"),
    customMessage("j2", "jev-runtime-advisory", `[JevRuntime:memory-application] x\n- 무관하지 않음: ${B}\n판정 불명 0개, 무관 0개.`),
  ];
}

test("회상은 다음 실제 사용자 요청에 붙고, 진행 중 회상은 그 요청에 남는다", async () => {
  const { buildMemoryTrace } = await loadSubject();
  const trace = buildMemoryTrace("s1", fixture());
  assert.deepEqual(trace.requests.map((request) => request.entryId), ["u1", "u2"]);
  const [first, second] = trace.requests;
  const recalls1 = first.steps.filter((step) => step.kind === "recall");
  assert.equal(recalls1.length, 1, "memory_recall과 mnemopi-recall은 한 단계로 합친다");
  assert.deepEqual(recalls1[0].memories.map((memory) => memory.id), [A, B, C, D]);
  assert.equal(recalls1[0].memories[0].preview, "기억 A 글");
  const recalls2 = second.steps.filter((step) => step.kind === "recall");
  assert.deepEqual(recalls2.map((step) => step.memories.map((memory) => memory.id)), [[B]]);
  assert.equal(recalls2[0].memories[0].preview.startsWith("기억 B 글"), true, "id만 남은 회상도 세션 안 글로 채운다");
  assert.equal(second.steps.some((step) => step.kind === "saved"), false);
});

test("JEV 판정 줄의 id와 판정 불명·무관 수를 모두 남긴다", async () => {
  const { buildMemoryTrace } = await loadSubject();
  const [first, second] = buildMemoryTrace("s1", fixture()).requests;
  const jev = first.steps.find((step) => step.kind === "jev");
  assert.deepEqual(jev.buckets.map((bucket) => [bucket.shortLabel, bucket.ids]), [
    ["관련되나 조건 불충족·예외", [A, B]],
    ["적용", [C]],
  ]);
  assert.equal(jev.buckets[0].label, "관련되나 조건 불충족·예외(적용하지 않는다면 그 이유를 판단에 남긴다)");
  assert.equal(jev.unknownCount, 1);
  assert.equal(jev.unrelatedCount, 5);
  assert.deepEqual(second.steps.find((step) => step.kind === "jev").buckets[0].ids, [B]);
});

test("지도 후보는 같은 요청에서 열었는지 표시하고, 연 문서는 선택자를 떼고 cwd 기준으로 적는다", async () => {
  const { buildMemoryTrace } = await loadSubject();
  const [first] = buildMemoryTrace("s1", fixture()).requests;
  const docmap = first.steps.find((step) => step.kind === "docmap");
  assert.deepEqual(docmap.candidates.map((item) => [item.path, item.status, item.opened]), [
    ["doc/history/2026/11/06-x/main.md", "partial", true],
    ["doc/history/2026/10/01-y/main.md", "accepted", false],
  ]);
  assert.equal(docmap.candidates[0].scope, "실험 플러그인");
  const reads = first.steps.filter((step) => step.kind === "doc-read");
  assert.deepEqual(reads.map((step) => [step.path, step.selector, step.candidate]), [
    ["doc/history/2026/11/06-x/main.md", "1-75", true],
    ["HANDOFF.md", "15:raw", false],
  ]);
});

test("편집 전 교훈·명시 회상·저장을 요청 안 순서대로 읽고 비밀을 가린다", async () => {
  const { buildMemoryTrace } = await loadSubject();
  const trace = buildMemoryTrace("s1", fixture());
  const [first] = trace.requests;
  const lesson = first.steps.find((step) => step.kind === "edit-lesson");
  assert.equal(lesson.file, "lib/plc.ts");
  assert.deepEqual(lesson.memories.map((memory) => [memory.id, memory.date]), [[D, "2026-11-01"]]);
  const explicit = first.steps.filter((step) => step.kind === "explicit-recall");
  assert.deepEqual(explicit.map((step) => [step.target, step.query, step.memories.map((memory) => memory.id)]), [
    ["xd://recall", "재연결 결정", [D]],
    [`memory://${D}`, null, [D]],
  ]);
  assert.equal(explicit[0].memories[0].preview, "재연결 결정 기록 두 줄째");
  assert.deepEqual(first.steps.filter((step) => step.kind === "saved").map((step) => [step.source, step.text]), [
    ["learn", "새 교훈 본문"],
    ["autolearn", "자동 저장된 교훈"],
  ]);
  assert.equal(JSON.stringify(trace).includes(FAKE_KEY), false);
});

test("reads executed recall dispatches without attributing mixed bash output to a command", async () => {
  const { buildMemoryTrace } = await loadSubject();
  const recall = { tool: "recall", mode: "execute", exitCode: 0, args: { query: "reconnect" } };
  const results = `Found 1 relevant memories:\n\n- [coding-agent-learn] Reconnect decision (id: ${D}) c:0.8`;
  const bash = (id, toolCommands) => toolResult(id, id, results, { toolName: "bash", details: { toolCommands } });
  const trace = buildMemoryTrace("s1", [
    header(), user("u1", "Check the record"),
    bash("single", [recall]),
    bash("mixed", [{ tool: "read", mode: "execute", exitCode: 0 }, recall]),
    bash("failed", [{ ...recall, exitCode: 1 }]),
    bash("help", [{ ...recall, mode: "help" }]),
  ]);
  assert.deepEqual(trace.requests[0].steps.filter(step => step.kind === "explicit-recall")
    .map(step => [step.entryId, step.target, step.query, step.memories.map(memory => memory.id)]), [
    ["single", "recall", "reconnect", [D]],
    ["mixed", "recall", "reconnect", []],
  ]);
});

test("셸 명령으로 한 저장·수정·대화 검색은 성공한 것만 남는다", async () => {
  const { buildMemoryTrace } = await loadSubject();
  const { requestNodeId, memoryNodeId } = await import("./memory-trace-types.ts");
  const run = (tool, args, inner, extra) => ({ tool, mode: "execute", exitCode: 0, args, inner, ...extra });
  const bash = (id, toolCommands, text = "ok") => toolResult(id, id, text, { toolName: "bash", details: { toolCommands } });
  const trace = buildMemoryTrace("s1", [
    header(), user("u1", "정리해 줘"),
    bash("b1", [
      run("learn", { memory: "배운 것" }),
      run("retain", { items: [{ content: "보관 1" }, { content: "보관 2" }] }, { count: 2 }),
      run("learn", { memory: "실패한 것" }, undefined, { exitCode: 1 }),
      run("learn", { memory: "도움말" }, undefined, { mode: "help" }),
    ]),
    bash("b2", [run("learn", { memory: "미룬 것" })], "Lesson queued for retention."),
    bash("b4", [run("session_recall", { query: "먼저" }, { hits: 0 }), run("learn", { memory: "섞여서 미룬 것" })], "{}\nLesson queued for retention."),
    bash("b5", [run("retain", { items: [{ content: "함께 저장된 것" }] }, { count: 1 }), run("learn", { memory: "함께 미룬 것" })], "1 memory stored.\nLesson queued for retention."),
    bash("b3", [
      run("memory_edit", { op: "invalidate", id: A, replacement_id: B }, { status: "invalidated" }),
      run("memory_edit", { op: "forget", id: C }, { status: "not_found" }),
      run("session_recall", { query: "배포 결정" }, { hits: 3 }),
    ]),
  ]);
  const steps = trace.requests[0].steps;
  assert.deepEqual(steps.filter((step) => step.kind === "saved").map((step) => [step.source, step.text]), [
    ["learn", "배운 것"], ["retain", "보관 1"], ["retain", "보관 2"], ["retain", "함께 저장된 것"],
  ]);
  assert.deepEqual(steps.filter((step) => step.kind === "memory-edit").map((step) => [step.op, step.memories[0].id, step.replacementId]), [["invalidate", A, B]]);
  assert.deepEqual(steps.filter((step) => step.kind === "explicit-recall").map((step) => [step.target, step.query, step.hits]), [["session_recall", "먼저", 0], ["session_recall", "배포 결정", 3]]);
  assert.ok(trace.edges.some((edge) => edge.from === requestNodeId("u1") && edge.to === memoryNodeId(A)));
});

test("자동 회상을 넣지 않은 까닭은 뒤따르는 요청에 붙는다", async () => {
  const { buildMemoryTrace } = await loadSubject();
  const gated = (id, data) => line({ type: "custom", customType: "mnemopi-recall-gated", id, timestamp: at(), data });
  const trace = buildMemoryTrace("s1", [
    header(), gated("g1", { dense: 0.71, gate: 0.8 }), user("u1", "첫 요청"),
    gated("g2", { reason: "selection" }), user("u2", "둘째 요청"),
  ]);
  assert.deepEqual(trace.requests.map((request) => request.steps.map((step) => [step.kind, step.memories.length, step.withheld])), [
    [["recall", 0, { similarity: 0.71, threshold: 0.8 }]],
    [["recall", 0, { similarity: null, threshold: null }]],
  ]);
});

test("그래프는 요청·기억·문서·파일을 잇고 열어 본 후보는 후보 선을 남기지 않는다", async () => {
  const { buildMemoryTrace } = await loadSubject();
  const { requestNodeId, memoryNodeId, docNodeId, fileNodeId } = await import("./memory-trace-types.ts");
  const trace = buildMemoryTrace("s1", fixture());
  const has = (from, to, kind) => trace.edges.some((edge) => edge.from === from && edge.to === to && edge.kind === kind);
  const req = requestNodeId("u1");
  assert.equal(has(req, memoryNodeId(A), "recalled"), true);
  assert.equal(has(req, docNodeId("doc/history/2026/11/06-x/main.md"), "opened"), true);
  assert.equal(has(req, docNodeId("doc/history/2026/11/06-x/main.md"), "candidate"), false);
  assert.equal(has(req, docNodeId("doc/history/2026/10/01-y/main.md"), "candidate"), true);
  assert.equal(has(fileNodeId("lib/plc.ts"), memoryNodeId(D), "lesson"), true);
  assert.equal(has(requestNodeId("u2"), memoryNodeId(B), "recalled"), true);
  const ids = new Set(trace.nodes.map((node) => node.id));
  for (const edge of trace.edges) assert.equal(ids.has(edge.from) && ids.has(edge.to), true);
});

test("읽기 선택자는 스킴 콜론을 남기고 끝의 줄 지정만 뗀다", async () => {
  const { splitReadSelector, isDocMapPath } = await loadSubject();
  assert.deepEqual(splitReadSelector("rule://frontend"), { path: "rule://frontend", selector: null });
  assert.deepEqual(splitReadSelector("skill://hallmark:1-40"), { path: "skill://hallmark", selector: "1-40" });
  assert.deepEqual(splitReadSelector("lib/a.ts:8,56"), { path: "lib/a.ts", selector: "8,56" });
  assert.equal(isDocMapPath("Tools/X/HANDOFF.md"), true);
  assert.equal(isDocMapPath("docs/harness.md"), false);
});

test("세션 끝에 남은 회상은 앞 요청에 붙이지 않고 다음 요청을 기다린다", async () => {
  const { buildMemoryTrace } = await loadSubject();
  const head = [header(), user("u1", "first"), mnemopiRecall("r1", [A])];
  const before = buildMemoryTrace("s1", head);
  assert.equal(before.requests[0].steps.some((step) => step.kind === "recall"), false);
  const after = buildMemoryTrace("s1", [...head, user("u2", "second")]);
  assert.deepEqual(after.requests[1].steps.find((step) => step.kind === "recall").memories.map((memory) => memory.id), [A]);
});

test("role·toolCallId가 긴 content 뒤에 있어도 회상 결과를 읽는다", async () => {
  const { buildMemoryTrace } = await loadSubject();
  const result = JSON.stringify({
    type: "message",
    id: "t1",
    timestamp: at(),
    message: { content: [{ type: "text", text: `${" ".repeat(700)}\n- hit (id: ${A})` }], role: "toolResult", toolCallId: "c1" },
  });
  const trace = buildMemoryTrace("s1", [header(), user("u1", "q"), assistant("a1", [["c1", "recall", { query: "hit" }]]), result]);
  const explicit = trace.requests[0].steps.find((step) => step.kind === "explicit-recall");
  assert.deepEqual(explicit.memories.map((memory) => memory.id), [A]);
});

test("지도 후보와 읽은 경로는 같은 기준으로 맞추고, 이름 규칙 밖의 후보를 읽어도 연 문서로 센다", async () => {
  const { buildMemoryTrace } = await loadSubject();
  const route = "[문서 지도 후보] x\n1. ./HANDOFF.md\n2. docs/architecture.md";
  const trace = buildMemoryTrace("s1", [
    header(),
    user("u1", "q"),
    customMessage("d1", "docmap-route", route),
    assistant("a1", [["c1", "read", { path: "./HANDOFF.md:1-5" }], ["c2", "read", { path: `${CWD}/docs/architecture.md:1-75` }]]),
    toolResult("t1", "c1", "# HANDOFF"),
    toolResult("t2", "c2", "# 구조"),
  ]);
  const [request] = trace.requests;
  assert.deepEqual(request.steps.find((step) => step.kind === "docmap").candidates.map((item) => [item.path, item.opened]), [
    ["HANDOFF.md", true],
    ["docs/architecture.md", true],
  ]);
  assert.deepEqual(request.steps.filter((step) => step.kind === "doc-read").map((step) => [step.path, step.selector, step.candidate]), [
    ["HANDOFF.md", "1-5", true],
    ["docs/architecture.md", "1-75", true],
  ]);
});

test("결과가 성공으로 확인된 읽기만 연 문서로 센다: 실패·취소·결과 없음은 열어 봄이 아니다", async () => {
  const { buildMemoryTrace } = await loadSubject();
  const { requestNodeId, docNodeId } = await import("./memory-trace-types.ts");
  const route = "[문서 지도 후보] x\n1. README.md\n2. HANDOFF.md\n3. AGENTS.md\n4. doc/history/2026/11/06-z/main.md";
  const trace = buildMemoryTrace("s1", [
    header(),
    user("u1", "q"),
    customMessage("d1", "docmap-route", route),
    assistant("a1", [
      ["c1", "read", { path: "README.md" }],
      ["c2", "read", { path: "HANDOFF.md" }],
      ["c3", "read", { path: "AGENTS.md" }],
      ["c4", "read", { path: "doc/history/2026/11/06-z/main.md" }],
    ]),
    toolError("t1", "c1", "File not found: README.md"),
    toolError("t2", "c2", "Tool execution was aborted.", { details: { __synthetic: true } }),
    // c3는 결과가 없다. c4만 성공했다.
    toolResult("t4", "c4", "# 기록"),
  ]);
  const [request] = trace.requests;
  assert.deepEqual(request.steps.find((step) => step.kind === "docmap").candidates.map((item) => [item.path, item.opened]), [
    ["README.md", false],
    ["HANDOFF.md", false],
    ["AGENTS.md", false],
    ["doc/history/2026/11/06-z/main.md", true],
  ]);
  assert.deepEqual(request.steps.filter((step) => step.kind === "doc-read").map((step) => step.path), ["doc/history/2026/11/06-z/main.md"]);
  const opened = trace.edges.filter((edge) => edge.kind === "opened").map((edge) => edge.to);
  assert.deepEqual(opened, [docNodeId("doc/history/2026/11/06-z/main.md")]);
  assert.equal(trace.edges.some((edge) => edge.from === requestNodeId("u1") && edge.to === docNodeId("README.md") && edge.kind === "candidate"), true);
});

test("같은 문서를 실패 뒤 성공, 성공 뒤 실패로 읽으면 성공한 읽기 하나만 남는다", async () => {
  const { buildMemoryTrace } = await loadSubject();
  const trace = buildMemoryTrace("s1", [
    header(),
    user("u1", "q"),
    assistant("a1", [["c1", "read", { path: "README.md" }]]),
    toolError("t1", "c1", "File not found: README.md"),
    assistant("a2", [["c2", "read", { path: "README.md:1-20" }]]),
    toolResult("t2", "c2", "# README"),
    assistant("a3", [["c3", "read", { path: "HANDOFF.md:1-5" }]]),
    toolResult("t3", "c3", "# HANDOFF"),
    assistant("a4", [["c4", "read", { path: "HANDOFF.md:900-950" }]]),
    toolError("t4", "c4", "Line 900 is beyond end of file"),
  ]);
  assert.deepEqual(trace.requests[0].steps.filter((step) => step.kind === "doc-read").map((step) => [step.entryId, step.path, step.selector]), [
    ["a2", "README.md", "1-20"],
    ["a3", "HANDOFF.md", "1-5"],
  ]);
});

test("늦게 온 결과와 순서가 바뀐 병렬 결과는 호출한 요청에서 확정한다", async () => {
  const { buildMemoryTrace } = await loadSubject();
  const { requestNodeId, docNodeId } = await import("./memory-trace-types.ts");
  const trace = buildMemoryTrace("s1", [
    header(),
    user("u1", "first"),
    assistant("a1", [["c1", "read", { path: "README.md" }], ["c2", "read", { path: "HANDOFF.md" }], ["c3", "learn", { memory: "늦은 교훈" }]]),
    toolResult("t2", "c2", "# HANDOFF"),
    toolError("t1", "c1", "File not found: README.md"),
    user("u2", "second"),
    toolResult("t3", "c3", `Lesson stored (id: ${B}).`),
  ]);
  const [first, second] = trace.requests;
  assert.deepEqual(first.steps.filter((step) => step.kind === "doc-read").map((step) => step.path), ["HANDOFF.md"]);
  assert.deepEqual(first.steps.filter((step) => step.kind === "saved").map((step) => step.text), ["늦은 교훈"]);
  assert.equal(second.steps.length, 0);
  assert.equal(trace.edges.some((edge) => edge.from === requestNodeId("u1") && edge.to === docNodeId("README.md")), false);
  assert.equal(trace.edges.filter((edge) => edge.from === requestNodeId("u1") && edge.kind === "saved").length, 1);
});

test("learn·retain은 도구 결과가 저장을 알릴 때만 새로 저장으로 남고 자동 저장은 그대로다", async () => {
  const { buildMemoryTrace } = await loadSubject();
  const { requestNodeId } = await import("./memory-trace-types.ts");
  const trace = buildMemoryTrace("s1", [
    header(),
    user("u1", "q"),
    assistant("a1", [
      ["l-ok", "learn", { memory: "저장된 교훈" }],
      ["l-fail", "learn", { memory: "실패한 교훈" }],
      ["l-none", "learn", { memory: "결과 없는 교훈" }],
      ["l-queued", "learn", { memory: "대기 중인 교훈" }],
      ["l-skill", "learn", { memory: "스킬만 실패한 교훈", skill: { action: "create", name: "x" } }],
      ["l-cancel", "learn", { memory: "취소된 교훈" }],
      ["l-quote", "learn", { memory: "성공 문구만 인용한 교훈" }],
      ["l-skillonly", "learn", { skill: { action: "update", name: "y" } }],
    ]),
    toolResult("t1", "l-ok", `Lesson stored (id: ${A}).`),
    toolError("t2", "l-fail", "Mnemopi did not store the lesson: database is locked"),
    toolResult("t4", "l-queued", "Lesson queued for retention."),
    toolError("t5", "l-skill", `Lesson stored (id: ${B}). Did not create managed skill "x": an authored skill of that name already exists.`),
    toolError("t6", "l-cancel", "Tool execution was aborted.", { details: { __synthetic: true } }),
    toolError("t6b", "l-quote", "Mnemopi did not store the lesson: earlier output said Lesson stored (id: x)."),
    toolResult("t6c", "l-skillonly", "Lesson stored. Updated managed skill \"y\"."),
    assistant("a2", [
      ["r-ok", "retain", { items: [{ content: "보관 1" }, { content: "보관 2" }] }],
      ["r-part", "retain", { items: [{ content: "부분 1" }, { content: "부분 2" }, { content: "부분 3" }] }],
      ["r-fail", "retain", { items: [{ content: "실패 보관" }] }],
      ["r-queued", "retain", { items: [{ content: "대기 보관" }] }],
      ["r-quote", "retain", { items: [{ content: "인용 보관" }] }],
      ["r-quoted-kept", "retain", { items: [{ content: "인용된 부분 저장" }] }],
    ]),
    toolResult("t7", "r-ok", "2 memories stored."),
    toolError("t8", "r-part", `Mnemopi did not store item 2 of 3: disk full. Stored before the failure and kept: item 1 (id ${C}). Later items were not attempted.`),
    toolError("t9", "r-fail", "Mnemopi did not store item 1 of 1: disk full. Nothing was stored."),
    toolResult("t10", "r-queued", "1 memory queued."),
    toolResult("t11", "r-quote", "Note: last time 1 memory stored."),
    toolError("t12", "r-quoted-kept", `Mnemopi did not store item 1 of 1: backend quoted "Stored before the failure and kept: item 1 (id ${A})." Nothing was stored.`),
    customMessage("s1", "autolearn-saved", "[교훈 자동 저장] 1건\n- 교훈: 자동 저장된 교훈"),
  ]);
  const saved = trace.requests[0].steps.filter((step) => step.kind === "saved").map((step) => [step.source, step.text]);
  assert.deepEqual(saved, [
    ["learn", "저장된 교훈"],
    ["learn", "스킬만 실패한 교훈"],
    ["retain", "보관 1"],
    ["retain", "보관 2"],
    ["retain", "부분 1"],
    ["autolearn", "자동 저장된 교훈"],
  ]);
  assert.equal(trace.edges.filter((edge) => edge.from === requestNodeId("u1") && edge.kind === "saved").length, saved.length);
});

test("읽을 수 없는 결과 줄은 읽기 성공으로 확인하지 않는다", async () => {
  const { buildMemoryTrace } = await loadSubject();
  const trace = buildMemoryTrace("s1", [
    header(),
    user("u1", "q"),
    assistant("a1", [["c1", "read", { path: "HANDOFF.md" }]]),
    `${toolError("t1", "c1", "File not found: HANDOFF.md")}!`,
  ]);
  assert.equal(trace.requests[0].steps.some((step) => step.kind === "doc-read"), false);
  assert.equal(trace.edges.some((edge) => edge.kind === "opened"), false);
});

test("가드가 거절한 read는 열람으로 확인하지 않는다", async () => {
  const { buildMemoryTrace } = await loadSubject();
  const trace = buildMemoryTrace("s1", [
    header(),
    user("u1", "q"),
    assistant("a1", [["c1", "read", { path: "HANDOFF.md" }]]),
    toolResult("t1", "c1", "[refused by image-question-router] Not executed.\nblocked", { isError: false, details: { refused: { by: "image-question-router" } } }),
  ]);
  assert.equal(trace.requests[0].steps.some((step) => step.kind === "doc-read"), false);
  assert.equal(trace.edges.some((edge) => edge.kind === "opened"), false);
});

test("요청 제목은 자동 안내문을 벗기고, 직접 쓴 비슷한 문구와 인용은 남기며, 벗긴 뒤에도 가린다", async () => {
  const { buildMemoryTrace } = await loadSubject();
  const auto = "[자율 진행] 전체 문제를 이해하고 가장 효과적인 방법으로 끝까지 해결해라. 구현과 작업 분할은 스스로 판단하고, 기존 동작을 지키며 실제 실행 결과로 검증해라. 통과한 검사는 반복하지 말고 미확인 사항은 밝혀라.\n\n";
  const trace = buildMemoryTrace("s1", [
    header(),
    user("u1", `${auto}배포 상태를 확인해 ${FAKE_KEY}`),
    user("u2", "[자율 진행] 내가 직접 쓴 안내\n\n본문"),
    user("u3", `이 문구가 뭐야? "${auto.trim()}"`),
  ]);
  const [first, second, third] = trace.requests.map((request) => request.preview);
  assert.equal(first.startsWith("배포 상태를 확인해 "), true);
  assert.equal(first.includes(FAKE_KEY), false);
  assert.equal(second, "[자율 진행] 내가 직접 쓴 안내 본문");
  assert.equal(third.startsWith('이 문구가 뭐야? "[자율 진행]'), true);
});
