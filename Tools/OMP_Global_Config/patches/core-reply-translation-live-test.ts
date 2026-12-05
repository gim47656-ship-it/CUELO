// OMP_CORE_PATCH_TARGET=<isolated patched core> bun run patches/core-reply-translation-live-test.ts
// A Korean translation of an English Main reply must be drawn and saved while the run is still live, at the
// next tool boundary, and never reach the model. Core holds excludeFromContext rows until the run ends
// (2026-12-06: a run kept alive by user interjections showed no translation at all), so the guard sends
// translations without that flag and drops them from model requests in its context hook.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const target = process.env.OMP_CORE_PATCH_TARGET;
assert.ok(target, "An explicit isolated core target is required");
const core = resolve(target, "src");
const root = process.argv[2] === "--worker" ? process.argv[3]! : mkdtempSync(join(tmpdir(), "reply-translation-live-"));
// SDK process-global stores must close before removing their profile.
if (process.argv[2] !== "--worker") {
	try {
		// A run that never settles fails here instead of hanging the suite.
		const child = Bun.spawnSync([process.execPath, import.meta.path, "--worker", root], { env: process.env, stdout: "inherit", stderr: "inherit", timeout: 60_000 });
		if (child.exitCode === null) console.error("FAIL worker did not finish within 60 s");
		process.exitCode = child.exitCode ?? 1;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
} else {
	process.env.PI_CODING_AGENT_DIR = root;
	// Prompt preflight still validates credentials before the replaced transport runs.
	process.env.OPENAI_API_KEY = "fixture";
	const { setAgentDir } = await import(`${core}/../../pi-utils/src/dirs.ts`);
	setAgentDir(root);
	const { createAgentSession } = await import(`${core}/sdk.ts`);
	const { Settings } = await import(`${core}/config/settings.ts`);
	const { getBundledModel } = await import(`${core}/../../pi-catalog/src/models.ts`);
	const { createAssistantMessageEventStream } = await import(`${core}/../../pi-ai/src/utils/event-stream.ts`);
	const { closeModelCache } = await import(`${core}/../../pi-catalog/src/model-cache.ts`);
	const { initializeExtensions } = await import(`${core}/modes/runtime-init.ts`);
	const { createKoreanReplyGuard, REMINDER_TEXT, TRANSLATION_TYPE } = await import("../agent/extensions/korean-reply-guard.ts");

	const ENGLISH = "I'm now going to inspect the extension loader and then write the focused regression test for it.";
	const CONTROL = "excluded-control";
	const FINAL = "끝났습니다.";
	const model = getBundledModel("openai", "gpt-4o-mini");
	const { session } = await createAgentSession({
		cwd: root, agentDir: root, agentId: "ReplyTranslationLive", model, getApiKey: () => "fixture",
		settings: Settings.isolated({ "async.enabled": false, "bash.autoBackground.enabled": false, "launch.enabled": false }),
		bindProcessState: false, enableMCP: false, enableLsp: false, skipPythonPreflight: true,
		disableExtensionDiscovery: true, skills: [], rules: [], contextFiles: [], toolNames: ["read"],
		extensions: [
			createKoreanReplyGuard(async () => "번역문"),
			(pi: { registerTool: (tool: unknown) => void; sendMessage: (message: unknown, options?: unknown) => void }) => {
				pi.registerTool({
					name: "probe_tool", label: "Probe", loadMode: "essential", description: "Waits briefly",
					parameters: { type: "object", properties: {} },
					async execute() {
						// Control: the core path an excludeFromContext row takes mid-run.
						pi.sendMessage({ customType: CONTROL, content: "control", display: true, excludeFromContext: true }, { deliverAs: "aside" });
						// Let the guard's async translation settle into its queue before this tool result.
						await Bun.sleep(50);
						return { content: [{ type: "text", text: "probe done" }], details: {} };
					},
				});
			},
		] as never,
	});

	let beforeRunEnd: { translationSaved: boolean; controlSaved: boolean } | undefined;
	const saved = (customType: string) =>
		session.sessionManager.getEntries().some((entry: { type: string; customType?: string }) => entry.type === "custom_message" && entry.customType === customType);
	let call = 0;
	let secondRequest = "";
	session.agent.streamFn = ((_model: unknown, context: { messages: unknown[] }) => {
		call += 1;
		if (call === 2) secondRequest = JSON.stringify(context.messages);
		const stream = createAssistantMessageEventStream();
		const toolCall = { type: "toolCall", id: "probe-1", name: "probe_tool", arguments: {} };
		const message = {
			role: "assistant",
			content: call === 1 ? [{ type: "text", text: ENGLISH }, toolCall] : [{ type: "text", text: FINAL }],
			api: model.api, provider: model.provider, model: model.id,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: call === 1 ? "toolUse" : "stop", timestamp: Date.now(),
		};
		// The second response is held open briefly: what is saved by then was saved while the run was live.
		const respond = () => {
			if (call === 2) beforeRunEnd = { translationSaved: saved(TRANSLATION_TYPE), controlSaved: saved(CONTROL) };
			stream.push({ type: "start", partial: message });
			if (call === 1) stream.push({ type: "toolcall_end", contentIndex: 1, toolCall, partial: message });
			stream.push({ type: "done", reason: message.stopReason, message });
			stream.end(message);
		};
		if (call === 2) setTimeout(respond, 100);
		else queueMicrotask(respond);
		return stream;
	}) as never;

	const errors: unknown[] = [];
	await initializeExtensions(session, { reportSendError: (_action: string, error: unknown) => errors.push(error), reportRuntimeError: (error: unknown) => errors.push(error) });
	try {
		await session.prompt("확장 로더를 확인해 줘");
		await session.agent.waitForIdle();
		assert.deepEqual(errors, []);
		assert.equal(call, 2, "the fixture runs exactly one tool step and one final answer");
		assert.ok(beforeRunEnd, "the second response ran");
		assert.equal(beforeRunEnd.controlSaved, false, "control: core holds an excludeFromContext row while the run is live");
		assert.equal(beforeRunEnd.translationSaved, true, "the translation is saved at the tool boundary, before the run ends");
		// The reminder rode the same boundary into this request; the translation beside it did not reach the model.
		assert.ok(secondRequest.includes(REMINDER_TEXT.slice(0, 20)), "the boundary delivery reached the next model request");
		assert.equal(secondRequest.includes("번역문"), false, "the translation never reaches the model request");
		assert.equal(saved(CONTROL), true, "control: the held row lands once the run ends");
		console.log("PASS translation is drawn and saved mid-run and stays out of the model request");
	} finally {
		await session.dispose();
		closeModelCache();
	}
}
