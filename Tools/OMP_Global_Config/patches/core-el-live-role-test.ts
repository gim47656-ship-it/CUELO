// macOS 요소 입력의 메뉴 거절은 live 요소의 role로 판단한다(2026-12-01, 19.4.0 이식 검토 R1-OAI-1, R1-OAI-2, R1-ANT-1).
// 실행: OMP_CORE_PATCH_TARGET=<isolated-patched-core> bun run patches/core-el-live-role-test.ts
// 실제 ComputerWorkerCore run 경로에 가짜 Quartz native session을 붙이고 computer.takeover는 "refuse"로 둔다. 찾을 때는 텍스트 필드나
// 버튼이던 요소가 입력 직전 live로 팝업 버튼이 되거나 live 읽기가 실패하면, 어느 입력 경로도 native 입력을 보내지 않아야 한다.
// 같은 role이면 입력이 그대로 한 번 간다(검사가 모든 입력을 막아서 통과하는 것이 아님을 보인다). 실제 데스크톱은 건드리지 않는다.
import { resolve } from "node:path";

const target = process.env.OMP_CORE_PATCH_TARGET;
if (!target) throw new Error("OMP_CORE_PATCH_TARGET is required; never test the live registry");
const core = resolve(target, "src");
const { ComputerWorkerCore } = await import(`${core}/tools/computer/worker.ts`);
const { ToolError } = await import(`${core}/tools/tool-errors.ts`);

const realConsole = globalThis.console; // worker run 이 전역 console 을 run 출력으로 돌려놓는다
let passed = 0;
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
	if (ok) passed++;
	else failed++;
	realConsole.log(`${ok ? "PASS" : "FAIL"} ${name}${ok || !detail ? "" : ` — ${detail}`}`);
};

type FakeNode = { ref: string; role: string; nativeRole: string; title: string; enabled: boolean; focused: boolean; childCount: number; x: number; y: number; width: number; height: number; actions: string[]; value?: string };
const node = (ref: string, nativeRole: string, title: string): FakeNode => ({ ref, role: nativeRole, nativeRole, title, enabled: true, focused: false, childCount: 0, x: 0, y: 0, width: 80, height: 20, actions: ["AXPress"], value: "" });
// f1·g1은 처음 찾는 요소, f2·g2는 그 ref가 stale이 된 뒤 같은 지문으로 다시 찾아지는 요소다(같은 종류와 제목).
const nodes: Record<string, FakeNode> = {
	f1: node("f1", "AXTextField", "Field"),
	f2: node("f2", "AXTextField", "Field"),
	g1: node("g1", "AXTextField", "Other"),
	g2: node("g2", "AXTextField", "Other"),
	b1: node("b1", "AXButton", "Go"),
};
const replacement: Record<string, string> = { f1: "f2", g1: "g2" };
// live: "same" 그대로, "popup" 입력 직전 팝업 버튼으로 읽힘, "fail" 입력 직전 live 읽기 실패(stale 아님), "empty" 읽혔지만 role이 빈 값,
// "moved" 처음 ref는 stale이고 다시 찾은 ref는 두 번째 읽기부터 팝업 버튼으로 읽힘.
const state = { live: "same" as "same" | "popup" | "fail" | "empty" | "moved", armed: false, deliveries: [] as string[], reads: {} as Record<string, number> };
const deliver = (what: string) => {
	state.deliveries.push(what);
};
const session = {
	capabilities: { backend: "quartz" },
	escapeStops: 0,
	screenState: { screenLocked: false, displayAsleep: false },
	setRunDeadline: () => {},
	holdDisplayUntilReleased: () => {},
	releaseDisplayAwake: () => {},
	// Quartz 실행은 run 마다 "refuse" 아래 남은 전면 제어를 확인한다. 이 가짜 세션은 제어를 잡지 않는다.
	controlState: () => ({ active: false }),
	releaseControl: () => {},
	listDisplays: async () => [],
	listWindows: async () => [{ id: "w1", app: "Fixture", title: "Live Role Fixture", x: 0, y: 0, width: 400, height: 300, focused: false }],
	capture: async () => ({ data: new Uint8Array(4), width: 1, height: 1, sourceWidth: 1, sourceHeight: 1, target: "w1" }),
	axQuery: async (_target: string, query: { title?: string; role?: string }) => {
		if (query.title === "Field") return [nodes.f1];
		if (query.title === "Other") return [nodes.g1];
		if (query.title === "Go") return [nodes.b1];
		// 다시 찾기는 제목 없이 같은 종류로 찾는다.
		if (state.live === "moved" && query.role) return [nodes.f2, nodes.g2];
		return [];
	},
	axNode: async (ref: string) => {
		const base = nodes[ref]!;
		state.reads[ref] = (state.reads[ref] ?? 0) + 1;
		if (!state.armed || state.live === "same") return base;
		if (state.live === "fail") throw new Error("AX read unavailable");
		if (state.live === "empty") return { ...base, nativeRole: "" };
		if (state.live === "moved") {
			if (replacement[ref]) throw new ToolError(`StaleRef: ${ref} is no longer in the tree`);
			return state.reads[ref]! >= 2 ? { ...base, role: "AXPopUpButton", nativeRole: "AXPopUpButton" } : base;
		}
		return { ...base, role: "AXPopUpButton", nativeRole: "AXPopUpButton" };
	},
	axAttributes: async () => [],
	axParent: async () => null,
	axChildren: async () => [],
	axSetValue: async (ref: string) => deliver(`setValue ${ref}`),
	axPerform: async (ref: string, action: string) => deliver(`perform ${action} ${ref}`),
	axClick: async (ref: string) => deliver(`click ${ref}`),
	click: async () => deliver("window click"),
	axKeyChord: async () => deliver("keyChord"),
	axType: async () => {
		deliver("type");
		return { unconfirmed: "fixture" };
	},
	close: async () => {},
	cancel: () => {},
	retire: () => {},
};

