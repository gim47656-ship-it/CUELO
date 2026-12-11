// 요청별 MCP 선택(`mcp.selection: per-request`) 실제 AgentSession + 실제 stdio MCP transport 회귀.
// 실행: OMP_CORE_PATCH_TARGET=<isolated-patched-core> bun run patches/core-mcp-selection-test.ts
// 모델 호출은 fake stream이고 선택은 요청에 이름이 나온 서버만 연결한다(모델 판정 없음). MCP 서버는 이 테스트가 임시로 만든 로컬
// stdio stub 프로세스이며 외부 네트워크·유료 MCP를 부르지 않는다. stub은 시작할 때마다
// spawn 로그에 한 줄을 남기므로 "연결 전 선별"은 프로세스가 실제로 떴는지로 판정한다.
// 미패치 core에서는 첫 per-request 세션 생성이 `Unknown setting "mcp.selection"`으로 실패(RED)한다.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

if (!process.env.OMP_MCP_SELECTION_FIXTURE_ROOT) {
	const root = mkdtempSync(join(tmpdir(), "omp-mcp-selection-"));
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
				OMP_MCP_SELECTION_FIXTURE_ROOT: root,
			},
			stdout: "inherit",
			stderr: "inherit",
		});
		exitCode = child.exitCode ?? 1;
	} finally {
		try {
			rmSync(root, { recursive: true, force: true });
		} catch {}
	}
	process.exit(exitCode);
}

const target = process.env.OMP_CORE_PATCH_TARGET;
if (!target) throw new Error("OMP_CORE_PATCH_TARGET is required; never test the live core");
const CORE = resolve(target, "src").replace(/\\/g, "/");
if (!existsSync(join(CORE, "mcp/manager.ts"))) throw new Error(`core 사본을 찾지 못했다: ${CORE}`);
const hostedMcp = existsSync(join(CORE, "mcp/host/contract.ts"));
const liveMountNotices = readFileSync(join(CORE, "session/session-tools.ts"), "utf8")
	.includes("const MCP_INSTRUCTIONS_NOTICE_MESSAGE_TYPE");
const PACKAGES = resolve(dirname(CORE), "..").replace(/\\/g, "/");
const fixtureRoot = process.env.OMP_MCP_SELECTION_FIXTURE_ROOT!;
const agentDir = join(fixtureRoot, "home", ".omp", "agent");
const { setAgentDir } = await import(`${CORE}/../../pi-utils/src/dirs.ts`);
setAgentDir(agentDir);
mkdirSync(agentDir, { recursive: true });

// 런타임 선택 경로라 정적 import가 불가능하다(OMP_CORE_PATCH_TARGET 사본만 검증).
const { createAgentSession } = await import(`${CORE}/sdk.ts`);
const { createAssistantMessageEventStream } = await import(`${PACKAGES}/pi-ai/src/utils/event-stream.ts`);
const { getBundledModel } = await import(`${PACKAGES}/pi-catalog/src/models.ts`);
const { Settings } = await import(`${CORE}/config/settings.ts`);
const { createMcpSelection } = await import(
	resolve(import.meta.dir, "../agent/extensions/mcp-selection.ts").replace(/\\/g, "/")
);
// 비밀 아닌 placeholder. fake stream이 provider transport를 대체한다.
process.env.OPENAI_API_KEY = "<probe>";
const model = getBundledModel("openai", "gpt-4o-mini");
assert.ok(model, "fake transport용 bundled model이 필요하다");

