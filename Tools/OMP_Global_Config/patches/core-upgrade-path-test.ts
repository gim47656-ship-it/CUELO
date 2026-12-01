// bun run patches/core-upgrade-path-test.ts with OMP_CORE_PATCH_TARGET set to the installed core.
// Reproduce the staged deploy: keep the core pin, replace the patch, and apply over the old bytes.
import { execFileSync, spawnSync } from "node:child_process";
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { corePatchTargetFiles } from "./apply-core-patch.mjs";

const root = resolve(import.meta.dirname, "../../..");
const patch = join(import.meta.dirname, "apply-core-patch.mjs");
const patchPath = "Tools/OMP_Global_Config/patches/apply-core-patch.mjs";
const corePackage = "@oh-my-pi/pi-coding-agent";
const requiredHistory = process.env.GITHUB_ACTIONS === "true" || process.env.CUELO_CI_LOCAL === "true" || process.env.CI === "true";

function git(...args: string[]): string {
	return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 }).trimEnd();
}

function hasHistory(): boolean {
	const result = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: root, encoding: "utf8" });
	if (result.error) throw result.error;
	if (result.status !== 0 || realpathSync(result.stdout.trim()) !== realpathSync(root)) {
		const reason = "No Git checkout for these test files (the old-core verify baseline is a non-Git copy).";
		if (requiredHistory || existsSync(join(root, ".git"))) throw new Error(`${reason} Run from a full CUELO checkout.`);
		console.log(`SKIP  ${reason}`);
		return false;
	}
	if (git("rev-parse", "--is-shallow-repository") === "true") {
		throw new Error("Release history is shallow. Fetch the full CUELO history before running this test.");
	}
	git("rev-parse", "--verify", "HEAD");
	return true;
}

type Release = { version: string; blob: string };

function priorReleases(core: string): Release[] {
	const { version: current } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	const versions = new Set<string>();
	// Only earlier releases dedupe each other: a release that ships the current bytes is still replayed,
	// since upgrading it is the idempotent rerun the deploy actually performs.
	const blobs = new Map<string, string>();
	const releases: Release[] = [];
	let reachesEarlierCore = false;
	// Only these two paths define a release snapshot. The newest first-parent change affecting
	// either path has the same bytes as the last commit of that release, without scanning unrelated commits.
	for (const rev of git("log", "--first-parent", "--format=%H", "HEAD", "--", "package.json", patchPath).split("\n")) {
		const { version, dependencies } = JSON.parse(git("show", `${rev}:package.json`));
		if (dependencies?.[corePackage] !== core) reachesEarlierCore = true;
		if (!version || versions.has(version)) continue;
		versions.add(version);
		if (dependencies?.[corePackage] !== core || Bun.semver.order(version, current) >= 0) continue;
		const blob = git("rev-parse", "--verify", `${rev}:${patchPath}`);
		const duplicate = blobs.get(blob);
		if (duplicate) console.log(`SKIP  CUELO ${version}: patch blob identical to ${duplicate}`);
		else {
			blobs.set(blob, `CUELO ${version}`);
			releases.push({ version, blob });
		}
	}
	// A re-initialized snapshot has commits but no releases: history must reach the pin before this core.
	if (requiredHistory && !reachesEarlierCore) throw new Error(`Release history does not reach a commit before OMP ${core} was pinned. Fetch the full CUELO history.`);
	return releases.reverse();
}

