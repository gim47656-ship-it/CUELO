import { expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { classifyFailure, failureSignatures, runPool, summarizeStage } from "../../../patches/core-bump-verify";

function exit(code: number | null, signal: string | null = null, error?: string) {
	return { code, signal, error, log: "/tmp/test.log", seconds: 0.1 };
}

test("only reproduced failure signatures are known", () => {
	const known = ["check:known"];
	const newFailure = ["check:known", "check:regression"];
	expect(classifyFailure(exit(0), exit(1), [], known)).toBe("pass");
	expect(classifyFailure(exit(1), exit(1), known, known)).toBe("known");
	expect(classifyFailure(exit(1), exit(1), newFailure, known)).toBe("new");
	expect(classifyFailure(exit(1), exit(0), known, [])).toBe("new");
	expect(classifyFailure(exit(1), undefined, known, [])).toBe("new");
	expect(classifyFailure(exit(124), exit(124), known, known)).toBe("new");
	expect(classifyFailure(exit(1), exit(1, null, "unavailable"), known, known)).toBe("new");
	expect(classifyFailure(exit(null, "SIGKILL"), exit(null, "SIGKILL"), known, known)).toBe("new");
	expect(classifyFailure(exit(1), exit(1), [], [])).toBe("new");
});

test("log signatures distinguish assertion sites and ignore scratch paths", () => {
	const fixture = (scratch: string, line: number) => [
		`  FAIL  sandbox check ${scratch}/work`,
		"AssertionError: Expected values to be strictly equal:",
		`      at ${scratch}/fixture.ts:${line}:12`,
	].join("\n");
	const old = failureSignatures(fixture("/tmp/old-home", 4), "fixture.ts");
	expect(failureSignatures(fixture("/tmp/new-home", 4), "fixture.ts")).toEqual(old);
	expect(classifyFailure(exit(1), exit(1), failureSignatures(fixture("/tmp/new-home", 6), "fixture.ts"), old)).toBe("new");
	const loadError = failureSignatures("error: Cannot find module './helper' from '/tmp/old/t.ts'", "fixture.ts");
	expect(classifyFailure(exit(1), exit(1), old, loadError)).toBe("new");
	expect(loadError).toEqual([]);
	for (const diagnostic of ["  RangeError: new crash", "AssertionError [ERR_ASSERTION]: extra assertion", "ENOENT: new failure"]) {
		const mixed = failureSignatures(`FAIL  known\n${diagnostic}`, "fixture.ts");
		expect(classifyFailure(exit(1), exit(1), mixed, ["check:known"])).toBe("new");
	}
	expect(failureSignatures("Error: bad /checkout/node_modules/@oh-my-pi/pi-coding-agent/src/a.ts", "fixture.ts", "/checkout/node_modules/@oh-my-pi"))
		.toEqual(failureSignatures("Error: bad /tmp/old/node_modules/@oh-my-pi/pi-coding-agent/src/a.ts", "fixture.ts", "/tmp/old/node_modules/@oh-my-pi"));
});

test("pool bounds concurrency and returns input order even when jobs finish out of order", async () => {
	const gates = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
	const started = gates.map(() => Promise.withResolvers<void>());
	const seen: number[] = [];
	const result = runPool([10, 20, 30, 40], 2, async (value, i) => {
		seen.push(i);
		started[i]!.resolve();
		await gates[i]!.promise;
		return value * 2;
	});
	expect(seen).toEqual([0, 1]);
	gates[1]!.resolve();
	await started[2]!.promise;
	expect(seen).toEqual([0, 1, 2]);
	gates[2]!.resolve();
	await started[3]!.promise;
	gates[3]!.resolve();
	gates[0]!.resolve();
	expect(await result).toEqual([20, 40, 60, 80]);
	expect(await runPool([], 3, async () => 1)).toEqual([]);
});

test("pool joins existing workers and does not start more after a runner error", async () => {
	const rejected = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const first = Promise.withResolvers<void>();
	const seen: string[] = [];
	const result = runPool(["bad", "running", "queued"], 2, async item => {
		seen.push(item);
		if (item === "bad") {
			await first.promise;
			throw new Error("runner error");
		}
		await release.promise;
		seen.push("drained");
	}).catch(error => {
		seen.push(error.message);
		rejected.resolve();
	});
	first.resolve();
	await Promise.resolve();
	await Promise.resolve();
	expect(seen).toEqual(["bad", "running"]);
	release.resolve();
	await rejected.promise;
	await result;
	expect(seen).toEqual(["bad", "running", "drained", "runner error"]);
});

test("known failures stay in the short passing summary; new failures fail the stage", () => {
	const matrix = { stage: "core-matrix", seconds: 1.24, counts: "1/2 passed, 1 known", failures: [], commands: [] } as const;
	expect(summarizeStage({ ...matrix, failures: [], commands: [] })).toBe("PASS core-matrix: 1/2 passed, 1 known (1.2s)");
	expect(summarizeStage({ ...matrix, counts: "1/2 passed, 1 new", failures: [{ name: "regression" }], commands: [] })).toBe("FAIL core-matrix: 1/2 passed, 1 new (1.2s)");
});

const verifyPath = "Tools/OMP_Global_Config/patches/core-bump-verify.ts";
const packageNames = ["pi-coding-agent", "pi-ai", "pi-tui", "pi-utils", "pi-agent-core", "omptype", "pi-wire", "omp-stats", "pi-catalog", "pi-mnemopi", "pi-natives", "snapcompact"];
const old = "19.3.0";
const next = "19.4.0";

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "verify-state-test-"));
	const patches = dirname(verifyPath);
	const put = (file: string, text: string) => {
		const path = join(root, file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
	};
	put("package.json", JSON.stringify({ name: "verify-fixture", version: "1.0.0" }));
	for (const file of [verifyPath, `${patches}/core-bump-state.ts`, `${patches}/core-memory-baseline.mjs`]) {
		mkdirSync(join(root, dirname(file)), { recursive: true });
		copyFileSync(resolve(import.meta.dir, "../../../../../", file), join(root, file));
	}
	for (const version of [old, next]) {
		for (const pkg of packageNames) put(`cache/${version}/pristine/node_modules/@oh-my-pi/${pkg}/package.json`, JSON.stringify({ version }));
		put(`cache/${version}/pristine/node_modules/@oh-my-pi/pi-coding-agent/src/sdk.ts`, "// sdk");
		put(`cache/${version}/pristine/node_modules/@oh-my-pi/pi-coding-agent/src/memories/index.ts`, "// memories");
	}
	// The matrix compares both SDKs. Give its old checkout a private dependency
	// cache so this state-machine test never has to install an SDK from npm.
	const platform = `${process.platform}-${process.arch}`;
	for (const pkg of ["pi-coding-agent", `pi-natives-${platform}`]) {
		put(`.cache/cuelo-ci-local/pristine/${platform}-${old}/node_modules/@oh-my-pi/${pkg}/package.json`, JSON.stringify({ version: old }));
	}
	put("node_modules/@oh-my-pi/pi-coding-agent/package.json", JSON.stringify({ version: next }));
	put(`${patches}/apply-core-patch.mjs`, 'console.log("  applied   fixture");');
	// An inherited GIT_DIR or index would redirect Git in the fixture and in the verifier it starts to the caller's repository.
	const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
	const git = (...args: string[]) => {
		const result = Bun.spawnSync(["git", ...args], { cwd: root, env: gitEnv });
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		return result.stdout.toString().trim();
	};
	git("init", "-q");
	git("add", "--", `${patches}/apply-core-patch.mjs`);
	const base = git("write-tree");
	put(`${patches}/apply-core-patch-cli-test.ts`, "");
	put(`${patches}/core-patch-test.ts`, 'console.log("PASS  사용자 셸 PTY");');
	put(`${patches}/core-anthropic-cache-ttl-test.ts`, "");
	put(`${patches}/validate-harness-policy.mjs`, "");
	put(`${patches}/build-agents.mjs`, "");
	put("bin/ci-local.mjs", "");
	put(".github/scripts/public-notes-scan.py", "");
	put(`${patches}/core-sdk-async-scope-test.ts`, "");
	put("Tools/CUELO_Setup/files/set-release-version.test.js", "");
	const start = (name: string, stages: string, ...args: string[]) => Bun.spawn(
		[process.execPath, verifyPath, "--old", old, "--new", next, "--stages", stages, "--cache", "cache", "--json", name,
			...(stages.split(",").includes("roundtrip") ? ["--base", base] : []), ...args],
		{ cwd: root, env: { ...gitEnv, HOME: root, XDG_CACHE_HOME: join(root, ".cache") }, stdout: "pipe", stderr: "pipe" },
	);
	const report = (name: string) => JSON.parse(readFileSync(join(root, name), "utf8"));
	const collect = async (proc: ReturnType<typeof start>) => {
		const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
		return { code, stdout, stderr };
	};
	const run = async (name: string, stages: string, ...args: string[]) => {
		const result = await collect(start(name, stages, ...args));
		return { ...result, report: report(name) };
	};
	return { root, put, start, collect, run, report, close: () => rmSync(root, { recursive: true, force: true }) };
}