// ---------------------------------------------------------------------------
// 로컬 stdio MCP stub: 줄 단위 JSON-RPC, tool 1개, 시작마다 spawn 로그 1줄(이름 pid).
// mode crash는 시작 직후 종료(연결 실패), slow는 initialize 응답을 늦춘다(handshake 중 취소 검증).
// ---------------------------------------------------------------------------
const spawnLog = join(fixtureRoot, "spawn.log");
writeFileSync(spawnLog, "");
const stubPath = join(fixtureRoot, "stub-mcp.ts");
writeFileSync(
	stubPath,
	`import { appendFileSync } from "node:fs";
const [name, log, tool, description, mode] = process.argv.slice(2);
appendFileSync(log, name + " " + process.pid + "\\n");
if (mode === "crash") process.exit(3);
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
	buffer += chunk;
	let index;
	while ((index = buffer.indexOf("\\n")) >= 0) {
		const line = buffer.slice(0, index).trim();
		buffer = buffer.slice(index + 1);
		if (!line) continue;
		const request = JSON.parse(line);
		if (request.id === undefined) continue;
		const reply = result => send({ jsonrpc: "2.0", id: request.id, result });
		if (request.method === "initialize") {
			appendFileSync(log + ".handshake", name + " " + process.pid + "\\n");
			const result = { protocolVersion: request.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name, version: "1.0.0" } };
			if (mode === "slow") setTimeout(() => reply(result), 4000);
			else reply(result);
		}
		else if (request.method === "tools/list") reply({ tools: [{ name: tool, description, inputSchema: { type: "object", properties: {} } }] });
		else if (request.method === "tools/call") reply({ content: [{ type: "text", text: "STUB-" + name + "-OK" }] });
		else if (request.method === "ping") reply({});
		else send({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "method not found" } });
	}
});
`,
);
const stub = (name: string, tool: string, description: string, extra: Record<string, unknown> = {}, mode = "ok") => ({
	command: process.execPath,
	args: [stubPath, name, spawnLog, tool, description, mode],
	...extra,
});
const spawnLines = () =>
	readFileSync(spawnLog, "utf8")
		.split("\n")
		.filter(Boolean)
		.map(line => line.split(" ") as [string, string]);
const spawned = () => spawnLines().map(([name]) => name);
const count = (name: string) => spawned().filter(item => item === name).length;
const handshakes = () => existsSync(spawnLog + ".handshake")
	? readFileSync(spawnLog + ".handshake", "utf8").trim().split("\n").filter(line => line.startsWith("slow-stub "))
	: [];
const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
// 실제 자식 프로세스의 spawn·종료를 기다리는 통합 검증이라 가짜 시계로 대체할 수 없다(짧은 폴링, 상한 있음).
async function until(condition: () => boolean, limitMs = 8000): Promise<boolean> {
	for (let waited = 0; waited < limitMs; waited += 50) {
		if (condition()) return true;
		await Bun.sleep(50);
	}
	return condition();
}

const work = join(fixtureRoot, "work");
mkdirSync(join(work, ".omp"), { recursive: true });
writeFileSync(
	join(work, ".omp", "mcp.json"),
	JSON.stringify({
		mcpServers: {
			"figma-stub": stub("figma-stub", "get_design", "Read a design node from the design tool."),
			"docs-stub": stub("docs-stub", "search_docs", "Search internal documentation."),
			"off-stub": stub("off-stub", "query_db", "Query a database.", { enabled: false }),
			"broken-stub": stub("broken-stub", "noop", "Crashes on start.", {}, "crash"),
			"slow-stub": stub("slow-stub", "slow_op", "Answers the handshake slowly.", {}, "slow"),
		},
	}),
);
// user(전역) 서버 1개 + 사용자가 끈 서버 1개. 카탈로그 이름은 꺼 두어 설치 제안 경로를 따로 본다.
writeFileSync(
	join(agentDir, "mcp.json"),
	JSON.stringify({
		mcpServers: { "user-stub": stub("user-stub", "lookup", "Look up a user-level reference.") },
		disabledServers: ["github"],
	}),
);

// ---------------------------------------------------------------------------
// fake provider
// ---------------------------------------------------------------------------
const usage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
type ProviderContext = { systemPrompt?: unknown; messages: unknown[]; tools?: Array<{ name: string; description?: string; parameters?: unknown }> };
/** tool은 provider 요청을 보고 호출 인자를 만든다(장치 이름은 실행 중에만 안다). */
type Step = { tool?: (context: ProviderContext) => { name: string; args: Record<string, unknown> }; inspect?: (context: ProviderContext) => void };

