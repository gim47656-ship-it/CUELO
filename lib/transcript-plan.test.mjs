import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  return import("./transcript-plan.ts");
}

function user(text) {
  return { role: "user", content: text };
}

function assistant(content, extra = {}) {
  return { role: "assistant", content, model: "m", provider: "p", ...extra };
}

function text(value) {
  return { type: "text", text: value };
}

function toolCall(id) {
  return { type: "toolCall", toolCallId: id, toolName: "bash", input: {} };
}

function shape(plan) {
  return plan.map((item) => (item.kind === "answer"
    ? `answer:${item.blocks.map((block) => block.text ?? block.type).join("|")}`
    : item.kind === "process" ? `process:${item.messageCount}` : `message:${item.idx}`));
}

test("surfaces both conclusions when a turn concludes twice", async () => {
  const { buildTranscriptRenderPlan } = await loadSubject();
  const plan = buildTranscriptRenderPlan([
    user("go"),
    assistant([text("Removing the plugin now."), toolCall("a")]),
    { role: "toolResult", toolCallId: "a", content: [text("ok")] },
    assistant([text("Done. Plugin removed.")]),
  ]);

  assert.deepEqual(shape(plan), [
    "message:0",
    "answer:Removing the plugin now.",
    "process:1",
    "answer:Done. Plugin removed.",
  ]);
});

test("folds only tool calls and thinking, never prose", async () => {
  const { buildTranscriptRenderPlan } = await loadSubject();
  const plan = buildTranscriptRenderPlan([
    user("go"),
    assistant([{ type: "thinking", thinking: "hmm" }, toolCall("a")]),
    assistant([toolCall("b")]),
    assistant([text("Final answer")]),
  ]);

  const [, group] = plan;
  assert.equal(group.kind, "process");
  assert.equal(group.messageCount, 2);
  assert.equal(group.toolCallCount, 2);
  assert.equal(group.turnHasAnswer, true);
  assert.deepEqual(shape(plan), ["message:0", "process:2", "answer:Final answer"]);
});

test("keeps a process-only turn expanded by default", async () => {
  const { buildTranscriptRenderPlan } = await loadSubject();
  const plan = buildTranscriptRenderPlan([
    user("go"),
    assistant([toolCall("a")]),
  ]);

  assert.equal(plan[1].kind, "process");
  assert.equal(plan[1].turnHasAnswer, false);
});

test("splits a message into folded tool calls and a standalone answer", async () => {
  const { buildTranscriptRenderPlan } = await loadSubject();
  const plan = buildTranscriptRenderPlan([
    user("go"),
    assistant([toolCall("a"), text("Answer after the call")]),
  ]);

  const [, group, answer] = plan;
  assert.deepEqual(group.entries, [{ idx: 1, blocks: [toolCall("a")] }]);
  assert.deepEqual(answer.blocks, [text("Answer after the call")]);
});

test("attributes tool calls to the answer that follows them", async () => {
  const { buildTranscriptRenderPlan } = await loadSubject();
  const plan = buildTranscriptRenderPlan([
    user("go"),
    assistant([text("First"), toolCall("a")]),
    assistant([toolCall("b")]),
    assistant([text("Second")]),
  ]);

  const answers = plan.filter((item) => item.kind === "answer");
  assert.deepEqual(answers[0].precedingBlocks, []);
  assert.deepEqual(
    answers[1].precedingBlocks.map((block) => block.toolCallId),
    ["a", "b"],
  );
});

test("renders a provider error as the answer of its turn", async () => {
  const { buildTranscriptRenderPlan } = await loadSubject();
  const plan = buildTranscriptRenderPlan([
    user("go"),
    assistant([toolCall("a")]),
    assistant([], { stopReason: "error", errorMessage: "boom" }),
  ]);

  assert.deepEqual(shape(plan), ["message:0", "process:1", "answer:"]);
  assert.equal(plan[1].turnHasAnswer, true);
});