test("partial and full verification emit different next actions and never overwrite a report", async () => {
	const f = fixture();
	try {
		const one = await f.run("one.json", "roundtrip,sdk");
		expect(one.code).toBe(0);
		expect(one.stdout).toMatch(/PASS old patch identity \([0-9a-f]+, 19\.3\.0\): patched trees are byte-identical/);
		expect(one.report.stages[0].commands.some(({ name }: { name: string }) => name === "old-patch-identity-diff")).toBe(true);
		expect(one.report.verdict).toBe("partial-pass");
		expect(one.report.state).toBe("READY");
		expect(one.stdout).toMatch(/STATE READY: remaining stages: core-matrix, app\nNEXT .*--stages core-matrix,app\n$/);
		expect(one.report.next.command).toEqual(one.report.nextCommand);
		const blocked = await f.collect(f.start("one.json", "roundtrip"));
		expect(blocked.code).toBe(1);
		expect(blocked.stdout).toMatch(/STATE BLOCKED:.*\nNEXT none\n$/);
		expect(f.report("one.json")).toEqual(one.report);

		const full = await f.run("full.json", "roundtrip,core-matrix,sdk,app");
		expect(full.code).toBe(0);
		const matrix = full.report.stages.find(({ stage }: { stage: string }) => stage === "core-matrix");
		expect(matrix.commands).toContainEqual(expect.objectContaining({ name: "baseline-dependencies-copy" }));
		expect(full.report).toMatchObject({ verdict: "full-pass", scope: "full", state: "PASS", nextCommand: null });
		expect(full.stdout).toMatch(/STATE PASS: all four stages passed\nNEXT none\n$/);
	} finally { f.close(); }
}, 60_000 * (Number(process.env.CUELO_TEST_DEADLINE_SCALE) || 1));

