// 교차 세션 IRC 라우팅 패치 검증. 실행:
//   bun run ~/.omp/core-patch-test.ts
// 동적 import 예외: 정적 import는 `@oh-my-pi/pi-coding-agent`를 bun 전역 캐시의
// 미패치 사본으로 해석한다. 이 테스트는 omp-web이 실제로 적재하는 사본만 검증해야
// 하므로 디스크 경로를 고정한다(모듈 로딩 경계 테스트).
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import steeringReplyGate from "../agent/extensions/steering-reply-gate";
import { createSettingsTestScope, mnemopiParentState, settingsLike } from "./core-test-settings";
import { fixtureStore, loadMnemopiModules, retainFixture } from "./core-test-mnemopi";

// The child closes session/SQLite handles on exit. Its SDK daemons, however, intentionally
// outlive clients. Keep their private endpoints until shutdown and process exit are observed.
if (process.argv[2] !== "--fixture-worker") {
	const CORE = resolveCore();
	const root = mkdtempSync(join(tmpdir(), "omp-core-patch-fixture-"));
	const home = join(root, "home");
	const temp = join(root, "temp");
	const daemons = join(root, "daemons");
	const mainDir = join(daemons, "main");
	const grouped = process.platform !== "win32";
	let child: ReturnType<typeof Bun.spawn> | undefined;
	let main: ReturnType<typeof Bun.spawn> | undefined;
	let interrupted = 0;
	const stop = (signal: "SIGHUP" | "SIGINT" | "SIGQUIT" | "SIGTERM") => {
		interrupted ||= { SIGHUP: 129, SIGINT: 130, SIGQUIT: 131, SIGTERM: 143 }[signal];
		if (child && child.exitCode === null && child.signalCode === null) {
			try {
				// Report the caller's signal, but don't make Bun dump core on SIGQUIT.
				if (grouped) process.kill(-child.pid, "SIGTERM");
				else child.kill("SIGTERM");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
			}
		}
	};
	process.on("SIGINT", () => stop("SIGINT"));
	process.on("SIGTERM", () => stop("SIGTERM"));
	if (grouped) {
		process.on("SIGHUP", () => stop("SIGHUP"));
		process.on("SIGQUIT", () => stop("SIGQUIT"));
	}
	let safeToRemove = true;
	let exitCode = 1;
	try {
		mkdirSync(home);
		mkdirSync(temp);
		mkdirSync(mainDir, { recursive: true });
		// Unset rather than "": Bun reads an empty XDG_CACHE_HOME as the cwd and left bun/@t@ in the repo. HOME is the temp home.
		for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) delete process.env[name];
		Object.assign(process.env, {
			HOME: home, USERPROFILE: home, TEMP: temp, TMP: temp, TMPDIR: temp,
			PI_CODING_AGENT_DIR: join(home, ".omp", "agent"), PI_CONFIG_DIR: ".omp", OMP_PROFILE: "", PI_PROFILE: "",
			OMP_CORE_PATCH_TARGET: join(CORE, ".."), OMP_CORE_PATCH_FIXTURE_ROOT: root,
			OMP_DAEMON_DIR: mainDir, OMP_DAEMON_TCP: "", OMP_DAEMON_IDLE_EXIT_GRACE_MS: "120000",
		});
		const clientPath = `${CORE}/daemon/client.ts`;
		const sdk = existsSync(clientPath) ? await import(clientPath) : undefined;
		const probe = async (dir: string, deadline: number) => {
			process.env.OMP_DAEMON_DIR = dir;
			for (;;) {
				const client = await sdk.probeDaemon(); // Never starts, upgrades or reconnects.
				if (client || Date.now() >= deadline) return client;
				await Bun.sleep(25);
			}
		};
		let mainClient;
		try {
			if (sdk && !interrupted) {
				safeToRemove = false;
				main = Bun.spawn([process.execPath, `${CORE}/cli.ts`, "__omp_worker_daemon"], {
					cwd: mainDir, env: process.env, detached: grouped, stdin: "ignore", stdout: "ignore", stderr: "inherit",
				});
				const candidate = await probe(mainDir, Date.now() + 10_000);
				if (candidate?.welcome.daemon.pid !== main.pid) {
					candidate?.close();
					throw new Error("Fixture daemon did not start");
				}
				mainClient = candidate;
			}
			if (!interrupted) {
				safeToRemove = false;
				child = Bun.spawn([process.execPath, import.meta.path, "--fixture-worker"], {
					env: process.env, detached: grouped, stdin: "ignore", stdout: "inherit", stderr: "inherit",
				});
				exitCode = await child.exited;
			}
		} finally {
			try {
				if (sdk) {
					const { onProcessExit } = await import(`${CORE}/../../pi-utils/src/procmgr.ts`);
					const { Process } = await import(Bun.resolveSync("@oh-my-pi/pi-natives", CORE));
					const errors = [];
					for (const entry of readdirSync(daemons, { withFileTypes: true })) {
						if (!entry.isDirectory() || entry.name === "main") continue;
						const dir = join(daemons, entry.name);
						if (!existsSync(join(dir, "token"))) continue; // SDK publishes it before spawn.
						try {
							const client = await probe(dir, Date.now() + 10_000);
							if (!client) {
								// The token outlives the server (and can precede spawn). After the SDK
								// startup window, check its lifetime lock instead of guessing a PID.
								const { FileLock } = await import(Bun.resolveSync("@oh-my-pi/pi-natives", CORE));
								const lock = FileLock.tryAcquire(join(dir, "daemon.lock"));
								if (!lock.acquired) throw new Error(`Fixture broker did not answer: ${dir}`);
								lock.release();
								continue;
							}
							const pid = client.welcome.daemon.pid;
							const daemonProcess = Process?.fromPid(pid);
							try {
								await client.request({ op: "shutdown" }, AbortSignal.timeout(10_000));
							} finally {
								client.close();
							}
							const exited = Process ? (daemonProcess ? await daemonProcess.waitForExit({ timeoutMs: 10_000 }) : true)
								: await onProcessExit(pid, AbortSignal.timeout(10_000));
							if (!exited) throw new Error(`Fixture broker still running: ${dir}`);
						} catch (error) {
							errors.push(error);
						}
					}
					if (errors.length) throw new AggregateError(errors, "Could not release fixture brokers");
				}
			} finally {
				const deadline = main && setTimeout(() => main!.kill("SIGKILL"), 10_000);
				try {
					if (mainClient) await mainClient.request({ op: "shutdown" }, AbortSignal.timeout(10_000));
					else main?.kill();
					if (mainClient && main && await main.exited !== 0) throw new Error("Fixture daemon did not exit cleanly");
				} finally {
					mainClient?.close();
					if (main && main.exitCode === null && main.signalCode === null) main.kill("SIGKILL");
					if (main) await main.exited;
					clearTimeout(deadline);
				}
			}
			safeToRemove = true;
		}
	} catch (error) {
		console.error(`Fixture cleanup/verification failed: ${root}`, error);
		exitCode = 1;
		interrupted = 0;
	} finally {
		if (safeToRemove) rmSync(root, { recursive: true, force: true });
	}
	process.exit(interrupted || exitCode);
}

/** 전역 npm 위치는 PC마다 다르다. apply-core-patch.mjs 와 같은 순서로 찾는다. */
function resolveCore(): string {
	const env = process.env.OMP_CORE_PATCH_TARGET;
	const root = join(process.env.APPDATA ?? join(homedir(), "AppData/Roaming"), "npm/node_modules");
	const candidates = env
		? [env]
		: [join(root, "cuelo/node_modules/@oh-my-pi/pi-coding-agent"), join(process.env.CUELO_REAL_HOME ?? homedir(), "cuelo-run/node_modules/@oh-my-pi/pi-coding-agent"), join(root, "omp-web/node_modules/@oh-my-pi/pi-coding-agent"), join(root, "@oh-my-pi/pi-coding-agent")];
	const hit = candidates.find(p => existsSync(join(p, "src/registry/agent-registry.ts")));
	if (!hit) throw new Error(`CUELO 전역 설치를 찾지 못했다: ${candidates.join(", ")}`);
	// 동적 import 는 URL 로 해석되므로 역슬래시를 쓰면 안 된다.
	return join(hit, "src").replace(/\\/g, "/");
}

const CORE = resolveCore();
// session-paths는 options.agentDir와 별도로 전역 resolver의 sessions/registry를 읽는다.
// 부모가 SDK import 이전에 고정한 홈·프로필을 이 자식의 resolver에도 명시한다.
const fixtureRoot = process.env.OMP_CORE_PATCH_FIXTURE_ROOT!;
const { setAgentDir } = await import(`${CORE}/../../pi-utils/src/dirs.ts`);
setAgentDir(join(fixtureRoot, "home", ".omp", "agent"));
console.log(`대상 ${CORE}`);
const { AgentRegistry, MAIN_AGENT_ID } = await import(`${CORE}/registry/agent-registry.ts`);
const { IrcBus } = await import(`${CORE}/irc/bus.ts`);
const { acquireTab, getTabsMapForTest, runInTab } = await import(`${CORE}/tools/browser/tab-supervisor.ts`);

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail = ""): void {
	if (cond) {
		pass++;
		console.log(`  PASS  ${name}`);
	} else {
		fail++;
		console.log(`  FAIL  ${name} ${detail}`);
	}
}

const reg = new AgentRegistry();
const fakeSession = () => ({ isStreaming: false, hasIrcInterrupts: () => false }) as never;

// 세션 A: Main + 서브 둘
reg.register({ id: MAIN_AGENT_ID, displayName: "main", kind: "main", session: fakeSession() });
reg.register({ id: "A1", displayName: "sub", kind: "sub", parentId: MAIN_AGENT_ID, session: fakeSession() });
reg.register({ id: "A2", displayName: "sub", kind: "sub", parentId: "A1", session: fakeSession() });

// 세션 B: 두 번째 top-level (패치가 Main#2를 할당하는 상황을 재현)
reg.register({ id: "Main#2", displayName: "main", kind: "main", session: fakeSession() });
reg.register({ id: "B1", displayName: "sub", kind: "sub", parentId: "Main#2", session: fakeSession() });

console.log("\n[1] rootOf — 계보 추적");
check("A2 -> Main", reg.rootOf("A2") === MAIN_AGENT_ID, `got ${reg.rootOf("A2")}`);
check("A1 -> Main", reg.rootOf("A1") === MAIN_AGENT_ID, `got ${reg.rootOf("A1")}`);
check("B1 -> Main#2", reg.rootOf("B1") === "Main#2", `got ${reg.rootOf("B1")}`);
check("Main -> Main", reg.rootOf(MAIN_AGENT_ID) === MAIN_AGENT_ID);
check("미등록 id는 자기 자신", reg.rootOf("ghost") === "ghost");

console.log("\n[2] listVisibleTo — 세션 스코프");
const visA1 = reg.listVisibleTo("A1").map(r => r.id).sort();
const visB1 = reg.listVisibleTo("B1").map(r => r.id).sort();
check("A1은 자기 트리만 본다", JSON.stringify(visA1) === JSON.stringify(["A2", MAIN_AGENT_ID]), `got ${JSON.stringify(visA1)}`);
check("A1에게 B 트리는 안 보인다", !visA1.includes("B1") && !visA1.includes("Main#2"));
check("B1은 자기 트리만 본다", JSON.stringify(visB1) === JSON.stringify(["Main#2"]), `got ${JSON.stringify(visB1)}`);
check("B1에게 A 트리는 안 보인다", !visB1.includes("A1") && !visB1.includes(MAIN_AGENT_ID));

console.log("\n[3] 사이클 방어");
const cyc = new AgentRegistry();
cyc.register({ id: "X", displayName: "s", kind: "sub", parentId: "Y", session: null });
cyc.register({ id: "Y", displayName: "s", kind: "sub", parentId: "X", session: null });
check("순환 parentId에서 멈춘다", ["X", "Y"].includes(cyc.rootOf("X")));

console.log("\n[4] IrcBus — to:'Main' 별칭 해석과 교차 세션 차단");
const bus = new IrcBus(reg);
const r1 = await bus.send({ from: "B1", to: MAIN_AGENT_ID, body: "ping" });
check("B1의 to:Main은 A의 Main으로 가지 않는다", r1.to !== MAIN_AGENT_ID, `to=${r1.to}`);
check("B1의 to:Main은 Main#2로 재해석된다", r1.to === "Main#2", `to=${r1.to}`);

const r2 = await bus.send({ from: "B1", to: "A1", body: "ping" });
check("B1 -> A1 교차 세션은 거절된다", r2.outcome === "failed", `outcome=${r2.outcome}`);
check("거절 사유가 다른 세션임을 밝힌다", (r2.error ?? "").includes("different top-level session"), `err=${r2.error}`);

const r3 = await bus.send({ from: "A2", to: "A1", body: "ping" });
check("같은 트리 내 전송은 차단되지 않는다", r3.outcome !== "failed" || !(r3.error ?? "").includes("different top-level session"), `outcome=${r3.outcome} err=${r3.error}`);

console.log("\n[5] subagent roster — 로스터 스코프 (collectIrcPeerRoster)");
// 18.3.0은 `hub list` 를 없앴고, SubAgent 는 spawn 시점 시스템 프롬프트 roster 로 피어를 본다.
// 그 live 행은 listVisibleTo 를 쓰므로 rootOf 범위 항목이 그대로 덮는다(parked 는 이름 없이 수만).
const { collectIrcPeerRoster } = await import(`${CORE}/task/executor.ts`);
const rosterIds = (id: string) => collectIrcPeerRoster(reg, id).peers.map((p: { id: string }) => p.id).sort();
const rosterB1 = rosterIds("B1");
check("B1 로스터에 A 트리가 없다", !rosterB1.includes("A1") && !rosterB1.includes("A2"), JSON.stringify(rosterB1));
check("B1 로스터에 A의 Main이 없다", !rosterB1.includes(MAIN_AGENT_ID), JSON.stringify(rosterB1));
const rosterA1 = rosterIds("A1");
check("A1 로스터에 B 트리가 없다", !rosterA1.includes("Main#2") && !rosterA1.includes("B1"), JSON.stringify(rosterA1));
check("A1 로스터에 자기 트리는 있다", rosterA1.includes("A2"), JSON.stringify(rosterA1));

console.log("\n[6] read proc:// · wait — 실행 중 SubAgent 스코프 (runningAgentsOutsideJobs)");
// job 이 없는 실행 중 SubAgent 목록. 18.3.0은 이 함수를 async/job-control.ts 로 옮겼고
// `read proc://` 목록·`/kill` 대상 탐색·빈 `wait` 가 모두 이것을 쓴다.
const { runningAgentsOutsideJobs } = await import(`${CORE}/async/job-control.ts`);
const asSession = (id: string) => ({ agentRegistry: reg, getAgentId: () => id, asyncJobManager: undefined }) as never;
const jobsA1 = runningAgentsOutsideJobs(asSession("A1")).map((a: { id: string }) => a.id).sort();
const jobsB1 = runningAgentsOutsideJobs(asSession("B1")).map((a: { id: string }) => a.id).sort();
check("A1의 목록에 B 트리가 없다", !jobsA1.includes("B1"), `got ${JSON.stringify(jobsA1)}`);
check("A1의 목록에 자기 트리는 있다", jobsA1.includes("A2"), `got ${JSON.stringify(jobsA1)}`);
check("B1의 목록에 A 트리가 없다", !jobsB1.includes("A1") && !jobsB1.includes("A2"), `got ${JSON.stringify(jobsB1)}`);


console.log("\n[7] browser tab worker — 종료 후 abort 전송 예외 격리");
// 실제 장애 순서를 최소 재현한다. run 메시지는 받아 둔 뒤 워커가 terminate 된 것처럼
// abort 메시지에서 InvalidStateError 를 던진다. AbortSignal 리스너의 예외는
// AbortController.abort() 호출자에게 동기 전파되므로 격리되지 않으면 여기서 즉시 실패한다.
// 18.1.17 에서는 그 격리가 우리 EDITS(try/catch)였고, 18.1.18 은 같은 자리를 upstream 의
// safeSend(state 가드 + try/catch, issue #11707)로 옮겼다. 패치 항목에서 뺀 이유가 그것이며,
// 이 검사는 이제 "설치본이 그 보장을 지키는가"를 구현 주체와 무관하게 본다: 호출자에게
// 던지지 않고, 전송이 실패해도 pending tool call 정리를 계속한다.
const tabs = getTabsMapForTest() as Map<string, unknown>;
const pendingRuns = new Map<string, {
	resolve(value: { displays: []; returnValue: unknown; screenshots: [] }): void;
	toolCalls: Map<string, { abort(reason?: unknown): void }>;
}>();
let toolCallAborted = false;
const { promise: runDispatched, resolve: markRunDispatched } = Promise.withResolvers<void>();
const deadWorkerTab = {
	name: "dead-worker-abort-test",
	state: "alive",
	backend: "worker",
	pending: pendingRuns,
	worker: {
		mode: "worker",
		send(message: { type: string }): void {
			if (message.type === "run") markRunDispatched();
			if (message.type === "abort") throw new DOMException("Worker has been terminated", "InvalidStateError");
		},
	},
};
tabs.set(deadWorkerTab.name, deadWorkerTab);
const abortController = new AbortController();
const runPromise = runInTab(deadWorkerTab.name, {
	code: "await wait(60_000)",
	timeoutMs: 60_000,
	signal: abortController.signal,
	session: { settings: settingsLike({ get: () => undefined }) } as never,
});
const { ToolAbortError } = await import(`${CORE}/tools/tool-errors.ts`);
const cancellationWins = readFileSync(`${CORE}/tools/browser/tab-supervisor.ts`, "utf8").includes("const cancellation = new AbortController();");
// 18.20.0 cancellation wins even when the worker settles during its grace period.
const cancelledResult = runPromise.then(() => false, error => {
	if (!(error instanceof ToolAbortError)) throw error;
	return true;
});
await runDispatched;
const pendingRun = [...pendingRuns.values()][0]!;
pendingRun.toolCalls.set("in-flight", { abort: () => { toolCallAborted = true; } });
let abortThrew = false;
try {
	abortController.abort();
} catch {
	abortThrew = true;
}
check("종료된 워커 abort 전송이 호출자까지 던지지 않는다", !abortThrew);
check("전송 실패 뒤에도 pending tool call을 abort한다", toolCallAborted);
pendingRun.resolve({ displays: [], returnValue: undefined, screenshots: [] });
check("취소된 호출의 완료 결과는 해당 코어의 취소 계약을 따른다", await cancelledResult === cancellationWins);
tabs.delete(deadWorkerTab.name);

console.log("\n[8] browser.open Relay 기본값 — 사용자 탭을 빼앗지 않는다");
// 검사 대상인 buildInitPayload 는 모듈 내부 함수라 acquireTab 으로 관찰한다.
// 가짜 브라우저의 target id 조회에서 일부러 던져 워커 생성 직전에 멈추므로,
// 실제 Chrome·워커 없이 "워커에게 넘길 페이지로 무엇을 골랐는가"만 남는다.
// 그 페이지가 곧 opts.url 로 goto 될 페이지다.
// tab-supervisor 는 이미 위에서 한 번 import 했다(같은 모듈 인스턴스를 써야 한다).
const SENTINEL = "stop-before-worker";
const picked: string[] = [];
let createdCount = 0;

function makeFakePage(id: string, url: string, title: string, visible: boolean) {
	const target = {
		type: () => "page",
		url: () => url,
		_getTargetInfo: () => ({ title }),
		page: async () => page,
		// 여기까지 온 페이지가 워커에 넘겨질 페이지다. id 만 남기고 멈춘다.
		createCDPSession: async () => {
			picked.push(id);
			throw new Error(SENTINEL);
		},
	};
	const page = {
		id,
		url: () => url,
		title: async () => title,
		evaluate: async () => visible,
		target: () => target,
	};
	return page;
}

const ompweb = makeFakePage("user-ompweb", "http://127.0.0.1:5199/session", "CUELO", true);
const erp = makeFakePage("user-erp", "https://erp.example.com/work", "ERP 작업", false);
const fakeBrowser = {
	connected: false,
	wsEndpoint: () => "ws://127.0.0.1:9224/devtools/browser/fake",
	targets: () => [ompweb.target(), erp.target()],
	pages: async () => [ompweb, erp],
	newPage: async () => {
		createdCount++;
		return makeFakePage(`created-${createdCount}`, "about:blank", "", true);
	},
};
const handleBase = {
	browser: fakeBrowser,
	cdpUrl: "http://127.0.0.1:9224",
	// 0 이 되면 dispose 로 들어간다. 이 테스트는 handle 을 계속 쓴다.
	refCount: 1,
	stealth: { browserSession: null, override: null },
};
const relayHandle = { ...handleBase, key: "fake-relay", kind: { kind: "relay" } } as never;
const connectedHandle = { ...handleBase, key: "fake-connected", kind: { kind: "connected" } } as never;

async function openAndCatch(name: string, handle: never, opts: Record<string, unknown>): Promise<string> {
	try {
		await acquireTab(name, handle, { timeoutMs: 5_000, ...opts });
		return "no-throw";
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
}

// 각 케이스는 "이번 open이 탭을 새로 만들었는가"만 본다. 누적값을 박아 두면 앞
// 케이스의 실패가 뒤 케이스까지 빨갛게 만들어 원인이 흐려진다.
let createdBefore = createdCount;
const openDefault = await openAndCatch("relay-default", relayHandle, { url: "https://example.com/docs" });
// 18.12.2 부터 upstream(#16119)이 target 없는 Relay open 의 배경 탭을 워커 안에서 직접 만든다. supervisor 는 `page: { kind: "create" }` 만 넘기므로
// 이 시험의 가짜 `browser.newPage` 는 불리지 않고, 워커가 가짜 endpoint 에 붙다 실패한 사유가 err 로 남는다. 순정 본문이 있는 판은 "supervisor 가
// 사용자 탭을 고르지도 새 탭을 만들지도 않는다"를 보고, 없는 판(18.12.1 이하 CUELO 패치)은 기존대로 새 탭을 만들어 진행하는지 본다.
const upstreamRelayTab = readFileSync(`${CORE}/tools/browser/tab-supervisor.ts`, "utf8").includes('page = { kind: "create"');
if (upstreamRelayTab) {
	check("target 없는 Relay open 은 upstream 이 워커 안에서 새 탭을 만든다(supervisor 는 탭을 고르지도 만들지도 않는다)", createdCount === createdBefore && picked.length === 0, `delta=${createdCount - createdBefore} picked=${JSON.stringify(picked)} err=${openDefault}`);
} else {
	check("target 없는 Relay open은 새 탭을 만든다", createdCount === createdBefore + 1, `delta=${createdCount - createdBefore} err=${openDefault}`);
	check("작업은 새로 만든 탭에서 진행된다", picked.at(-1)?.startsWith("created-") === true, `picked=${JSON.stringify(picked)}`);
}
check("사용자가 보던 탭을 채택하지 않는다", !picked.some(id => id.startsWith("user-")), `picked=${JSON.stringify(picked)}`);

createdBefore = createdCount;
const openTargeted = await openAndCatch("relay-target", relayHandle, { url: "https://example.com/docs", target: "erp" });
check("명시 target은 기존 탭을 그대로 고른다", picked.at(-1) === "user-erp", `picked=${JSON.stringify(picked)} err=${openTargeted}`);
check("명시 target일 때는 새 탭을 만들지 않는다", createdCount === createdBefore, `delta=${createdCount - createdBefore}`);

createdBefore = createdCount;
const openNoMatch = await openAndCatch("relay-nomatch", relayHandle, { target: "없는-탭-이름" });
check("일치하는 target이 없으면 새 탭 없이 실패한다", createdCount === createdBefore && openNoMatch.includes("No page target matched"), `delta=${createdCount - createdBefore} err=${openNoMatch}`);

createdBefore = createdCount;
const pickedBeforeConnected = picked.length;
const openConnected = await openAndCatch("cdp-default", connectedHandle, { url: "https://example.com/docs" });
const upstreamConnectedTab = readFileSync(`${CORE}/tools/browser/tab-supervisor.ts`, "utf8").includes("Only `target` borrows an existing page.");
if (upstreamConnectedTab) {
	check("target 없는 connected(CDP)는 기존 사용자 탭을 빌리지 않는다", picked.length === pickedBeforeConnected, `picked=${JSON.stringify(picked)} err=${openConnected}`);
	await openAndCatch("cdp-target", connectedHandle, { target: "CUELO" });
	check("connected(CDP)도 명시 target만 기존 탭을 빌린다", picked.at(-1) === "user-ompweb", `picked=${JSON.stringify(picked)}`);
} else {
	check("connected(CDP)는 기존대로 보이는 탭을 채택한다", picked.at(-1) === "user-ompweb", `picked=${JSON.stringify(picked)} err=${openConnected}`);
}
check("connected는 새 탭을 만들지 않는다", createdCount === createdBefore, `delta=${createdCount - createdBefore}`);

// 같은 이름 재개방: 새 탭을 또 만들지 않고 살아있는 탭을 재사용한다(기존 계약).
const reuseInfo = { url: "about:blank", viewport: { width: 800, height: 600 }, targetId: "created-1" };
let refreshInfo: ((event: { type: string; id: string; info: typeof reuseInfo }) => void) | undefined;
tabs.set("relay-reuse", {
	name: "relay-reuse",
	browser: relayHandle,
	state: "alive",
	backend: "worker",
	kindTag: "relay",
	targetId: "created-1",
	dialogPolicy: undefined,
	pending: new Map(),
	worker: {
		onMessage(handler: typeof refreshInfo) {
			refreshInfo = handler;
			return () => { refreshInfo = undefined; };
		},
		send(message: { type: string; id: string }) {
			if (message.type === "info") refreshInfo?.({ ...message, info: reuseInfo });
		},
	},
	info: reuseInfo,
});
createdBefore = createdCount;
const reused = await acquireTab("relay-reuse", relayHandle, { timeoutMs: 5_000 });
check("같은 이름 재개방은 기존 작업 탭을 재사용한다", reused.created === false, `created=${reused.created}`);
check("재사용은 새 탭을 만들지 않는다", createdCount === createdBefore, `delta=${createdCount - createdBefore}`);
tabs.delete("relay-reuse");
console.log("\n[9] 살아 있는 SubAgent 의 최종 yield — 부모에게 정확히 한 번 전달된다");
// 2026-09-12 실장애 재현. idle 배달은 monitored wake turn 이 되어 relay 가 나갔지만
// (00:50:20 도착), 실행 중 배달은 steer 로 꽂혀 관찰자 없는 continuation turn 이 되고
// 그 turn 의 최종 yield(00:54:47)는 부모에게 어떤 알림도 내지 않았다. 최초 spawn 의 job
// row 는 이미 정산됐으므로 자동 전달 경로가 둘 다 비어 38m14s 를 잃었다.
//
// 여기서는 진짜 배선을 태운다: 진짜 IrcBus/AgentRegistry/IrcBridge 로 배달 분기를 고르고,
// executor 의 attachIrcWakeTurnMonitor 관찰자 + 진짜 yield subprocess 핸들러 +
// finalizeRunResult 로 turn 을 정산한다. 모델 호출은 없다. 세션 자리(관찰자 설치·turn
// 이벤트·continuation 시작)만 fixture 이며, 그 세션 쪽 배선이 실제로 설치됐는지는
// apply-core-patch.mjs --check 의 marker 가 본다.
const { IrcBridge } = await import(`${CORE}/session/irc-bridge.ts`);
const { attachIrcWakeTurnMonitor } = await import(`${CORE}/task/executor.ts`);
const artifactsDir = mkdtempSync(join(tmpdir(), "omp-relay-repro-"));
const globalReg = AgentRegistry.global();
const globalBus = IrcBus.global();

/** 부모(Main)와 남의 트리(Main#2). 받은 것만 기록하는 수신함이다. */
const inbox: Record<string, { from: string; to: string; body: string; replyTo?: string; wakeRelay?: boolean }[]> = {
	[MAIN_AGENT_ID]: [],
	"Main#2": [],
};
const mailboxSession = (id: string) =>
	({
		deliverIrcMessage: async (m: (typeof inbox)[string][number]) => {
			inbox[id]!.push(m);
			return "injected";
		},
		// executeSend await(true)의 종료 감시(awaitTarget)가 대상 세션을 구독한다.
		// 이 하네스의 수신함은 종료 이벤트를 내지 않으므로 no-op 구독으로 충분하다.
		subscribe: () => () => {},
	}) as never;
globalReg.register({ id: MAIN_AGENT_ID, displayName: "main", kind: "main", session: mailboxSession(MAIN_AGENT_ID) });
globalReg.register({ id: "Main#2", displayName: "main", kind: "main", session: mailboxSession("Main#2") });
globalReg.register({ id: "Zeta", displayName: "sub", kind: "sub", parentId: "Main#2", session: mailboxSession("Main#2") });

// SubAgent 쪽: IrcBridgeHost 와 AgentSession 은 실제로도 서로 다른 객체다
// (AgentSession 이 어댑터 리터럴을 만들어 IrcBridge 에 넘긴다). 같은 상태를 공유한다.
let streaming = false;
let lastAssistant: unknown = undefined;
const steered: unknown[] = [];
const listeners = new Set<(event: unknown) => void>();
const ircReplies: Promise<void>[] = [];
let wakeObserver: ((records: unknown[]) => ((error?: unknown) => void | Promise<void>) | undefined) | undefined;
let wokenRecords: unknown[] | undefined;

/** 실행 중 turn 에 꽂힌 부모 steer 는 bridge 가 세션에게 "지금 도는 turn 을 채택하라"고
 *  알려야 한다. 그 판정 자체는 세션 내부(#adoptParentSteerForRunningTurn)라 실제
 *  AgentSession 스모크가 보고, 여기서는 bridge → 세션 호출 계약만 관찰한다. */
let adoptRequests = 0;
const host = {
	agent: { steer: (m: unknown) => steered.push(m) },
	sessionManager: { appendCustomMessageEntry: () => {} },
	settings: settingsLike({ get: () => false }),
	isDisposed: () => false,
	isStreaming: () => streaming,
	planModeEnabled: () => false,
	emitSessionEvent: async () => {},
	wakeForIrc: (records: unknown[]) => {
		wokenRecords = records;
	},
	adoptParentSteerForRunningTurn: () => {
		adoptRequests++;
	},
	// 부모 메시지 auto 재분류의 실제 판정은 core-steer-auto-thinking-test.ts [4] 가 실제 AgentSession 으로 본다.
	reclassifyAutoThinkingForParent: () => {},
	runEphemeralTurn: async () => ({ replyText: "" }),
} as never;
const bridge = new IrcBridge(host);

// The activity observer reads the real Agent queue/model-hook contract too.
// These relay fixtures do not run provider requests; timing behavior is covered by core-activity-watch-test.
const { Agent: ActivityFixtureAgent } = await import(`${CORE}/../../pi-agent-core/src/agent.ts`);
const activityFixtureDisposers: (() => void)[] = [];
const subSession = {
	agent: new ActivityFixtureAgent(),
	sessionManager: { getSessionId: () => "relay-sol-fixture" },
	get isStreaming() { return streaming; },
	addDisposer: (dispose: () => void) => activityFixtureDisposers.push(dispose),
	deliverIrcMessage: (m: unknown, o: unknown) => bridge.deliver(m, o),
	setIrcWakeTurnObserver: (o: typeof wakeObserver) => {
		wakeObserver = o;
	},
	trackIrcReply: (p: Promise<void>) => {
		ircReplies.push(p);
	},
	subscribe: (cb: (event: unknown) => void) => {
		listeners.add(cb);
		return () => listeners.delete(cb);
	},
	getLastAssistantMessage: () => lastAssistant,
	isAdvisorActive: () => false,
	servingModel: undefined,
	hasPendingAsyncWork: () => false,
	abort: async () => {},
	waitForIdle: async () => {},
	// 18.2.1 의 wake 관찰자는 turn 시작마다 세션의 yield 툴 상태를 초기화한다
	// (`resetYieldTurnState(session.getToolByName("yield"))`). 이 하네스는 yield 를
	// subprocess 핸들러로 직접 태우므로 세션 툴을 모델링하지 않는다 - 관찰자가 요구하는
	// 세션 표면만 채운다(`resetYieldTurnState` 는 undefined 를 받아들이는 계약이다).
	getToolByName: () => undefined,
	// 18.12.3 의 wake 관찰자는 message_end 마다 session.isParentIrcSteer 로 부모 steer 소비를 판정한다. 이 하네스는 그 소비를 큐로 따로 흉내 낸다.
	isParentIrcSteer: () => false,
} as never;
globalReg.register({ id: "Sol", displayName: "maker", kind: "sub", parentId: MAIN_AGENT_ID, session: subSession });

// 최초 run 이 끝난 뒤 executor 가 거는 관찰자(installIrcWakeTurnMonitor 와 같은 호출).
attachIrcWakeTurnMonitor(subSession, {
	id: "Sol",
	agent: { name: "maker", source: "project", description: "harness" },
	artifactsDir,
});

/** yield 로 끝나는 turn 하나. 진짜 yield subprocess 핸들러가 종료를 판정한다. */
async function runYieldTurn(text: string): Promise<void> {
	streaming = true;
	const emit = (event: unknown) => {
		for (const l of [...listeners]) l(event);
	};
	emit({ type: "message_start", message: { role: "assistant" } });
	emit({ type: "tool_execution_start", toolName: "yield", toolCallId: "y", args: {} });
	emit({
		type: "tool_execution_end",
		toolName: "yield",
		toolCallId: "y",
		args: {},
		isError: false,
		result: { content: [{ type: "text", text: "Result submitted." }], details: { status: "success", data: { text } } },
	});
	lastAssistant = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
	streaming = false;
}

/** yield 없이 오류로 끝나는 turn. 실제 실패와 같은 자리(마지막 assistant 의
 *  stopReason="error")를 태워 executor 가 실패 결과를 정산하게 한다. */
async function runFailedTurn(): Promise<void> {
	streaming = true;
	for (const l of [...listeners]) l({ type: "message_start", message: { role: "assistant" } });
	lastAssistant = {
		role: "assistant",
		content: [{ type: "text", text: "" }],
		stopReason: "error",
		errorMessage: "provider stream failed",
	};
	streaming = false;
}

/** yield 없이 중단으로 끝나는 turn. stopReason="aborted"를 태워 executor 가
 *  aborted 플래그로 정산(취소 봉투)하게 한다. error 경로와 다른 분기다. */
async function runAbortedTurn(): Promise<void> {
	streaming = true;
	for (const l of [...listeners]) l({ type: "message_start", message: { role: "assistant" } });
	lastAssistant = {
		role: "assistant",
		content: [{ type: "text", text: "" }],
		stopReason: "aborted",
	};
	streaming = false;
}

/** 실제 turn 은 분 단위라 relay 억제 판정(bus.sentSince)이 turn 시작 시각과 명확히
 *  갈리지만, 하네스는 같은 밀리초 안에서 끝난다. turn 경계마다 벽시계를 실제로
 *  넘겨 두 turn 이 시간상 겹치지 않게 한다. */
function nextTurnBoundary(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, 5);
	return promise;
}

/** AgentSession#wakeForIrc 의 계약: 관찰자를 열고 turn 을 돌린 뒤 settle 에서 닫는다. */
async function driveWakeTurn(records: unknown[], text: string): Promise<void> {
	await nextTurnBoundary();
	const finish = wakeObserver?.(records);
	await runYieldTurn(text);
	await finish?.(undefined);
	await Promise.all(ircReplies.splice(0));
}

/** 패치가 IrcBridge 에 더하는 계약 접근자. 패치 전 사본에는 아예 없어서 relay 가
 *  0건이 되고, 그것이 곧 재현하려는 결함이다(에러가 아니라 RED 로 나온다). */
type SteerRelayEntry = { steered: unknown; record: unknown };
type SteerRelayApi = {
	takeParentSteerRelays?: (monitored: boolean) => SteerRelayEntry[];
	reconcileParentSteerRelays?: (queued: readonly unknown[]) => void;
	queueParentSteerRelay?: (...entries: SteerRelayEntry[]) => void;
};
const relayApi = bridge as unknown as SteerRelayApi;
const takeSteerRelays = (monitored: boolean): SteerRelayEntry[] => relayApi.takeParentSteerRelays?.(monitored) ?? [];

/** `steered` 는 이 하네스의 agent-core steering 큐다: bridge 가 실제로 `agent.steer`
 *  로 밀어 넣은 그 객체가 그대로 쌓이고, turn 이 읽어 가면 앞에서부터 빠진다. */
function consumeSteeringQueue(count: number | "all" = "all"): unknown[] {
	return count === "all" ? steered.splice(0) : steered.splice(0, count);
}

/** 패치된 AgentSession#scheduleAgentContinue 와 같은 순서다: 관찰자 유무를 먼저 읽어
 *  그대로 bridge 에 넘기고, 소비할지 남길지는 실제 bridge 코드가 정한다. 하네스가
 *  먼저 꺼내 보는 식으로 순서를 뒤집으면 결함이 숨으므로 이 순서를 고정한다.
 *  `opts.consume` 은 이 turn 이 steering 큐에서 실제로 읽어 간 개수(기본 전부),
 *  `opts.failWith` 는 turn 이 yield 없이 실패로 끝났는지, `opts.abortTurn` 은
 *  turn 이 yield 없이 중단(stopReason="aborted")으로 끝났는지, `duringTurn` 은 turn 안에서
 *  에이전트가 직접 하는 행동(예: 부모에게 직접 답장)이다. */
async function driveSteerContinuation(
	text: string,
	opts: { consume?: number | "all"; failWith?: unknown; abortTurn?: boolean; duringTurn?: () => Promise<unknown> } = {},
): Promise<void> {
	await nextTurnBoundary();
	const observer = wakeObserver;
	const entries = takeSteerRelays(observer !== undefined);
	const finish =
		observer !== undefined && entries.length > 0 ? observer(entries.map(entry => entry.record)) : undefined;
	consumeSteeringQueue(opts.consume ?? "all");
	await opts.duringTurn?.();
	if (opts.abortTurn) await runAbortedTurn();
	else if (opts.failWith === undefined) await runYieldTurn(text);
	else await runFailedTurn();
	await finish?.(opts.abortTurn ? undefined : opts.failWith);
	await Promise.all(ircReplies.splice(0));
	settleTurn();
}

/** 패치된 AgentSession#drainStrandedQueuedMessages 의 정산 한 줄 그대로:
 *  `this.#irc.reconcileParentSteerRelays(this.agent.peekSteeringQueue())`.
 *  큐의 실제 내용(어느 메시지 객체가 남았는지)만으로 판정하며, 하네스는 boolean 을
 *  대신 넘기지 않는다. */
