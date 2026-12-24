// 응답 생성 중 사용자 스티어링이 오면 그 응답의 도구 호출을 모두 건너뛰고 턴을 잇는 실제 AgentSession 회귀.
// 실행: OMP_CORE_PATCH_TARGET=<isolated-core> bun run patches/core-steering-skip-test.ts
// 가짜 경계: provider 전송(fake stream)과 확장 도구 본문. 실제 경로: 확장 registerTool → RegisteredToolAdapter →
// ExtensionToolWrapper → Agent loop 스티어링 분기, 내장 read 도구, AgentSession steer 큐.
// 미증명: 실제 provider 의 스티어링 타이밍.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

// SDK DB 핸들이 열려 있는 자식에서 지우지 않고, 종료를 기다린 부모가 이 실행의 fixture만 지운다. HOME/TEMP도 import 전에 격리한다.
if (!process.env.OMP_STEERING_SAFE_FIXTURE_ROOT) {
	const root = mkdtempSync(join(tmpdir(), "omp-steering-safe-fixture-"));
	const home = join(root, "home");
	const temp = join(root, "temp");
	mkdirSync(home);
	mkdirSync(temp);
	let exitCode = 1;
	try {
		const child = Bun.spawnSync([process.execPath, import.meta.path], {
			cwd: process.cwd(),
			env: {
				...process.env,
				HOME: home,
				USERPROFILE: home,
				TEMP: temp,
				TMP: temp,
				TMPDIR: temp,
				PI_CODING_AGENT_DIR: join(home, ".omp", "agent"),
				OMP_PROFILE: "",
				PI_PROFILE: "",
				OMP_STEERING_SAFE_FIXTURE_ROOT: root,
			},
			stdout: "inherit",
			stderr: "inherit",
		});
		exitCode = child.exitCode ?? 1;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
	process.exit(exitCode);
}

const target = process.env.OMP_CORE_PATCH_TARGET;
if (!target) throw new Error("OMP_CORE_PATCH_TARGET is required; never test the live core");
const CORE = resolve(target, "src").replace(/\\/g, "/");
if (!existsSync(join(CORE, "session/agent-session.ts"))) throw new Error(`core 사본을 찾지 못했다: ${CORE}`);
const PACKAGES = resolve(dirname(CORE), "..").replace(/\\/g, "/");
const fixtureRoot = process.env.OMP_STEERING_SAFE_FIXTURE_ROOT!;
// 정적 import 불가: 대상 core 경로가 OMP_CORE_PATCH_TARGET 로 실행 시점에 정해진다.
const { setAgentDir } = await import(`${PACKAGES}/pi-utils/src/dirs.ts`);
setAgentDir(join(fixtureRoot, "home", ".omp", "agent"));

const { createAgentSession } = await import(`${CORE}/sdk.ts`);
const { createAssistantMessageEventStream } = await import(`${PACKAGES}/pi-ai/src/utils/event-stream.ts`);
const { getBundledModel } = await import(`${PACKAGES}/pi-catalog/src/models.ts`);
// 임시 agentDir의 ModelRegistry preflight만 통과시키는 비밀 아닌 placeholder다. fake stream이 전송을 대체한다.
process.env.OPENAI_API_KEY = "<probe>";
const model = getBundledModel("openai", "gpt-4o-mini");
assert.ok(model, "fake transport용 bundled model이 필요하다");

// 건너뛴 호출에 붙는 문구. 이 회귀는 이 문구가 바뀌지 않았는지도 본다.
const SKIP_TEXT =
	"실행하지 않음: 이 호출이 실행되기 전에 사용자 메시지가 도착했다. 턴은 끝나지 않았다. 먼저 사용자에게 한두 문장으로 답하고, 같은 응답에서 아직 필요한 도구 호출을 다시 낸다. 사용자의 승인이나 결정이 필요할 때만 글만 남기고 턴을 끝낸다.";
const STEER_TEXT = "사용자-응답중-새-지시";
const READ_MARKER = "READ-FILE-CONTENT-MUST-NOT-APPEAR";

const usage = () => ({
	input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

type Call = { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };
type ToolResult = { role: "toolResult"; toolCallId: string; toolName: string; isError?: boolean; details?: { __synthetic?: boolean }; content: Array<{ type: string; text?: string }> };

async function steeredTurn(name: string, order: Array<"note_tool" | "read">) {
	const root = mkdtempSync(join(fixtureRoot, `steering-safe-${name}-`));
	const work = join(root, "work");
	mkdirSync(work);
	const readPath = join(work, "note.txt");
	writeFileSync(readPath, READ_MARKER);
	const executed: string[] = [];
	const hookSeen: string[] = [];
	const providerContexts: string[] = [];
	const calls: Call[] = order.map((tool, index) => tool === "note_tool"
		? { type: "toolCall", id: `note-${index}`, name: "note_tool", arguments: { op: "frame", i: "Recording note" } }
		: { type: "toolCall", id: `read-${index}`, name: "read", arguments: { path: readPath, i: "Reading note" } });
	const lastCallVisible = Promise.withResolvers<void>();
	const continueGeneration = Promise.withResolvers<void>();
	const created = await createAgentSession({
		cwd: work,
		agentDir: join(root, "agent"),
		agentId: `SteeringSafe-${name}`,
		model,
		getApiKey: () => "example",
		toolNames: ["read", "note_tool"],
		disableExtensionDiscovery: true,
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		skills: [],
		rules: [],
		contextFiles: [],
		extensions: [
			(pi: { on: (event: string, handler: (event: { toolName: string }) => void) => void; registerTool: (tool: unknown) => void }) => {
				pi.on("tool_call", event => {
					hookSeen.push(event.toolName);
				});
				pi.registerTool({
					name: "note_tool",
					label: "Extension tool fixture",
					loadMode: "essential",
					description: "Extension tool fixture",
					parameters: { type: "object", properties: { op: { type: "string" } }, required: ["op"] },
					async execute(id: string) {
						executed.push(id);
						return { content: [{ type: "text", text: "NOTE-RECORDED" }], details: {} };
					},
				});
			},
		] as never,
	});
	const session = created.session;
	let providerCalls = 0;
	session.agent.streamFn = ((_model: unknown, context: { messages: unknown[] }) => {
		const stream = createAssistantMessageEventStream();
		const turn = ++providerCalls;
		providerContexts.push(JSON.stringify(context.messages));
		void (async () => {
			const content = turn === 1 ? calls : [{ type: "text" as const, text: "새 지시를 먼저 받았습니다." }];
			const message = {
				role: "assistant" as const, content,
				api: model.api, provider: model.provider, model: model.id,
				usage: usage(), stopReason: turn === 1 ? "toolUse" as const : "stop" as const, timestamp: Date.now(),
			};
			stream.push({ type: "start", partial: message });
			if (turn === 1) {
				for (const [contentIndex, call] of calls.entries()) {
					stream.push({ type: "toolcall_start", contentIndex, partial: message });
					stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: message });
				}
				await continueGeneration.promise;
			}
			stream.push({ type: "done", reason: message.stopReason, message });
			stream.end(message);
		})();
		return stream;
	}) as never;
	const unsubscribe = session.agent.subscribe((event: {
		type: string; toolCallId?: string; isError?: boolean;
		assistantMessageEvent?: { type: string; toolCall?: { id: string } };
	}) => {
		if (event.type === "message_update" && event.assistantMessageEvent?.type === "toolcall_end" && event.assistantMessageEvent.toolCall?.id === calls.at(-1)!.id) {
			lastCallVisible.resolve();
		}
	});
	const run = session.prompt("목표를 잡고 파일을 읽어 줘");
	await lastCallVisible.promise;
	await session.steer(STEER_TEXT);
	continueGeneration.resolve();
	await run;
	unsubscribe();
	const toolResults = session.agent.state.messages.filter((m: { role: string }) => m.role === "toolResult") as ToolResult[];
	await session.dispose();
	return { calls, executed, hookSeen, providerContexts, toolResults, providerCalls };
}

let failures = 0;
function check(label: string, ok: boolean, detail = ""): void {
	console.log(`  ${ok ? "PASS" : "FAIL"} ${label}${ok || !detail ? "" : ` — ${detail}`}`);
	if (!ok) failures++;
}

for (const [name, order] of [["note-first", ["note_tool", "read"]], ["read-first", ["read", "note_tool"]]] as const) {
	console.log(`\n[${name}] 생성 중 사용자 steer, 호출 순서 ${order.join(" → ")}`);
	const r = await steeredTurn(name, [...order]);
	check("어느 호출도 실행되지 않고 확장 tool_call 훅도 돌지 않는다", r.executed.length === 0 && r.hookSeen.length === 0, JSON.stringify({ executed: r.executed, hookSeen: r.hookSeen }));
	check("모든 호출이 건너뜀 자리표시를 같은 문구로 받는다",
		r.toolResults.length === 2 && r.toolResults.every(m => m.details?.__synthetic === true && m.isError === true && m.content.some(part => part.text?.includes(SKIP_TEXT))),
		JSON.stringify(r.toolResults));
	check("도구 결과가 assistant 의 호출 순서를 따른다",
		r.toolResults.map(m => m.toolCallId).join(",") === r.calls.map(call => call.id).join(","),
		r.toolResults.map(m => m.toolCallId).join(","));
	check("다음 provider 요청이 사용자 steer 를 본다(턴이 끝나지 않음)",
		r.providerCalls === 2 && (r.providerContexts[1] ?? "").includes(STEER_TEXT),
		`providerCalls=${r.providerCalls}`);
	check("read 는 실제로 실행되지 않았다(파일 내용이 문맥에 없다)", !r.providerContexts.some(context => context.includes(READ_MARKER)));
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAIL`);
process.exit(failures === 0 ? 0 : 1);
