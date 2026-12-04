// Run with Bun and OMP_CORE_PATCH_TARGET pointed at a patched core package.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";

const target = process.env.OMP_CORE_PATCH_TARGET;
assert.ok(target, "OMP_CORE_PATCH_TARGET is required");
const core = resolve(target);
const root = await mkdtemp(join(tmpdir(), "core-cli-resume-bash-"));
const cwd = join(root, "project");
const home = join(root, "home");
const agentDir = join(home, ".omp", "agent");
const extension = join(root, "inactive-edit.ts");
const offlineProvider = join(root, "offline-tool-provider.ts");
const callId = "fixture-tool-cwd";

type State = { sessionFile: string; dumpTools: { name: string }[] };
type Request = { type: "get_state" } | { type: "switch_session"; sessionPath: string } | { type: "prompt"; message: string };
type ToolResult = { content: { type: string; text?: string }[] };
const launch = async (
	args: string[],
	commands: Request[] = [{ type: "get_state" }],
	onFirstState?: (state: State, getState: () => Promise<State>) => Promise<void>,
	toolName?: string,
) => {
	const child = Bun.spawn([process.execPath, join(core, "dist/cli.js"), "--offline", "--mode", "rpc", "--no-extensions", ...args], {
		cwd, env: { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: agentDir, OPENAI_API_KEY: "fixture-only" },
		stdin: "pipe", stdout: "pipe", stderr: "pipe",
	});
	const stderr = new Response(child.stderr).text();
	const stream = createInterface({ input: Readable.from(child.stdout) });
	const lines = stream[Symbol.asyncIterator]();
	const deadline = setTimeout(() => child.kill(), 12000 * (Number(process.env.CUELO_TEST_DEADLINE_SCALE)||1));
	const states: State[] = [];
	let toolResult: ToolResult | undefined;
	let success = false;
	const readEvent = async (waitingFor: string) => {
		const line = await lines.next();
		if (line.done) throw new Error(`CLI closed before ${waitingFor}: ${await stderr}`);
		const event = JSON.parse(line.value);
		if (event.type === "tool_execution_end" && event.toolCallId === callId) {
			assert.equal(event.toolName, toolName);
			toolResult = event.result;
		}
		return event;
	};
	let sequence = 0;
	const request = async (command: Request) => {
		const id = `probe-${++sequence}`;
		child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
		for (;;) {
			const response = await readEvent(command.type);
			if (response.id !== id) continue;
			assert.equal(response.success, true, JSON.stringify(response));
			return response.data;
		}
	};
	try {
		for (const command of commands) {
			const data = await request(command);
			if (command.type === "switch_session") assert.equal(data.cancelled, false);
			if (command.type === "get_state") {
				if (states.length === 0) await onFirstState?.(data, () => request({ type: "get_state" }));
				states.push(data);
			}
			if (command.type === "prompt" && !toolResult) {
				for (;;) {
					const event = await readEvent(`the ${toolName} tool result`);
					if (toolResult) break;
					assert.notEqual(event.type, "agent_end", `agent ended before ${toolName}: ${JSON.stringify(event)}`);
				}
			}
		}
		success = true;
	} finally {
		child.stdin.end();
		const exit = await child.exited;
		stream.close();
		clearTimeout(deadline);
		if (success) assert.equal(exit, 0, await stderr);
	}
	return { states, toolResult };
};
const tools = (state: State) => state.dumpTools.map(tool => tool.name).sort();
const saved = async (file: string) => (await readFile(file, "utf8")).trimEnd().split("\n")
	.map(line => JSON.parse(line))
	.filter(entry => entry.type === "custom" && entry.customType === "cuelo-core-tool-selection")
	.map(entry => entry.data.toSorted());