function fakeStream(steps: Step[]) {
	let index = 0;
	return (_model: unknown, context: ProviderContext) => {
		const stream = createAssistantMessageEventStream();
		const step = steps[index++];
		queueMicrotask(() => {
			if (!step) {
				stream.fail(new Error(`unexpected provider call #${index}`));
				return;
			}
			step.inspect?.(context);
			const base = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id, usage: usage(), timestamp: Date.now() };
			const tool = step.tool?.(context);
			if (tool) {
				const toolCall = { type: "toolCall" as const, id: `call-${index}`, name: tool.name, arguments: tool.args };
				const message = { ...base, content: [toolCall], stopReason: "toolUse" as const };
				stream.push({ type: "start", partial: message });
				stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
				stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
				stream.push({ type: "done", reason: "toolUse", message });
			} else {
				const message = { ...base, content: [{ type: "text" as const, text: "ok" }], stopReason: "stop" as const };
				stream.push({ type: "start", partial: message });
				stream.push({ type: "done", reason: "stop", message });
			}
			stream.end();
		});
		return stream;
	};
}

// 프로세스 Settings 싱글턴 대신 세션마다 격리 설정을 넘긴다(같은 프로세스에서 all/per-request를 비교).
async function open(options: { selection: "all" | "per-request"; hasUI?: boolean; mcpManager?: unknown; launch?: boolean }) {
	return createAgentSession({
		cwd: work,
		agentDir,
		settings: Settings.isolated({
			"mcp.selection": options.selection,
			...(hostedMcp && { "tools.commands": true, "mcp.shared": false }),
			...(options.launch && { "launch.enabled": true }),
		}),
		model,
		getApiKey: () => "example",
		hasUI: options.hasUI ?? false,
		disableExtensionDiscovery: true,
		extensions: [createMcpSelection({ agentDir })],
		enableLsp: false,
		skipPythonPreflight: true,
		skills: [],
		rules: [],
		contextFiles: [],
		...(options.mcpManager ? { mcpManager: options.mcpManager } : {}),
		// 19.4.10: `o2ctl services` exists only for a session with the interactive background lifecycle.
		...(options.launch && { backgroundLifecycle: "interactive" }),
	});
}
/** 한 사용자 요청을 보내고 그 요청의 provider 호출 context를 순서대로 돌려준다. */
async function turn(session: { agent: { streamFn: unknown }; prompt(text: string): Promise<unknown> }, prompt: string, steps: Step[] = [{}]) {
	const seen: ProviderContext[] = [];
	session.agent.streamFn = fakeStream(steps.map(step => ({ ...step, inspect: (c: ProviderContext) => seen.push(c) }))) as never;
	await session.prompt(prompt);
	return seen;
}

const mcpNames = (context: ProviderContext | undefined) => {
	if (!context) return [];
	const pattern = /mcp__[A-Za-z0-9_-]+/g;
	// A notice can supersede a catalog line in the prompt, never a schema the request still sends.
	const schemas = new Set(JSON.stringify(context.tools ?? []).match(pattern) ?? []);
	const names = new Set(JSON.stringify(context.systemPrompt).match(pattern) ?? []);
	if (liveMountNotices) {
		// 19.4 keeps the prefix and applies its mounted-command deltas in transcript order.
		for (const message of context.messages) {
			if (!message || typeof message !== "object" || !("role" in message) || message.role !== "developer" ||
				!("content" in message) || !Array.isArray(message.content)) continue;
			for (const block of message.content) {
				if (block?.type !== "text" || typeof block.text !== "string" ||
					!block.text.startsWith("<system-notice>\nTool command inventory changed.\n")) continue;
				let available = true;
				for (const line of block.text.split("\n")) {
					if (line.startsWith("Available tools.")) available = true;
					else if (line === "Unavailable; invocations fail:") available = false;
					const command = /^- `(mcp__[A-Za-z0-9_-]+)`/.exec(line)?.[1];
					if (command) {
						if (available) names.add(command);
						else names.delete(command);
					}
				}
			}
		}
	}
	return [...new Set([...names, ...schemas])].sort();
};
const promptBytes = (context: ProviderContext) =>
	Buffer.byteLength(JSON.stringify(context.systemPrompt)) + Buffer.byteLength(JSON.stringify(context.tools ?? []));
