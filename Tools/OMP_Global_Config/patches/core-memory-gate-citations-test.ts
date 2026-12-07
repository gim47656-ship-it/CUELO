// 기억 주입 게이트(턴 단위 원시 dense)와 근거형 learn citations 검증. 실행:
//   OMP_CORE_PATCH_TARGET=<patched-core> bun run patches/core-memory-gate-citations-test.ts
// 게이트: 자동 첫 턴과 압축 회상은 dense 게이트를 받는다. 명시 recall 은 받지 않는다.
// citations: kind evidence(project)는 존재하는 근거 파일을 요구하고, 회상 줄에 `근거 후보:` 로 나온다.
// 동적 import 예외: core-bai-retry-test.ts 와 같다(지정한 사본만 검증). 네트워크·`~/.omp` 접근 없음(임베딩 끔·임시 폴더).
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { mnemopiParentState, settingsLike } from "./core-test-settings";
import { closeFixtureStores, fixtureStore, loadMnemopiModules } from "./core-test-mnemopi";

function resolveCore(): string {
	const env = process.env.OMP_CORE_PATCH_TARGET;
	const candidates = env
		? [env]
		: [join(homedir(), "cuelo-run/node_modules/@oh-my-pi/pi-coding-agent"), join(process.cwd(), "node_modules/@oh-my-pi/pi-coding-agent")];
	const hit = candidates.find(p => existsSync(join(p, "src/mnemopi/state.ts")));
	if (!hit) throw new Error(`core 사본을 찾지 못했다: ${candidates.join(", ")}`);
	return join(hit, "src").replace(/\\/g, "/");
}

const CORE = resolveCore();
console.log(`대상 ${CORE}`);
const stateMod = await import(`${CORE}/mnemopi/state.ts`);
const { mnemopiBackend } = await import(`${CORE}/mnemopi/backend.ts`);
const { loadMnemopiConfig } = await import(`${CORE}/mnemopi/config.ts`);
const { Settings } = await import(`${CORE}/config/settings.ts`);
const { LearnTool } = await import(`${CORE}/tools/learn.ts`);
await loadMnemopiModules(join(CORE, ".."));
const { Mnemopi } = await import(`${CORE}/../../pi-mnemopi/src/core/memory.ts`);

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