test("a cutoff stays visible without text until another answer in that turn replaces it", async () => {
  const { buildTranscriptRenderPlan, partitionTranscriptPlan } = await loadSubject();
  const messages = [user("go"), assistant([], { stopReason: "length" })];
  for (const isStreaming of [false, true]) {
    const view = (rows) => partitionTranscriptPlan(rows, buildTranscriptRenderPlan(rows, { isStreaming })).main;
    assert.deepEqual(shape(view(messages)), ["message:0", "answer:"]);
    assert.deepEqual(shape(view([...messages, assistant([text("continued")])])), ["message:0", "answer:continued"]);
    assert.deepEqual(shape(view([...messages, user("next")])), ["message:0", "answer:", "message:2"]);
  }
});

// 2026-11-13 실측: Anthropic 소켓 끊김 15건이 모두 같은 턴의 다음 응답으로 이어졌는데, 실패한 시도가
// 턴의 답처럼 빨간 상자로 남아 「오류가 많다」로 보였다.
test("a provider error the core retried within the turn is work log, not the turn's answer", async () => {
  const { buildTranscriptRenderPlan } = await loadSubject();
  const socketClosed = { stopReason: "error", errorMessage: "The socket connection was closed unexpectedly before the response completed" };
  const plan = buildTranscriptRenderPlan([
    user("go"),
    assistant([toolCall("a")]),
    assistant([], socketClosed),
    assistant([text("Done.")]),
  ]);

  assert.deepEqual(shape(plan), ["message:0", "process:2", "answer:Done."]);
  assert.deepEqual(plan[1].entries.map((entry) => entry.idx), [1, 2]);
});

test("the streaming tail also files a retried provider error under the work log", async () => {
  const { buildTranscriptRenderPlan, partitionTranscriptPlan } = await loadSubject();
  const messages = [
    user("go"),
    assistant([], { stopReason: "error", errorMessage: "socket closed" }),
    assistant([toolCall("b")]),
  ];
  const { main, process } = partitionTranscriptPlan(messages, buildTranscriptRenderPlan(messages, { isStreaming: true }));

  assert.equal(main.filter((item) => item.kind === "answer").length, 0);
  assert.deepEqual(process.flatMap((group) => group.entries.map((entry) => entry.idx)), [1, 2]);
});

test("text a retried attempt streamed before failing stays in the work log in settled and live turns", async () => {
  const { buildTranscriptRenderPlan, partitionTranscriptPlan } = await loadSubject();
  const messages = [
    user("go"),
    assistant([text("partial")], { stopReason: "error", errorMessage: "socket closed" }),
    assistant([text("Done.")]),
  ];

  assert.deepEqual(shape(buildTranscriptRenderPlan(messages)), ["message:0", "process:1", "answer:Done."]);
  const { main, process } = partitionTranscriptPlan(messages, buildTranscriptRenderPlan(messages, { isStreaming: true }));
  assert.deepEqual(main.filter((item) => item.kind === "answer").map((item) => item.idx), [2]);
  assert.deepEqual(process.flatMap((group) => group.entries.map((entry) => entry.idx)), [1]);
});

test("leaves the streaming tail flat", async () => {
  const { buildTranscriptRenderPlan } = await loadSubject();
  const messages = [
    user("go"),
    assistant([toolCall("a")]),
    assistant([text("partial")]),
  ];

  assert.deepEqual(
    shape(buildTranscriptRenderPlan(messages, { isStreaming: true })),
    ["message:0", "message:1", "message:2"],
  );
  assert.deepEqual(
    shape(buildTranscriptRenderPlan(messages, { sessionBusy: true })),
    ["message:0", "message:1", "message:2"],
  );
});

test("anchors a post-compaction turn on the compaction summary", async () => {
  const { buildTranscriptRenderPlan } = await loadSubject();
  const plan = buildTranscriptRenderPlan([
    { role: "custom", customType: "compaction", content: "summary", display: true },
    assistant([toolCall("a")]),
    assistant([text("After compaction")]),
  ]);

  assert.deepEqual(shape(plan), ["message:0", "process:1", "answer:After compaction"]);
});

test("folds custom notices that arrive mid-turn", async () => {
  const { buildTranscriptRenderPlan } = await loadSubject();
  const plan = buildTranscriptRenderPlan([
    user("go"),
    { role: "custom", customType: "notice", content: "job done", display: true },
    assistant([text("Result")]),
  ]);

  assert.deepEqual(plan[1].entries, [{ idx: 1 }]);
  assert.deepEqual(shape(plan), ["message:0", "process:1", "answer:Result"]);
});