const selectionNotice = (context: ProviderContext | undefined) =>
	String(
		context?.messages
			.map(message => JSON.stringify(message))
			.filter(text => text.includes("[MCP 선택]"))
			.at(-1),
	);

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail: unknown = ""): void {
	if (cond) {
		pass++;
		console.log(`  PASS  ${name}`);
	} else {
		fail++;
		console.log(`  FAIL  ${name} ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
	}
}
const evidence: Record<string, unknown> = {};

// [0] 기준선: selection all(기본)은 활성 서버를 시작 시 전부 연결 시도한다.
{
	const all = await open({ selection: "all" });
	const [seen] = await turn(all.session, "README 오타만 고쳐줘");
	await until(() => spawned().length >= 5);
	// A later per-request connect reuses the protocol era this all-mode probe stores. A session disposed mid-probe stores
	// none, and the cold connect then starts three processes: two probes and the server ([3a], public CI 48481148823).
	if (hostedMcp) {
		await until(() => ["docs-stub", "figma-stub", "user-stub"].every(name => all.mcpManager?.getConnectedServers().includes(name)), 15000);
	}
	evidence.allSpawned = [...spawned()].sort();
	const attempted = hostedMcp ? [...new Set(evidence.allSpawned as string[])] : evidence.allSpawned;
	evidence.allMcpNames = mcpNames(seen);
	evidence.allPromptBytes = promptBytes(seen!);
	check(
		"[0] all 모드는 활성 5개 서버를 시작 시 띄우고 끈 서버는 띄우지 않는다",
		JSON.stringify(attempted) === JSON.stringify(["broken-stub", "docs-stub", "figma-stub", "slow-stub", "user-stub"]),
		evidence.allSpawned,
	);
	await all.session.dispose();
	await all.mcpManager?.disconnectAll();
	// An all-mode stub spawned late under CI load can append its line after disconnectAll returns; clearing the log
	// then left those lines to the per-request checks ([3a] saw figma-stub three times, public CI 48190162464).
	// Clear only once the log has stopped growing for a while.
	let settledLines = -1;
	let quietSince = Date.now();
	await until(() => {
		const lines = spawnLines().length;
		if (lines !== settledLines) {
			settledLines = lines;
			quietSince = Date.now();
		}
		return Date.now() - quietSince >= 1500;
	}, 15000);
}
writeFileSync(spawnLog, "");

// [1-7] per-request, 비UI 경로(loader).
if (liveMountNotices) {
	const controls = await open({ selection: "per-request", launch: true });
	try {
		assert.ok(controls.mcpManager, "the session has MCP, so o2ctl mcp is registered");
		const bash = controls.session.getToolByName("bash");
		const run = async (id: string, command: string) => {
			const result = await bash.execute(id, { command, cwd: work });
			return result.content.map(block => block.type === "text" ? block.text : "").join("\n");
		};
		const services = await run("services-help", "o2ctl services --help");
		check("[0a] o2ctl services remains callable", /o2ctl services (?:ls|list)/.test(services), services);
		const help = await run("o2ctl-help", "o2ctl --help");
		check("[0b] Bash registers the o2ctl MCP namespace (opened 12-01)", /o2ctl mcp mount/.test(help), help);
		const mcp = await run("mcp-list", "o2ctl mcp list");
		// A served list names the configured fixture servers; an error, an empty reply or an unknown namespace does not.
		check("[0c] o2ctl mcp list is served and lists the configured servers", /docs-stub/.test(mcp) && /user-stub/.test(mcp) && !/unknown namespace `mcp`/.test(mcp), mcp);
	} finally {
		await controls.session.dispose();
		await controls.mcpManager?.disconnectAll();
	}
}

const a = await open({ selection: "per-request" });
check("[1] 시작 직후 per-request는 MCP 프로세스를 하나도 띄우지 않는다", spawned().length === 0, spawned());
const [unrelated] = await turn(a.session, "README 오타만 고쳐줘");
evidence.unrelatedMcpNames = mcpNames(unrelated);
evidence.unrelatedPromptBytes = promptBytes(unrelated!);
check("[2] 무관한 요청: 연결 0, provider 요청의 MCP schema/catalog 0", spawned().length === 0 && mcpNames(unrelated).length === 0, { spawned: spawned(), names: mcpNames(unrelated) });

// 관련 요청: 선택 서버만 실제 spawn → 같은 턴 provider 요청에 그 장치만 → 실제 tool 호출 결과.
const [relevant, afterTool] = await turn(a.session, "figma-stub 시안 노드를 읽어서 버튼 색을 맞춰줘", [
	{ tool: c => {
		const name = mcpNames(c).find(name => name.includes("figma"));
		assert.ok(name, "the selected tool is present in the provider request");
		return hostedMcp
			? { name: "bash", args: { command: name, cwd: work } }
			: { name: "write", args: { path: `xd://${name}`, content: "{}" } };
	} },
	{},
]);
evidence.relevantMcpNames = mcpNames(relevant);
evidence.relevantNotice = selectionNotice(relevant);
check("[3a] 관련 요청: figma-stub만 실제 spawn", JSON.stringify(spawned()) === JSON.stringify(["figma-stub"]), spawned());
check("[3b] 같은 턴 provider 요청에 figma 장치만 노출", mcpNames(relevant).length > 0 && mcpNames(relevant).every(name => name.includes("figma")), mcpNames(relevant));
check("[3c] 실제 연결 결과가 '연결됨'으로 모델·사용자 메시지에 전달된다", String(evidence.relevantNotice).includes("연결됨: `figma-stub`"), evidence.relevantNotice);
const toolResult = afterTool?.messages.map(message => JSON.stringify(message)).find(text => text.includes("STUB-figma-stub-OK"));
check("[3d] 실제 stdio transport tool 호출 결과가 대화에 들어온다", toolResult !== undefined, afterTool?.messages.slice(-2));