function settleTurn(): void {
	relayApi.reconcileParentSteerRelays?.(steered);
}

const relays = () => inbox[MAIN_AGENT_ID]!.filter(m => m.wakeRelay === true);
const results = () => relays().filter(m => m.body.includes("<task-result"));
// 실패·취소 turn 의 relay 본문은 `<task-result>` 봉투가 아니라 실패 원인 +
// `history://<id>` 포인터를 담은 통지다(18.2.1 executor `buildWakeRelayBody`).
// 봉투를 싣는 것은 yield 로 끝난 turn 뿐이므로 그 계약은 본문 자체로 확인한다.

// (1) idle 배달 → monitored wake turn → relay 1건. 실제로 동작하던 대조군이다.
const wake = await globalBus.send({ from: MAIN_AGENT_ID, to: "Sol", body: "1차 지시" });
check("idle 배달은 wake 로 접수된다", wake.outcome === "woken", `outcome=${wake.outcome}`);
await driveWakeTurn(wokenRecords ?? [], "첫 산출물");
check("wake turn 의 yield 는 부모에게 전달된다", results().length === 1, `relays=${results().length}`);
check(
	"전달된 것은 task-result 봉투다",
	(results()[0]?.body ?? "").includes('id="Sol"') && (results()[0]?.body ?? "").includes('status="completed"'),
	(results()[0]?.body ?? "").slice(0, 120),
);

// (2) 실행 중 배달 → steer. 이 turn 은 마지막 poll 을 놓쳐 steering 큐에 남긴다.
streaming = true;
const steer = await globalBus.send({ from: MAIN_AGENT_ID, to: "Sol", body: "이어서 마무리해라" });
streaming = false;
check("실행 중 배달은 steer 로 꽂힌다", steer.outcome === "injected", `outcome=${steer.outcome}`);
check("steer 는 실제 steering 큐에 들어간다", steered.length === 1, `queued=${steered.length}`);
check(
	"실행 중 배달은 지금 도는 turn 을 채택하라고 세션에 알린다",
	adoptRequests === 1,
	`requests=${adoptRequests}`,
);
settleTurn();

// (3) 밀린 steer 를 잇는 continuation turn 의 최종 yield. 이것이 실장애에서 사라진 결과다.
const before = results().length;
await driveSteerContinuation("최종 산출물");
check("steer 연속 turn 의 최종 yield 도 부모에게 전달된다", results().length === before + 1, `relays=${results().length}`);
check(
	"연속 turn 의 봉투도 같은 id/상태를 싣는다",
	(results()[1]?.body ?? "").includes('id="Sol"') && (results()[1]?.body ?? "").includes('status="completed"'),
	(results()[1]?.body ?? "").slice(0, 120),
);
check("중복 전달은 없다", results().length === 2, `relays=${results().length}`);
check("relay 는 등록된 부모에게만 간다", relays().every(m => m.to === MAIN_AGENT_ID && m.from === "Sol"));
check("남의 트리는 아무것도 받지 않는다", inbox["Main#2"]!.length === 0, `n=${inbox["Main#2"]!.length}`);

// (4) turn 안에서 스스로 답한 경우는 중복으로 또 보내지 않는다(기존 sentSince 억제).
streaming = true;
await globalBus.send({ from: MAIN_AGENT_ID, to: "Sol", body: "상태 알려라" });
streaming = false;
settleTurn();
const beforeSelfAnswer = results().length;
await driveSteerContinuation("직접 답한 뒤의 yield", {
	duringTurn: () => globalBus.send({ from: "Sol", to: MAIN_AGENT_ID, body: "직접 답한다" }),
});
check("직접 답한 turn 은 relay 를 덧붙이지 않는다", results().length === beforeSelfAnswer, `relays=${results().length}`);

// (5) 최초 run 이 아직 job 소유(관찰자 미설치)면 relay 를 만들지 않고, 빚도 소모하지 않는다.
const monitorObserver = wakeObserver;
subSession.setIrcWakeTurnObserver(undefined);
streaming = true;
await globalBus.send({ from: MAIN_AGENT_ID, to: "Sol", body: "최초 run 중 지시" });
streaming = false;
settleTurn();
const beforeJobOwned = relays().length;
await driveSteerContinuation("최초 run 의 yield", { consume: 0 });
check("job 이 소유한 run 에는 relay 를 겹치지 않는다", relays().length === beforeJobOwned, `relays=${relays().length}`);
check("소비되지 않은 부모 steer 는 큐에 그대로 남는다", steered.length === 1, `queued=${steered.length}`);

// (5b) 그 빚은 사라지지 않는다: job 이 정산돼 관찰자가 붙으면 그것을 소비하는
//      continuation 이 정확히 1건 답한다.
subSession.setIrcWakeTurnObserver(monitorObserver);
const beforeHandover = results().length;
await driveSteerContinuation("job 정산 뒤 이어받은 yield");
check(
	"job 소유 중 밀린 steer 는 관찰자가 붙은 뒤 정확히 1건 답한다",
	results().length === beforeHandover + 1,
	`relays=${results().length}`,
);

// (6) 반대로 job turn 이 그 steer 를 실제로 소비했으면 빚은 그 자리에서 사라진다.
//     이후 관찰자가 붙고 무관한 continuation 이 돌아도 relay 는 0건이다.
subSession.setIrcWakeTurnObserver(undefined);
streaming = true;
await globalBus.send({ from: MAIN_AGENT_ID, to: "Sol", body: "job turn 이 소비한 지시" });
streaming = false;
consumeSteeringQueue();
settleTurn();
subSession.setIrcWakeTurnObserver(monitorObserver);
const beforeUnrelated = relays().length;
await driveSteerContinuation("무관한 continuation 의 yield");
check(
	"정산된 job 의 steer 는 무관한 뒤 continuation 으로 새지 않는다",
	relays().length === beforeUnrelated,
	`relays=${relays().length}`,
);

// (6b) 혼합 큐. 부모 steer 는 소비됐고 advisor card·follow-up 만 큐에 남았다.
//      "큐가 비었나" boolean 으로 정산하면 여기서 이미 답한 빚이 살아남아,
//      다음 무관한 continuation 이 남의 결과를 부모 답으로 보낸다.
streaming = true;
await globalBus.send({ from: MAIN_AGENT_ID, to: "Sol", body: "혼합 큐 지시" });
streaming = false;
consumeSteeringQueue();
const advisorTail = { role: "user", content: [{ type: "text", text: "advisor card" }], attribution: "advisor" };
steered.push(advisorTail);
settleTurn();
const beforeMixed = relays().length;
await driveSteerContinuation("혼합 큐 뒤 continuation 의 yield");
check(
	"소비된 부모 steer 는 무관한 큐 잔여물 때문에 살아남지 않는다",
	relays().length === beforeMixed,
	`relays=${relays().length}`,
);

// (6c) 반대 방향. 부모 steer 자체가 큐 tail 로 남아 있으면 정확히 1건 답한다.
streaming = true;
await globalBus.send({ from: MAIN_AGENT_ID, to: "Sol", body: "먼저 온 지시" });
await globalBus.send({ from: MAIN_AGENT_ID, to: "Sol", body: "뒤에 온 지시" });
streaming = false;
consumeSteeringQueue(1);
settleTurn();
check("tail 로 남은 부모 steer 는 큐에 그대로다", steered.length === 1, `queued=${steered.length}`);
const beforeTail = results().length;
await driveSteerContinuation("남은 부모 tail 의 yield");
check("큐에 남은 부모 steer 는 정확히 1건 답한다", results().length === beforeTail + 1, `relays=${results().length}`);

// (7) 세션 경계. 전환이 큐를 비우면 빚도 함께 물러나고, 롤백하면 함께 되살아난다.
streaming = true;
await globalBus.send({ from: MAIN_AGENT_ID, to: "Sol", body: "전환 직전 지시" });
streaming = false;
settleTurn();
const ircSnapshot = bridge.clearPending();
const queuedSnapshot = steered.splice(0);
const beforeCleared = relays().length;
await driveSteerContinuation("전환 뒤 turn 의 yield");
check("세션 전환이 지운 steer 는 relay 되지 않는다", relays().length === beforeCleared, `relays=${relays().length}`);
bridge.restorePending(ircSnapshot);
steered.push(...queuedSnapshot);
const beforeRestored = results().length;
await driveSteerContinuation("롤백 뒤 turn 의 yield");
check("롤백된 전환은 relay 빚도 되살린다", results().length === beforeRestored + 1, `relays=${results().length}`);

// (8) turn 이 실제로 돌지 않은 경우(outcome skipped)는 빚을 재무장해 다음 turn 이 답한다.
streaming = true;
await globalBus.send({ from: MAIN_AGENT_ID, to: "Sol", body: "skipped 직전 지시" });
streaming = false;
relayApi.queueParentSteerRelay?.(...takeSteerRelays(true));
settleTurn();
const beforeRearm = results().length;
await driveSteerContinuation("재무장 뒤의 yield");
check("skipped 로 재무장된 빚은 다음 turn 이 정확히 1건 답한다", results().length === beforeRearm + 1, `relays=${results().length}`);

// (9) 실패로 끝난 continuation. job 도 없고 yield 도 없지만 부모는 종료를 알아야 한다.
//     18.2.1 은 본문을 `<task-result>` 봉투가 아니라 실패 원인 + `history://<id>` 포인터로
//     만든다. artifact 없이 끝난 실패를 봉투로 보고하지 않는다는 그 계약을 함께 고정한다.
streaming = true;
await globalBus.send({ from: MAIN_AGENT_ID, to: "Sol", body: "실패할 지시" });
streaming = false;
settleTurn();
const beforeFailure = relays().length;
await driveSteerContinuation("", { failWith: new Error("provider stream failed") });
const failureBody = relays()[relays().length - 1]?.body ?? "";
check(
	"실패한 continuation 도 부모에게 정확히 1건 알린다",
	relays().length === beforeFailure + 1,
	`relays=${relays().length - beforeFailure}`,
);
check(
	"실패 통지는 실패 원인과 추적 포인터를 담고 결과 artifact 를 주장하지 않는다",
	failureBody.includes("provider stream failed") &&
		failureBody.includes("history://Sol") &&
		!failureBody.includes("<task-result"),
	failureBody.slice(0, 200),
);

// (10) 실패했더라도 그 turn 안에서 부모에게 직접 답했으면 그 답을 되풀이하지 않는다.
//      완료 turn 은 `sentSince` 로 억제되지만 실패 turn 은 "보냈다"와 "답했다"를 구분할 수
//      없어 통지가 한 건 더 간다(18.2.1 설계). 그 통지가 답을 복사하지 않는지가 계약이다.
streaming = true;
await globalBus.send({ from: MAIN_AGENT_ID, to: "Sol", body: "실패 전에 직접 답할 지시" });
streaming = false;
settleTurn();
const beforeFailureSelfAnswer = relays().length;
await driveSteerContinuation("", {
	failWith: new Error("provider stream failed"),
	duringTurn: () => globalBus.send({ from: "Sol", to: MAIN_AGENT_ID, body: "실패 전 직접 보고" }),
});
const selfAnsweredFailureBody = relays()[relays().length - 1]?.body ?? "";
check(
	"직접 답한 실패 turn 의 통지는 그 답을 되풀이하지 않는다",
	relays().length === beforeFailureSelfAnswer + 1 &&
		selfAnsweredFailureBody.includes("provider stream failed") &&
		!selfAnsweredFailureBody.includes("실패 전 직접 보고"),
	`relays=${relays().length - beforeFailureSelfAnswer} body=${selfAnsweredFailureBody.slice(0, 200)}`,
);

// (9b) 중단으로 끝난 continuation. error 가 아니라 stopReason="aborted"이며, executor 는
//      aborted 플래그로 취소 통지를 만든다. 실패 경로와 다른 분기이므로 별도로 고정한다.
streaming = true;
await globalBus.send({ from: MAIN_AGENT_ID, to: "Sol", body: "중단될 지시" });
streaming = false;
settleTurn();
const beforeAbort = relays().length;
await driveSteerContinuation("", { abortTurn: true });
const abortBody = relays()[relays().length - 1]?.body ?? "";
check(
	"중단된 continuation 도 부모에게 정확히 1건 알린다",
	relays().length === beforeAbort + 1,
	`relays=${relays().length - beforeAbort}`,
);
check(
	"중단 통지는 취소 사실과 추적 포인터를 담는다",
	/cancelled/i.test(abortBody) && abortBody.includes("history://Sol") && !abortBody.includes("<task-result"),
	abortBody.slice(0, 200),
);

// (9c) 사용자 steer 는 부모 빚과 steering 큐를 공유하지만 의무를 만들지도 깨뜨리지도 않는다.
//      advisor card 혼합(6b)의 사용자 버전이다.
streaming = true;
await globalBus.send({ from: MAIN_AGENT_ID, to: "Sol", body: "사용자 혼합 지시" });
streaming = false;
consumeSteeringQueue();
const userTail = { role: "user", content: "사용자 후속", attribution: "user" };
steered.push(userTail);
settleTurn();
const beforeUserMixed = relays().length;
await driveSteerContinuation("사용자 혼합 뒤 continuation 의 yield");
check(
	"소비된 부모 steer 는 사용자 잔여물 때문에 살아남지 않는다",
	relays().length === beforeUserMixed,
	`relays=${relays().length}`,
);

streaming = true;
await globalBus.send({ from: MAIN_AGENT_ID, to: "Sol", body: "사용자와 함께 온 지시" });
streaming = false;
steered.push({ role: "user", content: "사용자 끼어듦", attribution: "user" });
settleTurn();
const beforeUserLive = results().length;
await driveSteerContinuation("사용자 혼합 속 부모 tail 의 yield");
check("큐에 남은 부모 steer 는 사용자 혼합 속에서도 정확히 1건 답한다", results().length === beforeUserLive + 1, `relays=${results().length}`);

// (9d) 옛 `send await:true` barrier 검사는 18.3.0에서 대상이 사라졌다(`write agent://` 는 비차단이고
//      replyTo·await 가 없다, irc/messaging.ts:43-100). 사용자 steer 잡음이 부모 빚을 만들거나
//      깨뜨리지 않는다는 계약은 (9c)가 계속 지킨다.
steered.splice(0);

console.log("\n[10] wait 결과 — job 없이 실행 중인 SubAgent 도 보인다");
// 사건의 2차 결함: job 이 이미 정산된 뒤 되살아나 일하는 SubAgent 는 어떤 job 행에도
// 없어서, 부모가 받은 bare `wait` 결과에 아예 나타나지 않았다. 18.3.0 `wait`(top-level 전용,
// tools/wait.ts)는 창 없이 첫 사건에 돌아오므로, job 종료로 깬 결과와 미전달 결과 즉시 회수
// 두 반환 지점이 모두 `read proc://` 와 같은 로스터를 싣는지 본다.
const { WaitTool } = await import(`${CORE}/tools/wait.ts`);
const { AsyncJobManager } = await import(`${CORE}/async/job-manager.ts`);
const waitManager = new AsyncJobManager({});
const jobGate = Promise.withResolvers<void>();
waitManager.register("bash", "long job", async () => {
	await jobGate.promise;
	return "done";
}, { ownerId: "A1" });
const waitSession = {
	agentRegistry: reg,
	getAgentId: () => "A1",
	asyncJobManager: waitManager,
	settings: settingsLike({ get: () => undefined }),
} as never;
const waitPending = new WaitTool(waitSession).execute("t", {} as never);
setTimeout(() => jobGate.resolve(), 50);
const waitOut = await waitPending;
const waitText = JSON.stringify(waitOut.content ?? "");
check("job 종료로 깬 wait 결과에 job 없는 실행 중 SubAgent 가 실린다", waitText.includes("A2"), waitText.slice(0, 200));
check("job 행 자체도 실린다", waitText.includes("long job"), waitText.slice(0, 200));
check("남의 트리는 결과에 없다", !waitText.includes("B1"), waitText.slice(0, 200));

// 두 번째 반환 지점: 이미 정산됐으나 전달되지 않은 결과를 즉시 회수하는 경로.
waitManager.register("bash", "short job", async () => "done", { ownerId: "A1" });
await Promise.all(waitManager.getAllJobs({ ownerId: "A1" }).map((job: { promise: Promise<unknown> }) => job.promise));
const settledOut = await new WaitTool(waitSession).execute("t", {} as never);
const settledText = JSON.stringify(settledOut.content ?? "");
check("미전달 결과 즉시 회수에도 실린다", settledText.includes("A2") && settledText.includes("short job"), settledText.slice(0, 200));
check("취소 목록으로 잘못 실리지 않는다", !settledText.includes("Cancelled"), settledText.slice(0, 200));

waitManager.cancelAll();
(waitManager as unknown as { dispose?: () => void }).dispose?.();

console.log("\n[11] 두 root 세션 — `write agent://Main` 은 보내는 쪽 root 로 풀리고, 관찰 카드와 차단은 자기 트리에 머문다");
// 한 프로세스에 top-level 세션이 둘 있으면(Main, Main#2) 도구 계약이 문서화한 상수 `Main` 은
// 보내는 쪽에서 실제 root 로 번역돼야 한다(bus.#deliver). 18.3.0의 유일한 메시징 진입점
// `write agent://<id>` 는 irc/messaging.ts `executeSend` 를 탄다(internal-urls/agent-protocol.ts:60-88).
// 옛 await·`wait from:"Main"` 다리는 18.3.0에 없다. 모델 호출은 없다.
const { executeSend } = await import(`${CORE}/irc/messaging.ts`);

// 앞 절들이 등록해 둔 전역 상태와 섞이면 경로가 흐려진다. 정본 리셋 훅으로 비운다.
AgentRegistry.resetGlobalForTests();
IrcBus.resetGlobalForTests();
const reg11 = AgentRegistry.global();
const bus11 = IrcBus.global();

type Incoming = { id: string; from: string; to: string; body: string };
/** 받은 것과 UI 관찰 카드를 기록하는 테스트 세션. */
class RoundTripSession {
	readonly received: Incoming[] = [];
	readonly uiRelays: string[] = [];
	isStreaming = true;
	hasIrcInterrupts(): boolean { return false; }
	constructor(readonly id: string) {}
	async deliverIrcMessage(m: Incoming): Promise<"injected"> {
		this.received.push(m);
		return "injected";
	}
	subscribe(): () => void {
		return () => {};
	}
	subscribeRunState(): () => void {
		return () => {};
	}
	emitIrcRelayObservation(record: { content: string }): void {
		this.uiRelays.push(record.content);
	}
}

const mainA = new RoundTripSession(MAIN_AGENT_ID);
const mainB = new RoundTripSession("Main#2");
const solA = new RoundTripSession("Sol");
const solA2 = new RoundTripSession("Sol#b");
const zetaB = new RoundTripSession("Zeta");
const zetaB2 = new RoundTripSession("Zeta#b");
const registerRoundTrip = (session: RoundTripSession, kind: "main" | "sub", parentId?: string): void => {
	reg11.register({ id: session.id, displayName: kind, kind, parentId, session: session as never });
};
registerRoundTrip(mainA, "main");
registerRoundTrip(mainB, "main");
registerRoundTrip(solA, "sub", MAIN_AGENT_ID);
registerRoundTrip(solA2, "sub", MAIN_AGENT_ID);
registerRoundTrip(zetaB, "sub", "Main#2");
registerRoundTrip(zetaB2, "sub", "Main#2");
const deps11 = (senderId: string) => ({ registry: reg11, senderId });

// (1) 두 root 의 자식이 각자 `Main` 에게 보내면 각자의 root 가 받는다.
const sendA = await executeSend(deps11("Sol"), { to: "Main", message: "A 질문" });
const sendB = await executeSend(deps11("Zeta"), { to: "Main", message: "B 질문" });
check("root A 자식의 `Main` 은 root A 가 받는다", mainA.received.some(m => m.body === "A 질문"), JSON.stringify(sendA.content).slice(0, 160));
check(
	"root B 자식의 `Main` 은 root B(Main#2)가 받는다",
	mainB.received.some(m => m.body === "B 질문"),
	JSON.stringify(sendB.content).slice(0, 160),
);
check(
	"남의 root 는 상대 요청을 받지 않는다",
	!mainA.received.some(m => m.body === "B 질문") && !mainB.received.some(m => m.body === "A 질문"),
	`a=${mainA.received.length} b=${mainB.received.length}`,
);

// (2) 관찰 UI. 자식끼리의 전달은 그 트리의 main 화면에만 떠야 한다.
mainA.uiRelays.length = 0;
mainB.uiRelays.length = 0;
await executeSend(deps11("Zeta"), { to: "Zeta#b", message: "root B 내부 전달" });
check(
	"root B 내부 전달은 root B 의 UI 에만 뜬다",
	mainB.uiRelays.length === 1 && mainA.uiRelays.length === 0,
	`a=${mainA.uiRelays.length} b=${mainB.uiRelays.length}`,
);
await executeSend(deps11("Sol"), { to: "Sol#b", message: "root A 내부 전달" });
check(
	"root A 내부 전달은 root A 의 UI 에만 뜬다",
	mainA.uiRelays.length === 1 && mainB.uiRelays.length === 1,
	`a=${mainA.uiRelays.length} b=${mainB.uiRelays.length}`,
);

// (3) 교차 세션 차단: 모델이 보는 결과 문장도 실패여야 한다.
const crossTree = await executeSend(deps11("Zeta"), { to: "Sol", message: "남의 트리로" });
const crossText = JSON.stringify(crossTree.content);
check("교차 세션 전송은 거부된다", crossText.includes("different top-level session"), crossText.slice(0, 200));
check("남의 트리 수신함은 비어 있다", solA.received.length === 0, `n=${solA.received.length}`);

// (4) 브로드캐스트도 자기 트리의 live peer 에게만 간다(listVisibleTo). 18.17.0 부터 upstream 은 main 만 broadcast 하게
// 했으므로(subagent broadcast 는 거부되고 아무에게도 닿지 않는다), 그 판에서는 root B 의 main 이 보낸다.
const beforeBroadcast = { a: mainA.received.length, sol: solA.received.length, b: mainB.received.length, zeta: zetaB.received.length, zeta2: zetaB2.received.length };
const subBroadcast = JSON.stringify((await executeSend(deps11("Zeta"), { to: "all", message: "B 브로드캐스트" })).content);
const mainOnlyBroadcast = subBroadcast.includes("Only the main agent can broadcast");
if (mainOnlyBroadcast) {
	check(
		"subagent broadcast 는 거부되고 아무에게도 닿지 않는다",
		mainB.received.length === beforeBroadcast.b && zetaB2.received.length === beforeBroadcast.zeta2,
		`b=${mainB.received.length} zeta2=${zetaB2.received.length}`,
	);
	await executeSend(deps11("Main#2"), { to: "all", message: "B 브로드캐스트" });
}
check(
	"브로드캐스트는 남의 트리에 닿지 않는다",
	mainA.received.length === beforeBroadcast.a && solA.received.length === beforeBroadcast.sol,
	`a=${mainA.received.length} sol=${solA.received.length}`,
);
check(
	"브로드캐스트는 자기 트리에 닿는다",
	mainOnlyBroadcast
		? zetaB.received.length === beforeBroadcast.zeta + 1 && zetaB2.received.length === beforeBroadcast.zeta2 + 1
		: mainB.received.length === beforeBroadcast.b + 1,
	`b=${mainB.received.length} zeta=${zetaB.received.length} zeta2=${zetaB2.received.length} sub=${subBroadcast.slice(0, 120)}`,
);

console.log("\n[12] wait 대기 근거 — 남의 트리 실행 중 에이전트가 이 세션의 wait 를 붙잡지 않는다");
// 18.3.0 `wait` 는 job 이 없어도 실행 중 peer 가 있으면 첫 사건까지(최대 30분) 막는다
// (tools/wait.ts:83-88). 그 peer 판정은 listVisibleTo 라 범위가 없으면 다른 세션의
// 실행 중 SubAgent 가 이 세션을 붙잡는다(HubMigrationMap 실행 증거 X1). 18.5.1 의 `wait` 는 자기 job·service 만
// 기다리고, 없으면 peer 와 무관하게 즉시 "Nothing to wait for" ToolError 로 끝난다. 18.12.4(#16445)부터는 같은 경우를
// 오류 대신 "Nothing to wait for: …" 결과(useless)로 돌려준다. 어느 판이든 즉시 돌아와야 한다.
const lonelyRoot = new RoundTripSession("Main#3");
registerRoundTrip(lonelyRoot, "main");
const lonelyOut = await Promise.race([
	new WaitTool({ agentRegistry: reg11, getAgentId: () => "Main#3", asyncJobManager: undefined, settings: settingsLike({ get: () => undefined }) } as never)
		.execute("t", {} as never)
		.catch((error: unknown) => ({ content: `THROWN: ${error instanceof Error ? error.message : String(error)}` })),
	new Promise<{ content: unknown }>(resolve => setTimeout(() => resolve({ content: "BLOCKED" }), 2_000)),
]);
const lonelyText = JSON.stringify(lonelyOut.content ?? "");
check(
	"자기 트리에 대기 대상이 없으면 즉시 돌아온다",
	lonelyText.includes("No running background jobs") || lonelyText.includes("THROWN: Nothing to wait for") || lonelyText.includes("Nothing to wait for: "),
	lonelyText.slice(0, 200),
);
reg11.unregister("Main#3");

console.log("\n[14] 실행 전 모델 계약 — 요청 모델, 승인 후보, 아니면 첫 프롬프트 전 거부");
const { selectSubagentApprovedModel } = await import(`${CORE}/task/executor.ts`);
const { SessionManager } = await import(`${CORE}/session/session-manager.ts`);
const MUSE_SELECTOR = "opencode-go/muse-spark-1.3-contributor:xhigh";
const mrMuse = { provider: "opencode-go", id: "muse-spark-1.3-contributor", api: "openai-responses" };
const mrBai = { provider: "b-ai", id: "deepseek-v4.1-flash", api: "openai-completions" };
const mrOpus = { provider: "anthropic", id: "claude-opus-4-6", api: "anthropic-messages" };
const mrCatalog = [mrMuse, mrBai, mrOpus];
const MR_CHAINS = {
	impl: [MUSE_SELECTOR],
	"b-ai/deepseek-v4.1-flash": [MUSE_SELECTOR],
	review: [],
	"opencode-go/muse-spark-1.3-contributor": [],
};
// HANDOFF 63-81 재현: b-ai 자격증명 없음, Muse·Opus 는 인증 있음.
const MR_AUTHED = ["opencode-go/muse-spark-1.3-contributor", "anthropic/claude-opus-4-6"];
const MR_ROLES = { impl: "b-ai/deepseek-v4.1-flash:max", review: "anthropic/claude-opus-4-6:xhigh" };
function mrSelectionArgs({ chains, authed, requestedModel, authFallbackUsed = false, patterns }) {
	const authedSet = new Set(authed);
	return {
		requestedModel,
		requestedThinkingLevel: "max",
		requestedExplicitThinkingLevel: true,
		authFallbackUsed,
		parentActiveModelPattern: "anthropic/claude-opus-4-6:xhigh",
		modelPatterns: patterns,
		role: "impl",
		settings: settingsLike({
			get: key => (key === "retry.fallbackChains" ? chains : undefined),
			getModelRoles: () => MR_ROLES,
			getModelRole: role => MR_ROLES[role],
		}),
		modelRegistry: {
			getAvailable: () => mrCatalog,
			find: (provider, id) => mrCatalog.find(model => model.provider === provider && model.id === id),
			hasProvider: provider => mrCatalog.some(model => model.provider === provider),
			hasConfiguredAuth: model => authedSet.has(`${model.provider}/${model.id}`),
		},
	};
}
const BAI_PATTERN = ["b-ai/deepseek-v4.1-flash:max"];
const OPUS_PATTERN = ["anthropic/claude-opus-4-6:xhigh"];
const mrNormal = selectSubagentApprovedModel(
	mrSelectionArgs({ chains: MR_CHAINS, authed: MR_AUTHED, requestedModel: mrOpus, patterns: OPUS_PATTERN }),
);
check(
	"정상 경로: 요청 모델이 인증되면 대체 0(후보를 써도 결과가 바뀌지 않는다)",
	mrNormal.reason === "ok" && !mrNormal.substituted && mrNormal.model?.id === "claude-opus-4-6",
	`got ${JSON.stringify({ reason: mrNormal.reason, substituted: mrNormal.substituted, id: mrNormal.model?.id })}`,
);
const mrUnusable = selectSubagentApprovedModel(
	mrSelectionArgs({ chains: MR_CHAINS, authed: MR_AUTHED, requestedModel: mrBai, patterns: BAI_PATTERN }),
);
check(
	"primary 무인증(authFallbackUsed=false)도 승인 후보로 간다",
	mrUnusable.reason === "approved-candidate" &&
		mrUnusable.substituted &&
		mrUnusable.model?.id === "muse-spark-1.3-contributor",
	`got ${JSON.stringify({ reason: mrUnusable.reason, id: mrUnusable.model?.id })}`,
);
check(
	"승인 후보의 :xhigh 가 실제 선택에 살아 있다(Maker 의 :max 로 덮이지 않는다)",
	mrUnusable.thinkingLevel === "xhigh" && mrUnusable.explicitThinkingLevel === true,
	`got ${JSON.stringify({ level: mrUnusable.thinkingLevel, explicit: mrUnusable.explicitThinkingLevel })}`,
);
const mrParentSub = selectSubagentApprovedModel(
	mrSelectionArgs({ chains: MR_CHAINS, authed: MR_AUTHED, requestedModel: mrOpus, patterns: BAI_PATTERN, authFallbackUsed: true }),
);
check(
	"코어가 부모 모델로 대체해 온 경우에도 부모가 아니라 승인 후보를 쓴다",
	mrParentSub.reason === "approved-candidate" &&
		mrParentSub.model?.id === "muse-spark-1.3-contributor" &&
		mrParentSub.parentSubstituted === undefined,
	`got ${JSON.stringify({ reason: mrParentSub.reason, id: mrParentSub.model?.id })}`,
);
const mrUnresolved = selectSubagentApprovedModel(
	mrSelectionArgs({ chains: MR_CHAINS, authed: MR_AUTHED, requestedModel: undefined, patterns: BAI_PATTERN }),
);
check(
	"모델 해석 실패도 부모가 아니라 승인 후보로 간다",
	mrUnresolved.reason === "approved-candidate" && mrUnresolved.model?.id === "muse-spark-1.3-contributor",
	`got ${JSON.stringify({ reason: mrUnresolved.reason, id: mrUnresolved.model?.id })}`,
);
const mrNoApproved = selectSubagentApprovedModel(
	mrSelectionArgs({ chains: {}, authed: MR_AUTHED, requestedModel: mrBai, patterns: BAI_PATTERN }),
);
check(
	"승인 후보가 없으면 거부 조건을 돌려준다(호출자가 세션 생성 전에 throw)",
	mrNoApproved.reason === "unusable" && !mrNoApproved.substituted && mrNoApproved.approved.length === 0,
	`got ${JSON.stringify({ reason: mrNoApproved.reason, approved: mrNoApproved.approved })}`,
);
const mrUnauth = selectSubagentApprovedModel(
	mrSelectionArgs({ chains: MR_CHAINS, authed: ["anthropic/claude-opus-4-6"], requestedModel: mrBai, patterns: BAI_PATTERN, authFallbackUsed: true }),
);
check(
	"승인 후보가 모두 인증 불가면 부모 대체 대신 거부 조건 + 후보 목록",
	mrUnauth.reason === "auth-fallback" &&
		mrUnauth.substituted === false &&
		mrUnauth.approved[0] === MUSE_SELECTOR &&
		mrUnauth.parentSubstituted === "anthropic/claude-opus-4-6:xhigh",
	`got ${JSON.stringify({ reason: mrUnauth.reason, approved: mrUnauth.approved })}`,
);
// 18.4.5(#13789): role 키는 배정 모델이 effort만 다를 때도 그 role의 chain을 가진다(가장 약한 tier). 승인 후보는
// upstream과 같은 resolveRetryFallbackChainKey로 찾으므로, role 힌트 없이 배정과 다른 effort로 요청해도 그 role의 승인
// 후보를 쓰고 부모 모델로 새지 않는다. 18.4.4 이하 core에는 이 tier가 없다(getRetryFallbackRole 도입 판에서만 본다).
const { getRetryFallbackRole: mrGetRetryFallbackRole } = await import(`${CORE}/session/retry-fallback-chains.ts`);
if (typeof mrGetRetryFallbackRole !== "function") {
	console.log("  SKIP  이 core 에는 role chain effort tier(#13789)가 없다(18.4.5 이전)");
} else {
	const mrEffort = selectSubagentApprovedModel({
		...mrSelectionArgs({ chains: { impl: [MUSE_SELECTOR] }, authed: MR_AUTHED, requestedModel: mrBai, patterns: ["b-ai/deepseek-v4.1-flash:high"] }),
		role: undefined,
	});
	check(
		"#13789 공존: 배정(:max)과 다른 effort(:high) 요청도 그 role의 승인 후보로 가고 부모로 새지 않는다",
		mrEffort.reason === "approved-candidate" && mrEffort.model?.id === "muse-spark-1.3-contributor" && mrEffort.parentSubstituted === undefined,
		`got ${JSON.stringify({ reason: mrEffort.reason, id: mrEffort.model?.id, approved: mrEffort.approved })}`,
	);
}
const { mkdtempSync: mrMkdtemp, readdirSync: mrReaddir, readFileSync: mrReadFile, rmSync: rmTemp } = await import("node:fs");
const { join: joinPath } = await import("node:path");
const { tmpdir: mrTmpdir } = await import("node:os");
const mrSessionDir = mrMkdtemp(joinPath(mrTmpdir(), "omp-model-change-"));
try {
	const mrManager = SessionManager.create(mrSessionDir, mrSessionDir);
	if (typeof mrManager.ensureOnDisk === "function") mrManager.ensureOnDisk();
	// 대체 실행(요청은 b-ai, 실제는 Muse) / 정상 실행 / 미관측 호출 세 가지를 영속시킨다.
	const substitute = ["opencode-go/muse-spark-1.3-contributor", "b-ai/deepseek-v4.1-flash:max"];
	const selected = ["anthropic/claude-opus-4-6", "anthropic/claude-opus-4-6:xhigh"];
	const structuredFallback = mrReadFile(`${CORE}/session/session-manager.ts`, "utf8").includes("fallback: options?.fallback,");
	if (structuredFallback) {
		mrManager.appendModelChange(substitute[0], undefined, { resolvedModelIsFallback: true, requestedModel: substitute[1] });
		mrManager.appendModelChange(selected[0], undefined, { requestedModel: selected[1] });
	} else {
		mrManager.appendModelChange(substitute[0], undefined, true, substitute[1]);
		mrManager.appendModelChange(selected[0], undefined, undefined, selected[1]);
	}
	mrManager.appendModelChange("anthropic/claude-opus-4-6");
	const file = mrReaddir(mrSessionDir).find(name => name.endsWith(".jsonl"));
	const mrEntries = file
		? mrReadFile(joinPath(mrSessionDir, file), "utf8")
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line))
				.filter(entry => entry.type === "model_change")
		: [];
	check(
		"영속 JSONL 에 요청/실제/대체 삼상이 그대로 남는다",
		mrEntries.length === 3 &&
			mrEntries[0].model === "opencode-go/muse-spark-1.3-contributor" &&
			mrEntries[0].requestedModel === "b-ai/deepseek-v4.1-flash:max" &&
			mrEntries[0].resolvedModelIsFallback === true,
		`got ${JSON.stringify(mrEntries[0] ?? null)}`,
	);
	check(
		"정상 실행은 대체 표시 없이 요청 selector 만 남는다",
		mrEntries[1]?.model === "anthropic/claude-opus-4-6" &&
			mrEntries[1]?.requestedModel === "anthropic/claude-opus-4-6:xhigh" &&
			mrEntries[1]?.resolvedModelIsFallback === undefined,
		`got ${JSON.stringify(mrEntries[1] ?? null)}`,
	);
	const lacksFallbackField = entry => Object.prototype.hasOwnProperty.call(entry, "resolvedModelIsFallback") === false;
	const lacksRequestedField = entry => Object.prototype.hasOwnProperty.call(entry, "requestedModel") === false;
	check(
		"미관측 3인수 호출은 false 로 굳지 않고 필드가 비어 있다",
		mrEntries[2] !== undefined && lacksFallbackField(mrEntries[2]) && lacksRequestedField(mrEntries[2]),
		"got " + JSON.stringify(mrEntries[2] ?? null),
	);
} finally {
	rmTemp(mrSessionDir, { recursive: true, force: true });
}

console.log("\n[15] TodoTracker — 정본 목록의 모든 변경이 todo_changed 로 나온다 (전이·clear·브랜치 재수화)");
// 사용자 불만의 실제 원인: 정본 목록은 트래커가 들고 있는데 그것이 바뀌었다고 알리는 이벤트가
// 없었다. `todo` 툴 결과는 transcript 에 남지만 `/todo`, RPC set_todos, TUI 조정, 브랜치 재수화는
// 모두 AgentSession.setTodoPhases → tracker.setPhases 를 타면서 아무 기록도 남기지 않으므로,
// 구독자(웹 표시줄)는 bootstrap 스냅샷 이후의 변화를 모른 채 멈춘다. 실제 패치본 TodoTracker 를
// 그대로 만들어 발신 지점과 그 위임 경로를 본다. 패치 전 사본에는 이벤트가 아예 없어서 아래
// 검사가 예외가 아니라 RED 로 나온다(문자열 단언이 아니라 실제 발신 객체를 본다).
const { TodoTracker } = await import(`${CORE}/session/todo-tracker.ts`);
const { USER_TODO_EDIT_CUSTOM_TYPE } = await import(`${CORE}/tools/todo.ts`);

type TodoPhaseShape = { name: string; tasks: { content: string; status: string }[] };
const todoEmitted: { type: string; phases?: TodoPhaseShape[] }[] = [];
const todoBranch: unknown[] = [];
const todoHost = {
	agent: { state: { messages: [] } },
	sessionManager: { getBranch: () => todoBranch },
	settings: settingsLike({ get: () => undefined }),
	model: () => undefined,
	agentKind: () => "main",
	emitSessionEvent: async (event: { type: string; phases?: TodoPhaseShape[] }) => {
		todoEmitted.push(event);
	},
	scheduleAgentContinue: () => {},
	promptGeneration: () => 0,
	hasPendingAsyncWake: () => false,
	getActiveToolNames: () => [],
	getEnabledToolNames: () => [],
	toolRegistry: () => new Map(),
	planModeEnabled: () => false,
	prewalkWillHandoff: () => false,
	consumeLastServedToolChoiceLabel: () => undefined,
};
const todoTracker = new TodoTracker(todoHost as never);
/** 관찰한 마지막 이벤트. 파일 전체가 이 정의 하나로 "방금 나간 발신"을 가리킨다. */
const todoLastEvent = () => todoEmitted.at(-1);