test("keeps the auto-learn saved notice in the conversation, but folds it when hidden", async () => {
  const { buildTranscriptRenderPlan, partitionTranscriptPlan } = await loadSubject();
  const notice = (display) => ({ role: "custom", customType: "autolearn-saved", content: "[교훈 자동 저장]", display });
  for (const options of [{}, { sessionBusy: true }]) {
    const messages = [user("go"), assistant([text("Done.")]), notice(true), notice(false)];
    const { main, process } = partitionTranscriptPlan(messages, buildTranscriptRenderPlan(messages, options));
    assert.ok(main.some((item) => item.kind === "message" && item.idx === 2), "visible notice stays in the conversation");
    assert.equal(main.some((item) => item.kind === "message" && item.idx === 3), false, "hidden notice never reaches the conversation");
    assert.deepEqual(process.flatMap((g) => g.entries.map((e) => e.idx)), [3]);
  }
});

const INTERPRETER_PREAMBLE = "[interpreter] English rendering of the user's latest message (machine translation for you). The Korean original above stays authoritative for exact wording, quotes, names and approvals. Keep replying to the user in Korean.";
function inputTranslation(english, content = `${INTERPRETER_PREAMBLE}\n\n${english}`) {
  return { role: "custom", customType: "user-input-translation", content, display: false, attribution: "agent" };
}

test("moves a user-input translation under the nearest earlier user message, settled or live", async () => {
  const { buildTranscriptRenderPlan, partitionTranscriptPlan, collectUserInputTranslations } = await loadSubject();
  const reminder = { role: "custom", customType: "todo-reminder", content: "todo", display: false };
  // 실행 중 끼어든 둘째 메시지의 통역은 aside라 도구 호출 뒤에야 도착한다.
  const messages = [
    user("첫 질문"),
    assistant([text("A")]),
    user("둘째 질문"),
    assistant([toolCall("a")]),
    { role: "toolResult", toolCallId: "a", content: [text("ok")] },
    inputTranslation("Second question\n\nwith two paragraphs"),
    reminder,
    assistant([text("Done.")]),
  ];
  assert.deepEqual([...collectUserInputTranslations(messages)], [[2, "Second question\n\nwith two paragraphs"]]);
  for (const options of [{}, { sessionBusy: true }]) {
    const { main, process } = partitionTranscriptPlan(messages, buildTranscriptRenderPlan(messages, options));
    const rendered = [...main.map((item) => item.idx), ...process.flatMap((group) => group.entries.map((entry) => entry.idx))];
    assert.equal(rendered.includes(5), false, "the translation is not its own row anywhere");
    assert.ok(process.some((group) => group.entries.some((entry) => entry.idx === 6)), "other hidden custom messages stay in the work log");
  }
});

test("shows the whole translation when the interpreter preamble is missing, and keeps an orphan in the work log", async () => {
  const { buildTranscriptRenderPlan, partitionTranscriptPlan, collectUserInputTranslations } = await loadSubject();
  const unframed = [user("질문"), inputTranslation(null, "Plain English without a preamble")];
  assert.deepEqual([...collectUserInputTranslations(unframed)], [[0, "Plain English without a preamble"]]);
  const blocks = [user("질문"), inputTranslation(null, [text(`${INTERPRETER_PREAMBLE}\n\nFrom blocks`)])];
  assert.equal(collectUserInputTranslations(blocks).get(0), "From blocks");
  // 본문이 빈 통역도 사용자 메시지에 붙는다(토글은 남고 머리말은 떼어진다).
  const emptyBody = [user("질문"), inputTranslation("")];
  assert.equal(collectUserInputTranslations(emptyBody).get(0), "");

  const orphan = [inputTranslation("No user before me"), user("go"), assistant([text("Done.")])];
  assert.equal(collectUserInputTranslations(orphan).size, 0);
  const { process } = partitionTranscriptPlan(orphan, buildTranscriptRenderPlan(orphan));
  assert.deepEqual(process.flatMap((group) => group.entries.map((entry) => entry.idx)), [0]);
});

