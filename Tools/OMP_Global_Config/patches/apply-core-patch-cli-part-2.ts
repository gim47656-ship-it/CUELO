// apply-core-patch-cli-test.ts 의 [3] 호출 표기, [4] 도움말과 잘못된 인자, [5] 같은 파일 조건, [N] schema 일부 복구, [P] 뒤 대상 누락.
// 실행(저장소에서): bun run patches/apply-core-patch-cli-test.ts 가 모든 부분을 함께 돌린다.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SCRIPT, baseEnv, check, finish, run, snapshot, tmpRoot } from "./apply-core-patch-cli-fixture";

console.log("\n[3] 호출 표기가 달라도 직접 실행으로 인식한다 (Windows 경로)");
// 가드가 경로 비교이므로, 호출 표기가 달라 CLI 가 조용히 아무 일도 하지 않는 것이
// 이 변경의 실제 회귀 위험이다. 표기별로 실제로 main 이 돌았는지(대상 출력)를 본다.
const invocations: Array<[string, string, string | undefined]> = [
	["절대 경로", SCRIPT, undefined],
	["슬래시 경로", SCRIPT.replaceAll("\\", "/"), undefined],
	["상대 경로", "./apply-core-patch.mjs", dirname(SCRIPT)],
	["드라이브 문자 소문자", SCRIPT.charAt(0).toLowerCase() + SCRIPT.slice(1), undefined],
];
// On Linux some Windows spellings are identical, including the working directory.
const checksByInvocation = new Map<string, ReturnType<typeof run>>();
for (const [label, scriptPath, cwd] of invocations) {
	const key = JSON.stringify([scriptPath, cwd]);
	let r = checksByInvocation.get(key);
	if (!r) {
		r = run(["--check"], { script: scriptPath, cwd });
		checksByInvocation.set(key, r);
	}
	check(`${label} 호출도 실제로 실행된다`, r.out.includes("대상 ") && r.code !== null, `code=${r.code} out=${r.out.slice(0, 200)}`);
}

console.log("\n[4] 도움말·잘못된 인자는 대상과 백업을 쓰지 않는다");
for (const [label, args, code] of [
	["도움말", ["--help"], 0],
	["알 수 없는 인자", ["--chek"], 1],
	["상충하는 모드", ["--check", "--revert"], 1],
] as const) {
	const queryTarget = join(tmpRoot, label, "target");
	const queryHome = join(tmpRoot, label, "home");
	mkdirSync(queryHome, { recursive: true });
	for (const [rel, bytes] of snapshot) {
		const dest = join(queryTarget, rel);
		mkdirSync(dirname(dest), { recursive: true });
		writeFileSync(dest, bytes);
	}
	const r = run([...args], { env: { ...baseEnv, USERPROFILE: queryHome, HOME: queryHome, OMP_CORE_PATCH_TARGET: queryTarget } });
	check(`${label}: 종료 코드 ${code}`, r.code === code, `code=${r.code} out=${r.out.slice(-200)}`);
	check(`${label}: 대상 바이트 보존`, [...snapshot].every(([rel, bytes]) => readFileSync(join(queryTarget, rel)).equals(bytes)));
	check(`${label}: 백업 생성 없음`, !existsSync(join(queryHome, ".omp/core-patch-backup")));
}

console.log("\n[5] 옛 판 적용본과 새 판 순정이 국소 문맥까지 같은 항목 — 같은 파일 조건(requires/excludes)");
// 18.5.0 upstream 은 task/index.ts 의 preflight·launch 에 우리 18.4.12 패치와 바이트까지 같은 model 전달 줄을 넣었다.
// 18.4.12 적용본을 순정 no-op 으로 오인하면 --revert 가 우리 줄을 못 지우고, 18.5.0 순정을 우리 적용본으로 오인하면
// --revert 가 upstream 줄을 지운다. 두 판을 가르는 것은 같은 파일의 18.5.0 전용 import 다.
const crossBody = (newImport: boolean) =>
	`import {\n${newImport ? "\tinvalidModelSelectorReason,\n" : ""}\tresolveEffectiveSubagentPolicy,\n} from "./structured-subagent";\n` +
	"\t\treturn resolveEffectiveSubagentPolicy({\n" +
	"\t\t\t...(params.effort !== undefined ? { effort: params.effort } : {}),\n" +
	"\t\t\t...(params.model !== undefined ? { model: params.model } : {}),\n" +
	'\t\t\t...("isolated" in params ? { isolation: { requested: params.isolated } } : {}),\n' +
	"\t\t});\n" +
	"\t\t\t\t...(params.effort !== undefined ? { effort: params.effort } : {}),\n" +
	"\t\t\t\tsolutionSpace: params.solutionSpace,\n" +
	"\t\t\t\t...(params.model !== undefined ? { model: params.model } : {}),\n" +
	"\t\t\t\t...(params.tools?.length\n";