// (1) 완료/진행/대기 세 상태를 한 번에. payload 는 정본 목록 그대로이고 발신은 정확히 한 번이다.
const threeStates: TodoPhaseShape[] = [
	{
		name: "검증",
		tasks: [
			{ content: "완료 항목", status: "completed" },
			{ content: "진행 항목", status: "in_progress" },
			{ content: "대기 항목", status: "pending" },
		],
	},
];
todoTracker.setPhases(threeStates as never);
check(
	"setPhases 가 todo_changed 를 낸다",
	todoEmitted.length === 1 && todoLastEvent()?.type === "todo_changed",
	`types=${JSON.stringify(todoEmitted.map(e => e.type))}`,
);
check(
	"payload 가 세 상태를 그대로 담는다",
	JSON.stringify(todoLastEvent()?.phases) === JSON.stringify(threeStates),
	`phases=${JSON.stringify(todoLastEvent()?.phases ?? null)}`,
);
check("변경 한 번에 이벤트도 한 번이다(자기 발신으로 다시 돌지 않는다)", todoEmitted.length === 1, `count=${todoEmitted.length}`);

// (2) 상태 전이: 같은 항목이 pending → in_progress → completed 로 갈 때마다 그 시점 상태가 나온다.
const transition = (status: string): TodoPhaseShape[] => [{ name: "검증", tasks: [{ content: "대기 항목", status }] }];
const seenStatuses: string[] = [];
const beforeTransitions = todoEmitted.length;
for (const status of ["pending", "in_progress", "completed"]) {
	todoTracker.setPhases(transition(status) as never);
	seenStatuses.push(todoLastEvent()?.phases?.[0]?.tasks[0]?.status ?? "NONE");
}
check(
	"전이마다 그 시점의 상태가 그대로 나온다",
	JSON.stringify(seenStatuses) === JSON.stringify(["pending", "in_progress", "completed"]),
	`got ${JSON.stringify(seenStatuses)}`,
);
check(
	"전이 3회에 이벤트도 3건(누락·중복 없음)",
	todoEmitted.length - beforeTransitions === 3,
	`delta=${todoEmitted.length - beforeTransitions}`,
);

// (3) 빈 목록은 권위 있는 clear 다. "무변화라 이벤트 없음"이 아니라 빈 배열을 담은 이벤트가 나온다.
todoTracker.setPhases([] as never);
check("clear 도 todo_changed 로 나온다", todoLastEvent()?.type === "todo_changed", `types=${JSON.stringify(todoEmitted.map(e => e.type))}`);
check(
	"clear 의 payload 는 빈 배열이다(스냅샷이 목록 없음의 권위다)",
	Array.isArray(todoLastEvent()?.phases) && todoLastEvent()!.phases!.length === 0,
	`phases=${JSON.stringify(todoLastEvent()?.phases ?? null)}`,
);
check("clear 뒤 트래커도 비어 있다", todoTracker.phases.length === 0, `phases=${JSON.stringify(todoTracker.phases)}`);

// (4) payload 는 정본과 분리된 복제본이다. 호출자가 넘긴 배열이든 구독자가 받은 payload 든
//     나중에 고쳐도 트래커 상태는 그대로여야 한다(스냅샷 불변성).
const inputAlias: TodoPhaseShape[] = [{ name: "p", tasks: [{ content: "c", status: "pending" }] }];
todoTracker.setPhases(inputAlias as never);
const payloadAlias = todoLastEvent()?.phases;
inputAlias[0]!.tasks[0]!.status = "completed";
check(
	"호출자가 넘긴 배열을 나중에 고쳐도 트래커는 그대로다",
	todoTracker.phases[0]?.tasks[0]?.status === "pending",
	`tracker=${todoTracker.phases[0]?.tasks[0]?.status}`,
);
check(
	"호출자가 넘긴 배열을 나중에 고쳐도 이미 나간 payload 는 그대로다",
	payloadAlias?.[0]?.tasks[0]?.status === "pending",
	`payload=${payloadAlias?.[0]?.tasks[0]?.status}`,
);
if (payloadAlias) payloadAlias[0]!.tasks[0]!.status = "abandoned";
check(
	"구독자가 받은 payload 를 고쳐도 트래커 상태는 그대로다",
	todoTracker.phases[0]?.tasks[0]?.status === "pending",
	`tracker=${todoTracker.phases[0]?.tasks[0]?.status}`,
);
check(
	"정본 getter 는 같은 값을 준다",
	JSON.stringify(todoTracker.phases) === JSON.stringify([{ name: "p", tasks: [{ content: "c", status: "pending" }] }]),
	`got ${JSON.stringify(todoTracker.phases)}`,
);

// (5) 브랜치 재수화는 같은 문을 그대로 지난다(세션 재로드·히스토리 재작성·압축 후 재부착).
const branchPhases: TodoPhaseShape[] = [{ name: "브랜치", tasks: [{ content: "재수화 항목", status: "in_progress" }] }];
todoBranch.push({ type: "custom", customType: USER_TODO_EDIT_CUSTOM_TYPE, data: { phases: branchPhases } });
const beforeSync = todoEmitted.length;
todoTracker.syncFromBranch();
check(
	"브랜치 재수화도 todo_changed 로 나온다",
	todoEmitted.length - beforeSync === 1 && todoLastEvent()?.type === "todo_changed",
	`delta=${todoEmitted.length - beforeSync}`,
);
check(
	"재수화한 목록이 payload 에 담긴다",
	JSON.stringify(todoLastEvent()?.phases) === JSON.stringify(branchPhases),
	`phases=${JSON.stringify(todoLastEvent()?.phases ?? null)}`,
);
// 브랜치에 남은 목록이 빈 배열이면 그것도 그대로 반영된다: clear 가 "무변화"로 굳지 않는다.
todoBranch.push({ type: "custom", customType: USER_TODO_EDIT_CUSTOM_TYPE, data: { phases: [] } });
const beforeBranchClear = todoEmitted.length;
todoTracker.syncFromBranch();
check(
	"브랜치의 빈 목록도 clear 이벤트로 나온다",
	todoEmitted.length - beforeBranchClear === 1 &&
		todoLastEvent()?.type === "todo_changed" &&
		todoLastEvent()!.phases!.length === 0 &&
		todoTracker.phases.length === 0,
	`phases=${JSON.stringify(todoLastEvent()?.phases ?? null)} tracker=${JSON.stringify(todoTracker.phases)}`,
);


console.log("\n[15b] RPC Subagent snapshot — 원래 업무는 고정하고 현재 follow-up 단계만 갱신한다");
const { RpcSubagentRegistry } = await import(`${CORE}/modes/rpc/rpc-subagents.ts`);
const rpcBus = { on: () => () => {} };
const rpcFrames: unknown[] = [];
const rpcSubagents = new RpcSubagentRegistry(rpcBus as never, frame => rpcFrames.push(frame));
rpcSubagents.handleLifecycle({
	id: "stable-card",
	index: 0,
	agent: "maker",
	agentSource: "project",
	status: "started",
	sessionFile: "C:/tmp/stable-card.jsonl",
	parentToolCallId: "task-parent",
	description: "원래 업무 제목",
} as never);
const rpcProgressPayload = (
	task: string,
	assignment?: string,
	description = task === "follow-up hub DM" ? "현재 후속 제목" : "원래 업무 제목",
) => ({
	index: 0,
	agent: "maker",
	agentSource: "project",
	task,
	assignment,
	sessionFile: "C:/tmp/stable-card.jsonl",
	parentToolCallId: "task-parent",
	progress: {
		index: 0,
		id: "stable-card",
		agent: "maker",
		agentSource: "project",
		description,
		status: "running",
		task,
		assignment,
		lastIntent: task === "follow-up hub DM" ? "focused 검증 실행" : undefined,
		currentTool: task === "follow-up hub DM" ? "bash" : undefined,
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		requests: 0,
		tokens: 0,
		cost: 0,
		durationMs: 0,
	},
});
const originalAssignment = "TASK_TITLE: 원래 담당업무\nTODO_TASKS: [\"focused 검증\"]";
rpcSubagents.handleProgress(rpcProgressPayload("initial rendered task", originalAssignment) as never);
rpcSubagents.handleProgress(rpcProgressPayload("follow-up hub DM") as never);
const stableSnapshot = rpcSubagents.getSubagents()[0];
check(
	"후속 hub DM 뒤에도 snapshot task/assignment/description은 최초 업무다",
	stableSnapshot?.task === "initial rendered task" &&
		stableSnapshot.assignment === originalAssignment &&
		stableSnapshot.description === "원래 업무 제목",
	`task=${JSON.stringify(stableSnapshot?.task)} assignment=${JSON.stringify(stableSnapshot?.assignment)} description=${JSON.stringify(stableSnapshot?.description)}`,
);
check(
	"현재 단계는 progress description/lastIntent/currentTool과 follow-up task로 갱신된다",
	stableSnapshot?.progress?.task === "follow-up hub DM" &&
		stableSnapshot.progress.description === "현재 후속 제목" &&
		stableSnapshot.progress.lastIntent === "focused 검증 실행" &&
		stableSnapshot.progress.currentTool === "bash",
	`progress=${JSON.stringify(stableSnapshot?.progress)}`,
);
rpcSubagents.handleLifecycle({
	id: "stable-card",
	index: 0,
	agent: "maker",
	agentSource: "project",
	status: "completed",
	sessionFile: "C:/tmp/stable-card.jsonl",
	parentToolCallId: "task-parent",
} as never);
check("완료한 작업은 활성 snapshot에서 빠진다", rpcSubagents.getSubagents().length === 0);
rpcSubagents.handleLifecycle({
	id: "stable-card",
	index: 0,
	agent: "maker",
	agentSource: "project",
	status: "started",
	sessionFile: "C:/tmp/stable-card.jsonl",
	parentToolCallId: "hub-parent",
	description: "현재 follow-up 제목",
} as never);
rpcSubagents.handleProgress({
	...rpcProgressPayload("follow-up hub DM"),
	parentToolCallId: "hub-parent",
} as never);
const revivedSnapshot = rpcSubagents.getSubagents()[0];
check(
	"완료 뒤 hub가 같은 세션을 깨워도 원래 업무와 새 진행 상태를 함께 보존한다",
	revivedSnapshot?.task === "initial rendered task" &&
		revivedSnapshot.assignment === originalAssignment &&
		revivedSnapshot.description === "원래 업무 제목" &&
		revivedSnapshot.parentToolCallId === "hub-parent" &&
		revivedSnapshot.progress?.description === "현재 후속 제목" &&
		revivedSnapshot.progress.lastIntent === "focused 검증 실행",
	`task=${JSON.stringify(revivedSnapshot?.task)} assignment=${JSON.stringify(revivedSnapshot?.assignment)} description=${JSON.stringify(revivedSnapshot?.description)} progress=${JSON.stringify(revivedSnapshot?.progress)}`,
);
rpcSubagents.handleLifecycle({
	id: "stable-card", index: 0, agent: "maker", agentSource: "project", status: "completed",
	sessionFile: "C:/tmp/stable-card.jsonl", parentToolCallId: "hub-parent",
} as never);
rpcSubagents.handleLifecycle({
	id: "stable-card", index: 0, agent: "maker", agentSource: "project", status: "started",
	sessionFile: "C:/tmp/different-card.jsonl", parentToolCallId: "new-task-parent",
	description: "새 세션 업무 제목",
} as never);
check(
	"같은 이름의 다른 세션은 이전 업무를 상속하지 않는다",
	rpcSubagents.getSubagents()[0]?.task === undefined &&
		rpcSubagents.getSubagents()[0]?.assignment === undefined &&
		rpcSubagents.getSubagents()[0]?.description === "새 세션 업무 제목",
);
rpcSubagents.clear();
rpcSubagents.handleLifecycle({
	id: "stable-card", index: 0, agent: "maker", agentSource: "project", status: "started",
	sessionFile: "C:/tmp/stable-card.jsonl", parentToolCallId: "after-clear",
	description: "clear 뒤 새 업무 제목",
} as never);
check(
	"명시적으로 비운 registry는 예전 업무를 되살리지 않는다",
	rpcSubagents.getSubagents()[0]?.task === undefined &&
		rpcSubagents.getSubagents()[0]?.assignment === undefined &&
		rpcSubagents.getSubagents()[0]?.description === "clear 뒤 새 업무 제목",
);
rpcSubagents.handleProgress({
	...rpcProgressPayload("dispose initial task", "dispose assignment", "진행 중 다른 제목"),
	parentToolCallId: "after-clear",
} as never);
rpcSubagents.handleLifecycle({
	id: "stable-card", index: 0, agent: "maker", agentSource: "project", status: "completed",
	sessionFile: "C:/tmp/stable-card.jsonl", parentToolCallId: "after-clear",
} as never);
rpcSubagents.dispose();
rpcSubagents.handleLifecycle({
	id: "stable-card", index: 0, agent: "maker", agentSource: "project", status: "started",
	sessionFile: "C:/tmp/stable-card.jsonl", parentToolCallId: "after-dispose",
	description: "dispose 뒤 새 업무 제목",
} as never);
check(
	"dispose한 registry는 예전 업무를 되살리지 않는다",
	rpcSubagents.getSubagents()[0]?.task === undefined &&
		rpcSubagents.getSubagents()[0]?.assignment === undefined &&
		rpcSubagents.getSubagents()[0]?.description === "dispose 뒤 새 업무 제목",
);
rpcSubagents.dispose();

const boundedRpcSubagents = new RpcSubagentRegistry(rpcBus as never, frame => rpcFrames.push(frame));
const boundedRpcProgressPayload = (index: number) => ({
	index,
	agent: "maker",
	agentSource: "project",
	task: `bounded task ${index}`,
	assignment: `bounded assignment ${index}`,
	sessionFile: `C:/tmp/bounded-${index}.jsonl`,
	parentToolCallId: `bounded-parent-${index}`,
	progress: {
		index,
		id: `bounded-${index}`,
		agent: "maker",
		agentSource: "project",
		description: `bounded description ${index}`,
		status: "running",
		task: `bounded task ${index}`,
		assignment: `bounded assignment ${index}`,
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		requests: 0,
		tokens: 0,
		cost: 0,
		durationMs: 0,
	},
});
for (let index = 0; index <= 256; index++) {
	boundedRpcSubagents.handleLifecycle({
		id: `bounded-${index}`, index, agent: "maker", agentSource: "project", status: "started",
		sessionFile: `C:/tmp/bounded-${index}.jsonl`, parentToolCallId: `bounded-parent-${index}`,
	} as never);
	boundedRpcSubagents.handleProgress(boundedRpcProgressPayload(index) as never);
	boundedRpcSubagents.handleLifecycle({
		id: `bounded-${index}`, index, agent: "maker", agentSource: "project", status: "completed",
		sessionFile: `C:/tmp/bounded-${index}.jsonl`, parentToolCallId: `bounded-parent-${index}`,
	} as never);
}
boundedRpcSubagents.handleLifecycle({
	id: "bounded-0", index: 0, agent: "maker", agentSource: "project", status: "started",
	sessionFile: "C:/tmp/bounded-0.jsonl", parentToolCallId: "bounded-revive-0",
	description: "evicted identity replacement",
} as never);
boundedRpcSubagents.handleLifecycle({
	id: "bounded-256", index: 256, agent: "maker", agentSource: "project", status: "started",
	sessionFile: "C:/tmp/bounded-256.jsonl", parentToolCallId: "bounded-revive-256",
	description: "retained identity replacement",
} as never);
const evictedBoundedSnapshot = boundedRpcSubagents.getSubagents().find(snapshot => snapshot.id === "bounded-0");
const retainedBoundedSnapshot = boundedRpcSubagents.getSubagents().find(snapshot => snapshot.id === "bounded-256");
check(
	"retained identity도 transcript reference와 같은 256개 한도로 정리된다",
	evictedBoundedSnapshot?.task === undefined &&
		evictedBoundedSnapshot?.assignment === undefined &&
		evictedBoundedSnapshot?.description === "evicted identity replacement" &&
		retainedBoundedSnapshot?.task === "bounded task 256" &&
		retainedBoundedSnapshot?.assignment === "bounded assignment 256" &&
		retainedBoundedSnapshot?.description === "bounded description 256",
);
boundedRpcSubagents.dispose();

console.log("\n[16] 대화 기록의 계정 귀속 — assistant 항목이 그 턴을 처리한 계정을 남긴다");
// 사용자 요구의 뿌리: 세션 JSONL 의 assistant 항목은 무엇이 답했는지(api·provider·model)만
// 남기고 누구 계정으로 답했는지는 남기지 않았다. 그래서 한 provider 에 계정이 둘 이상이면
// 대화 화면에는 Usage 탭과 같은 얼굴·별칭을 붙일 근거가 아예 없었다.
// 문자열이 아니라 실제로 기록된 파일을 본다: mock provider 로 진짜 한 턴을 돌리고 그
// 세션 파일을 다시 읽는다. 18.3.0은 이 귀속을 upstream 이 직접 한다(pi-ai/src/stream.ts:1549-1594
// 가 resolver 로 고른 credentialId 를 partial/done/error 에 찍는다). 옛 core patch #119~#122
// (stampAssistantCredentialId) 는 RETIRE 됐고, 여기서는 그 upstream 경로가 실제 세션 파일에
// "이 세션이 쓴 계정"을 남기는지만 본다.
const {
	mkdirSync: csMkdir,
	mkdtempSync: csMkdtemp,
	readFileSync: csReadFile,
	writeFileSync: csWriteFile,
} = await import("node:fs");
const { dirname: csDirname, join: csJoin } = await import("node:path");

// `../pi-ai/src` 는 EDITS 가 이미 쓰는 것과 같은 상대 위치다.
const CS_AI = csJoin(csDirname(csDirname(CORE)), "pi-ai/src").replace(/\\/g, "/");
const { AuthStorage: CsAuthStorage } = await import(`${CS_AI}/auth-storage.ts`);
const { createMockModel: csCreateMockModel, registerMockApi: csRegisterMockApi } = await import(`${CS_AI}/providers/mock.ts`);
const { loadSessionFile: csLoadSessionFile } = await import(`${CORE}/session/session-loader.ts`);
const { createAgentSession: csCreateAgentSession } = await import(`${CORE}/sdk.ts`);
csRegisterMockApi();

const csRoot = csMkdtemp(csJoin(fixtureRoot, "omp-credential-stamp-"));
const csAgentDir = csJoin(csRoot, "agent");
const csCwd = csJoin(csRoot, "work");
csMkdir(csAgentDir, { recursive: true });
csMkdir(csCwd, { recursive: true });

// 격리된 자격증명 저장소. 실제 ~/.omp 의 계정은 읽지도 쓰지도 않는다.
const csAuth = await CsAuthStorage.create(csJoin(csAgentDir, "auth.db"));
for (const tag of ["A", "B"]) {
	await csAuth.credentials.upsert("anthropic", {
		type: "oauth",
		access: `stamp-access-${tag}`,
		refresh: `stamp-refresh-${tag}`,
		expires: Date.now() + 365 * 24 * 60 * 60 * 1000,
		email: `stamp-${tag.toLowerCase()}@example.test`,
		accountId: `stamp-acct-${tag}`,
	});
}
const csAccounts = csAuth.oauth.accounts("anthropic");

const csSessionOptions = (provider: string) => ({
	cwd: csCwd,
	agentDir: csAgentDir,
	authStorage: csAuth,
	systemPrompt: "credential stamp probe",
	tools: [],
	skills: [],
	rules: [],
	contextFiles: [],
	disableExtensionDiscovery: true,
	enableMCP: false, // These model, bash and registry fixtures do not own an operator MCP connection.
	cacheWarming: "off",
	model: csCreateMockModel({
		id: "stamp-mock",
		provider,
		responses: [{ content: ["ok"], stopReason: "stop" }],
		handler: { content: ["ok"], stopReason: "stop" },
	}),
});

type CsPersistedMessage = { role?: string; provider?: string; credentialId?: number };
function csAssistantMessages(file: string): CsPersistedMessage[] {
	return csReadFile(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line: string) => JSON.parse(line) as { type?: string; message?: CsPersistedMessage })
		.filter(entry => entry.type === "message" && entry.message?.role === "assistant")
		.map(entry => entry.message as CsPersistedMessage);
}

// (1) 계정이 확인된 턴. 일부러 provider 의 "첫" 계정이 아니라 두 번째를 이 세션에 붙여서,
//     스탬프가 추정("provider 의 유일/첫 계정")이 아니라 이 세션이 실제로 쓴 계정을
//     읽는지 구분한다.
const { session: csSession } = await csCreateAgentSession(csSessionOptions("anthropic"));
const csTarget = csAccounts[1]!;
csAuth.sessions.pin("anthropic", csSession.sessionId, csTarget.credentialId);
await csSession.prompt("안녕");
const csKnown = csAssistantMessages(csSession.sessionManager.getSessionFile()!);
check("계정이 확인되면 assistant 항목에 credentialId 가 남는다", csKnown.length === 1 && csKnown[0]!.credentialId !== undefined, `keys=${JSON.stringify(Object.keys(csKnown[0] ?? {}))}`);
check(
	"기록된 계정은 이 세션이 실제로 쓴 계정이다(첫 계정으로 추정하지 않는다)",
	csKnown[0]?.credentialId === csTarget.credentialId && csTarget.credentialId !== csAccounts[0]!.credentialId,
	`got=${csKnown[0]?.credentialId} want=${csTarget.credentialId} first=${csAccounts[0]!.credentialId}`,
);

// (2) 계정을 모르는 턴. OAuth 가 아니라 환경변수 API 키로 인증하면 그 세션에는 active
//     계정이 없다. 이때 0/-1/null 을 찍지 않고 필드를 아예 만들지 않아야, 읽는 쪽이
//     "필드 없음 = 미상"만 알면 되고 어느 sentinel 인지 알 필요가 없다.
const csPreviousOpenAiKey = process.env.OPENAI_API_KEY;
// 이 테스트는 값의 형식을 보지 않고 "env 키가 설정돼 있다"만 본다. 그래서 값은 실제 키처럼 보이지 않는
// 자리표시자(`<probe>`)로 둔다.
process.env.OPENAI_API_KEY = "<probe>";
const { session: csUnknownSession } = await csCreateAgentSession(csSessionOptions("openai"));
await csUnknownSession.prompt("안녕");
if (csPreviousOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
else process.env.OPENAI_API_KEY = csPreviousOpenAiKey;
const csUnknown = csAssistantMessages(csUnknownSession.sessionManager.getSessionFile()!);
check("계정을 모르면 sentinel 이 아니라 필드 자체가 없다", csUnknown.length === 1 && !("credentialId" in csUnknown[0]!), `keys=${JSON.stringify(Object.keys(csUnknown[0] ?? {}))}`);
check("계정을 몰라도 턴 자체는 그대로 기록된다", csUnknown[0]?.provider === "openai", `msg=${JSON.stringify(csUnknown[0] ?? null)}`);

// (3) 헬퍼 실패 내성 검사는 옛 stampAssistantCredentialId 전용이었다. upstream 스탬프는
//     resolver 가 고른 숫자 id 만 쓰므로(stream.ts:1558-1565) 따로 고정할 표면이 없다.

// (4) 뒤로 호환. 이 필드가 생기기 전에 기록된 항목은 그대로 읽혀야 한다. 정식 로더로
//     읽어 malformed 0 을 확인한다.
const csLegacyPath = csJoin(csRoot, "legacy-session.jsonl");
csWriteFile(
	csLegacyPath,
	[
		JSON.stringify({ type: "session", version: 3, id: "01a0b48e-998d-76c7-872d-efd26ee50314", timestamp: "2026-09-18T12:47:19.437Z", cwd: csCwd }),
		JSON.stringify({ type: "message", id: "aaaaaaaa", parentId: null, timestamp: "2026-09-18T12:48:46.773Z", message: { role: "user", content: "안녕", attribution: "user", timestamp: 1789735724538 } }),
		JSON.stringify({ type: "message", id: "bbbbbbbb", parentId: "aaaaaaaa", timestamp: "2026-09-18T12:48:49.088Z", message: { role: "assistant", content: [{ type: "text", text: "예전 형식" }], api: "anthropic-messages", provider: "anthropic", model: "fable-5", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 1789735726769, duration: 880, completedAt: 1789735729045 } }),
	].join("\n") + "\n",
	"utf8",
);
const csLegacy = await csLoadSessionFile(csLegacyPath);
const csLegacyAssistants = csAssistantMessages(csLegacyPath);
check("이 필드 이전에 기록된 세션도 그대로 파싱된다", csLegacy.entries.length === 3 && (csLegacy.malformedRecords ?? 0) === 0 && csLegacy.invalidHeader === false, `entries=${csLegacy.entries.length} malformed=${csLegacy.malformedRecords} invalidHeader=${csLegacy.invalidHeader}`);
check("옛 항목은 credentialId 없이 읽힌다", csLegacyAssistants.length === 1 && !("credentialId" in csLegacyAssistants[0]!), `keys=${JSON.stringify(Object.keys(csLegacyAssistants[0] ?? {}))}`);

// 세션 파일 writer와 외부 인증 저장소를 닫는다. 부모가 자식 종료 뒤
// 공유 agent.db까지 핸들이 풀린 이번 실행의 fixture 전체를 지운다.
await csSession.dispose();
await csUnknownSession.dispose();
csAuth.close?.();

console.log("\n[18] eval completion bridge — tier selection and explicit effort");
const {
	runEvalCompletion: csRunEvalCompletion,
	getCompletionHandle: csGetCompletionHandle,
	releaseCompletionHandles: csReleaseCompletionHandles,
} = await import(`${CORE}/eval/completion-bridge.ts`);

let csSmolFails = false;
const csCompletionModels = {
	smol: csCreateMockModel({
		id: "smol",
		provider: "tier",
		handler: () =>
			csSmolFails
				? { content: [], stopReason: "error", errorMessage: "smol primary failed" }
				: { content: ["smol ok"], stopReason: "stop" },
	}),
	default: csCreateMockModel({
		id: "default",
		provider: "tier",
		handler: { content: ["default ok"], stopReason: "stop" },
	}),
	slow: csCreateMockModel({
		id: "slow",
		provider: "tier",
		reasoning: true,
		handler: { content: ["slow ok"], stopReason: "stop" },
	}),
	smolFallback: csCreateMockModel({
		id: "smol-fallback",
		provider: "tier",
		reasoning: true,
		handler: { content: ["smol fallback ok"], stopReason: "stop" },
	}),
};
const csAvailableCompletionModels = Object.values(csCompletionModels);
// 명시 effort 검증용 지원 범위: slow는 low..high, smol-fallback은 low만 노출한다.
Object.assign(csCompletionModels.slow, { thinking: { efforts: ["low", "medium", "high"] } });
Object.assign(csCompletionModels.smolFallback, { thinking: { efforts: ["low"] } });
const csCompletionRoles: Record<string, string> = {
	smol: "tier/smol",
	default: "tier/default",
	slow: "tier/slow",
};
const csCompletionFallbackChains = {
	smol: ["tier/smol-fallback"],
};
const csCompletionSettings = settingsLike({
	get(key: string) {
		if (key === "disabledProviders") return [];
		if (key === "retry.fallbackChains") return csCompletionFallbackChains;
		if (key === "modelProviderOrder") return [];
		return undefined;
	},
	getGroup(group: string) {
		if (group === "retry") return { enabled: true, modelFallback: true, maxRetries: 3 };
		return {};
	},
	getModelRole(role: string) {
		return csCompletionRoles[role];
	},
	getModelRoles() {
		return csCompletionRoles;
	},
});
const csCompletionRegistry = {
	getAvailable: () => csAvailableCompletionModels,
	find: (provider: string, id: string) =>
		csAvailableCompletionModels.find(model => model.provider === provider && model.id === id),
	hasProvider: (provider: string) => csAvailableCompletionModels.some(model => model.provider === provider),
	getApiKey: async () => "completion-test-key",
	resolver: () => () => "completion-test-key",
};
const csCompletionSession = {
	modelRegistry: csCompletionRegistry,
	settings: csCompletionSettings,
	getActiveModelString: () => "tier/default",
	getModelString: () => "tier/default",
	getSessionId: () => "session-eval-completion",
	getAgentId: () => "completion-bridge-test",
};

async function csComplete(model: string, effort?: string) {
	const { id } = await csRunEvalCompletion(
		{ prompt: "completion bridge probe", model, ...(effort === undefined ? {} : { effort }) },
		{ session: csCompletionSession as never },
	);
	const entry = csGetCompletionHandle(id);
	if (!entry) throw new Error(`completion handle disappeared: ${id}`);
	await entry.promise;
	return entry;
}

for (const tier of ["smol", "default", "slow"] as const) {
	const entry = await csComplete(tier);
	check(
		`기존 ${tier} tier 선택은 그대로다`,
		entry.error === undefined &&
			entry.result?.details.tier === tier &&
			entry.result.details.model === `tier/${tier}`,
		`error=${JSON.stringify(entry.error)} details=${JSON.stringify(entry.result?.details)}`,
	);
}

let csArbitrarySelectorRejected = false;
try {
	await csRunEvalCompletion(
		{ prompt: "arbitrary selector probe", model: "tier/not-allowed" },
		{ session: csCompletionSession as never },
	);
} catch (error) {
	csArbitrarySelectorRejected =
		error instanceof Error && /completion\(\) (received invalid arguments|could not resolve model "tier\/not-allowed")/.test(error.message);
}
check("unknown selector cannot reach a model (fixed tiers or registered user tag only)", csArbitrarySelectorRejected);

csSmolFails = true;
csCompletionModels.smol.reset();
csCompletionModels.smolFallback.reset();
const csTierFallback = await csComplete("smol");
check(
	"기존 tier는 configured fallback chain을 계속 사용한다",
	csTierFallback.error === undefined &&
		csTierFallback.result?.details.model === "tier/smol-fallback" &&
		csCompletionModels.smol.calls.length === 1 &&
		csCompletionModels.smolFallback.calls.length === 1,
	`error=${JSON.stringify(csTierFallback.error)} details=${JSON.stringify(csTierFallback.result?.details)} primary=${csCompletionModels.smol.calls.length} fallback=${csCompletionModels.smolFallback.calls.length}`,
);

// 명시 effort는 primary·fallback 모두에 같은 요청값으로 전달되고 모델별 clamp를 거친다.
const csEffortLow = await csComplete("slow", "low");
check(
	"명시 effort는 tier 기본값을 덮어 요청값을 그대로 전달한다",
	csEffortLow.error === undefined && csCompletionModels.slow.calls.at(-1)?.options?.reasoning === "low",
	`reasoning=${JSON.stringify(csCompletionModels.slow.calls.at(-1)?.options?.reasoning)}`,
);

const csEffortMax = await csComplete("slow", "max");
check(
	"모델이 지원하지 않는 effort는 지원 범위로 clamp된다",
	csEffortMax.error === undefined && csCompletionModels.slow.calls.at(-1)?.options?.reasoning === "high",
	`reasoning=${JSON.stringify(csCompletionModels.slow.calls.at(-1)?.options?.reasoning)}`,
);

const csEffortOff = await csComplete("slow", "off");
check(
	"effort=off는 reasoning을 끄는 경로로 간다",
	csEffortOff.error === undefined &&
		csCompletionModels.slow.calls.at(-1)?.options?.reasoning === undefined &&
		csCompletionModels.slow.calls.at(-1)?.options?.disableReasoning === true,
	`options=${JSON.stringify(csCompletionModels.slow.calls.at(-1)?.options)}`,
);

const csEffortFallback = await csComplete("smol", "medium");
check(
	"명시 effort는 fallback candidate에도 같은 요청값으로 clamp된다",
	csEffortFallback.error === undefined &&
		csCompletionModels.smol.calls.at(-1)?.options?.reasoning === undefined &&
		csCompletionModels.smolFallback.calls.at(-1)?.options?.reasoning === "low",
	`primary=${JSON.stringify(csCompletionModels.smol.calls.at(-1)?.options?.reasoning)} fallback=${JSON.stringify(csCompletionModels.smolFallback.calls.at(-1)?.options?.reasoning)}`,
);

let csAutoEffortRejected = false;
try {
	await csRunEvalCompletion(
		{ prompt: "auto effort probe", model: "slow", effort: "auto" },
		{ session: csCompletionSession as never },
	);
} catch (error) {
	csAutoEffortRejected =
		error instanceof Error && error.message.includes("completion() received invalid arguments");
}
check("auto는 공개 effort enum에서 거부한다", csAutoEffortRejected);
csReleaseCompletionHandles("completion-bridge-test");

console.log("\n[19] Mnemopi 안내 — effective autoRetain 과 모델 안내 문장이 일치한다");
// 사용자 요구의 뿌리: `mnemopi.autoRetain: false` 로 자동 턴 저장을 껐는데도 주입되는 memory
// 안내는 "완료된 턴이 자동 저장된다"고 단정했다. 안내는 실제로 회수를 결정하는 값(state 의
// config, state 가 없으면 settings)을 따라야 하고, 같은 정적 블록을 recall 스테이징과 함께
// 예산에 넣는 두 번째 소비자의 slice 오프셋도 같은 문자열에서 나와야 한다.
// 동적 import 예외: 검사 대상은 이 파일이 이미 고정한 설치 사본(`${CORE}`)이고, 정적 import 는
// bun 전역 캐시의 다른 사본으로 해석된다(파일 첫머리의 같은 이유).
const { mnemopiBackend } = await import(`${CORE}/mnemopi/backend.ts`);
const { setMnemopiSessionState } = await import(`${CORE}/mnemopi/state.ts`);
const mnemopiSettings = (autoRetain: boolean, injectionTokenLimit = 5000) =>
	settingsLike({
		get: (key: string) =>
			key === "mnemopi.autoRetain"
				? autoRetain
				: key === "mnemopi.injectionTokenLimit"
					? injectionTokenLimit
					: undefined,
	}) as never;
/** 실제 state 는 `config` 를 항상 들고 있다. 세션 symbol 슬롯에 꽂아 두 소비자만 태운다. */
const mnemopiSession = (options: { stateAutoRetain?: boolean; settingsAutoRetain: boolean; context?: string }) => {
	// 18.3.1 backend는 안내 문구의 도구 참조를 session.getXdevToolEntries()에서 만든다(xdev 없으면 []).
	const session = { settings: mnemopiSettings(options.settingsAutoRetain), getXdevToolEntries: () => [] } as never;
	if (options.stateAutoRetain === undefined) return session;
	setMnemopiSessionState(session, {
		config: { autoRetain: options.stateAutoRetain },
		beforeAgentStartPrompt: async () => ({ context: options.context ?? "", commit: () => true }),
	} as never);
	return session;
};
// 18.11.0 은 buildDeveloperInstructions(agentDir, cwd, settings, session) 로 cwd 를 받는다(#15375). 18.10.x 는
// (agentDir, settings, session) 이다. 두 판 모두 이 하네스가 도므로 선언된 인자 수로 호출 모양을 고른다.
const buildMnemopiInstructions = (settings: never, session: never) =>
	mnemopiBackend.buildDeveloperInstructions.length >= 4
		? (mnemopiBackend.buildDeveloperInstructions as (...args: unknown[]) => Promise<string | undefined>)("", "", settings, session)
		: (mnemopiBackend.buildDeveloperInstructions as (...args: unknown[]) => Promise<string | undefined>)("", settings, session);
const mnemopiGuidance = async (options: { stateAutoRetain?: boolean; settingsAutoRetain: boolean }) =>
	(await buildMnemopiInstructions(
		mnemopiSettings(options.settingsAutoRetain),
		(options.stateAutoRetain === undefined ? undefined : mnemopiSession(options)) as never,
	)) ?? "";

const mnemopiGuidanceOn = await mnemopiGuidance({ settingsAutoRetain: true });
const mnemopiGuidanceOff = await mnemopiGuidance({ settingsAutoRetain: false });
check(
	"autoRetain true 안내는 자동 저장을 알린다",
	mnemopiGuidanceOn.includes("retained automatically"),
	`tail=${JSON.stringify(mnemopiGuidanceOn.slice(-120))}`,
);
check(
	"autoRetain false 안내는 자동 저장을 주장하지 않는다",
	!mnemopiGuidanceOff.includes("retained automatically"),
	`tail=${JSON.stringify(mnemopiGuidanceOff.slice(-120))}`,
);
check(
	"state 의 config 가 있으면 settings 보다 우선한다",
	!(await mnemopiGuidance({ stateAutoRetain: false, settingsAutoRetain: true })).includes("retained automatically") &&
		(await mnemopiGuidance({ stateAutoRetain: true, settingsAutoRetain: false })).includes("retained automatically"),
);

const MNEMOPI_RECALL = "RECALL-CONTEXT-SENTINEL";
for (const stateAutoRetain of [true, false]) {
	const preparation = await mnemopiBackend.beforeAgentStartPrompt(
		mnemopiSession({ stateAutoRetain, settingsAutoRetain: !stateAutoRetain, context: MNEMOPI_RECALL }),
		"지난 결정이 뭐였지",
	);
	check(
		`beforeAgentStartPrompt(state=${stateAutoRetain}) 가 정적 블록만 정확히 걷어낸다`,
		preparation?.context === MNEMOPI_RECALL,
		`context=${JSON.stringify(preparation?.context ?? null)}`,
	);
}

console.log("\n[20] 생성 중 사용자 스티어링 — 현재 toolCall보다 지시가 먼저 도착한다");
const agentCoreRoot = join(CORE, "../../pi-agent-core/src").replace(/\\/g, "/");
const piAiRoot = join(CORE, "../../pi-ai/src").replace(/\\/g, "/");
const piCatalogRoot = join(CORE, "../../pi-catalog/src").replace(/\\/g, "/");
const concurrentToolBatch = readFileSync(join(agentCoreRoot, "agent-loop.ts"), "utf8").includes(
	"const earlierCalls: EarlierToolCall[] = records.map",
);
const { Agent: SteeringAgent } = await import(`${agentCoreRoot}/agent.ts`);
const { createAssistantMessageEventStream: createSteeringStream } = await import(`${piAiRoot}/utils/event-stream.ts`);
const { getBundledModel: getSteeringModel } = await import(`${piCatalogRoot}/models.ts`);
const steeringModel = getSteeringModel("openai", "gpt-4o-mini")!;
const steeringUsage = () => ({
	input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});
async function runGenerationSteer(
	queued: "user" | "agent" | "none" | "agent-then-user" | "synthetic",
	speculative = false,
	trailing = false,
	capturePending = false,
) {
	const generationReady = Promise.withResolvers<void>();
	const continueGeneration = Promise.withResolvers<void>();
	const speculativeStarted = Promise.withResolvers<void>();
	const finishSpeculation = Promise.withResolvers<void>();
	const captureStarted = Promise.withResolvers<void>();
	const finishCapture = Promise.withResolvers<void>();
	// P55: 시나리오는 "toolCall 이 listener 에 보인 뒤 steer" 다. 보이기 전 steer 는 P55 가 요청을 다시 보낸다.
	const toolCallsVisible = Promise.withResolvers<void>();
	const executed: string[] = [];
	const speculativeCalls: string[] = [];
	const seenContexts: string[] = [];
	let providerCalls = 0;
	const tool = {
		name: "steering_probe",
		label: "steering_probe",
		description: "Fixture probe",
		parameters: { type: "object", properties: {} },
		async execute(id: string) {
			executed.push(id);
			return { content: [{ type: "text", text: `ordinary ${id}` }], details: {} };
		},
		...(speculative ? {
			speculation: {
				finalized: {
					assess: () => ({ eligible: true, effect: { kind: "pure" } }),
					execute: async ({ toolCall }: { toolCall: { id: string } }) => {
						speculativeCalls.push(toolCall.id);
						speculativeStarted.resolve();
						await finishSpeculation.promise;
						return { kind: "result" as const, result: { content: [{ type: "text" as const, text: `speculative ${toolCall.id}` }], details: {} }, isError: false };
					},
				},
			},
		} : {}),
	};
	const streamFn = (_model: unknown, context: { messages: unknown[] }) => {
		const response = createSteeringStream();
		const turn = ++providerCalls;
		seenContexts.push(JSON.stringify(context.messages));
		void (async () => {
			const calls = turn === 1
				? [
					{ type: "toolCall" as const, id: "steering-1", name: "steering_probe", arguments: {} },
					{ type: "toolCall" as const, id: "steering-2", name: "steering_probe", arguments: {} },
				]
				: [];
			const message = {
				role: "assistant" as const,
				content: calls.length ? calls : [{ type: "text" as const, text: "변경된 지시를 반영했습니다." }],
				api: steeringModel.api, provider: steeringModel.provider, model: steeringModel.id,
				usage: steeringUsage(), stopReason: calls.length ? "toolUse" as const : "stop" as const,
				timestamp: Date.now(),
			};
			response.push({ type: "start", partial: message });
			if (turn === 1) {
				for (const [contentIndex, call] of calls.entries()) {
					response.push({ type: "toolcall_start", contentIndex, partial: message });
					response.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: message });
				}
				generationReady.resolve();
				await continueGeneration.promise;
			}
			if (!trailing || turn !== 1) response.push({ type: "done", reason: message.stopReason, message });
			response.end(message);
		})();
		return response;
	};
	const agent = new SteeringAgent({
		initialState: { systemPrompt: [], model: steeringModel, tools: [tool], messages: [] },
		streamFn: streamFn as never,
		speculativeToolExecution: speculative ? {
			enabled: true, maxInFlight: 1,
			...(capturePending ? { host: {
				authorize: () => ({ allowed: true }),
				captureEvidence: async () => {
					captureStarted.resolve();
					await finishCapture.promise;
					return true;
				},
			} } : {}),
		} : undefined,
	});
	const unsubscribe = agent.subscribe(event => {
		if (event.type === "message_end" && event.message.role === "assistant" && providerCalls === 1) {
			finishSpeculation.resolve();
		}
		if (
			event.type === "message_update" &&
			event.assistantMessageEvent.type === "toolcall_end" &&
			event.assistantMessageEvent.toolCall.id === "steering-2"
		) {
			toolCallsVisible.resolve();
		}
	});
	const run = agent.prompt("먼저 할 일");
	await generationReady.promise;
	await toolCallsVisible.promise;
	if (speculative) await (capturePending ? captureStarted.promise : speculativeStarted.promise);
	const steer = (attribution: "agent" | "user", text: string) => agent.steer({
		role: "user", content: text, steering: true, attribution, timestamp: Date.now(),
	});
	if (queued === "user") steer("user", "사용자-새 지시");
	if (queued === "agent") steer("agent", "에이전트-알림");
	if (queued === "synthetic") agent.steer({ role: "user", content: "합성-알림", steering: true, attribution: "user", synthetic: true, timestamp: Date.now() });
	if (queued === "agent-then-user") {
		agent.setSteeringMode("one-at-a-time");
		steer("agent", "에이전트-알림");
		steer("user", "사용자-뒤쪽 지시");
	}
	finishCapture.resolve();
	continueGeneration.resolve();
	await run;
	unsubscribe();
	return { agent, executed, speculativeCalls, seenContexts };
}
const generatedUser = await runGenerationSteer("user");
const userToolResults = generatedUser.agent.state.messages.filter((m: { role: string }) => m.role === "toolResult") as Array<{ toolCallId: string; details?: { __synthetic?: boolean }; content: Array<{ text?: string }> }>;
check("생성 중 user steer는 두 toolCall 모두 실행하지 않는다", generatedUser.executed.length === 0, `executed=${generatedUser.executed}`);
check("각 toolCall에 건너뜀 결과를 붙인다", userToolResults.length === 2 && userToolResults.every(m => m.details?.__synthetic));
const generatedAgent = await runGenerationSteer("agent");
check("agent steer는 기존 도구 실행을 유지한다", generatedAgent.executed.length === 2, `executed=${generatedAgent.executed}`);
const generatedPlain = await runGenerationSteer("none");
check("steer가 없으면 기존 도구 실행을 유지한다", generatedPlain.executed.length === 2, `executed=${generatedPlain.executed}`);
const generatedBehindAgent = await runGenerationSteer("agent-then-user");
check("one-at-a-time 큐의 agent steer 뒤 user steer도 찾아 기존 도구를 차단한다", generatedBehindAgent.executed.length === 0 && generatedBehindAgent.seenContexts.some((context, i) => i > 1 && context.includes("사용자-뒤쪽 지시")));
if (!concurrentToolBatch) {
	// 19.4.0 ran direct speculative candidates during generation. New cores
	// replaced this API with tool-owned stream sessions and concurrent dispatch.
	const generatedSpeculative = await runGenerationSteer("user", true);
	const speculativeResults = generatedSpeculative.agent.state.messages.filter((m: { role: string }) => m.role === "toolResult") as Array<{ toolCallId: string; details?: { __synthetic?: boolean }; content: Array<{ text?: string }> }>;
	check("이미 시작한 speculative 도구는 실제 결과를 기다리고 재실행하지 않는다", generatedSpeculative.speculativeCalls.join(",") === "steering-1" && generatedSpeculative.executed.length === 0 && speculativeResults.find(m => m.toolCallId === "steering-1")?.content[0]?.text === "speculative steering-1");
	check("아직 시작하지 않은 speculative 도구만 건너뛴다", speculativeResults.find(m => m.toolCallId === "steering-2")?.details?.__synthetic === true);
	const generatedCapturePending = await runGenerationSteer("user", true, false, true);
	const captureResults = generatedCapturePending.agent.state.messages.filter((m: { role: string }) => m.role === "toolResult") as Array<{ toolCallId: string; details?: { __synthetic?: boolean } }>;
	check("증거 캡처 중 실제 실행 전 steer는 speculative 도구를 시작하지 않는다", generatedCapturePending.speculativeCalls.length === 0 && captureResults.length === 2 && captureResults.every(m => m.details?.__synthetic === true));
} else {
	const runBatch = async (steer: boolean, exclusive = false, aside = false, waitInExecute = false) => {
		const waiting = Promise.withResolvers<void>();
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const receipt = Promise.withResolvers<void>();
		let asidePending = false;
		const effects: string[] = [];
		let providerCalls = 0;
		const tool = {
			name: "batch_probe",
			label: "batch_probe",
			description: "Offline tool order fixture",
			parameters: { type: "object", properties: { exclusive: { type: "boolean" }, depends: { type: "boolean" } } },
			concurrency: (args: Record<string, unknown>) => args.exclusive ? "exclusive" : "shared",
			interruptible: (args: { depends?: boolean }) => aside && args.depends === true,
			handlesToolInterrupt: true,
			...(waitInExecute ? {} : { earlierCallMatcher(args: { depends?: boolean }) {
				if (!args.depends) return undefined;
				waiting.resolve();
				return (call: { id: string }) => call.id === "batch-a";
			} }),
			async execute(id: string, args: { depends?: boolean }, signal: AbortSignal, _update: unknown,
				context?: { toolCall?: { earlierSettled?: (matches: (call: { id: string }) => boolean) => Promise<void> | undefined } }) {
				if (waitInExecute && args.depends) {
					const dependency = context?.toolCall?.earlierSettled?.(call => call.id === "batch-a");
					waiting.resolve();
					if (!dependency) throw new Error("batch probe did not receive A's dependency");
					await dependency;
				}
				effects.push(id);
				if (id === "batch-a") {
					firstStarted.resolve();
					await releaseFirst.promise;
				} else {
					waiting.resolve();
					if (aside && signal.aborted) {
						asidePending = false;
						receipt.resolve();
						return { content: [{ type: "text", text: "drained IRC receipt" }], details: {} };
					}
				}
				if (exclusive) effects.push(`${id}:complete`);
				return { content: [{ type: "text", text: `completed ${id}` }], details: {} };
			},
		};
		const agent = new SteeringAgent({
			initialState: { systemPrompt: [], model: steeringModel, tools: [tool], messages: [] },
			getToolContext: (toolCall: unknown) => ({ toolCall }),
			streamFn: (() => {
				const response = createSteeringStream();
				const first = ++providerCalls === 1;
				const message = {
					role: "assistant" as const,
					content: first ? (exclusive ? ["batch-a", "batch-x", "batch-b"] : ["batch-a", "batch-b"]).map(id => ({
						type: "toolCall" as const, id, name: tool.name, arguments: id === "batch-x" ? { exclusive: true } : id === "batch-b" && (steer || aside) ? { depends: true } : {},
					})) : [{ type: "text" as const, text: "done" }],
					api: steeringModel.api, provider: steeringModel.provider, model: steeringModel.id,
					usage: steeringUsage(), stopReason: first ? "toolUse" as const : "stop" as const, timestamp: Date.now(),
				};
				response.push({ type: "start", partial: message });
				response.push({ type: "done", reason: message.stopReason, message });
				response.end(message);
				return response;
			}) as never,
		});
		if (aside) agent.hasIrcInterrupts = () => asidePending;
		const running = agent.prompt("run the batch");
		await Promise.race([
			Promise.all([firstStarted.promise, ...(exclusive ? [] : [waiting.promise])]),
			running.then(() => { throw new Error("batch ended before the expected tool boundary"); }),
		]);
		if (exclusive) await new Promise<void>(resolve => setImmediate(resolve));
		const beforeRelease = effects.slice();
		if (steer) agent.steer({ role: "user", content: "new instruction", steering: true, attribution: "user", timestamp: Date.now() });
		if (aside) {
			asidePending = true;
			const deadline = AbortSignal.timeout(2_000);
			try {
				await Promise.race([receipt.promise, new Promise<never>((_, reject) => {
					deadline.addEventListener("abort", () => reject(new Error("IRC receipt not drained while A runs")), { once: true });
				})]);
			} finally { releaseFirst.resolve(); }
		}
		releaseFirst.resolve();
		await running;
		const results = agent.state.messages.filter((m: { role: string }) => m.role === "toolResult");
		return { effects, beforeRelease, results };
	};
	const steered = await runBatch(true);
	check("배치 조향 중 이미 실행한 A의 실제 결과가 남는다", steered.results[0]?.content[0]?.text === "completed batch-a");
	check("A를 기다리는 B는 실제 작업 전에 건너뛴다", steered.effects.join(",") === "batch-a" && steered.results[1]?.details?.__synthetic === true, JSON.stringify(steered));
	const customSteered = await runBatch(true, false, false, true);
	check("도구 내부에서 A를 기다리는 B도 조향 뒤 실행하지 않는다",
		customSteered.beforeRelease.join(",") === "batch-a" && customSteered.effects.join(",") === "batch-a" &&
		customSteered.results[0]?.content[0]?.text === "completed batch-a" &&
		customSteered.results[1]?.toolCallId === "batch-b" && customSteered.results[1]?.details?.__synthetic === true,
		JSON.stringify(customSteered));
	const unsteered = await runBatch(false);
	check("조향 없이 독립 호출은 A가 끝나기 전 B도 실행한다", unsteered.beforeRelease.includes("batch-a") && unsteered.beforeRelease.includes("batch-b") && unsteered.results.every((result: { isError?: boolean }) => !result.isError), JSON.stringify(unsteered));
	const grouped = await runBatch(false, true);
	check("exclusive 호출은 앞 호출의 완료를 기다리고 뒤 호출을 막는다",
		grouped.beforeRelease.join(",") === "batch-a" &&
		grouped.effects.join(",") === "batch-a,batch-a:complete,batch-x,batch-x:complete,batch-b,batch-b:complete" &&
		grouped.results.length === 3 && grouped.results.every((result: { isError?: boolean }) => !result.isError), JSON.stringify(grouped));
	const groupedSteer = await runBatch(true, true);
	check("조향은 exclusive 장벽 뒤 호출도 실제 실행 없이 결과를 채운다",
		groupedSteer.effects.join(",") === "batch-a,batch-a:complete" && groupedSteer.results.length === 3 &&
		groupedSteer.results[0]?.content[0]?.text === "completed batch-a" &&
		groupedSteer.results.slice(1).every((result: { details?: { __synthetic?: boolean } }) => result.details?.__synthetic === true),
		JSON.stringify(groupedSteer));
	const woken = await runBatch(false, false, true);
	check("IRC wake를 받은 대기 도구는 합성 결과 대신 수신 확인을 처리한다",
		woken.beforeRelease.join(",") === "batch-a" && woken.results.some((result: { content: { text?: string }[]; details?: { __synthetic?: boolean } }) =>
			result.content[0]?.text === "drained IRC receipt" && result.details?.__synthetic !== true), JSON.stringify(woken));
}
const generatedTrailing = await runGenerationSteer("user", false, true);
check("terminal done 이벤트 없이 끝난 응답도 사용자 steer보다 도구를 앞세우지 않는다", generatedTrailing.executed.length === 0 && generatedTrailing.seenContexts.some((context, i) => i > 0 && context.includes("사용자-새 지시")));
const generatedSynthetic = await runGenerationSteer("synthetic");
check("synthetic user steer는 사용자 steering 으로 세지 않아 기존 도구 실행을 유지한다", generatedSynthetic.executed.length === 2, `executed=${generatedSynthetic.executed}`);
// 18.4.4(#11872): steer() 는 큐 mutator 마다 onQueueChange 를 정확히 한 번 알린다. 우리 사용자 steering 리스너 삽입이 그 횟수를 바꾸면 안 된다.
const queueProbe = new SteeringAgent({ initialState: { systemPrompt: [], model: steeringModel, tools: [], messages: [] }, streamFn: (() => { throw new Error("unused"); }) as never });
let queueEmits = 0;
queueProbe.onQueueChange(() => { queueEmits++; });
const probeSteer = (attribution: "agent" | "user", extra: Record<string, unknown> = {}) =>
	queueProbe.steer({ role: "user", content: "큐 확인", steering: true, attribution, timestamp: Date.now(), ...extra });
