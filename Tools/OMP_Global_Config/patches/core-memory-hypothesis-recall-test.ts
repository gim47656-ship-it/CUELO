// Run against an isolated patched core: OMP_CORE_PATCH_TARGET=<copy> bun run patches/core-memory-hypothesis-recall-test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { constants, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { corePatchTargetFiles } from "./apply-core-patch.mjs";
import { settingsLike } from "./core-test-settings";

if (process.argv[2] === "--roundtrip") {
	roundtrip(process.argv[3] ?? "HEAD");
	process.exit(0);
}

// Same isolated HOME and previous Git patch blob as core-upgrade-path-test.ts.
function roundtrip(base: string): void {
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
		writeFileSync(previous, run(fresh, "git", ["show", `${base}:Tools/OMP_Global_Config/patches/apply-core-patch.mjs`]));
		copy(scope, fresh);
		assert.match(run(fresh, "node", [patch, "--revert"]), /^복원 완료/m);
		copy(fresh, upgrade);
		assert.match(run(upgrade, "node", [previous]), /^적용 완료/m);
		assert.match(run(upgrade, process.execPath, [import.meta.path, "--write-transcript", legacyTranscript]), /^PASS wrote unlabeled recall/m);
		for (const [label, packages] of [["fresh", fresh], ["upgrade", upgrade]]) {
			assert.match(run(packages, "node", [patch]), /^적용 완료/m);
			assert.match(run(packages, "node", [patch, "--check"]), /^APPLIED/m);
			const before = bytes(packages);
			assert.match(run(packages, "node", [patch]), /^SKIP/m);
			assert.deepEqual(bytes(packages), before, `${label} re-apply retains identical module bytes`);
			assert.match(run(packages, "node", [patch, "--check"]), /^APPLIED/m);
			console.log(`PASS ${label}: apply, --check, SKIP re-apply, unchanged bytes`);
			console.log(run(packages, process.execPath, [import.meta.path]).trimEnd());
			if (label === "upgrade") console.log(run(packages, process.execPath, [import.meta.path, "--read-transcript", legacyTranscript]).trimEnd());
		}
		assert.deepEqual(bytes(upgrade), bytes(fresh), "all fresh and upgraded patch target bytes match");
		console.log("PASS all fresh and upgraded patch target bytes match");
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
const core = resolve(target, "src");
const stateMod = await import(`${core}/mnemopi/state.ts`);
const { mnemopiBackend } = await import(`${core}/mnemopi/backend.ts`);
const { LearnTool } = await import(`${core}/tools/learn.ts`);
const { MemoryRecallTool } = await import(`${core}/tools/memory-recall.ts`);
const { MemoryReflectTool } = await import(`${core}/tools/memory-reflect.ts`);
await stateMod.loadMnemopi();
await stateMod.loadMnemopiCore();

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
	const meta = JSON.parse(state.memory.conn.query("SELECT metadata_json FROM working_memory WHERE id = ?").get(id).metadata_json);
	assert.equal(meta.kind, "hypothesis");
	assert.equal(meta.citations, undefined);
	assert.ok(state.rememberScoped("Legacyshoal current tuning", { source: "coding-agent-learn", metadata: { kind: "obsolete" }, scope: "bank" }));
	assert.ok(state.rememberScoped("Basaltpreference current tuning", { source: "coding-agent-learn", metadata: { kind: "preference" }, scope: "bank" }));

	// Store a deterministic extraction result with the same link used by production facts.
	// Only the fact matches its query, so a success cannot borrow the label from its original row.
	const now = new Date().toISOString();
	const insertFact = state.memory.conn.query("INSERT INTO facts (fact_id, session_id, subject, predicate, object, timestamp, source_msg_id, confidence, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
	insertFact.run("fact-hypothesis", state.memory.beam.sessionId, "valve", "timing", "Quarryderived timing drift", now, id, 0.9, now);
	const summaryId = state.memory.beam.consolidateToEpisodic("Cobaltsettled valve timing drift", [id]);
	insertFact.run("fact-summary", state.memory.beam.sessionId, "valve", "timing", "Denimderived timing drift", now, summaryId, 0.9, now);

	const auto = async (query: string): Promise<string> => (await mnemopiBackend.beforeAgentStartPrompt(session, query))?.context ?? "";
	const manual = async (query: string) => String((await recall.execute("test-recall", { query })).content[0]?.text);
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

	const outerId = state.memory.beam.consolidateToEpisodic("Outerquartz valve timing", [summaryId]);
	insertFact.run("fact-outer", state.memory.beam.sessionId, "valve", "timing", "Outerjasper timing drift", now, outerId, 0.9, now);
	state.memory.conn.query("UPDATE episodic_memory SET metadata_json = ? WHERE id = ?")
		.run(JSON.stringify({ kind: "evidence" }), summaryId);
	for (const [surface, render] of [["auto", auto], ["manual", manual]] as const) {
		const nested = await render("Outerquartz");
		const nestedFact = await render("Outerjasper");
		check(`${surface}: nested summary retains the original hypothesis`, nested.includes(`- ${unverified}Outerquartz`), nested);
		check(`${surface}: nested fact retains the original hypothesis and immediate origin`,
			nestedFact.includes(`- ${unverified}Outerjasper`) && nestedFact.includes(`memory://${outerId}`), nestedFact);
	}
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
	state.memory.conn.query("UPDATE working_memory SET timestamp = ? WHERE id = ?")
		.run(new Date(Date.now() - 48 * 3600_000).toISOString(), agedId);
	const consolidation = state.memory.beam.sleep();
	assert.ok(consolidation.consolidated_ids.includes(agedId));
	const summary = state.memory.conn.query("SELECT id FROM episodic_memory WHERE summary_of = ? AND source = 'sleep_consolidation'").get(agedId);
	assert.ok(summary);
	assert.ok(state.rememberScoped("Trigger ordinary working-memory trim", { scope: "bank" }));
	check("real sleep plus TTL trim retains the consolidated origin",
		!!state.memory.conn.query("SELECT 1 FROM working_memory WHERE id = ? AND consolidated_at IS NOT NULL").get(agedId));
	const extractedText = await manual("23seconds");
	const factLine = extractedText.split("\n").find(line => line.includes(`memory://${summary.id}`)) ?? "";
	check("the real sleep summary's extracted metric recalls as an unverified hypothesis after TTL trim",
		factLine.startsWith(`- ${unverified}23seconds`), extractedText);
} finally {
	await state.dispose({ consolidate: false });
	rmSync(root, { recursive: true, force: true });
}
assert.deepEqual(failures, []);
