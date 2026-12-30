import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "../../..");
const temp = mkdtempSync(join(tmpdir(), "cuelo-version-contract-"));
try {
	const metadata = join(temp, "package.json");
	writeFileSync(metadata, '{"version":"99.0.0"}');
	const { version } = JSON.parse(readFileSync(metadata, "utf8"));
	for (const [file, name, message] of [
		["lib/cold-open-hint.test.ts", "coreVersion", "Set the expected cold-open contract for OMP 99.0.0"],
		["Tools/OMP_Global_Config/agent/extensions/tests/helper-usage.test.ts", "piAiVersion", "Set the expected helper usage contract for pi-ai 99.0.0"],
	]) {
		// Run the checked-in assertions without loading SDKs or duplicating the version rules.
		const lines = readFileSync(join(repo, file), "utf8").split("\n");
		const guards = lines.filter(line => line.startsWith("assert.ok(") && line.includes(name));
		assert.equal(guards.length, 1, `${file}: expected one version guard`);
		const check = new Function(name, "assert", guards[0]!);
		for (const known of ["19.4.0", "19.4.2"]) check(known, assert);
		assert.throws(() => check(version, assert), (error: unknown) => {
			assert.ok(error instanceof assert.AssertionError);
			assert.equal(error.message, message);
			console.log(`${file}: ${error.name}: ${error.message}`);
			return true;
		});
	}
} finally {
	rmSync(temp, { recursive: true, force: true });
}