test("keeps the conversation free of process items while losing nothing", async () => {
  const { buildTranscriptRenderPlan, partitionTranscriptPlan } = await loadSubject();
  const messages = [
    user("go"),
    assistant([{ type: "thinking", thinking: "hmm" }, text("Removing it."), toolCall("a")]),
    { role: "toolResult", toolCallId: "a", content: [text("ok")] },
    { role: "custom", customType: "notice", content: "job done", display: true },
    assistant([text("Done.")]),
  ];
  const { main, process } = partitionTranscriptPlan(messages, buildTranscriptRenderPlan(messages));

  assert.deepEqual(shape(main), ["message:0", "answer:Removing it.", "answer:Done."]);
  assert.equal(main.some((item) => item.kind === "process"), false);
  assert.equal(process.length, 1);
  assert.equal(process[0].anchorIdx, 0);
  // thinking run, toolCall run and the custom notice. The toolResult message is
  // not a plan item of its own - the renderer pairs it with its toolCall.
  assert.deepEqual(process[0].entries.map((entry) => entry.idx), [1, 1, 3]);
  assert.equal(process[0].toolCallCount, 1);
});

test("classifies the streaming tail instead of leaking tool calls into the conversation", async () => {
  const { buildTranscriptRenderPlan, partitionTranscriptPlan } = await loadSubject();
  const messages = [
    user("go"),
    assistant([toolCall("a")]),
    assistant([text("partial")]),
  ];
  const { main, process } = partitionTranscriptPlan(
    messages,
    buildTranscriptRenderPlan(messages, { isStreaming: true }),
  );

  assert.deepEqual(shape(main), ["message:0", "answer:partial"]);
  assert.deepEqual(process.map((group) => group.entries.map((entry) => entry.idx)), [[1]]);
  assert.equal(process[0].toolCallCount, 1);
});

test("keeps a provider error visible in the conversation", async () => {
  const { buildTranscriptRenderPlan, partitionTranscriptPlan } = await loadSubject();
  const messages = [
    user("go"),
    assistant([toolCall("a")], { stopReason: "error", errorMessage: "provider exploded" }),
  ];
  const { main } = partitionTranscriptPlan(
    messages,
    buildTranscriptRenderPlan(messages, { isStreaming: true }),
  );

  assert.equal(main.filter((item) => item.kind === "answer").length, 1);
});

test("routes a shell command the user ran into the work log", async () => {
  const { buildTranscriptRenderPlan, partitionTranscriptPlan } = await loadSubject();
  const messages = [
    user("go"),
    { role: "bashExecution", command: "ls", output: "a\nb", exitCode: 0 },
    assistant([text("Done.")]),
  ];
  const { main, process } = partitionTranscriptPlan(messages, buildTranscriptRenderPlan(messages));

  assert.deepEqual(shape(main), ["message:0", "answer:Done."]);
  assert.deepEqual(process.map((group) => [group.anchorIdx, group.entries.map((entry) => entry.idx)]), [[0, [1]]]);
});

function commandOutput(content, timestamp) {
  return { role: "custom", customType: "command", content, display: true, timestamp };
}

test("keeps a slash command result in the conversation of its turn", async () => {
  const { buildTranscriptRenderPlan, partitionTranscriptPlan } = await loadSubject();
  const messages = [
    user("go"),
    assistant([toolCall("a")]),
    { role: "toolResult", toolCallId: "a", content: [text("ok")] },
    commandOutput("Fast mode is on."),
    assistant([text("Done.")]),
  ];
  for (const options of [{}, { sessionBusy: true }]) {
    const { main, process } = partitionTranscriptPlan(messages, buildTranscriptRenderPlan(messages, options));
    const command = main.find((item) => item.kind === "message" && item.idx === 3);
    assert.equal(command?.anchorIdx, 0, "the result belongs to the running turn, not a turn of its own");
    assert.equal(process.some((group) => group.entries.some((entry) => entry.idx === 3)), false);
  }
});

