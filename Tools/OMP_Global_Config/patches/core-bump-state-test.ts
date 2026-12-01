// bun run patches/core-bump-state-test.ts: the STATE/NEXT lines and input fingerprint the core-bump tools share.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprint, printState, shellLine, type BumpState, type Next } from "./core-bump-state";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`);
	if (!ok) failed++;
}
function lines(state: BumpState, next: Next): string[] {
	const out: string[] = [];
	printState(state, next, line => out.push(line));
	return out;
}

const run = lines("RETRY", { reason: "core-matrix failed", command: ["bun", "verify.ts", "--stages", "core-matrix", "--json", "a b.json"] });
check("a command prints STATE then a shell-quoted NEXT", run.join("\n") === "STATE RETRY: core-matrix failed\nNEXT bun verify.ts --stages core-matrix --json 'a b.json'", run.join(" | "));
const manual = lines("MANUAL", { reason: "2 entries", command: null, manual: [{ index: 249, file: "src/a.ts", reason: "marker-in-pristine" }, { index: 977, file: "src/b.ts", reason: "conflict" }] });
check("manual items are listed by index, file and reason", manual[1] === "NEXT manual 2: #249 src/a.ts (marker-in-pristine); #977 src/b.ts (conflict)", manual[1]);
check("no command and no items prints NEXT none", lines("PASS", { reason: "done", command: null })[1] === "NEXT none");
check("an empty command prints NEXT none, not an empty action", lines("PASS", { reason: "done", command: [] })[1] === "NEXT none");
check("a command wins over manual items", lines("READY", { reason: "r", command: ["x"], manual: [{ index: 1, file: "f", reason: "q" }] })[1] === "NEXT x");
check("quoting escapes single quotes", shellLine(["it's"]) === "'it'\\''s'", shellLine(["it's"]));

const dir = mkdtempSync(join(tmpdir(), "core-bump-state-"));
try {
	const a = join(dir, "a.mjs");
	const b = join(dir, "b.mjs");
	writeFileSync(a, "patch v1");
	writeFileSync(b, "patch v1");
	const first = fingerprint(a);
	check("fingerprint is 16 hex digits", /^[0-9a-f]{16}$/.test(first), first);
	check("same bytes give the same fingerprint at any path", fingerprint(b) === first);
	writeFileSync(a, "patch v2");
	check("changed bytes change the fingerprint (STALE)", fingerprint(a) !== first);
	writeFileSync(a, "");
	check("an empty file still fingerprints and differs", fingerprint(a) !== first);
	let threw = false;
	try { fingerprint(join(dir, "missing.mjs")); } catch { threw = true; }
	check("a missing input throws instead of hashing a placeholder", threw);
} finally {
	rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${failed ? `FAIL ${failed}` : "PASS all"}`);
process.exit(failed ? 1 : 0);
