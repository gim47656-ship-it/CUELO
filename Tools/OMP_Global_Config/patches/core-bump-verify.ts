#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { setMaxListeners } from "node:events";
import { constants, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { printState, type BumpState, type Next } from "./core-bump-state";
import { readMemoryBaseline } from "./core-memory-baseline.mjs";

const root = resolve(import.meta.dir, "../../..");
const harnessPath = "Tools/OMP_Global_Config";
const harness = join(root, harnessPath);
const patches = join(harness, "patches");
const setup = join(root, "Tools/CUELO_Setup/files");
const patch = join(patches, "apply-core-patch.mjs");
const scopePath = "node_modules/@oh-my-pi";
const codingAgent = "pi-coding-agent";
const installedCore = join(root, scopePath, codingAgent);
const packages = [codingAgent, "pi-ai", "pi-tui", "pi-utils", "pi-agent-core", "omptype", "pi-wire", "omp-stats", "pi-catalog", "pi-mnemopi", "pi-natives", "snapcompact"];
const bothTargetTests = new Set(["core-anthropic-cache-ttl-test.ts"]);
const stages = ["roundtrip", "core-matrix", "sdk", "app"] as const;
type Stage = typeof stages[number];
const usage = `Usage: bun ${harnessPath}/patches/core-bump-verify.ts --old <version> --new <version> [--base <rev>] [--live-copy] [--stages ${stages.join(",")}] [--json <path>]\nOptions: --base <rev> (old patch revision for roundtrip; default: HEAD), --cache <path> (default: CUELO_CORE_CACHE or /tmp/cuelo-core-cache), --jobs <count> (default: available CPUs), --test-file <path> (focused matrix only; requires --stages core-matrix).`;

function parseArgs(args: string[]) {
	const values = new Map<string, string>();
	let liveCopy = false;
	for (let i = 0; i < args.length; i++) {
		const flag = args[i]!;
		if (flag === "--live-copy" && !liveCopy) {
			liveCopy = true;
			continue;
		}
		if (!["--old", "--new", "--base", "--stages", "--json", "--cache", "--jobs", "--test-file"].includes(flag) || values.has(flag)) {
			throw new Error(`Unexpected option: ${flag}`);
		}
		const value = args[++i];
		if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}`);
		values.set(flag, value);
	}
	function version(flag: string) {
		const value = values.get(flag);
		if (!value || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(value)) throw new Error(`${flag} requires an exact version`);
		return value;
	}
	const requested = values.get("--stages")?.split(",") ?? stages;
	const selected = stages.filter(stage => (requested as readonly string[]).includes(stage));
	if (selected.length !== requested.length) throw new Error(`Invalid or repeated stages: ${requested.join(",")}`);
	if (liveCopy && !selected.includes("roundtrip")) throw new Error("--live-copy requires roundtrip");
	const testFile = values.get("--test-file");
	if (testFile && values.get("--stages") !== "core-matrix") throw new Error("--test-file requires --stages core-matrix");
	const jobs = Number(values.get("--jobs") ?? availableParallelism());
	if (!Number.isSafeInteger(jobs) || jobs < 1) throw new Error("--jobs requires a positive integer");
	return { old: version("--old"), next: version("--new"), base: values.get("--base") ?? "HEAD", selected, liveCopy, testFile: testFile && resolve(testFile), jobs,
		json: values.get("--json"), cache: resolve(values.get("--cache") ?? process.env.CUELO_CORE_CACHE ?? "/tmp/cuelo-core-cache") };
}

type Options = ReturnType<typeof parseArgs>;
type Outcome = { code: number | null; signal: string | null; log: string; seconds: number; error?: string };
type Failure = { name: string; outcome?: Outcome; detail?: string };
type StageResult = {
	stage: Stage; seconds: number; counts: string; failures: Failure[]; commands: { name: string; outcome: Outcome }[];
	matrix?: { name: string; status: ReturnType<typeof classifyFailure>; initial: Outcome; retry?: Outcome; old?: Outcome }[];
};
type Env = Record<string, string | undefined>;

export async function runPool<T, R>(items: readonly T[], limit: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	let failure: { error: unknown } | undefined;
	await Promise.all(Array.from({ length: Math.min(items.length, limit) }, async () => {
		while (!failure && next < items.length) {
			const index = next++;
			try { results[index] = await work(items[index]!, index); }
			catch (error) { failure ??= { error }; }
		}
	}));
	if (failure) throw failure.error;
	return results;
}

const passed = (outcome: Outcome) => outcome.code === 0 && !outcome.error && !outcome.signal;
const testFailure = (outcome: Outcome) => outcome.code === 1 && !outcome.error && !outcome.signal;

export function failureSignatures(log: string, filename: string, coreScope = ""): string[] {
	const lines = log.replace(/\x1b\[[0-9;]*m/g, "").split("\n");
	const normalize = (text: string) => (coreScope ? text.replaceAll(`${coreScope}/`, "<core packages>/") : text)
		.replace(/\/(?:var\/)?tmp\/[^\s"'\\,)}\]]+/g, "<temporary path>").trim();
	// Bun and Node vary the label, optional error code, and indentation of uncaught errors.
	const errorLine = /^[ \t]*([A-Za-z][\w.-]*(?: \[[A-Z][A-Z_\d]+\])?: .+)/;
	const signatures: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (/^[ \t]*(?:SyntaxError:|(?:Error|error): (?:Cannot (?:find|resolve|load) (?:module|package)|Could not resolve|Module not found))/.test(line)) return [];
		const check = /^\s*FAIL\s+(.+)/.exec(line);
		if (check) {
			signatures.push(`check:${normalize(check[1]!)}`);
			continue;
		}
		const error = errorLine.exec(line);
		if (!error) continue;
		let site: string | undefined;
		for (let j = i + 1; j < lines.length; j++) {
			const stack = lines[j]!;
			if (errorLine.test(stack)) break;
			const index = stack.lastIndexOf(`${filename}:`);
			if (index >= 0 && /^\s*at /.test(stack)) {
				site = stack.slice(index).match(/^[^:]+:\d+:\d+/)?.[0];
				break;
			}
		}
		// An assertion site distinguishes identical generic messages emitted by different assertions.
		signatures.push(`${normalize(error[1]!)}${site ? ` @ ${site}` : ""}`);
	}
	return signatures;
}

export function classifyFailure(current: Outcome, old: Outcome | undefined, currentSignatures: readonly string[], oldSignatures: readonly string[]): "pass" | "known" | "new" {
	if (passed(current)) return "pass";
	if (!testFailure(current) || !old || !testFailure(old) || !currentSignatures.length) return "new";
	const unmatched = [...oldSignatures];
	for (const signature of currentSignatures) {
		const match = unmatched.indexOf(signature);
		if (match < 0) return "new";
		unmatched.splice(match, 1);
	}
	return "known";
}

export function summarizeStage(result: StageResult): string {
	return `${result.failures.length ? "FAIL" : "PASS"} ${result.stage}: ${result.counts} (${result.seconds.toFixed(1)}s)`;
}

const secondsSince = (start: number) => (performance.now() - start) / 1000;
const logText = (attempt: Outcome) => readFileSync(attempt.log, "utf8");
const isWithin = (parent: string, path: string) => {
	const suffix = relative(parent, path);
	return suffix === "" || (suffix !== ".." && !suffix.startsWith(`..${sep}`) && !suffix.startsWith(sep));
};

function command(log: string, argv: string[], cwd: string, env: Env, signal: AbortSignal): Promise<Outcome> {
	signal.throwIfAborted();
	const started = performance.now();
	const fd = openSync(log, "wx", 0o600);
	return new Promise(resolveAttempt => {
		let error: string | undefined;
		try {
			const child = spawn(argv[0]!, argv.slice(1), { cwd, detached: true, env: { NODE_ENV: process.env.NODE_ENV, ...env }, stdio: ["ignore", fd, fd] });
			let deadline: ReturnType<typeof setTimeout> | undefined;
			let escalation: Promise<void> | undefined;
			const send = (kind: NodeJS.Signals | 0) => {
				if (!child.pid) return false;
				try { process.kill(-child.pid, kind); return true; }
				catch (issue) {
					if ((issue as NodeJS.ErrnoException).code === "ESRCH") return false;
					error ??= String(issue);
					return true;
				}
			};
			const abort = () => {
				if (!send("SIGTERM")) return;
				escalation = new Promise(done => {
					deadline = setTimeout(() => { send("SIGKILL"); done(); }, 5_000);
				});
			};
			signal.addEventListener("abort", abort, { once: true });
			child.on("error", issue => { error = issue.message; });
			child.on("close", async (code, childSignal) => {
				signal.removeEventListener("abort", abort);
				// A closed group leader does not mean descendants have exited.
				if (escalation && send(0)) await escalation;
				else clearTimeout(deadline);
				resolveAttempt({ code, signal: childSignal, log, seconds: secondsSince(started), error });
			});
		} finally {
			closeSync(fd);
		}
	});
}

class PreconditionError extends Error {}

class StageError extends Error {
	constructor(readonly failure: Failure) { super(failure.name); }
}

class Verification {
	readonly logs = mkdtempSync("/tmp/cuelo-core-verify-");
	private readonly scratch = join(this.logs, "scratch");
	private readonly stop = new AbortController();
	private readonly env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
		!/^(?:OMP|PI|CUELO|MNEMOPI|EGO_LITE|EGO_BROWSER|PLUGIN_LAB|XDG)_|^(?:NODE_PATH|BUN_CONFIG|BUN_INSTALL_CACHE_DIR|APPDATA|LOCALAPPDATA|RUNNER_TEMP|GITHUB_ACTIONS)$/i.test(key)));
	private results: StageResult[] = [];
	private current!: StageResult;
	private oldRoundtrip?: string;
	private readonly userHome = homedir();

	constructor(private readonly options: Options) {}

	private isolated(name: string, extra: Env = {}): Env {
		const home = join(this.scratch, "homes", name);
		mkdirSync(home, { recursive: true, mode: 0o700 });
		return { ...this.env, HOME: home, USERPROFILE: home, ...extra };
	}

	private async run(name: string, argv: string[], cwd = root, env = this.env): Promise<Outcome> {
		const outcome = await command(join(this.logs, `${name}.log`), argv, cwd, env, this.stop.signal);
		this.current.commands.push({ name, outcome });
		return outcome;
	}

	private assert(name: string, outcome: Outcome, detail?: string) {
		if (detail || outcome.code !== 0 || outcome.error || outcome.signal) throw new StageError({ name, outcome, detail });
	}

	private async checked(name: string, argv: string[], cwd?: string, env?: Env): Promise<Outcome> {
		const outcome = await this.run(name, argv, cwd, env);
		this.assert(name, outcome);
		return outcome;
	}

	private packageVersion(path: string): string | undefined {
		const manifest = join(path, "package.json");
		return existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")).version : undefined;
	}

	private pristine(version: string): string {
		const path = join(this.options.cache, version, "pristine", scopePath);
		const missing = packages.filter(pkg => this.packageVersion(join(path, pkg)) !== version);
		if (missing.length) {
			const cache = this.options.cache === "/tmp/cuelo-core-cache" ? "" : `CUELO_CORE_CACHE='${this.options.cache.replaceAll("'", "'\\''")}' `;
			throw new PreconditionError(`Missing or mismatched pristine packages for ${version} at ${path}: ${missing.join(", ")}. Run: ${cache}bun ${harnessPath}/patches/core-bump-survey.ts fetch ${version}`);
		}
		return path;
	}

	private refuseLiveWrite(path: string) {
		const live = join(this.userHome, "cuelo-run");
		const liveRoot = existsSync(live) ? realpathSync(live) : live;
		if (isWithin(liveRoot, path) || isWithin(live, path)) throw new PreconditionError(`Refusing to write through the live checkout: ${path}`);
	}

	private assertCheckoutWritable() {
		for (const path of [root, join(root, "node_modules"), join(root, scopePath), installedCore, join(root, ".next")]) {
			if (existsSync(path)) this.refuseLiveWrite(realpathSync(path));
		}
	}

	private checkInstalledVersion() {
		this.assertCheckoutWritable();
		const actual = this.packageVersion(installedCore);
		if (actual !== this.options.next) throw new PreconditionError(`Installed core is ${actual ?? "missing"}, expected ${this.options.next} at ${installedCore}. Install the pinned dependencies and run bun run --shell=bun prepare:source.`);
	}

	private async patchRun(label: string, target: string, operation: string, home: string, allowLegacy = false, script = patch): Promise<void> {
		const name = `${label}-${operation}`;
		const option = operation === "revert" ? "--revert" : operation.endsWith("check") ? "--check" : undefined;
		const outcome = await this.run(name, [process.execPath, script, ...(option ? [option] : [])], script === patch ? root : dirname(script), this.isolated(home, { OMP_CORE_PATCH_TARGET: target }));
		const statuses = [...logText(outcome).matchAll(/^  (applied|appliable|legacy|anchor-lost|ambiguous|missing-file) +/gm)].map(match => match[1]);
		const unresolved = statuses.filter(status => status === "anchor-lost" || status === "ambiguous" || status === "missing-file");
		if (unresolved.length) throw new StageError({ name, outcome, detail: `${unresolved.length} unresolved patch entries; see full log` });
		if (allowLegacy && outcome.code === 1 && !outcome.error && !outcome.signal && statuses.includes("legacy") && statuses.every(status => status === "applied" || status === "legacy")) return;
		this.assert(name, outcome, option === "--check" && (!statuses.length || statuses.some(status => status !== "applied" && !(allowLegacy && status === "legacy")))
			? "Expected all entries applied" : undefined);
	}

	private async diffPackages(label: string, pristine: string, work: string, installed?: string) {
		const name = `${label}-diff`;
		const native = `pi-natives-${process.platform}-${process.arch}`;
		const env = { ...this.env, LC_ALL: "C" };
		const diff = await this.run(name, ["diff", "-rq", "--exclude=omp-stats", ...(installed ? [`--exclude=${native}`] : []), pristine, work], root, env);
		if (installed) {
			const expected = ["src/memories/index.ts", ...["orchestrate", "ultrathink", "workflow"].map(topic => `src/prompts/system/${topic}-notice.md`)]
				.map(file => `Files ${join(pristine, codingAgent, file)} and ${join(work, codingAgent, file)} differ`).sort();
			// npm may resolve a dependency below the installed package (Oracle
			// has a nested yaml); the package tarball cannot contain that tree.
			const installedDependencies = `Only in ${join(work, codingAgent)}: node_modules`;
			const installedNodeModules = join(installed, codingAgent, "node_modules");
			const workNodeModules = join(work, codingAgent, "node_modules");
			if (existsSync(installedNodeModules) || existsSync(workNodeModules)) {
				await this.checked(`${name}-nested`, ["diff", "-rq", installedNodeModules, workNodeModules], root, env);
			}
			const actual = logText(diff).trimEnd().split("\n").filter(line => line !== installedDependencies).sort();
			if (diff.code !== 1 || diff.error || diff.signal || actual.length !== expected.length || actual.some((line, i) => line !== expected[i])) {
				throw new StageError({ name, outcome: diff, detail: "Expected only the four independent native-runtime and notice edits to remain" });
			}
		} else this.assert(name, diff);
		await this.checked(`${name}-omp-stats`, ["diff", "-rq", "--exclude=node_modules", join(pristine, "omp-stats"), join(work, "omp-stats")], root, env);
	}

	private async compareOldPatch(original: string, working: string) {
		const base = this.options.base;
		const previous = await this.checked("old-patch-base", ["git", "show", "--no-textconv", "--end-of-options", `${base}:${relative(root, patch)}`]);
		const bytes = readFileSync(previous.log);
		const previousDir = join(this.scratch, "previous-patches");
		const previousPatch = join(previousDir, basename(patch));
		const previousTarget = join(this.scratch, "old-base");
		await this.checked("old-patch-base-scripts", ["cp", "-aL", "--reflink=auto", patches, previousDir]);
		writeFileSync(previousPatch, bytes);
		await this.checked("old-patch-base-copy", ["cp", "-aL", "--reflink=auto", original, previousTarget]);
		await this.patchRun("old-base", join(previousTarget, codingAgent), "apply", "old-base", false, previousPatch);
		await this.checked("old-patch-identity-diff", ["diff", "-rq", previousTarget, working], root, { ...this.env, LC_ALL: "C" });
		console.log(`PASS old patch identity (${base}, ${this.options.old}): patched trees are byte-identical`);
	}

	private async roundtrip() {
		const targets = [
			{ label: "old", original: this.pristine(this.options.old), version: this.options.old },
			{ label: "new", original: this.pristine(this.options.next), version: this.options.next },
		];
		if (this.options.liveCopy) {
			const original = join(this.userHome, "cuelo-run", scopePath);
			const version = this.packageVersion(join(original, codingAgent));
			if (version !== this.options.old && version !== this.options.next) throw new PreconditionError(`Live core is ${version ?? "missing"}; expected ${this.options.old} or ${this.options.next} for rollback comparison`);
			targets.push({ label: "live", original, version });
		}
		let clean = 0;
		for (const { label, original, version } of targets) {
			const work = join(this.scratch, `${label}-roundtrip`);
			const target = join(work, codingAgent);
			try {
				// Never leave a symlink that could let the patch script write outside the trial.
				await this.checked(`${label}-copy`, ["cp", "-aL", "--reflink=auto", original, work]);
				if (label === "live") await this.patchRun(label, target, "precheck", label, true);
				await this.patchRun(label, target, "apply", label);
				await this.patchRun(label, target, "check", label);
				await this.patchRun(label, target, "revert", `${label}-empty`);
				await this.diffPackages(label, label === "live" ? this.pristine(version) : original, work, label === "live" ? original : undefined);
				if (label !== "live") {
					await this.patchRun(label, target, "reapply", label);
					await this.patchRun(label, target, "recheck", label);
				}
				if (label === "old") {
					await this.compareOldPatch(original, work);
					this.oldRoundtrip = work;
				}
				clean++;
			} catch (error) {
				this.record(error, `${label} ${version}`);
			}
		}
		this.current.counts = `${clean}/${targets.length} clean (${targets.map(({ label, version }) => `${label}=${version}`).join(", ")})`;
	}

	private async fixtureDependencies(label: string, version: string, sdkSource?: string): Promise<string> {
		const checkout = join(this.scratch, label);
		const scope = join(checkout, scopePath);
		const native = `pi-natives-${process.platform}-${process.arch}`;
		const ciCache = join(process.env.XDG_CACHE_HOME || join(this.userHome, ".cache"), `cuelo-ci-local/pristine/${process.platform}-${process.arch}-${version}`);
		if (sdkSource && this.packageVersion(join(ciCache, scopePath, codingAgent)) === version && this.packageVersion(join(ciCache, scopePath, native)) === version) {
			await this.checked(`${label}-dependencies-copy`, ["cp", "-aL", "--reflink=auto", ciCache, checkout]);
		} else {
			mkdirSync(checkout);
			writeFileSync(join(checkout, "package.json"), JSON.stringify({ name: "core-bump-baseline", private: true,
				dependencies: Object.fromEntries(packages.map(pkg => [`@oh-my-pi/${pkg}`, version])) }));
			await this.checked(`${label}-dependencies-install`, ["bun", "install", "--backend=copyfile", "--ignore-scripts"], checkout,
				this.isolated(`${label}-dependencies`));
		}
		if (realpathSync(scope) !== scope) throw new Error(`Baseline packages must be a physical scratch copy: ${scope}`);
		if (sdkSource) {
			// Keep support dependencies, but use pinned SDK bytes (or the verified roundtrip).
			for (const pkg of packages) rmSync(join(scope, pkg), { recursive: true, force: true });
			await this.checked(`${label}-sdk-copy`, ["cp", "-aL", "--reflink=auto", `${sdkSource}/.`, scope]);
		}
		return checkout;
	}

	private async oldFixture(needsRepoTests: boolean): Promise<{ checkout: string; target: string; backup: string }> {
		const version = this.options.old;
		const backup = join(this.pristine(version), codingAgent);
		const checkout = await this.fixtureDependencies("baseline", version, this.oldRoundtrip ?? dirname(backup));
		const scope = join(checkout, scopePath);
		const target = join(scope, codingAgent);
		if (!this.oldRoundtrip) await this.patchRun("baseline", target, "apply", "baseline-patch");
		await this.patchRun("baseline", target, "check", "baseline-patch");
		mkdirSync(join(checkout, harnessPath), { recursive: true });
		for (const [source, dest] of [[join(harness, "agent"), join(checkout, harnessPath, "agent")], [dirname(setup), join(checkout, "Tools/CUELO_Setup")]]) {
			symlinkSync(source!, dest!, "dir");
		}
		// A copied entrypoint resolves bare @oh-my-pi imports in this checkout rather than the new tree.
		if (needsRepoTests) await this.checked("baseline-tests-copy", ["cp", "-a", "--reflink=auto", patches, join(checkout, harnessPath, "patches")]);
		return { checkout, target, backup };
	}

	private async matrix() {
		this.checkInstalledVersion();
		await this.patchRun("installed", installedCore, "check", "installed-check");
		const backup = join(this.pristine(this.options.next), codingAgent);
		const requested = this.options.testFile;
		if (requested && (!existsSync(requested) || !lstatSync(requested).isFile() || !requested.endsWith(".ts"))) throw new Error(`Not a TypeScript test file: ${requested}`);
		const testFile = requested ? realpathSync(requested) : undefined;
		if (testFile && !isWithin(patches, testFile)) {
			if (isWithin(root, testFile)) throw new Error("Focused probes outside patches/ must live outside the checkout");
			for (let directory = dirname(testFile); ; directory = dirname(directory)) {
				if (existsSync(join(directory, scopePath))) throw new Error(`Focused probe can shadow the selected core via ${join(directory, scopePath)}`);
				if (dirname(directory) === directory) break;
			}
		}
		const files = testFile ? [testFile] : readdirSync(patches).filter(file => /^core-.*-test\.ts$/.test(file)).sort().map(file => join(patches, file));
		if (!files.length) throw new Error(`No core-*-test.ts files in ${patches}`);
		if (!testFile) {
			const missing = [...bothTargetTests].filter(name => !files.some(file => basename(file) === name));
			if (missing.length) throw new Error(`Required both-target test missing from ${patches}: ${missing.join(", ")}`);
		}
		const cliTest = join(patches, "apply-core-patch-cli-test.ts");
		// Start the longest test first, without changing the report order.
		const work = testFile ? files : [cliTest, ...files];
		const memoryTest = "core-memory-hypothesis-recall-test.ts";
		let memoryScope: string | undefined;
		if (work.some(file => basename(file) === memoryTest)) {
			try {
				// This test upgrades from a pinned historical revision, not the previous core.
				const historical = readMemoryBaseline(root);
				if (!historical) throw new Error("No pinned historical memory baseline");
				{
					const cached = join(this.options.cache, historical.version, "pristine", scopePath);
					// Without survey artifacts, install the exact versions in a fresh checkout.
					const checkout = await this.fixtureDependencies("memory-baseline", historical.version,
						existsSync(cached) ? this.pristine(historical.version) : undefined);
					const scope = join(checkout, scopePath);
					const target = join(scope, codingAgent);
					await this.patchRun("memory-baseline", target, "apply", "memory-baseline");
					await this.patchRun("memory-baseline", target, "check", "memory-baseline");
					memoryScope = scope;
				}
			} catch (error) {
				const failure = error instanceof StageError ? error.failure : undefined;
				this.current.failures.push({
					name: "historical memory baseline unavailable", outcome: failure?.outcome,
					detail: failure ? `${failure.name}${failure.detail ? `: ${failure.detail}` : ""}` : error instanceof Error ? error.message : String(error),
				});
			}
		}
		const runTest = (file: string, phase: string, target: string, pristine: string, cwd = root, gitDir?: string) => {
			const name = `${phase}-${basename(file, ".ts")}`;
			const deadline = file === cliTest ? "300s"
				: /\/core-(?:patch|memory-hypothesis-recall|sealed-seat-rows)-test\.ts$/.test(file) ? "90s" : "45s";
			return this.run(name, ["timeout", "--kill-after=5s", deadline, "bun", "run", file], cwd,
				this.isolated(name, {
					OMP_CORE_PATCH_TARGET: target, OMP_CORE_PATCH_BACKUP: pristine, NODE_PATH: dirname(dirname(target)),
					...(basename(file) === memoryTest ? {
						...(memoryScope ? { CUELO_MEMORY_BASELINE_SCOPE: memoryScope } : {}),
						...(gitDir ? { GIT_DIR: gitDir } : {}),
					} : {}),
				}));
		};
		const initial = await runPool(work, this.options.jobs, file => runTest(file, "parallel", installedCore, backup));
		const failed = work.filter((_, index) => !passed(initial[index]!));
		const retried = new Map<string, Outcome>();
		for (const file of failed) retried.set(file, await runTest(file, "retry", installedCore, backup));
		const stable = work.map((file, index) => ({ file, outcome: retried.get(file) ?? initial[index]! }));
		const corePatch = stable.find(({ file }) => !testFile && basename(file) === "core-patch-test.ts");
		if (!testFile && (!corePatch || !logText(corePatch.outcome).includes("PASS  사용자 셸 PTY"))) {
			this.current.failures.push({ name: "user-shell PTY sentinel", outcome: corePatch?.outcome, detail: "Required CI PTY check did not pass" });
		}
		const comparable = stable.filter(({ file, outcome }) => file !== cliTest && (bothTargetTests.has(basename(file)) || testFailure(outcome)));
		const oldResults = new Map<string, Outcome>();
		let oldScope = "";
		if (comparable.length) {
			try {
				const old = await this.oldFixture(comparable.some(({ file }) => isWithin(patches, file)));
				const gitDir = comparable.some(({ file }) => isWithin(patches, file) && basename(file) === memoryTest)
					? logText(await this.checked("baseline-git-dir", ["git", "rev-parse", "--absolute-git-dir"])).trim()
					: undefined;
				oldScope = dirname(old.target);
				for (const { file } of comparable) {
					// External probes stay beside their fixtures; repository tests use the old checkout layout.
					const repoTest = isWithin(patches, file);
					const oldFile = repoTest ? join(old.checkout, relative(root, file)) : file;
					oldResults.set(file, await runTest(oldFile, "old", old.target, old.backup, repoTest ? old.checkout : root, gitDir));
				}
			} catch (error) { this.record(error, "old baseline unavailable"); }
		}
		const known: string[] = [];
		let successCount = 0;
		this.current.matrix = stable.map(({ file, outcome }, index) => {
			const name = basename(file);
			const old = oldResults.get(file);
			const required = bothTargetTests.has(name);
			if (required) {
				for (const [version, attempt] of [[this.options.next, outcome], [this.options.old, old]] as const) {
					console.log(`${attempt ? passed(attempt) ? "PASS" : "FAIL" : "MISSING"} core-matrix/${name} (${version})${attempt ? `: ${attempt.log}` : ""}`);
				}
			}
			const status = required
				? passed(outcome) && old && passed(old) ? "pass" : "new"
				: classifyFailure(outcome, old, old ? failureSignatures(logText(outcome), name, dirname(installedCore)) : [],
					old && testFailure(old) ? failureSignatures(logText(old), name, oldScope) : []);
			switch (status) {
				case "pass": successCount++; break;
				case "known": known.push(name); break;
				case "new":
					this.current.failures.push(required
						? { name, outcome: passed(outcome) ? old : outcome, detail: `Must pass on both cores; ${!passed(outcome) ? this.options.next : this.options.old} did not pass` }
						: { name, outcome, detail: old ? `old baseline did not reproduce this failure (exit ${old.code ?? old.signal ?? old.error}; ${old.log})` : undefined });
					break;
			}
			return { name, status, initial: initial[index]!, retry: retried.get(file), old };
		});
		this.current.counts = `${successCount}/${work.length} passed, ${retried.size} retried, ${known.length} known, ${this.current.failures.length} new${known.length ? `; known: ${known.join(", ")}` : ""}`;
	}

	private async sdk() {
		this.checkInstalledVersion();
		const fixture = join(this.scratch, "native-runtime");
		const chunks = join(fixture, ".next/server/chunks");
		const core = join(fixture, scopePath, codingAgent);
		mkdirSync(chunks, { recursive: true });
		mkdirSync(join(core, "src/memories"), { recursive: true });
		const { name, version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
		writeFileSync(join(fixture, "package.json"), JSON.stringify({ name, version, cueloBuild: { distribution: "cuelo", coreVersion: this.options.next } }));
		writeFileSync(join(chunks, "f.js"), "function show(model){let selected=model.default;if(!selected)return null;return selected}");
		const pristine = join(this.pristine(this.options.next), codingAgent);
		for (const file of ["package.json", "src/sdk.ts", "src/memories/index.ts"]) copyFileSync(join(pristine, file), join(core, file));
		const script = join(setup, "native-runtime-patch.js");
		await this.runChecks([
			["sdk-apply", ["node", script, "--target", fixture]],
			["sdk-check", ["node", script, "--target", fixture, "--check"]],
			["sdk-behavior", ["bun", join(setup, "native-runtime-behavior-test.ts"), "--target", installedCore]],
		]);
	}

	private async app() {
		this.checkInstalledVersion();
		const cache = resolve(process.env.XDG_CACHE_HOME || join(this.userHome, ".cache"));
		if (existsSync(cache)) this.refuseLiveWrite(realpathSync(cache));
		// The finalizer writes into HOME, while visibility fixtures deliberately reject homes under /tmp.
		const home = mkdtempSync("/var/tmp/cuelo-core-verify-ci-");
		const env = { ...this.env, HOME: home, USERPROFILE: home, XDG_CACHE_HOME: cache };
		try {
			// The version-aware matrix replaces harness-core; ci-local still owns extension/app setup and execution.
			await this.runChecks([
				["ci-local", ["node", "bin/ci-local.mjs", "harness-extensions", "app"]],
				["harness-policy", ["node", "patches/validate-harness-policy.mjs"], harness],
				["agents-generated", ["node", "patches/build-agents.mjs", "--check"], harness],
				["setup-tests", ["node", "--test", ...["source-build-helper", "native-runtime-patch", "set-release-version"].map(name => `${name}.test.js`)], setup],
				["public-notes", ["python3", ".github/scripts/public-notes-scan.py", "."]],
			], env);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	}

	private async runChecks(checks: [name: string, argv: string[], cwd?: string][], env = this.env) {
		for (const [name, argv, cwd] of checks) {
			try { await this.checked(name, argv, cwd, env); }
			catch (error) { this.record(error, name); }
		}
		this.current.counts = `${checks.length - this.current.failures.length}/${checks.length} checks passed`;
	}

	private record(error: unknown, name: string) {
		if (error instanceof PreconditionError) throw error;
		this.current.failures.push(error instanceof StageError ? error.failure : { name, detail: error instanceof Error ? error.message : String(error) });
	}

	private writeJson(path: string, report: object) {
		// Pin the destination directory and keep the exclusive create contract.
		const directory = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
		try {
			const pinned = `/proc/self/fd/${directory}`;
			this.refuseLiveWrite(realpathSync(pinned));
			writeFileSync(join(pinned, basename(path)), JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
		} finally { closeSync(directory); }
	}

	async verify(): Promise<number> {
		const started = performance.now();
		const opts = this.options;
		const json = opts.json && join(realpathSync(dirname(resolve(opts.json))), basename(opts.json));
		if (json) this.refuseLiveWrite(json);
		mkdirSync(this.scratch, { mode: 0o700 });
		setMaxListeners(0, this.stop.signal);
		console.log(`Logs: ${this.logs}`);
		const methods = { roundtrip: () => this.roundtrip(), "core-matrix": () => this.matrix(), sdk: () => this.sdk(), app: () => this.app() };
		const signals = { SIGHUP: 129, SIGINT: 130, SIGQUIT: 131, SIGTERM: 143 } as const;
		const handlers = Object.entries(signals).map(([name, exitCode]) => ({
			name: name as keyof typeof signals, stop: () => this.stop.abort(exitCode),
		}));
		let blocked: string | undefined;
		for (const { name, stop } of handlers) process.on(name, stop);
		try {
			for (const stage of opts.selected) {
				if (this.stop.signal.aborted) break;
				const start = performance.now();
				this.current = { stage, seconds: 0, counts: "incomplete", failures: [], commands: [] };
				try { await methods[stage](); }
				catch (error) { this.record(error, stage); }
				if (this.stop.signal.aborted) break;
				this.current.seconds = secondsSince(start);
				this.results.push(this.current);
				console.log(summarizeStage(this.current));
			}
		} catch (error) {
			if (!(error instanceof PreconditionError)) throw error;
			blocked = error.message;
			console.error(blocked);
		} finally {
			rmSync(this.scratch, { recursive: true, force: true });
			for (const { name, stop } of handlers) process.removeListener(name, stop);
		}

		const failures = this.results.flatMap(result => result.failures.map(failure => ({ ...failure, stage: result.stage })));
		for (const { stage, name, outcome, detail } of failures) {
			console.error(`NEW ${stage}/${name}${outcome ? ` (exit ${outcome.error ?? outcome.signal ?? outcome.code}; ${outcome.log})` : ""}${detail ? `: ${detail}` : ""}`);
			if (outcome) {
				const text = logText(outcome).trimEnd();
				console.error(name === "old-patch-identity-diff" ? text : text.split("\n").slice(-15).join("\n"));
			}
		}
		const seconds = secondsSince(started);
		const interrupted = this.stop.signal.aborted;
		const scope = opts.selected.length === stages.length ? "full" : "partial";
		const verdict = blocked || interrupted || failures.length ? "failed" : scope === "full" ? "full-pass" : "partial-pass";
		const state: BumpState = blocked ? "BLOCKED" : verdict === "failed" ? "RETRY" : verdict === "full-pass" ? "PASS" : "READY";
		const remaining = state === "RETRY" ? opts.selected.filter(stage => !this.results.some(row => row.stage === stage && !row.failures.length)) :
			stages.filter(stage => !opts.selected.includes(stage) || (stage === "core-matrix" && opts.testFile));
		const nextCommand = state === "BLOCKED" || state === "PASS" ? null : [
			"bun", `${harnessPath}/patches/core-bump-verify.ts`, "--old", opts.old, "--new", opts.next,
			"--cache", opts.cache, "--jobs", String(opts.jobs), "--stages", remaining.join(","),
			...(remaining.includes("roundtrip") ? ["--base", opts.base] : []),
			...(opts.liveCopy && remaining.includes("roundtrip") ? ["--live-copy"] : []),
			...(state === "RETRY" && opts.testFile ? ["--test-file", opts.testFile] : []),
		];
		const next: Next = { command: nextCommand, reason: blocked?.split("\n")[0] ?? (state === "PASS" ? "all four stages passed" :
			state === "READY" ? `remaining stages: ${remaining.join(", ")}` :
			`${interrupted ? "interrupted; rerun" : "fix failures, then retry"}: ${remaining.join(", ")}`) };
		if (interrupted) console.error(`Interrupted after ${seconds.toFixed(1)}s; logs: ${this.logs}`);
		console.log(`Total: ${seconds.toFixed(1)}s; ${failures.length} new failure(s)\nVerification: ${verdict} (${opts.selected.join(", ")})`);
		if (json) this.writeJson(json, { old: opts.old, new: opts.next, logs: this.logs, seconds, stages: this.results,
			newFailures: failures.length, scope, verdict, nextCommand, state, next });
		printState(state, next);
		return interrupted ? this.stop.signal.reason : verdict === "failed" ? 1 : 0;
	}
}

if (import.meta.main) {
	if (process.argv.length === 3 && ["--help", "-h"].includes(process.argv[2]!)) console.log(usage);
	else {
		try { process.exitCode = await new Verification(parseArgs(process.argv.slice(2))).verify(); }
		catch (error) {
			console.error(error instanceof Error ? error.message : error);
			printState("BLOCKED", { reason: String(error instanceof Error ? error.message : error).split("\n")[0]!, command: null });
			process.exitCode = 1;
		}
	}
}