test("re-applies local command results after a transcript reload without duplicating them", async () => {
  const { withLocalCommandOutputs } = await loadSubject();
  const first = commandOutput("Fast mode is on.", 150);
  const second = commandOutput("Fast mode is on.", 150);
  const outputs = [
    { entryId: "local-command:1", baseEntryId: "u1", message: first },
    { entryId: "local-command:2", baseEntryId: "u1", message: second },
  ];
  const server = [
    { ...user("go"), timestamp: 100 },
    assistant([toolCall("a")], { timestamp: 150 }),
    assistant([text("Done.")], { timestamp: 200 }),
  ];
  const once = withLocalCommandOutputs(server, ["u1", "a1", "a2"], outputs);
  assert.deepEqual(once.messages, [server[0], server[1], first, second, server[2]], "ties stay after the server message, in arrival order");
  assert.deepEqual(once.entryIds, ["u1", "a1", "local-command:1", "local-command:2", "a2"]);

  const again = withLocalCommandOutputs(once.messages, once.entryIds, outputs);
  assert.deepEqual(again, once);

  const withTail = withLocalCommandOutputs([...server, first], ["u1", "a1", "a2"], outputs);
  assert.deepEqual(withTail, once, "a result still sitting in the live tail is moved, not copied");
});

test("does not carry a local command result into a branch without its base entry", async () => {
  const { withLocalCommandOutputs } = await loadSubject();
  const output = commandOutput("Fast mode is on.", 150);
  const branch = withLocalCommandOutputs(
    [{ ...user("other"), timestamp: 300 }],
    ["u2"],
    [{ entryId: "local-command:1", baseEntryId: "a1", message: output }],
  );
  assert.deepEqual(branch.entryIds, ["u2"]);
  assert.equal(branch.messages.includes(output), false);
});

function imageCall(id, toolName, input) {
  return { type: "toolCall", toolCallId: id, toolName, input };
}

function toolImageIds(blocks) {
  return blocks.filter((block) => block.toolImage).map((block) => block.toolImage.toolCallId);
}

test("puts the images a tool made or inspected into the turn's conversation", async () => {
  const { buildTranscriptRenderPlan, partitionTranscriptPlan } = await loadSubject();
  const messages = [
    user("draw it"),
    assistant([text("Drawing."), imageCall("gen", "generate_image", { subject: "cat" })]),
    { role: "toolResult", toolCallId: "gen", toolName: "generate_image", content: [text("Generated 1 image(s)")], details: { imagePaths: ["/tmp/omp-image-1.webp"] } },
    assistant([imageCall("look", "read", { path: "shots/cat.png" }), toolCall("sh")]),
    // 초기 기록은 base64 를 빼고 오므로 결과에는 이미지 블록이 없다. 호출 구조로 고른다.
    { role: "toolResult", toolCallId: "look", toolName: "read", content: [text("Read image file [image/png]")] },
    { role: "toolResult", toolCallId: "sh", toolName: "bash", content: [text("ok")] },
    assistant([text("Here it is.")]),
  ];
  const { main } = partitionTranscriptPlan(messages, buildTranscriptRenderPlan(messages));

  assert.deepEqual(shape(main), ["message:0", "answer:Drawing.", "answer:image|image|Here it is."]);
  assert.deepEqual(toolImageIds(main[2].blocks), ["gen", "look"], "이미지는 그 뒤 첫 답 앞에 온다");
  // 파일 요약이 쓰는 앞선 작업 블록은 그대로다.
  assert.deepEqual(main[2].precedingBlocks.map((block) => block.toolCallId), ["gen", "look", "sh"]);
});

test("closes a turn with its images when no answer follows, settled or live", async () => {
  const { buildTranscriptRenderPlan, partitionTranscriptPlan } = await loadSubject();
  const messages = [
    user("draw it"),
    assistant([imageCall("gen", "write", { path: "xd://generate_image", content: "{}" })]),
    { role: "toolResult", toolCallId: "gen", toolName: "write", content: [text("Generated 1 image(s)")] },
  ];
  for (const options of [{}, { sessionBusy: true }]) {
    const { main, process } = partitionTranscriptPlan(messages, buildTranscriptRenderPlan(messages, options));
    assert.deepEqual(shape(main), ["message:0", "answer:image"]);
    assert.equal(main[1].idx, 1);
    assert.deepEqual(toolImageIds(main[1].blocks), ["gen"]);
    assert.deepEqual(main[1].precedingBlocks, []);
    assert.equal(process[0].toolCallCount, 1, "호출 자체는 작업 로그에 남는다");
  }
});

