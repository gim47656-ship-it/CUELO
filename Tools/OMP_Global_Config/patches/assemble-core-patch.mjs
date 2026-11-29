// #310 is authored in src/catalog-310.inc. All other CLI bytes are edited in place.
// Run with --check to detect drift, or without arguments to refresh the embedded block.
import { chmodSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== "--check")) {
	console.error("Usage: node assemble-core-patch.mjs [--check]");
	process.exit(2);
}
const entry = join(import.meta.dirname, "apply-core-patch.mjs");
const catalog = readFileSync(new URL("./src/catalog-310.inc", import.meta.url));
const cli = readFileSync(entry);

// /** and }; alone are not unique. Anchor on context INSIDE the catalog so a
// hand edit immediately before or after it never becomes part of the splice.
const first = ["/**", " * #310(Opus 5.5 Claude API "];
const lastObject = "const OPUS55_ROW_18410 = {";
function boundary(bytes, context) {
	let found;
	for (const eol of context.length > 1 ? ["\n", "\r\n"] : ["\n"]) {
		const needle = Buffer.from(context.join(eol));
		const index = bytes.indexOf(needle);
		if (index === -1) continue;
		if (found || bytes.lastIndexOf(needle) !== index) throw new Error("Ambiguous #310 boundary: " + context.join("\\n"));
		if (index > 0 && bytes[index - 1] !== 10) throw new Error("Misaligned #310 boundary: " + context.join("\\n"));
		found = { index, eol };
	}
	if (!found) throw new Error("Missing #310 boundary: " + context.join("\\n"));
	return found;
}
// The block ends at the first top-level "};" after its last object, so a following declaration
// that happens to share the closing lines can never be swallowed by the splice.
function region(bytes) {
	const head = boundary(bytes, first);
	const tail = boundary(bytes, [lastObject]);
	if (tail.index <= head.index) throw new Error("Reversed #310 boundaries");
	const close = Buffer.from(`${head.eol}};${head.eol}`);
	const at = bytes.indexOf(close, tail.index);
	if (at === -1) throw new Error("Missing #310 boundary: };");
	return { start: head.index, end: at + close.length, eol: head.eol };
}

const own = region(catalog);
if (own.start !== 0 || own.end !== catalog.length) {
	throw new Error("Expected src/catalog-310.inc to contain exactly the #310 block");
}
const { start, end, eol } = region(cli);
if (eol !== own.eol) throw new Error("src/catalog-310.inc line endings differ from apply-core-patch.mjs");
if (!cli.subarray(start, end).equals(catalog)) {
	if (args.length) {
		console.error("Stale #310 catalog in apply-core-patch.mjs; run node patches/assemble-core-patch.mjs");
		process.exitCode = 1;
	} else {
		const stat = lstatSync(entry);
		if (!stat.isFile()) throw new Error("Refusing to replace a non-regular CLI");
		const dir = mkdtempSync(join(import.meta.dirname, ".catalog-310-"));
		const stage = join(dir, "apply-core-patch.mjs");
		try {
			writeFileSync(stage, Buffer.concat([cli.subarray(0, start), catalog, cli.subarray(end)]));
			chmodSync(stage, stat.mode & 0o777);
			if (!readFileSync(entry).equals(cli)) throw new Error("CLI changed during assembly; retry after saving");
			renameSync(stage, entry);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
}
