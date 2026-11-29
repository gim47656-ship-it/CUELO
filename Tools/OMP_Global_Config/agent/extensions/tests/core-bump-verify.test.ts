import { expect, test } from "bun:test";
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