probeSteer("user");
check("사용자 steer 한 번은 큐 변경을 정확히 한 번 알린다", queueEmits === 1, `emits=${queueEmits}`);
probeSteer("agent");
probeSteer("user", { synthetic: true });
check("agent·synthetic steer 도 각각 정확히 한 번 알린다", queueEmits === 3, `emits=${queueEmits}`);

console.log("\n[21] steering reply extension — 답 없이 시작한 도구는 막지 않고 안내만 끼운다");
function replyGateHarness() {
	const listeners = new Map<string, Array<(event: unknown) => unknown>>();
	const sent: unknown[] = [];
	steeringReplyGate({
		on: (name: string, listener: (event: unknown) => unknown) => {
			listeners.set(name, [...(listeners.get(name) ?? []), listener]);
		},
		sendMessage: (message: unknown) => { sent.push(message); },
	} as never);
	const emit = (name: string, event: unknown) => listeners.get(name)?.map(listener => listener(event)).at(-1);
	return { emit, sent };
}
for (const content of [[], [{ type: "thinking", thinking: "진행" }], [{ type: "text", text: "   " }]]) {
	const gate = replyGateHarness();
	gate.emit("message_start", { message: { role: "user", content: "방향 바꿔", steering: true, attribution: "user" } });
	gate.emit("message_start", { message: { role: "assistant", content } });
	const first = gate.emit("tool_call", { toolName: "read", toolCallId: "first", input: {} }) as { block?: boolean } | undefined;
	gate.emit("tool_call", { toolName: "read", toolCallId: "second", input: {} });
	check("답 없이 시작한 도구도 막지 않고 안내를 한 번만 끼운다", first?.block !== true && gate.sent.length === 1);
}
const replied = replyGateHarness();
replied.emit("message_start", { message: { role: "user", content: "방향 바꿔", steering: true, attribution: "user" } });
replied.emit("message_start", { message: { role: "assistant", content: [] } });
replied.emit("message_update", { message: { role: "assistant", content: [{ type: "text", text: "새 지시를 반영하겠습니다." }] } });
check("스트리밍 텍스트로 먼저 답하면 도구가 통과한다", replied.emit("tool_call", { toolName: "read", toolCallId: "first", input: {} }) === undefined);
// 2026-09-25 실사례: 도구가 스트리밍 중 미리 실행돼 message_update 전에 tool_call이 판정되면, 같은 응답의 앞선 답을
// 못 보고 막았다. core patch가 tool_call 이벤트에 싣는 assistantMessage만으로 통과해야 한다.
const raced = replyGateHarness();
raced.emit("message_start", { message: { role: "user", content: "방향 바꿔", steering: true, attribution: "user" } });
raced.emit("message_start", { message: { role: "assistant", content: [] } });
check(
	"이벤트 순서와 무관하게 도구 호출 메시지의 앞선 답을 인정한다",
	raced.emit("tool_call", {
		toolName: "read", toolCallId: "first", input: {},
		assistantMessage: { role: "assistant", content: [{ type: "text", text: "확인할게요." }, { type: "toolCall" }] },
	}) === undefined,
);
const agentGate = replyGateHarness();
agentGate.emit("message_start", { message: { role: "user", content: "완료 통지", steering: true, attribution: "agent" } });
check("agent steer는 답변 게이트를 열지 않는다", agentGate.emit("tool_call", { toolName: "read", toolCallId: "first", input: {} }) === undefined);

console.log("\n[22] IRC wake 턴 — yield 없는 산문 답장은 완료된 SubAgent 를 failed 로 뒤집지 않는다");
// 2026-09-24 실사례(NovaVoice): yield 로 정상 완료한 maker 가 형제의 "고마워요"에 산문으로 답하는
// wake 턴을 돌자 카드가 failed 로 바뀌었다(transcript 는 stopReason stop, 오류 없음). outputSchema 가
// 있는 에이전트의 missing-yield 를 finalizeSubprocessOutput 이 exitCode 1 로 만들기 때문이다.
// 오류로 끝난 wake 턴은 여전히 failed 여야 한다.
const wakeFrames: Array<{ status?: string }> = [];
const wakeBus = { emit: (_channel: string, data: unknown) => wakeFrames.push(data as { status?: string }) } as never;
let wakeLast: unknown;
const wakeListeners = new Set<(event: unknown) => void>();
let novaObserver: ((records: unknown[]) => ((error?: unknown) => void | Promise<void>) | undefined) | undefined;
const novaReplies: Promise<void>[] = [];
const novaSession = {
	agent: new ActivityFixtureAgent(),
	sessionManager: { getSessionId: () => "relay-nova-fixture" },
	isStreaming: false,
	addDisposer: (dispose: () => void) => activityFixtureDisposers.push(dispose),
	setIrcWakeTurnObserver: (o: typeof novaObserver) => {
		novaObserver = o;
	},
	trackIrcReply: (p: Promise<void>) => novaReplies.push(p),
	subscribe: (cb: (event: unknown) => void) => {
		wakeListeners.add(cb);
		return () => wakeListeners.delete(cb);
	},
	getLastAssistantMessage: () => wakeLast,
	isAdvisorActive: () => false,
	servingModel: undefined,
	hasPendingAsyncWork: () => false,
	abort: async () => {},
	waitForIdle: async () => {},
	getToolByName: () => undefined,
	isParentIrcSteer: () => false,
} as never;
globalReg.register({ id: "Nova", displayName: "maker", kind: "sub", parentId: MAIN_AGENT_ID, session: novaSession });
attachIrcWakeTurnMonitor(novaSession, {
	id: "Nova",
	agent: { name: "maker", source: "project", description: "harness" },
	artifactsDir,
	eventBus: wakeBus,
	outputSchema: { properties: { summary: { type: "string" } } },
});
async function driveNovaWakeTurn(assistant: { content: unknown[]; stopReason: string; errorMessage?: string }): Promise<string | undefined> {
	await nextTurnBoundary();
	const before = wakeFrames.length;
	const finish = novaObserver?.([{ role: "custom", content: "고마워요", details: { message: "고마워요" } }]);
	for (const l of [...wakeListeners]) l({ type: "message_start", message: { role: "assistant" } });
	wakeLast = { role: "assistant", ...assistant };
	for (const l of [...wakeListeners]) l({ type: "message_end", message: wakeLast });
	await finish?.(undefined);
	await Promise.all(novaReplies.splice(0));
	return wakeFrames.slice(before).findLast(frame => frame.status && frame.status !== "started")?.status;
}
const proseStatus = await driveNovaWakeTurn({ content: [{ type: "text", text: "저도 고마워요!" }], stopReason: "stop" });
check("schema 가진 SubAgent 의 산문 wake 답장은 completed 로 끝난다", proseStatus === "completed", `status=${proseStatus}`);
const errorStatus = await driveNovaWakeTurn({ content: [{ type: "text", text: "" }], stopReason: "error", errorMessage: "provider stream failed" });
check("provider 오류로 끝난 wake 턴은 여전히 failed 다", errorStatus === "failed", `status=${errorStatus}`);
const abortedStatus = await driveNovaWakeTurn({ content: [{ type: "text", text: "" }], stopReason: "aborted" });
check("중단된 wake 턴은 여전히 aborted 다", abortedStatus === "aborted", `status=${abortedStatus}`);
for (const dispose of activityFixtureDisposers) dispose();
rmSync(artifactsDir, { recursive: true, force: true });

// 2026-09-25 실장애: CUELO 셸이 `next start`의 NODE_ENV=production·PORT=30141·NEXT_* 를 물려받아
// 셸에서 띄운 `next dev`가 CSS 파싱에 실패했다. 자식 셸 env 를 만드는 실제 함수로 확인한다.
console.log("\nCUELO Next 서버 env 를 자식 셸에 넘기지 않는다");
{
	const { filterChildShellEnv } = await import(`${CORE}/../../pi-utils/src/env.ts`);
	const envCwd = mkdtempSync(join(tmpdir(), "hanse-shell-env-"));
	const serverEnv = {
		KEEP_ME: "1",
		NODE_ENV: "production",
		PORT: "30141",
		NEXT_RUNTIME: "nodejs",
		NEXT_DEPLOYMENT_ID: "",
		NEXT_PRIVATE_START_TIME: "1790334741693",
		__NEXT_PRIVATE_ORIGIN: "http://localhost:30141",
	};
	const stripped = filterChildShellEnv({ ...serverEnv, CUELO_SHELL_ENV_BASELINE: "{}" }, envCwd);
	const leaked = ["NODE_ENV", "PORT", "NEXT_RUNTIME", "NEXT_DEPLOYMENT_ID", "NEXT_PRIVATE_START_TIME", "__NEXT_PRIVATE_ORIGIN", "CUELO_SHELL_ENV_BASELINE"].filter(key => key in stripped);
	check("Next 서버 안: 서버 변수를 지우고 무관한 변수는 둔다", leaked.length === 0 && stripped.KEEP_ME === "1", `leaked=${leaked.join(",")}`);
	const restored = filterChildShellEnv({ ...serverEnv, CUELO_SHELL_ENV_BASELINE: JSON.stringify({ NODE_ENV: "test", PORT: "4000" }) }, envCwd);
	check("런처 기준값이 있으면 NODE_ENV·PORT 를 그 값으로 되돌린다", restored.NODE_ENV === "test" && restored.PORT === "4000", `NODE_ENV=${restored.NODE_ENV} PORT=${restored.PORT}`);
	const plain = filterChildShellEnv({ KEEP_ME: "1", NODE_ENV: "development", PORT: "5173" }, envCwd);
	check("Next 서버 밖(TUI)에서는 NODE_ENV·PORT 를 그대로 둔다", plain.NODE_ENV === "development" && plain.PORT === "5173", `NODE_ENV=${plain.NODE_ENV} PORT=${plain.PORT}`);
	// native 셸은 sessionEnv 를 부모 env 위에 덧씌우기만 한다. 배포 뒤에도 셸에 값이 남았던 것이 그
	// 때문이라, 실제 executeBash 를 서버 env 를 가진 별도 프로세스에서 돌려 셸 안의 값을 본다.
	// 셸 설정은 프로세스 수명 동안 캐시되므로 이 테스트 프로세스에서 env 를 바꿔서는 볼 수 없다.
	const probeHome = mkdtempSync(join(tmpdir(), "hanse-shell-home-"));
	const probe = `const { executeBash } = await import(${JSON.stringify(`${CORE}/exec/bash-executor.ts`)});
const result = await executeBash('echo "NODE_ENV=\${NODE_ENV-unset} PORT=\${PORT-unset} NEXT_RUNTIME=\${NEXT_RUNTIME-unset} ORIGIN=\${__NEXT_PRIVATE_ORIGIN-unset} KEEP_ME=\${KEEP_ME-unset}"', { cwd: ${JSON.stringify(envCwd)} });
console.log(result.output.trim());
process.exit(0);`;
	const child = Bun.spawnSync([process.execPath, "-e", probe], {
		cwd: envCwd,
		env: { ...process.env, ...serverEnv, CUELO_SHELL_ENV_BASELINE: "{}", HOME: probeHome, USERPROFILE: probeHome },
	});
	const shellLine = child.stdout.toString().trim().split(/\r?\n/).pop() ?? "";
	check(
		"실제 bash 도구 셸에 서버 변수가 새지 않는다",
		shellLine === "NODE_ENV=unset PORT=unset NEXT_RUNTIME=unset ORIGIN=unset KEEP_ME=1",
		`shell=${shellLine} stderr=${child.stderr.toString().trim().slice(0, 300)}`,
	);
	// 2026-10-07 Linux: zsh/fish 사용자 셸의 `!` 핫키는 bash 도구가 PTY 로 띄우고, native PTY 는 넘긴 env map 을 OS environ
	// 위에 덧씌운다. map 에서 지운 서버 변수가 되살아났다. 이 PTY 분기는 bash 가 아닌 사용자 셸에서만 타므로, `zsh` 라는 이름의
	// bash 를 SHELL 로 준다. `[ -t 1 ]` 로 PTY 경로를 실제로 탔는지 함께 본다. 명시 env(PORT·EXPLICIT)는 남아야 한다.
	// Windows 는 사용자 셸 PTY 를 쓰지 않는다(resolveUserShellConfig 가 기본 셸로 돌아간다).
	const realBash = Bun.which("bash");
	if (process.platform === "win32" || !realBash) console.log("  (이 환경에서는 사용자 셸 PTY 경로가 없다: PTY 셸 검사는 세지 않는다)");
	else {
		const fakeShellDir = mkdtempSync(join(tmpdir(), "hanse-user-shell-"));
		symlinkSync(realBash, join(fakeShellDir, "zsh"));
		const ptyHome = mkdtempSync(join(tmpdir(), "hanse-shell-home-"));
		const ptyProbe = `const { executeBash } = await import(${JSON.stringify(`${CORE}/exec/bash-executor.ts`)});
const result = await executeBash('tty=no; [ -t 1 ] && tty=yes; echo "PTY=$tty NODE_ENV=\${NODE_ENV-unset} PORT=\${PORT-unset} NEXT_RUNTIME=\${NEXT_RUNTIME-unset} ORIGIN=\${__NEXT_PRIVATE_ORIGIN-unset} KEEP_ME=\${KEEP_ME-unset} EXPLICIT=\${EXPLICIT-unset}"', { cwd: ${JSON.stringify(envCwd)}, useUserShell: true, env: { EXPLICIT: "1", PORT: "5555" }, pty: { cols: 120, rows: 24, onChunk: () => {} }, timeout: 20_000 });
console.log(result.output.split(/\\r?\\n/).find(line => line.startsWith("PTY=")) ?? "<none> " + result.output.slice(0, 200));
process.exit(0);`;
		const { PI_NO_PTY: _noPty, ...inherited } = process.env;
		const ptyChild = Bun.spawnSync([process.execPath, "-e", ptyProbe], {
			cwd: envCwd,
			env: { ...inherited, ...serverEnv, CUELO_SHELL_ENV_BASELINE: "{}", HOME: ptyHome, USERPROFILE: ptyHome, SHELL: join(fakeShellDir, "zsh") },
			timeout: 60_000,
		});
		const ptyLine = ptyChild.stdout.toString().trim().split(/\r?\n/).pop()?.trim() ?? "";
		check(
			"사용자 셸 PTY(`!` 핫키) 에도 서버 변수가 새지 않고 명시 env 는 남는다",
			ptyLine === "PTY=yes NODE_ENV=unset PORT=5555 NEXT_RUNTIME=unset ORIGIN=unset KEEP_ME=1 EXPLICIT=1",
			`pty=${ptyLine} stderr=${ptyChild.stderr.toString().trim().slice(0, 300)}`,
		);
		rmSync(ptyHome, { recursive: true, force: true });
		rmSync(fakeShellDir, { recursive: true, force: true });
	}
	rmSync(probeHome, { recursive: true, force: true });
	rmSync(envCwd, { recursive: true, force: true });
}

// A shellPath named bash used to affect only rc snapshots, leaving builtins and pipelines on the host.
// The installer is in Tools/CUELO_Setup, which the public mirror omits; there this private-install check is skipped.
if (process.platform === "linux" && existsSync("/usr/bin/bwrap") && existsSync(join(import.meta.dir, "../../..", "Tools/CUELO_Setup/linux/install-sandbox.mjs"))) {
	console.log("\nCUELO sandbox wraps complete embedded-shell commands");
	const sandboxRoot = mkdtempSync(join(tmpdir(), "cuelo-core-sandbox-"));
	const home = join(sandboxRoot, "home");
	const work = join(sandboxRoot, "work");
	// CUELO serves every session from one process whose Settings cwd is the runtime folder, not the session workspace.
	const server = join(sandboxRoot, "server");
	const agent = join(home, ".omp/agent");
	mkdirSync(agent, { recursive: true });
	mkdirSync(work);
	mkdirSync(server);
	writeFileSync(join(agent, "config.yml"), "shellPath: /bin/bash\nsandbox:\n  enabled: true\n");
	writeFileSync(join(agent, "hive-api-key"), "sandbox-fixture");
	const repo = join(import.meta.dir, "../../..");
	try {
		const env = { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: agent };
		const installed = Bun.spawnSync([process.execPath, join(repo, "Tools/CUELO_Setup/linux/install-sandbox.mjs"), join(agent, "config.yml"), repo], { env });
		check("sandbox profile installs only into the isolated home", installed.exitCode === 0, installed.stderr.toString());
		const probe = `const { Settings } = await import(${JSON.stringify(`${CORE}/config/settings.ts`)});
await Settings.init({ cwd: ${JSON.stringify(server)}, agentDir: ${JSON.stringify(agent)} });
const { executeBash } = await import(${JSON.stringify(`${CORE}/exec/bash-executor.ts`)});
const result = await executeBash('test ! -s "$HOME/.omp/agent/hive-api-key" && echo HIDDEN; touch "$HOME/outside" 2>/dev/null && echo ESCAPED || echo BLOCKED; printf "%s" "$EXPLICIT" | cat; touch cwd-ok; exit 7', { cwd: ${JSON.stringify(work)}, env: { EXPLICIT: "PIPE_OK" }, minimize: false });
const fs = await import("node:fs");
const metadata = globalThis[Symbol.for("cuelo.sandbox.git")].get(${JSON.stringify(work)});
let quarantine = true;
for (const mode of [0o555, 0]) {
  const directory = ${JSON.stringify(work)} + "/new-" + mode + "/sub", pointer = directory + "/.git";
  fs.mkdirSync(directory, { recursive: true }); metadata.pointers.add(pointer);
  const trapped = await executeBash("mkdir " + JSON.stringify(pointer) + "; mkdir .git; chmod " + mode.toString(8) + " " + JSON.stringify(directory), { cwd: ${JSON.stringify(work)}, minimize: false });
  quarantine &&= trapped.output.includes(pointer + ".cuelo-quarantine-");
  fs.chmodSync(directory, 0o755);
}
console.log(JSON.stringify({ ...result, quarantine })); process.exit(0);`;
		const child = Bun.spawnSync([process.execPath, "-e", probe], { env, cwd: server, timeout: 30_000 });
		const result = JSON.parse(child.stdout.toString().trim().split(/\r?\n/).pop() ?? "{}") as { exitCode?: number; output?: string; quarantine?: boolean };
		check("sandbox hides credentials and blocks home writes, including shell builtins", child.exitCode === 0 && /HIDDEN/.test(result.output ?? "") && /BLOCKED/.test(result.output ?? "") && !/ESCAPED/.test(result.output ?? ""), child.stderr.toString());
		check("sandbox keeps pipelines, per-call env, command-cwd writes (not the server cwd) and exit status", result.exitCode === 7 && /PIPE_OK/.test(result.output ?? "") && existsSync(join(work, "cwd-ok")), JSON.stringify(result));
		check("sandbox quarantines new Git pointers even under readonly or unreadable parents", child.exitCode === 0 && result.quarantine === true, child.stderr.toString());
	} finally {
		rmSync(sandboxRoot, { recursive: true, force: true });
	}
}