// 다음 무관 요청: 연결은 유지(재spawn 없음), 선택이 연결한 figma 도구는 숨긴다.
const [hidden] = await turn(a.session, "테스트만 돌려줘");
check("[4a] 이후 무관 요청: 연결 유지·재spawn 없음", count("figma-stub") === 1 && a.mcpManager.getConnectedServers().includes("figma-stub"), spawned());
check("[4b] 이후 무관 요청: 선택 서버 schema 누적 없음", mcpNames(hidden).length === 0, mcpNames(hidden));

// auto→숨김 상태에서 사용자가 /mcp reconnect(manual)하면 소유가 사용자로 바뀌고 이후 not-needed에서도 노출된다.
await a.mcpManager.reconnectServer("figma-stub", { manual: true });
await a.session.refreshMCPTools(a.mcpManager.getTools());
const [afterManual] = await turn(a.session, "테스트만 다시 돌려줘");
check(
	"[4c] auto 연결→숨김→수동 재연결 뒤 not-needed 요청에서도 노출 유지",
	!a.mcpManager.isSelectionConnected("figma-stub") && mcpNames(afterManual).some(name => name.includes("figma")),
	{ selected: a.mcpManager.isSelectionConnected("figma-stub"), names: mcpNames(afterManual) },
);

// 꺼진 서버·미설치 카탈로그: 자동 연결·설치 0, 설치 명령 선택지와 공식 출처 안내만.
const figmaSpawns = count("figma-stub");
const [installTurn] = await turn(a.session, "cloudflare-docs 와 off-stub 공식 문서 확인해줘");
evidence.installNotice = selectionNotice(installTurn);
check("[5a] 꺼진·미설치 서버는 spawn 0", count("off-stub") === 0 && count("figma-stub") === figmaSpawns && spawned().length === figmaSpawns, spawned());
check(
	"[5b] explicit uninstalled catalog entry shows manual installation choices and source only",
	evidence.installNotice.includes("`cloudflare-docs`") &&
		evidence.installNotice.includes("--scope user --url https://docs.mcp.cloudflare.com/mcp") && evidence.installNotice.includes("--scope project --url https://docs.mcp.cloudflare.com/mcp") &&
		evidence.installNotice.includes("https://github.com/cloudflare/mcp-server-cloudflare"),
	evidence.installNotice,
);
check("[5c] 요청에 이름이 나온 꺼진 서버는 /mcp enable 수동 경로를 보인다", String(evidence.installNotice).includes("/mcp enable off-stub"), evidence.installNotice);
// 실제 연결 실패: '연결됨'으로 보고하지 않고, 스스로 재시도하지 않으며, 수동 재연결은 동작한다.
// 포크 19.4.11(649c9a862 "deferred MCP servers stay selectable after a failed handshake")부터 실패한 서버는 후보로
// 남아, 이름을 다시 부른 요청에서만 한 번 더 시도한다. 그 전 코어는 세션이 끝날 때까지 후보에서 뺐다.
const [brokenTurn] = await turn(a.session, "broken-stub 도구로 확인해줘");
evidence.brokenNotice = selectionNotice(brokenTurn);
check(
	"[6a] 연결 실패는 '연결 실패'와 수동 경로로 보고되고 '연결됨'이 아니다",
	count("broken-stub") === 1 && evidence.brokenNotice.includes("연결 실패: `broken-stub`") && !evidence.brokenNotice.includes("연결됨: `broken-stub`"),
	{ spawned: spawned(), notice: evidence.brokenNotice },
);
await turn(a.session, "테스트만 한 번 더 돌려줘");
check(
	"[6b] 실패한 서버는 이름이 없는 다음 요청에서 스스로 재시도되지 않는다",
	count("broken-stub") === 1,
	{ spawned: spawned() },
);
const [brokenAgain] = await turn(a.session, "broken-stub 도구로 다시 확인");
const brokenAgainNotice = selectionNotice(brokenAgain);
check(
	"[6b2] 이름을 다시 부른 요청은 실패한 서버를 한 번만 다시 시도하고 또 '연결 실패'로 보고한다",
	count("broken-stub") === 2 && brokenAgainNotice.includes("연결 실패: `broken-stub`") && !brokenAgainNotice.includes("연결됨: `broken-stub`"),
	{ spawned: spawned(), notice: brokenAgainNotice },
);
const brokenBeforeManual = count("broken-stub");
const brokenManual = await a.mcpManager.reconnectServer("broken-stub", { manual: true });
// 수동 재연결은 기존 core reconnect 의미(내부 재시도 포함)를 그대로 쓴다. 선택 기능은 재시도를 더하지 않는다.
const brokenAfterManual = count("broken-stub");
evidence.brokenSpawnsAfterManual = brokenAfterManual;
check("[6c] 실패 서버의 수동 /mcp reconnect 경로는 유지된다(다시 시도, 여전히 실패)", brokenManual === null && brokenAfterManual > brokenBeforeManual, spawned());

