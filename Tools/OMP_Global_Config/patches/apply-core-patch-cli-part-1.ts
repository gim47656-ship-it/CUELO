// apply-core-patch-cli-test.ts 의 [1] import 무동작, [2] 직접 실행의 출력과 종료 코드.
// 실행(저장소에서): bun run patches/apply-core-patch-cli-test.ts 가 모든 부분을 함께 돌린다.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { SCRIPT, baseEnv, check, copyTargets, emptyTarget, fakeHome, finish, fixture, fixtureUnchanged, run, tmpRoot } from "./apply-core-patch-cli-fixture";

console.log("\n[1] import 는 대상을 찾지도, 쓰지도, 프로세스를 끝내지도 않는다");
// 자식 프로세스로 import 한다. 가드가 깨져 있으면 여기서 실제 적용이 돌아 사본이 바뀌고
// 출력과 종료 코드로 바로 드러난다(시험 프로세스 자신이 죽지는 않는다).
const importer = join(tmpRoot, "importer.mjs");
writeFileSync(
	importer,
	`await import(${JSON.stringify(pathToFileURL(SCRIPT).href)});\nconsole.log("IMPORT-OK");\n`,
	"utf8",
);
for (const [label, exe] of [
	["node", "node"],
	["bun", process.execPath],
] as const) {
	const r = spawnSync(exe, [importer], { encoding: "utf8", env: baseEnv });
	const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
	check(`${label}: import 는 끝까지 돌아가고 프로세스를 끝내지 않는다`, r.status === 0 && out.includes("IMPORT-OK"), `code=${r.status} out=${out.slice(0, 200)}`);
	check(`${label}: import 는 대상 탐색·적용 로그를 내지 않는다`, !out.includes("대상 ") && !out.includes("적용 ") && !out.includes("NOTFOUND"), out.slice(0, 200));
	check(`${label}: import 는 대상 파일을 쓰지 않는다`, fixtureUnchanged());
	check(`${label}: import 는 백업도 만들지 않는다`, !existsSync(join(fakeHome, ".omp/core-patch-backup")));
}

console.log("\n[2] 직접 실행 — --check / 적용 / --revert 의 출력과 종료 코드");
const checkBefore = run(["--check"]);
check("미적용 사본의 --check 는 MISSING 과 1 이다", checkBefore.code === 1 && checkBefore.out.includes("MISSING"), `code=${checkBefore.code} out=${checkBefore.out.slice(-200)}`);
check("--check 는 대상 경로를 밝힌다", checkBefore.out.includes(fixture), checkBefore.out.slice(0, 200));
check("--check 는 아무것도 쓰지 않는다", fixtureUnchanged());

const recoveryRel = "src/session/turn-recovery.ts";
const pristineRecovery = readFileSync(join(fixture, recoveryRel), "utf8");
const cleanTail = "if (accountPolicyDenial && currentModel) {";
const deployedTail = "if (!switchedModel && accountPolicyDenial && currentModel) {";
const legacyTarget = pristineRecovery.includes("kUsageLimitRequestProvider") && pristineRecovery.includes(cleanTail)
	? join(tmpRoot, "legacy-tail", "target")
	: undefined;

const applied = run([]);
check("기본 실행은 적용하고 0 으로 끝난다", applied.code === 0 && applied.out.includes("적용 완료"), `code=${applied.code} out=${applied.out.slice(-2_000)}`);
check("적용은 실제로 파일을 바꾼다", !fixtureUnchanged());
check("적용은 백업을 임시 홈에 남긴다", existsSync(join(fakeHome, ".omp/core-patch-backup")));
const completionBridgeAfterApply = readFileSync(join(fixture, "src/eval/completion-bridge.ts"), "utf8");
check(
	"eval completion retains the explicit effort integration on the normal tier path",
	completionBridgeAfterApply.split("const effectiveCandidates =").length - 1 === 1,
);

// Both revert cases start from the same real CLI apply without running it twice.
if (legacyTarget !== undefined) copyTargets(fixture, legacyTarget);

const checkAfter = run(["--check"]);
check("적용 뒤 --check 는 APPLIED 와 0 이다", checkAfter.code === 0 && checkAfter.out.includes("APPLIED"), `code=${checkAfter.code} out=${checkAfter.out.slice(-200)}`);

const again = run([]);
check("이미 적용된 대상의 재실행은 SKIP 과 0 이다", again.code === 0 && again.out.includes("SKIP"), `code=${again.code} out=${again.out.slice(-200)}`);

const reverted = run(["--revert"]);
check("--revert 는 복원 완료와 0 으로 끝난다", reverted.code === 0 && reverted.out.includes("복원 완료"), `code=${reverted.code} out=${reverted.out.slice(-2_000)}`);
check("--revert 는 원본 바이트로 되돌린다", fixtureUnchanged());

// The obsolete provider patch once changed the tail of a retained account-pin body.
if (legacyTarget !== undefined) {
	const env = { ...baseEnv, OMP_CORE_PATCH_TARGET: legacyTarget };
	const recovery = join(legacyTarget, recoveryRel);
	const cleanApplied = readFileSync(recovery, "utf8");
	check("fresh apply keeps the account-policy tail clean", cleanApplied.includes(cleanTail) && !cleanApplied.includes(deployedTail));
	const deployed = cleanApplied.replace(cleanTail, deployedTail);
	writeFileSync(recovery, deployed);
	const legacyCheck = run(["--check"], { env });
	check("old account-policy tail passes read-only --check", legacyCheck.code === 0 && readFileSync(recovery, "utf8") === deployed, legacyCheck.out.slice(-500));
	const legacyRevert = run(["--revert"], { env });
	check("old account-policy tail reverts the account pin, leaving the original tail", legacyRevert.code === 0 &&
		readFileSync(recovery, "utf8") === pristineRecovery.replace(cleanTail, deployedTail), legacyRevert.out.slice(-500));
}

const notFound = run(["--check"], { env: { ...baseEnv, OMP_CORE_PATCH_TARGET: emptyTarget } });
check("설치가 없으면 NOTFOUND 와 2 다", notFound.code === 2 && notFound.out.includes("NOTFOUND"), `code=${notFound.code} out=${notFound.out.slice(-200)}`);

finish();
