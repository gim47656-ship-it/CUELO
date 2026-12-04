import assert from "node:assert/strict";
import { join, resolve } from "node:path";

const target = process.env.OMP_CORE_PATCH_TARGET;
assert.ok(target, "OMP_CORE_PATCH_TARGET must name an isolated patched core");
const core = resolve(target, "src");
const { SpeculativeOperationCoordinator } = await import(join(core, "../../pi-agent-core/src/speculative-execution.ts"));
const { TaskLaunchSession } = await import(join(core, "task/speculative-launch.ts"));
const next = !("settleStartedForSteering" in SpeculativeOperationCoordinator.prototype);
const coordinator = new SpeculativeOperationCoordinator({ enabled: true, host: { authorizeLaunch: () => ({ allowed: true }) } });
const first = Promise.withResolvers<void>();
const calls: string[] = [];
const discarded: string[] = [];
const spawns = (args: { context?: string; tasks?: { task: string }[] }) =>
	args.tasks?.map(({ task }) => ({ agent: "maker", context: args.context, task }));
const task = { type: "toolCall", id: "task-1", name: "task", arguments: {} };
const session = new TaskLaunchSession({
	...(next ? { authorizer: coordinator } : { sink: coordinator }),
	tool: { name: "task" },
	launcher: {
		spawns,
		start: async (_id: string, spawn: { task: string }) => {
			calls.push(spawn.task);
			first.resolve();
			return { discard: () => discarded.push(spawn.task) };
		},
	},
	onClose: () => {},
});
assert.equal(coordinator.registerStreamSession(task.id, session), true);
const message = {};
coordinator.attach(message);
session.update(task, '{"context":"c","tasks":[{"task":"a"}');
await first.promise;
coordinator.freezeForSteering();
session.update(task, '{"context":"c","tasks":[{"task":"a"},{"task":"b"}');
if (next) SpeculativeOperationCoordinator.discardForMessage(message, "user steering superseded dispatch");
else await coordinator.close("user steering superseded dispatch");
const adopted = await session.adopt(spawns({ context: "c", tasks: [{ task: "a" }, { task: "b" }] }) ?? []);
assert.deepEqual(calls, ["a"], "no new launch after steering");
assert.deepEqual(discarded, ["a"], "already launched but unadopted child was cancelled");
assert.equal(adopted.size, 0, "stale Task cannot enter dispatch with a child result");
console.log("streamed Task: pre-steer launch occurred; stale response cancelled its unadopted child, suppressed later launch, adopted no result");