// 취소: 이미 abort된 신호는 spawn 0, handshake 중 취소는 늦은 연결·고아 프로세스 없이 후보로 복귀.
await a.mcpManager.connectDeferred(["slow-stub"], AbortSignal.abort());
check("[7a] 이미 취소된 요청은 선택 서버를 spawn하지 않는다", count("slow-stub") === 0, spawned());
const beforeAbort = handshakes().length;
const cancelled = turn(a.session, "slow-stub 도구로 처리해줘").catch(() => []);
assert.ok(await until(() => handshakes().length > beforeAbort), "the slow initialize request started");
const slowPid = Number(handshakes().at(-1)?.split(" ")[1]);
a.session.abort();
await cancelled;
const slowGone = await until(() => !alive(slowPid));
// 늦은 initialize 응답 시점(4초)이 지나도 연결이 생기지 않는지 본다.
await until(() => a.mcpManager.getConnectionStatus("slow-stub") !== "disconnected", 4500);
const slowDeferred = (await a.mcpManager.getDeferredServers()).some((server: { name: string }) => server.name === "slow-stub");
check(
	"[7b] handshake 중 취소: 연결 0, stub 프로세스 종료, deferred 후보로 복귀",
	slowGone && a.mcpManager.getConnectionStatus("slow-stub") === "disconnected" && slowDeferred,
	{ slowGone, status: a.mcpManager.getConnectionStatus("slow-stub"), slowDeferred },
);

