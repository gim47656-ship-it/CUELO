// Run against an isolated patched core: OMP_CORE_PATCH_TARGET=<copy> bun run patches/core-memory-hypothesis-recall-test.ts
// The default run checks fresh Node application and, when available, a Bun upgrade from the pre-V2 patch.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { Database } from "bun:sqlite";
import { constants, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { corePatchTargetFiles, forkBuild } from "./apply-core-patch.mjs";
import { memoryBaselineRevision, readMemoryBaseline } from "./core-memory-baseline.mjs";
import { settingsLike } from "./core-test-settings";
import { closeFixtureStores, fixtureStore, loadMnemopiModules } from "./core-test-mnemopi";

if (process.argv[2] === "--roundtrip") {
	roundtrip(process.argv[3] ?? "HEAD", process.argv[4] === "--recall-only");
	process.exit(0);
}

// Same isolated HOME and previous Git patch blob as core-upgrade-path-test.ts.
function roundtrip(base: string, recallOnly: boolean): void {
	const repo = resolve(import.meta.dirname, "../../..");
	const patch = join(import.meta.dirname, "apply-core-patch.mjs");
	const modules = join(repo, "node_modules");
	const scope = join(modules, "@oh-my-pi");
	const temp = realpathSync(tmpdir());
	for (let path = temp; ; path = dirname(path)) {
		assert.ok(!existsSync(join(path, ".git")), `Roundtrip temp directory must be outside Git checkouts: ${temp}`);
		if (path === dirname(path)) break;
	}
	const scratch = mkdtempSync(join(temp, "cuelo-hypothesis-roundtrip-"));
	const home = join(scratch, "home");
	const fresh = join(scratch, "fresh/node_modules/@oh-my-pi");
	const upgrade = join(scratch, "upgrade/node_modules/@oh-my-pi");
	const previous = join(scratch, "previous.mjs");
	const legacyTranscript = join(scratch, "legacy-transcript.json");
	const envFor = (packages: string) => ({
		...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: join(home, ".omp/agent"),
		OMP_CORE_PATCH_TARGET: join(packages, "pi-coding-agent"),
	});
	const run = (packages: string, command: string, args: string[]) =>
		execFileSync(command, args, { cwd: repo, env: envFor(packages), encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
	const copy = (from: string, to: string) => cpSync(from, to, { recursive: true, dereference: true, mode: constants.COPYFILE_FICLONE });
	const files = corePatchTargetFiles() as string[];
	const bytes = (packages: string) => files.map(path => {
		const file = join(packages, "pi-coding-agent", path);
		return existsSync(file) ? readFileSync(file) : null;
	});
	try {
		mkdirSync(home, { recursive: true });
		mkdirSync(join(scratch, "node_modules"));
		// Patched packages in each copy take precedence; ordinary dependencies are only read.
		for (const entry of readdirSync(modules).filter(name => name !== "@oh-my-pi" && !name.startsWith("."))) {
			symlinkSync(join(modules, entry), join(scratch, "node_modules", entry));
		}
		const baseline = readMemoryBaseline(repo, base);
		// A fork build has no pristine core to revert to. This roundtrip tests the patcher, so it then starts from the
		// last patchable npm packages, independently of the installed runtime under test.
		if (forkBuild(join(scope, "pi-coding-agent"))) {
			const pristine = process.env.CUELO_CI_PATCHER_PRISTINE || process.env.CUELO_CI_CORE_PRISTINE || process.env.OMP_CORE_PATCH_BACKUP;
			assert.ok(pristine && !forkBuild(pristine), "CUELO_CI_PATCHER_PRISTINE must name the patchable npm core for a fork build");
			copy(dirname(pristine), fresh);
		} else {
			copy(scope, fresh);
			assert.match(run(fresh, "node", [patch, "--revert"]), /^복원 완료/m);
		}
		const freshVersion = JSON.parse(readFileSync(join(fresh, "pi-coding-agent/package.json"), "utf8")).version;
		const baselineVersion = baseline?.version ?? freshVersion;
		const crossCore = baselineVersion !== freshVersion;
		const baselineScope = crossCore ? process.env.CUELO_MEMORY_BASELINE_SCOPE : undefined;
		const paths = [["fresh", fresh]];
		if (baseline === undefined) {
			console.log(`SKIP upgrade roundtrip: baseline ${base.slice(0, 8)} is unavailable in this checkout`);
		} else if (crossCore && !baselineScope) {
			throw new Error(`OMP ${baselineVersion} fixture unavailable; set CUELO_MEMORY_BASELINE_SCOPE to the corresponding patched packages`);
		} else {
			writeFileSync(previous, baseline.patch);
			if (baselineScope) {
				assert.equal(JSON.parse(readFileSync(join(baselineScope, "pi-coding-agent/package.json"), "utf8")).version, baselineVersion);
			}
			copy(baselineScope ?? fresh, upgrade);
			if (baselineScope) assert.match(run(upgrade, "node", [patch, "--revert"]), /^복원 완료/m);
			assert.match(run(upgrade, "node", [previous]), /^적용 완료/m);
			if (recallOnly) console.log(run(upgrade, process.execPath, [import.meta.path, "--write-citation-transcript", legacyTranscript]).trimEnd());
			else assert.match(run(upgrade, process.execPath, [import.meta.path, "--write-transcript", legacyTranscript]), /^PASS wrote unlabeled recall/m);
			paths.push(["upgrade", upgrade]);
		}
		for (const [label, packages] of paths) {
			const patchRuntime = label === "fresh" ? "node" : process.execPath;
			assert.match(run(packages, patchRuntime, [patch]), /^적용 완료/m);
			assert.match(run(packages, patchRuntime, [patch, "--check"]), /^APPLIED/m);
			const before = bytes(packages);
			assert.match(run(packages, patchRuntime, [patch]), /^SKIP/m);
			assert.deepEqual(bytes(packages), before, `${label} re-apply retains identical module bytes`);
			assert.match(run(packages, patchRuntime, [patch, "--check"]), /^APPLIED/m);
			console.log(`PASS ${label} (${label === "fresh" ? "Node" : "Bun"}): apply, --check APPLIED, SKIP re-apply, unchanged bytes`);
			console.log(run(packages, process.execPath, [import.meta.path, "--recall-only"]).trimEnd());
			if (crossCore && label === "fresh" && baselineScope) {
				console.log(run(packages, process.execPath, [import.meta.path,
					recallOnly ? "--read-citation-transcript" : "--read-transcript", legacyTranscript]).trimEnd());
			}
			if (label === "upgrade") {
				console.log(run(packages, process.execPath, [import.meta.path,
					recallOnly ? "--read-citation-transcript" : "--read-transcript", legacyTranscript]).trimEnd());
			}
		}
		if (paths.length > 1) {
			assert.deepEqual(bytes(upgrade), bytes(baselineScope ?? fresh), "all fresh and upgraded patch target bytes match on the baseline core");
			console.log("PASS all fresh and upgraded patch target bytes match");
		}
		if (recallOnly) return;
		for (const file of readdirSync(import.meta.dirname)) {
			if (!/^core-memory-.*-test\.ts$/.test(file) || file === "core-memory-hypothesis-recall-test.ts") continue;
			run(fresh, process.execPath, [join(import.meta.dirname, file)]);
			console.log(`PASS ${file} (exit 0)`);
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

const target = process.env.OMP_CORE_PATCH_TARGET;
assert.ok(target, "OMP_CORE_PATCH_TARGET must name an isolated patched core");
// Direct Beam fixture calls bypass the facade's scoped noEmbeddings option on older cores.
process.env.MNEMOPI_NO_EMBEDDINGS = "1";
const core = resolve(target, "src");
const stateMod = await import(`${core}/mnemopi/state.ts`);
const { mnemopiBackend } = await import(`${core}/mnemopi/backend.ts`);
const { LearnTool } = await import(`${core}/tools/learn.ts`);
const { MemoryRecallTool } = await import(`${core}/tools/memory-recall.ts`);
const { MemoryReflectTool } = await import(`${core}/tools/memory-reflect.ts`);
await loadMnemopiModules(target);

const transcriptPath = process.argv[3];
const root = transcriptPath ? dirname(resolve(transcriptPath)) : mkdtempSync(join(tmpdir(), "cuelo-hypothesis-recall-"));
const config = {
	dbPath: join(root, "m.db"), baseBank: "shared", bank: "project", globalBank: "shared", retainBank: "project", recallBanks: ["project", "shared"],
	scoping: "per-project-tagged", autoRecall: true, autoRetain: false, polyphonicRecall: false, enhancedRecall: true,
	proactiveLinking: false, retainEveryNTurns: 1, recallLimit: 16, recallContextTurns: 1, recallMaxQueryChars: 800,
	injectionTokenLimit: 4000, debug: false, providerOptions: { noEmbeddings: true, debug: false }, llmMode: "none",
};
const values: Record<string, unknown> = { "memory.backend": "mnemopi", "autolearn.enabled": true, "mnemopi.injectionTokenLimit": 4000 };
const settings = settingsLike({ get: (key: string) => values[key] });
const entries: unknown[] = [];
const session = {
	sessionId: "hypothesis-recall", cwd: root, settings, sessionFile: undefined,
	getMnemopiSessionState: () => state,
	sessionManager: {
		getCwd: () => root, getSessionId: () => "hypothesis-recall", getEntries: () => entries, getBranch: () => entries,
		appendCustomEntry: (customType: string, data: unknown) => { entries.push({ type: "custom", customType, data }); return "entry"; },
	},
};
const state: InstanceType<typeof stateMod.MnemopiSessionState> = new stateMod.MnemopiSessionState({ sessionId: session.sessionId, config, session });
stateMod.setMnemopiSessionState(session, state);
const learn = new LearnTool(session);
const recall = new MemoryRecallTool(session);
const reflect = new MemoryReflectTool(session);
const failures: string[] = [];
const check = (name: string, ok: boolean, detail = "") => {
	console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${detail}`}`);
	if (!ok) failures.push(name);
};
const resultLine = (text: string, query: string) => text.split("\n").find(line => line.startsWith("- ") && line.includes(query)) ?? "";
const manual = async (query: string) => String((await recall.execute("test-recall", { query })).content[0]?.text);
const auto = async (query: string): Promise<string> => (await mnemopiBackend.beforeAgentStartPrompt(session, query))?.context ?? "";
if (transcriptPath && ["--write-citation-transcript", "--read-citation-transcript"].includes(process.argv[2] ?? "")) {
	try {
		const sourceQuery = "Prechangedirectquartz";
		const summaryQuery = "Prechangesummaryquartz";
		const citation = "근거 후보: record.md";
		const directLines = async () => [
			resultLine(await auto(sourceQuery), sourceQuery),
			resultLine(await manual(sourceQuery), sourceQuery),
		];
		if (process.argv[2] === "--write-citation-transcript") {
			writeFileSync(join(root, "record.md"), "# Pre-change timing evidence\n");
			const learned = await learn.execute("pre-change-citation", {
				memory: `${sourceQuery} valve timing`, kind: "evidence", citations: [{ path: "record.md" }],
			});
			const sourceId = /id: ([^,)]+)/.exec(learned.content[0]?.text ?? "")?.[1];
			assert.ok(sourceId, learned.content[0]?.text);
			const direct = await directLines();
			assert.ok(direct.every(line => line.includes(citation)), JSON.stringify(direct));
			(await fixtureStore(state.memory, config.retainBank, config.providerOptions)).beam.consolidateToEpisodic(`${summaryQuery} valve timing`, [sourceId]);
			const staged = await mnemopiBackend.beforeAgentStartPrompt(session, summaryQuery);
			const line = resultLine(staged?.context ?? "", summaryQuery);
			assert.ok(line && !line.includes(citation) && staged?.commit(), line);
			entries.push({ type: "message", message: { role: "user", content: summaryQuery } });
			writeFileSync(transcriptPath, JSON.stringify({ entries, context: staged.context, direct }));
			console.log("PASS pre-V2 delivered the cited summary without a citation and captured both direct lines");
		} else {
			const saved: { entries: unknown[]; context: string; direct: string[] } = JSON.parse(readFileSync(transcriptPath, "utf8"));
			assert.deepEqual(await directLines(), saved.direct, "direct recall line bytes match pre-V2 for both surfaces");
			console.log("PASS direct auto and manual recall lines are byte-identical across the V2 upgrade");
			entries.push(...saved.entries);
			const resumed = await mnemopiBackend.beforeAgentStartPrompt(session, "Different query after citation upgrade");
			assert.equal(resumed?.context, saved.context);
			assert.equal(resumed?.notice, undefined);
			console.log("PASS pre-V2 delivered summary recall is byte-identical after resume");
			const freshState = new stateMod.MnemopiSessionState({ sessionId: session.sessionId, config, session });
			const wasDelivered = entries.splice(0);
			try {
				stateMod.setMnemopiSessionState(session, freshState);
				for (const render of [auto, manual]) {
					const line = resultLine(await render(summaryQuery), summaryQuery);
					assert.ok(line.includes(citation), line);
				}
				console.log("PASS fresh auto and manual recall of the same summary show record.md after upgrade");
			} finally {
				entries.push(...wasDelivered);
				await freshState.dispose({ consolidate: false });
			}
		}
	} finally {
		await state.dispose({ consolidate: false });
	}
	process.exit(0);
}
if (transcriptPath && ["--write-transcript", "--read-transcript"].includes(process.argv[2] ?? "")) {
	try {
		const query = "Preupgradequartz";
		if (process.argv[2] === "--write-transcript") {
			await learn.execute("legacy-learn", { memory: query + " tuning", kind: "hypothesis" });
			const staged = await mnemopiBackend.beforeAgentStartPrompt(session, query);
			assert.ok(staged?.context?.includes(`- ${query}`) && staged.commit());
			entries.push({ type: "message", message: { role: "user", content: query } });
			writeFileSync(transcriptPath, JSON.stringify({ entries, context: staged.context }));
			console.log("PASS wrote unlabeled recall before upgrade");
		} else {
			const saved: { entries: unknown[]; context: string } = JSON.parse(readFileSync(transcriptPath, "utf8"));
			entries.push(...saved.entries);
			const resumed = await mnemopiBackend.beforeAgentStartPrompt(session, "Different query after upgrade");
			assert.equal(resumed?.context, saved.context);
			assert.equal(resumed?.notice, undefined);
			console.log("PASS old transcript bytes survive upgrade without a spurious notice");
		}
	} finally {
		await state.dispose({ consolidate: false });
	}
	process.exit(0);
}
try {
	const saved = await learn.execute("test-learn", { memory: "Zephyrcurrent valve timing drifts", kind: "hypothesis" });
	const id = /id: ([^,)]+)/.exec(saved.content[0]?.text ?? "")?.[1];
	assert.ok(id, "learn must return a memory id");
	// Fixture SQL and Beam calls go to the retain bank's file (the bank itself before 19.4.8, a main-thread store after).
	const mem = await fixtureStore(state.memory, config.retainBank, config.providerOptions);
	check("from 19.4.8 the bank is the store worker's handle, so recall below goes through the worker",
		!existsSync(resolve(core, "mnemopi/module.ts")) || (state.memory as { beam?: unknown }).beam === undefined);
	const meta = JSON.parse(mem.conn.query("SELECT metadata_json FROM working_memory WHERE id = ?").get(id).metadata_json);
	assert.equal(meta.kind, "hypothesis");
	assert.equal(meta.citations, undefined);
	assert.ok(await state.rememberScoped("Legacyshoal current tuning", { source: "coding-agent-learn", metadata: { kind: "obsolete" }, scope: "bank" }));
	assert.ok(await state.rememberScoped("Basaltpreference current tuning", { source: "coding-agent-learn", metadata: { kind: "preference" }, scope: "bank" }));

	// Store a deterministic extraction result with the same link used by production facts.
	// Only the fact matches its query, so a success cannot borrow the label from its original row.
	const now = new Date().toISOString();
	const insertFact = mem.conn.query("INSERT INTO facts (fact_id, session_id, subject, predicate, object, timestamp, source_msg_id, confidence, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
	insertFact.run("fact-hypothesis", mem.beam.sessionId, "valve", "timing", "Quarryderived timing drift", now, id, 0.9, now);
	const summaryId = mem.beam.consolidateToEpisodic("Cobaltsettled valve timing drift", [id]);
	insertFact.run("fact-summary", mem.beam.sessionId, "valve", "timing", "Denimderived timing drift", now, summaryId, 0.9, now);

	const compact = async (query: string): Promise<string> => await mnemopiBackend.preCompactionContext([{ role: "user", content: query }], settings, session) ?? "";
	const unverified = "[unverified hypothesis] ";
	const unknown = "[kind unknown] ";
	const widths: Record<string, number> = {};
	const reflection = async (query: string) => String((await reflect.execute("test-reflect", { query })).content[0]?.text);
	for (const [surface, render] of [["auto", auto], ["manual", manual], ["compaction", compact], ["reflect", reflection]] as const) {
		for (const [query, label] of [["Zephyrcurrent", unverified], ["Quarryderived", unverified], ["Cobaltsettled", unverified], ["Denimderived", unverified], ["Legacyshoal", unknown], ["Basaltpreference", ""]]) {
			const text = await render(query);
			widths[`${surface}/${query}`] = text.length;
			const line = text.split("\n").find(line => line.includes(query)) ?? "";
			check(`${surface}: ${query} has the expected label`, line.startsWith(`- ${label}${query}`), line || text);
			if (query === "Quarryderived" || query === "Denimderived") {
				const origin = query === "Quarryderived" ? id : summaryId;
				if (surface !== "reflect") check(`${surface}: ${query} names its source memory`, line.includes(`memory://${origin}`), line);
				check(`${surface}: ${query} is recalled without its origin`, !text.includes("Zephyrcurrent") && !text.includes("Cobaltsettled"), text);
			}
			if (surface === "reflect") {
				check(`${surface}: ${query} keeps the original sections and line format`,
					text.includes("## Top Facts") && / \(\d{4}-\d{2}-\d{2}, [a-z-]+, c:\d+\.\d\)$/.test(line) && !line.includes("(id:"), text);
			}
		}
	}

	const outerId = mem.beam.consolidateToEpisodic("Outerquartz valve timing", [summaryId]);
	insertFact.run("fact-outer", mem.beam.sessionId, "valve", "timing", "Outerjasper timing drift", now, outerId, 0.9, now);
	mem.conn.query("UPDATE episodic_memory SET metadata_json = ? WHERE id = ?")
		.run(JSON.stringify({ kind: "evidence" }), summaryId);
	for (const [surface, render] of [["auto", auto], ["manual", manual]] as const) {
		const nested = await render("Outerquartz");
		const nestedFact = await render("Outerjasper");
		check(`${surface}: nested summary retains the original hypothesis`, nested.includes(`- ${unverified}Outerquartz`), nested);
		check(`${surface}: nested fact retains the original hypothesis and immediate origin`,
			nestedFact.includes(`- ${unverified}Outerjasper`) && nestedFact.includes(`memory://${outerId}`), nestedFact);
	}

	// Pin the first derivation before the transition, without waiting on wall-clock timing.
	const historyTopic = "recall-historic-kind";
	const topicText = "Topazchronicle valve timing";
	const saveTopic = (kind: "hypothesis" | "procedure") =>
		learn.execute("history-learn", { memory: topicText, topic: historyTopic, kind });
	const historyId = /id: ([^,)]+)/.exec((await saveTopic("hypothesis")).content[0]?.text ?? "")?.[1];
	assert.ok(historyId);
	const topicRow = () => mem.conn.query("SELECT timestamp, metadata_json FROM working_memory WHERE id = ?").get(historyId);
	const oldAt = topicRow().timestamp;
	const initialKindStart = JSON.parse(topicRow().metadata_json).kind_since;
	check("new topic records its initial kind period before derivation", typeof initialKindStart === "string" && Date.parse(initialKindStart) <= Date.parse(oldAt));
	// Simulate an existing topic created before kind tracking, then refresh it without changing its kind.
	mem.conn.query("UPDATE working_memory SET metadata_json = json_remove(metadata_json, '$.kind_since') WHERE id = ?").run(historyId);
	const addHistoryFact = (name: string, label: string, at: string | null, source = historyId) =>
		insertFact.run(name, mem.beam.sessionId, "valve", "timing", label + " metric", at, source, 0.9, oldAt);
	addHistoryFact("history-old", "Historicjasper", oldAt);
	addHistoryFact("history-legacy-early", "Earlyopal", new Date(Date.parse(oldAt) - 3600_000).toISOString());
	const historicalSnapshot = () => JSON.stringify(mem.conn.query("SELECT * FROM facts WHERE fact_id = 'history-old'").get());
	const originalFact = historicalSnapshot();
	const expectHistory = async (cases: ReadonlyArray<readonly [string, string]>) => {
		for (const [surface, render] of [["auto", auto], ["manual", manual]] as const) {
			for (const [query, label] of cases) {
				const text = await render(query);
				const line = resultLine(text, query);
				check(`${surface}: ${query} keeps the derivation-time label`, line.startsWith(`- ${label}${query}`), line || text);
			}
		}
	};
	const changeKindAfter = async (kind: "hypothesis" | "procedure", boundary: string) => {
		const deadline = Date.parse(boundary);
		const wait = deadline - Date.now() + 2;
		if (wait > 0) await Bun.sleep(wait);
		assert.match((await saveTopic(kind)).content[0]?.text ?? "", new RegExp(`id: ${historyId}`));
		assert.ok(Date.parse(topicRow().timestamp) > deadline);
	};
	await expectHistory([["Historicjasper", unverified], ["Topazchronicle", unverified]]);
	await changeKindAfter("hypothesis", oldAt);
	const firstSummary = mem.beam.consolidateToEpisodic("Garnetage valve timing", [historyId]);
	// Put the inner derivation at the known old boundary; the outer summary is made after the change.
	mem.conn.query("UPDATE episodic_memory SET timestamp = ? WHERE id = ?").run(oldAt, firstSummary);
	await changeKindAfter("procedure", topicRow().timestamp);
	const changedAt = topicRow().timestamp;
	assert.ok(Date.parse(changedAt) > Date.parse(oldAt));
	const afterAt = new Date(Date.parse(changedAt) + 1).toISOString();
	addHistoryFact("history-new", "Modernjasper", afterAt);
	addHistoryFact("history-boundary", "Boundaryjasper", changedAt);
	const withoutZone = (iso: string) => iso.replace("T", " ").slice(0, -1);
	addHistoryFact("history-zone-boundary", "Utcjasper", withoutZone(changedAt));
	addHistoryFact("history-invalid", "Invalidjasper", "not-a-timestamp");
	addHistoryFact("history-missing", "Missingjasper", null);
	const outerHistoryId = mem.beam.consolidateToEpisodic("Sardonyxage valve timing", [firstSummary]);
	addHistoryFact("history-nested", "Nestedjasper", afterAt, outerHistoryId);
	const nonHypothesisId = /id: ([^,)]+)/.exec((await learn.execute("plain-learn", {
		memory: "Onyxchronicle valve timing", topic: "recall-ordinary-kind", kind: "procedure",
	})).content[0]?.text ?? "")?.[1];
	assert.ok(nonHypothesisId);
	addHistoryFact("history-plain", "Plainjasper", afterAt, nonHypothesisId);
	const rows = () => JSON.stringify([
		topicRow(), mem.conn.query("SELECT * FROM facts WHERE fact_id LIKE 'history-%' ORDER BY fact_id").all(),
		mem.conn.query("SELECT id, timestamp, summary_of, metadata_json FROM episodic_memory WHERE id IN (?, ?) ORDER BY id").all(firstSummary, outerHistoryId),
	]);
	const beforeHistoryRecall = rows();
	const priorTZ = process.env.TZ;
	try {
		process.env.TZ = "Asia/Seoul";
		await expectHistory([
			["Historicjasper", unverified], ["Earlyopal", unverified], ["Topazchronicle", ""], ["Modernjasper", ""],
			["Boundaryjasper", ""], ["Utcjasper", ""], ["Invalidjasper", ""], ["Missingjasper", ""],
			["Sardonyxage", unverified], ["Nestedjasper", unverified], ["Plainjasper", ""],
		]);
	} finally {
		if (priorTZ === undefined) delete process.env.TZ;
		else process.env.TZ = priorTZ;
	}
	check("history recall leaves source, fact and summary provenance bytes unchanged", rows() === beforeHistoryRecall);
	check("kind change does not rewrite the original derived fact", historicalSnapshot() === originalFact);
	const { kind_history: historyBeforeSameKind, kind_since: currentStart } = JSON.parse(topicRow().metadata_json);
	await changeKindAfter("procedure", afterAt);
	const { kind_history: historyAfterSameKind, kind_since: updatedStart } = JSON.parse(topicRow().metadata_json);
	check("same-kind upsert preserves the current period start and previous periods",
		currentStart === changedAt && updatedStart === currentStart && JSON.stringify(historyAfterSameKind) === JSON.stringify(historyBeforeSameKind));

	// The public source filter excludes the peer sync implementation, not just its stored data.
	const peerBankModule = join(import.meta.dirname, "../memory-sync/peer-bank.ts");
	if (!existsSync(peerBankModule)) {
		console.log("SKIP history sync: private sync implementation is not present");
	} else if (process.argv[2] === undefined) {
		// Untyped on purpose: a type import of a private file would fail the type check on the public mirror.
		const { applyPlan, GLOBAL, snapshot } = await import(peerBankModule);
		const { merge } = await import(join(import.meta.dirname, "../memory-sync/peer-merge.ts"));
		const { session_id: session } = mem.conn.query("SELECT session_id FROM working_memory WHERE id = ?").get(historyId);
		const makePeer = (name: string) => {
			const path = join(root, name, "mnemopi.db");
			mkdirSync(dirname(path), { recursive: true });
			mem.conn.query("VACUUM INTO ?").run(path);
			return { path, session };
		};
		const sender = makePeer("send");
		const receiver = makePeer("receive");
		{
			using db = new Database(receiver.path);
			db.query("DELETE FROM working_memory WHERE id = ?").run(historyId);
		}
		const { plans } = merge(GLOBAL, [snapshot(sender), snapshot(receiver)]);
		assert.deepEqual(plans[1].put.map((put: { row: { id: string } }) => put.row.id), [historyId]);
		applyPlan(GLOBAL, receiver, plans[1]);
		using db = new Database(receiver.path, { readonly: true });
		const received = db.query<{ metadata_json: string }, [string]>("SELECT metadata_json FROM working_memory WHERE id = ?").get(historyId);
		assert.ok(received);
		const { kind_history: transferred, kind_since: transferredStart } = JSON.parse(received.metadata_json);
		assert.deepEqual(transferred, historyAfterSameKind);
		assert.equal(transferredStart, updatedStart);
		assert.ok(Number.isFinite(Date.parse(transferred[0]?.changed_at)), "private sync must carry the wall-clock transition time");
		check("private sync transfers ordering and wall-clock transition times", true);
	}

	// Recreate an ahead-of-local-clock sync import, then a newer fact and a newer direct summary.
	const peerTopic = "recall-skewed-peer";
	const savePeer = (kind: "hypothesis" | "procedure", memory = "Skewamber corrected valve") =>
		learn.execute("history-skew-learn", { memory, topic: peerTopic, kind });
	const peerId = /id: ([^,)]+)/.exec((await savePeer("procedure", "Skewamber original valve")).content[0]?.text ?? "")?.[1];
	assert.ok(peerId);
	const peerRow = () => mem.conn.query("SELECT content, timestamp, metadata_json FROM working_memory WHERE id = ?").get(peerId);
	const peerKindStart = JSON.parse(peerRow().metadata_json).kind_since;
	const ahead = Date.now() + 600_000;
	const at = (offset: number) => new Date(ahead + offset).toISOString();
	mem.conn.query("UPDATE working_memory SET timestamp = ?, metadata_json = json_set(metadata_json, '$.updated_at', ?) WHERE id = ?")
		.run(withoutZone(at(0)), at(0), peerId);
	await savePeer("procedure");
	check("ahead-of-clock peer topic accepts a same-kind content correction at its next timestamp",
		peerRow().content === "Skewamber corrected valve" && peerRow().timestamp === at(1) && JSON.parse(peerRow().metadata_json).kind_since === peerKindStart);
	const unrelated = () => Promise.all([auto("Plainjasper"), manual("Plainjasper")])
		.then(texts => texts.map(text => resultLine(text, "Plainjasper")));
	const unrelatedBefore = await unrelated();
	const peerSummary = mem.beam.consolidateToEpisodic("Skewopal valve", [peerId]);
	mem.conn.query("UPDATE episodic_memory SET timestamp = ? WHERE id = ?").run(withoutZone(at(30)), peerSummary);
	await savePeer("procedure");
	check("same-kind refresh advances past the latest direct summary without resetting the period",
		peerRow().timestamp === at(31) && JSON.parse(peerRow().metadata_json).kind_since === peerKindStart);
	addHistoryFact("history-skew", "Rollbackjasper", withoutZone(at(60)), peerId);
	addHistoryFact("history-corrupt-dependent", "Distantamber", "9999-12-31T23:59:59.999Z", peerId);
	await savePeer("hypothesis");
	const peerMeta = JSON.parse(peerRow().metadata_json);
	const peerPeriod = peerMeta.kind_history[0];
	check("kind change ignores the year-9999 dependent and advances past the newest usable fact",
		peerRow().timestamp === at(61) && peerMeta.updated_at === at(61) && peerMeta.kind_since === at(61) &&
		peerPeriod.kind === "procedure" && peerPeriod.start === peerKindStart && peerPeriod.end === at(61) &&
		Date.parse(peerPeriod.changed_at) < Date.parse(peerPeriod.end));
	mem.beam.consolidateToEpisodic("PeerRubySummary valve", [peerId]);
	addHistoryFact("history-skew-real", "PeerRubyFact", new Date().toISOString(), peerId);
	addHistoryFact("history-skew-boundary", "Skewlimit", withoutZone(at(61)), peerId);
	await expectHistory([["Rollbackjasper", unverified], ["Skewopal", unverified], ["Skewlimit", unverified],
		["Skewamber", unverified], ["PeerRubySummary", unverified], ["PeerRubyFact", unverified]]);
	const setPeerMeta = mem.conn.query("UPDATE working_memory SET metadata_json = ? WHERE id = ?");
	const { changed_at: _changed, ...olderPeriod } = peerPeriod;
	setPeerMeta.run(JSON.stringify({ ...peerMeta, kind_history: [olderPeriod] }), peerId);
	await expectHistory([["Rollbackjasper", ""], ["Skewopal", ""], ["Skewlimit", unverified]]);
	setPeerMeta.run(JSON.stringify(peerMeta), peerId);
	check("history entries without wall time retain their original ordering-only labels", true);

	const reverseTopic = "recall-skewed-reverse";
	const saveReverse = (kind: "hypothesis" | "procedure") => learn.execute("reverse-learn", { memory: "Reversejade valve", topic: reverseTopic, kind });
	const reverseId = /id: ([^,)]+)/.exec((await saveReverse("hypothesis")).content[0]?.text ?? "")?.[1];
	assert.ok(reverseId);
	const setTimestamp = mem.conn.query("UPDATE working_memory SET timestamp = ? WHERE id = ?");
	setTimestamp.run(at(100), reverseId);
	await saveReverse("procedure");
	mem.beam.consolidateToEpisodic("Reverseopal valve", [reverseId]);
	addHistoryFact("history-skew-reverse", "Reversequartz", new Date().toISOString(), reverseId);
	await expectHistory([["Reversejade", ""], ["Reverseopal", unverified], ["Reversequartz", unverified]]);

	setTimestamp.run("+275760-09-13T00:00:00.000Z", reverseId);
	await learn.execute("repair-learn", { memory: "Reversejade corrected valve", topic: reverseTopic, kind: "procedure" });
	const repaired = mem.conn.query("SELECT content, timestamp FROM working_memory WHERE id = ?").get(reverseId);
	check("Date maximum row accepts a correction and writes a normal ISO timestamp",
		repaired.content === "Reversejade corrected valve" && /^\d{4}-\d{2}-\d{2}T/.test(repaired.timestamp) &&
		Math.abs(Date.parse(repaired.timestamp) - Date.now()) < 10_000);
	const afterAmbiguousRecall = rows();
	await expectHistory([["PeerRubySummary", unverified], ["PeerRubyFact", unverified], ["Reversequartz", unverified]]);
	check("ambiguous recall leaves stored provenance bytes unchanged", rows() === afterAmbiguousRecall && peerRow().metadata_json === JSON.stringify(peerMeta));
	check("unrelated recall lines remain byte-identical after skewed topic updates", JSON.stringify(await unrelated()) === JSON.stringify(unrelatedBefore));

	await changeKindAfter("hypothesis", topicRow().timestamp);
	await expectHistory([["Historicjasper", unverified], ["Modernjasper", ""], ["Boundaryjasper", ""], ["Topazchronicle", unverified],
		["Invalidjasper", unverified], ["Missingjasper", unverified]]);

	const closed: Array<{ kind: "hypothesis" | "procedure"; start: string; end: string }> = [];
	let currentKind: "hypothesis" | "procedure" = "hypothesis";
	for (let i = 0; i < 9; i++) {
		const start = topicRow().timestamp;
		const nextKind: "hypothesis" | "procedure" = currentKind === "hypothesis" ? "procedure" : "hypothesis";
		await changeKindAfter(nextKind, start);
		closed.push({ kind: currentKind, start, end: topicRow().timestamp });
		currentKind = nextKind;
	}
	const retained = JSON.parse(topicRow().metadata_json).kind_history;
	check("ninth transition retains only the newest eight closed periods",
		JSON.stringify(retained.map(({ changed_at: _, ...period }: { changed_at: string }) => period)) === JSON.stringify(closed.slice(-8)));
	await expectHistory([["Historicjasper", unverified], ["Earlyopal", unverified], ["Missingjasper", ""], ["Invalidjasper", ""]]);

	mem.conn.query("UPDATE working_memory SET metadata_json = ? WHERE id = ?").run(JSON.stringify({
		kind: "hypothesis", kind_history: [{ start: oldAt, end: changedAt }, { kind: {}, start: oldAt, end: changedAt }],
	}), historyId);
	await expectHistory([["Historicjasper", unverified]]);

	const legacyHistoryMeta = { kind: "procedure", topic_key: historyTopic, revision: 4 };
	for (const metadata of [legacyHistoryMeta, { ...legacyHistoryMeta, kind_history: [null, { kind: "hypothesis", start: [], end: "invalid" }] }]) {
		mem.conn.query("UPDATE working_memory SET metadata_json = ? WHERE id = ?").run(JSON.stringify(metadata), historyId);
		await expectHistory([["Historicjasper", ""]]);
	}

	// Use real recorded citations; summaries and extracted facts match their own queries, not the originals'.
	writeFileSync(join(root, "record.md"), "# Timing evidence\n");
	writeFileSync(join(root, "second.md"), "# Second record\n");
	const cited = async (memory: string, paths: string[]) => {
		const result = await learn.execute("citation-learn", { memory, kind: "evidence", citations: paths.map(path => ({ path })) });
		const learnedId = /id: ([^,)]+)/.exec(result.content[0]?.text ?? "")?.[1];
		assert.ok(learnedId, result.content[0]?.text);
		return learnedId;
	};
	const first = await cited("Evidquartz valve timing", ["record.md"]);
	const second = await cited("Rubyquartz valve timing", ["second.md", "record.md"]);
	const hasCitation = (line: string, cites: string) => line.includes(`; 근거 후보: ${cites}}`);
	const directBefore = [resultLine(await auto("Evidquartz"), "Evidquartz"), resultLine(await manual("Evidquartz"), "Evidquartz")];
	const consolidate = (query: string, sources: string[]) => mem.beam.consolidateToEpisodic(`${query} valve timing`, sources);
	const citedSummary = consolidate("Sapphirequartz", [first]);
	insertFact.run("fact-cited-summary", mem.beam.sessionId, "valve", "timing", "Diamondquartz timing drift", now, citedSummary, 0.9, now);
	consolidate("Onyxquartz", [citedSummary]);
	consolidate("Topazquartz", [first, second]);
	consolidate("Amberquartz", [first, id]);
	const cycleId = consolidate("Cyclingquartz", []);
	const cyclePeer = consolidate("Loopingquartz", [cycleId]);
	mem.conn.query("UPDATE episodic_memory SET summary_of = ? WHERE id = ?").run(cyclePeer, cycleId);
	consolidate("Missingquartz", ["no-such-origin"]);

	const otherRoot = join(root, "other-project");
	mkdirSync(otherRoot);
	writeFileSync(join(otherRoot, "second.md"), "# Other timing evidence\n");
	const other = await state.rememberScoped("Otherrootquartz valve timing", {
		source: "coding-agent-learn", scope: "bank",
		metadata: { kind: "evidence", cwd: root, updated_cwd: otherRoot, citations: [{ path: "record.md" }, { path: "second.md", anchor: "Second record" }] },
	});
	const unknownRoot = await state.rememberScoped("Unknownrootquartz valve timing", {
		source: "coding-agent-learn", scope: "bank",
		metadata: { kind: "evidence", cwd: join(root, "missing-project"), citations: [{ path: "unknown.md" }] },
	});
	assert.ok(other && unknownRoot);
	const mixedRoots = consolidate("Rootmixquartz", [first, other, unknownRoot]);
	insertFact.run("fact-root-mix", mem.beam.sessionId, "valve", "timing", "Rootfactquartz timing drift", now, mixedRoots, 0.9, now);
	const storedMetadata = () => mem.conn.query("SELECT metadata_json FROM episodic_memory WHERE id = ?").get(mixedRoots).metadata_json;
	const beforeRecall = storedMetadata();

	// The tool and auto-injection put the ID in different places; only the tool adds confidence.
	const sharedLine = (line: string) => line.replace(/ \(id: [^)]+\)/g, "").replace(/ c:\d+\.\d$/, "");
	for (const [test, query] of [["a", "Sapphirequartz"], ["b", "Diamondquartz"], ["c", "Onyxquartz"]] as const) {
		const autoLine = resultLine(await auto(query), query);
		const manualLine = resultLine(await manual(query), query);
		check(`${test} auto: ${query} carries record.md`, hasCitation(autoLine, "record.md"), autoLine);
		check(`${test} manual: ${query} carries record.md`, hasCitation(manualLine, "record.md"), manualLine);
		if (test !== "c") check(`i: ${query} recall surfaces show the same text`, !!autoLine && sharedLine(autoLine) === sharedLine(manualLine), `${autoLine}\n${manualLine}`);
	}
	const allCitations = (line: string) => /; 근거 후보: ([^}]+)}/.exec(line)?.[1];
	const combinedAuto = resultLine(await auto("Topazquartz"), "Topazquartz");
	const combinedManual = resultLine(await manual("Topazquartz"), "Topazquartz");
	const combined = allCitations(combinedAuto);
	check("d: both distinct citations appear once in the same order across surfaces",
		combined === "second.md, record.md" && combined === allCitations(combinedManual),
		`${combinedAuto}\n${combinedManual}`);
	for (const [surface, render] of [["auto", auto], ["manual", manual]] as const) {
		for (const [test, query] of [["e", "Cobaltsettled"], ["f cycle", "Cyclingquartz"], ["f missing source", "Missingquartz"]] as const) {
			const text = await render(query);
			const line = resultLine(text, query);
			check(`${test} ${surface}: ${query} recalls without a citation label`, !!line && !/근거 (?:후보|사라짐):/.test(line), line || text);
		}
		const mixed = resultLine(await render("Amberquartz"), "Amberquartz");
		check(`g ${surface}: a hypothesis source keeps its label alongside the citation`,
			mixed.startsWith(`- ${unverified}Amberquartz`) && hasCitation(mixed, "record.md"), mixed);
		const direct = resultLine(await render("Evidquartz"), "Evidquartz");
		check(`h ${surface}: the direct cited memory line is unchanged`,
			direct === directBefore[surface === "auto" ? 0 : 1] && hasCitation(direct, "record.md"), direct);
		const otherLine = resultLine(await render("Otherrootquartz"), "Otherrootquartz");
		const unknownLine = resultLine(await render("Unknownrootquartz"), "Unknownrootquartz");
		const gone = "근거 사라짐: record.md, second.md#Second record";
		check(`${surface}: direct recall distinguishes missing evidence and the unresolved root`,
			otherLine.includes(gone) && hasCitation(unknownLine, "unknown.md"), `${otherLine}\n${unknownLine}`);
		for (const query of ["Rootmixquartz", "Rootfactquartz"]) {
			const line = resultLine(await render(query), query);
			const candidates = /근거 후보: ([^;}]+)/.exec(line)?.[1].split(", ").sort();
			check(`${surface}: ${query} checks inherited citations in each origin's project`,
				line.includes(gone) && candidates?.join(", ") === "record.md, unknown.md", line);
		}
	}
	check("citation enrichment does not modify stored summary metadata", storedMetadata() === beforeRecall);

	const noRootId = await state.rememberScoped("Directrootquartz valve timing", {
		source: "coding-agent-learn", scope: "bank",
		metadata: { kind: "evidence", citations: [{ path: "unknown.md" }] },
	});
	assert.ok(noRootId);
	insertFact.run("fact-direct-root", mem.beam.sessionId, "valve", "timing", "Directfactquartz timing drift", now, noRootId, 0.9, now);
	// The pinned BEAM adapter supplies no fact metadata. Exercise a fact that already has unrelated root metadata.
	const originalRecall = state.memory.recallEnhanced;
	state.memory.recallEnhanced = async (...args: Parameters<typeof originalRecall>) => {
		const results = await originalRecall.apply(state.memory, args);
		for (const result of results) if (result.id === "fact-direct-root") result.metadata = { cwd: root, updated_cwd: otherRoot };
		return results;
	};
	try {
		const directFact = resultLine(await manual("Directfactquartz"), "Directfactquartz");
		check("R1-OAI-1: direct fact with an unknown source root ignores the fact's own cwd",
			hasCitation(directFact, "unknown.md") && !directFact.includes("근거 사라짐"), directFact);
	} finally {
		state.memory.recallEnhanced = originalRecall;
	}

	const capSources = await Promise.all([0, 1].map(async group => {
		const citations = Array.from({ length: 5 }, (_, index) => {
			const path = `cap-record-${group}-${index}.md`;
			if (index < 3) writeFileSync(join(root, path), "# Cap evidence\n");
			return { path };
		});
		return await state.rememberScoped(`Capsourcequartz ${group}`, {
			source: "coding-agent-learn", scope: "bank", metadata: { kind: "evidence", cwd: root, citations },
		});
	}));
	assert.ok(capSources.every(Boolean));
	consolidate("Capquartz", capSources);
	const capLine = resultLine(await manual("Capquartz"), "Capquartz");
	const displayedCount = (label: string) => new RegExp(`${label}: ([^;}]+)`).exec(capLine)?.[1].split(", ").length;
	check("R1-ANT-2: inherited citations use the existing cap of three per freshness status",
		displayedCount("근거 후보") === 3 && displayedCount("근거 사라짐") === 3 && capLine.includes(" 외 3건") && capLine.includes(" 외 1건"), capLine);

	console.log(`Recall fixture characters: ${JSON.stringify(widths)}`);

	const query = "Zephyrcurrent";
	const staged = await state.beforeAgentStartPrompt(query, undefined, (block: string) => block.slice(0, block.indexOf(query) + query.length));
	assert.ok(staged?.commit(), "shortened first-turn recall must be persisted");
	check("first-turn clipping keeps the marker before visible content", staged.context?.endsWith(unverified + query), staged.context);
	entries.push({ type: "message", message: { role: "user", content: query } });
	const resumed = new stateMod.MnemopiSessionState({ sessionId: session.sessionId, config, session });
	try {
		stateMod.setMnemopiSessionState(session, resumed);
		const reused = await mnemopiBackend.beforeAgentStartPrompt(session, "Different query after resume");
		check("resumed recall reuses the marked bytes without a spurious change notice",
			reused?.context === staged.context && reused?.notice === undefined, reused?.context);
	} finally {
		await resumed.dispose({ consolidate: false });
	}

	const aged = await learn.execute("age-learn", { memory: "Stormglass processing takes 23 seconds", kind: "hypothesis" });
	const agedId = /id: ([^,)]+)/.exec(aged.content[0]?.text ?? "")?.[1];
	assert.ok(agedId);
	mem.conn.query("UPDATE working_memory SET timestamp = ? WHERE id = ?")
		.run(new Date(Date.now() - 48 * 3600_000).toISOString(), agedId);
	const consolidation = mem.beam.sleep();
	assert.ok(consolidation.consolidated_ids.includes(agedId));
	const summary = mem.conn.query("SELECT id, timestamp FROM episodic_memory WHERE summary_of = ? AND source = 'sleep_consolidation'").get(agedId);
	assert.ok(summary);
	const derived = mem.conn.query("SELECT timestamp FROM facts WHERE source_msg_id = ? AND object = '23seconds'").get(summary.id);
	const isoUtc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
	check("production summary and extracted fact timestamps use ISO UTC",
		isoUtc.test(summary.timestamp ?? "") && isoUtc.test(derived?.timestamp ?? ""), JSON.stringify([summary.timestamp, derived?.timestamp]));
	assert.ok(await state.rememberScoped("Trigger ordinary working-memory trim", { scope: "bank" }));
	check("real sleep plus TTL trim retains the consolidated origin",
		!!mem.conn.query("SELECT 1 FROM working_memory WHERE id = ? AND consolidated_at IS NOT NULL").get(agedId));
	const extractedText = await manual("23seconds");
	const factLine = extractedText.split("\n").find(line => line.includes(`memory://${summary.id}`)) ?? "";
	check("the real sleep summary's extracted metric recalls as an unverified hypothesis after TTL trim",
		factLine.startsWith(`- ${unverified}23seconds`), extractedText);
} finally {
	await state.dispose({ consolidate: false });
	closeFixtureStores();
	rmSync(root, { recursive: true, force: true });
}
assert.deepEqual(failures, []);
if (process.argv[2] === undefined) roundtrip(memoryBaselineRevision, true);