// 2026-09-29: 이름 있는 bash service 는 bash-executor 가 아니라 daemon broker 가 띄운다. CUELO 가 띄운
// broker 는 Next 서버 env 를 물려받아 service 로 띄운 `next dev` 에 NODE_ENV=production 이 샜다(pipe·pty).
// 실제 broker 를 별도 프로세스로 띄워 service 셸 안의 값을 본다. broker 는 cwd(프로젝트)마다 하나이고
// 셸 설정은 프로세스 수명 동안 캐시되므로 경우마다 cwd·프로세스를 나눈다.
console.log("\nCUELO Next 서버 env 를 이름 있는 service 에도 넘기지 않는다");
{
	const serviceProbe = `const { Settings } = await import(${JSON.stringify(`${CORE}/config/settings.ts`)});
const { startService, stopService, serviceLogs } = await import(${JSON.stringify(`${CORE}/launch/services.ts`)});
const coreDaemon = await import(${JSON.stringify(existsSync(`${CORE}/daemon/client.ts`) ? `${CORE}/daemon/client.ts` : `${CORE}/launch/client.ts`)});
const closeDaemonClients = coreDaemon.closeDaemonClient ?? coreDaemon.closeDaemonClients;
const session = { cwd: process.cwd(), settings: Settings.isolated({ "launch.enabled": true }), getSessionId: () => "hanse-service-env" };
const lines = [];
for (const pty of JSON.parse(process.env.HANSE_PROBE_PTY ?? "[false]")) {
	const name = pty ? "hanse-env-pty" : "hanse-env-pipe";
	const started = await startService(session, {
		name,
		command: Object.entries(JSON.parse(process.env.HANSE_PROBE_SERVICE_ENV ?? "{}")).map(([key, value]) => "export " + key + "='" + value + "'; ").join("") + 'echo "PROBE NODE_ENV=\${NODE_ENV-unset} PORT=\${PORT-unset} NEXT_RUNTIME=\${NEXT_RUNTIME-unset} ORIGIN=\${__NEXT_PRIVATE_ORIGIN-unset} KEEP_ME=\${KEEP_ME-unset} EXPLICIT=\${EXPLICIT-unset}"',
		cwd: process.cwd(),
		pty,
		// 18.4.4 는 launch 가 env 를 받지 않는다. bash 도구 패치가 하는 것과 같이 명시 env 는 명령 앞 export 로 넣는다.
		ready: { log: "PROBE NODE_ENV", timeout: 20 },
	});
	// 18.11.0 은 startService 결과에서 log 를 뺐다(#15653). 18.10.x 는 결과에 싣는다.
	const log = started.log ?? await serviceLogs(session, name);
	lines.push((log.split(/\\r?\\n/).find(line => line.includes("PROBE NODE_ENV")) ?? "<none>").trim());
	await stopService(session, name).catch(() => {});
}
const result = { lines, daemonPid: coreDaemon.daemonClient ? (await coreDaemon.daemonClient()).welcome.daemon.pid : undefined };
console.log(JSON.stringify(result));
// HANSE_PROBE_HOLD: 결과를 그 파일에 쓰고 stdin 이 닫힐 때까지 broker client 연결을 쥐고 있다(오래 떠 있는 standalone omp 역할).
if (process.env.HANSE_PROBE_HOLD) {
	await Bun.write(process.env.HANSE_PROBE_HOLD, JSON.stringify(result));
	await Bun.stdin.text();
}
await closeDaemonClients();
process.exit(0);`;
	// 이 테스트를 CUELO 안에서 돌려도 운영자 프로세스의 서버 변수가 plain 경우에 끼지 않게 뺀다.
	const operatorEnv = Object.fromEntries(
		Object.entries(process.env).filter(
			([key]) =>
				!(
					key === "NEXT_RUNTIME" || key === "NEXT_DEPLOYMENT_ID" || key.startsWith("NEXT_PRIVATE_") || key.startsWith("__NEXT_PRIVATE_") ||
					key === "NODE_ENV" || key === "PORT" || key === "CUELO_SHELL_ENV_BASELINE" || key === "OMP_DAEMON_IDLE_GRACE_MS"
				),
		),
	);
	const serverEnv = {
		KEEP_ME: "1",
		NODE_ENV: "production",
		PORT: "30141",
		NEXT_RUNTIME: "nodejs",
		NEXT_DEPLOYMENT_ID: "",
		NEXT_PRIVATE_START_TIME: "1790334741693",
		__NEXT_PRIVATE_ORIGIN: "http://localhost:30141",
	};
	const serviceHome = mkdtempSync(join(tmpdir(), "hanse-service-home-"));
	type ServiceProbeResult = { lines: string[]; daemonPid?: number };
	const runService = (cwd: string, env: Record<string, string>, pty: boolean[], serviceEnv: Record<string, string>): ServiceProbeResult => {
		const child = Bun.spawnSync([process.execPath, "-e", serviceProbe], {
			cwd,
			env: {
				...operatorEnv,
				HOME: serviceHome,
				USERPROFILE: serviceHome,
				OMP_DAEMON_DIR: join(fixtureRoot, "daemons", basename(cwd)),
				HANSE_PROBE_PTY: JSON.stringify(pty),
				HANSE_PROBE_SERVICE_ENV: JSON.stringify(serviceEnv),
				...env,
			},
			timeout: 120_000,
		});
		const out = child.stdout.toString().trim().split(/\r?\n/).pop() ?? "";
		try {
			return JSON.parse(out) as ServiceProbeResult;
		} catch {
			return { lines: [`<parse-error> ${out} stderr=${child.stderr.toString()}`] };
		}
	};
	const cleanLine = "PROBE NODE_ENV=unset PORT=unset NEXT_RUNTIME=unset ORIGIN=unset KEEP_ME=1 EXPLICIT=1";
	const cueloCwd = mkdtempSync(join(tmpdir(), "hanse-service-cuelo-"));
	const { lines: cuelo } = runService(cueloCwd, { ...serverEnv, CUELO_SHELL_ENV_BASELINE: "{}" }, [false, true], { EXPLICIT: "1" });
	check(
		"CUELO 가 띄운 broker 의 service(pipe·pty)에 서버 변수가 새지 않고 명시 env 는 남는다",
		cuelo.length === 2 && cuelo.every(line => line === cleanLine),
		`lines=${JSON.stringify(cuelo)}`,
	);
	const baselineCwd = mkdtempSync(join(tmpdir(), "hanse-service-baseline-"));
	const { lines: [baselined] } = runService(
		baselineCwd,
		{ ...serverEnv, CUELO_SHELL_ENV_BASELINE: JSON.stringify({ NODE_ENV: "test", PORT: "4000" }) },
		[false],
		{ EXPLICIT: "1", PORT: "5555" },
	);
	check(
		"런처 기준 NODE_ENV 는 되돌리고, service 에 명시한 PORT 가 기준값보다 이긴다",
		baselined === "PROBE NODE_ENV=test PORT=5555 NEXT_RUNTIME=unset ORIGIN=unset KEEP_ME=1 EXPLICIT=1",
		`line=${baselined}`,
	);
	// The waiting standalone client keeps its daemon connection open while CUELO reuses it.
	// v19 confirms reuse from the daemon PID rather than inferring it from child env:
	// the client now carries its own resolved shell environment even on a shared daemon.
	const plainCwd = mkdtempSync(join(tmpdir(), "hanse-service-plain-"));
	const plainLine = "PROBE NODE_ENV=development PORT=5173 NEXT_RUNTIME=unset ORIGIN=unset KEEP_ME=1 EXPLICIT=1";
	const holdFile = join(serviceHome, "plain-result.json");
	const holder = Bun.spawn([process.execPath, "-e", serviceProbe], {
		cwd: plainCwd,
		env: {
			...operatorEnv,
			HOME: serviceHome,
			USERPROFILE: serviceHome,
			OMP_DAEMON_DIR: join(fixtureRoot, "daemons", basename(plainCwd)),
			HANSE_PROBE_PTY: "[false]",
			HANSE_PROBE_SERVICE_ENV: JSON.stringify({ EXPLICIT: "1" }),
			HANSE_PROBE_HOLD: holdFile,
			KEEP_ME: "1",
			NODE_ENV: "development",
			PORT: "5173",
		},
		stdin: "pipe",
		stdout: "ignore",
		stderr: "ignore",
	});
	let plain = `<no result> holder exit=${holder.exitCode}`;
	let plainDaemonPid: number | undefined;
	for (const deadline = Date.now() + 120_000; Date.now() < deadline && holder.exitCode === null; await Bun.sleep(200)) {
		try {
			const result = JSON.parse(readFileSync(holdFile, "utf8")) as ServiceProbeResult;
			plain = result.lines[0] ?? "<none>";
			plainDaemonPid = result.daemonPid;
			break;
		} catch {
			// holder 가 아직 결과를 쓰지 않았다.
		}
	}
	check("Next 서버 밖에서 뜬 broker 의 service 는 NODE_ENV·PORT 를 그대로 둔다", plain === plainLine, `line=${plain}`);
	const reuse = runService(plainCwd, { ...serverEnv, CUELO_SHELL_ENV_BASELINE: "{}" }, [false], { EXPLICIT: "1" });
	holder.stdin.end();
	await holder.exited;
	check("plain broker 를 CUELO client 가 재사용해도 서버 변수가 새지 않는다",
		existsSync(`${CORE}/daemon/client.ts`)
			? plainDaemonPid !== undefined && reuse.daemonPid === plainDaemonPid && reuse.lines[0] === cleanLine
			: reuse.lines[0] === plainLine,
		`plain pid=${plainDaemonPid} reuse pid=${reuse.daemonPid} line=${reuse.lines[0]}`);
}

// 18.4.3 task speculative launch: 사용자 steering 이 큐에 들어간 뒤에는 아직 시작 안 한 조기 launch 를
// 시작하지 않는다(기존 steering freeze 의 새 진입 경로). 실제 coordinator 와 TaskLaunchSession 으로 본다.
console.log("\nsteering freeze 뒤에는 task 조기 launch 를 시작하지 않는다");
if (!existsSync(`${CORE}/task/speculative-launch.ts`)) {
	console.log("  SKIP  이 core 에는 task speculative launch 가 없다(18.4.3 이전)");
} else {
	const { SpeculativeOperationCoordinator } = await import(`${CORE}/../../pi-agent-core/src/speculative-execution.ts`);
	const { TaskLaunchSession } = await import(`${CORE}/task/speculative-launch.ts`);
	const spawnsOf = (args: { context?: string; tasks?: { task?: string }[] }) =>
		args.tasks?.map(item => ({ agent: "maker", context: args.context, task: item.task }));
	const launchWith = async (freeze: boolean) => {
		let hostAsked = 0;
		let started = 0;
		const coordinator = new SpeculativeOperationCoordinator({
			enabled: true,
			host: {
				authorizeLaunch: () => {
					hostAsked++;
					return { allowed: true };
				},
			},
		});
		if (freeze) coordinator.freezeForSteering();
		const session = new TaskLaunchSession({
			...(concurrentToolBatch ? { authorizer: coordinator } : { sink: coordinator }),
			tool: { name: "task" },
			launcher: {
				spawns: spawnsOf,
				start: async () => {
					started++;
					return { discard: () => {} };
				},
			},
			onClose: () => {},
		});
		session.update({ type: "toolCall", id: "task-1", name: "task", arguments: {} }, '{"context":"c","tasks":[{"task":"a"},{"task":"b"}');
		const adopted = await session.adopt(spawnsOf({ context: "c", tasks: [{ task: "a" }, { task: "b" }] }) ?? []);
		await coordinator.close("test done");
		return { hostAsked, started, adopted: adopted.size };
	};
	const open = await launchWith(false);
	check("freeze 전에는 streamed item 마다 host 승인 뒤 launch 한다", open.hostAsked === 2 && open.started === 2 && open.adopted === 2, JSON.stringify(open));
	const frozen = await launchWith(true);
	check("steering freeze 뒤에는 host 에 묻지도 launch 하지도 않는다", frozen.hostAsked === 0 && frozen.started === 0 && frozen.adopted === 0, JSON.stringify(frozen));
}

// 2026-09-29 jevgrep 비교: jfind 비밀 파일 제외가 대소문자 구분이라 Windows 에서 같은 파일인
// `Credentials.json`·`ID_RSA` 가 검색·read·Jev 전송 후보에 들어갔다. 후보를 고르는 실제 gate 로 본다.
console.log("\njfind 는 대소문자와 무관하게 비밀 파일을 후보에서 뺀다");
{
	const { eligibleFile } = await import(`${CORE}/tools/jfind/tree.ts`);
	const blocked = ["Credentials.json", "CREDENTIALS.JSON", "Credentials", "ID_RSA", "Id_Ed25519", "Client_Secret.json", "secrets.json", "secrets.yaml", "config/Secrets.yml", ".ENV.local"];
	const kept = ["README.md", "src/secrets.ts", "docs/secrets.md", "src/secretsManager.ts", ".env.example", "config/app.yml"];
	const leaked = blocked.filter(rel => eligibleFile(rel, 10, true));
	const dropped = kept.filter(rel => !eligibleFile(rel, 10, true));
	check("대소문자만 다른 비밀 이름과 secrets.json/yaml/yml 은 후보가 아니다", leaked.length === 0, `leaked=${leaked.join(",")}`);
	check("비밀처럼 보이는 일반 소스·문서·.env 템플릿은 그대로 후보다", dropped.length === 0, `dropped=${dropped.join(",")}`);
}

// 사용자 메시지로 보류한 호출의 결과가 "the assistant ended its turn" 으로 시작해 턴이 끝난 것처럼
// 읽혔다. 사유가 있는 skipped 는 그 문장만, 사유 없는 skipped(턴이 실제로 끝남)는 upstream 문구다.
console.log("\n사유가 있는 skipped 결과는 턴 종료 문구를 붙이지 않는다");
{
	const { createSyntheticToolResultMessage } = await import(`${CORE}/../../pi-agent-core/src/agent-loop.ts`);
	const call = { type: "toolCall", id: "call-skip", name: "read", arguments: {} } as never;
	const steered = createSyntheticToolResultMessage(call, "skipped", "Not executed: a user message arrived before this call ran.").content[0]?.text;
	check("보류 사유가 있으면 그 문장만 남는다", steered === "Not executed: a user message arrived before this call ran.", `text=${steered}`);
	const ended = String(createSyntheticToolResultMessage(call, "skipped").content[0]?.text);
	check("사유 없는 skipped 는 턴 종료 문구를 유지한다", ended.includes("ended its turn"), `text=${ended}`);
}

// native seen-line guard 거부 안내가 영어라 Main 이 다음 문장을 영어로 이어 썼다(2026-09-25·27).
// 실제 세션에 남은 두 문장 틀을 그대로 넣는다. 파일 내용 줄은 건드리지 않고, 틀이 다르면 원문을 둔다.
console.log("\nedit 거부 안내(seen-line guard)는 한국어로 모델에 간다");
{
	const { localizeSeenLineRejection } = await import(`${CORE}/edit/index.ts`);
	const tail = "Verify the content matches what you intend to touch, then re-issue the edit with the same [path#tag] header — a straight retry now succeeds without a re-read. If the content does NOT match, fix your line numbers.";
	const actual = localizeSeenLineRejection(
		`This edit anchors to lines 132 of README.md that [README.md#2D6B] never displayed (it showed a partial range, a search hit, or a folded summary). Actual file content at those lines:\n  132:bun test\n${tail}`,
	);
	check(
		"Actual 형식은 파일·줄·태그를 보존한 한국어가 된다",
		actual === "이 edit는 README.md의 132번 줄을 기준으로 했지만, [README.md#2D6B] 스냅샷은 그 줄을 온전히 보여 준 적이 없다(부분 범위·검색 결과·접힌 요약만 보였다). 그 줄의 실제 내용:\n  132:bun test\n건드리려던 내용과 맞는지 확인한 뒤 같은 [path#tag] 헤더로 edit를 다시 보낸다. 다시 읽지 않고 그대로 재시도해도 이제 성공한다. 내용이 다르면 줄 번호를 고친다.",
		`text=${actual}`,
	);
	const preview = localizeSeenLineRejection(
		`This edit anchors to lines 504-530, 532-560 of app/Review Screen.kt that [app/Review Screen.kt#D6E8] never displayed (it showed a partial range, a search hit, or a folded summary). Preview of the actual file content at the first 40 unseen line(s):\n  504:            Column(Modifier.weight(1f)) {\n${tail}`,
	);
	check(
		"Preview 형식은 줄 수를 싣고 파일 내용 줄은 그대로 둔다",
		preview.startsWith("이 edit는 app/Review Screen.kt의 504-530, 532-560번 줄을") && preview.includes("보지 않은 줄 중 앞쪽 40줄의 실제 내용:\n  504:            Column(Modifier.weight(1f)) {\n") && !preview.includes("Verify the content"),
		`text=${preview}`,
	);
	const other = "Unknown internal URL: foo://bar";
	check("다른 edit 오류는 원문 그대로다", localizeSeenLineRejection(other) === other);
}

// `learn`/`retain` 원문 1건에서 파생된 fact 가 원문과 함께 `<memories>`·`recall` 에 실렸다(2026-09-26 CUELO
// 은행 `sed` 교훈 1건이 3줄). 원문이 결과에 있으면 파생 fact 는 빠지고, 원문이 없는 fact 는 남아야 한다.
// 파생 fact 는 LLM 추출 대신 추출기가 쓰는 것과 같은 행(facts.source_msg_id = 원문 id)으로 넣는다.
console.log("\n[23] Mnemopi 회수 — 원문이 실린 기억의 파생 fact 는 중복으로 싣지 않는다");
{
	const { Mnemopi } = await import(`${CORE}/../../pi-mnemopi/src/index.ts`);
	const memDir = mkdtempSync(join(tmpdir(), "hanse-mnemopi-"));
	const bank = "dedupe";
	const memory = new Mnemopi({ dbPath: join(memDir, "m.db"), bank, sessionId: bank, channelId: bank, embeddings: false, llm: false, reconcile: false });
	try {
		const origin = memory.remember(
			"omp bash 도구의 `sed`는 셸 내장 `sed 0.1.1`이다. `\\b`(단어 경계)를 지원하지 않는데 오류 없이 매치 0으로 끝난다.",
			{ source: "coding-agent-learn", importance: 0.8, scope: "bank" },
		);
		const addFact = (factId: string, object: string, sourceId: string) =>
			memory.beam.db.run(
				"INSERT INTO facts (fact_id, session_id, subject, predicate, object, timestamp, source_msg_id, confidence) VALUES (?, ?, 'fact', 'entity', ?, ?, ?, 0.8)",
				[factId, bank, object, new Date().toISOString(), sourceId],
			);
		addFact("derived-1", "omp bash 도구의 `sed`는 셸 내장 `sed 0.1.1`이다", origin);
		addFact("derived-2", "셸 내장 `sed 0.1.1`은 `\\b`(단어 경계)를 지원하지 않는다", origin);
		addFact("orphan", "sed 단어 경계 대신 perl 을 쓸 수 있다", "gone-origin");
		const results = (await memory.recallEnhanced("sed 단어 경계", 8, { includeFacts: true, channelId: bank })) as Array<{ id: string; source_memory_id?: unknown }>;
		const ids = results.map(result => result.id);
		check("원문 기억은 그대로 실린다", ids.includes(origin), `ids=${ids.join(",")}`);
		check("원문이 실린 기억의 파생 fact 는 빠진다", !ids.includes("derived-1") && !ids.includes("derived-2"), `ids=${ids.join(",")}`);
		const orphan = results.find(result => result.id === "orphan");
		check("원문이 결과에 없는 fact 는 남고 원문 id 를 싣는다", orphan?.source_memory_id === "gone-origin", `ids=${ids.join(",")}`);
	} finally {
		memory.close();
		rmSync(memDir, { recursive: true, force: true });
	}
}

// 2026-10-04 한국어 회상 측정(190문항 hit@8 19.4%): 조사 붙은 어절이 서로 맞지 않고, 원본이 살아 있는 sleep 병합
// 에피소드와 veracity "tool"(learn/retain) 감점이 원문 교훈을 밀어냈다. 임베딩 없이 어휘·FTS 경로만으로 확인한다.
console.log("\n[23b] Mnemopi 한국어 회수 — 조사 어간, 원본 살아 있는 sleep 에피소드 제외, learn/retain 가중");
{
	const { Mnemopi } = await import(`${CORE}/../../pi-mnemopi/src/index.ts`);
	const memDir = mkdtempSync(join(tmpdir(), "hanse-mnemopi-ko-"));
	const bank = "korean";
	const memory = new Mnemopi({ dbPath: join(memDir, "m.db"), bank, sessionId: bank, channelId: bank, embeddings: false, llm: false, reconcile: false });
	const recallIds = async (query: string) =>
		((await memory.recallEnhanced(query, 8, { includeFacts: false, channelId: bank })) as Array<{ id: string }>).map(result => result.id);
	try {
		const deploy = memory.remember("배포는 반드시 마이그레이션이 끝난 뒤에 서버를 재시작한다.", { source: "coding-agent-learn", importance: 0.8, scope: "bank", veracity: "tool", memoryType: "fact" });
		const english = memory.remember("Run the database migration before restarting the API server.", { source: "coding-agent-learn", importance: 0.8, scope: "bank", veracity: "tool", memoryType: "fact" });
		check("조사가 다른 어절(배포를/배포는)로도 원문을 찾는다", (await recallIds("배포를 언제 해야 하나요")).includes(deploy));
		check("영어 질의는 그대로 원문을 찾는다", (await recallIds("when to run the migration before restarting")).includes(english));
		// 원본마다 질의 세 단어 중 하나만 들어 있어 각 원본은 최소 관련도(3단어 0.34)에 못 미치고, 셋을 이은 병합
		// 에피소드만 질의 전체와 맞는다. 원본이 살아 있는 동안 그 에피소드는 사본이므로 실리면 안 된다.
		const alpha = memory.remember("알파서버 설정은 손으로 바꾼다.", { source: "coding-agent-learn", importance: 0.8, scope: "bank", veracity: "tool", memoryType: "fact" });
		memory.remember("베타큐 길이는 매일 확인한다.", { source: "coding-agent-learn", importance: 0.8, scope: "bank", veracity: "tool", memoryType: "fact" });
		memory.remember("감마로그 보관은 일주일이다.", { source: "coding-agent-learn", importance: 0.8, scope: "bank", veracity: "tool", memoryType: "fact" });
		const old = new Date(Date.now() - 48 * 3_600_000).toISOString();
		memory.beam.db.run("UPDATE working_memory SET timestamp = ?", [old]);
		memory.sleep(false);
		const episode = memory.beam.db.query("SELECT id FROM episodic_memory WHERE source = 'sleep_consolidation'").get() as { id: string } | null;
		check("sleep 이 병합 에피소드를 만든다(fixture 전제)", episode !== null);
		const withLive = await recallIds("알파서버 베타큐 감마로그");
		check("원본이 모두 살아 있으면 병합 에피소드는 실리지 않는다", !withLive.includes(episode?.id ?? ""), `ids=${withLive.join(",")}`);
		memory.forget(alpha);
		const orphaned = await recallIds("알파서버 베타큐 감마로그");
		check("원본이 하나라도 지워지면 에피소드가 유일한 사본으로 남는다", orphaned.includes(episode?.id ?? ""), `ids=${orphaned.join(",")}`);

		const lesson = memory.remember("라운지 대화가 끊기면 세션 재연결 로그부터 확인한다.", { source: "coding-agent-learn", importance: 0.7, scope: "bank", veracity: "tool", memoryType: "fact" });
		const transcript = memory.remember("[role: user] 라운지 대화가 끊기면 세션 재연결 로그부터 확인해 볼까", { source: "coding-agent-transcript", importance: 0.7, scope: "bank", veracity: "unknown", memoryType: "episode" });
		const ranked = await recallIds("라운지 대화 끊김 재연결 로그");
		check("의도적 learn 기록이 같은 내용의 자동 transcript 보다 앞선다", ranked.indexOf(lesson) >= 0 && (ranked.indexOf(transcript) < 0 || ranked.indexOf(lesson) < ranked.indexOf(transcript)), `ids=${ranked.join(",")}`);
	} finally {
		memory.close();
		rmSync(memDir, { recursive: true, force: true });
	}
}

// 2026-10-04 2차 측정: queryTime 없는 일반 회상에서 72시간 반감 recency 배율(0.7~1.0)이 기본 점수 차이보다 커서
// 관련도가 더 높은 옛 교훈이 최근 교훈 아래로 밀렸다(질문 hit@1 21.1%, 배율 제거 시 53.3%). 두 교훈은 질의 어휘가
// 5개 중 5개·4개로 가까워, 배율이 있으면 최근 쪽이 이기고 없으면 관련도 높은 쪽이 이긴다.
console.log("\n[23c] Mnemopi 회수 — 관련도 높은 옛 교훈이 최근 교훈보다 앞서고, 시간 질의는 최근을 끌어올린다");
{
	const { Mnemopi } = await import(`${CORE}/../../pi-mnemopi/src/index.ts`);
	const memDir = mkdtempSync(join(tmpdir(), "hanse-mnemopi-recency-"));
	const bank = "recency";
	const memory = new Mnemopi({ dbPath: join(memDir, "m.db"), bank, sessionId: bank, channelId: bank, embeddings: false, llm: false, reconcile: false });
	const recallIds = async (query: string, options: Record<string, unknown> = {}) =>
		((await memory.recallEnhanced(query, 8, { includeFacts: false, channelId: bank, ...options })) as Array<{ id: string }>).map(result => result.id);
	try {
		const old = memory.remember("시리얼 포트 재연결은 핸들을 닫은 뒤 다시 연다. 먼저 열면 접근 거부가 난다.", { source: "coding-agent-learn", importance: 0.8, scope: "bank", veracity: "tool", memoryType: "fact" });
		const recent = memory.remember("시리얼 포트 재연결 접근 로그는 매일 보관한다.", { source: "coding-agent-learn", importance: 0.8, scope: "bank", veracity: "tool", memoryType: "fact" });
		memory.beam.db.run("UPDATE working_memory SET timestamp = ? WHERE id = ?", [new Date(Date.now() - 30 * 86_400_000).toISOString(), old]);
		const ranked = await recallIds("시리얼 포트 재연결 접근 거부");
		check("관련도 높은 30일 전 교훈이 최근 교훈보다 앞선다", ranked[0] === old, `ids=${ranked.join(",")} recent=${recent}`);
		const timed = await recallIds("시리얼", { queryTime: new Date().toISOString(), temporalWeight: 0.5 });
		check("시간 질의(queryTime)는 여전히 최근 교훈을 끌어올린다", timed.indexOf(recent) >= 0 && (timed.indexOf(old) < 0 || timed.indexOf(recent) < timed.indexOf(old)), `ids=${timed.join(",")}`);
	} finally {
		memory.close();
		rmSync(memDir, { recursive: true, force: true });
	}
}

// 2026-10-04 2차 측정: working 기억의 dense 가중이 0.2 로 고정돼 어휘가 더 겹치는 기억이 의미가 같은 기억을
// 눌렀다. 질의와 같은 벡터를 가진 semantic(어휘 일부만 겹침)이 어휘만 다 겹치는 lexicalOnly 를 앞서야 한다.
console.log("\n[23d] Mnemopi 회수 — working 기억은 dense 유사도를 0.8 가중으로 반영한다");
{
	const { Mnemopi } = await import(`${CORE}/../../pi-mnemopi/src/core/memory.ts`);
	const { setEmbeddingProviderForTests, resetEmbeddingProviderForTests } = await import(`${CORE}/../../pi-mnemopi/src/core/embeddings.ts`);
	const query = "포트 재연결 순서";
	const lexicalOnly = "포트 재연결 순서 표는 위키에 둔다.";
	const semantic = "연결을 다시 열기 전에 포트를 먼저 닫는다.";
	setEmbeddingProviderForTests({
		embed: (texts: readonly string[]) => (async function* () {
			yield texts.map(text => (text === lexicalOnly ? [0.1, 1, 0] : [1, 0, 0]));
		})(),
	});
	const memDir = mkdtempSync(join(tmpdir(), "hanse-mnemopi-dense-"));
	const bank = "dense";
	const memory = new Mnemopi({ dbPath: join(memDir, "m.db"), bank, sessionId: bank, channelId: bank, llm: false, reconcile: false });
	try {
		const lexicalId = memory.remember(lexicalOnly, { source: "coding-agent-learn", importance: 0.8, scope: "bank", veracity: "tool", memoryType: "fact" });
		const semanticId = memory.remember(semantic, { source: "coding-agent-learn", importance: 0.8, scope: "bank", veracity: "tool", memoryType: "fact" });
		await memory.beam.flushExtractions();
		const ranked = ((await memory.recallEnhanced(query, 8, { includeFacts: false, channelId: bank })) as Array<{ id: string }>).map(result => result.id);
		check("질의와 같은 벡터의 기억이 어휘만 겹치는 기억보다 앞선다", ranked[0] === semanticId && ranked.includes(lexicalId), `ids=${ranked.join(",")} semantic=${semanticId}`);
	} finally {
		resetEmbeddingProviderForTests();
		memory.close();
		rmSync(memDir, { recursive: true, force: true });
	}
}

// 2026-10-04 실측: 같은 이름의 multilingual-e5-large 가 fastembed 3.0.0 뒤 다른 벡터를 냈는데 stamp 가 모델
// 이름뿐이라 재구축되지 않았다. e5 는 query:/passage: 접두를 전제로 한다. 실제 로컬 모델 경로(초기화 함수만 fixture)를 태운다.
console.log("\n[23e] Mnemopi 임베딩 — 로컬 e5 는 접두를 붙이고, stamp 에 fastembed 버전·접두 방식이 들어가며, 바뀌면 재구축한다");
{
	const { Mnemopi } = await import(`${CORE}/../../pi-mnemopi/src/core/memory.ts`);
	const { setLocalModelInitializerForTests, resetEmbeddingProviderForTests } = await import(`${CORE}/../../pi-mnemopi/src/core/embeddings.ts`);
	const { fastembedRuntimeInstallPlan } = await import(`${CORE}/../../pi-mnemopi/src/core/fastembed-runtime.ts`);
	const model = "intfloat/multilingual-e5-large";
	const seen: string[] = [];
	setLocalModelInitializerForTests(async () => ({
		embed: (texts: string[]) => (async function* () {
			seen.push(...texts);
			yield texts.map(() => [1, 0, 0]);
		})(),
	}));
	const memDir = mkdtempSync(join(tmpdir(), "hanse-mnemopi-e5-"));
	const bank = "e5";
	const open = (reconcile: boolean) => new Mnemopi({ dbPath: join(memDir, "m.db"), bank, sessionId: bank, channelId: bank, llm: false, reconcile, embeddings: { model } });
	const stamps = (memory: { conn: { query(sql: string): { all(): unknown[] } } }) =>
		(memory.conn.query("SELECT model FROM memory_embeddings ORDER BY memory_id").all() as Array<{ model: string }>).map(row => row.model);
	const expected = `${model}#${fastembedRuntimeInstallPlan().versionKey}#e5-prefix-v1`;
	let memory = open(false);
	try {
		memory.remember("포트를 닫은 뒤 다시 연다.", { source: "coding-agent-learn", importance: 0.8, scope: "bank", veracity: "tool", memoryType: "fact" });
		memory.remember("재연결 로그는 매일 보관한다.", { source: "coding-agent-learn", importance: 0.8, scope: "bank", veracity: "tool", memoryType: "fact" });
		await memory.beam.flushExtractions();
		await memory.recallEnhanced("포트 재연결", 8, { includeFacts: false, channelId: bank });
		check("문서는 passage:, 질의는 query: 로 임베딩한다", seen.includes("passage: 포트를 닫은 뒤 다시 연다.") && seen.includes("query: 포트 재연결"), JSON.stringify(seen));
		check("stamp 에 fastembed versionKey 와 접두 방식이 들어간다", JSON.stringify(stamps(memory)) === JSON.stringify([expected, expected]), JSON.stringify(stamps(memory)));
		for (const stale of [model, `${model}#${fastembedRuntimeInstallPlan().versionKey}`]) {
			memory.conn.run("UPDATE memory_embeddings SET model = ?", [stale]);
			memory.close();
			seen.length = 0;
			memory = open(true);
			await memory.beam.flushExtractions();
			check(`옛 stamp(${stale.includes("#") ? "접두 표식 없음" : "모델 이름만"}) 은 열 때 전부 다시 임베딩한다`, seen.filter(text => text.startsWith("passage: ")).length === 2 && JSON.stringify(stamps(memory)) === JSON.stringify([expected, expected]), `seen=${JSON.stringify(seen)} stamps=${JSON.stringify(stamps(memory))}`);
		}
	} finally {
		resetEmbeddingProviderForTests();
		memory.close();
		rmSync(memDir, { recursive: true, force: true });
	}
}

// SHMR 군집은 저장 벡터(passage: 접두)와 embedBatch 가 새로 만든 벡터를 한 코사인 공간에서 섞는다. 접두가 갈리면
// 같은 문장끼리도 공간이 달라진다. 실제 로컬 모델 경로(초기화 함수만 fixture)로 provider 가 받은 텍스트를 본다.
console.log("\n[23f] Mnemopi SHMR — 기억·belief 는 passage:, belief 회수 질의는 query: 로 임베딩한다");
{
	const { Mnemopi } = await import(`${CORE}/../../pi-mnemopi/src/core/memory.ts`);
	const { setLocalModelInitializerForTests, resetEmbeddingProviderForTests } = await import(`${CORE}/../../pi-mnemopi/src/core/embeddings.ts`);
	const shmr = await import(`${CORE}/../../pi-mnemopi/src/core/shmr.ts`);
	const { withMnemopiRuntimeOptions } = await import(`${CORE}/../../pi-mnemopi/src/core/runtime-options.ts`);
	const seen: string[] = [];
	setLocalModelInitializerForTests(async () => ({
		embed: (texts: string[]) => (async function* () {
			seen.push(...texts);
			yield texts.map(() => [1, 0, 0]);
		})(),
	}));
	const memDir = mkdtempSync(join(tmpdir(), "hanse-mnemopi-shmr-"));
	const bank = "shmr";
	const memory = new Mnemopi({ dbPath: join(memDir, "m.db"), bank, sessionId: bank, channelId: bank, llm: false, reconcile: false, embeddings: { model: "intfloat/multilingual-e5-large" } });
	try {
		// SHMR's belief/cluster entry points were removed in 19.4.2. Keep the
		// old behavioral assertions; on the new path, check its surviving vector export.
		if (concurrentToolBatch) {
			check("SHMR의 남은 cosineSimilarity 내보내기는 그대로 동작한다", shmr.cosineSimilarity([1, 0], [1, 0]) === 1 && shmr.cosineSimilarity([1, 0], [0, 1]) === 0);
		} else {
			shmr.applyBeliefs(memory.conn, [{ subject: "port", predicate: "order", object: "포트를 닫은 뒤 다시 연다", confidence: 0.9, action: "create" }], [], "c1");
			const inScope = <T>(fn: () => T): T => withMnemopiRuntimeOptions(memory.runtimeOptions, fn);
			const beliefs = await inScope(() => shmr.recallBeliefs({ conn: memory.conn }, "포트 재연결"));
			check("belief 회수는 질의를 query:, belief 를 passage: 로 임베딩한다", beliefs.length === 1 && seen.includes("query: 포트 재연결") && seen.includes("passage: 포트를 닫은 뒤 다시 연다"), JSON.stringify(seen));
			seen.length = 0;
			await inScope(() => shmr.clusterBySimilarity([{ content: "재연결 로그는 매일 보관한다" }, { content: "포트는 닫고 연다" }], 0.5));
			check("군집용 기억 텍스트는 저장 벡터와 같은 passage: 로 임베딩한다", JSON.stringify(seen) === JSON.stringify(["passage: 재연결 로그는 매일 보관한다", "passage: 포트는 닫고 연다"]), JSON.stringify(seen));
		}
	} finally {
		resetEmbeddingProviderForTests();
		memory.close();
		rmSync(memDir, { recursive: true, force: true });
	}
}

// 2026-10-05 후속 측정: 한국어 질의에 영어로 저장한 교훈은 어휘 겹침이 없어 밀렸고, e5 코사인은 0.6~0.9 에 몰려
// dense 하한 0.65 가 무관 기억을 거르지 못했다. 어휘 겹침 없는 한국어 기억(dense 0.75)과 영어 기억(dense 0.6)으로 걸러내기를 본다.
console.log("\n[23g] Mnemopi 회수 — 문자권이 다른 기억은 어휘 하한을 받고, 로컬 e5 는 dense 하한 0.82 를 쓴다");
{
	const { Mnemopi } = await import(`${CORE}/../../pi-mnemopi/src/core/memory.ts`);
	const { setLocalModelInitializerForTests, setEmbeddingProviderForTests, resetEmbeddingProviderForTests } = await import(`${CORE}/../../pi-mnemopi/src/core/embeddings.ts`);
	const query = "포트 재연결 순서 확인 방법";
	const korean = "배포 일정은 금요일에 정한다.";
	const english = "Close the port before reopening the connection.";
	const cosine = (text: string) => (text.endsWith(query) ? 1 : text.endsWith(english) ? 0.6 : 0.75);
	const vector = (text: string) => [cosine(text), Math.sqrt(1 - cosine(text) ** 2), 0];
	const recallIds = async (bank: string, model?: string) => {
		const memDir = mkdtempSync(join(tmpdir(), `hanse-mnemopi-${bank}-`));
		const memory = new Mnemopi({ dbPath: join(memDir, "m.db"), bank, sessionId: bank, channelId: bank, llm: false, reconcile: false, ...(model ? { embeddings: { model } } : {}) });
		try {
			const ids = {
				korean: memory.remember(korean, { source: "coding-agent-learn", importance: 0.8, scope: "bank", veracity: "tool", memoryType: "fact" }),
				english: memory.remember(english, { source: "coding-agent-learn", importance: 0.8, scope: "bank", veracity: "tool", memoryType: "fact" }),
			};
			await memory.beam.flushExtractions();
			const ranked = ((await memory.recallEnhanced(query, 8, { includeFacts: false, channelId: bank })) as Array<{ id: string }>).map(result => result.id);
			return { ids, ranked };
		} finally {
			memory.close();
			rmSync(memDir, { recursive: true, force: true });
		}
	};
	try {
		setLocalModelInitializerForTests(async () => ({
			embed: (texts: string[]) => (async function* () {
				yield texts.map(vector);
			})(),
		}));
		const e5 = await recallIds("xscript-e5", "intfloat/multilingual-e5-large");
		check("로컬 e5: 어휘 겹침 없는 dense 0.75 한국어 기억은 빠진다", !e5.ranked.includes(e5.ids.korean), `ranked=${e5.ranked.join(",")} korean=${e5.ids.korean}`);
		check("로컬 e5: dense 0.6 영어 기억은 문자권 하한으로 구제하지 않는다", !e5.ranked.includes(e5.ids.english), `ranked=${e5.ranked.join(",")} english=${e5.ids.english}`);
		resetEmbeddingProviderForTests();
		setEmbeddingProviderForTests({
			embed: (texts: readonly string[]) => (async function* () {
				yield texts.map(vector);
			})(),
		});
		const injected = await recallIds("xscript-provider");
		check("e5 가 아닌 임베딩은 dense 하한 0.65 를 지켜 dense 0.75 한국어 기억이 남는다", injected.ranked.includes(injected.ids.korean), `ranked=${injected.ranked.join(",")} korean=${injected.ids.korean}`);
	} finally {
		resetEmbeddingProviderForTests();
	}
}

// 2026-09-27 자가학습 점검: Maker(taskDepth>0) 세션은 자기 작업 brief 로 회상하지 않고 부모의 첫 턴
// 회상만 물려받았다. 실제 backend.start(taskDepth 1) → beforeAgentStartPrompt → buildDeveloperInstructions
// 경로를 태운다. 부모 state 는 실제 MnemopiSessionState 이고 bank 저장소만 stub 이며, child 는 그 저장소를 그대로 공유한다.
console.log("\n[24] Maker 첫 턴 회상 — child 는 자기 작업 brief 로 회상하고 기억 id 를 싣는다");
{
	const recallQueries: string[] = [];
	const lessonRow = { id: "lesson-ps-dollar", content: "PowerShell -Command 안의 $변수는 바깥 셸에 먹힌다", source: "coding-agent-learn", timestamp: "2026-09-25T00:00:00Z", score: 1 };
	// 18.9.1 첫 턴 회상은 회상 범위(bank·db 경로)로 transcript 의 저장본을 먼저 찾는다. 공유 bank 하나면 core 모듈 없이 dbPath 로 정해진다.
	// 18.9.1 은 회상한 기억을 범위 안 저장소에서 다시 찾아(memory.get) 변경 보고 대상으로 삼는다. 그 조회는 이 검사 밖이라 null 이다.
	const parentState = mnemopiParentState(
		await import(`${CORE}/mnemopi/state.ts`),
		{ autoRecall: true, autoRetain: false, recallLimit: 8, recallContextTurns: 2, recallMaxQueryChars: 2000, bank: "bank", globalBank: "bank", dbPath: csJoin(fixtureRoot, "child-recall.db") },
		{ embedQuery: async () => null, recallEnhanced: async (query: string) => { recallQueries.push(query); return [lessonRow]; }, get: () => null },
		{ lastRecallSnippet: "PARENT-FIRST-TURN-SNIPPET" },
	);
	const recorded: Array<{ customType: string; data: unknown }> = [];
	const childSession = {
		sessionId: "child-session",
		settings: mnemopiSettings(false),
		getXdevToolEntries: () => [],
		sessionManager: { getEntries: () => [], getBranch: () => [], appendCustomEntry: (customType: string, data: unknown) => { recorded.push({ customType, data }); return "entry"; } },
	} as never;
	await mnemopiBackend.start({ session: childSession, settings: mnemopiSettings(false), agentDir: "", taskDepth: 1, parentMnemopiSessionState: parentState } as never);
	const brief = "Tools/CUELO_Setup 에서 PowerShell 스크립트를 bash 로 실행한다";
	const staged = await mnemopiBackend.beforeAgentStartPrompt(childSession, brief);
	check("child 첫 턴은 작업 brief 로 회상한다", recallQueries.length === 1 && recallQueries[0]!.includes(brief), `queries=${JSON.stringify(recallQueries)}`);
	check("회상 줄에 기억 id 가 실린다", staged?.context?.includes("(id: lesson-ps-dollar)") === true, `context=${JSON.stringify(staged?.context ?? null)}`);
	check("commit 이 적용된다", staged?.commit() === true);
	// 18.9.1 은 같은 commit 에 upstream 회상 저장본(memory_recall)도 남긴다. CUELO 의 mnemopi-recall 기록만 정확히 본다.
	const cueloRecorded = recorded.filter(entry => entry.customType === "mnemopi-recall");
	check(
		"전달한 기억 id 가 세션 파일 custom entry 로 남는다(Main 단독 세션도 같은 경로)",
		JSON.stringify(cueloRecorded) === JSON.stringify([{ customType: "mnemopi-recall", data: { ids: ["lesson-ps-dollar"] } }]),
		`recorded=${JSON.stringify(recorded)}`,
	);
	const childGuidance = (await buildMnemopiInstructions(mnemopiSettings(false), childSession)) ?? "";
	check(
		"child 안내에는 자기 회상이 실리고 부모 첫 턴 회상은 빠진다",
		childGuidance.includes("lesson-ps-dollar") && !childGuidance.includes("PARENT-FIRST-TURN-SNIPPET"),
		`tail=${JSON.stringify(childGuidance.slice(-200))}`,
	);
	const again = await mnemopiBackend.beforeAgentStartPrompt(childSession, "두 번째 턴");
	check("child 회상은 첫 턴 한 번뿐이다", again === undefined && recallQueries.length === 1, `queries=${recallQueries.length}`);
}