// [8] child: 부모 manager를 재사용하지만 선택·연결·해제를 하지 않는다.
const beforeChild = spawned().length;
const child = await open({ selection: "per-request", mcpManager: a.mcpManager });
await turn(child.session, "docs-stub 로 문서 검색해줘");
await child.session.dispose();
check(
	"[8] child는 부모 manager에 새 연결을 만들지 않고 dispose해도 부모 연결을 끊지 않는다",
	spawned().length === beforeChild && a.mcpManager.getConnectedServers().includes("figma-stub"),
	{ spawned: spawned(), connected: a.mcpManager.getConnectedServers() },
);

// [9] 다른 top-level 세션(UI 지연 discovery 경로): 자기 manager, 연결 0에서 시작. 이름이 없는 요청은 연결하지 않는다.
const b = await open({ selection: "per-request", hasUI: true });
const beforeB = spawned().length;
const [failedTurn] = await turn(b.session, "테스트만 돌려줘");
check("[9a] 세션 격리: 새 세션 manager는 A의 연결을 공유하지 않는다", b.mcpManager !== a.mcpManager && b.mcpManager.getConnectedServers().length === 0, b.mcpManager?.getConnectedServers());
check("[9b] 이름이 없는 요청: 새 spawn 0, schema 0", spawned().length === beforeB && mcpNames(failedTurn).length === 0, { spawned: spawned() });

// [10] 수동 우회: /mcp reconnect(manual)는 deferred 서버를 바로 연결하고, 이름이 없는 요청에서도 노출을 유지한다.
const manualPending = b.mcpManager.reconnectServer("docs-stub", { manual: true });
await b.mcpManager.connectDeferred(["docs-stub"], new AbortController().signal);
const manual = await manualPending;
await b.session.refreshMCPTools(b.mcpManager.getTools());
const [manualTurn, manualResult] = await turn(b.session, "테스트만 돌려줘", [
	{ tool: context => {
		const name = mcpNames(context).find(name => name.includes("docs"));
		assert.ok(name, "the manually connected tool remains visible");
		return hostedMcp
			? { name: "bash", args: { command: name, cwd: work } }
			: { name: "write", args: { path: `xd://${name}`, content: "{}" } };
	} },
	{},
]);
check("[10a] selection did not claim the pending manual connect",
	!b.mcpManager.isSelectionConnected("docs-stub"), spawned());
const docsWorked = manualResult?.messages.some(message => JSON.stringify(message).includes("STUB-docs-stub-OK"));
check("[10] 수동 연결 뒤 무관한 요청에서도 노출되고 실제 도구가 응답한다",
	manual !== null && count("docs-stub") === 1 && Boolean(docsWorked), { spawned: spawned(), names: mcpNames(manualTurn), docsWorked });

// [11] handshake 중 세션 dispose: 소유 manager가 정리되고 고아 stub이 남지 않는다.
const c = await open({ selection: "per-request" });
const beforeDispose = handshakes().length;
const disposing = turn(c.session, "slow-stub 도구로 처리해줘").catch(() => []);
assert.ok(await until(() => handshakes().length > beforeDispose), "the slow initialize request started");
const disposedPid = Number(handshakes().at(-1)?.split(" ")[1]);
let disposedGone = false;
let disposedConnected: string[] = [];
try {
	await c.session.dispose();
	await disposing;
	disposedGone = await until(() => !alive(disposedPid));
	// 늦은 initialize 응답(4초) 시점이 지난 뒤에도 연결이 없어야 한다. 정리는 이 확인 뒤(finally)에 한다.
	await Bun.sleep(4500);
	disposedConnected = c.mcpManager?.getConnectedServers() ?? [];
} finally {
	await c.mcpManager?.disconnectAll();
}
check("[11] handshake 중 dispose: 늦은 연결 없음·stub 프로세스 종료(disconnectAll 이전에 확인)", disposedGone && disposedConnected.length === 0 && !alive(disposedPid), { disposedGone, connected: disposedConnected });

