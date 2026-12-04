// Run with an isolated HOME against two disposable, patched core installations.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import promptCompact, { SKILL_CATALOG_POINTER } from "../agent/extensions/prompt-compact";

type PromptHook = (event: { systemPrompt: string[] }, context: { cwd: string }) => { systemPrompt: string[] };
type Skill = { filePath: string };
const [oldTarget, newTarget] = process.argv.slice(2);
assert.ok(oldTarget && newTarget, "usage: bun core-prompt-catalog-proof.ts <19.4.0 coding-agent> <19.4.2 coding-agent>");
const repo = resolve(import.meta.dir, "../../..");
const profile = join(repo, "Tools/OMP_Global_Config/agent");
const skillsDir = join(profile, "skills");
const tracked = new Set(execFileSync("git", ["ls-files", "-z", "--", skillsDir], { cwd: repo, encoding: "utf8" })
	.split("\0").filter(file => file.endsWith("/SKILL.md")).map(file => join(repo, file)));
assert.ok(tracked.size > 0, "tracked profile contains no skills");
const config = Bun.YAML.parse(readFileSync(join(profile, "config.yml"), "utf8")) as {
	skills: { enabled?: boolean; ignoredSkills?: string[]; manualSkills?: string[]; includeSkills?: string[] };
	disabledExtensions?: string[];
};
let rewrite: PromptHook | undefined;
promptCompact({ on: (name: string, handler: PromptHook) => { if (name === "before_agent_start") rewrite = handler; } } as never);
assert.ok(rewrite, "prompt-compact did not register its real hook");

function catalog(blocks: readonly string[]): string {
	const matches = blocks.flatMap(block => [...block.matchAll(/^<skills>\n[\s\S]*?^<\/skills>$/gm)]);
	assert.equal(matches.length, 1, "expected exactly one <skills> block from the core prompt template");
	return matches[0]![0];
}

async function inspect(target: string, version: string, compact: PromptHook): Promise<Buffer> {
	const root = resolve(target);
	const metadata = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	assert.equal(metadata.name, "@oh-my-pi/pi-coding-agent");
	assert.equal(metadata.version, version);
	const { loadSkills } = await import(join(root, "src/extensibility/skills.ts"));
	const { buildSystemPrompt } = await import(join(root, "src/system-prompt.ts"));
	const discovered = await loadSkills({
		...config.skills, disabledExtensions: config.disabledExtensions, cwd: homedir(),
		customDirectories: [skillsDir],
		enableClaudeProject: false, enablePiUser: false, enablePiProject: false,
		enableAgentsUser: false, enableAgentsProject: false,
	});
	assert.deepEqual(discovered.warnings, []);
	const skills = (discovered.skills as Skill[]).filter(skill => tracked.has(skill.filePath));
	const { systemPrompt } = await buildSystemPrompt({
		cwd: repo, contextFiles: [], noContextFiles: true, skills, toolNames: ["read"],
	});
	const raw = catalog(systemPrompt);
	const rendered = catalog(compact({ systemPrompt }, { cwd: repo }).systemPrompt);
	assert.notEqual(rendered, raw, `${version} prompt catalog was not compacted`);
	assert.ok(rendered.includes(SKILL_CATALOG_POINTER), `${version} catalog has no discovery pointer`);
	const bytes = Buffer.from(rendered, "utf8");
	console.log(`${version}: ${bytes.length} bytes (${[...rendered].length} characters) in the provider-visible skill catalog`);
	return bytes;
}

const old = await inspect(oldTarget, "19.4.0", rewrite);
const next = await inspect(newTarget, "19.4.2", rewrite);
assert.ok(old.equals(next), "provider-visible skill catalog bytes differ between core versions");
console.log("Tracked profile renders byte-identical compact skill catalogs");