// 2026-12-04 보수 점검 session-cache-rewrite: IRC 로 다시 깨운 Maker 는 기본 프롬프트로 다시 만들어지고 깨운 턴은
// beforeAgentStartPrompt 를 거치지 않아, 첫 턴에 붙었던 회상 블록이 빠지고 대화 전체가 캐시를 다시 썼다.
// 실제 backend.start(taskDepth 1) 로 만든 child 가 transcript 의 memory_recall 을 전달한 그대로 돌려주는지 본다.
console.log("\n[24b] 다시 깨운 Maker — transcript 의 첫 턴 회상 블록을 그대로 되돌린다");
{
	const stateMod = await import(`${CORE}/mnemopi/state.ts`);
	const recallQueries: string[] = [];
	const parentState = mnemopiParentState(
		stateMod,
		{ autoRecall: true, autoRetain: false, recallLimit: 8, recallContextTurns: 2, recallMaxQueryChars: 2000, bank: "bank", globalBank: "bank", dbPath: csJoin(fixtureRoot, "revive-recall.db") },
		{ embedQuery: async () => null, recallEnhanced: async (query: string) => { recallQueries.push(query); return []; }, get: () => null },
	) as never as { config: never };
	const delivered = "<memories>\n- 첫 턴에 전달한 기억 (id: lesson-revive)\n</memories>";
	const recallEntry = { type: "custom", customType: "memory_recall", data: { version: 1, scope: stateMod.getMnemopiRecallScope(parentState.config), text: delivered, memories: [] } };
	const turn = { type: "message", message: { role: "assistant", content: [] } };
	const revived = (branch: unknown[]) => ({
		sessionId: "revived-child",
		settings: mnemopiSettings(false),
		getXdevToolEntries: () => [],
		sessionManager: { getEntries: () => branch, getBranch: () => branch, appendCustomEntry: () => "entry" },
	}) as never;
	const child = revived([recallEntry, turn]);
	await mnemopiBackend.start({ session: child, settings: mnemopiSettings(false), agentDir: "", taskDepth: 1, parentMnemopiSessionState: parentState } as never);
	check("되살린 child 는 전달했던 회상 블록을 바이트 그대로 돌려준다", mnemopiBackend.restoreDeliveredRecall(child) === delivered);
	const staged = await mnemopiBackend.beforeAgentStartPrompt(child, "다음 사용자 프롬프트");
	check("되돌린 뒤 사용자 프롬프트가 와도 같은 블록을 다시 붙이거나 새로 회상하지 않는다", staged === undefined && recallQueries.length === 0, `staged=${JSON.stringify(staged ?? null)} queries=${recallQueries.length}`);
	check("두 번째 되살리기 요청은 아무것도 붙이지 않는다", mnemopiBackend.restoreDeliveredRecall(child) === undefined);
	const fresh = revived([turn]);
	await mnemopiBackend.start({ session: fresh, settings: mnemopiSettings(false), agentDir: "", taskDepth: 1, parentMnemopiSessionState: parentState } as never);
	check("transcript 에 회상이 없으면 되돌릴 블록도 없다", mnemopiBackend.restoreDeliveredRecall(fresh) === undefined);
}

console.log("\n[25] learn — 저장한 기억 id 를 결과에 싣는다");
{
	const { LearnTool } = await import(`${CORE}/tools/learn.ts`);
	const learnSession = {
		settings: settingsLike({ get: (key: string) => (key === "memory.backend" ? "mnemopi" : key === "autolearn.enabled" ? true : undefined) }),
		getMnemopiSessionState: () => ({
			sessionId: "learn-session",
			session: { sessionManager: { getCwd: () => "F:/CUELO" } },
			rememberScoped: () => "mem-42",
		}),
	} as never;
	const learned = await new LearnTool(learnSession).execute("learn-1", { kind: "procedure", memory: "manifest 는 Tools 파일도 포함한다" });
	const learnedText = String(learned.content[0]?.text);
	check("learn 결과가 저장된 기억 id 를 알린다", learnedText === "Lesson stored (id: mem-42).", `text=${learnedText}`);
}

// From 19.4.8 a bank is a store-worker handle: learn waits for opened() and upserts topics through its own connection
// on dbPath, and lists similar memories through recallEnhanced. An in-process Mnemopi stands in for that handle here.
const learnBank = (memory: { recall: (...args: never[]) => unknown; recallEnhanced: (...args: never[]) => unknown }, dbPath: string) =>
	existsSync(`${CORE}/mnemopi/bank.ts`)
		? { dbPath, opened: async () => {}, recall: memory.recall.bind(memory), recallEnhanced: memory.recallEnhanced.bind(memory) }
		: memory;

console.log("\n[25a] learn topic — 같은 bank/topic 갱신과 revision, 일반 learn 유지");
{
	const { LearnTool } = await import(`${CORE}/tools/learn.ts`);
	const { Mnemopi } = await import(`${CORE}/../../pi-mnemopi/src/core/memory.ts`);
	const dbPath = csJoin(fixtureRoot, "learn-topic.db");
	const memory = new Mnemopi({ dbPath, bank: "test-bank", sessionId: "test-bank", embeddings: false, llm: false, reconcile: false });
	const target = { bank: "test-bank", memory: learnBank(memory, dbPath) };
	const state = {
		sessionId: "topic-session",
		session: { sessionManager: { getCwd: () => "F:/CUELO" } },
		getScopedRetainTarget: () => target,
		rememberScoped: (content: string, options: Parameters<typeof memory.remember>[1]) => memory.remember(content, options),
	};
	const session = {
		settings: settingsLike({ get: (key: string) => (key === "memory.backend" ? "mnemopi" : key === "autolearn.enabled" ? true : undefined) }),
		getMnemopiSessionState: () => state,
	} as never;
	try {
		const tool = new LearnTool(session);
		const first = await tool.execute("topic-1", { kind: "procedure", memory: "old topic lesson", topic: "  Deploy  " });
		const fakeCredential = "gh" + "p_" + "1".repeat(36);
		const second = await tool.execute("topic-2", { kind: "procedure", memory: "new topic lesson", topic: "deploy", context: fakeCredential });
		const rows = memory.conn.query("SELECT id, content, metadata_json FROM working_memory ORDER BY id").all() as Array<{ id: string; content: string; metadata_json: string }>;
		check("같은 topic은 단일 행에서 내용과 revision 2로 갱신한다",
			rows.length === 1 && rows[0]?.content === "new topic lesson" &&
			JSON.parse(rows[0]!.metadata_json).revision === 2 &&
			String(first.content[0]?.text).includes(`id: ${rows[0]?.id}`) &&
			String(second.content[0]?.text).includes(`id: ${rows[0]?.id}, revision: 2`));
		check("topic 수정의 context는 기억 비밀 제거 규칙을 지킨다",
			JSON.parse(rows[0]!.metadata_json).context === "[REDACTED]");
		const unsafeTopic = await tool.execute("topic-unsafe", { kind: "procedure", memory: "should not store", topic: fakeCredential })
			.then(() => "stored", (error: Error) => error.message);
		check("credential 형태 topic은 저장 전에 거절한다", unsafeTopic.includes("contains a credential"));
		const plain = await tool.execute("plain-1", { kind: "procedure", memory: "plain lesson" });
		check("topic 없는 learn 결과/추가는 기존과 같다",
			String(plain.content[0]?.text).startsWith("Lesson stored (id: ") &&
			Number((memory.conn.query("SELECT COUNT(*) n FROM working_memory").get() as { n: number }).n) === 2);
	} finally { memory.close(); }
}

console.log("\n[25a-p] learn topic 정정 — 최초 출처(session/cwd/context/시점)와 최신 정정 출처를 함께 남긴다");
{
	const { LearnTool } = await import(`${CORE}/tools/learn.ts`);
	const { Mnemopi } = await import(`${CORE}/../../pi-mnemopi/src/core/memory.ts`);
	const provenancePath = csJoin(fixtureRoot, "learn-provenance.db");
	const memory = new Mnemopi({ dbPath: provenancePath, bank: "prov-bank", sessionId: "prov-bank", embeddings: false, llm: false, reconcile: false });
	const target = { bank: "prov-bank", memory: learnBank(memory, provenancePath) };
	const toolFor = (sessionId: string, cwd: string) => new LearnTool({
		settings: settingsLike({ get: (key: string) => (key === "memory.backend" ? "mnemopi" : key === "autolearn.enabled" ? true : undefined) }),
		getMnemopiSessionState: () => ({
			sessionId,
			session: { sessionManager: { getCwd: () => cwd } },
			getScopedRetainTarget: () => target,
			rememberScoped: (content: string, options: Parameters<typeof memory.remember>[1]) => memory.remember(content, options),
		}),
	} as never);
	type Row = { id: string; content: string; timestamp: string; session_id: string; scope: string; source: string; metadata_json: string };
	const rowOf = (id: string) => memory.conn.query("SELECT id, content, timestamp, session_id, scope, source, metadata_json FROM working_memory WHERE id = ?").get(id) as Row;
	const metaOf = (id: string) => JSON.parse(rowOf(id).metadata_json) as Record<string, unknown>;
	const idOf = (result: { content: Array<{ text?: string }> }) => /id: ([^,)]+)/.exec(String(result.content[0]?.text))![1]!;
	try {
		const first = await toolFor("sess-A", "F:/A").execute("p-1", { kind: "procedure", memory: "first body", topic: "prov", context: "reason-A" });
		const id = idOf(first);
		memory.conn.query("UPDATE working_memory SET metadata_json = json_set(metadata_json, '$.custom', 'keep') WHERE id = ?").run(id);
		const before = rowOf(id);
		await Bun.sleep(5);
		await toolFor("sess-B", "F:/B").execute("p-2", { kind: "procedure", memory: "corrected body", topic: "prov", context: "reason-B" });
		const afterB = rowOf(id);
		const metaB = metaOf(id);
		check("정정 뒤에도 최초 session/cwd/context/시점이 남고 최신 정정 출처가 따로 붙는다",
			metaB.session_id === "sess-A" && metaB.cwd === "F:/A" && metaB.first_context === "reason-A" && metaB.first_timestamp === before.timestamp &&
			metaB.updated_session_id === "sess-B" && metaB.updated_cwd === "F:/B" && metaB.context === "reason-B" &&
			metaB.updated_at === afterB.timestamp && afterB.timestamp > before.timestamp && metaB.revision === 2,
			JSON.stringify(metaB));
		check("행 id/scope/source/session_id 열과 기타 metadata 는 그대로이고 이전 본문은 어디에도 저장하지 않는다",
			afterB.id === id && afterB.scope === before.scope && afterB.source === before.source && afterB.session_id === before.session_id &&
			metaB.custom === "keep" && metaB.tool === "learn" && metaB.topic_key === "prov" && !afterB.metadata_json.includes("first body") &&
			(memory.conn.query("SELECT COUNT(*) n FROM working_memory WHERE content LIKE '%first body%'").get() as { n: number }).n === 0);
		await Bun.sleep(5);
		await toolFor("sess-C", "F:/C").execute("p-3", { kind: "procedure", memory: "third body", topic: "prov" });
		const metaC = metaOf(id);
		check("반복 정정은 최초 출처를 유지하고 최신 정정자만 갱신하며 context 없음은 null 이다",
			metaC.session_id === "sess-A" && metaC.first_context === "reason-A" && metaC.first_timestamp === before.timestamp &&
			metaC.updated_session_id === "sess-C" && metaC.updated_cwd === "F:/C" && metaC.context === null && metaC.revision === 3,
			JSON.stringify(metaC));

		const legacyMeta = (extra: Record<string, unknown>) => ({ session_id: "sess-old", cwd: "F:/old", context: "reason-old", tool: "learn", topic_key: "legacy", ...extra });
		const seed = async (content: string, timestamp: string, metadata: Record<string, unknown>) => {
			const seeded = await memory.remember(content, { source: "coding-agent-learn", metadata, scope: "bank" });
			memory.conn.query("UPDATE working_memory SET timestamp = ?, metadata_json = ? WHERE id = ?").run(timestamp, JSON.stringify(metadata), seeded);
			return seeded;
		};
		// working memory TTL(24h)이 오래된 임시 행을 다음 remember 때 지우므로 구형 행도 최근 시각으로 심는다.
		const legacyAt = new Date(Date.now() - 3_600_000).toISOString();
		const legacyV1 = await seed("legacy one", legacyAt, legacyMeta({ revision: 1 }));
		await toolFor("sess-B", "F:/B").execute("p-4", { kind: "procedure", memory: "legacy corrected", topic: "legacy", context: "reason-new" });
		const metaL1 = metaOf(legacyV1);
		check("구형 revision 1 행은 갱신 직전 timestamp·context 를 최초 값으로 보존한다",
			metaL1.first_timestamp === legacyAt && metaL1.first_context === "reason-old" &&
			metaL1.session_id === "sess-old" && metaL1.cwd === "F:/old" && metaL1.updated_session_id === "sess-B", JSON.stringify(metaL1));
		const legacyV2 = await seed("legacy two", legacyAt, legacyMeta({ topic_key: "legacy2", revision: 2, context: "reason-already-overwritten" }));
		const legacyNoRev = await seed("legacy three", legacyAt, legacyMeta({ topic_key: "legacy3" }));
		await toolFor("sess-C", "F:/C").execute("p-5b", { kind: "procedure", memory: "legacy three corrected", topic: "legacy3" });
		const metaL3 = metaOf(legacyNoRev);
		check("revision 없는 구형 행도 최초 시점·이유를 지어내지 않는다",
			!("first_timestamp" in metaL3) && !("first_context" in metaL3) && metaL3.session_id === "sess-old" && metaL3.updated_session_id === "sess-C" && metaL3.revision === 2,
			JSON.stringify(metaL3));
		await toolFor("sess-C", "F:/C").execute("p-5", { kind: "procedure", memory: "legacy two corrected", topic: "legacy2" });
		const metaL2 = metaOf(legacyV2);
		check("이미 갱신된 구형 행의 모르는 최초 시점·이유는 지어내지 않는다",
			!("first_timestamp" in metaL2) && !("first_context" in metaL2) && metaL2.session_id === "sess-old" &&
			metaL2.updated_session_id === "sess-C" && metaL2.revision === 3, JSON.stringify(metaL2));

		// 같은 bank/session 의 정확히 같은 본문은 기존 findDuplicate 가 합치므로 다른 본문의 관찰로 확인한다.
		const observation = await toolFor("sess-D", "F:/D").execute("p-6", { kind: "procedure", memory: "단순 관찰: 같은 주제어 prov 가 언급됐다" });
		const observedId = idOf(observation);
		check("topic 없는 단순 관찰은 기존 topic 행을 덮어쓰지 않고 별도 행으로 남는다",
			observedId !== id && rowOf(id).content === "third body" && metaOf(id).revision === 3 && metaOf(id).updated_session_id === "sess-C" &&
			!("topic_key" in metaOf(observedId)) && metaOf(observedId).session_id === "sess-D");
	} finally { memory.close(); }
}

console.log("\n[25a-e] learn topic 갱신 — 실효 embedding 입력이 같을 때만 벡터를 남긴다(공개 이슈 #30)");
{
	const { LearnTool } = await import(`${CORE}/tools/learn.ts`);
	const { Mnemopi } = await import(`${CORE}/../../pi-mnemopi/src/core/memory.ts`);
	const { redactRememberWrite } = await import(`${CORE}/memory-backend/redact.ts`);
	const embeddingPath = csJoin(fixtureRoot, "learn-embedding.db");
	const memory = new Mnemopi({ dbPath: embeddingPath, bank: "emb-bank", sessionId: "emb-bank", embeddings: false, llm: false, reconcile: false });
	const target = { bank: "emb-bank", memory: learnBank(memory, embeddingPath) };
	const tool = new LearnTool({
		settings: settingsLike({ get: (key: string) => (key === "memory.backend" ? "mnemopi" : key === "autolearn.enabled" ? true : undefined) }),
		getMnemopiSessionState: () => ({
			sessionId: "emb-session",
			session: { sessionManager: { getCwd: () => "F:/E" } },
			getScopedRetainTarget: () => target,
			// 실제 state.rememberScoped 처럼 저장 전에 redactRememberWrite 를 거친다(redaction 케이스가 실제 저장 본문과 비교되게).
			rememberScoped: (content: string, options: Parameters<typeof memory.remember>[1]) => memory.remember(...redactRememberWrite(content, options)),
		}),
	} as never);
	type Row = { content: string; embed_text: string | null; timestamp: string; metadata_json: string };
	const rowOf = (id: string) => memory.conn.query("SELECT content, embed_text, timestamp, metadata_json FROM working_memory WHERE id = ?").get(id) as Row;
	const vectorOf = (id: string) => memory.conn.query("SELECT embedding_json, model FROM memory_embeddings WHERE memory_id = ?").get(id) as { embedding_json: string; model: string } | null;
	// 실제 provider 없이 현재 모델이 만든 벡터가 있는 상태를 심는다. 값과 모델 stamp 가 그대로 남는지만 본다.
	const seedVector = (id: string) => memory.conn.query("INSERT OR REPLACE INTO memory_embeddings(memory_id, embedding_json, model) VALUES (?, '[0.25,0.5]', 'fixture-model')").run(id);
	const learnId = async (call: string, params: Record<string, unknown>) => /id: ([^,)]+)/.exec(String((await tool.execute(call, params as never)).content[0]?.text))![1]!;
	try {
		const id = await learnId("e-1", { kind: "procedure", memory: "same body lesson", topic: "emb", context: "reason-1" });
		seedVector(id);
		const before = rowOf(id);
		await Bun.sleep(5);
		await learnId("e-2", { kind: "procedure", memory: "same body lesson", topic: "emb", context: "reason-2" });
		const kept = rowOf(id);
		const keptMeta = JSON.parse(kept.metadata_json);
		check("본문이 같고 context 만 바뀐 갱신은 벡터·embed_text 를 남기고 revision·출처·시점은 갱신한다",
			vectorOf(id)?.model === "fixture-model" && vectorOf(id)?.embedding_json === "[0.25,0.5]" &&
			kept.content === before.content && kept.embed_text === before.embed_text &&
			keptMeta.revision === 2 && keptMeta.context === "reason-2" && keptMeta.first_context === "reason-1" &&
			kept.timestamp > before.timestamp && keptMeta.updated_at === kept.timestamp,
			JSON.stringify({ kept, vector: vectorOf(id) }));

		await learnId("e-3", { kind: "procedure", memory: "changed body lesson", topic: "emb" });
		check("본문이 바뀐 갱신은 기존처럼 벡터를 지우고 embed_text 를 비운다",
			vectorOf(id) === null && rowOf(id).content === "changed body lesson" && rowOf(id).embed_text === null && JSON.parse(rowOf(id).metadata_json).revision === 3);

		const fakeCredential = "gh" + "p_" + "2".repeat(36);
		const secretId = await learnId("e-4", { kind: "procedure", memory: `token ${fakeCredential} rotates weekly`, topic: "emb-secret" });
		seedVector(secretId);
		await learnId("e-5", { kind: "procedure", memory: `token ${fakeCredential} rotates weekly`, topic: "emb-secret", context: "again" });
		check("redaction 뒤 같은 본문은 같은 입력으로 보고 벡터를 남긴다",
			vectorOf(secretId)?.model === "fixture-model" && !rowOf(secretId).content.includes(fakeCredential) &&
			JSON.parse(rowOf(secretId).metadata_json).revision === 2);

		const projectionId = await learnId("e-6", { kind: "procedure", memory: "projected body", topic: "emb-projection" });
		memory.conn.query("UPDATE working_memory SET embed_text = 'separate projection' WHERE id = ?").run(projectionId);
		seedVector(projectionId);
		await learnId("e-7", { kind: "procedure", memory: "projected body", topic: "emb-projection" });
		check("별도 projection(embed_text ≠ 본문)은 본문이 같아도 기존처럼 지운다",
			vectorOf(projectionId) === null && rowOf(projectionId).embed_text === null);
	} finally { memory.close(); }
}

console.log("\n[25a-q] 회상 소비 출력 — 범위(global/project)와 정정(revision>1)의 최초·정정 시점이 자동 주입·recall·handler 에서 구분된다");
{
	const stateMod = await import(`${CORE}/mnemopi/state.ts`);
	await loadMnemopiModules(join(CORE, ".."));
	const { LearnTool } = await import(`${CORE}/tools/learn.ts`);
	const { MemoryProtocolHandler } = await import(`${CORE}/internal-urls/memory-protocol.ts`);
	const { parseInternalUrl } = await import(`${CORE}/internal-urls/parse.ts`);
	const dir = csJoin(fixtureRoot, "recall-consumer");
	const mkCfg = (bank: string) => ({
		dbPath: csJoin(dir, "m.db"), baseBank: "shared", bank, globalBank: "shared", retainBank: bank, recallBanks: [bank, "shared"],
		scoping: "per-project-tagged", autoRecall: true, autoRetain: false, polyphonicRecall: false, enhancedRecall: true,
		proactiveLinking: false, retainEveryNTurns: 1, recallLimit: 8, recallContextTurns: 1, recallMaxQueryChars: 800,
		injectionTokenLimit: 2000, debug: false, providerOptions: { noEmbeddings: true, debug: false }, llmMode: "none",
	});
	const mkState = (sid: string, cwd: string, bank: string) => {
		const session: Record<string, unknown> = {
			sessionId: sid, sessionFile: undefined, sessionManager: { getCwd: () => cwd, getSessionId: () => sid },
			settings: settingsLike({ get: (k: string) => (k === "memory.backend" ? "mnemopi" : k === "autolearn.enabled" ? true : undefined) }),
		};
		const st = new stateMod.MnemopiSessionState({ sessionId: sid, config: mkCfg(bank), session: session as never });
		session.getMnemopiSessionState = () => st;
		stateMod.setMnemopiSessionState(session as never, st);
		return { st, session };
	};
	const A = mkState("sess-A", "F:/projA", "projA");
	const A2 = mkState("sess-B", "F:/projA2", "projA");
	const B = mkState("sess-C", "F:/projB", "projB");
	const learn = (s: { session: unknown }, args: Record<string, unknown>) => new LearnTool(s.session as never).execute("q", args as never);
	const idOf = (r: { content: Array<{ text?: string }> }) => /id: ([^,)]+)/.exec(String(r.content[0]?.text))![1]!;
	try {
		const projId = idOf(await learn(A, { kind: "procedure", memory: "배포 승인 standing approval alpha 최초 본문", topic: "approval", context: "PRIVATE-REASON" }));
		const globalId = idOf(await learn(A, { memory: "전역 교훈 beta 승인 결정은 정본과 대조한다", scope: "global" }));
		await Bun.sleep(5);
		await learn(A2, { kind: "procedure", memory: "배포 승인 standing approval alpha 정정 본문", topic: "approval" });
		// 구형 행: revision 2 이지만 최초 시점이 없는 정정 행, metadata 가 전혀 없는 행.
		const projMem = A.st.memory;
		const legacyRev = await projMem.remember("구형 gamma 정정 행 standing approval", { source: "coding-agent-learn", metadata: { topic_key: "old", revision: 2, session_id: "x" } });
		const legacyPlain = await projMem.remember("구형 delta 평문 행 standing approval", { source: "coding-agent-learn" });
		const query = "standing approval alpha beta gamma delta 승인";
		const noteOf = (text: string, id: string) => new RegExp(`^- .*?(\\{[^}]*\\})? \\(id: ${id}\\)$`, "m").exec(text)?.[1];
		const injected = String(await A2.st.recallForContext(query));
		const projNote = noteOf(injected, projId) ?? "";
		check("자동 주입: 정정된 project 행은 범위·정정 revision·확인된 최초/정정 날짜를 보인다",
			/^\{project; corrected r2; first \d{4}-\d\d-\d\d; corrected \d{4}-\d\d-\d\d\}$/.test(projNote), injected);
		check("자동 주입: global 행은 정정 표시 없이 global 만, 구형 정정 행은 최초 시점 미상, 평문 행은 범위만",
			noteOf(injected, globalId) === "{global}" && noteOf(injected, legacyRev) === "{project; corrected r2; first unknown}" && noteOf(injected, legacyPlain) === "{project}", injected);
		check("정정 이유 context 와 전체 metadata 는 주입 줄에 실리지 않고 정정 행이 있을 때만 memory://<id> 안내가 한 번 붙는다",
			!injected.includes("PRIVATE-REASON") && !injected.includes("topic_key") && injected.split("Corrected rows:").length === 2, injected);
		check("모든 줄의 (id: X) 형식이 유지돼 전달 기록 regex 가 id 를 그대로 뽑는다",
			[...injected.matchAll(/\(id: ([^)\s]+)\)/g)].map(m => m[1]).sort().join() === [projId, globalId, legacyRev, legacyPlain].sort().join(), injected);
		const injectedB = String(await B.st.recallForContext(query));
		check("다른 project 는 global 만 받고 project 행·정정 안내를 받지 않는다",
			injectedB.includes(`(id: ${globalId})`) && !injectedB.includes(projId) && !injectedB.includes("Corrected rows:") && injectedB.includes("{global}"), injectedB);
		const toolText = A2.st.formatScopedRecallWithIds(await A2.st.recallResultsScoped(query));
		check("recall 도구 출력도 같은 범위·정정 표시와 id 를 쓴다",
			toolText.includes(`{project; corrected r2; first `) && toolText.includes("{global}") && toolText.includes(`(id: ${projId})`), toolText);
		const stored = retainFixture(A.st).conn.query("SELECT count(*) AS n FROM working_memory WHERE metadata_json LIKE '%recallScope%'").get() as { n: number };
		const storedG = fixtureStore(B.st.globalMemory, B.st.getGlobalRetainTarget().bank, B.st.config.providerOptions).conn.query("SELECT count(*) AS n FROM working_memory WHERE metadata_json LIKE '%recallScope%'").get() as { n: number };
		check("일시 범위 표시는 DB metadata 로 저장되지 않는다", stored.n === 0 && storedG.n === 0);
		const registry = { list: () => [A2, B].map(s => ({ session: s.session })) };
		const resource = await new MemoryProtocolHandler().resolve(parseInternalUrl(`memory://${projId}`), { sessionId: "sess-B", agentRegistry: registry } as never);
		check("memory://<id> handler 는 전체 metadata(최초 시점·정정 이유)를 그대로 읽게 한다",
			resource.content.includes("first_timestamp") && resource.content.includes("PRIVATE-REASON") && resource.content.includes("정정 본문"), resource.content);
	} finally {
		for (const s of [A, A2, B]) s.st.unsubscribe?.();
		for (const m of new Set([A.st.memory, A.st.globalMemory, B.st.memory])) await (m as { close(): void | Promise<void> } | undefined)?.close();
	}
}

console.log("\n[25a-1] autolearn capture — 성공한 저장만 교훈 첫 문장으로 onCaptured 에 알리고, 도중 실패해도 알린다");
{
	const { createAutoLearnCaptureRunner } = await import(`${CORE}/sdk.ts`);
	const { Settings } = await import(`${CORE}/config/settings.ts`);
	const call = (id: string, name: string, args: Record<string, unknown>) => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] });
	const result = (id: string, name: string, isError: boolean) => ({ role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text: "" }], isError });
	const runCapture = async (failAfterSave: boolean) => {
		const reports: string[][] = [];
		const sourceAgent = {
			// 18.15.0 (#17418): the capture advertises the primary's tool list and copies its sent tool definitions.
			state: { model: { id: "m" }, messages: [{ role: "user", content: "앞 턴" }], systemPrompt: [], thinkingLevel: "off", disableReasoning: false, tools: [] },
			copySentToolDefinitions: () => ({ copy: () => undefined }),
			getApiKey: () => undefined,
			metadataForProvider: () => undefined,
		};
		const runner = createAutoLearnCaptureRunner({
			sourceAgent: sourceAgent as never,
			// 19.4.6 reads autolearn.maxTurns from the runner's settings; older cores ignore the option.
			settings: Settings.isolated({}),
			captureTools: () => [{ name: "learn" }] as never,
			onCaptured: saved => reports.push(saved),
			createAgent: options => {
				const messages = [...(options.initialState?.messages ?? [])] as unknown[];
				return {
					state: { messages },
					setMetadataResolver: () => {},
					// 19.4.6 caps capture turns through this hook; older cores never call it.
					setOnTurnEnd: () => {},
					abort: () => {},
					prompt: async (nudge: unknown) => {
						messages.push(nudge);
						messages.push(call("c1", "learn", { kind: "procedure", memory: "배포 뒤   CUELO 재시작이\n필요하다. 재시작 로그의 RESUME_SENT 도 확인한다." }));
						messages.push(result("c1", "learn", false));
						messages.push(call("c2", "learn", { kind: "procedure", memory: "거절된 교훈" }));
						messages.push(result("c2", "learn", true));
						if (failAfterSave) throw new Error("provider 끊김");
						messages.push(call("c3", "manage_skill", { action: "create", name: "deploy-check" }));
						messages.push(result("c3", "manage_skill", false));
					},
				} as never;
			},
		});
		const error = await runner("nudge").then(() => undefined, (err: Error) => err.message);
		return { reports, error };
	};
	const ok = await runCapture(false);
	check(
		"성공한 learn·manage_skill만 한 번 알리고 교훈은 첫 문장만, 실패한 learn은 뺀다",
		JSON.stringify(ok.reports) === JSON.stringify([["교훈: 배포 뒤 CUELO 재시작이 필요하다.", "스킬 create: deploy-check"]]) && ok.error === undefined,
		`reports=${JSON.stringify(ok.reports)} error=${ok.error}`,
	);
	const failed = await runCapture(true);
	check(
		"capture 가 도중에 실패해도 이미 저장된 교훈은 알리고 오류는 그대로 던진다",
		JSON.stringify(failed.reports) === JSON.stringify([["교훈: 배포 뒤 CUELO 재시작이 필요하다."]]) && failed.error === "provider 끊김",
		`reports=${JSON.stringify(failed.reports)} error=${failed.error}`,
	);
}

// Intentional forget and automatic capacity trimming must not look alike to the peer.
{
	const { BeamMemory } = await import(`${CORE}/../../pi-mnemopi/src/core/beam/index.ts`);
	const { withMnemopiRuntimeOptions } = await import(`${CORE}/../../pi-mnemopi/src/core/runtime-options.ts`);
	const beam = new BeamMemory({ dbPath: ":memory:", sessionId: "default", config: { workingMemoryLimit: 1 } });
	try {
		const [trimmed, id] = withMnemopiRuntimeOptions({ embeddings: { disabled: true }, llm: { enabled: false } }, () => [
			beam.remember("scratch", { timestamp: new Date(Date.now() - 60000).toISOString() }),
			beam.remember("explicit forget", { metadata: { cuelo_sync_winning_id: "origin-id" } }),
		]);
		beam.db.run("CREATE TRIGGER hold BEFORE DELETE ON working_memory BEGIN SELECT RAISE(ABORT,'hold'); END");
		let aborted = false;
		try { beam.forgetWorking(id); } catch { aborted = true; }
		check("forget receipt rolls back with failed delete", aborted && !!beam.get(id) &&
			!beam.db.query("SELECT 1 FROM sqlite_master WHERE name='cuelo_forgotten'").get());
		beam.db.run("DROP TRIGGER hold");
		check("explicit forget records both IDs but eviction records neither content nor receipt", beam.forgetWorking(id) &&
			!beam.get(trimmed) && JSON.stringify(beam.db.query("SELECT id FROM cuelo_forgotten ORDER BY id").all().map((v: {id: string}) => v.id))
				=== JSON.stringify([id, "origin-id"].sort()));
	} finally { beam.close(); }
}

// 2026-09-29 실측: 재구축 묶음이 한꺼번에 worker 줄에 서서 뒤 묶음·첫 턴 회상이 120초 제한에 걸렸다.
console.log("\n[25b] mnemopi — 중단된 임베딩 재구축은 16건 묶음을 하나씩 차례로 보낸다");
{
	const { Mnemopi } = await import(`${CORE}/../../pi-mnemopi/src/core/memory.ts`);
	const { setEmbeddingProviderForTests } = await import(`${CORE}/../../pi-mnemopi/src/core/embeddings.ts`);
	const { reconcileEmbeddingModel } = await import(`${CORE}/../../pi-mnemopi/src/core/beam/store.ts`);
	const batches: number[] = [];
	let inFlight = 0;
	let maxInFlight = 0;
	setEmbeddingProviderForTests({
		embed: async (texts: readonly string[]) => {
			batches.push(texts.length);
			maxInFlight = Math.max(maxInFlight, ++inFlight);
			await null;
			inFlight--;
			return texts.map(() => [1, 0, 0]);
		},
	});
	const memory = new Mnemopi({ dbPath: csJoin(fixtureRoot, "rebuild-batches.db"), bank: "rebuild-bank", sessionId: "rebuild-bank", llm: false, reconcile: false });
	try {
		for (let i = 0; i < 40; i++) memory.remember(`rebuild lesson ${i}: distinct content number ${i * 7919}`);
		await memory.beam.flushExtractions();
		memory.conn.run("DELETE FROM memory_embeddings");
		batches.length = 0;
		maxInFlight = 0;
		reconcileEmbeddingModel(memory.beam);
		await memory.beam.flushExtractions();
		const stored = Number((memory.conn.query("SELECT COUNT(*) n FROM memory_embeddings").get() as { n: number }).n);
		check("묶음은 16건씩이고 동시에 하나만 보낸다", JSON.stringify(batches) === "[16,16,8]" && maxInFlight === 1, `batches=${JSON.stringify(batches)} max=${maxInFlight}`);
		check("재구축 뒤 모든 기억이 임베딩을 다시 갖는다", stored === 40, `stored=${stored}`);
	} finally {
		setEmbeddingProviderForTests(null);
		memory.close();
	}
}

// 2026-09-27 도구 오류 집계: 호출 형식 함정 두 가지가 매번 헛턴을 썼다. 실제 세션의 bash 도구와 todo 적용 함수로 본다.
console.log("\n[26] bash — service 이름 없는 env 는 그 호출에만 들어간다");
{
	const agentDir = csMkdtemp(csJoin(fixtureRoot, "omp-bash-env-agent-"));
	const cwd = csMkdtemp(csJoin(fixtureRoot, "omp-bash-env-work-"));
	const { session } = await csCreateAgentSession({ ...csSessionOptions("anthropic"), agentDir, cwd, tools: undefined, toolNames: ["bash"] });
	const bash = session.getToolByName("bash");
	const run = await bash.execute("env-1", { command: 'echo "A=[$A] B=[$B]"', env: { A: "x y", B: "it's $HOME" } });
	const line = String(run.content?.[0]?.text ?? "").split("\n")[0];
	check("값의 공백·따옴표·$ 가 글자 그대로 들어간다", line === "A=[x y] B=[it's $HOME]", `line=${line}`);
	// 18.4.2 upstream 은 service 없는 env 를 "Ignored env" 알림과 함께 버린다. 우리 env 덧씌우기가 대신 적용돼야 한다.
	check("env 를 무시했다는 알림이 붙지 않는다", !JSON.stringify(run).includes("Ignored"), JSON.stringify(run).slice(0, 300));
	// 2026-11-06: 명령 앞 export 였던 예전 판은 env 값이 지속 셸에 남아 env 를 주지 않은 다음 호출에도 보였다. 명령 안에서
	// 직접 export 한 값은 지속 셸 계약대로 다음 호출에 남아야 한다. 시험을 돌린 환경에 A 가 있으면 그 값으로 돌아와야 한다.
	await bash.execute("env-1b", { command: "export KEEP_MINE=kept", env: { A: "again" } });
	const next = await bash.execute("env-1c", { command: 'echo "A=[${A-unset}] KEEP=[${KEEP_MINE-unset}]"' });
	const nextText = String(next.content?.[0]?.text ?? "");
	const inheritedA = process.env.A ?? "unset";
	check("env 값은 다음 호출에 남지 않고, 명령 안 export 는 남는다", nextText.startsWith(`A=[${inheritedA}] KEEP=[kept]`), `text=${nextText.slice(0, 200)}`);
	// JSON 으로 온 "__proto__" 도 올바른 셸 변수 이름이다. Object.assign 이면 프로토타입 설정으로 사라진다.
	const proto = await bash.execute("env-1d", { command: 'printf "proto=[%s]\\n" "$__proto__"', env: JSON.parse('{"__proto__":"sentinel"}') });
	const protoLine = String(proto.content?.[0]?.text ?? "").split("\n")[0];
	check("__proto__ 이름의 env 도 그 호출에 들어간다", protoLine === "proto=[sentinel]", `line=${protoLine}`);
	const rejected = async (args: Record<string, unknown>) => bash.execute("env-2", args).then(() => "no error", (error: Error) => error.message);
	check("잘못된 변수 이름은 거절한다", (await rejected({ command: "echo hi", env: { "BAD-NAME": "1" } })) === "Invalid env name: BAD-NAME");
	const readyRun = await bash.execute("env-3", { command: "echo hi", ready: { port: 1 } }).then(
		result => JSON.stringify(result),
		(error: Error) => error.message,
	);
	// 18.3.5 는 거절, 18.4.2 는 upstream 대로 명령만 실행하고 무시 알림을 남긴다. 어느 쪽도 ready 를 기다리지 않는다.
	check(
		"ready 는 service 없이 쓰이지 않는다(18.3 거절, 18.4 무시 알림)",
		readyRun === "ready requires a service name." || (readyRun.includes("Ignored ready:") && !readyRun.includes("Ignored ready and env")),
		readyRun.slice(0, 300),
	);
	// 공개 도구 경로(BashTool.execute name+env+ready)가 service 에도 env 를 launch 의 env 덧씌우기로 넣는지, 같은 키 검증을
	// 쓰고 값의 공백·따옴표·$ 를 그대로 두는지 실제 broker service 로 본다.
	const csCloseDaemonClients = existsSync(`${CORE}/daemon/client.ts`)
		? (await import(`${CORE}/daemon/client.ts`)).closeDaemonClient
		: (await import(`${CORE}/launch/client.ts`)).closeDaemonClients;
	const svc = await bash.execute("env-svc", {
		command: 'echo "SVC A=[$A] B=[$B]"',
		name: "hanse-env-svc",
		pty: false,
		env: { A: "x y", B: "it's $HOME" },
		ready: { log: "SVC A=", timeout: 20 },
	});
	const svcText = String(svc.content?.[0]?.text ?? "");
	check("service 에도 env 값이 공백·따옴표·$ 그대로 들어간다", svcText.includes("SVC A=[x y] B=[it's $HOME]"), svcText.slice(0, 300));
	const svcRejected = await bash.execute("env-svc-2", { command: "echo hi", name: "hanse-env-svc-2", env: { "BAD-NAME": "1" } }).then(
		() => "no error",
		(error: Error) => error.message,
	);
	check("service 의 잘못된 변수 이름도 같은 이유로 거절한다", svcRejected === "Invalid env name: BAD-NAME", svcRejected);
	await csCloseDaemonClients();
	await session.dispose();
}

