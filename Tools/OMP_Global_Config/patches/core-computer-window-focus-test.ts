// 2026-12-18 사용자 결정: 사용자가 지목한 작업 창(AnyDesk, WinBoat, 테스트 앱 등)의 직접 포커싱·복원과 이미 열린 창의
// 무해한 탐색/입력의 승인 경계를 실제 코어가 렌더링한 추가 프롬프트와 규칙에서 확인한다.
// 코어의 computer-use 문구를 바꾸는 규칙은 agent/extensions/tests/prompt-compact.test.ts가 본다.
// 실행: OMP_CORE_PATCH_TARGET=<core> bun run patches/core-computer-window-focus-test.ts
import { strict as assert } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const target = process.env.OMP_CORE_PATCH_TARGET;
if (!target) throw new Error("OMP_CORE_PATCH_TARGET is required");
const repo = resolve(import.meta.dirname, "../../..");

{
	// The Linux runtime append prompt is private (Tools/CUELO_Setup is absent from the public mirror); verify it only
	// in a private checkout. The public surface rule below is checked in both checkouts.
	const privateCheckout = existsSync(join(repo, ".publicignore"));
	if (privateCheckout) {
		const appendPath = join(repo, "Tools/CUELO_Setup/linux/APPEND_SYSTEM.md");
		const systemPrompt = await import(`${resolve(target)}/src/system-prompt.ts`);
		const append = await systemPrompt.resolvePromptInput(appendPath, "append system prompt", { expandAtImports: true });
		assert.ok(append, "APPEND_SYSTEM resolves to rendered prompt text");
		// System-wide installs and the isolated /tmp exception live once in the global rules (prompt-compact.test.ts), not here.
		assert.doesNotMatch(append, /isolated temporary folder/);
		assert.match(append, /User-designated task window \(AnyDesk, WinBoat, test app, etc\.\)/);
		assert.match(append, /restore the previous window and pointer/);
		assert.match(append, /Alt\+Tab/);
		assert.match(append, /60-second foreground wait/);
		assert.match(append, /already-open AnyDesk\/VM\/test windows need no fresh confirmation form/);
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

	console.log(`PASS: surface rule${privateCheckout ? ", APPEND_SYSTEM" : ""}`);
}
