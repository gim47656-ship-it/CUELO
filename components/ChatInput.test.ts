import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatInput, ModelErrorBanner, ModelScopeWarningBanner, SUPER_MODE_INSTRUCTION, SUPER_MODE_MARKER, canRestoreUserMessage, dispatchSlashSubmission, filterModelOptions, getUserMessageText, getUserMessageDraftImages, prepareQueuedSubmission, prepareSuperModeSubmission, stripSuperModeHeader } from "./ChatInput";
import { clearDraft, getDraft, mergeRestoredQueuedMessages, mergeRestoredSubmissionDraft, mergeRestoredSubmissionText, rekeyDraft, setDraft } from "../lib/draft-store";
import { describeStoredAttachment } from "../lib/document-attachments";
import { I18nProvider } from "../hooks/useI18n";
import type { UserMessage } from "../lib/types";
import type { SlashCommandInfo } from "../lib/omp-types";
import type { BuiltinSlashCommandResult } from "../hooks/useAgentSession";


// The banners read their titles from the locale; the provider's first render is English.
const withI18n = (element: React.ReactElement) => renderToStaticMarkup(React.createElement(I18nProvider, null, element));

test("renders the upstream model error", () => {
  const html = withI18n(
    React.createElement(ModelErrorBanner, {
      error: "Invalid models.json schema:\nproviders.custom.models.0.id must not be empty",
    }),
  );

  assert.match(html, /role="alert"/);
  assert.match(html, /Model error/);
  assert.match(html, /providers\.custom\.models\.0\.id must not be empty/);
});

test("does not render an empty model error", () => {
  assert.equal(withI18n(React.createElement(ModelErrorBanner, { error: null })), "");
});

test("renders enabledModels scope warnings", () => {
  const html = withI18n(
    React.createElement(ModelScopeWarningBanner, {
      warnings: ['No models match pattern "ghost-gateway/*"'],
    }),
  );

  assert.match(html, /Model scope warning/);
  assert.match(html, /ghost-gateway/);
  assert.equal(withI18n(React.createElement(ModelScopeWarningBanner, { warnings: [] })), "");
});

test("keeps the model selector visible when a model error leaves no options", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onModelChange() {},
        isStreaming: false,
        modelError: "Invalid models.json schema",
        modelList: [],
        modelNames: {},
      }),
    ),
  );

  assert.match(html, />No models</);
  assert.match(html, /title="No available models"/);
});

test("the send button inserts the suggested next message when the composer is empty", () => {
  const render = (promptSuggestion: string | undefined, isStreaming: boolean) => renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onModelChange() {},
        isStreaming,
        promptSuggestion,
        modelList: [],
        modelNames: {},
      }),
    ),
  );
  const sendButton = (html: string) => html.match(/<button class="chat-composer-send"[^>]*>/)?.[0] ?? "";

  const suggested = sendButton(render("run the tests", false));
  assert.match(suggested, /aria-label="Insert suggestion"/);
  assert.doesNotMatch(suggested, /disabled/);

  assert.match(sendButton(render(undefined, false)), /disabled/);
  assert.doesNotMatch(render("run the tests", true), /Insert suggestion/);
});

test("shows and locks the optimistic model while a switch is pending", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onModelChange() {},
        isStreaming: false,
        model: { provider: "deepseek", modelId: "deepseek-v4-flash" },
        modelList: [{ provider: "deepseek", id: "deepseek-v4-flash", name: "DeepSeek V4 Flash" }],
        modelSwitching: true,
      }),
    ),
  );

  assert.match(html, /title="Switching model"/);
  assert.match(html, /aria-busy="true"/);
  assert.match(html, /disabled=""/);
  assert.match(html, />DeepSeek V4 Flash</);
  assert.match(html, /animation:spin 0\.8s linear infinite/);
});

