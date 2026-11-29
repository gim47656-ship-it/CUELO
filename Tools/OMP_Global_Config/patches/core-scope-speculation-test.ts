// Run against OMP_CORE_PATCH_TARGET: the patched speculative-start decision, executed as written.
// Only Maker items wait for task admission when scope workers are on; other agents still start early.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const target = process.env.OMP_CORE_PATCH_TARGET;
assert.ok(target, "OMP_CORE_PATCH_TARGET is required");
const source = readFileSync(join(target, "src/task/index.ts"), "utf8");
const head = source.indexOf("async #startSpeculative(");
assert.ok(head > 0, "speculative start method present");
const open = source.indexOf("{\n", source.indexOf("Promise<SpawnRun | undefined>", head));
const close = source.indexOf("\n\t}\n", open);
// Private members become plain properties so the unchanged body runs against stubs.
const body = source.slice(open, close + 3).replaceAll("this.#", "this._");
const code = new Bun.Transpiler({ loader: "ts" }).transformSync(`async function start(toolCallId, spawn, index, signal) ${body}`);
const build = new Function("cfgScopeWorkerEnabled", "cfgAsyncEnabled", "generateTaskName", `${code}\nreturn start;`);

async function decide(agent: string, scopeWorkers: boolean) {
  const launched: unknown[] = [];
  const start = build({ get: () => scopeWorkers }, { get: () => false }, () => "Task");
  const self = {
    session: { settings: { grantAuthority: () => ({}) }, getPlanModeState: () => undefined },
    _resolveSpawnPreflight: async () => ({ effectiveAgent: { name: agent, blocking: false } }),
    _outputManager: () => ({ allocate: async (name: string) => name }),
    _launch: (run: unknown) => { launched.push(run); return run; },
  };
  const result = await start.call(self, "call-1", { agent, name: agent }, 0, new AbortController().signal);
  return { started: launched.length === 1, result };
}

if (process.platform === "linux") {
  assert.deepEqual(await decide("maker", true), { started: false, result: undefined }, "Maker waits for admission");
  assert.equal((await decide("explore", true)).started, true, "non-Maker starts speculatively");
  assert.equal((await decide("maker", false)).started, true, "Maker starts early when scope workers are off");
  console.log("Speculative start: Maker waits for admission only with scope workers on; other agents start early");
} else console.log("Speculative start: skipped off Linux");
