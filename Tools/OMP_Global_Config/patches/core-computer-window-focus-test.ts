// 2026-12-18 사용자 결정: 사용자가 지목한 작업 창(AnyDesk, WinBoat, 테스트 앱 등)의 직접 포커싱·복원과 이미 열린 창의
// 무해한 탐색/입력, 시스템 전역 설치와 임시 격리 일회성 시험의 승인 경계를 실제 코어 패치와 렌더링 결과에서 확인한다.
// 실행(CI): OMP_CORE_PATCH_TARGET=<fork core> CUELO_CI_PATCHER_PRISTINE=<pristine 19.4.9> bun run patches/core-computer-window-focus-test.ts
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { corePatchTargetFiles, forkBuild } from "./apply-core-patch.mjs";

const target = process.env.OMP_CORE_PATCH_TARGET;
if (!target) throw new Error("OMP_CORE_PATCH_TARGET is required");
const patcher = join(import.meta.dirname, "apply-core-patch.mjs");
const repo = resolve(import.meta.dirname, "../../..");

function patchableCore(): string {
	const candidates = [
		process.env.CUELO_CI_PATCHER_PRISTINE,
		process.env.OMP_CORE_PATCH_BACKUP,
		process.env.CUELO_CI_CORE_PRISTINE,
		target,
	];
	for (const candidate of candidates) {
		if (!candidate) continue;
		const root = resolve(candidate);
		if (existsSync(join(root, "src/registry/agent-registry.ts")) && !forkBuild(root)) return root;
	}
	throw new Error("a pristine non-fork 19.4.9 core is required (CUELO_CI_PATCHER_PRISTINE or OMP_CORE_PATCH_BACKUP)");
}