type RunResult = { ok: boolean; payload?: { returnValue: unknown }; error?: { message: string } };
const waiters = new Map<string, (result: RunResult) => void>();
let send: (message: unknown) => void = () => {};
const transport = {
	send: (message: { type: string; id?: string } & RunResult) => {
		if (message.type === "result" && message.id) waiters.get(message.id)?.(message);
	},
	onMessage: (handler: (message: unknown) => void) => {
		send = handler;
		return () => {};
	},
	close: () => {},
};
new ComputerWorkerCore(transport, () => session);
const snapshot = { cwd: process.cwd(), sessionId: "el-live-role", captureMaxWidth: 100, captureMaxHeight: 100, display: "", readOnly: false, takeover: "refuse" };
let runs = 0;
const keepAlive = setInterval(() => {}, 1000);
const run = (code: string) => {
	const id = `live-${++runs}`;
	const { promise, resolve: done } = Promise.withResolvers<RunResult>();
	waiters.set(id, done);
	send({ type: "run", id, code, timeoutMs: 10_000, session: snapshot, escape: { key: "live", acknowledged: 0 } });
	return promise;
};

// 요소는 찾을 때의 role로 만들어진다. armed 뒤의 live 읽기만 바뀐다.
const calls: Array<[string, string, string]> = [
	["setValue", "Field", `await el.setValue("x")`],
	["click", "Field", "await el.click()"],
	["press", "Go", "await el.press()"],
	["perform AXPress", "Go", `await el.perform("AXPress")`],
];
const attempt = async (title: string, action: string) => {
	state.armed = false;
	state.deliveries = [];
	return run(`const win = await desktop.window({ title: "Live Role Fixture" });
const [el] = await win.find({ title: ${JSON.stringify(title)} });
${action};
return "sent";`);
};
// run 코드에서 arm 할 방법이 없으므로, 요소를 찾은 뒤 첫 live 읽기부터 바뀌도록 axQuery 뒤에 arm 한다.
const originalQuery = session.axQuery;
session.axQuery = async (...args: Parameters<typeof originalQuery>) => {
	const found = await originalQuery(...args);
	queueMicrotask(() => (state.armed = true));
	return found;
};

realConsole.log("[1] 같은 role이면 입력이 한 번 간다(대조)");
for (const [name, title, action] of calls) {
	state.live = "same";
	const result = await attempt(title, action);
	check(`${name}: 같은 role이면 전달된다`, result.ok && state.deliveries.length === 1, JSON.stringify({ result, deliveries: state.deliveries }));
}

realConsole.log("[2] live role이 팝업 버튼이면 거절하고 아무 입력도 보내지 않는다");
for (const [name, title, action] of calls) {
	state.live = "popup";
	const result = await attempt(title, action);
	check(`${name}: live 팝업 버튼은 거절된다`, !result.ok && /nothing was sent/.test(result.error?.message ?? "") && state.deliveries.length === 0, JSON.stringify({ result, deliveries: state.deliveries }));
}

realConsole.log("[3] live role을 읽지 못하면(조회 실패, 빈 role) 안전하다고 보지 않고 거절한다");
for (const mode of ["fail", "empty"] as const) {
	for (const [name, title, action] of calls) {
		state.live = mode;
		const result = await attempt(title, action);
		check(`${name}: live role ${mode === "fail" ? "조회 실패" : "빈 값"}는 거절된다`, !result.ok && /live role could not be read/.test(result.error?.message ?? "") && state.deliveries.length === 0, JSON.stringify({ result, deliveries: state.deliveries }));
	}
}

realConsole.log("[4] 다시 찾은 요소(reacquired)도 입력 직전 live role로 거절한다");
for (const [name, title, first, second] of [
	["setValue", "Field", `await a.setValue("x")`, `await b.setValue("y")`],
	["click", "Other", "await a.click()", "await b.click()"],
] as const) {
	state.live = "moved";
	state.armed = false;
	state.deliveries = [];
	state.reads = {};
	const moved = replacement[title === "Field" ? "f1" : "g1"]!;
	// a의 입력: 처음 ref가 stale이라 같은 종류의 새 ref로 다시 찾아 한 번 전달한다. b는 옮겨진 ref를 따라가고, 그 live 읽기는 팝업 버튼이다.
	const result = await run(`const win = await desktop.window({ title: "Live Role Fixture" });
const [a] = await win.find({ title: ${JSON.stringify(title)} });
const [b] = await win.find({ title: ${JSON.stringify(title)} });
${first};
${second};
return "sent";`);
	check(`${name}: 다시 찾은 ref가 팝업 버튼이면 두 번째 입력은 거절된다`, !result.ok && /nothing was sent/.test(result.error?.message ?? "") && JSON.stringify(state.deliveries) === JSON.stringify([`${name} ${moved}`]), JSON.stringify({ result, deliveries: state.deliveries }));
}

clearInterval(keepAlive);
realConsole.log(`결과: ${passed} pass, ${failed} fail`);
process.exit(failed === 0 ? 0 : 1);
