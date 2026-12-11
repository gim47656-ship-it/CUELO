// Model-free regression for the first wait window and upstream features left enabled by CUELO.
import { strict as assert } from "node:assert";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createSettingsTestScope } from "./core-test-settings";

const target = process.env.OMP_CORE_PATCH_TARGET;
if (!target) throw new Error("OMP_CORE_PATCH_TARGET is required; never test the live registry");
const core = resolve(target, "src");
const { AsyncJobManager } = await import(`${core}/async/job-manager.ts`);
const { WaitTool } = await import(`${core}/tools/wait.ts`);
const { version } = await Bun.file(resolve(target, "package.json")).json();

let failures = 0;
async function test(name: string, run: () => void | Promise<void>) {
	try {
		await run();
		console.log(`PASS ${name}`);
	} catch (error) {
		failures++;
		console.error(`FAIL ${name}`, error);
	}
}

async function waitForJob(settleMs: number) {
	const settings = createSettingsTestScope(key => key === "wait.idleTimeout" ? "ladder" : undefined);
	const manager = new AsyncJobManager({});
	const ownerId = "opened-features";
	const wait = new WaitTool({ settings, asyncJobManager: manager, getAgentId: () => ownerId });
	const completion = Promise.withResolvers<string>();
	const output = "OPENED-FEATURES-JOB-COMPLETED";
	const id = manager.register("bash", "wait timing fixture", () => completion.promise, { ownerId });
	const timer = setTimeout(() => completion.resolve(output), settleMs);
	try {
		const started = performance.now();
		const result = await wait.execute("first-wait", {}, AbortSignal.timeout(10_000));
		const elapsed = Math.round(performance.now() - started);
		const report = result.content.find((block: { type: string }) => block.type === "text")?.text;
		assert.ok(report?.includes(output) && !report.includes("No job finished"), `expected the finished job after ${elapsed} ms; got: ${report}`);
		assert.equal(manager.isJobResultConsumed(id), true);
		console.log(`  job settled and returned in ${elapsed} ms (scheduled at ${settleMs} ms)`);
		return elapsed;
	} finally {
		clearTimeout(timer);
		completion.resolve(output);
		await manager.dispose({ timeoutMs: 100 });
	}
}

await test("first wait passes the 5 s floor and returns the finished job", async () => {
	const elapsed = await waitForJob(7_000);
	assert.ok(elapsed >= 6_000, `wait returned too early: ${elapsed} ms`);
});
await test("first wait wakes promptly when a job finishes", async () => {
	const elapsed = await waitForJob(1_000);
	assert.ok(elapsed < 3_000, `wait did not wake promptly: ${elapsed} ms`);
});

if (Bun.semver.order(version, "19.4.0") >= 0) {
	const mirrorConfig = resolve(import.meta.dir, "../agent/config.yml");
	// The public mirror omits the private config.yml; the private publication checks still run this case.
	if (!(await Bun.file(mirrorConfig).exists())) console.log(`SKIP mirror config resolves act.enabled to auto: ${mirrorConfig} is absent (public mirror)`);
	else await test("mirror config resolves act.enabled to auto", async () => {
		const { Settings } = await import(`${core}/config/settings.ts`);
		const { cfgActEnabled } = await import(`${core}/tools/settings.ts`);
		const settings = await Settings.loadReadOnly({ agentDir: resolve(import.meta.dir, "../agent"), cwd: tmpdir() });
		assert.equal(settings.getProvenance(cfgActEnabled), "global", "act.enabled must come from the mirror, not the schema default");
		assert.equal(cfgActEnabled.get(settings), "auto");
	});
	if (!(await Bun.file(mirrorConfig).exists())) console.log(`SKIP mirror config enables task.steps, crossInstance, background reaping and shared MCP: ${mirrorConfig} is absent (public mirror)`);
	else await test("mirror config enables task.steps, crossInstance, background reaping and shared MCP", async () => {
		const { Settings } = await import(`${core}/config/settings.ts`);
		const { cfgTaskSteps, cfgTaskCrossInstance } = await import(`${core}/task/settings.ts`);
		const { cfgBashReapBackground } = await import(`${core}/exec/settings.ts`);
		const { cfgMcpShared } = await import(`${core}/mcp/settings.ts`);
		const settings = await Settings.loadReadOnly({ agentDir: resolve(import.meta.dir, "../agent"), cwd: tmpdir() });
		assert.equal(settings.getProvenance(cfgTaskSteps), "global", "task.steps must come from the mirror, not the schema default");
		// 19.4.10 removed `bash.reapBackground`: interactive sessions always stop unregistered shell children at session
		// end, so the pinned core has no such setting and the mirror must not carry the key.
		assert.equal(cfgBashReapBackground, undefined, "the pinned core must not define bash.reapBackground");
		assert.deepEqual([cfgTaskSteps, cfgTaskCrossInstance, cfgMcpShared].map(setting => setting.get(settings)), [true, true, true]);
		assert.doesNotMatch(await Bun.file(mirrorConfig).text(), /^\s*reapBackground\s*:/m, "the mirror must not carry the removed bash.reapBackground");
	});
	await test("ask prompt offers <booldeck> decks and no longer forbids them", async () => {
		const prompt = await Bun.file(resolve(core, "prompts/tools/ask.md")).text();
		// The upstream guidance that offers decks, not just any mention of the tag (the old CUELO line also named it).
		assert.match(prompt, /`<booldeck>` of `<card name="…">`s; the user swipes each card/);
		assert.doesNotMatch(prompt, /NEVER `<booldeck>`/);
	});
} else {
	console.log(`SKIP act.enabled and ask <booldeck>: not available in core ${version}`);
}

console.log(`Opened features regression failures: ${failures}`);
process.exitCode = failures ? 1 : 0;