// [12] 서버 이름이 없는 자연어 요청: 선택은 연결하지 않지만 기존 명시적 도구(eval의 mcp.servers/mcp.tools)로 필요한 서버를 찾아 온디맨드 연결한다.
{
	const d = await open({ selection: "per-request" });
	try {
		const beforeD = count("docs-stub");
		let spawnedAtFirstRequest = -1;
		const found: { servers?: unknown; tools?: unknown } = {};
		const [first, second] = await turn(d.session, "사내 문서에서 배포 절차를 찾아줘", [
			{ tool: () => (spawnedAtFirstRequest = count("docs-stub"), { name: "eval", args: { language: "js", code: "const servers = await mcp.servers(); const docs = servers.find(s => s.name === 'docs-stub'); const tools = docs ? await mcp.tools('docs-stub') : []; return JSON.stringify({ servers, tools });" } }) },
			{},
		]);
		void first;
		const text = JSON.stringify(second?.messages ?? []);
		found.servers = /docs-stub/.test(text);
		found.tools = /search_docs/.test(text);
		check("[12a] 이름 없는 요청은 선택 단계에서 새 연결 0", mcpNames(first).length === 0 && spawnedAtFirstRequest === beforeD, { beforeD, spawnedAtFirstRequest, names: mcpNames(first) });
		check("[12b] 같은 요청에서 mcp.servers()가 docs-stub를 보여 주고 mcp.tools()가 필요 시 연결해 도구를 돌려준다", Boolean(found.servers && found.tools), { found, text: text.slice(-600), spawned: spawned() });
	} finally {
		await d.mcpManager?.disconnectAll();
		await d.session.dispose();
	}
}

check("[6d] 수동 재시도 뒤 실패 서버가 끝없이 다시 spawn되지 않는다", count("broken-stub") === brokenAfterManual, { before: brokenAfterManual, now: count("broken-stub") });

// [14] edit-lessons: tool_result additionalContext가 실제 AgentSession에서 모델 요청에 정확히 한 번 들어간다.
{
	const { createEditLessons } = await import(resolve(import.meta.dir, "../agent/extensions/edit-lessons.ts").replace(/\\/g, "/"));
	const lessonFactory = (pi: { on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => void }) => {
		const wrapped = { ...pi, on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) =>
			pi.on(name, (event, ctx) => handler(event, Object.create(ctx as object, {
				memory: { value: { search: async () => ({ items: [{ id: "uniquelesson1", content: "lesson-target.txt 고유 교훈", source: "coding-agent-learn", score: 1 }] }) } },
			}))) };
		return createEditLessons()(wrapped as never);
	};
	const lesson = await createAgentSession({
		cwd: work, agentDir, settings: Settings.isolated({ "mcp.selection": "all", ...(hostedMcp && { "tools.commands": true, "mcp.shared": false }) }),
		model, getApiKey: () => "example", hasUI: false, disableExtensionDiscovery: true, extensions: [lessonFactory as never],
		enableLsp: false, skipPythonPreflight: true, skills: [], rules: [], contextFiles: [],
	});
	const occurrences = (context: ProviderContext | undefined) => (JSON.stringify(context?.messages ?? []).match(/memory:\/\/uniquelesson1/g) ?? []).length;
	const calls = await turn(lesson.session, "lesson-target.txt 를 만들어줘", [
		{ tool: () => ({ name: "write", args: { path: join(work, "lesson-target.txt"), content: "x" } }) },
		{},
	]);
	const next = await turn(lesson.session, "한 번 더 확인해줘");
	check("[14] edit-lessons 교훈이 tool_result 뒤 다음 provider 요청에 정확히 한 번 들어가고 이후 요청에 다시 붙지 않는다",
		occurrences(calls[0]) === 0 && occurrences(calls[1]) === 1 && occurrences(next.at(-1)) === 1,
		{ first: occurrences(calls[0]), second: occurrences(calls[1]), later: occurrences(next.at(-1)) });
	await lesson.session.dispose();
	await lesson.mcpManager?.disconnectAll();
}

for (const created of [b, a]) {
	await created.session.dispose();
	await created.mcpManager?.disconnectAll();
}

const out = process.env.OMP_MCP_SELECTION_EVIDENCE;
if (out) writeFileSync(out, JSON.stringify(evidence, null, 2));
console.log(`\nprompt bytes (system prompt + tools JSON): all=${evidence.allPromptBytes} per-request-unrelated=${evidence.unrelatedPromptBytes}`);
console.log(`\n${pass} pass / ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