const root = mkdtempSync(join(tmpdir(), "omp-gate-citations-"));
try {
	// ── 1. 설정 ────────────────────────────────────────────────────────────────
	console.log("\n[1] mnemopi.recallDenseGate — 기본 0.80, 0 은 끔, 범위는 0~1");
	{
		const cfg = (value?: number) =>
			loadMnemopiConfig(Settings.isolated({ "memory.backend": "mnemopi", ...(value === undefined ? {} : { "mnemopi.recallDenseGate": value }) }), join(root, "agent"));
		check("기본값은 0.8 이다", cfg().recallDenseGate === 0.8, `got ${cfg().recallDenseGate}`);
		check("0 은 그대로 둔다(끔)", cfg(0).recallDenseGate === 0);
		check("범위를 넘는 값은 0~1 로 자른다", cfg(5).recallDenseGate === 1 && cfg(-1).recallDenseGate === 0);
	}

	// ── 2. 자동 첫 턴 게이트 ───────────────────────────────────────────────────
	console.log("\n[2] 자동 첫 턴 회상 — 후보의 원시 dense 최댓값이 기준 미만이면 그 턴은 기억을 싣지 않는다");
	{
		const E5 = "intfloat/multilingual-e5-large";
		const row = (id: string, dense: number | undefined) => ({ id, content: `기억 ${id}`, source: "coding-agent-learn", timestamp: "2026-10-01T00:00:00Z", score: 0.9, dense_score: dense });
		const scenario = async (dense: Array<number | undefined>, options: { gate?: number; model?: string; compaction?: boolean; explicit?: boolean } = {}) => {
			const rows = dense.map((d, i) => row(`m${i}`, d));
			const memory = { embedQuery: async () => null, recallEnhanced: async () => rows, get: () => null };
			const parentState = mnemopiParentState(stateMod, {
				autoRecall: true, autoRetain: false, recallLimit: 8, recallContextTurns: 1, recallMaxQueryChars: 2000, bank: "bank", globalBank: "bank",
				dbPath: join(root, "gate.db"), recallDenseGate: options.gate ?? 0.8, providerOptions: { embeddingModel: options.model ?? E5, debug: false },
			}, memory);
			const recorded: Array<{ customType: string; data: unknown }> = [];
			const session = {
				sessionId: "gate-child",
				settings: settingsLike({ get: (key: string) => (key === "mnemopi.injectionTokenLimit" ? 5000 : undefined) }) as never,
				getXdevToolEntries: () => [],
				sessionManager: { getEntries: () => [], getBranch: () => [], appendCustomEntry: (customType: string, data: unknown) => { recorded.push({ customType, data }); return "entry"; } },
			} as never;
			await mnemopiBackend.start({ session, settings: (session as { settings: never }).settings, agentDir: "", taskDepth: 1, parentMnemopiSessionState: parentState } as never);
			if (options.compaction || options.explicit) {
				const state = stateMod.getMnemopiSessionState(session);
				return { recorded, text: options.compaction ? await mnemopiBackend.preCompactionContext([{ role: "user", content: "압축 회상 질의" }], session.settings, session) : await state.recallForContext("명시 회상 질의"), staged: undefined as never, session };
			}
			const staged = await mnemopiBackend.beforeAgentStartPrompt(session, "배포 절차 알려줘");
			return { recorded, staged, text: staged?.context, session };
		};
		const gatedEntries = (r: { recorded: Array<{ customType: string }> }) => r.recorded.filter(entry => entry.customType === "mnemopi-recall-gated");

		const low = await scenario([0.7, 0.78, 0.5]);
		check("최댓값 0.78 < 0.80 이면 기억을 싣지 않는다", low.text === undefined, `text=${JSON.stringify(low.text)}`);
		check("건너뛴 턴은 dense 값과 기준을 세션 기록에 남긴다(주입 id 기록은 없다)",
			JSON.stringify(gatedEntries(low)) === JSON.stringify([{ customType: "mnemopi-recall-gated", data: { dense: 0.78, gate: 0.8, candidates: 3 } }]) &&
			low.recorded.every(entry => entry.customType !== "mnemopi-recall"), JSON.stringify(low.recorded));
		check("건너뛴 턴도 첫 턴 회상으로 끝난다(commit 성공, 두 번째 턴은 다시 회상하지 않는다)",
			low.staged?.commit() === true && (await mnemopiBackend.beforeAgentStartPrompt(low.session, "다음 턴")) === undefined);

		const exact = await scenario([0.8]);
		check("최댓값이 기준과 같으면 싣는다(>= 기준)", exact.text?.includes("(id: m0)") === true, `text=${JSON.stringify(exact.text)}`);
		const mixed = await scenario([0.62, 0.86, 0.5]);
		check("후보 중 하나라도 기준 이상이면 후보 전부를 싣는다(기억별 점수 컷은 바꾸지 않는다)",
			["m0", "m1", "m2"].every(id => mixed.text?.includes(`(id: ${id})`)) && gatedEntries(mixed).length === 0, `text=${JSON.stringify(mixed.text)}`);
		const off = await scenario([0.5], { gate: 0 });
		check("기준 0 이면 게이트를 끈다", off.text?.includes("(id: m0)") === true);
		const bge = await scenario([0.5], { model: "BAAI/bge-base-en-v1.5" });
		check("e5 가 아닌 임베딩은 이 기준을 쓰지 않는다(코사인 범위가 다르다)", bge.text?.includes("(id: m0)") === true);
		const noSignal = await scenario([undefined, 0]);
		check("dense 신호가 전혀 없으면(임베딩 없음) 게이트하지 않는다", noSignal.text?.includes("(id: m0)") === true, `text=${JSON.stringify(noSignal.text)}`);
		const compaction = await scenario([0.5], { compaction: true });
		check("압축 회상도 낮은 dense 후보를 싣지 않는다", compaction.text === undefined, `text=${JSON.stringify(compaction.text)}`);
		const explicit = await scenario([0.5], { explicit: true });
		check("명시 회상은 게이트를 받지 않는다", explicit.text?.includes("(id: m0)") === true);
	}

	// ── 3. 근거형 learn ────────────────────────────────────────────────────────
	console.log("\n[3] learn — project 의 kind evidence 는 실제 근거 파일을 달아야 저장되고, 회상에 근거 후보로 나온다");
	{
		const project = join(root, "project");
		mkdirSync(join(project, "doc", "history"), { recursive: true });
		Bun.spawnSync(["git", "init", "-q", project]);
		writeFileSync(join(project, ".gitignore"), "ignored.md\n");
		writeFileSync(join(project, "doc", "history", "record.md"), "# 기록\n\nRECORD: x\nDATE: 2026-10-17\nSCOPE: 배포 검증\n\n## 배포 검증 절차\n\n본문 한 줄.\n\n## 실패 원인 (2026-10-17)\n\n둘째 본문.\n");
		writeFileSync(join(project, "ignored.md"), "# ignored\n");
		writeFileSync(join(project, ".env"), "KEY=value\n");
		writeFileSync(join(root, "outside.md"), "# outside\n");
		try {
			symlinkSync(join(root, "outside.md"), join(project, "link.md"));
		} catch {
			// 심볼릭 링크를 못 만드는 환경은 그 사례만 건너뛴다.
		}
		const dir = join(root, "mem");
		mkdirSync(dir, { recursive: true });
		const config = {
			dbPath: join(dir, "m.db"), baseBank: "shared", bank: "projA", globalBank: "shared", retainBank: "projA", recallBanks: ["projA", "shared"],
			scoping: "per-project-tagged", autoRecall: true, autoRetain: false, polyphonicRecall: false, enhancedRecall: true,
			proactiveLinking: false, retainEveryNTurns: 1, recallLimit: 8, recallContextTurns: 1, recallMaxQueryChars: 800,
			injectionTokenLimit: 2000, debug: false, providerOptions: { noEmbeddings: true, debug: false }, llmMode: "none",
		};
		const session: Record<string, unknown> = {
			sessionId: "cite-session", cwd: project, sessionFile: undefined, sessionManager: { getCwd: () => project, getSessionId: () => "cite-session" },
			settings: settingsLike({ get: (k: string) => (k === "memory.backend" ? "mnemopi" : k === "autolearn.enabled" ? true : undefined) }),
		};
		const st = new stateMod.MnemopiSessionState({ sessionId: "cite-session", config, session: session as never });
		session.getMnemopiSessionState = () => st;
		stateMod.setMnemopiSessionState(session as never, st);
		const tool = new LearnTool(session as never);
		// Fixture SQL goes to a bank's file: the bank itself before 19.4.8, a main-thread store on it after. A bank never
		// written to has no rows (before 19.4.8, reading it created an empty one).
		const retain = st.getScopedRetainTarget(), global = st.getGlobalRetainTarget();
		const fixture = (target: typeof retain) => fixtureStore(target.memory, target.bank, config.providerOptions);
		const present = () => [retain, global].filter(target => target.exists?.() !== false);
		const count = () => retain.exists?.() === false ? 0 : Number((fixture(retain).conn.query("SELECT COUNT(*) n FROM working_memory").get() as { n: number }).n);
		const attempt = (args: Record<string, unknown>) => tool.execute("cite", args as never).then(
			result => ({ ok: true as const, text: String(result.content[0]?.text) }),
			(error: Error) => ({ ok: false as const, text: error.message }),
		);
		const metaOf = (id: string) => {
			for (const target of present()) {
				const found = fixture(target).conn.query("SELECT metadata_json FROM working_memory WHERE id = ?").get(id) as { metadata_json: string } | null;
				if (found) return JSON.parse(found.metadata_json);
			}
			throw new Error("memory not found: " + id);
		};
		const idOf = (text: string) => /id: ([^,)]+)/.exec(text)![1]!;
		const record = "doc/history/record.md";
		try {
			const noKind = await attempt({ memory: "배포 검증은 헬스 확인 뒤에 끝낸다" });
			check("kind 도 citations 도 없으면 거절하고 무엇을 붙일지 알려 준다",
				!noKind.ok && noKind.text.includes("kind evidence") && noKind.text.includes("citations") && noKind.text.includes("preference") && count() === 0, noKind.text);
			const bare = await attempt({ memory: "배포 검증은 헬스 확인 뒤에 끝낸다", kind: "evidence" });
			check("kind evidence 에 citations 가 없으면 거절한다", !bare.ok && bare.text.includes("at least one citation") && count() === 0, bare.text);
			const emptyList = await attempt({ memory: "배포 검증은 헬스 확인 뒤에 끝낸다", kind: "evidence", citations: [] });
			check("빈 citations 도 거절한다", !emptyList.ok && count() === 0, emptyList.text);

			const good = await attempt({ memory: "배포 검증은 헬스 확인 뒤에 끝낸다", kind: "evidence", citations: [{ path: record, anchor: "배포 검증 절차" }, { path: "doc/history/../history/record.md", anchor: "RECORD" }] });
			const goodMeta = good.ok ? metaOf(idOf(good.text)) : {};
			check("유효한 경로·절 제목 citation 은 저장하고 metadata 에 kind·citations 를 남긴다",
				good.ok && goodMeta.kind === "evidence" && JSON.stringify(goodMeta.citations) === JSON.stringify([{ path: record, anchor: "배포 검증 절차" }, { path: record, anchor: "RECORD" }]) && goodMeta.tool === "learn", JSON.stringify([good, goodMeta]));
			const inferred = await attempt({ memory: "citations 만 있어도 evidence 로 저장한다", citations: [{ path: record }] });
			check("kind 없이 citations 만 주면 evidence 로 저장한다", inferred.ok && metaOf(idOf(inferred.text)).kind === "evidence" && JSON.stringify(metaOf(idOf(inferred.text)).citations) === JSON.stringify([{ path: record }]), inferred.text);
			const dupe = await attempt({ memory: "같은 citation 은 하나로 합친다", kind: "evidence", citations: [{ path: record, anchor: "SCOPE" }, { path: `./${record}`, anchor: " SCOPE " }] });
			check("같은 경로·앵커는 한 번만 남긴다", dupe.ok && metaOf(idOf(dupe.text)).citations.length === 1, dupe.text);
			const line = await attempt({ memory: "줄 범위 앵커도 받는다", kind: "evidence", citations: [{ path: record, anchor: "6-9" }] });
			check("파일 안의 줄 범위 앵커를 받는다", line.ok, line.text);
			const heading = await attempt({ memory: "괄호가 붙은 절 제목은 앞부분만 줘도 받는다", kind: "evidence", citations: [{ path: record, anchor: "## 실패 원인" }] });
			check("'## ' 접두를 붙인 제목·제목 앞부분을 받고, 저장할 때는 접두를 뗀다", heading.ok && JSON.stringify(metaOf(idOf(heading.text)).citations) === JSON.stringify([{ path: record, anchor: "실패 원인" }]), heading.text);

			const before = count();
			const missing = await attempt({ memory: "없는 파일을 인용한다", kind: "evidence", citations: [{ path: "doc/history/none.md" }] });
			check("없는 파일은 저장 전에 거절한다", !missing.ok && missing.text.includes("does not exist") && missing.text.includes("citations[0]"), missing.text);
			const outside = await attempt({ memory: "프로젝트 밖 파일을 인용한다", kind: "evidence", citations: [{ path: "../outside.md" }] });
			check("프로젝트 밖 경로(..)는 거절한다", !outside.ok && outside.text.includes("outside the project root"), outside.text);
			const absolute = await attempt({ memory: "프로젝트 밖 절대 경로를 인용한다", kind: "evidence", citations: [{ path: join(root, "outside.md") }] });
			check("프로젝트 밖 절대 경로는 거절한다", !absolute.ok && absolute.text.includes("outside the project root"), absolute.text);
			if (existsSync(join(project, "link.md"))) {
				const link = await attempt({ memory: "밖을 가리키는 링크를 인용한다", kind: "evidence", citations: [{ path: "link.md" }] });
				check("프로젝트 밖을 가리키는 심볼릭 링크는 거절한다", !link.ok && link.text.includes("outside the project root"), link.text);
			}
			const secret = await attempt({ memory: "비밀 파일을 인용한다", kind: "evidence", citations: [{ path: ".env" }] });
			check("비밀 파일(.env)은 인용할 수 없다", !secret.ok && secret.text.includes("cannot be cited"), secret.text);
			const ignored = await attempt({ memory: "무시된 파일을 인용한다", kind: "evidence", citations: [{ path: "ignored.md" }] });
			check("git 이 무시하는 파일은 인용할 수 없다", !ignored.ok && ignored.text.includes("cannot be cited"), ignored.text);
			const directory = await attempt({ memory: "폴더를 인용한다", kind: "evidence", citations: [{ path: "doc/history" }] });
			check("폴더는 인용할 수 없다", !directory.ok && directory.text.includes("not a file"), directory.text);
			// 2026-10-17 18.11.3: 경로 오류는 절대 프로젝트 루트를 드러내지 않고 "the project root" 라고만 말한다.
			const absoluteMissing = await attempt({ memory: "프로젝트 안 없는 절대 경로를 인용한다", kind: "evidence", citations: [{ path: join(project, "doc", "history", "none.md") }] });
			check("프로젝트 안 없는 절대 경로는 거절한다", !absoluteMissing.ok && absoluteMissing.text.includes("does not exist"), absoluteMissing.text);
			const pathErrors = [missing, outside, absolute, absoluteMissing, directory];
			const roots = [root, realpathSync(root)];
			check("경로 오류는 절대 루트 경로를 보이지 않는다", pathErrors.every(result => roots.every(prefix => !result.text.includes(prefix))), pathErrors.map(result => result.text).join(" | "));
			check("경로 오류는 루트를 'the project root' 로 부른다", [missing, outside, absolute, absoluteMissing].every(result => result.text.includes("the project root")), pathErrors.map(result => result.text).join(" | "));
			// 이슈 #34: 프로젝트 안 파일의 native 읽기 오류(EACCES)도 절대 경로 대신 상대 경로와 오류 코드만 보인다.
			const locked = join(project, "doc", "history", "locked.md");
			writeFileSync(locked, "# Locked\n\n## 절\n");
			chmodSync(locked, 0o000);
			try {
				let lockedReadable = true;
				try {
					readFileSync(locked);
				} catch {
					lockedReadable = false;
				}
				// root 로 돌면 권한이 막히지 않으므로 그 사례만 건너뛴다.
				if (!lockedReadable) {
					const denied = await attempt({ memory: "읽을 수 없는 파일을 인용한다", kind: "evidence", citations: [{ path: "doc/history/locked.md", anchor: "1" }] });
					check("읽기 실패는 상대 경로와 오류 코드만 보이고 절대 경로를 보이지 않는다",
						!denied.ok && denied.text.includes('"doc/history/locked.md" could not be read (EACCES)') && roots.every(prefix => !denied.text.includes(prefix)), denied.text);
				}
			} finally {
				chmodSync(locked, 0o644);
			}
			const badAnchor = await attempt({ memory: "없는 절을 인용한다", kind: "evidence", citations: [{ path: record, anchor: "없는 절" }] });
			check("없는 앵커는 거절하고 파일의 절 제목을 알려 준다",
				!badAnchor.ok && badAnchor.text.includes("was not found in doc/history/record.md") && badAnchor.text.includes("배포 검증 절차"), badAnchor.text);
			const badRange = await attempt({ memory: "범위 밖 줄을 인용한다", kind: "evidence", citations: [{ path: record, anchor: "40-50" }] });
			check("파일 밖 줄 범위는 거절한다", !badRange.ok && badRange.text.includes("was not found"), badRange.text);
			const badField = await attempt({ memory: "없는 헤더 필드를 인용한다", kind: "evidence", citations: [{ path: record, anchor: "PATHS" }] });
			check("파일 머리에 없는 헤더 필드는 거절한다", !badField.ok, badField.text);
			const tooMany = await attempt({ memory: "너무 많이 인용한다", kind: "evidence", citations: Array.from({ length: 9 }, (_, i) => ({ path: record, anchor: `${i + 1}` })) });
			check("citations 는 8개까지다", !tooMany.ok && tooMany.text.includes("at most 8"), tooMany.text);
			check("거절된 호출은 아무것도 저장하지 않는다", count() === before, `before=${before} after=${count()}`);

			const pref = await attempt({ memory: "사용자는 답을 짧게 받기를 원한다", kind: "preference" });
			const prefMeta = pref.ok ? metaOf(idOf(pref.text)) : {};
			check("preference 는 citation 없이 저장하고 kind 만 남긴다", pref.ok && prefMeta.kind === "preference" && !("citations" in prefMeta), JSON.stringify([pref, prefMeta]));
			const hypothesis = await attempt({ memory: "아직 확인 안 된 추측이다", kind: "hypothesis" });
			check("hypothesis·procedure 도 citation 없이 저장한다", hypothesis.ok && (await attempt({ memory: "절차 메모", kind: "procedure" })).ok);
			const withPrefCite = await attempt({ memory: "preference 에 citation 을 붙여도 검증한다", kind: "preference", citations: [{ path: "doc/none.md" }] });
			check("preference 에 citation 을 주면 그것은 검증한다", !withPrefCite.ok && withPrefCite.text.includes("does not exist"), withPrefCite.text);
			const globalNoKind = await attempt({ memory: "전역 교훈은 kind 없이도 저장한다", scope: "global" });
			check("global scope 는 kind 없이 저장할 수 있다(근거 요구는 project 만)", globalNoKind.ok && !("kind" in metaOf(idOf(globalNoKind.text))), globalNoKind.text);

			// topic: 새 revision 의 kind·citations 가 이전 것을 대체한다.
			const t1 = await attempt({ memory: "topic 교훈 첫 판", topic: "cite-topic", kind: "evidence", citations: [{ path: record, anchor: "SCOPE" }] });
			const t2 = await attempt({ memory: "topic 교훈 정정판", topic: "cite-topic", kind: "evidence", citations: [{ path: record, anchor: "배포 검증 절차" }] });
			const t2Meta = t2.ok ? metaOf(idOf(t2.text)) : {};
			check("topic 정정은 같은 행의 citations 를 최신 판으로 바꾼다",
				t1.ok && t2.ok && idOf(t1.text) === idOf(t2.text) && t2Meta.revision === 2 && JSON.stringify(t2Meta.citations) === JSON.stringify([{ path: record, anchor: "배포 검증 절차" }]) && t2Meta.kind === "evidence", JSON.stringify([t1, t2, t2Meta]));
			const t3 = await attempt({ memory: "topic 교훈 근거 없는 정정", topic: "cite-topic", kind: "hypothesis" });
			const t3Meta = t3.ok ? metaOf(idOf(t3.text)) : {};
			check("topic 을 근거 없는 kind 로 정정하면 옛 citations 를 남기지 않는다", t3.ok && t3Meta.kind === "hypothesis" && !("citations" in t3Meta), JSON.stringify([t3, t3Meta]));
			const tBad = await attempt({ memory: "topic 인데 근거가 없다", topic: "cite-topic-2", kind: "evidence" });
			check("topic 이어도 evidence 는 citations 를 요구한다", !tBad.ok && count() >= 0 && tBad.text.includes("at least one citation"), tBad.text);

			// 회상: 근거 후보가 줄에 붙고, 확인 안내가 한 번만 나온다.
			const query = "배포 검증 헬스 확인 citations 근거 후보 앵커";
			const injected = String(await st.recallForContext(query));
			const goodId = idOf(good.ok ? good.text : "id: none");
			const goodLine = injected.split("\n").find(l => l.includes(`(id: ${goodId})`)) ?? "";
			check("자동 주입 줄에 근거 후보(경로#앵커)가 붙는다", /\{[^}]*근거 후보: doc\/history\/record\.md#배포 검증 절차, doc\/history\/record\.md#RECORD[^}]*\} \(id: /.test(goodLine), `line=${goodLine}\n${injected}`);
			check("근거 후보는 확인할 위치라는 안내가 블록에 한 번만 붙는다", injected.split("are where a memory says it was recorded").length === 2, injected);
			const prefText = String(await st.recallForContext("사용자는 답을 짧게 받기를 원한다 preference"));
			const prefLine = prefText.split("\n").find(l => l.includes("답을 짧게")) ?? "";
			check("citation 이 없는 기억 줄에는 근거 후보가 없다", prefLine !== "" && !prefLine.includes("근거 후보"), prefLine);
			const toolText = st.formatScopedRecallWithIds(await st.recallResultsScoped(query));
			check("recall 도구 출력도 같은 근거 후보를 보인다", toolText.includes("근거 후보: doc/history/record.md#배포 검증 절차"), toolText);
			// 증거 교훈에서 뽑힌 fact 줄도 출처 기억의 citations 를 보인다(fact 는 source_memory_id 만 가진다). 출처 기억이 같이 회상되면 fact 는 코어가 뺀다.
			const factId = "fact-cite-1";
			const factRowCols = (fixture(retain).conn.query("PRAGMA table_info(facts)").all() as Array<{ name: string }>).map(c => c.name);
			const factRow: Record<string, string | number> = { fact_id: factId, session_id: fixture(retain).beam.sessionId, subject: "배포검증", predicate: "절차", object: "FACTCITE 배포 검증 헬스 확인 절차는 기록을 따른다", timestamp: new Date().toISOString(), source_msg_id: goodId, confidence: 0.9, created_at: new Date().toISOString(), scope: "session" };
			const usable = Object.keys(factRow).filter(k => factRowCols.includes(k));
			fixture(retain).conn.query(`INSERT INTO facts (${usable.join(",")}) VALUES (${usable.map(() => "?").join(",")})`).run(...usable.map(k => factRow[k] as string | number));
			const factText = st.formatScopedRecallWithIds(await st.recallResultsScoped("FACTCITE"));
			const factLine = factText.split("\n").find(l => l.includes("FACTCITE")) ?? "";
			check("fact 줄도 출처 기억의 근거 후보를 보인다", factLine.includes("[facts]") && factLine.includes("근거 후보: doc/history/record.md#배포 검증 절차"), factLine || factText);
			const longPath = `${"d".repeat(100)}/${"f".repeat(60)}.md`;
			mkdirSync(join(project, "d".repeat(100)), { recursive: true });
			writeFileSync(join(project, longPath), "# long\n");
			const many = await attempt({ memory: "여러 근거 후보 표시는 세 개까지다 긴경로", kind: "evidence", citations: [{ path: record, anchor: "1" }, { path: record, anchor: "2" }, { path: record, anchor: "3" }, { path: record, anchor: "4" }, { path: longPath }] });
			const manyText = String(await st.recallForContext("여러 근거 후보 표시는 세 개까지다 긴경로"));
			check("근거 후보는 세 개까지 보이고 나머지는 건수로 줄인다", many.ok && manyText.includes("외 2건") && manyText.includes("#3") && !manyText.includes("#4"), manyText);

			// 비밀 형태 citation(#32): 합성 토큰은 실행 중에 조립한다. 저장 전에 거절되고 어떤 오류도 값을 되풀이하지 않는다.
			const synthetic = "gh" + "p_" + "1".repeat(36);
			writeFileSync(join(project, "secret-heading.md"), `# 제목\n\n## ${synthetic}\n\n본문.\n`);
			const secretNamed = `note-${synthetic}.md`;
			writeFileSync(join(project, secretNamed), "# 제목\n\n## 정상 절\n");
			const dump = () => JSON.stringify([retain, global].map(t => t.exists?.() === false ? [[], []] : [fixture(t).conn.query("SELECT * FROM working_memory ORDER BY id").all(), fixture(t).conn.query("SELECT * FROM memory_embeddings ORDER BY memory_id").all()]));
			const secretCases: Array<[string, Record<string, unknown>]> = [
				["존재하는 절 제목이 비밀 형태인 anchor", { path: "secret-heading.md", anchor: synthetic }],
				["## 접두가 붙은 비밀 형태 anchor", { path: "secret-heading.md", anchor: `## ${synthetic}` }],
				["존재하는 파일 이름이 비밀 형태인 path", { path: secretNamed }],
				["존재하지 않는 비밀 형태 path", { path: `nope-${synthetic}.md` }],
				["존재하지 않는 비밀 형태 anchor", { path: record, anchor: synthetic }],
			];
			const topicCreated = await attempt({ memory: "비밀 citation 시험용 topic", topic: "secret-cite-topic", kind: "evidence", citations: [{ path: record, anchor: "SCOPE" }] });
			const topicBefore = metaOf(idOf(topicCreated.text));
			// 유료 임베딩 호출 없이 core-patch-test.ts [25] 와 같은 방식으로 고정 벡터를 직접 넣는다.
			const vectorOf = (id: string) => JSON.stringify(fixture(retain).conn.query("SELECT embedding_json, model FROM memory_embeddings WHERE memory_id = ?").get(id));
			fixture(retain).conn.query("INSERT OR REPLACE INTO memory_embeddings(memory_id, embedding_json, model) VALUES (?, '[0.25,0.5]', 'fixture-model')").run(idOf(topicCreated.text));
			const seeded = vectorOf(idOf(topicCreated.text));
			check("시험용 topic 행에 고정 임베딩이 들어 있다", seeded === JSON.stringify({ embedding_json: "[0.25,0.5]", model: "fixture-model" }), seeded);
			const baseline = dump();
			for (const [label, citation] of secretCases) {
				for (const [mode, extra] of [["일반", {}], ["topic 갱신", { topic: "secret-cite-topic" }], ["topic 신규", { topic: "secret-cite-topic-new" }], ["global", { scope: "global" }]] as Array<[string, Record<string, unknown>]>) {
					const r = await attempt({ memory: "비밀 citation 이 새 내용으로 저장되면 안 된다", kind: "evidence", citations: [citation], ...extra });
					const echoed = r.text.includes(synthetic) || r.text.includes("1".repeat(36));
					check(`${mode}: ${label} 은 거절되고 오류가 값을 되풀이하지 않는다`, !r.ok && !echoed && r.text.includes("contains a credential") && dump() === baseline, r.text);
				}
			}
			check("비밀 형태 path·anchor 는 존재 확인 오류보다 먼저 거절한다(존재하지 않아도 credential 오류)",
				(await attempt({ memory: "x", kind: "evidence", citations: [{ path: `nope-${synthetic}.md` }] })).text.includes("contains a credential") &&
				(await attempt({ memory: "x", kind: "evidence", citations: [{ path: record, anchor: synthetic }] })).text.includes("contains a credential"));
			// 리뷰 R1-OAI-1/2: 안전한 이름의 링크가 비밀 형태 실제 경로를 가리켜도, 없는 앵커의 제목 목록에 비밀 제목이 있어도 오류가 값을 되풀이하지 않는다.
			const leakProbes: Array<[string, Record<string, unknown>]> = [["일반 learn, 없는 앵커 + 비밀 제목 파일", { path: "secret-heading.md", anchor: "없는 절" }]];
			try {
				symlinkSync(join(project, secretNamed), join(project, "safe-link.md"));
				leakProbes.push(["일반 learn, 안전한 이름의 링크가 비밀 형태 실제 경로를 가리킴", { path: "safe-link.md" }]);
			} catch {
				// 심볼릭 링크를 못 만드는 환경은 그 사례만 건너뛴다.
			}
			for (const [label, citation] of leakProbes) {
				const r = await attempt({ memory: "누출 시험", kind: "evidence", citations: [citation] });
				check(`${label}: 거절되고 오류에 합성 토큰이 없으며 상태가 그대로다`, !r.ok && !r.text.includes(synthetic) && !r.text.includes("1".repeat(36)) && dump() === baseline, r.text);
			}
			const linkOnly = leakProbes.length > 1 ? await attempt({ memory: "누출 시험", kind: "evidence", citations: [{ path: "safe-link.md" }] }) : undefined;
			check("링크의 실제 경로가 비밀 형태이면 credential 오류로 거절한다", linkOnly === undefined || (!linkOnly.ok && linkOnly.text.includes("contains a credential")), linkOnly?.text);
			const headingMiss = await attempt({ memory: "누출 시험", kind: "evidence", citations: [{ path: "secret-heading.md", anchor: "없는 절" }] });
			check("없는 앵커 오류의 제목 목록에서 비밀 제목은 [REDACTED] 로 보인다", !headingMiss.ok && headingMiss.text.includes("was not found") && headingMiss.text.includes("[REDACTED]"), headingMiss.text);
			check("거절 뒤 기존 topic 행의 id·revision·metadata·내용이 그대로다", dump() === baseline && JSON.stringify(metaOf(idOf(`id: ${(fixture(retain).conn.query("SELECT id FROM working_memory WHERE json_extract(metadata_json, '$.topic_key') = 'secret-cite-topic'").get() as { id: string }).id}`))) === JSON.stringify(topicBefore));
			check("거절 뒤에도 기존 topic 의 임베딩 행(고정 벡터·model)이 그대로다", vectorOf(idOf(topicCreated.text)) === seeded, vectorOf(idOf(topicCreated.text)));
			const sameBody = await attempt({ memory: "비밀 citation 시험용 topic", topic: "secret-cite-topic", kind: "evidence", citations: [{ path: record, anchor: "배포 검증 절차" }] });
			check("거절 뒤 본문이 같은 정상 정정은 같은 id 로 citations 만 바꾸고 고정 임베딩을 남긴다",
				sameBody.ok && idOf(sameBody.text) === idOf(topicCreated.text) && vectorOf(idOf(topicCreated.text)) === seeded && JSON.stringify(metaOf(idOf(sameBody.text)).citations) === JSON.stringify([{ path: record, anchor: "배포 검증 절차" }]), sameBody.text);
			const okAfter = await attempt({ memory: "거절 뒤에도 정상 정정은 된다", topic: "secret-cite-topic", kind: "evidence", citations: [{ path: record, anchor: "SCOPE" }] });
			const okMeta = okAfter.ok ? metaOf(idOf(okAfter.text)) : {};
			check("거절 뒤 정상 citation 으로 topic 을 정정하면 revision 이 오르고 citations 가 교체된다", okAfter.ok && okMeta.revision === topicBefore.revision + 2 && JSON.stringify(okMeta.citations) === JSON.stringify([{ path: record, anchor: "SCOPE" }]), JSON.stringify([okAfter, okMeta]));

			// 원자성: topic 근거를 저장하는 쓰기가 DB 에서 실패하면 본문·임베딩·metadata 어느 것도 바뀌지 않고, 새로 만들다 실패하면 행이 남지 않는다.
			// 실제 SQLite trigger 의 RAISE(ABORT) 로 실패를 만든다(project·global 대상 각각).
			for (const [mode, target, extra] of [["project", retain, {}], ["global", global, { scope: "global" }]] as Array<[string, typeof retain, Record<string, unknown>]>) {
				const topic = `atom-${mode}`;
				const base = await attempt({ memory: `원자성 본문 ${mode}`, topic, kind: "hypothesis", ...extra });
				const baseId = idOf(base.text);
				const conn = fixture(target).conn;
				conn.query("INSERT OR REPLACE INTO memory_embeddings(memory_id, embedding_json, model) VALUES (?, '[0.75,0.125]', 'fixture-model')").run(baseId);
				const baseline = dump();
				const quoted = (name: string) => `'%"${name}"%'`;
				const faults: Array<[string, string, Record<string, unknown>]> = [
					["본문이 같은 갱신(마지막 쓰기는 metadata UPDATE)", `CREATE TRIGGER fault_atom BEFORE UPDATE ON working_memory WHEN NEW.metadata_json LIKE ${quoted(topic)} AND NEW.metadata_json LIKE '%"citations"%' BEGIN SELECT RAISE(ABORT, 'fault-injected'); END`, { memory: `원자성 본문 ${mode}`, topic }],
					["본문이 바뀌는 갱신(본문 UPDATE 뒤 임베딩 DELETE 가 마지막 쓰기)", "CREATE TRIGGER fault_atom BEFORE DELETE ON memory_embeddings BEGIN SELECT RAISE(ABORT, 'fault-injected'); END", { memory: `원자성 새 본문 ${mode}`, topic }],
					["새 topic 만들기(INSERT)", `CREATE TRIGGER fault_atom BEFORE INSERT ON working_memory WHEN NEW.metadata_json LIKE ${quoted(topic + "-new")} BEGIN SELECT RAISE(ABORT, 'fault-injected'); END`, { memory: `원자성 새 topic ${mode}`, topic: topic + "-new" }],
				];
				for (const [label, trigger, args] of faults) {
					conn.run(trigger);
					let r: { ok: boolean; text: string };
					try {
						r = await attempt({ kind: "evidence", citations: [{ path: record, anchor: "배포 검증 절차" }], ...extra, ...args });
					} finally {
						conn.run("DROP TRIGGER fault_atom");
					}
					check(`${mode} ${label}: 실패를 알리고 working_memory·memory_embeddings 전체가 그대로다(고아 행 없음)`, !r.ok && r.text.includes("fault-injected") && dump() === baseline, r.text);
				}
				check(`${mode}: 실패 뒤 기존 topic 의 임베딩 행이 그대로 남아 있다`, JSON.stringify(conn.query("SELECT embedding_json, model FROM memory_embeddings WHERE memory_id = ?").get(baseId)) === JSON.stringify({ embedding_json: "[0.75,0.125]", model: "fixture-model" }));
				const created = await attempt({ memory: `원자성 새 topic ${mode}`, topic: topic + "-new", kind: "evidence", citations: [{ path: record, anchor: "배포 검증 절차" }], ...extra });
				const createdMeta = created.ok ? metaOf(idOf(created.text)) : {};
				check(`${mode}: 실패 뒤 같은 요청이 정상 저장되고 근거가 한 행에 함께 저장된다`, created.ok && createdMeta.kind === "evidence" && JSON.stringify(createdMeta.citations) === JSON.stringify([{ path: record, anchor: "배포 검증 절차" }]) && createdMeta.topic_key === topic + "-new" && createdMeta.revision === 1, JSON.stringify([created, createdMeta]));
				const updated = await attempt({ memory: `원자성 새 본문 ${mode}`, topic, kind: "evidence", citations: [{ path: record, anchor: "SCOPE" }], ...extra });
				const updatedMeta = updated.ok ? metaOf(idOf(updated.text)) : {};
				check(`${mode}: 정상 갱신은 같은 id·다음 revision 으로 근거를 바꾸고 옛 임베딩을 지운다`,
					updated.ok && idOf(updated.text) === baseId && updatedMeta.revision === 2 && JSON.stringify(updatedMeta.citations) === JSON.stringify([{ path: record, anchor: "SCOPE" }]) && conn.query("SELECT 1 FROM memory_embeddings WHERE memory_id = ?").get(baseId) == null, JSON.stringify([updated, updatedMeta]));
			}
		} finally {
			st.unsubscribe?.();
			for (const m of new Set([st.memory, st.globalMemory])) await (m as { close(): void | Promise<void> } | undefined)?.close();
		}
	}

	// ── 4. learn 스키마 ────────────────────────────────────────────────────────
	console.log("\n[4] learn schema — kind·citations 가 도구 인자로 노출된다");
	{
		const tool = new LearnTool({ settings: settingsLike({ get: (k: string) => (k === "memory.backend" ? "mnemopi" : k === "autolearn.enabled" ? true : undefined) }), cwd: root } as never);
		const schema = tool.parameters as unknown as { toJsonSchema?: () => unknown; json?: unknown };
		const json = JSON.stringify(schema.toJsonSchema?.() ?? schema.json ?? {});
		check("parameters 에 kind 와 citations 가 있다", json.includes('"kind"') && json.includes('"citations"') && json.includes("evidence"), json.slice(0, 400));
	}
} finally {
	closeFixtureStores();
	rmSync(root, { recursive: true, force: true });
}

console.log(`\n${pass} pass / ${fail} fail`);
if (fail > 0) process.exit(1);
