// Run against patched core 19.3.0. The kernels use the embedded shell; no provider is contacted.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const target = process.env.OMP_CORE_PATCH_TARGET;
assert.ok(target, "OMP_CORE_PATCH_TARGET is required");
const { createAgentSession } = await import(join(target, "src/sdk.ts"));
const { SessionManager } = await import(join(target, "src/session/session-manager.ts"));
const { Settings } = await import(join(target, "src/config/settings.ts"));
const { AuthStorage } = await import(join(dirname(target), "pi-ai/src/auth-storage.ts"));
const root = await mkdtemp(join(tmpdir(), "core-eval-sh-cwd-"));
const cwd = join(root, "project");
const sub = join(cwd, "sub");
const agentDir = join(root, "agent");
await mkdir(sub, { recursive: true });
await mkdir(agentDir);
const authStorage = await AuthStorage.create(join(root, "auth.db"));
try {
	const { session } = await createAgentSession({
		cwd, agentDir, authStorage, sessionManager: SessionManager.inMemory(cwd),
		settings: Settings.isolated({ "models.offline": true, "tools.commands": false, "memory.backend": "off", "skills.enabled": false }),
		enableMCP: false, enableLsp: false, enableIrc: false, disableExtensionDiscovery: true,
		preloadedCustomToolPaths: [], rules: [], skills: [], contextFiles: [], promptTemplates: [], slashCommands: [],
		skipPythonPreflight: true, cacheWarming: "off", deferHintCompression: true,
	});
	try {
		const evalTool = session.getToolByName("eval");
		assert.ok(evalTool);
		for (const [name, language, code, expected] of [
			["positional-timeout", "py", 'print(sh("pwd", 2).strip())', cwd],
			["keyword-cwd", "py", 'print(sh("pwd", cwd="sub").strip())', sub],
			["timeout-and-cwd", "py", 'print(sh("pwd", 2, cwd="sub").strip())', sub],
			["enforced-timeout", "py", [
				"try:",
				'    sh("sleep 1", 0.1)',
				"except ShellError as error:",
				'    print("timeout honored" if "timed out after 0.1s" in str(error) else str(error))',
			].join("\n"), "timeout honored"],
			["js-options", "js", 'console.log((await sh("pwd", { cwd: "sub", timeout: 2 })).trim())', sub],
		]) {
			const output = await evalTool.execute(`sh-${name}`, { language, code });
			const text = output.content.map((item: { type: string; text?: string }) => item.type === "text" ? item.text : "").join("\n");
			assert.ok(text.split(/\r?\n/).includes(expected), `${name}: expected ${expected}\n${text}`);
			console.log(`${name}: ${language} sh printed ${expected}`);
		}
	} finally {
		await session.dispose();
	}
} finally {
	authStorage.close();
	await rm(root, { recursive: true, force: true });
}

// The standalone SDK smoke process can stay alive after session/kernel teardown.
// Exit only after every assertion and all test-owned cleanup have completed.
process.exit(0);