test("filters model options by name and id", () => {
  const options = [
    { provider: "ollama", modelId: "qwen3:latest", name: "Qwen 3" },
    { provider: "anthropic", modelId: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
    { provider: "openai", modelId: "gpt-5.4", name: "GPT-5.4" },
  ];

  assert.deepEqual(filterModelOptions(options, "QWEN"), [options[0]]);
  assert.deepEqual(filterModelOptions(options, "claude-sonnet"), [options[1]]);
  assert.equal(filterModelOptions(options, "OpenAI").length, 0);
  assert.equal(filterModelOptions(options, "anthropic/claude").length, 0);
  assert.equal(filterModelOptions(options, "missing").length, 0);
  assert.equal(filterModelOptions(options, "  "), options);
});

test("restores text and base64 images when editing a user message", () => {
  // Legacy Anthropic-style image block (`source.media_type`), deliberately not the current ImageContent shape.
  const message = {
    role: "user",
    content: [
      { type: "text", text: "Review this image @src/example.ts " },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AQID" } },
    ],
  } as unknown as UserMessage;

  assert.equal(getUserMessageText(message), "Review this image @src/example.ts ");
  assert.deepEqual(getUserMessageDraftImages(message), [
    { data: "AQID", mimeType: "image/png" },
  ]);
});

test("restores legacy flat image entries when editing a user message", () => {
  // Legacy flat image entry without the current ImageContent fields.
  const message = {
    role: "user",
    content: [
      { type: "image", data: "AQID", mimeType: "image/jpeg" },
    ],
  } as unknown as UserMessage;

  assert.deepEqual(getUserMessageDraftImages(message), [
    { data: "AQID", mimeType: "image/jpeg" },
  ]);
});

test("does not restore a historical message over a pending image attachment", () => {
  assert.equal(canRestoreUserMessage("", 0, 0), true);
  assert.equal(canRestoreUserMessage("", 1, 0), false);
  assert.equal(canRestoreUserMessage("", 0, 1), false);
  assert.equal(canRestoreUserMessage("draft", 0, 0), false);
});

test("restores a cleared submission using the queued React state", () => {
  let value = "failed submission";
  const updates = [
    () => "",
    (current: string) => mergeRestoredSubmissionText("failed submission", current),
  ];

  for (const update of updates) value = update(value);

  assert.equal(value, "failed submission");
  assert.equal(
    mergeRestoredSubmissionText("failed submission", "new draft"),
    "failed submission\n\nnew draft",
  );
  assert.equal(
    mergeRestoredSubmissionText("failed submission", "failed submission"),
    "failed submission\n\nfailed submission",
  );
});

test("keeps a failed first submission recoverable across a composer remount", () => {
  const image = { data: "AQID", mimeType: "image/png" };
  const restored = mergeRestoredSubmissionDraft(
    "failed submission",
    [image],
    "",
    [],
  );

  assert.deepEqual(restored, {
    value: "failed submission",
    images: [image],
    documents: [],
  });
  assert.deepEqual(
    mergeRestoredSubmissionDraft("failed submission", [image], "new draft", []),
    {
      value: "failed submission\n\nnew draft",
      images: [image],
      documents: [],
    },
  );
});

test("preserves duplicate image attachments when restoring a submission", () => {
  const image = { data: "AQID", mimeType: "image/png" };
  const restored = mergeRestoredSubmissionDraft("", [image, image], "", [image]);

  assert.deepEqual(restored.images, [image, image, image]);
});

test("keeps image attachments in streaming steer and follow-up submissions", () => {
  const image = { data: "AQID", mimeType: "image/png", previewUrl: "blob:test" };
  const submission = prepareQueuedSubmission("", [image], [], false);

  assert.deepEqual(submission, {
    message: "",
    images: [image],
    documents: undefined,
  });
});

test("blocks queued submission only while document extraction is incomplete", () => {
  const image = { data: "AQID", mimeType: "image/png", previewUrl: "blob:test" };

  assert.equal(prepareQueuedSubmission("steer now", [image], [], true), null);
  assert.equal(prepareQueuedSubmission("", [], [], false), null);
});

test("drops a corrupted failed image without blocking the next text submission", () => {
  const restored = mergeRestoredSubmissionDraft(
    "",
    [{ data: "AQI", mimeType: "image/png" }],
    "send this next",
    [],
  );

  assert.deepEqual(restored, {
    value: "send this next",
    images: [],
    documents: [],
  });
  assert.deepEqual(prepareQueuedSubmission(restored.value, restored.images, restored.documents, false), {
    message: "send this next",
    images: undefined,
    documents: undefined,
  });
});

test("keeps relative API image-looking addresses as prompt text", () => {
  for (const address of ["/api/render/latest.png", "./api/previews/item.jpg"]) {
    assert.deepEqual(prepareQueuedSubmission(address, [], [], false), {
      message: address,
      images: undefined,
      documents: undefined,
    });
  }
});

test("recalls queued steering text and images into one recoverable draft", () => {
  assert.deepEqual(
    mergeRestoredQueuedMessages([
      { text: "first", images: [{ type: "image", data: "AQID", mimeType: "image/png" }] },
      { text: "[Image]", images: [{ type: "image", data: "BAUG", mimeType: "image/jpeg" }] },
      { text: "second" },
    ]),
    {
      text: "first\n\nsecond",
      images: [
        { data: "AQID", mimeType: "image/png" },
        { data: "BAUG", mimeType: "image/jpeg" },
      ],
    },
  );
});

test("executes a busy builtin instead of queuing its slash text", async () => {
  const calls: string[][] = [];
  const accepted = await dispatchSlashSubmission(
    "/fast status",
    [{ name: "fast", source: "builtin" }],
    async (text) => { calls.push(["command", text]); return { handled: true }; },
    (text) => calls.push(["prompt", text]),
    (error) => calls.push(["error", error]),
    false,
  );
  assert.equal(accepted, true);
  assert.deepEqual(calls, [["command", "/fast status"]]);
});

test("keeps discovered extension, template, and skill commands in the SDK prompt path", async () => {
  const extensionCases: [string, SlashCommandInfo["source"]][] = [["review", "extension"], ["review", "prompt"], ["skill:review", "skill"]];
  for (const [name, source] of extensionCases) {
    const calls: string[] = [];
    const accepted = await dispatchSlashSubmission(
      `/${name} draft`,
      [{ name, source }],
      async () => ({ handled: false }),
      (text) => calls.push(text),
      (error) => calls.push(error),
      true,
    );
    assert.equal(accepted, true);
    assert.deepEqual(calls, [`/${name} draft`]);
  }
});

test("does not queue unknown, rejected, or attached builtin commands", async () => {
  const rejectedCases: [SlashCommandInfo[], () => Promise<BuiltinSlashCommandResult>, boolean][] = [
    [[], async () => ({ handled: false }), false],
    [[{ name: "fast", source: "builtin" }], async () => ({ handled: true, error: "Busy" }), false],
    [[{ name: "fast", source: "builtin" }], async () => ({ handled: true }), true],
  ];
  for (const [commands, builtin, attached] of rejectedCases) {
    const calls: string[][] = [];
    const accepted = await dispatchSlashSubmission(
      "/fast status",
      commands,
      builtin,
      (text) => calls.push(["prompt", text]),
      (error) => calls.push(["error", error]),
      attached,
    );
    assert.equal(accepted, false);
    assert.equal(calls.some(([type]) => type === "prompt"), false);
    if (attached || commands.length === 0) assert.equal(calls[0][0], "error");
  }
});

test("only sends a builtin's residual prompt and retains input when discovery fails", async () => {
  const calls: string[] = [];
  assert.equal(await dispatchSlashSubmission(
    "/goal set task",
    [{ name: "goal", source: "builtin" }],
    async () => ({ handled: true, prompt: "task" }),
    (text) => calls.push(text),
    (error) => calls.push(error),
    false,
  ), true);
  assert.deepEqual(calls, ["task"]);
  calls.length = 0;
  assert.equal(await dispatchSlashSubmission(
    "/unknown",
    undefined,
    async () => ({ handled: false }),
    (text) => calls.push(text),
    (error) => calls.push(error),
    false,
    async () => { throw new Error("Command list unavailable"); },
  ), false);
  assert.deepEqual(calls, ["Command list unavailable"]);
});

test("moves a provisional new-session draft to the real session key", () => {
  const provisionalKey = "new:/tmp/rekey-test";
  const sessionKey = "session-rekey-test";
  clearDraft(provisionalKey);
  clearDraft(sessionKey);
  setDraft(provisionalKey, { value: "queued while preflight ran", images: [], documents: [] });

  assert.deepEqual(rekeyDraft(provisionalKey, sessionKey), {
    value: "queued while preflight ran",
    images: [],
    documents: [],
  });
  assert.equal(getDraft(provisionalKey), null);
  assert.deepEqual(getDraft(sessionKey), {
    value: "queued while preflight ran",
    images: [],
    documents: [],
  });

  clearDraft(sessionKey);
});

test("rekey keeps a synchronously restored draft when React state is still empty", () => {
  const provisionalKey = "new:/tmp/rekey-race";
  const sessionKey = "session-rekey-race";
  clearDraft(provisionalKey);
  clearDraft(sessionKey);
  setDraft(provisionalKey, { value: "restored before state flush", images: [], documents: [] });

  assert.deepEqual(
    rekeyDraft(provisionalKey, sessionKey, { value: "", images: [], documents: [] }),
    { value: "restored before state flush", images: [], documents: [] },
  );
  assert.equal(getDraft(provisionalKey), null);
  assert.deepEqual(getDraft(sessionKey), {
    value: "restored before state flush",
    images: [],
    documents: [],
  });

  clearDraft(sessionKey);
});

test("renders compact errors above the input as a wrapping alert", () => {
  const error = "Compaction failed: OpenAI API error (403): <html>request forbidden</html>";
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onCompact() {},
        isStreaming: false,
        compactError: error,
      }),
    ),
  );

  assert.match(html, /role="alert"/);
  assert.match(html, /Compaction failed: OpenAI API error/);
  assert.match(html, /&lt;html&gt;request forbidden&lt;\/html&gt;/);
  assert.match(html, /white-space:pre-wrap/);
  assert.ok(html.indexOf('role="alert"') < html.indexOf("<textarea"));
});