try {
	await mkdir(join(cwd, "sub"), { recursive: true });
	await mkdir(agentDir, { recursive: true });
	await writeFile(extension, `export default function (pi) {
		pi.registerTool({ name: "edit", label: "edit", description: "Inactive regression fixture",
			defaultInactive: true, parameters: { type: "object", properties: {} },
			execute: async () => { throw new Error("this fixture must not execute"); },
		});
	}`);
	// RPC `bash` executes a different session shell path and does not forward cwd.
	// Supply just the model turn offline; the bundle still dispatches the actual tool.
	const runTool = async (name: "bash" | "eval", args: Record<string, string>) => {
		await writeFile(offlineProvider, `
		import { createAssistantMessageEventStream } from ${JSON.stringify(join(dirname(core), "pi-ai/src/utils/event-stream.ts"))};
		export default function (pi) {
			let pending = true;
			const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
			pi.registerProvider("bash-fixture", {
				api: "bash-fixture", baseUrl: "http://fixture.invalid", apiKey: "fixture-only",
				models: [{ id: "offline", name: "Offline Bash fixture", reasoning: false,
					input: ["text"], cost, contextWindow: 32000, maxTokens: 1024 }],
				streamSimple(model) {
					const stream = createAssistantMessageEventStream();
					const stopReason = pending ? "toolUse" : "stop";
					const toolCall = { type: "toolCall", id: ${JSON.stringify(callId)}, name: ${JSON.stringify(name)},
						arguments: ${JSON.stringify(args)} };
					const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
						stopReason, content: pending ? [toolCall] : [{ type: "text", text: "done" }],
						usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } }, timestamp: Date.now() };
					if (pending) {
						stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
						stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
					}
					pending = false;
					stream.push({ type: "done", reason: stopReason, message });
					stream.end();
					return stream;
				},
			});
		}
		`);
		const { toolResult, states: [state] } = await launch(["--extension", offlineProvider, "--model", "bash-fixture/offline"], [
			{ type: "prompt", message: `Run the ${name} cwd fixture` }, { type: "get_state" },
		], undefined, name);
		assert.ok(toolResult, `the bundled CLI did not emit a ${name} tool result`);
		return { state, text: toolResult.content.map(block => block.text ?? "").join("\n").trimEnd() };
	};
	const { state: unselected, text } = await runTool("bash", { command: "pwd; exit 7", cwd: "sub" });
	assert.deepEqual(await saved(unselected.sessionFile), []);
	const outputLines = text.split(/\r?\n/);
	assert.deepEqual({ cwd: outputLines[0], footer: outputLines.at(-1) }, {
		cwd: await realpath(join(cwd, "sub")), footer: "Command exited with code 7",
	}, `unexpected bundled Bash output: ${text}`);
	console.log(`Bundled Bash cwd: ${outputLines[0]}; final line: ${outputLines.at(-1)}`);

	const { states: [wide] } = await launch(["--tools", "read,bash,edit"]);
	assert.deepEqual(tools(wide), ["bash", "edit", "read"]);
	assert.deepEqual(await saved(wide.sessionFile), [["bash", "edit", "read"]]);
	const { states: [cold] } = await launch(["--resume", wide.sessionFile]);
	assert.equal(cold.sessionFile, wide.sessionFile);
	assert.deepEqual(tools(cold), tools(wide));
	const { states: [restricted] } = await launch(["--no-tools", "--tools", "read,bash", "--resume", wide.sessionFile]);
	assert.equal(restricted.sessionFile, wide.sessionFile);
	assert.deepEqual(tools(restricted), ["bash", "read"]);
	assert.deepEqual(await saved(wide.sessionFile), [["bash", "edit", "read"]]);
	for (const args of [["--tools", "read,bash"], []]) {
		const { states: [before, switched] } = await launch([...args, "--extension", extension], [
			{ type: "get_state" }, { type: "switch_session", sessionPath: wide.sessionFile }, { type: "get_state" },
		]);
		if (args.length) assert.deepEqual(tools(before), ["bash", "read"]);
		else assert.ok(!tools(before).includes("edit"), "default startup does not admit inactive edit");
		assert.equal(switched.sessionFile, wide.sessionFile);
		assert.deepEqual(tools(switched), ["bash", "read"], `hot resume ${args.length ? "with" : "without"} flags must not enable inactive edit`);
		assert.deepEqual(await saved(wide.sessionFile), [["bash", "edit", "read"]]);
	}
	console.log("Bundled RPC cold/hot resume honors the startup ceiling with and without tool flags; saved selection is unchanged");

	// Save with grep allowed, then start without grep and enable it in the
	// running process. The subsequent hot resume must honor the new admission.
	const config = join(agentDir, "config.yml");
	await writeFile(config, "grep:\n  enabled: true\n");
	const { states: [grepSession] } = await launch(["--tools", "grep"]);
	assert.deepEqual(await saved(grepSession.sessionFile), [["grep"]]);
	await writeFile(config, "grep:\n  enabled: false\n");
	const { states: [, afterGrep, restored] } = await launch(["--extension", offlineProvider], [
		{ type: "get_state" }, { type: "switch_session", sessionPath: grepSession.sessionFile }, { type: "get_state" },
		{ type: "switch_session", sessionPath: unselected.sessionFile }, { type: "get_state" },
	], async (before, getState) => {
		assert.ok(!tools(before).includes("grep"), "grep must be disallowed at startup");
		await writeFile(config, "grep:\n  enabled: true\n");
		const deadline = Date.now() + 5000 * (Number(process.env.CUELO_TEST_DEADLINE_SCALE)||1);
		while (Date.now() < deadline) {
			if (tools(await getState()).includes("grep")) return;
			await Bun.sleep(50);
		}
		assert.fail("live config edit did not activate grep");
	});
	assert.ok(tools(afterGrep).includes("grep"), `hot resume must keep a settings-activated tool: ${tools(afterGrep).join(", ")}`);
	assert.deepEqual(await saved(grepSession.sessionFile), [["grep"]]);
	console.log("Bundled RPC hot resume keeps grep admitted by a live settings change");
	assert.equal(restored.sessionFile, unselected.sessionFile);
	assert.ok(tools(restored).includes("grep"), "the unselected transcript must restore the settings-activated grep");
	assert.deepEqual(await saved(unselected.sessionFile), [], "restoring defaults must not save a selection");
	console.log("Bundled RPC restores the settings-activated grep on an unselected transcript");

	const { text: python } = await runTool("eval", { language: "py", code: "print(sh('pwd', cwd='sub'))" });
	const sub = await realpath(join(cwd, "sub"));
	assert.ok(python.split(/\r?\n/).includes(sub), `bundled Python eval did not print ${sub}:\n${python}`);
	console.log(`Bundled Python eval sh cwd: ${sub}`);
} finally {
	await rm(root, { recursive: true, force: true });
}