// Apply the real patcher to an isolated copy of the patchable 19.4.9 source files.
const pristine = patchableCore();
const scratch = mkdtempSync(join(tmpdir(), "omp-computer-focus-"));
const fixture = join(scratch, "core");
const home = join(scratch, "home");
mkdirSync(home, { recursive: true });
try {
	for (const rel of corePatchTargetFiles()) {
		const src = join(pristine, rel);
		if (!existsSync(src)) continue;
		const dest = join(fixture, rel);
		mkdirSync(dirname(dest), { recursive: true });
		copyFileSync(src, dest);
	}
	const env = { ...process.env, HOME: home, USERPROFILE: home, OMP_CORE_PATCH_TARGET: fixture };
	const patch = spawnSync("node", [patcher], { encoding: "utf8", env });
	assert.equal(patch.status, 0, `apply failed:\n${patch.stdout}${patch.stderr}`);
	const check = spawnSync("node", [patcher, "--check"], { encoding: "utf8", env });
	assert.equal(check.status, 0, `--check failed:\n${check.stdout}${check.stderr}`);
	assert.ok(check.stdout.includes("APPLIED"), "patcher reports APPLIED");

	const patchedPromptPath = join(fixture, "src/prompts/system/computer-use.md");
	const patchedPrompt = readFileSync(patchedPromptPath, "utf8");
	const originalPrompt = readFileSync(join(pristine, "src/prompts/system/computer-use.md"), "utf8");
	assert.notEqual(patchedPrompt, originalPrompt, "patch changed the computer-use prompt");

	const piUtils = join(dirname(resolve(target)), "pi-utils/src/prompt.ts");
	const prompt = await import(piUtils);
	const { computerUseGuidanceForHost } = await import(`${resolve(target)}/src/tools/computer.ts`);
	const rendered = [false, true].map(ompTakeover => prompt.render(patchedPrompt, { ompTakeover, act: true }));
	for (const text of rendered) assert.match(text, /- User-designated task window \(AnyDesk, WinBoat, test app, etc\.\)/, "the new window rule renders in both takeover modes");
	const native = computerUseGuidanceForHost(rendered[0], "linux", {});
	for (const text of [rendered[0], native]) {
		assert.match(text, /- User-designated task window \(AnyDesk, WinBoat, test app, etc\.\)/);
		assert.match(text, /focus it directly \(`xdotool windowactivate`, `raise\(\)`, `takeover`\)/);
		assert.match(text, /restore the previous window and pointer/);
		assert.match(text, /Never ask the user to Alt\+Tab or keep the window in front for 60 seconds/);
		// Explicit refusal, physical intervention and hard safety gates stay intact.
		assert.match(text, /Explicit `refuse` still forbids takeover\/raise\/acquire/);
		assert.match(text, /refuse sent NOTHING, forbids takeover\/raise\/acquire: use relay\/AX or hand off/);
		assert.ok(!text.includes("Never `raise()` or activate an app just to make input work."), "nonfork 19.4.9 patched prompt does not retain the blanket raise ban");
		assert.match(text, /physical intervention \(`UserIntervened`\) is never overridden/);
		assert.match(text, /<critical> risk gates \(deletion, production server stop\/restart, payment, external transmission, account\/security\/system-settings changes, sensitive screens to external models\) still require confirmation/);
		assert.match(text, /Confirm immediately before external side effects unless user explicitly authorized exact action\./);
		assert.match(text, /Provider safety checks MUST receive explicit interactive approval; fail closed otherwise\./);
		assert.doesNotMatch(text, /\{\{[#/]|\{%-?\s*(?:if|elif|else|endif|for|endfor)\b/);
	}
	assert.match(native, /After `BackgroundUnavailable`, follow the setting the error names/);

	const revert = spawnSync("node", [patcher, "--revert"], { encoding: "utf8", env });
	assert.equal(revert.status, 0, `--revert failed:\n${revert.stdout}${revert.stderr}`);
	assert.equal(readFileSync(patchedPromptPath, "utf8"), originalPrompt, "--revert restores the pristine prompt");

	// The Linux runtime append prompt is private (Tools/CUELO_Setup is absent from the public mirror); verify it only
	// in a private checkout. The real core prompt and the public surface rule below are checked in both checkouts.
	const privateCheckout = existsSync(join(repo, ".publicignore"));
	if (privateCheckout) {
		const appendPath = join(repo, "Tools/CUELO_Setup/linux/APPEND_SYSTEM.md");
		const systemPrompt = await import(`${resolve(target)}/src/system-prompt.ts`);
		const append = await systemPrompt.resolvePromptInput(appendPath, "append system prompt", { expandAtImports: true });
		assert.ok(append, "APPEND_SYSTEM resolves to rendered prompt text");
		assert.match(append, /system-wide software installs \(`apt`, services, drivers, network, registry\)/);
		assert.match(append, /one-off run in an isolated temporary folder \(`\/tmp` etc\.\) that downloads a hash-verified official distribution, tests it and cleans up needs no approval/);
		assert.match(append, /User-designated task window \(AnyDesk, WinBoat, test app, etc\.\)/);
		assert.match(append, /restore the previous window and pointer/);
		assert.match(append, /Alt\+Tab/);
		assert.match(append, /60-second foreground wait/);
		assert.match(append, /already-open AnyDesk\/VM\/test windows proceed without a fresh confirmation form/);
		assert.match(append, /Explicit `refuse`, physical intervention \(`UserIntervened`\) and hard safety gates remain/);
		for (const risk of ["deletion", "production server stop/restart", "payment", "external transmission", "account/security/system-settings changes", "sensitive screens to external models"]) {
			assert.ok(append.includes(risk), `APPEND_SYSTEM keeps hard gate: ${risk}`);
		}
	}

	// The surface rule is served by rule:// as the frontmatter-stripped body; render it through the core parser.
	const { parseFrontmatter } = await import(join(dirname(resolve(target)), "pi-utils/src/frontmatter.ts"));
	const surfacePath = join(repo, "Tools/OMP_Global_Config/agent/rules/surface-verification-procedure.md");
	const surfaceRaw = readFileSync(surfacePath, "utf8");
	const surface = parseFrontmatter(surfaceRaw, { source: surfacePath }).body;
	assert.ok(!surface.includes("description: Browser, image"), "rule frontmatter is stripped from the rendered rule body");
	assert.match(surface, /사용자가 지목한 작업 창은 직접 포커싱해 조작한다/);
	assert.match(surface, /`xdotool windowactivate`, `raise\(\)`, `takeover`/);
	assert.match(surface, /원래 창과 포인터를 복원/);
	assert.match(surface, /`Alt\+Tab` 전환이나 60초 전면 유지 대기를 요구하지 않는다/);
	assert.match(surface, /명시적 `refuse` 설정, 물리적/);
	assert.match(surface, /요청 세션의 이미 열린 창은 매번 사전 확인하지 않는다/);
	assert.match(surface, /무해 입력·테스트를 매번 사전 확인 폼 없이 바로 실행/);
	for (const risk of ["삭제", "운영 서버 정지·재시작", "결제", "외부", "계정·보안·시스템 설정 변경", "민감 화면의 외부 모델 전송"]) {
		assert.ok(surface.includes(risk), `surface rule keeps hard gate: ${risk}`);
	}
	assert.ok(surface.includes("이 절차는 권고이며 승인 경계를 낮추지 않는다"), "surface rule still does not lower approval boundaries");

	console.log(`PASS: 19.4.9 patch prompt rendering, refusal/intervention gates, surface rule${privateCheckout ? ", APPEND_SYSTEM" : ""}`);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
