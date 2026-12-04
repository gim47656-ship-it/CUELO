import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const [target] = process.argv.slice(2);
assert.ok(target, "usage: bun core-cold-open-baseline-proof.ts <19.4.0 baseline tree>");
const baseline = resolve(target);
const repo = resolve(import.meta.dir, "../../..");
const test = "lib/cold-open-hint.test.ts";
assert.ok(readFileSync(join(baseline, test)).equals(readFileSync(join(repo, test))),
	"baseline cold-open test differs from the repository; sync it before running this proof");

const home = join(baseline, "home");
const child = spawn(process.execPath, ["test", test], {
	cwd: baseline,
	env: { ...process.env, HOME: home, USERPROFILE: home },
	stdio: ["ignore", "pipe", "pipe"],
});
const expected = "cold-open contract: core 19.4.0 → compression=true hint=1 ledger=true";
let observed = false;
async function forward(source: NodeJS.ReadableStream, output: NodeJS.WriteStream): Promise<void> {
	let pending = "";
	for await (const chunk of source.setEncoding("utf8")) {
		output.write(chunk);
		const lines = (pending + chunk).split("\n");
		pending = lines.pop()!;
		observed ||= lines.some(line => line.replace(/\r$/, "") === expected);
	}
	observed ||= pending.replace(/\r$/, "") === expected;
}
const exit = new Promise<number | null>((ok, reject) => {
	child.once("error", reject);
	child.once("close", ok);
});
const [code] = await Promise.all([exit, forward(child.stdout, process.stdout), forward(child.stderr, process.stderr)]);
assert.equal(code, 0, "19.4.0 cold-open test did not exit successfully");
assert.ok(observed, `baseline output missing: ${expected}`);
