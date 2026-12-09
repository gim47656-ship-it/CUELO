import { expect, test } from "bun:test";
import { join } from "node:path";

test("the copied harness contracts match their sources under Tools/", () => {
  const script = join(import.meta.dir, "../../bin/sync-harness-contracts.mjs");
  const run = Bun.spawnSync([process.execPath, script, "--check"]);
  expect(run.stderr.toString()).toBe("");
  expect(run.exitCode).toBe(0);
});