test("a restored draft keeps the saved-file and audio chip kinds", () => {
  const key = "draft-chip-kind";
  const storedDocument = (name: string, mimeType: string) => {
    const text = describeStoredAttachment({ path: `C:/Users/me/.omp/agent/cuelo-attachments/new/${name}`, size: 5000, mimeType });
    return { name, mimeType: "text/plain" as const, size: text.length, text };
  };
  setDraft(key, {
    value: "",
    images: [],
    documents: [
      storedDocument("report.zip", "application/zip"),
      storedDocument("memo.mp3", "audio/mpeg"),
      { name: "notes.txt", mimeType: "text/plain", size: 5, text: "hello" },
    ],
  });
  try {
    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(ChatInput, { onSend() {}, onAbort() {}, onCompact() {}, isStreaming: false, draftKey: key }),
      ),
    );
    const labels = [...html.matchAll(/>(Text|File|Audio) · /g)].map((match) => match[1]);
    assert.deepEqual(labels, ["File", "Audio", "Text"]);
  } finally {
    clearDraft(key);
  }
});

test("super mode prefixes only the selected ordinary request with the visible instruction", () => {
  const original = "밤새 테스트를 고쳐 줘\n둘째 줄";
  const selected = prepareSuperModeSubmission(original, true);
  assert.equal(selected.consumed, true);
  const lines = selected.message.split("\n");
  assert.equal(lines[0], "[CUELO:슈퍼모드]");
  assert.equal(SUPER_MODE_MARKER, "[CUELO:슈퍼모드]");
  assert.equal(selected.message, `${SUPER_MODE_MARKER}\n${SUPER_MODE_INSTRUCTION}\n\n${original}`);
  assert.ok(selected.message.endsWith(`\n\n${original}`));

  assert.deepEqual(prepareSuperModeSubmission(original, false), { message: original, consumed: false });
  // Attachment-only requests still carry the header alone.
  assert.deepEqual(prepareSuperModeSubmission("", true), { message: `${SUPER_MODE_MARKER}\n${SUPER_MODE_INSTRUCTION}`, consumed: true });
  for (const text of [SUPER_MODE_MARKER + "\nWhat does this mean?", `${SUPER_MODE_MARKER}: /docs/mode`, `\\${SUPER_MODE_MARKER}: /docs/mode`]) {
    assert.deepEqual(prepareSuperModeSubmission(text, false), { message: text, consumed: false });
    assert.deepEqual(stripSuperModeHeader(text), { text, superMode: false });
  }
});