test("renders a mounted command's image after loading a 19.1.0 transcript", async () => {
  const { buildTranscriptRenderPlan, partitionTranscriptPlan } = await loadSubject();
  const messages = [
    user("draw it"),
    assistant([imageCall("gen", "bash", { command: "generate_image --subject cat" })]),
    { role: "toolResult", toolCallId: "gen", toolName: "bash",
      content: [text("[1 tool result image omitted from initial history payload: image/png, ~68 bytes]")],
      details: { toolCommands: [{ tool: "generate_image", mode: "execute", exitCode: 0 }] } },
    assistant([text("Here it is.")]),
  ];
  const { main } = partitionTranscriptPlan(messages, buildTranscriptRenderPlan(messages));
  assert.deepEqual(toolImageIds(main.at(-1).blocks), ["gen"]);
});

test("shows the images an eval cell printed after the history dropped their data", async () => {
  const { buildTranscriptRenderPlan, partitionTranscriptPlan } = await loadSubject();
  const messages = [
    user("plot it"),
    assistant([
      imageCall("plot", "eval", { code: "print(img)" }),
      imageCall("calc", "eval", { code: "print(1)" }),
      imageCall("grep", "eval", { code: "print(src)" }),
    ]),
    // 다시 연 기록은 이미지 데이터를 빼고 이 안내 문구를 마지막 블록으로 남긴다.
    { role: "toolResult", toolCallId: "plot", toolName: "eval", content: [text("<PIL.Image.Image>"), text("[1 tool result image omitted from initial history payload: image/webp, ~236 bytes]")] },
    { role: "toolResult", toolCallId: "calc", toolName: "eval", content: [text("1")] },
    // 같은 구절을 출력만 한 셀은 그림이 없다.
    { role: "toolResult", toolCallId: "grep", toolName: "eval", content: [text("text: `[...] omitted from initial history payload${mimeText}`")] },
    assistant([text("Plotted.")]),
  ];
  const { main } = partitionTranscriptPlan(messages, buildTranscriptRenderPlan(messages));
  assert.deepEqual(toolImageIds(main.at(-1).blocks), ["plot"], "그림을 낸 셀만 썸네일 대상이다");
});

test("leaves ordinary, failed and unfinished tool calls out of the conversation", async () => {
  const { buildTranscriptRenderPlan, partitionTranscriptPlan } = await loadSubject();
  const messages = [
    user("go"),
    assistant([
      toolCall("sh"),
      imageCall("txt", "read", { path: "notes.md" }),
      imageCall("vision", "read", { path: "shot.png?q=what is this" }),
      imageCall("broken", "generate_image", { subject: "x" }),
      imageCall("running", "generate_image", { subject: "y" }),
    ]),
    { role: "toolResult", toolCallId: "sh", toolName: "bash", content: [text("ok")] },
    { role: "toolResult", toolCallId: "txt", toolName: "read", content: [text("# notes")] },
    { role: "toolResult", toolCallId: "vision", toolName: "read", content: [text("a cat")] },
    { role: "toolResult", toolCallId: "broken", toolName: "generate_image", content: [text("failed")], isError: true },
    assistant([text("Done.")]),
  ];
  const { main } = partitionTranscriptPlan(messages, buildTranscriptRenderPlan(messages));
  assert.deepEqual(shape(main), ["message:0", "answer:Done."]);
});

test("unknown OMP records and mixed runs retain block identities and work placement", async () => {
  const { buildTranscriptRenderPlan, partitionTranscriptPlan } = await loadSubject();
  const answer = text("한글\uD800");
  const extra = { type: "futureBlock", payload: [1, 2] };
  const call = toolCall("future");
  const messages = [
    user("go"),
    assistant([text("first"), { type: "thinking", thinking: "hidden" }, extra, call]),
    { role: "futureNotice", content: "" },
    { role: "custom", customType: "command", content: "result" },
    assistant([answer]),
  ];
  const plan = buildTranscriptRenderPlan(messages, { hideThinking: true });
  const { main, process } = partitionTranscriptPlan(messages, plan);
  assert.deepEqual(shape(main), ["message:0", "answer:first", "message:3", "answer:한글\uD800"]);
  assert.equal(main[3], plan.at(-1));
  assert.equal(main[3].blocks[0], answer);
  assert.equal(main[3].precedingBlocks[0], extra);
  assert.equal(main[3].precedingBlocks[1], call);
  assert.deepEqual(process, [{
    anchorIdx: 0, messageCount: 2, toolCallCount: 1,
    entries: [{ idx: 1, blocks: [extra, call], afterMainIndex: 1 }, { idx: 2, afterMainIndex: 1 }],
  }]);
  assert.equal("afterMainIndex" in plan[2].entries[0], false);
});

