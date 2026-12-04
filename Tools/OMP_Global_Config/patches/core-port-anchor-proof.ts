// Run only against authenticated, pristine package trees; this command cannot call the patch CLI.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const [oldRoot, newRoot, ref = "origin/main"] = process.argv.slice(2);
assert.ok(oldRoot && newRoot, "usage: bun core-port-anchor-proof.ts <old coding-agent> <new coding-agent> [git ref]");
const path = "Tools/OMP_Global_Config/patches/apply-core-patch.mjs";
const oldSource = execFileSync("git", ["show", `${ref}:${path}`], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
const newSource = readFileSync(path, "utf8");
const home = mkdtempSync(join(tmpdir(), "cuelo-anchor-proof-"));
function inspect(source: string, target: string, expected: number): Array<readonly [string, string, string | null, string | null, string | null, string | null]> {
	const guard = "if (isDirectRun()) main();";
	assert.equal(source.split(guard).length, 2);
	assert.ok(source.trimEnd().endsWith(guard));
	const probe = join(home, "probe.mjs");
	writeFileSync(probe, source.slice(0, source.lastIndexOf(guard)) + `
const text = new Map();
const target = process.argv[2];
if (EDITS.length !== ${expected}) throw new Error("expected ${expected} patch entries, found " + EDITS.length);
console.log(JSON.stringify(EDITS.map(entry => {
 const s = resolveEdit(entry, target, text);
 return [s.status,s.file,s.anchor??null,s.patched??null,s.marker??null,s.legacyPatched??null];
})));\n`);
	const rows = JSON.parse(execFileSync("node", [probe, resolve(target)], {
		env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
	}));
	assert.equal(rows.length, expected, `row count for ${target}`);
	return rows;
}
try {
	const baseline = inspect(oldSource, oldRoot, 1283);
	const old = inspect(newSource, oldRoot, 1314);
	const next = inspect(newSource, newRoot, 1314);
	assert.deepEqual(old.slice(0, baseline.length), baseline, "legacy resolved patch payloads/statuses changed");
	for (const [label, rows] of [["19.4.0", old], ["19.4.2", next]] as const) {
		const unresolved = rows.filter(([status]) => status === "anchor-lost" || status === "ambiguous" || status === "missing-file");
		assert.deepEqual(unresolved.map(row => row.slice(0, 2)), []);
		console.log(`${label}: ${rows.length} entries, 0 lost, 0 ambiguous, 0 missing`);
	}
	console.log(`${baseline.length} legacy resolved payloads byte-identical versus ${ref}`);
} finally { rmSync(home, { recursive: true, force: true }); }
