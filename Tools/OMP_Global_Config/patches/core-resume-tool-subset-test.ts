// Run against an isolated OMP_CORE_PATCH_TARGET. No prompt or provider request is sent.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const target = process.env.OMP_CORE_PATCH_TARGET;
assert.ok(target, "an isolated OMP_CORE_PATCH_TARGET is required");
const { createAgentSession } = await import(join(target, "src/sdk.ts"));
const { SessionManager } = await import(join(target, "src/session/session-manager.ts"));
const { Settings } = await import(join(target, "src/config/settings.ts"));
const { cfgGrepEnabled } = await import(join(target, "src/tools/settings.ts"));
const { AuthStorage } = await import(join(dirname(target), "pi-ai/src/auth-storage.ts"));
const root = await mkdtemp(join(tmpdir(), "core-resume-tool-subset-"));
const cwd = join(root, "project");
const agentDir = join(root, "agent");
const sessionDir = join(root, "sessions");
await mkdir(cwd);
await mkdir(agentDir);
const authStorage = await AuthStorage.create(join(root, "auth.db"));
const settings = Settings.isolated({
	"models.offline": true, "tools.commands": false, "memory.backend": "off",
	"skills.enabled": false, "includeWorkspaceTree": false, "dev.autoqa": false,
});
const live = new Set<Awaited<ReturnType<typeof createAgentSession>>["session"]>();
const create = async (
	manager = SessionManager.create(cwd, sessionDir),
	options: { toolNames?: string[]; restrictToolNames?: boolean; mountedToolNames?: string[]; settings?: typeof settings } = {},
	inactiveTool?: string,
) => {
	const { session } = await createAgentSession({
		cwd, agentDir, authStorage, settings, sessionManager: manager,
		enableMCP: false, enableLsp: false, enableIrc: false, disableExtensionDiscovery: true,
		preloadedCustomToolPaths: [], rules: [], skills: [], contextFiles: [], promptTemplates: [], slashCommands: [],
		skipPythonPreflight: true, cacheWarming: "off", deferHintCompression: true, ...options,
		// A hidden SDK tool is registered by name but is not admitted implicitly.
		customTools: inactiveTool ? [{
			name: inactiveTool, label: inactiveTool, description: "Inactive regression fixture", hidden: true,
			parameters: { type: "object", properties: {} },
			execute: async () => { throw new Error("this fixture must not execute"); },
		}] : [],
	});
	live.add(session);
	return session;
};
const names = (session: Awaited<ReturnType<typeof create>>) => [...session.getEnabledToolNames()].sort();
const save = async (session: Awaited<ReturnType<typeof create>>) => {
	const manager = session.sessionManager;
	await manager.ensureOnDisk();
	await manager.flush();
	const file = manager.getSessionFile();
	assert.ok(file);
	await session.dispose();
	live.delete(session);
	return file;
};
const reopen = async (file: string, options?: Parameters<typeof create>[1], inactiveTool?: string) =>
	create(await SessionManager.open(file, sessionDir), options, inactiveTool);