test("SIGINT writes finished stages and retries only failed or unfinished selections", async () => {
	const f = fixture();
	try {
		const behavior = "Tools/OMP_Global_Config/patches/core-sdk-async-scope-test.ts";
		const marker = join(f.root, "sdk-started");
		f.put(behavior, `await Bun.write(${JSON.stringify(marker)}, ""); await Bun.sleep(30000);`);
		const running = f.start("interrupted.json", "roundtrip,sdk,app");
		try {
			const deadline = Date.now() + 8_000;
			while (!existsSync(marker) && running.exitCode === null && Date.now() < deadline) await Bun.sleep(10);
			expect(existsSync(marker)).toBe(true);
			expect(existsSync(join(f.root, "interrupted.json"))).toBe(false);
		} finally { if (running.exitCode === null) running.kill("SIGINT"); }
		const stopped = await f.collect(running);
		expect(stopped.code).toBe(130);
		expect(stopped.stdout).toMatch(/STATE RETRY: interrupted; rerun: sdk, app\nNEXT .*--stages sdk,app\n$/);
		const interrupted = f.report("interrupted.json");
		expect(interrupted).toMatchObject({ state: "RETRY", verdict: "failed" });
		expect(interrupted.stages.map((row: { stage: string }) => row.stage)).toEqual(["roundtrip"]);
		expect(interrupted.next.command).toEqual(interrupted.nextCommand);
		expect(interrupted.next.command.slice(-2)).toEqual(["--stages", "sdk,app"]);

		f.put(behavior, "process.exit(1);");
		const failed = await f.run("failed.json", "roundtrip,sdk");
		expect(failed.code).toBe(1);
		expect(failed.stdout).toMatch(/STATE RETRY: fix failures, then retry: sdk\nNEXT .*--stages sdk\n$/);
		expect(failed.report).toMatchObject({ state: "RETRY", newFailures: 1 });

		f.put("node_modules/@oh-my-pi/pi-coding-agent/package.json", JSON.stringify({ version: old }));
		const blocked = await f.run("blocked.json", "sdk");
		expect(blocked.code).toBe(1);
		expect(blocked.report).toMatchObject({ state: "BLOCKED", nextCommand: null, next: { command: null } });
		expect(blocked.stdout).toMatch(/STATE BLOCKED: Installed core is 19\.3\.0, expected 19\.4\.0.*\nNEXT none\n$/);
		const missing = await f.run("missing.json", "roundtrip", "--live-copy");
		expect(missing.code).toBe(1);
		expect(missing.report).toMatchObject({ state: "BLOCKED", nextCommand: null });
		expect(missing.stdout).toMatch(/STATE BLOCKED: Live core is missing;.*\nNEXT none\n$/);
	} finally { f.close(); }
}, 15_000);