console.log("\n[27] todo — phase 없는 append 는 아직 안 끝난 일이 있는 phase 에 붙는다");
{
	const { applyOpsToPhases } = await import(`${CORE}/tools/todo.ts`);
	const phaseOf = (phases: TodoPhaseShape[], content: string) => phases.find(phase => phase.tasks.some(task => task.content === content))?.name;
	const active = applyOpsToPhases(
		[{ name: "P1", tasks: [{ content: "a", status: "completed" }] }, { name: "P2", tasks: [{ content: "b", status: "in_progress" }] }, { name: "P3", tasks: [{ content: "c", status: "pending" }] }],
		[{ op: "append", items: ["new"] }],
	);
	check("진행 중인 phase 에 붙고 오류가 없다", active.errors.length === 0 && phaseOf(active.phases, "new") === "P2", JSON.stringify(active));
	// 포크 19.4.11(649c9a862 "todo append follows the active task"): append 는 다음 할 일(진행 중인 일, 없으면 첫 pending)의
	// phase 를 따른다.
	for (const status of ["pending", "blocked"]) {
		const earlier = applyOpsToPhases(
			[{ name: "Earlier", tasks: [{ content: "a", status }] }, { name: "Later", tasks: [{ content: "b", status: "in_progress" }] }],
			[{ op: "append", items: ["new"] }],
		);
		check(`진행 중인 일의 phase 가 앞선 ${status} phase 보다 먼저다`,
			earlier.errors.length === 0 && phaseOf(earlier.phases, "new") === "Later", JSON.stringify(earlier));
	}
	{
		const idle = applyOpsToPhases(
			[{ name: "Blocked", tasks: [{ content: "a", status: "blocked" }] }, { name: "Next", tasks: [{ content: "b", status: "pending" }] }, { name: "Last", tasks: [{ content: "c", status: "pending" }] }],
			[{ op: "append", items: ["new"] }],
		);
		check("진행 중인 일이 없으면 첫 pending 일의 phase 에 붙는다", idle.errors.length === 0 && phaseOf(idle.phases, "new") === "Next", JSON.stringify(idle));
	}
	const done = applyOpsToPhases([{ name: "D1", tasks: [{ content: "a", status: "completed" }] }, { name: "D2", tasks: [{ content: "b", status: "completed" }] }], [{ op: "append", items: ["new"] }]);
	check("모두 끝났으면 마지막 phase 에 붙는다", phaseOf(done.phases, "new") === "D2");
	check("빈 목록이면 init 기본 phase 를 만든다", JSON.stringify(applyOpsToPhases([], [{ op: "append", items: ["new"] }]).phases.map((phase: TodoPhaseShape) => phase.name)) === '["Tasks"]');
	const explicit = applyOpsToPhases([{ name: "P1", tasks: [] }, { name: "P2", tasks: [{ content: "b", status: "pending" }] }], [{ op: "append", phase: "P1", items: ["x"] }]);
	check("phase 를 주면 그 phase 에 붙는다", phaseOf(explicit.phases, "x") === "P1");
}