function copyTargets(source: string, target: string, files: readonly string[]): void {
	mkdirSync(target, { recursive: true });
	for (const file of files) {
		const destination = resolve(target, file);
		const path = relative(dirname(target), destination);
		if (isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`)) throw new Error(`Patch target escapes scratch scope: ${file}`);
		const original = join(source, file);
		if (!existsSync(original)) continue; // Alternates for another core version may not exist.
		mkdirSync(dirname(destination), { recursive: true });
		copyFileSync(original, destination, constants.COPYFILE_FICLONE);
	}
}

function patchRun(script: string, target: string, home: string, phase: string, args: string[] = [], expected?: RegExp): void {
	mkdirSync(home, { recursive: true });
	const run = spawnSync("node", [script, ...args], {
		cwd: dirname(target), encoding: "utf8", maxBuffer: 4 * 1024 * 1024,
		env: { ...process.env, HOME: home, USERPROFILE: home, OMP_CORE_PATCH_TARGET: target },
	});
	if (run.status === 0 && (!expected || expected.test(run.stdout))) return;
	const unresolved = run.stdout?.match(/^[ \t]{2}(?:anchor-lost|ambiguous|missing-file)[ \t]+\S[^\r\n]*/gm);
	const pending = args.includes("--check") ? run.stdout?.match(/^[ \t]{2}(?:legacy|appliable)[ \t]+\S[^\r\n]*/gm) : undefined;
	const details = (unresolved ?? pending)?.map(state => state.trim()).join("\n  ") || (run.stderr || run.stdout || "").trim().slice(-1400);
	const expectation = expected ? ` (expected ${expected.source})` : "";
	throw new Error(`${phase}: ${run.error?.message ?? `exit ${run.status ?? run.signal}`}${expectation}\n  ${details}`);
}

function compare(expected: string, actual: string, files: readonly string[], phase: string): void {
	const different = files.filter(file => {
		const lhs = join(expected, file);
		const rhs = join(actual, file);
		const present = existsSync(lhs);
		return present !== existsSync(rhs) || (present && !readFileSync(lhs).equals(readFileSync(rhs)));
	});
	if (different.length) throw new Error(`${phase}: byte mismatch\n  ${different.join("\n  ")}`);
}

async function main(): Promise<void> {
	if (!hasHistory()) return;
	const source = process.env.OMP_CORE_PATCH_TARGET;
	if (!source) throw new Error("Set OMP_CORE_PATCH_TARGET to the installed OMP core package directory.");
	const { version: core } = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
	if (!core) throw new Error(`Missing OMP version in ${join(source, "package.json")}`);
	const releases = priorReleases(core);
	if (!releases.length) {
		console.log(`SKIP  OMP ${core}: no distinct earlier release patches on this pin.`);
		return;
	}

	const scratch = mkdtempSync(join(tmpdir(), "cuelo-core-upgrade-"));
	try {
		const previous = await Promise.all(releases.map(async release => {
			const script = join(scratch, `${release.blob}.mjs`);
			// Preserve the exact Git blob, including its final newline.
			writeFileSync(script, execFileSync("git", ["cat-file", "blob", release.blob], { cwd: root, maxBuffer: 16 * 1024 * 1024 }));
			try {
				const { corePatchTargetFiles } = await import(pathToFileURL(script).href);
				return { ...release, script, files: corePatchTargetFiles() as string[] };
			} catch (error) {
				throw new Error(`CUELO ${release.version}: cannot load standalone patch ${release.blob}: ${error}`);
			}
		}));
		const files = [...new Set<string>([...corePatchTargetFiles(), ...previous.flatMap(release => release.files)])];
		const pristine = join(scratch, "pristine", "pi-coding-agent");
		const fresh = join(scratch, "fresh", "pi-coding-agent");
		const backup = process.env.CUELO_CI_CORE_PRISTINE || process.env.OMP_CORE_PATCH_BACKUP;
		if (backup && JSON.parse(readFileSync(join(backup, "package.json"), "utf8")).version !== core) {
			throw new Error(`Pristine fixture ${backup} does not match OMP ${core}`);
		}
		copyTargets(backup || source, pristine, files);
		// Direct invocations also support an installed tree patched by the current script.
		if (!backup) patchRun(patch, pristine, join(scratch, "prepare-home"), "prepare pristine copy", ["--revert"], /^복원 완료/m);
		copyTargets(pristine, fresh, files);
		const freshHome = join(scratch, "fresh-home");
		patchRun(patch, fresh, freshHome, "apply current patch to pristine core");
		patchRun(patch, fresh, freshHome, "check pristine + current", ["--check"], /^APPLIED\s/m);

		for (const { version, script } of previous) {
			const work = join(scratch, version, "pi-coding-agent");
			const home = join(scratch, version, "home");
			try {
				copyTargets(pristine, work, files);
				patchRun(script, work, home, "apply previous patch", [], /^(?:SKIP\s|적용 완료)/m);
				patchRun(patch, work, home, "apply current patch over previous release");
				patchRun(patch, work, home, "check upgraded patch", ["--check"], /^APPLIED\s/m);
				compare(fresh, work, files, "pristine + current vs upgraded");
				patchRun(patch, work, home, "reapply upgraded patch", [], /^SKIP\s/m);
				compare(fresh, work, files, "SKIP changed upgraded bytes");
				patchRun(patch, work, join(scratch, version, "empty-home"), "revert upgraded patch", ["--revert"], /^복원 완료/m);
				compare(pristine, work, files, "pristine vs reverted upgrade");
				console.log(`PASS  CUELO ${version} (OMP ${core}): apply, APPLIED, byte equality, SKIP, pristine revert`);
			} catch (error) {
				console.error(`FAIL  CUELO ${version} (OMP ${core}): ${error instanceof Error ? error.message : error}`);
				console.error(`NEXT  Compare the failing file with CUELO ${version}: add its deployed body to legacyPatched, or add a retire entry if the edit was removed.`);
				process.exitCode = 1;
			}
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

try {
	await main();
} catch (error) {
	console.error(`FAIL  ${error instanceof Error ? error.message : error}`);
	process.exitCode = 1;
}