test("live roundtrip accepts only the notice edits after revert", async () => {
	const f = fixture();
	try {
		const pristine = `cache/${next}/pristine/node_modules/@oh-my-pi`;
		const live = "cuelo-run/node_modules/@oh-my-pi";
		const notices = ["orchestrate", "ultrathink", "workflow"].map(topic => `pi-coding-agent/src/prompts/system/${topic}-notice.md`);
		for (const version of [old, next]) {
			for (const file of notices) f.put(`cache/${version}/pristine/node_modules/@oh-my-pi/${file}`, "upstream\n");
		}
		for (const pkg of packageNames) f.put(`${live}/${pkg}/package.json`, JSON.stringify({ version: next }));
		f.put(`${live}/pi-coding-agent/src/sdk.ts`, "// sdk");
		f.put(`${live}/pi-coding-agent/src/memories/index.ts`, readFileSync(join(f.root, pristine, "pi-coding-agent/src/memories/index.ts"), "utf8"));
		for (const file of notices) f.put(`${live}/${file}`, "upstream\n<!-- notice -->\n");
		const clean = await f.run("live.json", "roundtrip", "--live-copy");
		expect(clean.stdout).toMatch(/PASS roundtrip: 3\/3 clean/);
		expect(clean.code).toBe(0);

		// The fixture patch script reverts nothing, so a leftover core edit must still fail.
		f.put(`${live}/pi-coding-agent/src/memories/index.ts`, "// memories, patched");
		const leftover = await f.run("leftover.json", "roundtrip", "--live-copy");
		expect(leftover.code).toBe(1);
		expect(leftover.stderr).toContain("roundtrip/live-diff");
		expect(leftover.stderr).toContain("Expected only the three notice edits from apply-notices.mjs to remain");
		expect(leftover.stderr).toMatch(/pi-coding-agent\/src\/memories\/index\.ts and .* differ/);
	} finally { f.close(); }
}, 15_000 * (Number(process.env.CUELO_TEST_DEADLINE_SCALE) || 1));