for (const [label, newImport] of [["18.4.12 적용본", false], ["18.5.0 순정", true]] as const) {
	const crossTarget = join(tmpRoot, `cross-${newImport ? "new" : "old"}`, "target");
	const crossHome = join(tmpRoot, `cross-${newImport ? "new" : "old"}`, "home");
	mkdirSync(join(crossTarget, "src/registry"), { recursive: true });
	mkdirSync(join(crossTarget, "src/task"), { recursive: true });
	mkdirSync(crossHome, { recursive: true });
	writeFileSync(join(crossTarget, "src/registry/agent-registry.ts"), "");
	const indexPath = join(crossTarget, "src/task/index.ts");
	const before = crossBody(newImport);
	writeFileSync(indexPath, before);
	const env = { ...baseEnv, USERPROFILE: crossHome, HOME: crossHome, OMP_CORE_PATCH_TARGET: crossTarget };
	const checked = run(["--check"], { env });
	check(`${label}: task/index.ts 항목이 ambiguous 로 막히지 않는다`, !/ambiguous\s+src\/task\/index\.ts/.test(checked.out), checked.out.slice(-600));
	const r = run(["--revert"], { env });
	const after = readFileSync(indexPath, "utf8");
	if (newImport) {
		check(`${label}: --revert 는 upstream model 전달 줄을 지우지 않는다`, r.code === 0 && after === before, `code=${r.code} out=${r.out.slice(-600)}`);
	} else {
		check(
			`${label}: --revert 는 우리 model 전달 줄 둘을 되돌린다(순정 no-op 으로 오인하지 않음)`,
			r.code === 0 && !after.includes("{ model: params.model }") && after.includes("solutionSpace: params.solutionSpace,\n"),
			`code=${r.code} out=${r.out.slice(-600)}`,
		);
	}
}

console.log("\n[N] 일부 task schema만 model이 없을 때 다른 schema가 marker를 대신 채우지 않고 빠진 곳만 복구한다");
// 순정 schema에 모델 선택 계약만 복원한 호환 기준선에서 한 schema의 model을 뺀다.
// 18.8.4부터 upstream 순정에는 model 자체가 없지만, 보호할 계약은 여전히 한 schema만 복구하는 것이다.
const typesRel = "src/task/types.ts";
let baselineTypes = snapshot.get(typesRel)?.toString("utf8");
if (baselineTypes === undefined) throw new Error("기준선에 src/task/types.ts 가 없다");
const staticSchemas = ["export const taskItemSchema = type({", "const taskItemSchemaIsolated = type({", "export const taskSchema = type({", "const taskSchemaNoIsolation = type({"];
// 18.14.2 (#12229) declares `model` in every static schema itself; the patch no longer adds that line, so a
// stripped upstream line is not ours to restore and this scenario does not apply.
const upstreamOwnsModel = staticSchemas.every(header => {
	const start = (baselineTypes as string).indexOf(header);
	return /^\t"model\?": /m.test((baselineTypes as string).slice(start, (baselineTypes as string).indexOf("\n});", start)));
});
for (const header of staticSchemas) {
	const start = baselineTypes.indexOf(header);
	const end = baselineTypes.indexOf("\n});", start);
	const block = baselineTypes.slice(start, end);
	if (!/^\t"model\?": /m.test(block)) {
		const withModel = block.replace('\tsolutionSpace: "string",\n', '\tsolutionSpace: "string",\n\t"model?": "string | string[]",\n');
		baselineTypes = baselineTypes.slice(0, start) + withModel + baselineTypes.slice(end);
	}
}
const modelLine = /^\t"model\?": [^\n]*\n/m;
const modelLineCount = (text: string) => text.split("\n").filter(line => /^\t"model\?": /.test(line)).length;
if (upstreamOwnsModel) console.log("  SKIP  upstream declares model in every static task schema (18.14.2+)");
for (const header of upstreamOwnsModel ? [] : ["export const taskSchema = type({", "const taskSchemaNoIsolation = type({"]) {
	const partialRoot = join(tmpRoot, `partial-${header.includes("NoIsolation") ? "noiso" : "plain"}`);
	const partialTarget = join(partialRoot, "target");
	const partialHome = join(partialRoot, "home");
	mkdirSync(partialHome, { recursive: true });
	for (const [rel, bytes] of snapshot) {
		mkdirSync(dirname(join(partialTarget, rel)), { recursive: true });
		writeFileSync(join(partialTarget, rel), bytes);
	}
	const start = baselineTypes.indexOf(header);
	const end = baselineTypes.indexOf("\n});", start);
	const block = baselineTypes.slice(start, end);
	const stripped = block.replace(modelLine, "");
	check(`${header}: 준비 상태는 이 schema의 model 줄만 뺀다`, start >= 0 && stripped !== block && modelLineCount(baselineTypes.slice(0, start) + stripped + baselineTypes.slice(end)) === modelLineCount(baselineTypes) - 1);
	const partialPath = join(partialTarget, typesRel);
	writeFileSync(partialPath, baselineTypes.slice(0, start) + stripped + baselineTypes.slice(end), "utf8");
	const partialEnv = { ...baseEnv, USERPROFILE: partialHome, HOME: partialHome, OMP_CORE_PATCH_TARGET: partialTarget };
	const partialCheck = run(["--check"], { env: partialEnv });
	check(`${header}: model이 빠진 schema가 있으면 --check 는 APPLIED 로 보고하지 않는다`, partialCheck.code === 1 && !partialCheck.out.includes("APPLIED"), `code=${partialCheck.code}`);
	const partialApply = run([], { env: partialEnv });
	const recovered = readFileSync(partialPath, "utf8");
	const recoveredStart = recovered.indexOf(header);
	const recoveredBlock = recovered.slice(recoveredStart, recovered.indexOf("\n});", recoveredStart));
	check(`${header}: 적용이 빠진 model 줄을 그 schema에 복구한다`, partialApply.code === 0 && /^\t"model\?": /m.test(recoveredBlock), `code=${partialApply.code} out=${partialApply.out.slice(-300)}`);
	check(`${header}: 복구 뒤 model 줄 수는 기준선과 같다(다른 schema에 중복 추가 없음)`, modelLineCount(recovered) === modelLineCount(baselineTypes));
	const again = run(["--check"], { env: partialEnv });
	check(`${header}: 복구 뒤 --check 는 APPLIED 이고 재적용은 SKIP 이다`, again.code === 0 && run([], { env: partialEnv }).out.includes("SKIP"), again.out.slice(-200));
}