test("a nested transcript read cannot overwrite a large plan during decoding", async () => {
  const { buildTranscriptRenderPlan, partitionTranscriptPlan } = await loadSubject();
  const messages = [user("go"), assistant(Array.from({ length: 4096 }, (_, i) => i % 2 ? text(`${i}`) : toolCall(`${i}`)))];
  const plan = buildTranscriptRenderPlan(messages);
  const entry = plan[1].entries[0];
  const blocks = entry.blocks;
  let nested;
  Object.defineProperty(entry, "blocks", { enumerable: true, get() {
    nested = buildTranscriptRenderPlan([...Array.from({ length: 60 }, () => user("earlier")), user("nested"), assistant([text("ok")])]);
    return blocks;
  } });
  const { main, process } = partitionTranscriptPlan(messages, plan);
  assert.deepEqual(shape(nested.slice(-2)), ["message:60", "answer:ok"]);
  assert.equal(main.length, 2049);
  assert.equal(main.at(-1).blocks[0].text, "4095");
  assert.equal(process[0].toolCallCount, 2048);
  assert.equal(process[0].entries.at(-1).afterMainIndex, 2047);
});

test("a message getter can grow native memory without altering a partially encoded transcript", async () => {
  const { buildTranscriptRenderPlan, partitionTranscriptPlan } = await loadSubject();
  const messages = Array.from({ length: 32 }, (_, i) => [user(`user ${i}`), assistant([text(`answer ${i}`)])]).flat();
  const expected = buildTranscriptRenderPlan(messages);
  const original = messages[33];
  let reads = 0;
  Object.defineProperty(messages, 33, { get() {
    if (++reads === 1) {
      const nested = buildTranscriptRenderPlan(Array.from({ length: 20000 }, () => user("nested")));
      assert.equal(nested.length, 20000);
    }
    return original;
  } });
  const actual = buildTranscriptRenderPlan(messages);
  assert.ok(reads);
  assert.deepEqual(actual, expected);
  const result = partitionTranscriptPlan(messages, actual);
  assert.deepEqual(result.main, expected);
  assert.deepEqual(result.process, []);
});

test("the same turn stays intact as a short transcript grows across planning and partition thresholds", async () => {
  const { buildTranscriptRenderPlan, partitionTranscriptPlan } = await loadSubject();
  const answer = text("계속");
  for (const size of [19, 20, 21, 47, 48, 49]) {
    const prefix = Array.from({ length: size - 5 }, () => user("earlier"));
    const messages = [...prefix, user("go"), assistant([text("partial")], { stopReason: "error" }),
      assistant([toolCall("a")]), { role: "futureEvent" }, assistant([answer])];
    for (const options of [{}, { isStreaming: true }]) {
      const plan = buildTranscriptRenderPlan(messages, options);
      const { main, process } = partitionTranscriptPlan(messages, plan);
      assert.equal(main.length, prefix.length + 2);
      assert.equal(main.at(-1).blocks[0], answer);
      assert.equal(process.length, 1);
      assert.equal(process[0].anchorIdx, prefix.length);
      assert.equal(process[0].toolCallCount, 1);
      assert.deepEqual(process[0].entries.map((entry) => [entry.idx, entry.afterMainIndex]),
        [1, 2, 3].map((offset) => [prefix.length + offset, prefix.length]));
    }
  }
});

test("native turns keep image results scoped and use the last result for duplicate call IDs", async () => {
  const { buildTranscriptRenderPlan, partitionTranscriptPlan } = await loadSubject();
  const call = () => assistant([imageCall("same", "generate_image", {})]);
  const result = (toolCallId, isError = false) => ({ role: "toolResult", toolCallId, isError, content: [text("done")] });
  const messages = [
    ...Array.from({ length: 50 }, () => user("earlier")),
    user("first"), call(), result("same"), assistant([text("first")]),
    user("unmatched"), call(), result("different"), assistant([text("second")]),
    user("failed"), call(), result("same"), result("same", true), assistant([text("third")]),
    user("missing"), call(), assistant([text("fourth")]),
    user("retried"), call(), result("same", true), result("same"), assistant([text("fifth")]),
  ];
  for (const sessionBusy of [false, true, false]) {
    const { main } = partitionTranscriptPlan(messages, buildTranscriptRenderPlan(messages, { sessionBusy }));
    assert.deepEqual(main.filter((item) => item.kind === "answer").map((item) => toolImageIds(item.blocks)),
      [["same"], [], [], [], ["same"]]);
  }
});

