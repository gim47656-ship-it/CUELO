import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const target = process.env.OMP_CORE_PATCH_TARGET;
assert.ok(target, "OMP_CORE_PATCH_TARGET must name an isolated patched core");
const root = resolve(target);
const { version } = await Bun.file(join(root, "package.json")).json();
const profile = resolve(import.meta.dirname, "../agent/config.yml");
const managedConfig = Bun.file(profile);
if (await managedConfig.exists()) {
	const managed = Bun.YAML.parse(await managedConfig.text()) as { secrets?: { enabled?: unknown } };
	assert.equal(managed?.secrets?.enabled, "off", "private profile must explicitly disable secrets");
} else {
	console.log("SKIP private secrets policy assertion: config.yml is absent in the public mirror");
}
const cwd = mkdtempSync(join(tmpdir(), "cuelo-secrets-policy-"));
try {
	writeFileSync(join(cwd, "config.yml"), 'secrets:\n  enabled: "off"\n');
	const { Settings } = await import(join(root, "src/config/settings.ts"));
	const secrets = await import(join(root, "src/secrets/settings.ts"));
	const settings = await Settings.loadReadOnly({ cwd, agentDir: cwd });
	const mode = secrets.cfgSecretsEnabled.get(settings);
	if (Bun.semver.order(version, "19.4.1") < 0) {
		assert.equal(mode, false);
		console.log(`${version}: effective secrets.enabled=false`);
	} else {
		assert.equal(mode, "off");
		assert.equal(secrets.isSecretsPasteEnabled(mode), false);
		assert.equal(secrets.isSecretsScannerEnabled(mode), false);
		console.log(`${version}: effective secrets.enabled=off, paste=false, scanner=false`);
	}
} finally {
	rmSync(cwd, { recursive: true, force: true });
}