try {
	const cli = await create(undefined, { toolNames: ["read", "bash"] });
	assert.deepEqual(names(cli), ["bash", "read"], "the launch selection is active before any turn");
	const cliFile = await save(cli);
	const resumed = await reopen(cliFile);
	assert.deepEqual(names(resumed), ["bash", "read"], "cold resume preserves the explicit SDK/CLI launch selection");
	assert.ok(resumed.getAllToolNames().includes("write"), "selection does not remove other available tools");
	await save(resumed);
	console.log("SDK launch subset survives a message-free cold resume");

	const restricted = await reopen(cliFile, { toolNames: ["read", "write"], restrictToolNames: true });
	assert.deepEqual(names(restricted), ["read"], "a saved selection is intersected with the current restricted ceiling");
	await restricted.setActiveToolsByName(["write"], { persist: true });
	await save(restricted);
	assert.deepEqual(names(await reopen(cliFile)), ["bash", "read"], "restricted selection never overwrites the durable unrestricted choice");
	console.log("Current ceiling only narrows the selection and is not persisted");

	const explicitFile = await save(await create(undefined, { toolNames: ["read"] }));
	const restored = await reopen(explicitFile);
	assert.deepEqual(names(restored), ["read"], "without startup flags, cold resume restores the saved selection");
	await save(restored);
	const overridden = await reopen(explicitFile, { toolNames: ["read", "bash"] });
	assert.deepEqual(names(overridden), ["bash", "read"], "explicit startup flags replace the saved selection");
	await save(overridden);
	assert.deepEqual(names(await reopen(explicitFile)), ["bash", "read"], "the explicit override becomes the next saved selection");
	console.log("Cold resume restores the saved selection unless startup flags replace it");

	const widerFile = await save(await create(undefined, { toolNames: ["read", "bash", "edit"] }));
	for (const [admitted, excluded] of [
		[["read", "bash"], "edit"],
		[["read"], "bash"],
	] as const) {
		const limited = await create(undefined, { toolNames: [...admitted] }, excluded);
		assert.ok(limited.getToolByName(excluded), `${excluded} is registered but was not admitted at startup`);
		assert.deepEqual(names(limited), [...admitted].sort(), "registration does not activate the fixture");
		assert.equal(await limited.switchSession(widerFile), true);
		assert.deepEqual(names(limited), [...admitted].sort(), `hot resume must not enable ${excluded} outside the startup ceiling`);
		await save(limited);
	}
	assert.deepEqual(names(await reopen(widerFile)), ["bash", "edit", "read"], "hot resume does not persist the narrowed subset");
	console.log("Hot resume never activates registered tools outside the original startup list");

	const hiddenTool = "resume_hidden_tool";
	const hiddenFile = await save(await create(undefined, { toolNames: ["read", hiddenTool] }, hiddenTool));
	const withoutFlags = await create(undefined, {}, hiddenTool);
	assert.ok(withoutFlags.getToolByName(hiddenTool), "the hidden fixture is registered without tool flags");
	assert.ok(!names(withoutFlags).includes(hiddenTool), "the fixture is outside the default startup ceiling");
	assert.equal(await withoutFlags.switchSession(hiddenFile), true);
	const hotWithoutFlags = names(withoutFlags);
	await save(withoutFlags);
	const coldWithoutFlags = await reopen(hiddenFile, undefined, hiddenTool);
	assert.deepEqual(names(coldWithoutFlags), ["read"], "cold resume also respects the default startup ceiling");
	assert.deepEqual(coldWithoutFlags.sessionManager.getCueloToolSelection()?.toSorted(), ["read", hiddenTool],
		"neither hot nor cold resume rewrites the original selection");
	await save(coldWithoutFlags);

	const emptyMountsFile = await save(await create(undefined, { toolNames: ["read"] }));
	const emptyMounts = await reopen(emptyMountsFile, { toolNames: ["read", "bash"], mountedToolNames: [] });
	const activeWithEmptyMounts = names(emptyMounts);
	await save(emptyMounts);
	assert.deepEqual({
		hotWithoutFlags,
		activeWithEmptyMounts,
		restoredAfterEmptyMounts: names(await reopen(emptyMountsFile)),
	}, {
		hotWithoutFlags: ["read"],
		activeWithEmptyMounts: ["bash", "read"],
		restoredAfterEmptyMounts: ["bash", "read"],
	}, "the default hot ceiling and explicit selection with an empty mount list are independent");
	console.log("Default hot/cold resumes honor the startup ceiling without persisting the filter; empty mounts permit a saved explicit override");

	const transient = await create();
	const defaults = names(transient);
	assert.ok(defaults.includes("read") && defaults.includes("bash") && defaults.includes("write"));
	await transient.setActiveToolsByName(["bash"]);
	assert.deepEqual(names(transient), ["bash"]);
	const transientFile = await save(transient);
	const warm = await reopen(transientFile);
	assert.deepEqual(names(warm), defaults, "the runtime tool mutator does not persist transient selection");
	assert.equal(await warm.switchSession(cliFile), true);
	assert.deepEqual(names(warm), ["bash", "read"], "in-process resume restores the target selection");
	assert.equal(await warm.switchSession(transientFile), true);
	assert.deepEqual(names(warm), defaults, "switching back to an unselected session restores defaults");
	await warm.setActiveToolsByName(["read"], { persist: true });
	await warm.setActiveToolsByName(["bash"]);
	const pickerFile = await save(warm);
	assert.deepEqual(names(await reopen(pickerFile)), ["read"], "a transient activation cannot replace the saved picker choice");
	console.log("Explicit runtime selections survive; transient runtime changes do not");

	const allOffFile = await save(await create(undefined, { toolNames: [] }));
	assert.deepEqual(names(await reopen(allOffFile)), [], "explicit all-off is distinct from no saved selection");
	console.log("Explicit all-off survives cold resume");

	const persistLimited = await create(undefined, { toolNames: ["read"] }, "hidden_probe");
	assert.ok(persistLimited.getToolByName("hidden_probe"), "the excluded name is registered");
	await persistLimited.setActiveToolsByName(["hidden_probe"]);
	assert.deepEqual(names(persistLimited), ["hidden_probe"], "transient activations remain unrestricted");
	await persistLimited.setActiveToolsByName(["hidden_probe"], { persist: true });
	const outsideStartup = {
		active: names(persistLimited),
		saved: persistLimited.sessionManager.getCueloToolSelection(),
	};

	const gatedSettings = Settings.isolated({
		"models.offline": true, "tools.commands": false, "memory.backend": "off",
		"skills.enabled": false, "includeWorkspaceTree": false, "dev.autoqa": false, "grep.enabled": false,
	});
	const gated = await create(undefined, { settings: gatedSettings });
	const deselected = await create(undefined, { settings: gatedSettings });
	await deselected.setActiveToolsByName(["read"], { persist: true });
	assert.equal(gated.getToolByName("grep"), undefined);
	assert.equal(deselected.getToolByName("grep"), undefined);
	cfgGrepEnabled.override(gatedSettings, true);
	const deadline = Date.now() + 4000;
	while ((!names(gated).includes("grep") || !deselected.getToolByName("grep")) && Date.now() < deadline) {
		await Bun.sleep(10);
	}
	assert.ok(names(gated).includes("grep"), "the live grep gate must register and activate grep");
	assert.ok(deselected.getToolByName("grep"), "the live grep gate must register grep even if explicitly deselected");
	assert.ok(!names(deselected).includes("grep"), "the live gate must respect explicit deselection");
	const unselectedFile = await save(await create(undefined, { settings: gatedSettings }));
	const grepFile = await save(await create(undefined, { settings: gatedSettings, toolNames: ["grep"] }));
	assert.equal(await gated.switchSession(grepFile), true);
	const hotAfterGate = names(gated);
	await gated.setActiveToolsByName(["grep"], { persist: true });
	await deselected.setActiveToolsByName(["grep"], { persist: true });
	const afterGate = (session: Awaited<ReturnType<typeof create>>) => ({
		active: names(session),
		saved: session.sessionManager.getCueloToolSelection(),
	});
	assert.deepEqual({
		outsideStartup,
		settingsActivated: afterGate(gated),
		hotAfterGate,
		settingsRegisteredOnly: afterGate(deselected),
	}, {
		outsideStartup: { active: [], saved: [] },
		settingsActivated: { active: ["grep"], saved: ["grep"] },
		hotAfterGate: ["grep"],
		settingsRegisteredOnly: { active: [], saved: [] },
	}, "persist only admits startup and settings-activated tools, not all registered tools");
	assert.equal(await gated.switchSession(unselectedFile), true);
	assert.equal(gated.sessionManager.getCueloToolSelection(), undefined, "restoring defaults must not save a selection");
	assert.ok(names(gated).includes("grep"), "the unselected transcript must restore the settings-activated grep");

	assert.equal(await gated.switchSession(explicitFile), true);
	cfgGrepEnabled.override(gatedSettings, false);
	await gated.reconcileBuiltinTools();
	assert.equal(gated.getToolByName("grep"), undefined, "turning the gate off removes grep");
	cfgGrepEnabled.override(gatedSettings, true);
	await gated.reconcileBuiltinTools();
	assert.ok(gated.getToolByName("grep"), "turning the gate back on re-registers grep");
	assert.ok(!names(gated).includes("grep"), "the saved selection does not include the re-registered grep");
	assert.equal(await gated.switchSession(unselectedFile), true);
	assert.equal(gated.sessionManager.getCueloToolSelection(), undefined);
	assert.ok(!names(gated).includes("grep"), "a removed tool must not rejoin the baseline through inactive registration");
	await gated.setActiveToolsByName(["grep"], { persist: true });
	assert.deepEqual(names(gated), [], "a removed and inactively registered tool is outside the ceiling");
	assert.deepEqual(gated.sessionManager.getCueloToolSelection(), []);
	console.log("Persistent selections enforce admission; the live grep gate admits only the activated tool");
} finally {
	await Promise.all([...live].map(session => session.dispose()));
	authStorage.close();
	await rm(root, { recursive: true, force: true });
}