test("direct API opt-in belongs to one generated header, never to the restored or pasted task", () => {
  const direct = prepareSuperModeSubmission("work", true, "openai");
  assert.equal(direct.message, `${SUPER_MODE_MARKER}\n${SUPER_MODE_INSTRUCTION}\n+persistent openai\n\nwork`);
  assert.deepEqual(stripSuperModeHeader(direct.message), { text: "work", superMode: true });
  assert.equal(prepareSuperModeSubmission("work", true, "openai-codex").message, prepareSuperModeSubmission("+persistent\nwork", true).message);
  assert.notEqual(prepareSuperModeSubmission("+persistent openai\n\nwork", true).message, direct.message);
  assert.equal(prepareSuperModeSubmission(direct.message, false).message, `\\${direct.message}`);
  for (const text of ["/compact", "!ls", ""]) {
    assert.deepEqual(prepareSuperModeSubmission(text, true, "openai"), prepareSuperModeSubmission(text, true));
  }
  assert.deepEqual(prepareSuperModeSubmission("work", false, "openai"), { message: "work", consumed: false });
});

test("super mode never attaches to slash or shell commands and keeps the selection for the next request", () => {
  for (const command of ["/compact", "!ls", "!!git status", "  !pwd"]) {
    assert.deepEqual(prepareSuperModeSubmission(command, true), { message: command, consumed: false });
  }
});

