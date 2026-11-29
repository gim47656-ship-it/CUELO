// bun run patches/core-catalog-assembly-test.ts (ci-local and public CI run it through the patches/core-*-test.ts glob)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = import.meta.dirname;
const tmp = mkdtempSync(join(tmpdir(), "catalog-310-"));
const script = "assemble-core-patch.mjs";
const entry = "apply-core-patch.mjs";
const fragment = "src/catalog-310.inc";
function run(dir: string, args: string[], expected: number, message?: RegExp) {
	const r = spawnSync("node", [join(dir, script), ...args], { encoding: "utf8" });
	assert.ifError(r.error);
	assert.equal(r.status, expected, r.stderr);
	if (message) assert.match(r.stderr, message);
}
try {
	run(root, ["--check"], 0);
	mkdirSync(join(tmp, "src"));
	copyFileSync(join(root, script), join(tmp, script));
	const file = join(tmp, entry);
	const src = join(tmp, fragment);
	const original = readFileSync(join(root, entry));
	const block = readFileSync(join(root, fragment));
	const at = original.indexOf(block);
	assert.notEqual(at, -1);
	const commentEnd = block.indexOf(" */");
	assert.ok(commentEnd > 0);
	const edit = Buffer.concat([block.subarray(0, commentEnd), Buffer.from(" * pilot test\n"), block.subarray(commentEnd)]);
	const before = original.subarray(0, at);
	const after = original.subarray(at + block.length);
	const embedded = Buffer.concat([before, edit, after]);
	writeFileSync(file, original);
	writeFileSync(src, edit);
	run(tmp, ["--check"], 1, /Stale #310/);
	assert.ok(readFileSync(file).equals(original), "--check wrote to the CLI");
	run(tmp, [], 0);
	assert.ok(readFileSync(file).equals(embedded), "assembler changed non-catalog bytes");
	run(tmp, ["--check"], 0);
	writeFileSync(src, block);
	run(tmp, [], 0);
	assert.ok(readFileSync(file).equals(original), "restoring the fragment did not restore the entire CLI");

	// Unrelated edits abutting either side remain hand-authored and survive a refresh.
	const left = Buffer.concat([before, Buffer.from("// before\n")]);
	const right = Buffer.concat([Buffer.from("// after\n"), after]);
	writeFileSync(file, Buffer.concat([left, edit, right]));
	run(tmp, [], 0);
	assert.ok(readFileSync(file).equals(Buffer.concat([left, block, right])));
	const tailAt = block.indexOf("const OPUS55_ROW_18410 = {");
	assert.ok(tailAt > 0);
	// The final #310 property lost its trailing comma and the next declaration ends with the old closing lines:
	// the refresh must stop at #310's own "};" and keep the neighbour.
	const comma = block.lastIndexOf(",\n};\n");
	assert.ok(comma > tailAt);
	const keep = Buffer.from("const keep = {\n\tpatched: OPUS55_ROW_18410_PATCHED,\n};\n");
	const noComma = Buffer.concat([block.subarray(0, comma), block.subarray(comma + 1)]);
	writeFileSync(file, Buffer.concat([before, noComma, keep, after]));
	run(tmp, [], 0);
	assert.ok(readFileSync(file).equals(Buffer.concat([before, block, keep, after])), "refresh swallowed the following declaration");
	for (const [broken, reason] of [
		[Buffer.concat([before, after]), /Missing #310/],
		[Buffer.concat([before, block, block, after]), /Ambiguous #310/],
		[Buffer.concat([before, block.subarray(tailAt), block.subarray(0, tailAt), after]), /Reversed #310/],
		[Buffer.concat([before, block.subarray(0, block.lastIndexOf("};\n"))]), /Missing #310 boundary: };/],
		[Buffer.concat([before, Buffer.from("x"), block, after]), /Misaligned #310/],
	] as const) {
		writeFileSync(file, broken);
		for (const args of [["--check"], []]) {
			run(tmp, args, 1, reason);
			assert.ok(readFileSync(file).equals(broken), "invalid boundaries must never write");
		}
	}
	writeFileSync(file, original);
	writeFileSync(src, Buffer.concat([block, Buffer.from("// outside the block\n")]));
	for (const args of [["--check"], []]) {
		run(tmp, args, 1, /exactly the #310 block/);
		assert.ok(readFileSync(file).equals(original), "invalid fragment must never write");
	}
	writeFileSync(file, original);
	writeFileSync(src, Buffer.from(block.toString("latin1").replaceAll("\n", "\r\n"), "latin1"));
	for (const args of [["--check"], []]) {
		run(tmp, args, 1, /line endings differ/);
		assert.ok(readFileSync(file).equals(original), "CRLF fragment must never be spliced into an LF CLI");
	}
	console.log("Catalog splice: committed bytes, drift, write/restore, adjacent edits and invalid boundaries OK");
} finally {
	rmSync(tmp, { recursive: true, force: true });
}
