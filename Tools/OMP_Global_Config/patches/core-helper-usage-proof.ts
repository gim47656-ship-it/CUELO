// Point OMP_CORE_FIXTURE_NODE_MODULES at a physical, dependency-complete patched core fixture.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
const modules = process.env.OMP_CORE_FIXTURE_NODE_MODULES;
assert.ok(modules && realpathSync(modules) === resolve(modules), "Set OMP_CORE_FIXTURE_NODE_MODULES to a physical scratch dependency tree");
const work = mkdtempSync(join(tmpdir(), "cuelo-helper-usage-proof-"));
const harness = "Tools/OMP_Global_Config";
try {
	for (const path of ["node_modules", "home", `${harness}/agent`]) mkdirSync(join(work, path), { recursive: true });
	cpSync(modules, join(work, "node_modules"), { recursive: true, dereference: true });
	for (const path of [`${harness}/agent/extensions`, `${harness}/agent/cuelo-plugins`, `${harness}/effort-judge`]) {
		cpSync(path, join(work, path), { recursive: true, dereference: true });
	}
	const target = join(work, `${harness}/agent/extensions/tests/helper-usage.test.ts`);
	const home = join(work, "home");
	const proc = Bun.spawn([process.execPath, "test", target], {
		cwd: dirname(target), env: { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: join(home, ".omp/agent") },
		stdout: "inherit", stderr: "inherit",
	});
	process.exitCode = await proc.exited;
} finally { rmSync(work, { recursive: true, force: true }); }