test("a returned super-mode request loses its header and reports the selection", () => {
  const original = "first line\n\nsecond paragraph";
  const { message } = prepareSuperModeSubmission(original, true);
  assert.deepEqual(stripSuperModeHeader(message), { text: original, superMode: true });
  assert.deepEqual(stripSuperModeHeader(original), { text: original, superMode: false });
  assert.deepEqual(stripSuperModeHeader(prepareSuperModeSubmission("", true).message), { text: "", superMode: true });
  const legacy = message.split("\n\n")[0] + "\n\n" + original;
  assert.deepEqual(stripSuperModeHeader(legacy), { text: original, superMode: false });
  for (const literal of [message, legacy, `\\${message}`]) {
    const pasted = prepareSuperModeSubmission(literal, false);
    assert.equal(pasted.message, `\\${literal}`);
    assert.deepEqual(stripSuperModeHeader(pasted.message), { text: literal, superMode: false });
  }
});

test("the composer renders super mode as an unselected toggle by default", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        isStreaming: false,
        modelList: [],
        modelNames: {},
      }),
    ),
  );
  const chip = html.match(/<button[^>]*aria-pressed="(?:true|false)"[^>]*title="Super mode[^"]*"[^>]*>/)?.[0] ?? "";
  assert.match(chip, /aria-pressed="false"/);
  assert.match(html, />Super mode</);
  assert.doesNotMatch(html, /role="status"/);
  assert.doesNotMatch(html, /Send in super mode/);
  assert.doesNotMatch(html, /aria-describedby/);
});