// 2026-09-27 edit 거절 조사: edit 뒤 새 스냅샷이 전에 읽은 줄의 '본 줄' 기록을 잃어, 바뀌지 않은 줄 수정이 거절됐다.
console.log("\n[28] edit — 성공한 edit 뒤에도 전에 읽은 바뀌지 않은 줄은 '본 줄' 로 남는다");
{
	const savedVariant = process.env.PI_EDIT_VARIANT;
	process.env.PI_EDIT_VARIANT = "hashline"; // fixture 모델(mock)은 hashline 이 아닌 모드로 떨어진다
	const agentDir = csMkdtemp(csJoin(fixtureRoot, "omp-seen-agent-"));
	const cwd = csMkdtemp(csJoin(fixtureRoot, "omp-seen-work-"));
	const { session } = await csCreateAgentSession({ ...csSessionOptions("anthropic"), agentDir, cwd, tools: undefined, toolNames: ["read", "edit"] });
	const read = session.getToolByName("read");
	const edit = session.getToolByName("edit");
	const textOf = (result: { content?: { text?: string }[] }) => (result.content ?? []).map(part => part.text ?? "").join("\n");
	const tagOf = (text: string) => text.match(/#([0-9A-F]{4})\]/)?.[1];
	const tryEdit = async (input: string) => edit.execute(`seen-${Math.random()}`, { input }).then(
		(result: { isError?: boolean; details?: { refused?: { by: string } }; content?: { text?: string }[] }) => ({
			error: result.isError === true,
			refused: result.isError === false && result.details?.refused?.by === "edit-unseen-lines" && textOf(result).startsWith("[refused by edit-unseen-lines] Not executed.\n"),
			text: textOf(result),
		}),
		(error: Error) => ({ error: true, refused: false, text: error.message }),
	);
	for (const [name, eol] of [["lf.txt", "\n"], ["crlf.txt", "\r\n"]] as const) {
		const file = csJoin(cwd, name);
		await Bun.write(file, Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join(eol) + eol);
		const readTag = tagOf(textOf(await read.execute("seen-read", { path: `${name}:1-40` })));
		const first = await tryEdit(`[${name}#${readTag}]\nPUT 5.=5:\n+line 5 changed\n+inserted a\n+inserted b\n`);
		const shifted = await tryEdit(`[${name}#${tagOf(first.text)}]\nPUT 32.=32:\n+line 30 changed\n`);
		check(`${name}: 줄이 밀린 뒤에도 전에 읽은 줄(원래 30줄) 수정이 통과한다`, !first.error && !first.refused && !shifted.error && !shifted.refused, `first=${first.text.slice(0, 120)} shifted=${shifted.text.slice(0, 160)}`);
		const unseen = await tryEdit(`[${name}#${tagOf(shifted.text) ?? tagOf(first.text)}]\nPUT 100.=100:\n+line 98 changed\n`);
		check(`${name}: 한 번도 읽지 않은 줄 수정은 여전히 거절된다`, unseen.refused, unseen.text.slice(0, 120));
		const lines = (await Bun.file(file).text()).split(eol);
		check(`${name}: 파일에는 의도한 줄만 바뀐다`, lines[31] === "line 30 changed" && lines[99] === "line 98", JSON.stringify([lines[31], lines[99]]));
	}
	const gapFile = csJoin(cwd, "gap.txt");
	const gapText = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
	await Bun.write(gapFile, gapText);
	const gapTag = tagOf(textOf(await read.execute("gap-read", { path: "gap.txt:1-40" })));
	const unseenGap = await tryEdit(`[gap.txt#${gapTag}]\n>100:\n+unseen\n`);
	check("missing PUT does not bypass the unseen-anchor guard", unseenGap.refused && /보여 준 적이 없다|never displayed/.test(unseenGap.text) && await Bun.file(gapFile).text() === gapText, unseenGap.text);
	const gap = await tryEdit(`[gap.txt#${gapTag}]\n>1:\n+inserted\n`);
	check("a bare gap header with a + body inserts at its explicit locator", !gap.error && await Bun.file(gapFile).text() === gapText.replace("line 1\n", "line 1\ninserted\n"), gap.text);
	const ambiguous = await tryEdit(`[gap.txt#${tagOf(gap.text)}]\n+missing locator\n`);
	check("a + body with no locator is still rejected", ambiguous.error);
	await session.dispose();
	if (savedVariant === undefined) delete process.env.PI_EDIT_VARIANT;
	else process.env.PI_EDIT_VARIANT = savedVariant;
}

// 2026-09-28 도구 오류 집계: 숫자 창 id가 모든 창과 일치했고, 정규식 title은 TypeError로 죽었다. 실제 worker run 경로로 본다.
console.log("\n[29] computer — 숫자 창 id는 그 창을 찾고, 문자열이 아닌 필터 값은 이유를 대며 거절한다");
{
	const { ComputerWorkerCore } = await import(`${CORE}/tools/computer/worker.ts`);
	const realConsole = globalThis.console; // worker run 이 전역 console 을 run 출력으로 돌려놓는다
	const windows = [
		{ id: "65822", app: "Windows 탐색기", title: "", x: 0, y: 0, width: 1, height: 1, focused: false },
		{ id: "131644", app: "Whale", title: "CUELO - Whale", x: 0, y: 0, width: 1, height: 1, focused: true },
		{ id: "329350", app: "STAR PLUTO", title: "STAR PLUTO", x: 0, y: 0, width: 1, height: 1, focused: false },
	];
	// 18.6.3 worker 는 run 이 끝날 때 native session 의 retire()(성공)·cancel()(실패·취소)을 부른다.
	const session = {
		capabilities: {},
		escapeStops: 0,
		screenState: { screenLocked: false, displayAsleep: false },
		setRunDeadline: () => {},
		holdDisplayUntilReleased: () => {},
		releaseDisplayAwake: () => {},
		listDisplays: async () => [],
		listWindows: async () => windows,
		close: async () => {},
		cancel: () => {},
		retire: () => {},
	};
	type RunResult = { ok: boolean; payload?: { returnValue: unknown }; error?: { message: string } };
	const waiters = new Map<string, (result: RunResult) => void>();
	let deliver: (message: unknown) => void = () => {};
	const transport = {
		send: (message: { type: string; id?: string } & RunResult) => {
			if (message.type === "result" && message.id) waiters.get(message.id)?.(message);
		},
		onMessage: (handler: (message: unknown) => void) => {
			deliver = handler;
			return () => {};
		},
		close: () => {},
	};
	new ComputerWorkerCore(transport, () => session);
	const snapshot = { cwd: fixtureRoot, sessionId: "computer-filter", captureMaxWidth: 100, captureMaxHeight: 100, display: "", readOnly: true };
	let runs = 0;
	const keepAlive = setInterval(() => {}, 1000); // run 결과를 기다리는 동안 이벤트 루프가 비어 프로세스가 끝나지 않게 한다
	const run = (code: string) =>
		new Promise<RunResult>(resolve => {
			const id = `filter-${++runs}`;
			waiters.set(id, resolve);
			deliver({ type: "run", id, code, timeoutMs: 5000, session: snapshot, escape: { key: "patch-test", acknowledged: 0 } });
		});
	const numeric = await run("return (await desktop.window(65822)).id;");
	const numericFilter = await run("return (await desktop.window({ id: 65822 })).id;");
	const numericList = await run("return (await desktop.windows({ id: 131644 })).map(w => w.id);");
	const aliasList = await run("return (await desktop.windows.list({ id: 131644 })).map(w => w.id);");
	const fractionalId = await run("return (await desktop.window({ id: 1.5 })).id;");
	const regex = await run("return (await desktop.windows({ title: /PLUTO/ })).length;");
	const regexOne = await run("return (await desktop.window({ app: /PLUTO/ })).id;");
	const substring = await run('return (await desktop.windows({ app: "pluto" })).map(w => w.id);');
	clearInterval(keepAlive);
	globalThis.console = realConsole;
	check("숫자 id 는 그 창 하나를 찾는다", numeric.ok && numeric.payload?.returnValue === "65822", JSON.stringify(numeric));
	check("숫자 id 필터도 문자열 id 와 같은 창이다(upstream #13649)", numericFilter.ok && numericFilter.payload?.returnValue === "65822", JSON.stringify(numericFilter));
	check("windows() 의 숫자 id 필터도 그 창 하나다", numericList.ok && JSON.stringify(numericList.payload?.returnValue) === '["131644"]', JSON.stringify(numericList));
	check("windows.list uses the same filter and result as windows()", aliasList.ok && JSON.stringify(aliasList.payload?.returnValue) === JSON.stringify(numericList.payload?.returnValue), JSON.stringify(aliasList));
	check("정수가 아닌 id 는 이유를 대며 거절한다", !fractionalId.ok && /window filter id must be a string.*integer/.test(fractionalId.error?.message ?? ""), JSON.stringify(fractionalId));
	check("windows() 의 정규식 title 은 문자열이 필요하다고 거절한다", !regex.ok && /window filter title must be a string.*RegExp/.test(regex.error?.message ?? ""), JSON.stringify(regex));
	check("window() 의 정규식 app 도 같은 이유로 거절한다", !regexOne.ok && /window filter app must be a string/.test(regexOne.error?.message ?? ""), JSON.stringify(regexOne));
	check("문자열 필터는 전처럼 대소문자 무시 부분 일치다", substring.ok && JSON.stringify(substring.payload?.returnValue) === '["329350"]', JSON.stringify(substring));
}

// 2026-09-29 computer 행동 결과·stale ref 재획득. 가짜 native session 은 실측한 ref 세대 규칙을 따른다:
// axSnapshot 만 세대를 올리고, 현재·직전 세대 ref 만 살아 있으며, 그보다 오래된 ref 는 "StaleRef: eN expired" 로 실패한다.
console.log("\n[30] computer — 행동은 표준 결과를 돌려주고, stale ref 는 지문이 한 요소만 가리킬 때만 재획득한다");
{
	const { ComputerWorkerCore } = await import(`${CORE}/tools/computer/worker.ts`);
	const modernTakeover = "modelChoosesTakeover" in await import(`${CORE}/tools/computer/protocol.ts`);
	const realConsole = globalThis.console;
	type Item = { id: string; role: string; title?: string; parent?: string; x: number; y: number; automationId?: string; runtimeId?: string; value?: string; ignoresValue?: boolean };
	const items = new Map<string, Item>();
	const put = (item: Item) => items.set(item.id, item);
	put({ id: "win", role: "window", title: "Fixture", x: 0, y: 0 });
	put({ id: "panel", role: "group", title: "Main", parent: "win", x: 0, y: 0 });
	put({ id: "alpha", role: "button", title: "Alpha", parent: "panel", x: 10, y: 10, automationId: "alphaButton", runtimeId: "42, 1" });
	put({ id: "toggle", role: "button", title: "Toggle", parent: "panel", x: 10, y: 40, value: "off" });
	put({ id: "field", role: "textfield", title: "Name", parent: "panel", x: 10, y: 70, value: "" });
	put({ id: "locked", role: "textfield", title: "Locked", parent: "panel", x: 10, y: 100, value: "fixed", ignoresValue: true });
	put({ id: "ok1", role: "button", title: "OK", parent: "panel", x: 200, y: 10 });
	put({ id: "ok2", role: "button", title: "OK", parent: "panel", x: 200, y: 40 });
	put({ id: "save", role: "button", title: "Save", parent: "panel", x: 300, y: 10 });
	let nextRef = 0;
	let generation = 0;
	let snapshots = 0;
	let readbackBroken = false;
	let breakReadbackAfterAction = false;
	let backgroundUnavailable = false;
	let windowFocused = false;
	const keyRoutes: Array<{ target: "window" | "element"; takeover: boolean }> = [];
	const onSnapshot: Array<() => void> = [];
	const acted: string[] = [];
	const performed: string[] = [];
	let dragAnswer: unknown;
	const refs = new Map<string, { item: string; generation: number }>();
	const issue = (item: Item) => {
		const ref = `e${++nextRef}`;
		refs.set(ref, { item: item.id, generation });
		return ref;
	};
	const nodeOf = (item: Item, ref = issue(item)) => ({ ref, role: item.role, nativeRole: item.role, title: item.title, value: item.value, enabled: true, focused: false, childCount: 0, x: item.x, y: item.y, width: 80, height: 20, actions: ["press"] });
	const live = (ref: string): Item => {
		const entry = refs.get(ref);
		if (!entry || entry.generation < generation - 1) throw new Error(`StaleRef: ${ref} expired; re-run ax()/find()`);
		return items.get(entry.item)!;
	};
	const childrenOf = (id: string) => [...items.values()].filter(item => item.parent === id);
	const act = (ref: string) => {
		const item = live(ref);
		acted.push(item.id);
		if (breakReadbackAfterAction) readbackBroken = true;
		return item;
	};
	const session = {
		capabilities: { takeover: false },
		escapeStops: 0,
		screenState: { screenLocked: false, displayAsleep: false },
		setRunDeadline: () => {},
		holdDisplayUntilReleased: () => {},
		releaseDisplayAwake: () => {},
		listDisplays: async () => [],
		listWindows: async () => [{ id: "w1", app: "Fixture", title: "Fixture", x: 0, y: 0, width: 400, height: 300, focused: windowFocused }],
		close: async () => {},
		cancel: () => {},
		retire: () => {},
		// 18.6.3 observe(): 스크린샷과 AX 트리를 한 번에 돌려준다. AX 쪽은 axSnapshot 과 같은 세대 규칙을 따른다.
		observe: async (target: string) => ({
			capture: { data: new Uint8Array(4), width: 1, height: 1, sourceWidth: 1, sourceHeight: 1, coordinateWidth: 1, coordinateHeight: 1, target },
			accessibility: { text: (await session.axSnapshot()).text, nodeCount: items.size, truncated: false },
		}),
		axSnapshot: async () => {
			snapshots++;
			generation++;
			for (const change of onSnapshot.splice(0)) change();
			const lines: string[] = [];
			const visit = (item: Item, depth: number) => {
				lines.push(`${"  ".repeat(depth)}- ${item.role}${item.title ? ` "${item.title}"` : ""} [ref=${issue(item)}]`);
				for (const child of childrenOf(item.id)) visit(child, depth + 1);
			};
			visit(items.get("win")!, 0);
			return { text: lines.join("\n") };
		},
		axQuery: async (_target: string, query: { role?: string; title?: string }) =>
			[...items.values()]
				.filter(item => item.role !== "window" && (!query.role || item.role === query.role) && (!query.title || (item.title ?? "").toLowerCase().includes(query.title.toLowerCase())))
				.map(item => nodeOf(item)),
		axNode: async (ref: string) => {
			if (readbackBroken) throw new Error("Internal: readback failed");
			return nodeOf(live(ref), ref);
		},
		axAttributes: async (ref: string) => {
			const item = live(ref);
			return [["AutomationId", `STRING(${item.automationId ?? ""})`], ["RuntimeId", `ARRAY(${item.runtimeId ?? ""})`]];
		},
		axParent: async (ref: string) => {
			const parent = items.get(live(ref).parent ?? "");
			return parent ? nodeOf(parent) : null;
		},
		axChildren: async (ref: string) => childrenOf(live(ref).id).map(item => nodeOf(item)),
		axPerform: async (ref: string, name: string) => {
			performed.push(name);
			const item = act(ref);
			if (item.id === "toggle") item.value = item.value === "off" ? "on" : "off";
		},
		// The refuse setting checks the user's control grant before every run (no grant in this fixture).
		controlState: () => ({ active: false }),
		releaseControl: () => {},
		// 18.18.2 native drag answers { selection, focusReturn }; older cores answer the focus return alone.
		drag: async () => dragAnswer,
		axSetValue: async (ref: string, value: string) => {
			const item = act(ref);
			if (!item.ignoresValue) item.value = value;
		},
		axClick: async (ref: string) => void act(ref),
		axFocus: async (ref: string) => void act(ref),
		axKeyChord: async (_ref: string, _keys: string[], options: { takeover?: boolean }) => {
			keyRoutes.push({ target: "element", takeover: options.takeover === true });
		},
		keyChord: async (_window: string, _keys: string[], options: { takeover?: boolean }) => {
			if (backgroundUnavailable) throw new Error("BackgroundUnavailable: window keyboard input needs takeover");
			keyRoutes.push({ target: "window", takeover: options.takeover === true });
			acted.push("keys");
		},
	};
	type RunResult = { ok: boolean; payload?: { returnValue: unknown }; error?: { message: string } };
	type ActionOut = { action?: string; status?: string; suggestedNext?: string; evidence?: string; escalation?: { target?: string }; reacquired?: { from?: string; to?: string; matchedBy?: string } };
	type Refused = { ok?: boolean; message: string; name?: string; info?: { action?: string; suggestedNext?: string; escalation?: { target?: string }; reacquire?: { outcome?: string; candidates?: unknown[] } } };
	type Reacquired = { old?: string; now?: string; ref?: string; from?: string; result?: ActionOut };
	const waiters = new Map<string, (result: RunResult) => void>();
	let deliver: (message: unknown) => void = () => {};
	const transport = {
		send: (message: { type: string; id?: string } & RunResult) => {
			if (message.type === "result" && message.id) waiters.get(message.id)?.(message);
		},
		onMessage: (handler: (message: unknown) => void) => {
			deliver = handler;
			return () => {};
		},
		close: () => {},
	};
	new ComputerWorkerCore(transport, () => session);
	const snapshot = { cwd: fixtureRoot, sessionId: "computer-action", captureMaxWidth: 100, captureMaxHeight: 100, display: "", readOnly: false, ...(modernTakeover ? { takeover: "fallback" } : {}) };
	let runs = 0;
	const keepAlive = setInterval(() => {}, 1000);
	const run = (code: string, session: Record<string, unknown> = snapshot) =>
		new Promise<RunResult>(resolve => {
			const id = `action-${++runs}`;
			waiters.set(id, resolve);
			deliver({ type: "run", id, code, timeoutMs: 5000, session, escape: { key: "patch-test", acknowledged: 0 } });
		});
	const caught = "catch (e) { return { ok: false, message: e.message, name: e.name, info: e.computerAction }; }";

	const results = await run(`
		const win = await desktop.window("w1");
		const [toggle] = await win.find({ role: "button", title: "Toggle" });
		await toggle.press();
		const toggled = await toggle.press();
		const [save] = await win.find({ role: "button", title: "Save" });
		const unchanged = await save.press();
		const [field] = await win.find({ role: "textfield", title: "Name" });
		const typed = await field.setValue("kim");
		const [locked] = await win.find({ role: "textfield", title: "Locked" });
		const ignored = await locked.setValue("x");
		const keys = await win.press("ctrl+s");
		return { toggled, unchanged, typed, ignored, keys };`);
	const r = (results.payload?.returnValue ?? {}) as Record<string, ActionOut | undefined>;
	backgroundUnavailable = true;
	const refusedKeys = await run(`try { await (await desktop.window("w1")).press("ctrl+s"); return { ok: true }; } ${caught}`);
	backgroundUnavailable = false;

	const snapshotsBefore = snapshots;
	const actedBefore = acted.length;
	const elementPath = await run(`
		const win = await desktop.window("w1");
		const [alpha] = await win.find({ role: "button", title: "Alpha" });
		const old = alpha.ref;
		await win.ax();
		await win.ax();
		const result = await alpha.press();
		return { old, now: alpha.ref, from: alpha.reacquiredFrom, result };`);
	const e = (elementPath.payload?.returnValue ?? {}) as Reacquired;
	const elementActed = acted.slice(actedBefore);
	const elementSnapshots = snapshots - snapshotsBefore;

	const tree = await run(`return await (await desktop.window("w1")).ax();`);
	const textRef = /- button "Alpha" \[ref=(e\d+)\]/.exec(String(tree.payload?.returnValue))?.[1];
	await run(`const win = await desktop.window("w1"); await win.ax(); await win.ax(); return 0;`);
	const actedBeforeDirect = acted.length;
	const direct = await run(`const el = await desktop.ref(${JSON.stringify(textRef)}); return { ref: el.ref, from: el.reacquiredFrom, result: await el.press() };`);
	const d = (direct.payload?.returnValue ?? {}) as Reacquired;
	const directActed = acted.slice(actedBeforeDirect);
	// 18.6.3 의 observe() 도 ax() 와 같은 AX 텍스트를 돌려준다. 그 텍스트에서 고른 ref 도 지문이 남아 stale 뒤 재획득돼야 한다.
	const observed = await run(`const win = await desktop.window("w1"); if (typeof win.observe !== "function") return { absent: true }; return { ax: (await win.observe({ silent: true })).ax };`);
	const observedOut = (observed.payload?.returnValue ?? {}) as { absent?: boolean; ax?: string };
	const observeRef = /- button "Alpha" \[ref=(e\d+)\]/.exec(String(observedOut.ax))?.[1];
	let viaObserve: RunResult | undefined;
	let observeActed: string[] = [];
	if (!observedOut.absent) {
		await run(`const win = await desktop.window("w1"); await win.ax(); await win.ax(); return 0;`);
		const actedBeforeObserve = acted.length;
		viaObserve = await run(`const el = await desktop.ref(${JSON.stringify(observeRef)}); return { ref: el.ref, from: el.reacquiredFrom, result: await el.press() };`);
		observeActed = acted.slice(actedBeforeObserve);
	}
	// 18.9.1 의 ref() 는 await 없이 요소 메서드를 바로 부르는 handle(ElRef)이다. 그 chain 행동도 El 과 같은 행동 결과를 돌려줘야
	// 한다(upstream ElRef 는 결과를 버린다). ref() 가 Promise 인 판(18.8.9)에는 chain 이 없으므로 세지 않는다.
	const freshTree = await run(`return await (await desktop.window("w1")).ax();`);
	const freshRef = /- button "Alpha" \[ref=(e\d+)\]/.exec(String(freshTree.payload?.returnValue))?.[1];
	const actedBeforeChain = acted.length;
	const chained = await run(`
		const win = await desktop.window("w1");
		const viaDesktop = desktop.ref(${JSON.stringify(freshRef)});
		if (typeof viaDesktop.press !== "function") { await Promise.resolve(viaDesktop).catch(() => {}); return { absent: true }; }
		return { desktop: await viaDesktop.press(), win: await win.ref(${JSON.stringify(freshRef)}).press() };`);
	const chainedActed = acted.slice(actedBeforeChain);

	const refusal = async (title: string, change: () => void) => {
		onSnapshot.push(change);
		const before = acted.length;
		const outcome = await run(`
			const win = await desktop.window("w1");
			const [target] = await win.find({ role: "button", title: ${JSON.stringify(title)} });
			await win.ax();
			await win.ax();
			try { await target.press(); return { ok: true }; } ${caught}`);
		return { value: (outcome.payload?.returnValue ?? {}) as Refused, acted: acted.slice(before) };
	};
	const none = await refusal("Save", () => (items.get("save")!.title = "Store"));
	const tie = await refusal("OK", () => {
		items.get("ok1")!.y = 200;
		items.get("ok2")!.y = 230;
	});
	const moved = await refusal("Toggle", () => {
		put({ id: "other", role: "group", title: "Other", parent: "win", x: 0, y: 0 });
		items.get("toggle")!.parent = "other";
	});
	const unknown = await run(`return await desktop.ref("e99999");`);

	breakReadbackAfterAction = true;
	const unread = await run(`const [field] = await (await desktop.window("w1")).find({ role: "textfield", title: "Name" }); return await field.setValue("z");`);
	breakReadbackAfterAction = false;
	readbackBroken = false;
	// 18.18.2 ports: native drag result shape and perform() action keys.
	const modernNative = (await Bun.file(`${CORE}/tools/computer/worker.ts`).text()).includes("function nativeActionKey(");
	const dragCode = `const win = await desktop.window("w1"); return await win.drag([[1, 1], [9, 1]]);`;
	dragAnswer = modernNative ? { selection: { start: 0, length: 5, text: "hello" }, focusReturn: undefined } : undefined;
	const dragSelected = await run(dragCode);
	dragAnswer = modernNative ? { selection: undefined, focusReturn: undefined } : undefined;
	const dragPlain = await run(dragCode);
	const performedBefore = performed.length;
	const performPlain = await run(`const [toggle] = await (await desktop.window("w1")).find({ role: "button", title: "Toggle" }); return await toggle.perform("press");`);
	const performedNames = performed.slice(performedBefore);
	const setting = modernTakeover ? "takeover" : "backgroundFallback";
	const refuseSnapshot = { ...snapshot, [setting]: "refuse" };
	const performRefused = await run(`const [toggle] = await (await desktop.window("w1")).find({ role: "button", title: "Toggle" }); try { await toggle.perform("AXraise"); return { ok: true }; } ${caught}`, refuseSnapshot);
	const modeRuns: Array<{ mode: string; focused: boolean; result: RunResult; routes: typeof keyRoutes }> = [];
	let modelTakeover: RunResult | undefined;
	let explicitInputCount = 0;
	if (modernTakeover) {
		session.capabilities.takeover = true;
		for (const [mode, focused] of [["fallback", true], ["foreground", false], ["foreground", true], ["always", false]] as const) {
			windowFocused = focused;
			const before = keyRoutes.length;
			const result = await run(`
				const win = await desktop.window("w1");
				const result = await win.press("ctrl+s");
				const [toggle] = await win.find({ role: "button", title: "Toggle" });
				await toggle.press("enter");
				return result;`, { ...snapshot, takeover: mode });
			modeRuns.push({ mode, focused, result, routes: keyRoutes.slice(before) });
		}
		const before = keyRoutes.length;
		modelTakeover = await run(`try { await (await desktop.window("w1")).press("ctrl+s", { takeover: false }); return { ok: true }; } ${caught}`, { ...snapshot, takeover: "always" });
		explicitInputCount = keyRoutes.length - before;
	}
	clearInterval(keepAlive);
	globalThis.console = realConsole;

	check("행동 결과: 값이 바뀐 press 는 verified/continue 다", r.toggled?.status === "verified" && r.toggled?.suggestedNext === "continue" && /value/.test(r.toggled?.evidence ?? ""), JSON.stringify(results));
	check("행동 결과: 요소 상태가 그대로인 press 는 추측하지 않고 unverified/reobserve 다", r.unchanged?.status === "unverified" && r.unchanged?.suggestedNext === "reobserve", JSON.stringify(r.unchanged));
	check("행동 결과: setValue 는 읽어 온 값이 같을 때만 verified 다", r.typed?.status === "verified", JSON.stringify(r.typed));
	check("행동 결과: 값이 안 바뀐 setValue 는 suspected_noop 이고 pixel 로 올리라고 한다", r.ignored?.status === "suspected_noop" && r.ignored?.suggestedNext === "escalate" && r.ignored?.escalation?.target === "pixel", JSON.stringify(r.ignored));
	check("행동 결과: 창 키 입력은 관측이 없어 unverified/reobserve 다", r.keys?.status === "unverified" && r.keys?.suggestedNext === "reobserve" && r.keys?.action === "press", JSON.stringify(r.keys));
	const rk = (refusedKeys.payload?.returnValue ?? {}) as Refused;
	check("호환: BackgroundUnavailable 은 그대로 ToolError 로 던지고 computerAction 이 takeover 로 올리라고 한다", rk.ok === false && rk.name === "ToolError" && rk.message.startsWith("BackgroundUnavailable: ") && rk.info?.suggestedNext === "escalate" && rk.info?.escalation?.target === "takeover", JSON.stringify(rk));
	check("재획득(유일 후보): stale 된 요소 핸들의 press 가 같은 요소에 한 번만 닿는다", elementPath.ok && JSON.stringify(elementActed) === '["alpha"]' && e.result?.reacquired?.from === e.old && e.result?.reacquired?.to === e.now && e.from === e.old && e.now !== e.old, JSON.stringify({ elementPath, elementActed }));
	check("재획득은 axSnapshot 을 부르지 않아 다른 ref 세대를 밀어내지 않는다", elementSnapshots === 2, `snapshots=${elementSnapshots}`);
	check("재획득(직접 헬퍼 경로): ax() 텍스트에서 고른 stale ref 도 desktop.ref 에서 같은 요소로 풀린다", direct.ok && textRef !== undefined && d.from === textRef && d.result?.reacquired?.matchedBy?.includes("parent") && JSON.stringify(directActed) === '["alpha"]', JSON.stringify({ textRef, direct, directActed }));
	if (observedOut.absent) console.log("  (이 판에는 observe() 가 없다: observe 경로 재획득 검사는 세지 않는다)");
	else {
		const o = (viaObserve?.payload?.returnValue ?? {}) as Reacquired;
		check("재획득(observe 경로): observe() 의 AX 텍스트에서 고른 stale ref 도 desktop.ref 에서 같은 요소로 풀린다", viaObserve?.ok === true && observeRef !== undefined && o.from === observeRef && o.result?.reacquired?.from === observeRef && JSON.stringify(observeActed) === '["alpha"]', JSON.stringify({ observed, viaObserve, observeActed }));
	}
	const ch = (chained.payload?.returnValue ?? {}) as { absent?: boolean; desktop?: ActionOut; win?: ActionOut };
	if (ch.absent) console.log("  (이 판의 ref() 는 Promise 다: ElRef chain 행동 결과 검사는 세지 않는다)");
	else check("ElRef chain: desktop.ref(r).press()·win.ref(r).press() 도 El 과 같은 행동 결과를 돌려주고 요소에 한 번씩 닿는다", chained.ok && freshRef !== undefined && ch.desktop?.action === "press" && typeof ch.desktop?.status === "string" && ch.win?.action === "press" && typeof ch.win?.status === "string" && JSON.stringify(chainedActed) === '["alpha","alpha"]', JSON.stringify({ freshRef, chained, chainedActed }));
	check("후보 0개: 이름이 바뀐 요소는 누르지 않고 원래 StaleRef 로 실패하며 사유를 남긴다", none.value.ok === false && none.value.message.startsWith("StaleRef: ") && none.value.name === "ToolError" && none.value.info?.reacquire?.outcome === "no-candidate" && none.value.info?.action === "press" && none.acted.length === 0, JSON.stringify(none));
	check("모호 후보: 같은 이름·같은 부모 둘이 모두 자리를 옮기면 어느 쪽도 누르지 않는다", tie.value.ok === false && tie.value.message.startsWith("StaleRef: ") && tie.value.info?.reacquire?.outcome === "ambiguous" && tie.value.info?.reacquire?.candidates?.length === 2 && tie.acted.length === 0, JSON.stringify(tie));
	check("부모 경로 불일치: 이름이 같아도 다른 부모 아래로 옮겨 간 요소는 누르지 않는다", moved.value.ok === false && moved.value.info?.reacquire?.outcome === "parent-mismatch" && moved.acted.length === 0, JSON.stringify(moved));
	check("지문 없음: 발급한 적 없는 ref 는 첫 줄이 그대로인 StaleRef 로 실패하고 사유를 붙인다", !unknown.ok && (unknown.error?.message ?? "").startsWith("StaleRef: e99999 expired") && /reacquire refused \(no-fingerprint\)/.test(unknown.error?.message ?? ""), JSON.stringify(unknown));
	const unreadOut = (unread.payload?.returnValue ?? {}) as ActionOut;
	check("readback 실패는 전달된 행동을 오류로 바꾸지 않고 unverified/reobserve 로 남긴다", unread.ok && unreadOut.status === "unverified" && unreadOut.suggestedNext === "reobserve", JSON.stringify(unread));
	check("호환: 창 drag 는 표준 행동 결과를 돌려준다(delivered 는 unverified)", dragPlain.ok && (dragPlain.payload?.returnValue as ActionOut | undefined)?.action === "drag" && (dragPlain.payload?.returnValue as ActionOut | undefined)?.status === "unverified", JSON.stringify(dragPlain));
	if (!modernNative) console.log("  (이 판의 native drag 는 선택 결과를 돌려주지 않는다: 선택 검사는 세지 않는다)");
	else {
		// 포크 19.4.11(649c9a862 "drag returns its selection"): 선택으로 끝난 drag 는 upstream 처럼 선택 자체를 돌려준다.
		const dragValue = dragSelected.payload?.returnValue as { start?: number; length?: number; text?: string } | undefined;
		check("18.18.2: native drag 의 선택은 버려지지 않고 선택 자체로 돌아온다",
			dragSelected.ok && dragValue?.text === "hello" && dragValue.start === 0 && dragValue.length === 5, JSON.stringify(dragSelected));
	}
	check("호환: perform(action) 은 요소 ref 와 받은 이름 그대로 native 에 닿는다", performPlain.ok && performedNames.length === 1 && performedNames[0] === "press", JSON.stringify({ performPlain, performedNames }));
	if (!modernNative) console.log("  (이 판은 AXraise 철자를 같은 raise 로 보지 않는다: 철자 검사는 세지 않는다)");
	else check("18.18.2: refuse 설정은 raise 의 어떤 철자도 보내기 전에 막는다", (performRefused.payload?.returnValue as Refused | undefined)?.ok === false && (performRefused.payload?.returnValue as Refused | undefined)?.message.includes(`computer.${setting}`) === true && performed.length === performedBefore + 1, JSON.stringify(performRefused));
	for (const { mode, focused, result, routes } of modeRuns) {
		const windowTakeover = mode === "always" || (mode === "foreground" && focused);
		const elementTakeover = mode === "always";
		const action = result.payload?.returnValue as ActionOut | undefined;
		check(`19.1.1: ${mode}, focused=${focused}, selects native window and element routes`,
			result.ok && action?.status === "unverified" && action.evidence?.includes(windowTakeover ? "via the takeover route" : "via the background route") === true &&
				routes.length === 2 && routes[0]?.target === "window" && routes[0].takeover === windowTakeover &&
				routes[1]?.target === "element" && routes[1].takeover === elementTakeover,
			JSON.stringify({ result, routes }));
	}
	if (modernTakeover) {
		const rejected = modelTakeover?.payload?.returnValue as Refused | undefined;
		check("19.1.1: always refuses a model-supplied takeover option before native input",
			rejected?.ok === false && rejected.message.includes('computer.takeover setting is "always"') && explicitInputCount === 0,
			JSON.stringify({ modelTakeover, explicitInputCount }));
	}
}

console.log("\n[31] async-result 자동 전달 — schema 없는 실패도 그 실행의 실제 terminal status 를 싣는다");
// 이슈 #5: wait·read proc:// 는 snapshotJobs 로 status 를 싣지만 자동 결과 details.jobs[] 에는 없어서, structured output 없이
// 실패한 Maker(격리 준비 실패의 TaskJobError 등)를 consumer 가 completed 로 읽었다. 실제 manager 가 정산·전달한 entry 로 본다.
{
	const { AsyncJobError } = await import(`${CORE}/async/job-manager.ts`);
	const { buildAsyncResultBatchMessage } = await import(`${CORE}/session/async-job-delivery.ts`);
	const manager = new AsyncJobManager({});
	const delivered: Array<{ jobId: string; text: string; job: unknown }> = [];
	manager.registerDeliverySink("M31", (jobId: string, text: string, job: unknown) => {
		delivered.push({ jobId, text, job });
	});
	manager.register("task", "Failed", async () => {
		throw new AsyncJobError("Isolated task execution requires a git repository");
	}, { id: "job-failed", ownerId: "M31", agentId: "agent-failed" });
	manager.register("task", "Schema", async () => {
		throw new AsyncJobError("subagent failed after yield", { source: "yield", mode: "strict", status: "valid", data: { revision: "r1" } });
	}, { id: "job-schema", ownerId: "M31", agentId: "agent-schema" });
	manager.register("task", "Done", async () => "done", { id: "job-done", ownerId: "M31", agentId: "agent-done" });
	await Promise.all(manager.getAllJobs().map((job: { promise: Promise<unknown> }) => job.promise));
	await manager.drainDeliveries({ timeoutMs: 2_000 });
	const message = buildAsyncResultBatchMessage(delivered.map(entry => ({ jobId: entry.jobId, result: entry.text, job: entry.job, durationMs: 1, epoch: 0 })));
	const jobs = new Map((message?.details.jobs ?? []).map((job: { jobId: string }) => [job.jobId, job as { status?: string; schema?: unknown }]));
	check("structured 없는 실패 task 는 status=failed 로 전달된다", jobs.get("job-failed")?.status === "failed" && jobs.get("job-failed")?.schema === undefined, JSON.stringify(message?.details));
	check("schema-valid payload 뒤의 운영 실패도 status=failed 다", jobs.get("job-schema")?.status === "failed" && jobs.get("job-schema")?.schema !== undefined, JSON.stringify(jobs.get("job-schema")));
	check("정상 완료는 status=completed 다", jobs.get("job-done")?.status === "completed", JSON.stringify(jobs.get("job-done")));
	check("job row 없는 entry 는 status 를 지어내지 않는다", buildAsyncResultBatchMessage([{ jobId: "gone", result: "x", job: undefined, durationMs: 1, epoch: 0 }])?.details.jobs[0]?.status === undefined);
	manager.cancelAll();
}

console.log("\n[32] extension async job snapshot — options 를 끝까지 전달하고 jobIds 는 recent 창과 무관한 exact row 를 준다");
// 이슈 #10: ExtensionContext·runner·sdk adapter 가 인자를 버려 extension 은 기본 recent 5개만 봤고, 같은 owner 의 더 최근 job 5개에
// 밀린 취소 실행의 종료(cancelled·endTime)를 확인할 수 없었다. 실제 createAgentSession 의 extension context 로 본다.
{
	const { session } = await csCreateAgentSession({ ...csSessionOptions("anthropic"), agentId: "M32" });
	const manager = session.asyncJobManager;
	check("session 은 자기 async job manager 를 가진다", manager !== undefined);
	if (manager) {
		const settle = (id: string, ownerId: string) =>
			manager.register("task", id, async ({ signal }: { signal: AbortSignal }) => {
				if (id === "alpha") await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
				return "done";
			}, { id, ownerId, agentId: `agent-${id}` });
		settle("alpha", "M32");
		await Bun.sleep(5);
		manager.cancel("alpha");
		await manager.getJob("alpha")?.promise;
		for (const index of [0, 1, 2, 3, 4]) {
			await Bun.sleep(2);
			settle(`newer-${index}`, "M32");
		}
		settle("foreign", "Other");
		await Promise.all(manager.getAllJobs().map((job: { promise: Promise<unknown> }) => job.promise));
		const ctx = session.extensionRunner?.createContext();
		const plain = ctx?.getAsyncJobSnapshot();
		check(
			"옵션 없는 snapshot 은 기본 recent 5개·jobs 없음 그대로이고 취소 실행은 창 밖이다",
			plain?.recent.length === 5 && plain.jobs === undefined && !plain.recent.some((job: { id: string }) => job.id === "alpha"),
			JSON.stringify(plain?.recent.map((job: { id: string }) => job.id)),
		);
		check("extension context 의 recentLimit 이 session 까지 전달된다", ctx?.getAsyncJobSnapshot({ recentLimit: 6 })?.recent.length === 6);
		const exact = ctx?.getAsyncJobSnapshot({ jobIds: ["alpha", "foreign", "missing"] });
		const alpha = manager.getJob("alpha");
		check(
			"jobIds 는 이 owner 의 exact row 만 준다(다른 owner·없는 id 는 빠진다)",
			exact?.jobs?.length === 1 && exact.jobs[0]?.id === "alpha" && exact.recent.length === 5,
			JSON.stringify(exact?.jobs),
		);
		check(
			"exact row 는 그 실행의 cancelled·startTime·endTime 을 싣는다",
			exact?.jobs?.[0]?.status === "cancelled" && exact.jobs[0]?.startTime === alpha?.startTime && typeof exact.jobs[0]?.endTime === "number" && exact.jobs[0]?.endTime === alpha?.endTime,
			JSON.stringify(exact?.jobs?.[0]),
		);
		// 18.11.1(#15854)은 같은 owner scope 위에 job tree 를 더했다. exact jobIds 조회와 upstream tree 가 한 세션에서 같은 owner 경계를 보는지
		// 본다(공개 이슈 #29 의 anchor 이동이 이 경로를 깨지 않았다는 증거). tree API 가 없는 이전 core 에서는 건너뛴다.
		if (typeof session.getAsyncJobTree === "function") {
			const tree = session.getAsyncJobTree();
			const treeRows: Array<{ id: string; status: string }> = tree ? [...tree.running, ...tree.recent] : [];
			check(
				"upstream job tree 는 이 owner 의 job 만 싣고(foreign 제외) 취소 실행도 exact row 와 같은 상태로 보인다",
				tree?.rootId === "M32" && treeRows.some(job => job.id === "alpha" && job.status === "cancelled") && !treeRows.some(job => job.id === "foreign"),
				JSON.stringify({ rootId: tree?.rootId, ids: treeRows.map(job => job.id) }),
			);
		}
	}
	await session.dispose();
}

// 2026-10-04 실측: Maker 가 async job 을 띄우고 턴을 끝낸 뒤 idle TTL 이 지나자 park() 가 세션을 dispose 해
// job 완료 알림과 남은 작업이 사라졌다. 진짜 AgentRegistry·AgentLifecycleManager 의 타이머 → park 경로를 태우고,
// 세션은 park 가 읽는 hasPendingParkWork·hasPendingWake·dispose 만 있는 fixture 다.
console.log("\n[33] 서브에이전트 idle TTL — 대기 중인 async 작업이 있으면 park(dispose)하지 않는다");
// 포크 19.4.11 의 park 은 세션의 hasPendingWake(스스로 다시 깨는 일)와 hasPendingParkWork(깨우지는 못해도 남은 job·전달)를 읽는다.
for (const shape of ["park-work", "pending-wake"] as const) {
	const { AgentLifecycleManager } = await import(`${CORE}/registry/agent-lifecycle.ts`);
	const lifeReg = new AgentRegistry();
	const life = new AgentLifecycleManager(lifeReg);
	let pendingWork = true;
	let disposed = 0;
	const session = {
		get hasPendingParkWork() { return shape === "park-work" && pendingWork; },
		get hasPendingWake() { return shape === "pending-wake" && pendingWork; },
		dispose: async () => { disposed += 1; },
	};
	const ref = lifeReg.register({ id: "Worker", displayName: "Worker", kind: "sub", parentId: MAIN_AGENT_ID, status: "idle", session });
	const ttl = 30;
	life.adopt("Worker", { idleTtlMs: ttl }, ref);
	await Bun.sleep(ttl * 4);
	check("async 작업이 남은 세션은 TTL 뒤에도 idle 이고 dispose 되지 않는다", ref.status === "idle" && ref.session === session && disposed === 0, `status=${ref.status} disposed=${disposed}`);
	pendingWork = false;
	await Bun.sleep(ttl * 4);
	check("작업이 끝나면 다음 TTL 에 parked 가 되고 dispose 된다", ref.status === "parked" && !ref.session && disposed === 1, `status=${ref.status} disposed=${disposed}`);
	await life.dispose();
}

// 18.18.2: a process-wide lifecycle teardown cuts a running agent off with a process-exit reason (so `omp --restore` can go on
// with it); a root-scoped teardown (one CUELO session closing) keeps stopping its own children as before and never touches
// another root's agents. Real AgentRegistry and AgentLifecycleManager; the sessions are fixtures that record dispose().
console.log("\n[33b] 수명주기 dispose — root 범위 정리는 남의 root 를 건드리지 않고, 프로세스 전체 정리만 실행 중 agent 를 process-exit 로 끊는다");
{
	const { AgentLifecycleManager } = await import(`${CORE}/registry/agent-lifecycle.ts`);
	const modernLifecycle = (await Bun.file(`${CORE}/registry/agent-lifecycle.ts`).text()).includes("AgentReleaseOptions");
	const reg = new AgentRegistry();
	const life = new AgentLifecycleManager(reg);
	const disposeCalls = new Map<string, unknown[]>();
	const worker = (id: string, parentId: string) => {
		const session = { hasPendingAsyncWork: () => false, dispose: async (options?: unknown) => { disposeCalls.set(id, [...(disposeCalls.get(id) ?? []), options]); } };
		const ref = reg.register({ id, displayName: id, kind: "sub", parentId, status: "running", session });
		life.adopt(id, { idleTtlMs: 600_000 }, ref);
		return ref;
	};
	const rootA = reg.register({ id: "RootA", displayName: "RootA", kind: "main", status: "idle", session: { dispose: async () => {} } });
	reg.register({ id: "RootB", displayName: "RootB", kind: "main", status: "idle", session: { dispose: async () => {} } });
	worker("ChildA", "RootA");
	worker("ChildB", "RootB");
	await life.dispose(undefined, rootA);
	check("root 범위 정리는 그 root 의 running 자식만 dispose 하고 옵션 없이 멈춘다", disposeCalls.get("ChildA")?.length === 1 && disposeCalls.get("ChildA")?.[0] === undefined, JSON.stringify([...disposeCalls]));
	check("root 범위 정리는 다른 root 의 자식을 건드리지 않는다", !disposeCalls.has("ChildB"), JSON.stringify([...disposeCalls]));
	await life.dispose();
	const cut = disposeCalls.get("ChildB")?.[0] as { reason?: unknown } | undefined;
	if (!modernLifecycle) check("옛 판: 프로세스 전체 정리는 옵션 없이 dispose 한다", disposeCalls.get("ChildB")?.length === 1 && cut === undefined, JSON.stringify([...disposeCalls]));
	else check("18.18.2: 프로세스 전체 정리는 running agent 를 process-exit 이유로 끊는다", disposeCalls.get("ChildB")?.length === 1 && cut?.reason !== undefined, JSON.stringify([...disposeCalls]));
}

// 2026-10-16 Codex 라이브 v3 목소리: core 의 v1 목록만으로는 `live.voice: haetsal` 이 거절돼 CUELO 통화가 늘 기본 `sol` 로 돌았다.
// 동적 import 는 파일 머리의 예외와 같다(실행 시점에 고른 대상 SDK 사본을 읽어야 한다).
console.log("\n[34] live.voice — Codex v3 목소리(haetsal·hanul 등)를 받고, 목록 밖 값은 계속 거절한다");
{
	const { cfgLiveVoice } = await import(`${CORE}/live/settings.ts`);
	const { DEFAULT_LIVE_VOICE, LIVE_VOICE_OPTIONS } = await import(`${CORE}/live/voices.ts`);
	// 18.22.1: live.voice became a free string; the list is still offered as suggestions.
	const voicesSource = await Bun.file(`${CORE}/live/voices.ts`).text();
	const freeVoice = !voicesSource.includes("LIVE_VOICE_VALUES");
	const upstreamV3 = voicesSource.includes('{ value: "marin", label: "Marin" }');
	const values = LIVE_VOICE_OPTIONS.map(({ value }: { value: string }) => value);
	const v1 = ["arbor", "breeze", "cove", "ember", "juniper", "maple", "sol", "spruce", "vale"];
	const v3Only = ["aube", "bubbie", "haetsal", "hanul", "himari", "leher", "miko", "neer", "porto", "rindo", "rio", "rivage", "selva", "sonna", "tinta", "viola"];
	const expected = upstreamV3 ? [...v1, ...v3Only, "marin"].sort() : [...v1, ...v3Only];
	check("버전별 목소리 목록과 기본값 sol 을 유지한다",
		DEFAULT_LIVE_VOICE === "sol" && JSON.stringify(values) === JSON.stringify(expected), JSON.stringify(values));
	check("haetsal·hanul 의 한국어 표기를 유지한다",
		LIVE_VOICE_OPTIONS.find(({ value }: { value: string }) => value === "haetsal")?.label === "Haetsal (햇살)" &&
		LIVE_VOICE_OPTIONS.find(({ value }: { value: string }) => value === "hanul")?.label === "Hanul (하늘)");
	check("live.voice 는 haetsal·hanul 을 포함한 v3 값을 모두 받는다", [...v1, ...v3Only].every(value => cfgLiveVoice.accepts(value)));
	check("live.voice 는 haetsal 을 텍스트로도 받는다", cfgLiveVoice.parse("haetsal") === "haetsal");
	if (!freeVoice) {
		let rejected = 0;
		for (const bad of ["nova", "Haetsal", "marin", ""]) {
			if (!cfgLiveVoice.accepts(bad)) rejected += 1;
		}
		let parseRejected = false;
		try {
			cfgLiveVoice.parse("nova");
		} catch {
			parseRejected = true;
		}
		check("옛 판: 목록 밖 값(nova·대문자 Haetsal·v2 marin·빈 값)은 계속 거절한다", rejected === 4 && parseRejected, `rejected=${rejected} parse=${parseRejected}`);
	}
}

// 2026-10-26 실사고: CUELO 재시작 직후 root 세션 여럿이 함께 떴고, 옛 claim(이름 확인 → 수 초 뒤 register 덮어쓰기)이 모두에게
// `Main` 을 줬다. 나중 register 가 앞 root 의 ref 를 지워 실제 dispatcher 는 registry 에 없이 `Main` 으로 돌았다(history:// 의
// Main 은 다른 세션). 그 자식의 `write agent://Main`·broadcast 는 다른 root 로 갔고, 다른 root 자식의 `Main` 메시지는 dispatcher 의
// wait 가 받았다(IrcBus waiter·mailbox 가 id 키). 실제 createAgentSession 을 같은 tick 에 띄워 그 경로를 탄다. 모델 호출은 없다.
console.log("\n[35] 재시작 뒤 root 동시 기동 — root 마다 자기 id, `Main`·wait·broadcast·복원 child 가 남의 root 로 새지 않는다");
{
	const { ensurePersistedRoster } = await import(`${CORE}/registry/persisted-agents.ts`);
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	const reg35 = AgentRegistry.global();
	const bus35 = IrcBus.global();
	type RootSession = { getAgentId(): string; sessionFile?: string; dispose(): Promise<void>; deliverIrcMessage: unknown };
	const open = async (cwd: string): Promise<RootSession> => (await csCreateAgentSession({ ...csSessionOptions("anthropic"), cwd })).session;
	const inbox = new Map<RootSession, string[]>();
	const record = (root: RootSession): RootSession => {
		inbox.set(root, []);
		root.deliverIrcMessage = async (m: { body: string }) => {
			inbox.get(root)!.push(m.body);
			return "injected";
		};
		return root;
	};
	const otherCwd = csMkdtemp(csJoin(fixtureRoot, "omp-root-other-cwd-"));
	// 같은 cwd 둘 + 다른 cwd 하나를 같은 tick 에 띄운다(재시작 직후 재개 순서).
	const started = await Promise.allSettled([open(csCwd), open(csCwd), open(otherCwd)]);
	const roots = started.flatMap(r => (r.status === "fulfilled" ? [record(r.value)] : []));
	const startErrors = started.flatMap(r => (r.status === "rejected" ? [r.reason instanceof Error ? r.reason.message : String(r.reason)] : []));
	const ids = roots.map(root => root.getAgentId());
	check("동시에 뜬 root 셋이 모두 기동한다", roots.length === 3, startErrors.join(" | ").slice(0, 200));
	check("root id 가 서로 다르다", new Set(ids).size === ids.length, JSON.stringify(ids));
	check(
		"각 root 의 id 가 registry 에서 그 root 자신을 가리킨다",
		roots.every(root => reg35.get(root.getAgentId())?.session === root),
		JSON.stringify(roots.map(root => [root.getAgentId(), reg35.get(root.getAgentId())?.session === root])),
	);

	// executor 처럼 자식의 parentId 는 부모 세션의 getAgentId() 다.
	const kids = roots.map((root, i) => {
		const kid = new RoundTripSession(`Kid35-${i}`);
		reg35.register({ id: kid.id, displayName: "sub", kind: "sub", parentId: root.getAgentId(), session: kid as never });
		return kid;
	});
	for (const [i, kid] of kids.entries()) await executeSend({ registry: reg35, senderId: kid.id }, { to: "Main", message: `to-main-${i}` });
	check(
		"(1) 자식의 `Main` 은 자기 root 만 받는다",
		roots.every((root, i) => JSON.stringify(inbox.get(root)) === JSON.stringify([`to-main-${i}`])),
		JSON.stringify(roots.map(root => inbox.get(root))),
	);

	if (roots.length === 3) {
		const [rootA, rootB, rootC] = roots as [RootSession, RootSession, RootSession];
		const [kidA, kidB] = kids as [RoundTripSession, RoundTripSession];
		for (const root of roots) inbox.get(root)!.length = 0;
		// (2) wait 자리: B 가 기다리는 중에 A 자식이 `Main` 에게 보내면 B 의 wait 가 아니라 A 가 받는다.
		const waitB = bus35.wait(rootB.getAgentId(), {}, 300, undefined, { drainPending: false });
		await executeSend({ registry: reg35, senderId: kidA.id }, { to: "Main", message: "A-child-question" });
		const caughtByB = await waitB;
		check("(2) 남의 root 자식 메시지가 이 root 의 wait 를 깨우지 않는다", caughtByB === null, JSON.stringify(caughtByB?.body));
		check("(2) 그 메시지는 자기 root 가 받는다", JSON.stringify(inbox.get(rootA)) === JSON.stringify(["A-child-question"]), JSON.stringify(inbox.get(rootA)));

		// (3) broadcast 는 자기 트리만, 등록 없는 호출자의 broadcast 는 아무에게도 가지 않는다. 18.17.0 부터 subagent broadcast 는
		// 거부되므로(아무에게도 닿지 않는다) 그 판에서는 root B 가 보낸다.
		for (const root of roots) inbox.get(root)!.length = 0;
		const kidsBefore = kids.map(kid => kid.received.length);
		const kidBroadcast = JSON.stringify((await executeSend({ registry: reg35, senderId: kidB.id }, { to: "all", message: "B-broadcast" })).content);
		const mainOnly = kidBroadcast.includes("Only the main agent can broadcast");
		if (mainOnly) {
			check(
				"(3) subagent broadcast 는 거부되고 아무에게도 닿지 않는다",
				roots.every(root => inbox.get(root)!.length === 0) && kids.every((kid, i) => kid.received.length === kidsBefore[i]),
				kidBroadcast.slice(0, 160),
			);
			await executeSend({ registry: reg35, senderId: rootB.getAgentId() }, { to: "all", message: "B-broadcast" });
		}
		check(
			"(3) broadcast 는 자기 트리에 닿고 남의 root·자식에는 닿지 않는다",
			(mainOnly
				? kidB.received.length === kidsBefore[1]! + 1 && inbox.get(rootB)!.length === 0
				: JSON.stringify(inbox.get(rootB)) === JSON.stringify(["B-broadcast"])) &&
				inbox.get(rootA)!.length === 0 &&
				inbox.get(rootC)!.length === 0 &&
				kids[0]!.received.length === kidsBefore[0] &&
				kids[2]!.received.length === kidsBefore[2],
			JSON.stringify({ a: inbox.get(rootA), b: inbox.get(rootB), c: inbox.get(rootC), kidB: kidB.received.length - kidsBefore[1]! }),
		);
		await executeSend({ registry: reg35, senderId: "Ghost35" }, { to: "all", message: "ghost-broadcast" });
		check(
			"(3) registry 에 없는 호출자는 남의 root 를 보지 못한다(전역 목록 fallback 없음)",
			reg35.listVisibleTo("Ghost35").length === 0 && roots.every(root => !inbox.get(root)!.includes("ghost-broadcast")),
			JSON.stringify(reg35.listVisibleTo("Ghost35").map(ref => ref.id)),
		);

		// (4) 같은 root 안의 손자·형제는 그대로 통한다.
		const grandB = new RoundTripSession("Grand35-B");
		reg35.register({ id: grandB.id, displayName: "sub", kind: "sub", parentId: kidB.id, session: grandB as never });
		await executeSend({ registry: reg35, senderId: grandB.id }, { to: "Main", message: "grand-to-main" });
		await executeSend({ registry: reg35, senderId: grandB.id }, { to: kidB.id, message: "grand-to-parent" });
		check(
			"(4) 손자의 `Main`·부모 메시지는 같은 root 안에서 전달된다",
			inbox.get(rootB)!.includes("grand-to-main") && kidB.received.some(m => m.body === "grand-to-parent"),
			JSON.stringify({ b: inbox.get(rootB), kidB: kidB.received.map(m => m.body) }),
		);

		// (5) root 를 닫으면 lifecycle 이 그 트리(rootOf 범위)를 함께 놓으므로 id 재사용 자체는 정상이다. 그래도 사라진 root 를
		// 부모로 가리키는 ref 가 남으면(늦게 복원된 parked child 등) 새 root 는 그 id 를 받지 않고, 그 ref 의 `Main` 은 실패로 돌아온다.
		const goneId = rootA.getAgentId();
		await rootA.dispose();
		const straggler = new RoundTripSession("Straggler35");
		reg35.register({ id: straggler.id, displayName: "sub", kind: "sub", parentId: goneId, session: straggler as never });
		const rootD = record(await open(csCwd));
		const orphanSend = await executeSend({ registry: reg35, senderId: straggler.id }, { to: "Main", message: "orphan-to-main" });
		check(
			"(5) 새 root 는 남은 ref 가 부모로 가리키는 사라진 root 의 id 를 받지 않는다",
			rootD.getAgentId() !== goneId,
			`gone=${goneId} new=${rootD.getAgentId()}`,
		);
		check(
			"(5) 부모 root 가 없는 ref 의 `Main` 은 명시적 실패이고 새 root 는 받지 않는다",
			orphanSend.isError === true && !inbox.get(rootD)!.includes("orphan-to-main"),
			JSON.stringify(orphanSend.content).slice(0, 200),
		);
		const kidASend = await executeSend({ registry: reg35, senderId: kidA.id }, { to: "Main", message: "released-kid-to-main" });
		check(
			"(5) 닫힌 root 와 함께 놓인 자식의 `Main` 도 새 root 로 가지 않는다",
			kidASend.isError === true && !inbox.get(rootD)!.includes("released-kid-to-main"),
			JSON.stringify(kidASend.content).slice(0, 200),
		);

		// (6) 재개 순서: `Main` 이 아닌 root 의 디스크 child 를 복원하면 그 root 아래로 들어간다(상수 `Main` 아래가 아니다).
		const owner = [rootB, rootC, rootD].find(root => root.getAgentId() !== MAIN_AGENT_ID && typeof root.sessionFile === "string");
		if (!owner) {
			check("(6) `Main` 이 아닌 root 와 그 세션 파일이 있다", false, JSON.stringify([rootB, rootC, rootD].map(root => [root.getAgentId(), root.sessionFile])));
		} else {
			const ownerFile = owner.sessionFile!;
			const childDir = ownerFile.slice(0, -".jsonl".length);
			mkdirSync(childDir, { recursive: true });
			const stamp = new Date().toISOString();
			await Bun.write(
				join(childDir, "Restored35.jsonl"),
				`${JSON.stringify({ type: "session", timestamp: stamp })}\n${JSON.stringify({ type: "session_init", timestamp: stamp, task: "restored child" })}\n`,
			);
			await ensurePersistedRoster(reg35, ownerFile);
			const restored = reg35.get("Restored35");
			check(
				"(6) 복원한 child 는 자기 transcript 를 가진 root 아래로 들어간다",
				restored?.parentId === owner.getAgentId() && reg35.rootOf("Restored35") === owner.getAgentId(),
				`owner=${owner.getAgentId()} parent=${restored?.parentId}`,
			);
		}
		await Promise.allSettled([rootB, rootC, rootD].map(root => root.dispose()));
	}
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
}

console.log("\n[36] root 경계 읽기 — history://·agent://·proc:// 는 자기 root 트리만 보고, 복원 advisor·힌트 없는 roster 갱신은 남의 root 를 고르지 않는다");
// 한 프로세스의 top-level 둘(`Main`=A, `Main#2`=B)과 각자의 디스크 트리. 호출자 신원은 도구 세션의 getAgentId 다(write agent://·proc:// 와 같다).
{
	AgentRegistry.resetGlobalForTests();
	const reg36 = AgentRegistry.global();
	const { HistoryProtocolHandler } = await import(`${CORE}/internal-urls/history-protocol.ts`);
	const { AgentProtocolHandler } = await import(`${CORE}/internal-urls/agent-protocol.ts`);
	const { ProcProtocolHandler } = await import(`${CORE}/internal-urls/proc-protocol.ts`);
	const { parseInternalUrl } = await import(`${CORE}/internal-urls/parse.ts`);
	const { ensurePersistedRoster: ensureRoster36 } = await import(`${CORE}/registry/persisted-agents.ts`);
	const base36 = mkdtempSync(join(fixtureRoot, "root-boundary-"));
	const fileA = join(base36, "A.jsonl"), fileB = join(base36, "B.jsonl");
	const dirA = fileA.slice(0, -".jsonl".length), dirB = fileB.slice(0, -".jsonl".length);
	const transcript = async (file: string, text: string) => {
		mkdirSync(join(file, ".."), { recursive: true });
		const at = new Date().toISOString();
		await Bun.write(file, [
			{ type: "session", timestamp: at, id: "s" },
			{ type: "session_init", timestamp: at, task: text },
			{ type: "message", id: "m1", parentId: null, timestamp: at, message: { role: "user", content: text } },
		].map(entry => JSON.stringify(entry)).join("\n") + "\n");
	};
	await transcript(fileA, "A-ROOT-TEXT");
	await transcript(fileB, "B-ROOT-TEXT");
	await transcript(join(dirA, "ChildA.jsonl"), "A-CHILD-TEXT");
	await transcript(join(dirB, "KidB.jsonl"), "B-KID-TEXT");
	await transcript(join(dirA, "__advisor.jsonl"), "A-ADVISOR");
	await transcript(join(dirB, "__advisor.jsonl"), "B-ADVISOR");
	await Bun.write(join(dirA, "ChildA.md"), "A-OUTPUT\n");
	reg36.register({ id: MAIN_AGENT_ID, displayName: "Main", kind: "main", session: null, sessionFile: fileA, status: "idle" });
	reg36.register({ id: "Main#2", displayName: "Main", kind: "main", session: null, sessionFile: fileB, status: "idle" });
	await ensureRoster36(reg36, fileA);
	await ensureRoster36(reg36, fileB);
	// 두 roster 가 latch 된 뒤 생긴 transcript 는 registry 에 없고 디스크 경로로만 보인다.
	await transcript(join(dirA, "LateA.jsonl"), "A-LATE-TEXT");
	await transcript(join(dirB, "LateB.jsonl"), "B-LATE-TEXT");
	reg36.register({ id: "RunA", displayName: "sub", kind: "sub", parentId: MAIN_AGENT_ID, session: null, status: "running" });
	reg36.register({ id: "RunB", displayName: "sub", kind: "sub", parentId: "Main#2", session: null, status: "running" });

	const settings36 = createSettingsTestScope(key => (key === "launch.enabled" ? false : undefined));
	const caller = (id: string | null, sessionFile?: string) => ({
		sessionFile,
		agentRegistry: reg36,
		session: { getAgentId: () => id, agentRegistry: reg36, settings: settings36 } as never,
	});
	const kidB = caller("KidB", join(dirB, "KidB.jsonl"));
	const ghost = caller("Ghost36");
	const history = new HistoryProtocolHandler();
	const agent = new AgentProtocolHandler();
	const read = async (handler: { resolve(url: unknown, context?: unknown): Promise<{ content: string }> }, url: string, context?: unknown) => {
		try {
			return (await handler.resolve(parseInternalUrl(url), context)).content;
		} catch (error) {
			return `ERROR ${error instanceof Error ? error.message : String(error)}`;
		}
	};
	const rows = (index: string) => [...index.matchAll(/^\| ([^|]+?) \|/gm)].map(match => match[1]).filter(id => id !== "id");

	const indexB = rows(await read(history, "history://", kidB));
	check(
		"(1) history:// 목록은 호출자 root 트리(등록·디스크)만 담는다",
		["Main#2", "KidB", "LateB", "RunB"].every(id => indexB.includes(id)) &&
			![MAIN_AGENT_ID, "ChildA", "LateA", "RunA"].some(id => indexB.includes(id)),
		JSON.stringify(indexB),
	);
	const mainFromB = await read(history, "history://Main", kidB);
	check("(2) root 안의 history://Main 은 자기 root transcript 다", mainFromB.includes("B-ROOT-TEXT") && !mainFromB.includes("A-ROOT-TEXT"), mainFromB.slice(0, 200));
	const foreignChild = await read(history, "history://ChildA", kidB);
	const foreignDisk = await read(history, "history://LateA", kidB);
	check(
		"(3) 남의 root 의 등록 agent 와 디스크 transcript 는 조회되지 않는다",
		foreignChild.startsWith("ERROR Unknown agent: ChildA") &&
			foreignDisk.startsWith("ERROR Unknown agent: LateA") &&
			(foreignChild.match(/Known agents: (.*)/)?.[1].split(", ") ?? []).every(id => indexB.includes(id)),
		`${foreignChild.slice(0, 160)} / ${foreignDisk.slice(0, 80)}`,
	);
	check("(4) 자기 root 의 디스크 전용 transcript 는 그대로 읽힌다", (await read(history, "history://LateB", kidB)).includes("B-LATE-TEXT"));
	const ghostIndex = rows(await read(history, "history://", ghost));
	const ghostMain = await read(history, "history://Main", ghost);
	check(
		"(5) registry 에 없는 호출자는 어느 root 도 보지 못하고 history://Main 은 실패한다",
		ghostIndex.length === 0 && ghostMain.startsWith("ERROR Unknown agent: Main"),
		`${JSON.stringify(ghostIndex)} / ${ghostMain.slice(0, 120)}`,
	);
	const anonymous = rows(await read(history, "history://", { agentRegistry: reg36 }));
	check("(6) 도구 세션 신원이 없는 읽기는 프로세스 전체 목록을 유지한다", [MAIN_AGENT_ID, "Main#2", "ChildA", "KidB"].every(id => anonymous.includes(id)), JSON.stringify(anonymous));

	const agentMain = await read(agent, "agent://Main", kidB);
	check("(7) root 안의 agent://Main 진행 상황은 자기 root 것이다", agentMain.includes("Main#2"), agentMain.slice(0, 200));
	const agentForeign = await read(agent, "agent://ChildA", kidB);
	check(
		"(7) 남의 root 의 출력·진행은 읽히지 않고, 아는 id 목록에도 남의 root 가 없다",
		agentForeign.startsWith("ERROR") && !agentForeign.includes("A-OUTPUT") && !agentForeign.includes("RunA"),
		agentForeign.slice(0, 240),
	);
	// 파일 없는 도구 세션(registry 에도 없음)은 root transcript 가 없어도 다른 root 트리의 출력을 읽지 못하고, 자기 임시 lease 출력은 읽는다.
	const { registerArtifactsDir } = await import(`${CORE}/internal-urls/registry-helpers.ts`);
	const leaseDir = mkdtempSync(join(fixtureRoot, "lease-"));
	await Bun.write(join(leaseDir, "TempOut.md"), "TEMP-OUTPUT\n");
	// 포크 19.4.11(649c9a862 "unsaved roots read only artifact leases registered to their own registry and root")부터
	// lease 는 등록한 세션의 root 에 묶인다. 그 전 코어는 둘째 인자를 받지 않는다.
	const dropLease = registerArtifactsDir(leaseDir, ghost.session);
	const ghostForeign = await read(agent, "agent://ChildA", ghost);
	const ghostOwn = await read(agent, "agent://TempOut", ghost);
	dropLease();
	check(
		"(11) root transcript 없는 신원 호출자도 남의 root 출력은 못 읽고, 어느 root 에도 속하지 않은 자기 임시 출력은 읽는다",
		!ghostForeign.includes("A-OUTPUT") && ghostOwn.includes("TEMP-OUTPUT"),
		`${ghostForeign.slice(0, 160)} / ${ghostOwn.slice(0, 80)}`,
	);
	{
		const dropForeignLease = registerArtifactsDir(leaseDir, kidB.session);
		const ghostOther = await read(agent, "agent://TempOut", ghost);
		dropForeignLease();
		check("(11) 다른 root 의 세션이 등록한 임시 출력은 root transcript 없는 호출자에게 보이지 않는다", !ghostOther.includes("TEMP-OUTPUT"), ghostOther.slice(0, 120));
	}

	const proc = new ProcProtocolHandler();
	const procB = await read(proc, "proc://", kidB);
	const procGhost = await read(proc, "proc://", ghost);
	check(
		"(8) proc:// 의 실행 중 agent 는 호출자 root 것만 보이고, registry 에 없는 호출자에게는 없다",
		procB.includes("RunB") && !procB.includes("RunA") && !procGhost.includes("RunA") && !procGhost.includes("RunB"),
		`${procB.slice(0, 200)} / ${procGhost.slice(0, 120)}`,
	);

	const advisorA = reg36.get(`${MAIN_AGENT_ID}/advisor`);
	const advisorB = reg36.get("Main#2/advisor");
	check(
		"(9) 두 root 의 복원 advisor 는 각자 root 아래에 남고 서로를 덮지 않는다",
		advisorA?.sessionFile === join(dirA, "__advisor.jsonl") && advisorB?.parentId === "Main#2" && advisorB?.sessionFile === join(dirB, "__advisor.jsonl"),
		JSON.stringify([advisorA?.sessionFile, advisorB?.parentId, advisorB?.sessionFile]),
	);
	const hintless = await ensureRoster36(reg36, undefined);
	check("(10) 힌트 없는 roster 갱신은 `Main` 을 잡은 남의 root 를 고르지 않는다", hintless === undefined, String(hintless));
	AgentRegistry.resetGlobalForTests();
}

// 18.13.2 이식(공개 이슈 #54): 순정에서 앵커를 잃어 후보를 새로 만든 항목 중 다른 곳에서 행동으로 지키지 않던 둘.
//  (1) workflowz 알림의 completion 줄이 py/js 분기 템플릿이 되어도 우리 `effort` 안내가 두 언어와 합본에 모두 보인다.
//  (2) 스킬이 아닌 규칙 이름을 skill:// 로 읽으면 `read rule://<name>` 안내가 붙는다(skill-protocol import 후보가 getActiveRules 를 계속 들여온다).
{
	const { renderWorkflowNotice } = await import(`${CORE}/modes/magic-keywords.ts`);
	const completionLine = (flags: { py: boolean; js: boolean }): string => {
		const text: string = renderWorkflowNotice({ taskBatch: true, scoutAvailable: false, evalTools: false, freshAgents: false, ...flags });
		return text.split("\n").find(line => line.includes("`CompletionHandle`")) ?? "";
	};
	const py = completionLine({ py: true, js: false });
	check("(11) Python 전용 workflowz 알림은 completion(..., effort=None) 을 보인다", py.includes("effort=None)") && py.includes("`effort` pins"), py);
	const js = completionLine({ py: false, js: true });
	check("(11) JS 전용 workflowz 알림은 completion(prompt, { ..., effort? }) 을 보인다", js.includes("effort? })") && js.includes("`effort` pins") && !js.includes("effort=None"), js);
	const both = completionLine({ py: true, js: true });
	check("(11) 두 언어 workflowz 알림은 py 서명과 합본 JS 서명 모두에 effort 를 보인다", both.includes("effort=None)") && both.includes("{ model, system, schema, effort }"), both);

	const { SkillProtocolHandler } = await import(`${CORE}/internal-urls/skill-protocol.ts`);
	const { parseInternalUrl } = await import(`${CORE}/internal-urls/parse.ts`);
	const { setActiveRules, resetActiveRulesForTests } = await import(`${CORE}/capability/rule.ts`);
	setActiveRules([{ name: "deploy-ops", path: "/rules/deploy-ops.md", content: "rule body", _source: {} } as never]);
	const skillHandler = new SkillProtocolHandler();
	const skillFailure = async (name: string): Promise<string> => {
		try {
			await skillHandler.resolve(parseInternalUrl(`skill://${name}`), { skills: [] } as never);
			return "resolved";
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	};
	const ruleName = await skillFailure("deploy-ops");
	check("(12) 규칙 이름을 skill:// 로 읽으면 rule://deploy-ops 로 안내한다", ruleName.startsWith("Unknown skill: deploy-ops") && ruleName.includes("deploy-ops is a rule, not a skill: read rule://deploy-ops"), ruleName);
	const unknownName = await skillFailure("no-such-name");
	check("(12) 규칙도 스킬도 아닌 이름에는 규칙 안내를 붙이지 않는다", unknownName.startsWith("Unknown skill: no-such-name") && !unknownName.includes("is a rule"), unknownName);
	resetActiveRulesForTests();
}

console.log(`\n결과: ${pass} pass, ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