test("direct projection keeps separate flat and compacted image scopes and work offsets", async () => {
  const { buildTranscriptRenderPlan, partitionTranscriptPlan, renderTranscript } = await loadSubject();
  const image = id => assistant([imageCall(id, "generate_image", {})]);
  const result = toolCallId => ({ role: "toolResult", toolCallId, content: [text("ok")] });
  const compact = { role: "custom", customType: "compaction", content: "summary" };
  const answer = text("끝\uD800");
  const messages = [
    inputTranslation("orphan"), image("orphan"), result("orphan"), compact,
    assistant([text("dropped"), toolCall("retry")], { stopReason: "error" }),
    image("inner"), result("inner"), commandOutput("status", 1), assistant([answer]),
    user("first"), inputTranslation("first"), assistant([toolCall("file")]), compact,
    assistant([text("again")]), { role: "futureEvent" },
    user("live"), image("live"), result("live"), { role: "custom", customType: "time-matters" },
    assistant([{ type: "thinking", thinking: "" }, text("response"), toolCall("tail")]),
    assistant([], { stopReason: "length" }),
  ];
  for (const options of [{}, { sessionBusy: true }, { isStreaming: true, hideThinking: true }]) {
    const plan = buildTranscriptRenderPlan(messages, options);
    const split = renderTranscript(messages, options);
    assert.deepEqual(split, partitionTranscriptPlan(messages, plan, { hideThinking: options.hideThinking }));
    const answers = split.main.filter(item => item.kind === "answer");
    assert.deepEqual(answers.map(item => toolImageIds(item.blocks)), [["inner"], ["orphan"], [], ["live"], []]);
    assert.equal(answers[0].blocks[1], answer);
    assert.equal(answers[2].precedingBlocks.length, 0);
    assert.equal(split.process[0].entries[0].afterMainIndex, -1);
  }
});

test("reusing and replacing a history each sees the latest blocks and tool outcome", async () => {
  const { renderTranscript } = await loadSubject();
  const messages = [
    ...Array.from({ length: 48 }, () => user("old")), user("current"),
    assistant([imageCall("img", "generate_image", {})]),
    { role: "toolResult", toolCallId: "img", content: [] }, assistant([text("old")]),
  ];
  const saved = renderTranscript(messages);
  messages.at(-2).isError = true;
  messages.at(-1).content[0] = text("new");
  assert.deepEqual(shape(renderTranscript(messages).main.slice(-1)), ["answer:new"]);
  assert.deepEqual(shape(saved.main.slice(-1)), ["answer:image|old"]);
  const branch = Object.freeze([...messages.slice(0, -3), assistant([text("branch")])]);
  assert.deepEqual(shape(renderTranscript(branch).main.slice(-1)), ["answer:branch"]);
});

test("indexed local commands stay on their branch and out of untracked entry ids", async () => {
  const { withLocalCommandOutputs } = await loadSubject();
  const messages = Array.from({ length: 128 }, (_, i) => ({ ...user(`m${i}`), timestamp: i }));
  const ids = messages.slice(0, 120).map((_, i) => `id${i}`);
  const outputs = Array.from({ length: 40 }, (_, i) => ({
    entryId: `local-command:${i}`, baseEntryId: i === 0 ? "other" : "id10",
    message: commandOutput(`result ${i}`, i < 3 ? 124 : 25),
  }));
  messages[19].timestamp = 99;
  const once = withLocalCommandOutputs(messages, ids, outputs);
  assert.deepEqual(once.entryIds, [...ids.slice(0, 19), ...outputs.slice(3).map(o => o.entryId), ...ids.slice(19)]);
  assert.equal(once.messages.includes(outputs[0].message), false);
  assert.deepEqual(once.messages.slice(-5), [outputs[1].message, outputs[2].message, ...messages.slice(-3)]);
  assert.deepEqual(withLocalCommandOutputs(once.messages, once.entryIds, outputs), once);
});