// A later missing target must stop apply before any earlier file is written (2026-11-22 audit: the first file was
// patched and the second raised ENOENT).
console.log("\n[P] 뒤 대상 파일이 없으면 앞 파일도 바꾸지 않는다");
{
	const missingRoot = join(tmpRoot, "missing-file");
	const missingTarget = join(missingRoot, "target");
	const missingHome = join(missingRoot, "home");
	mkdirSync(missingHome, { recursive: true });
	for (const [rel, bytes] of snapshot) {
		mkdirSync(dirname(join(missingTarget, rel)), { recursive: true });
		writeFileSync(join(missingTarget, rel), bytes);
	}
	const missingEnv = { ...baseEnv, USERPROFILE: missingHome, HOME: missingHome, OMP_CORE_PATCH_TARGET: missingTarget };
	// A file whose entries have alternates turns into anchor-lost when removed, which was already blocked.
	// Take the latest target whose removal really yields missing-file, so earlier files would be written first.
	let missingRel: string | undefined;
	for (const rel of [...snapshot.keys()].filter(rel => rel !== "src/registry/agent-registry.ts").reverse().slice(0, 12)) {
		rmSync(join(missingTarget, rel));
		const checked = run(["--check"], { env: missingEnv });
		if (checked.out.split("\n").some(line => line.trim() === `missing-file ${rel}`)) {
			missingRel = rel;
			break;
		}
		writeFileSync(join(missingTarget, rel), snapshot.get(rel)!);
	}
	check("준비: 지우면 missing-file 이 되는 뒤쪽 대상 파일이 있다", missingRel !== undefined);
	if (missingRel !== undefined) {
		const refused = run([], { env: missingEnv });
		check("missing-file 이 있으면 적용은 실패로 끝난다", refused.code !== 0 && refused.out.includes(`${missingRel} (파일이 없다)`), `code=${refused.code} out=${refused.out.slice(-400)}`);
		check("missing-file 실패는 어떤 대상 파일도 쓰지 않는다", [...snapshot].every(([rel, bytes]) => rel === missingRel || readFileSync(join(missingTarget, rel)).equals(bytes)));
		check("missing-file 실패는 백업도 만들지 않는다", !existsSync(join(missingHome, ".omp/core-patch-backup")));
	}
}

finish();
